import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { guardState, createDiagnostics, wakeReaders, waitForChange } from './bridge-lifetime.mjs';
import { AcpClient } from './acp.mjs';
import { AcpSessionPool } from './acp-pool.mjs';
import { initializeParams } from './identity.mjs';
import { providers, providerList } from './providers.mjs';
import { acquireDsh, installedWorkModes, dshProfileKey } from './dsh.mjs';
import { createDshCatalog } from './dsh-catalog.mjs';
import { configureSession, nextConfiguration, sessionDefaults, needsModelSelection, sessionSettings, validateConfiguration } from './session-config.mjs';
import { stateRoot } from './paths.mjs';
import { SessionStore, applySessionEvent } from './session-store.mjs';
import { sessionParams } from './session-recovery.mjs';
import { archiveSession } from './session-archive.mjs';
import { panelSync } from './panel-sync.mjs';
import { searchHistory, exportHistory } from './panel-history.mjs';
import { panelDetail } from './panel-detail.mjs';
import { createSessionWorktree, sessionDirectory } from './worktree.mjs';
import { createAttachmentStore } from './attachment-store.mjs';
import { createReturns } from './attachment-returns.mjs';
import { attachmentContext, stripMedia } from './attachment-context.mjs';
import { enableImageMeters } from './image-meter.mjs';
import { isTextMime, maxFiles } from './attachment-policy.mjs';
import { installationSettings } from './environment.mjs';
import { refreshSystemProxy } from './system-proxy.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const defaultWorkspace = path.join(stateRoot, 'work/fixture');
const evidence = path.join(stateRoot, 'work/evidence');
await mkdir(defaultWorkspace, { recursive: true });
const fixture = await realpath(defaultWorkspace);
await mkdir(evidence, { recursive: true });
const writer = await guardState(stateRoot);
const uploads = createAttachmentStore(path.join(stateRoot, 'work/attachments'));
const uploadEpoch = randomUUID();
const agents = new Map();
const store = new SessionStore(path.join(stateRoot, 'work/sessions'));
const meters = await enableImageMeters(providers, installationSettings().imageMeter, refreshSystemProxy);
const pools = {
    agy: process.env.AGENT_DOCK_AGY_ISOLATED === '1' ? null : new AcpSessionPool(providers.agy, fixture),
    claude: process.env.AGENT_DOCK_CLAUDE_ISOLATED === '1' ? null : new AcpSessionPool(providers.claude, fixture)
};
// Preserve explicitly archived probe sessions across a service upgrade, without auto-running them.
try {
    const archived = JSON.parse(await readFile(path.join(stateRoot, 'work/archived-sessions.json'), 'utf8'));
    for (const agent of archived) agents.set(agent.id, { ...agent, status: 'closed' });
} catch (error) {
    if (error.code !== 'ENOENT') throw error;
}
const persisted = store.load(true);
const persistedIds = new Set(persisted.map((agent) => agent.id));
for (const agent of persisted) agents.set(agent.id, agent);
for (const agent of agents.values()) {
    if (!agent.cwd || agent.cwd === defaultWorkspace) agent.cwd = fixture;
    if (!persistedIds.has(agent.id)) store.checkpoint(agent);
}
const token = randomBytes(32).toString('hex');
const leases = process.argv.includes('--mcp-managed') ? new Set() : null;
let idleShutdown;
const diagnostics = createDiagnostics(path.join(evidence, 'events.jsonl'));
const batches = new Map();
const archives = new Map();
const unwritable = new WeakSet();

// A partial journal write can leave an uncertain tail. Stop only the affected
// session and let journal recovery validate the last committed sequence.
function failSession(agent, error) {
    if (unwritable.has(agent)) return;
    unwritable.add(agent);
    clearTimeout(batches.get(agent)?.timer);
    batches.delete(agent);
    agent.status = 'error';
    agent.error = '会话写入失败，请检查磁盘后重启桥接服务。' + (error.code || error.message);
    console.warn('Session write failed:', agent.id, error.code);
    wakeReaders(agent);
    void Promise.resolve().then(() => agent.client?.stop({ cancelTurn: true })).catch(() => {});
}

function flushStream(agent) {
    try { flush(agent); }
    catch (error) { failSession(agent, error); }
}

function materialize(id) {
    let agent = agents.get(id);
    if (!agent || agent.status !== 'closed' || agent.client) return agent;
    if (!agent.events) {
        agent = store.read(id);
        if (!agent.cwd || agent.cwd === defaultWorkspace) agent.cwd = fixture;
        agents.set(id, agent);
    }
    archives.delete(id);
    archives.set(id, agent);
    if (archives.size > 4) {
        const [key, old] = archives.entries().next().value;
        archives.delete(key);
        const { name, owner, origin, provider, sessionId, cwd, worktree, archive, pinned, preparation } = old;
        agents.set(key, { id: key, name, owner, origin, provider, sessionId, cwd, worktree, archive, pinned, preparation, status: 'closed', savedCursor: old.events.length });
    }
    return agent;
}

function publish(agent, event) {
    applySessionEvent(agent, event);
    wakeReaders(agent);
    diagnostics({ agentId: agent.id, seq: event.seq, method: event.method, at: event.at });
}

// Buffer only streamed content. A size limit provides backpressure even when
// the ACP pipe is continuously readable. Control events always drain first.
function flush(agent) {
    const batch = batches.get(agent);
    if (!batch) return;
    clearTimeout(batch.timer);
    batches.delete(agent);
    try { store.writeBatch(agent.id, batch.lines); }
    catch (error) {
        failSession(agent, error);
        throw error;
    }
    for (const event of batch.events) publish(agent, event);
}

function stream(agent, method, params) {
    let batch = batches.get(agent);
    if (!batch) {
        batch = { events: [], lines: [], bytes: 0, timer: setTimeout(() => flushStream(agent), 12) };
        batches.set(agent, batch);
    }
    const event = { seq: agent.events.length + batch.events.length + 1, at: new Date().toISOString(), method, params };
    const line = store.encode(agent, event);
    batch.events.push(event);
    batch.lines.push(line);
    batch.bytes += Buffer.byteLength(line);
    if (batch.events.length >= 64 || batch.bytes >= 256 * 1024) flush(agent);
}

function record(agent, method, params, transition) {
    if (unwritable.has(agent)) throw new Error(agent.error);
    flush(agent);
    const event = { seq: agent.events.length + 1, at: new Date().toISOString(), method, params };
    store.append(transition ? { ...agent, ...transition } : agent, event);
    if (transition) Object.assign(agent, transition);
    publish(agent, event);
    if (agent.status === 'closed') store.indexArchive(agent);
}

function snapshot(agent, after = 0, limit) {
    const total = agent.events.length;
    after = Number.isInteger(after) ? Math.min(total, Math.max(0, after)) : 0;
    const end = Number.isInteger(limit) ? Math.min(total, after + Math.max(1, Math.min(500, limit))) : total;
    return { pinned: agent.pinned, preparation: agent.preparation, id: agent.id, name: agent.name, provider: agent.provider || 'agy', owner: agent.owner, origin: agent.origin, status: agent.status, sessionId: agent.sessionId,
        cwd: agent.cwd, worktree: agent.worktree, ...sessionSettings(agent), archive: agent.archive, info: agent.info, configOptions: agent.configOptions, result: agent.result, recovery: agent.recovery,
        attachmentContext: attachmentContext(agent),
        pendingConfiguration: agent.pendingConfiguration, availableCommands: agent.availableCommands || [], contextUsage: agent.contextUsage,
        pendingPermissions: agent.client?.permissionSnapshots() || [],
        error: agent.error, events: agent.events.slice(after, end), cursor: end, sourceCursor: total, hasMore: end < total };
}

async function createClient(agent, replaying = false, launch = agent.dshLaunch, resume) {
    await refreshSystemProxy();
    if (meters[agent.provider]?.error) throw new Error(meters[agent.provider].error);
    const provider = providers[agent.provider];
    if (!provider) throw new Error('Unknown saved ACP provider');
    if (!provider.command) throw new Error('Antigravity CLI was not found. Install agy.exe or configure AGY_BIN / install.ps1 -AgyBin. Claude Code can be used independently.');
    function onEvent(method, params) {
        if (agent.status === 'closed' || unwritable.has(agent)) return;
        // Journal control events and attachment references are bridge-owned.
        if (typeof method !== 'string' || method.startsWith('bridge/')) return;
        if (client.replaying) {
            if (params?.update?.sessionUpdate === 'available_commands_update') agent.availableCommands = params.update.availableCommands;
            return;
        }
        try {
            if (method === 'session/update') {
                if (params?.update?.sessionUpdate === 'agent_message_chunk') client.returns?.collect(params.update.content);
                stripMedia(params?.update, client.omitUserText);
            }
            if (method === 'session/update' && ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(params?.update?.sessionUpdate)) {
                stream(agent, method, params);
            } else record(agent, method, params);
        } catch (error) { failSession(agent, error); }
    }
    function onPermission(kind, permission) {
        if (unwritable.has(agent)) {
            if (kind === 'pending') agent.client.resolvePermission(permission.id, undefined, 'inactive_session');
            return;
        }
        try { recordPermission(kind, permission); }
        catch (error) { failSession(agent, error); }
    }
    function recordPermission(kind, permission) {
        if (kind === 'pending') {
            if (permission.params.sessionId !== agent.sessionId || !['running', 'blocked'].includes(agent.status)) {
                agent.client.resolvePermission(permission.id, undefined, 'inactive_session');
                return;
            }
            record(agent, 'bridge/permission_pending', { ...permission.params, id: permission.id }, { status: 'blocked' });
        } else {
            if (agent.status === 'closed') return;
            const resume = agent.status === 'blocked' && !agent.client.permissionSnapshots().length;
            record(agent, 'bridge/permission_resolved', { id: permission.id, outcome: permission.outcome, reason: permission.reason, optionKind: permission.optionKind }, resume ? { status: 'running' } : undefined);
        }
    }
    function onDisconnect(error) {
        agent.client?.savingReturns?.abort();
        // Creation/recovery already handles its own rejected RPC. For existing
        // sessions publish the loss even if they had no request in flight.
        if (['starting', 'closed', 'error'].includes(agent.status)) return;
        const message = `共享 ${provider.name} ACP 进程已断开，历史已保留：${error.message}`;
        const transition = {
            status: 'error', error: message,
            recovery: { phase: 'failed', previousStatus: agent.status === 'configuring' ? 'idle' : agent.status }
        };
        try { record(agent, 'bridge/error', { message }, transition); }
        catch (error) {
            Object.assign(agent, transition);
            console.warn('Could not save ACP disconnect:', error.message);
        }
    }
    const pool = pools[agent.provider];
    const handlers = { onEvent, onPermission, onDisconnect };
    const client = agent.provider === 'dsh'
        ? await acquireDsh(provider, agent.cwd, handlers, pools, launch, resume)
        : pool ? pool.acquire(handlers)
        : new AcpClient(provider.command, agent.cwd, onEvent, { ...provider, onPermission });
    if (agent.provider === 'claude') client.imageMeterUrl = meters.claude?.url;
    client.replaying = replaying;
    return client;
}

async function applyConfiguration(agent, requested) {
    const previous = agent.status;
    agent.status = 'configuring';
    let confirmed = false;
    try {
        await configureSession(agent, requested);
        if (agent.status !== 'configuring') throw new Error(agent.error || 'Session disconnected during configuration');
        confirmed = true;
    } finally {
        if (agent.status === 'configuring') {
            agent.status = previous;
            record(agent, 'bridge/configured', { configOptions: agent.configOptions, confirmed });
        }
    }
}

// ACP only advertises a model-dependent catalog after session/new. Keep
// these short-lived probes out of the registry, journal and worktree manager.
async function panelCatalog(args, owner, resume) {
    const provider = args.provider;
    if (typeof provider !== 'string' || !Object.hasOwn(providers, provider)) throw new Error('当前安装未配置所选 Harness');
    const probe = { provider, cwd: owner?.cwd ?? fixture, status: 'starting', preparation: true };
    try {
        probe.client = await createClient(probe, true, owner?.dshLaunch, resume);
        probe.info = await probe.client.request('initialize', initializeParams());
        const session = await probe.client.request('session/new', sessionParams(probe), 60000);
        probe.sessionId = session.sessionId;
        probe.configOptions = session.configOptions;
        if (!owner) await configureSession(probe, sessionDefaults(providers[provider], { model: args.model }));
        return { provider, attachmentContext: attachmentContext(probe), configOptions: probe.configOptions, workModes: provider === 'dsh' ? installedWorkModes(providers.dsh.root) : undefined };
    } finally {
        await probe.client?.stop();
    }
}

const dshCatalog = createDshCatalog({
    createClient, record, profile: () => dshProfileKey(providers.dsh.root),
    probe: (agent, changed) => panelCatalog({ provider: 'dsh' }, agent, changed ? undefined : agent.client?.resume)
});

function resolveHistory(id, seq, fileId) {
    const event = materialize(id)?.events?.find(item => item.seq === seq && ['bridge/prompt', 'bridge/attachments'].includes(item.method));
    return event?.params.attachments?.find(item => item.id === fileId);
}

function validateAgentFiles(refs) {
    if (!Array.isArray(refs) || !refs.length || refs.length > maxFiles) throw new Error('附件数量无效');
    for (const ref of refs) {
        if (!ref || typeof ref !== 'object') throw new Error('无效的附件引用');
        const keys = ['id', 'path', 'agentId'].filter(key => ref[key] !== undefined);
        const history = keys[0] === 'agentId';
        const allowed = [...keys, 'mode', 'expected', ...(history ? ['seq', 'fileId'] : [])];
        if (keys.length !== 1 || typeof ref[keys[0]] !== 'string' || !ref[keys[0]] ||
            (history && (!Number.isSafeInteger(ref.seq) || ref.seq < 1 || typeof ref.fileId !== 'string')) ||
            Object.keys(ref).some(key => !allowed.includes(key)) ||
            (ref.mode !== undefined && !['auto', 'path', 'inline'].includes(ref.mode)) ||
            (ref.expected !== undefined && !['inline', 'path'].includes(ref.expected))) throw new Error('无效的附件来源或发送方式');
    }
}

async function panelAction(args, signal) {
    if (args.action === 'library') return uploads.library(agents, store, args.offset, signal);
    if (['preview', 'reuse', 'remove', 'save', 'pdf'].includes(args.action)) {
        const file = resolveHistory(args.id, args.seq, args.fileId);
        if (args.action === 'remove' && (args.confirm !== true || agents.get(args.id)?.status !== 'closed')) {
            throw new Error('只能确认清理已归档会话的附件副本');
        }
        return uploads.historyFile(file, args.action, args.action === 'pdf' ? args.page : args.offset, signal);
    }
    if (args.attachments !== undefined) {
        if (!['create', 'send'].includes(args.action) || !Array.isArray(args.attachments) || !args.attachments.length) throw new Error('无效的附件请求');
        if (typeof args.prompt !== 'string' || args.prompt.trim().startsWith('/')) throw new Error('附件不能与斜杠命令一起发送');
    }
    if (args.action === 'catalog' && args.id) {
        const agent = agents.get(args.id);
        if (agent?.provider !== 'dsh') throw new Error('请选择 DSH 会话。');
        await dshCatalog.refresh(agent);
        return { id: agent.id, cursor: agent.events.length };
    }
    if (args.action === 'catalog') return panelCatalog(args);
    if (args.action === 'create') {
        if (typeof args.prompt !== 'string' || (!args.prompt.trim() && !args.attachments) || !args.provider) throw new Error('请填写任务并选择 Harness');
        const name = args.prompt.trim().split(/\r?\n/)[0].slice(0, 80) || '附件会话';
        return invoke('agent_spawn', { ...args, name, preparation: false }, signal, true);
    }
    if (!['configure', 'send', 'cancel', 'approve', 'close'].includes(args.action)) throw new Error('Unknown panel action');
    if (agents.get(args.id)?.origin === 'codex') throw new Error('由 Codex 主代理管理，当前会话只读');
    return invoke('agent_' + args.action, args, signal, true);
}

async function invoke(name, args = {}, signal, fromPanel = false) {
    const manual = fromPanel && name === 'agent_spawn';
    if (name === 'panel_upload') return uploads.upload(args);
    if (name === 'agent_upload') return uploads.upload(args, 'agent');
    if (args.attachments !== undefined && name !== 'panel_action' && !fromPanel) {
        if (!['agent_spawn', 'agent_send'].includes(name) || args.preparation) throw new Error('此操作不能发送附件');
        validateAgentFiles(args.attachments);
        if (name === 'agent_send' && agents.get(args.id)?.origin !== 'codex') throw new Error('仅支持主代理管理的会话');
        if (args.prompt === undefined) args = { ...args, prompt: '' };
        if (typeof args.prompt !== 'string' || args.prompt.trim().startsWith('/')) throw new Error('附件不能与斜杠命令一起发送');
    }
    if (args.id) materialize(args.id);
    if (signal?.aborted) throw signal.reason;
    if (name === 'panel_action') return panelAction(args, signal);
    if (name === 'agent_download') {
        const file = resolveHistory(args.id, args.seq, args.fileId);
        if (agents.get(args.id)?.origin !== 'codex' || file?.mode !== 'returned') throw new Error('只能读取主代理会话的返回文件');
        const chunk = await uploads.historyFile(file, 'download', args.offset, signal);
        return { ...chunk, size: file.size, sha256: file.sha256 };
    }
    if (name === 'panel_sync') {
        const result = panelSync(agents, args);
        result.uploadEpoch = uploadEpoch;
        if (!args.revision) {
            result.defaultCwd = fixture;
            result.uploads = true;
            result.attachmentHistory = true;
            result.attachmentDownloads = true;
            result.attachmentLibrary = true;
        }
        return result;
    }
    if (name === 'agent_list' || name === 'open_panel') {
        const list = [...agents.values()].map(agent => {
            if (name === 'agent_list' && args.detailed) {
                const full = materialize(agent.id);
                return { ...snapshot(full, full.events.length), events: undefined };
            }
            const { id, name: label, owner, status, provider, pinned, preparation } = agent;
            return { id, name: label, owner, origin: agent.origin, status, provider: provider || 'agy', pinned, preparation,
                cursor: agent.savedCursor ?? agent.events.length, pendingCount: agent.client?.permissionSnapshots().length ?? 0 };
        });
        return { providers: providerList(), agents: list };
    }
    if (name === 'agent_spawn') {
        const immediate = manual || args.attachments !== undefined || args.prompt !== undefined;
        if (immediate && (args.preparation || typeof args.prompt !== 'string' || !args.prompt.trim() && !args.attachments)) {
            throw new Error('请提供任务或附件，准备会话不能直接发送');
        }
        const providerId = args.provider === undefined ? 'agy' : args.provider;
        const provider = providers[providerId];
        if (providerId === 'dsh' && !provider) throw new Error('DSH 未配置，请在 Agent Dock 安装目录下安装独立的 DSH 运行时并配置原生 ACP profile');
        if (typeof providerId !== 'string' || !Object.hasOwn(providers, providerId)) throw new Error('Unknown ACP provider');
        validateConfiguration(providerId, args, true);
        if (!provider.command) throw new Error('Antigravity CLI was not found. Run install.ps1 -CheckOnly for setup instructions, or select Claude Code.');
        const agent = { id: randomUUID(), preparation: args.preparation === true, name: args.name || `${provider.name} 子代理`, provider: providerId, owner: args.owner || 'agent-dock', cwd: fixture, status: 'starting', events: [] };
        agent.origin = manual ? 'manual' : 'codex';
        if (args.cwd !== undefined) agent.cwd = await sessionDirectory(args.cwd);
        if (args.worktreeRepo !== undefined) {
            agent.worktree = await createSessionWorktree(stateRoot, args.worktreeRepo, agent.id);
            agent.cwd = agent.worktree.path;
        }
        // Preserve the requested model even if the process dies between session/new
        // (provider defaults) and configuration confirmation.
        const requested = sessionDefaults(provider, args);
        let launch;
        if (providerId === 'dsh' && (args.workMode !== undefined || args.permissionMode !== undefined)) {
            launch = { workMode: args.workMode, permissionMode: args.permissionMode };
            delete requested.permissionMode;
        }
        agent.recovery = { phase: 'creating', previousStatus: 'idle', requested };
        if (!immediate) {
            agents.set(agent.id, agent);
            store.checkpoint(agent);
        }
        let prepared;
        try {
            agent.client = await createClient(agent, immediate, launch);
            agent.info = await agent.client.request('initialize', initializeParams());
            const session = await agent.client.request('session/new', sessionParams(agent), 60000);
            agent.sessionId = session.sessionId;
            if (launch) agent.dshLaunch = session.dshLaunch;
            agent.configOptions = session.configOptions;
            if (!immediate) store.checkpoint(agent);
            await configureSession(agent, requested);
            if (immediate) {
                if (signal?.aborted) throw signal.reason;
                checkPrompt(agent, args.prompt, args.attachments);
                // Invalid files must not publish a new, unusable session.
                if (args.attachments) prepared = await prepareTurnFiles(agent, args.attachments, fromPanel, signal);
                signal?.throwIfAborted();
                store.checkpoint(agent);
                agents.set(agent.id, agent);
                agent.client.replaying = false;
            }
            agent.status = 'idle';
            agent.recovery = undefined;
            record(agent, 'bridge/session_ready', { sessionId: agent.sessionId, configOptions: agent.configOptions });
            if (immediate) return startTurn(agent, args, prepared);
            return snapshot(agent);
        } catch (error) {
            agent.status = 'error';
            agent.error = error.message;
            await agent.client?.stop();
            if (immediate && !agents.has(agent.id)) {
                if (agent.worktree) throw new Error(`${error.message}；worktree 已保留：${agent.cwd}`, { cause: error });
                throw error;
            }
            record(agent, 'bridge/error', { message: error.message });
            // A failed picker probe has no handle in the panel to dismiss it.
            // Keep its diagnostic in the preparation archive, never retry it as a chat.
            if (agent.preparation && !agent.worktree) {
                delete agent.client;
                await archiveSession(agent, record);
            }
            if (agent.worktree) throw new Error(`${error.message}；worktree 已保留：${agent.cwd}`, { cause: error });
            throw error;
        } finally {
            prepared?.release();
        }
    }
    const agent = agents.get(args.id);
    if (!agent) throw new Error('Unknown agent id');
    if (name === 'panel_manage') {
        if (agent.origin === 'codex') throw new Error('由 Codex 主代理管理，当前会话只读');
        const changes = {};
        if (typeof args.name === 'string') {
            if (!args.name.trim() || args.name.trim().length > 100) throw new Error('会话名应为 1 至 100 个字符');
            changes.name = args.name.trim();
        }
        if (typeof args.pinned === 'boolean') changes.pinned = args.pinned;
        if (args.confirm === true) {
            if (agent.preparation && needsModelSelection(agent)) throw new Error('请先选择当前可用的模型');
            changes.preparation = false;
        }
        if (!Object.keys(changes).length) throw new Error('没有需要保存的修改');
        record(agent, 'bridge/session_updated', changes);
        return { id: agent.id, ...changes };
    }
    if (name === 'panel_search') return searchHistory(agent, args, signal);
    if (name === 'panel_export') return exportHistory(agent, path.join(stateRoot, 'work/exports'));
    if (name === 'panel_detail') return panelDetail(agent, args);
    if (name === 'agent_get') return snapshot(agent, args.after || 0, args.limit);
    if (agent.provider === 'dsh' && ['agent_configure', 'agent_send'].includes(name)) {
        await dshCatalog.refresh(agent);
        if (signal?.aborted) throw signal.reason;
        if (agent.recovery?.phase === 'needs_model') {
            if (name === 'agent_send') throw new Error('DSH 原模型或线路已变更，请重新选择模型后再发送。');
            await dshCatalog.reselect(agent, args);
            return snapshot(agent, agent.events.length);
        }
    }
    if (name === 'agent_configure') {
        if (['running', 'blocked'].includes(agent.status)) {
            const pendingConfiguration = nextConfiguration(agent, args);
            record(agent, 'bridge/configuration_pending', { pendingConfiguration });
        } else {
            if (!['idle', 'completed', 'cancelled'].includes(agent.status)) throw new Error(`Cannot configure in state ${agent.status}`);
            const requested = agent.pendingConfiguration ? nextConfiguration(agent, args) : args;
            await applyConfiguration(agent, requested ?? {});
        }
        return snapshot(agent, agent.events.length);
    }
    if (name === 'agent_approve') {
        if (agent.status !== 'blocked') throw new Error('Agent is not waiting for a permission decision');
        const outcome = agent.client.resolvePermission(args.requestId, args.optionId);
        return { ...snapshot(agent, agent.events.length), permissionOutcome: outcome };
    }
    if (name === 'agent_wait') {
        await waitForChange(agent, args.after || 0, Math.min(args.timeoutMs ?? 10000, 25000), signal);
        return snapshot(agent, args.after || 0, args.limit);
    }
    if (name === 'agent_send') {
        if (agent.preparation && needsModelSelection(agent)) throw new Error('请先选择当前可用的模型');
        if (!['idle', 'completed', 'cancelled'].includes(agent.status)) throw new Error(`Cannot prompt in state ${agent.status}`);
        checkPrompt(agent, args.prompt, args.attachments);
        if (agent.pendingConfiguration) await applyConfiguration(agent, agent.pendingConfiguration);
        signal?.throwIfAborted();
        if (!args.attachments) return startTurn(agent, args);
        // Reserve the idle session while reading files asynchronously.
        const previous = agent.status;
        agent.status = 'configuring';
        let prepared;
        try {
            prepared = await prepareTurnFiles(agent, args.attachments, fromPanel, signal);
            signal?.throwIfAborted();
            if (agent.status !== 'configuring') throw new Error('会话已断开');
            return startTurn(agent, args, prepared);
        } finally {
            prepared?.release();
            if (agent.status === 'configuring') agent.status = previous;
        }
    }
    if (name === 'agent_cancel') {
        if (!['running', 'blocked'].includes(agent.status)) throw new Error('No running turn');
        record(agent, 'bridge/cancel_sent', {}, { status: 'cancelling' });
        if (agent.client.savingReturns) agent.client.savingReturns.abort();
        else agent.client.notify('session/cancel', { sessionId: agent.sessionId });
        return snapshot(agent, agent.events.length);
    }
    if (name === 'agent_close') {
        await archiveSession(agent, record);
        materialize(agent.id);
        return snapshot(agent, agent.events.length);
    }
    throw new Error('Unknown tool');
}

function prepareTurnFiles(agent, refs, fromPanel, signal) {
    const context = attachmentContext(agent);
    return fromPanel ? uploads.prepare(refs, context, 'panel', signal) : uploads.prepareAgent(refs, agent.cwd, context, resolveHistory, signal);
}

function startTurn(agent, args, prepared) {
    const settings = sessionSettings(agent);
    const model = agent.configOptions?.find(item => item.category === 'model' || item.id === 'model');
    const selected = model?.options?.find(item => item.value === model.currentValue);
    if (selected?.name) settings.modelName = selected.name;
    if (selected?.group) settings.providerName = selected.group;
    const prompt = args.prompt ? [{ type: 'text', text: args.prompt }] : [];
    const params = { text: args.prompt, settings };
    if (prepared) {
        prompt.push(...prepared.blocks);
        params.attachments = prepared.attachments;
    }
    function publishPrompt() {
        record(agent, 'bridge/prompt', params, { status: 'running', result: undefined });
    }
    if (prepared) prepared.commit(publishPrompt);
    else publishPrompt();
    const promptSeq = agent.events.length;
    const client = agent.client;
    client.omitUserText = !!prepared?.attachments.some(file => file.mode === 'inline' && isTextMime(file.mime));
    client.returns = createReturns(agent.cwd);
    const meter = meters[agent.provider];
    const run = () => client.request('session/prompt', { sessionId: agent.sessionId, prompt }, 600000);
    const turn = meter ? meter.measure(agent.sessionId, prompt, run) : run();
    turn.then(async (result) => {
        const outputs = client.returns.finish();
        client.returns = undefined;
        if (client.failure && agent.status === 'error') return;
        client.cancelPermissions('turn_ended');
        if (unwritable.has(agent)) return;
        try {
            stripMedia(result, client.omitUserText);
            if (result.stopReason === 'end_turn' && agent.status === 'running' && (outputs.files.length || outputs.warnings.length)) {
                const controller = new AbortController();
                client.savingReturns = controller;
                try {
                    await uploads.saveReturns(agent.cwd, outputs, data => record(agent, 'bridge/attachments', data), controller.signal);
                } catch (error) {
                    if (unwritable.has(agent) || agent.status === 'error') return;
                    if (controller.signal.aborted) result.stopReason = 'cancelled';
                    else record(agent, 'bridge/attachments', { attachments: [], warnings: ['返回文件保存失败'] });
                } finally {
                    client.savingReturns = undefined;
                }
            }
            if (!meter) delete result.imageRequests;
            record(agent, 'bridge/turn_end', result, { status: result.stopReason === 'cancelled' ? 'cancelled' : 'completed', result });
        } catch (error) { failSession(agent, error); }
    }).catch(async (error) => {
        client.returns = undefined;
        if (client.failure && agent.status === 'error') return;
        if (unwritable.has(agent)) return;
        try { record(agent, 'bridge/error', { message: error.message }, { status: 'error', error: error.message }); }
        catch (failure) { failSession(agent, failure); return; }
        // Dedicated processes stop as before. A shared handle first tries
        // to cancel and close just its own timed-out session.
        await client.stop({ cancelTurn: error.message === 'ACP timeout: session/prompt' });
    });
    const receipt = snapshot(agent, agent.events.length);
    if (prepared) {
        receipt.promptSeq = promptSeq;
        receipt.attachments = prepared.attachments;
    }
    return receipt;
}

function checkPrompt(agent, prompt, attachments) {
    if (typeof prompt !== 'string' || (!prompt.trim() && !attachments)) throw new Error('A nonempty prompt is required');
    // Never send an unsupported UI slash command as an ordinary paid prompt.
    const command = prompt.trim().match(/^\/(usage|context)\b/)?.[1];
    if (command && !agent.availableCommands?.some(item => item.name === command)) throw new Error(`ACP agent does not advertise /${command}`);
}

const recovering = [...agents.values()].filter((agent) => agent.status !== 'closed' && (agent.status !== 'error' || agent.recovery));
for (const agent of recovering) {
    agent.recovery = { ...agent.recovery, previousStatus: agent.recovery?.phase !== 'ready' && agent.recovery?.previousStatus || agent.status, phase: 'queued' };
    agent.status = 'starting';
}

const server = createServer(async function handleRequest(req, res) {
    try {
        if (req.headers.host !== `127.0.0.1:${server.address().port}`) {
            res.writeHead(403).end();
            return;
        }
        if (req.method === 'GET' && req.url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
            res.end(await readFile(path.join(root, 'panel.html')));
            return;
        }
        if (req.headers.authorization !== `Bearer ${token}`) {
            res.writeHead(401).end();
            return;
        }
        if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
            res.writeHead(403).end();
            return;
        }
        if (req.method === 'GET' && req.url === '/health') {
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end('{"ready":true}');
            return;
        }
        if (leases && req.method === 'GET' && req.url === '/lease') {
            clearTimeout(idleShutdown);
            leases.add(res);
            res.once('close', function hostDisconnected() {
                leases.delete(res);
                if (!leases.size) idleShutdown = setTimeout(shutdown, 5000);
            });
            res.writeHead(200, { 'Cache-Control': 'no-store' });
            res.flushHeaders();
            return;
        }
        if (req.method !== 'POST' || req.url !== '/tool') {
            res.writeHead(404).end();
            return;
        }
        req.setEncoding('utf8');
        let body = '';
        for await (const chunk of req) {
            body += chunk;
            if (body.length > 100000) throw new Error('Request too large');
        }
        const { name, arguments: args } = JSON.parse(body);
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        const result = await invoke(name, args, controller.signal);
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(result));
    } catch (error) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
    }
});
server.listen(0, '127.0.0.1', async function ready() {
    const url = `http://127.0.0.1:${server.address().port}`;
    await writeFile(path.join(stateRoot, '.local.json'), JSON.stringify({ url, token, pid: process.pid, managed: Boolean(leases), sessionConfig: true, agentAttachments: true }, null, 4));
    // Startup gets a longer window for the first host to attach. The short
    // disconnect grace lets MCP reconnect without interrupting other chats.
    if (leases && !leases.size) idleShutdown ??= setTimeout(shutdown, 30000);
    console.log(JSON.stringify({ ready: true, url, pid: process.pid, fixture }));
    // Serve the registry while providers reconnect. Starting sessions reject input.
    // Loading never replays prompts or previous permission decisions.
    // Independent providers can recover concurrently. Serialize each provider's
    // loads to keep its initialization and early notifications isolated.
    await Promise.all([...new Set(recovering.map(agent => agent.provider))].map(async provider => {
        const startupCatalogs = new Map();
        for (const agent of recovering.filter(item => item.provider === provider)) {
            try { await dshCatalog.recover(agent, startupCatalogs); }
            catch (error) { failSession(agent, error); }
        }
    }));
});
function shutdown() {
    for (const meter of Object.values(meters)) meter.close?.();
    for (const agent of batches.keys()) flushStream(agent);
    for (const pool of Object.values(pools)) {
        try { pool?.stop(); }
        catch (error) { console.warn('Could not stop shared ACP process:', error.message); }
    }
    for (const agent of agents.values()) {
        if (agent.client?.shared) continue;
        try { agent.client?.stop(); }
        catch (error) { console.warn('Could not stop ACP process:', error.message); }
    }
    server.close();
    writer.close();
    process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
