import { mkdirSync, readdirSync, readFileSync, writeFileSync, appendFileSync, renameSync, truncateSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';

export function applySessionEvent(agent, event) {
    const update = event.params?.update;
    if (event.params?.configOptions) agent.configOptions = event.params.configOptions;
    if (update?.sessionUpdate === 'config_option_update') agent.configOptions = update.configOptions;
    if (update?.sessionUpdate === 'available_commands_update') agent.availableCommands = update.availableCommands;
    if (update?.sessionUpdate === 'usage_update') agent.contextUsage = update;
    if (['bridge/closed', 'bridge/archive_cleanup'].includes(event.method) && event.params?.archive) agent.archive = event.params.archive;
    if (event.method === 'bridge/session_updated') Object.assign(agent, event.params);
    if (event.method === 'bridge/configuration_pending') agent.pendingConfiguration = event.params.pendingConfiguration;
    if (event.method === 'bridge/configured' && event.params.confirmed) delete agent.pendingConfiguration;
    if (event.method === 'bridge/prompt') agent.preparation = false;
    agent.events.push(event);
}

function serializable(agent) {
    const { client, pendingPermissions, ...saved } = agent;
    return saved;
}

// Each session has an atomic checkpoint followed by flushed event records. Streaming
// appends do not rewrite its complete transcript, and never persist live approval handles.
export class SessionStore {
    constructor(directory) {
        this.directory = directory;
        this.index = path.join(directory, '.index');
        mkdirSync(this.index, { recursive: true });
    }

    file(id) {
        if (!/^[a-f\d-]{36}$/i.test(id)) throw new Error('Invalid persisted session id');
        return path.join(this.directory, `${id}.jsonl`);
    }

    checkpoint(agent) {
        const file = this.file(agent.id);
        writeFileSync(`${file}.tmp`, JSON.stringify({ snapshot: serializable(agent) }) + '\n', { flush: true });
        renameSync(`${file}.tmp`, file);
    }

    append(agent, event) {
        this.writeBatch(agent.id, [this.encode(agent, event)]);
    }

    encode(agent, event) {
        const state = { status: agent.status, sessionId: agent.sessionId, error: agent.error ?? null, result: agent.result ?? null, recovery: agent.recovery ?? null };
        if (event.method === 'bridge/recovered') {
            state.info = agent.info;
            state.availableCommands = agent.availableCommands;
        }
        return JSON.stringify({ event, state }) + '\n';
    }

    writeBatch(id, lines) {
        appendFileSync(this.file(id), lines.join(''), { flush: true });
    }

    // Closed archives cannot change without a journal append. Cache only
    // list fields, and validate the index before deferring full JSON parsing.
    indexArchive(agent) {
        if (agent.status !== 'closed') return;
        const { id, name, status, provider, owner, origin, pinned, preparation, sessionId, cwd, worktree, archive } = agent;
        const file = path.join(this.index, id + '.json');
        try {
            const { size, mtimeMs } = statSync(this.file(id));
            const summary = { id, name, status, provider, owner, origin, pinned, preparation, sessionId, cwd, worktree, archive, savedCursor: agent.events.length };
            writeFileSync(file + '.tmp', JSON.stringify({ size, mtimeMs, summary }));
            renameSync(file + '.tmp', file);
        } catch (error) { console.warn('Archive index skipped:', error.code); }
    }

    load(lazy = false) {
        return readdirSync(this.directory).filter(file => file.endsWith('.jsonl')).map(file => {
            const id = file.slice(0, -6);
            const index = path.join(this.index, id + '.json');
            if (lazy && existsSync(index)) {
                try {
                    const { size, mtimeMs, summary } = JSON.parse(readFileSync(index, 'utf8'));
                    const info = statSync(this.file(id));
                    if (summary.id === id && summary.status === 'closed' && Number.isInteger(summary.savedCursor)
                        && info.size === size && info.mtimeMs === mtimeMs) return summary;
                } catch { /* Rebuild a missing or stale index from the journal. */ }
            }
            const agent = this.read(id);
            if (lazy && agent.status === 'closed') {
                this.indexArchive(agent);
                agent.savedCursor = agent.events.length;
                delete agent.events;
            }
            return agent;
        });
    }

    read(id) {
        const journal = this.file(id);
        const file = path.basename(journal);
        const bytes = readFileSync(journal);
        // A killed writer may leave an unterminated final record. Do not accept it,
        // nor silently skip corruption in an earlier committed record.
        const end = bytes.lastIndexOf(10) + 1;
        const lines = bytes.subarray(0, end).toString('utf8').split('\n').filter(Boolean);
        let agent;
        for (const line of lines) {
            const row = JSON.parse(line);
            if (row.snapshot) agent = row.snapshot;
            else {
                if (!agent || row.event.seq !== agent.events.length + 1) throw new Error(`Invalid session journal: ${file}`);
                applySessionEvent(agent, row.event);
                Object.assign(agent, row.state);
            }
        }
        if (!agent || path.basename(this.file(agent.id)) !== file) throw new Error(`Invalid session checkpoint: ${file}`);
        delete agent.pendingPermissions;
        // Repair only an incomplete tail. Rewriting every full transcript
        // before the bridge starts listening penalizes large archives.
        if (end !== bytes.length) truncateSync(journal, end);
        return agent;
    }
}
