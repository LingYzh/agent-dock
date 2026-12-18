import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createDiagnostics } from './bridge-lifetime.mjs';
import { readFile, mkdir } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ensureService } from './ensure-service.mjs';
import { stateRoot } from './paths.mjs';
import { agyModes, claudeModes, dshModes, dshWorkModes } from './session-config.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const icons = [{ src: `data:image/png;base64,${(await readFile(path.join(root, 'assets/icon.png'))).toString('base64')}`, mimeType: 'image/png', sizes: ['128x128'] }];
// Keep wire identifiers stable: existing Codex chats retain their original MCP connection.
const uri = 'ui://agy-acp-probe/panel-v2.html';
await mkdir(path.join(stateRoot, 'work/evidence'), { recursive: true });
const uiMetadata = {
    ui: { resourceUri: uri, visibility: ['model', 'app'] },
    'openai/ui': { entrypoints: [{ type: 'thread' }, { type: 'global' }], preferredModelDisplayMode: 'fullscreen' },
    'openai/outputTemplate': uri
};
const liveModes = [...new Set([...claudeModes, ...agyModes])];
const configProperties = {
    model: { type: 'string', minLength: 1, description: 'Exact model ID; ACP must confirm it. No silent fallback.' },
    modelProvider: { type: 'string', minLength: 1, description: 'DSH only. Pair with model. Use the modelProvider ID in the live model options, not its display label. Alternatively send the complete selector as model.' },
    thoughtLevel: { type: 'string', description: 'Exact reasoning selector from thought_level. DSH accepts the empty string for provider default when offered. Omit to keep the current setting.' },
    permissionMode: { type: 'string', enum: liveModes, description: 'AGY: default, plan, accept-edits. Claude: default, plan, auto, acceptEdits, bypassPermissions. Only when offered. Bypass skips normal approvals and can execute commands. The bridge never answers permission requests automatically.' }
};
const limit = { type: 'integer', minimum: 1, maximum: 500 };
const agentFiles = {
    type: 'array', minItems: 1, maxItems: 16,
    description: 'Only send files authorized for this destination. Choose exactly one source per file: path relative to the target session cwd, finished agent_upload id, or agentId + seq + fileId from a prior bridge/prompt. No raw bytes here.',
    items: {
        type: 'object', additionalProperties: false,
        properties: {
            path: { type: 'string', minLength: 1, description: 'Relative local file inside target cwd. No absolute paths or traversal.' },
            id: { type: 'string', description: 'One-use ID returned by agent_upload finish.' },
            agentId: { type: 'string', description: 'Source Agent Dock agent ID.' },
            seq: { type: 'integer', minimum: 1, description: 'Source promptSeq or bridge/prompt event sequence.' },
            fileId: { type: 'string', description: 'Source attachments entry id.' },
            mode: { type: 'string', enum: ['auto', 'path', 'inline'], description: 'Auto inlines eligible images within budget and sends other files by local path. Inline sends full content. Check attachmentContext.documents for UTF-8 text and PDF support. Endpoint limits still apply.' },
            expected: { type: 'string', enum: ['inline', 'path'], description: 'Reject if effective delivery differs.' }
        }
    }
};
const definitions = [
    ['panel_manage', 'Rename, pin or confirm an Agent Dock session. UI only.', { id: { type: 'string' }, name: { type: 'string', maxLength: 100 }, pinned: { type: 'boolean' }, confirm: { type: 'boolean' } }],
    ['panel_search', 'Search conversation text including tools. UI only.', { id: { type: 'string' }, query: { type: 'string', minLength: 1, maxLength: 256 }, before: { type: 'integer', minimum: 1 } }],
    ['panel_export', 'Save a Markdown transcript in the local Agent Dock export directory. UI only.', { id: { type: 'string' } }],
    ['panel_sync', 'Incremental read-only panel synchronization. UI only.', { id: { type: 'string' }, after: { type: 'integer', minimum: 0 }, before: { type: 'integer', minimum: 1 }, from: { type: 'integer', minimum: 0 }, stable: { type: 'boolean' }, choices: { type: 'boolean' }, recent: { type: 'boolean' }, compact: { type: 'boolean' }, status: { type: 'string' }, revision: { type: 'string' } }],
    ['panel_detail', 'Read one page of an event or tool output. UI only.', { id: { type: 'string' }, seq: { type: 'integer', minimum: 1 }, source: { type: 'string', enum: ['event', 'text', 'rawOutput', 'content'] }, offset: { type: 'integer', minimum: 0 } }],
    ['open_panel', 'Open Agent Dock. Supply the current chat working directory as cwd for new manual sessions in this sidebar.', { cwd: { type: 'string', minLength: 1 } }],
    ['agent_list', 'List persistent local ACP subagents shared across chats connected to this Agent Dock installation. On restart, saved sessions load through ACP and confirm model/effort before accepting input. Interrupted turns are not replayed; failed loads preserve history in error state. owner is a label, not access control. Use detailed for configuration and approvals.', { detailed: { type: 'boolean' } }],
    ['agent_spawn', 'Create a local ACP session. Supplying prompt or attachments immediately starts a turn. Omit both for an idle session. Pass the parent chat working directory as cwd when available. Harness, directory, DSH permission and DSH work mode are fixed at creation. Omitting settings preserves installation/provider defaults.', {
        prompt: { type: 'string' }, attachments: agentFiles,
        preparation: { type: 'boolean' }, name: { type: 'string' }, owner: { type: 'string' },
        provider: { type: 'string', enum: ['agy', 'claude', 'dsh'], description: 'Harness, defaults to agy.' },
        cwd: { type: 'string', minLength: 1, description: 'Existing absolute local directory. Omit both directory options for the shared Agent Dock workspace.' },
        worktreeRepo: { type: 'string', minLength: 1, description: 'Instead of cwd, create a separate Git branch and worktree from HEAD of this absolute local repository.' },
        ...configProperties,
        permissionMode: { type: 'string', enum: [...liveModes, ...dshModes], description: configProperties.permissionMode.description + ' DSH: read-only, workspace-write or danger-full-access (unrestricted, no approval). Use elevated modes only with explicit authorization.' },
        workMode: { type: 'string', enum: dshWorkModes, description: 'DSH native preset: standard, minimal, ptc, or cordis for DSH plugin development. Omit to keep the native ACP tool set.' }
    }],
    ['agent_configure', 'Change model, DSH modelProvider, thoughtLevel or AGY/Claude permissionMode. During an active turn, changes merge into pendingConfiguration for confirmation before the next send. Otherwise apply immediately, model first. Earlier confirmed changes can remain if a later option fails; read agent_get after an error.', {
        id: { type: 'string' }, ...configProperties,
        clearPending: { type: 'boolean', description: 'Discard queued changes before applying any supplied options. Does not undo confirmed settings.' }
    }],
    ['agent_approve', 'Answer one pending ACP permission request. Inspect pendingPermissions in agent_get: tool input, locations, content and offered options. Select only an offered optionId within user-authorized scope; never automatically grant persistent permission. Omit optionId to cancel the request. Stale or invalid choices fail.', { id: { type: 'string' }, requestId: { type: 'string' }, optionId: { type: 'string' } }],
    ['agent_get', 'Get status and events. Returned files appear in bridge/attachments with seq and params.attachments[].id. Reuse by reference or use agent_download.', { limit, id: { type: 'string' }, after: { type: 'integer', minimum: 0 } }],
    ['agent_download', 'Read one 48 KiB base64 chunk of a returned file from a Codex-managed session. Use event seq, fileId and aligned byte offset starting at 0. Verify size and SHA-256. Prefer references for forwarding.', {
        id: { type: 'string' }, seq: { type: 'integer', minimum: 1 }, fileId: { type: 'string' }, offset: { type: 'integer', minimum: 0 }
    }],
    ['agent_send', 'Send a prompt or attachments asynchronously to an idle ACP session. Read attachmentContext from agent_get for current capabilities.', { id: { type: 'string' }, prompt: { type: 'string' }, attachments: agentFiles }],
    ['agent_wait', 'Wait up to 25 seconds for new ACP events or turn completion.', { limit, id: { type: 'string' }, after: { type: 'integer', minimum: 0 }, timeoutMs: { type: 'integer', minimum: 0, maximum: 25000 } }],
    ['agent_cancel', 'Cancel the active ACP turn.', { id: { type: 'string' } }],
    ['agent_close', 'Archive an inactive ACP session and report local save, ACP close and process cleanup.', { id: { type: 'string' } }]
];
const propertiesOf = name => definitions.find(row => row[0] === name)[2];
definitions.push(['panel_upload', 'Transfer or discard a local draft attachment. UI only.', {
    action: { type: 'string', enum: ['begin', 'chunk', 'finish', 'cancel'] },
    beginKey: { type: 'string', pattern: '^[a-f0-9-]{36}$', description: 'Optional fresh UUID per begin. Reuse only to retry the same begin after a lost receipt.' },
    name: { type: 'string', maxLength: 180 }, size: { type: 'integer', minimum: 0 }, mime: { type: 'string' },
    uploadId: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, data: { type: 'string', maxLength: 65536 },
    sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' }
}]);
definitions.push(['agent_upload', 'Stage one user-authorized attachment locally. begin(name,size,mime), chunk(uploadId,offset,data as base64,sha256 of decoded bytes) in order, finish(uploadId) for an attachment id, or cancel(uploadId). 48 KiB raw per chunk. Prefer relative path for workspace files.', propertiesOf('panel_upload')]);
definitions.push(['panel_action', 'Load a live picker catalog, start a manual conversation or act on a manual session. UI only.', {
    ...propertiesOf('agent_spawn'), ...propertiesOf('agent_approve'), prompt: { type: 'string' }, clearPending: { type: 'boolean' },
    attachments: { type: 'array', minItems: 1, maxItems: 16, items: {
        type: 'object', additionalProperties: false, required: ['id', 'mode'], properties: {
            id: { type: 'string' }, mode: { type: 'string', enum: ['auto', 'path', 'inline'] },
            expected: { type: 'string', enum: ['path', 'inline'] }
        }
    } },
    confirm: { type: 'boolean' }, fileId: { type: 'string' }, seq: { type: 'integer', minimum: 1 }, offset: { type: 'integer', minimum: 0 },
    page: { type: 'integer', minimum: 1 },
    action: { type: 'string', enum: ['catalog', 'create', 'configure', 'send', 'cancel', 'approve', 'close', 'preview', 'reuse', 'library', 'remove', 'save', 'pdf'] }
}]);
const agentWrites = new Set(['agent_upload', 'agent_spawn', 'agent_configure', 'agent_send', 'agent_approve', 'agent_cancel', 'agent_close']);
const server = new Server({ name: 'agent-dock', title: 'Agent Dock', version, icons }, { capabilities: { tools: {}, resources: {} } });
const panelTools = definitions.map(([name]) => name).filter(name => name.startsWith('panel_'));
const readOnly = new Set(['panel_sync', 'panel_detail', 'panel_search', 'open_panel', 'agent_list', 'agent_get', 'agent_wait', 'agent_download']);
const hostLifetime = new AbortController();
let bridgeLease;
let workspaceRoot;

// Roots are scoped to the connected client. Never infer a chat's workspace
// from the bridge process directory or a different chat's last session.
async function clientDirectory() {
    if (!server.getClientCapabilities()?.roots) return;
    try {
        const { roots } = await server.listRoots({}, { timeout: 2000 });
        if (roots.length === 1 && roots[0].uri.startsWith('file:///')) return fileURLToPath(roots[0].uri);
    } catch { /* Some hosts advertise roots before the workspace is available. */ }
}

function attachBridge(local) {
    // Existing bridges keep working across an upgrade; they have no lease route.
    if (!local.managed) return;
    if (hostLifetime.signal.aborted) throw new Error('MCP host disconnected');
    if (bridgeLease?.url === local.url && bridgeLease.token === local.token) return bridgeLease.ready;
    bridgeLease?.request.destroy();
    const lease = { url: local.url, token: local.token, sessionConfig: local.sessionConfig, agentAttachments: local.agentAttachments };
    bridgeLease = lease;
    // A held loopback socket disappears even when the MCP process is killed.
    // Unlike UI polling, it stays attached when the panel is hidden.
    lease.ready = new Promise((resolve, reject) => {
        const req = httpRequest(local.url + '/lease', { headers: { Authorization: `Bearer ${local.token}` } }, (response) => {
            response.on('error', () => {});
            response.resume();
            if (response.statusCode === 200) {
                req.setTimeout(0);
                resolve();
            } else {
                req.destroy(new Error(`Bridge lease failed (${response.statusCode})`));
            }
        });
        lease.request = req;
        req.setTimeout(1500, () => req.destroy(new Error('Bridge lease timed out')));
        req.on('error', reject);
        req.once('close', () => {
            if (bridgeLease === lease) bridgeLease = undefined;
            reject(new Error('Bridge lease disconnected'));
        });
        req.end();
    });
    return lease.ready;
}

function disconnectHost() {
    hostLifetime.abort();
    bridgeLease?.request.destroy();
}

const logHost = createDiagnostics(path.join(stateRoot, 'work/evidence/mcp-hosts.jsonl'));

server.setRequestHandler(ListToolsRequestSchema, async function listTools() {
    logHost({ event: 'tools/list', at: new Date().toISOString() });
    return { tools: definitions.map(([name, description, properties]) => ({
        name, description: description + (['agent_spawn', 'agent_send'].includes(name)
            ? ' To return workspace files, ask the agent to put [[dock-file:relative/path]] on its own line outside code fences.' : ''),
        ...(name === 'open_panel' ? { title: 'Agent Dock', icons } : {}),
        inputSchema: { type: 'object', properties, additionalProperties: false,
            required: name === 'agent_download' ? ['id', 'seq', 'fileId', 'offset'] : 'action' in properties ? ['action'] :
                name === 'panel_sync' ? [] : name === 'panel_search' ? ['id', 'query'] : name === 'panel_detail' ? ['id', 'seq', 'source'] :
                name === 'agent_approve' ? ['id', 'requestId'] : 'id' in properties ? ['id'] : [] },
        annotations: { readOnlyHint: readOnly.has(name), openWorldHint: true },
        _meta: name === 'open_panel' ? uiMetadata : { ui: { visibility: panelTools.includes(name) ? ['app'] : agentWrites.has(name) ? ['model'] : ['model', 'app'] } }
    })) };
});
server.setRequestHandler(ListResourcesRequestSchema, async function listResources() {
    return { resources: [{ uri, name: 'Agent Dock', mimeType: 'text/html;profile=mcp-app' }] };
});
server.setRequestHandler(ReadResourceRequestSchema, async function readResource(request) {
    if (request.params.uri !== uri) throw new Error('Unknown resource');
    logHost({ event: 'resources/read', at: new Date().toISOString() });
    return { contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: await readFile(path.join(root, 'panel.html'), 'utf8'), _meta: {
        ui: { prefersBorder: true },
        // Without this extension the host defaults to an inline result requiring manual expansion.
        'openai/ui': { availableDisplayModes: ['inline', 'fullscreen'], preferredDisplayMode: 'fullscreen' }
    } }] };
});
server.setRequestHandler(CallToolRequestSchema, async function callTool(request, extra) {
    if (!panelTools.includes(request.params.name)) logHost({ event: `tools/call:${request.params.name}`, at: new Date().toISOString() });
    try {
        const local = bridgeLease || await ensureService();
        if (local.ready) await local.ready;
        else await attachBridge(local);
        const args = request.params.arguments || {};
        if (['agent_spawn', 'agent_configure'].includes(request.params.name) && !local.sessionConfig &&
            (['cwd', 'workMode', 'modelProvider', 'clearPending'].some(key => args[key] !== undefined) || dshModes.includes(args.permissionMode) || args.permissionMode === 'accept-edits')) {
            throw new Error('当前桥接服务尚不支持这些会话参数，请在任务结束后重启 Agent Dock 服务');
        }
        const dispatch = ['agent_spawn', 'agent_send'].includes(request.params.name) && args.attachments !== undefined ||
            request.params.name === 'agent_spawn' && args.prompt !== undefined;
        if ((dispatch || request.params.name === 'agent_upload') && !local.agentAttachments) {
            throw new Error('当前桥接服务不支持主代理附件，请在任务结束后重启 Agent Dock 服务');
        }
        // A cached composer can reconnect to an older bridge. Early panel
        // builds supported uploads before the agentAttachments flag existed.
        if (request.params.name === 'panel_action' && args.attachments !== undefined && !local.agentAttachments) {
            const check = await fetch(local.url + '/tool', {
                method: 'POST', headers: { Authorization: 'Bearer ' + local.token, 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'panel_sync', arguments: {} }),
                signal: AbortSignal.any([hostLifetime.signal, extra.signal, AbortSignal.timeout(5000)])
            });
            if (!check.ok || !(await check.json()).uploads) throw new Error('当前桥接服务不支持附件，已停止发送，请在任务结束后重启 Agent Dock 服务');
        }
        const signals = [hostLifetime.signal, AbortSignal.timeout(request.params.name === 'panel_action' || dispatch ? 120000 : 70000)];
        // Until the bridge commits a prompt, cancelling the host request must
        // stop preparation. A committed turn still requires agent_cancel.
        if (dispatch || request.params.name === 'agent_send' || readOnly.has(request.params.name) ||
            (request.params.name === 'panel_action' && ['create', 'send'].includes(args.action)) ||
            (request.params.name === 'panel_action' && ['preview', 'reuse', 'library', 'save', 'pdf'].includes(args.action))) signals.push(extra.signal);
        const response = await fetch(local.url + '/tool', {
            method: 'POST', headers: { Authorization: `Bearer ${local.token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: request.params.name, arguments: request.params.arguments || {} }),
            signal: AbortSignal.any(signals)
        });
        const data = await response.json().catch(error => {
            if (extra.signal.aborted || error?.name === 'AbortError') throw error;
            if (response.ok && ['panel_upload', 'agent_upload'].includes(request.params.name)) {
                throw new Error('UPLOAD_RECEIPT_INTERRUPTED');
            }
            throw error;
        });
        if (!response.ok) throw new Error(data.error);
        if (request.params.name === 'panel_sync' && !args.revision) {
            workspaceRoot ??= clientDirectory();
            data.ownerCwd = await workspaceRoot;
        }
        if (request.params.name === 'open_panel' && typeof args.cwd === 'string') data.cwd = args.cwd;
        return { content: [{ type: 'text', text: request.params.name === 'open_panel' ? 'Agent Dock' : panelTools.includes(request.params.name) ? 'Panel data returned.' : JSON.stringify(data) }], structuredContent: data };
    } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
});
server.onclose = disconnectHost;
process.stdin.once('end', function hostEnded() {
    disconnectHost();
    void server.close();
});
await server.connect(new StdioServerTransport());
