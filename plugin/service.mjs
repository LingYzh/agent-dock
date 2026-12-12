import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { guardState, createDiagnostics, wakeReaders, waitForChange } from './bridge-lifetime.mjs';
import { AcpClient } from './acp.mjs';
import { AcpSessionPool } from './acp-pool.mjs';
import { initializeParams } from './identity.mjs';
import { providers, providerList } from './providers.mjs';
import { acquireDsh } from './dsh.mjs';
import { configureSession, sessionDefaults, needsModelSelection } from './session-config.mjs';
import { stateRoot } from './paths.mjs';
import { SessionStore, applySessionEvent } from './session-store.mjs';
import { restoreSession, sessionParams } from './session-recovery.mjs';
import { archiveSession } from './session-archive.mjs';
import { panelSync } from './panel-sync.mjs';
import { searchHistory, exportHistory } from './panel-history.mjs';
import { panelDetail } from './panel-detail.mjs';
import { createSessionWorktree } from './worktree.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(stateRoot, 'work/fixture');
const evidence = path.join(stateRoot, 'work/evidence');
await mkdir(fixture, { recursive: true });
await mkdir(evidence, { recursive: true });
const writer = await guardState(stateRoot);
const agents = new Map();
const store = new SessionStore(path.join(stateRoot, 'work/sessions'));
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
    agent.cwd ||= fixture;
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
        agent.cwd ||= fixture;
        agents.set(id, agent);
    }
    archives.delete(id);
    archives.set(id, agent);
    if (archives.size > 4) {
        const [key, old] = archives.entries().next().value;
        archives.delete(key);
        const { name, owner, provider, sessionId, cwd, worktree, archive, pinned, preparation } = old;
        agents.set(key, { id: key, name, owner, provider, sessionId, cwd, worktree, archive, pinned, preparation, status: 'closed', savedCursor: old.events.length });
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
    return { pinned: agent.pinned, preparation: agent.preparation, id: agent.id, name: agent.name, provider: agent.provider || 'agy', owner: agent.owner, status: agent.status, sessionId: agent.sessionId,
        cwd: agent.cwd, worktree: agent.worktree, archive: agent.archive, info: agent.info, configOptions: agent.configOptions, result: agent.result, recovery: agent.recovery,
        availableCommands: agent.availableCommands || [], contextUsage: agent.contextUsage,
        pendingPermissions: agent.client?.permissionSnapshots() || [],
        error: agent.error, events: agent.events.slice(after, end), cursor: end, sourceCursor: total, hasMore: end < total };
}

async function createClient(agent, replaying = false) {
    const provider = providers[agent.provider];
    if (!provider) throw new Error('Unknown saved ACP provider');
    if (!provider.command) throw new Error('Antigravity CLI was not found. Install agy.exe or configure AGY_BIN / install.ps1 -AgyBin. Claude Code can be used independently.');
    function onEvent(method, params) {
        if (agent.status === 'closed' || unwritable.has(agent)) return;
        if (client.replaying) {
            if (params?.update?.sessionUpdate === 'available_commands_update') agent.availableCommands = params.update.availableCommands;
            return;
        }
        try {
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
        ? await acquireDsh(provider, fixture, handlers, pools)
        : pool ? pool.acquire(handlers)
        : new AcpClient(provider.command, agent.cwd, onEvent, { ...provider, onPermission });
    client.replaying = replaying;
    return client;
}

async function invoke(name, args = {}, signal) {
    if (args.id) materialize(args.id);
    if (signal?.aborted) throw signal.reason;
    if (name === 'panel_sync') return panelSync(agents, args);
    if (name === 'agent_list' || name === 'open_panel') {
        const list = [...agents.values()].map(agent => {
            if (name === 'agent_list' && args.detailed) {
                const full = materialize(agent.id);
                return { ...snapshot(full, full.events.length), events: undefined };
            }
            const { id, name: label, owner, status, provider, pinned, preparation } = agent;
            return { id, name: label, owner, status, provider: provider || 'agy', pinned, preparation,
                cursor: agent.savedCursor ?? agent.events.length, pendingCount: agent.client?.permissionSnapshots().length ?? 0 };
        });
        return { providers: providerList(), agents: list };
    }
    if (name === 'agent_spawn') {
        const providerId = args.provider || 'agy';
        const provider = providers[providerId];
        if (providerId === 'dsh' && !provider) throw new Error('DSH 未配置，请在 Agent Dock 安装目录下安装独立的 DSH 运行时并配置原生 ACP profile');
        if (!Object.hasOwn(providers, providerId)) throw new Error('Unknown ACP provider');
        if (!provider.command) throw new Error('Antigravity CLI was not found. Run install.ps1 -CheckOnly for setup instructions, or select Claude Code.');
        const agent = { id: randomUUID(), preparation: args.preparation === true, name: args.name || `${provider.name} 子代理`, provider: providerId, owner: args.owner || 'agent-dock', cwd: fixture, status: 'starting', events: [] };
        if (args.worktreeRepo !== undefined) {
            agent.worktree = await createSessionWorktree(stateRoot, args.worktreeRepo, agent.id);
            agent.cwd = agent.worktree.path;
        }
        // Preserve the requested model even if the process dies between session/new
        // (provider defaults) and configuration confirmation.
        const requested = sessionDefaults(provider, args);
        agent.recovery = { phase: 'creating', previousStatus: 'idle', requested };
        agents.set(agent.id, agent);
        store.checkpoint(agent);
        try {
            agent.client = await createClient(agent);
            agent.info = await agent.client.request('initialize', initializeParams());
            const session = await agent.client.request('session/new', sessionParams(agent), 60000);
            agent.sessionId = session.sessionId;
            agent.configOptions = session.configOptions;
            store.checkpoint(agent);
            await configureSession(agent, requested);
            agent.status = 'idle';
            agent.recovery = undefined;
            record(agent, 'bridge/session_ready', { sessionId: agent.sessionId, configOptions: agent.configOptions });
            return snapshot(agent);
        } catch (error) {
            agent.status = 'error';
            agent.error = error.message;
            await agent.client?.stop();
            record(agent, 'bridge/error', { message: error.message });
            // A failed picker probe has no handle in the panel to dismiss it.
            // Keep its diagnostic in the preparation archive, never retry it as a chat.
            if (agent.preparation && !agent.worktree) {
                delete agent.client;
                await archiveSession(agent, record);
            }
            if (agent.worktree) throw new Error(`${error.message}；worktree 已保留：${agent.cwd}`, { cause: error });
            throw error;
        }
    }
    const agent = agents.get(args.id);
    if (!agent) throw new Error('Unknown agent id');
    if (name === 'panel_manage') {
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
    if (name === 'agent_configure') {
        if (!['idle', 'completed', 'cancelled'].includes(agent.status)) throw new Error(`Cannot configure in state ${agent.status}`);
        const previous = agent.status;
        agent.status = 'configuring';
        try { await configureSession(agent, args); }
        finally {
            if (agent.status === 'configuring') {
                agent.status = previous;
                record(agent, 'bridge/configured', { configOptions: agent.configOptions });
            }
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
        if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error('A nonempty prompt is required');
        // Do not send an unsupported UI slash command to the model as an ordinary paid prompt.
        const command = args.prompt.trim().match(/^\/(usage|context)\b/)?.[1];
        if (command && !agent.availableCommands?.some((item) => item.name === command)) throw new Error(`ACP agent does not advertise /${command}`);
        record(agent, 'bridge/prompt', { text: args.prompt }, { status: 'running', result: undefined });
        const client = agent.client;
        client.request('session/prompt', { sessionId: agent.sessionId, prompt: [{ type: 'text', text: args.prompt }] }, 600000).then((result) => {
            if (client.failure && agent.status === 'error') return;
            client.cancelPermissions('turn_ended');
            if (unwritable.has(agent)) return;
            try {
                record(agent, 'bridge/turn_end', result, { status: result.stopReason === 'cancelled' ? 'cancelled' : 'completed', result });
            } catch (error) { failSession(agent, error); }
        }).catch(async (error) => {
            if (client.failure && agent.status === 'error') return;
            if (unwritable.has(agent)) return;
            try { record(agent, 'bridge/error', { message: error.message }, { status: 'error', error: error.message }); }
            catch (failure) { failSession(agent, failure); return; }
            // Dedicated processes stop as before. A shared handle first tries
            // to cancel and close just its own timed-out session.
            await client.stop({ cancelTurn: error.message === 'ACP timeout: session/prompt' });
        });
        return snapshot(agent, agent.events.length);
    }
    if (name === 'agent_cancel') {
        if (!['running', 'blocked'].includes(agent.status)) throw new Error('No running turn');
        record(agent, 'bridge/cancel_sent', {}, { status: 'cancelling' });
        agent.client.notify('session/cancel', { sessionId: agent.sessionId });
        return snapshot(agent, agent.events.length);
    }
    if (name === 'agent_close') {
        await archiveSession(agent, record);
        materialize(agent.id);
        return snapshot(agent, agent.events.length);
    }
    throw new Error('Unknown tool');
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
    await writeFile(path.join(stateRoot, '.local.json'), JSON.stringify({ url, token, pid: process.pid, managed: Boolean(leases) }, null, 4));
    // Startup gets a longer window for the first host to attach. The short
    // disconnect grace lets MCP reconnect without interrupting other chats.
    if (leases && !leases.size) idleShutdown ??= setTimeout(shutdown, 30000);
    console.log(JSON.stringify({ ready: true, url, pid: process.pid, fixture }));
    // Serve the registry while providers reconnect. Starting sessions reject input.
    // Loading never replays prompts or previous permission decisions.
    // Independent providers can recover concurrently. Serialize each provider's
    // loads to keep its initialization and early notifications isolated.
    await Promise.all([...new Set(recovering.map(agent => agent.provider))].map(async provider => {
        for (const agent of recovering.filter(item => item.provider === provider)) {
            try { await restoreSession(agent, createClient, record); }
            catch (error) { failSession(agent, error); }
        }
    }));
});
function shutdown() {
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
