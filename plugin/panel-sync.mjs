import { createHash } from 'node:crypto';
import { usageSummary } from './usage.mjs';
import { compactPanelEvent } from './panel-detail.mjs';
import { sessionSettings } from './session-config.mjs';
import { attachmentContext } from './attachment-context.mjs';

const maxEvents = 200;
const maxBytes = 256 * 1024;
const summaries = new WeakMap();

const toolIndexes = new WeakMap();

function projectPage(source, start, end, project, compact) {
    const events = source.slice(start, end).map(project);
    if (!compact || !events.some(event => event.params?.update?.sessionUpdate === 'tool_call_update')) return events;
    // Store changes only. Looking up the last label at this sequence must never
    // pick up a rename or status from a later page.
    const index = toolIndexes.get(source) ?? { cursor: 0, tools: new Map() };
    toolIndexes.set(source, index);
    while (index.cursor < end) {
        const event = source[index.cursor++];
        const update = event.params?.update;
        if (!['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) continue;
        const entries = index.tools.get(update.toolCallId) ?? [];
        const reset = update.sessionUpdate === 'tool_call';
        const meta = reset ? {} : { ...entries.at(-1)?.meta };
        let changed = reset;
        for (const field of ['title', 'name', 'kind']) {
            if (typeof update[field] !== 'string') continue;
            const value = update[field].slice(0, 512).replace(/[\uD800-\uDBFF]$/, '');
            if (meta[field] !== value) changed = true;
            meta[field] = value;
        }
        if (!changed) continue;
        entries.push({ seq: event.seq, meta });
        index.tools.set(update.toolCallId, entries);
    }
    return events.map(event => {
        const update = event.params?.update;
        if (update?.sessionUpdate !== 'tool_call_update') return event;
        const entries = index.tools.get(update.toolCallId);
        if (!entries) return event;
        let lo = 0;
        let hi = entries.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (entries[mid].seq <= event.seq) lo = mid + 1;
            else hi = mid;
        }
        if (!lo) return event;
        return { ...event, params: { ...event.params, update: { ...entries[lo - 1].meta, ...update } } };
    });
}

function recentPage(events, end, project, compact) {
    const first = Math.max(0, end - maxEvents);
    const candidates = projectPage(events, first, end, project, compact);
    let offset = candidates.length;
    let bytes = 0;
    while (offset > 0) {
        const size = Buffer.byteLength(JSON.stringify(candidates[offset - 1]));
        if (offset < candidates.length && bytes + size > maxBytes) break;
        offset--;
        bytes += size;
    }
    // Prefer a prompt boundary, but still page through a single very long turn.
    const boundary = candidates.slice(offset).findIndex((event) => event.method === 'bridge/prompt');
    if (first + offset > 0 && boundary > 0) offset += boundary;
    return { startCursor: first + offset, cursor: end, events: candidates.slice(offset) };
}

function fullUsage(agent) {
    const cached = summaries.get(agent);
    const cursor = agent.events.length;
    if (cached && cached.cursor <= cursor && cached.context === agent.contextUsage && cached.commands === agent.availableCommands) {
        // Streaming text and tool updates cannot change a completed turn's
        // totals. Only scan the new events until a usage source changes.
        while (cached.cursor < cursor) {
            const event = agent.events[cached.cursor];
            const type = event.params?.update?.sessionUpdate;
            if ((event.method === 'bridge/prompt' && event.at) || event.method === 'bridge/turn_end' ||
                (type === 'agent_message_chunk' && cached.memo.timing && !cached.memo.timing.done && cached.memo.timing.seconds === undefined && event.params.update.content?.text) ||
                type === 'usage_update' || type === 'available_commands_update') break;
            cached.cursor++;
        }
        if (cached.cursor === cursor) return cached.summary;
    }
    const memo = cached?.memo.cursor <= cursor ? cached.memo : {};
    const summary = usageSummary(agent, memo);
    summaries.set(agent, { cursor, memo, context: agent.contextUsage, commands: agent.availableCommands, summary });
    return summary;
}

// Older panels keep their forward-only wire contract. New panels request a recent
// window once and use a separate backwards cursor when the reader asks for history.
export function panelSync(registry, args = {}) {
    const agents = [...registry.values()].map(agent => ({
        id: agent.id, name: agent.name, provider: agent.provider || 'agy', status: agent.status,
        pinned: agent.pinned, origin: agent.origin, preparation: agent.preparation, cursor: agent.savedCursor ?? agent.events.length
    }));
    const roster = args.stable ? agents.map(({ cursor, ...fields }) => fields) : agents;
    const revision = createHash('sha256').update(JSON.stringify(roster)).digest('hex').slice(0, 16);
    const response = { revision };
    if (args.revision !== revision) response.agents = agents;
    const agent = registry.get(args.id);
    if (!agent) return response;
    const cursor = agent.events.length;
    const project = args.compact ? compactPanelEvent : (event) => event;
    if (args.recent && Number.isInteger(args.before) && args.before > 0 && args.before <= cursor) {
        return { ...response, agent: { id: agent.id, ...recentPage(agent.events, args.before, project, args.compact) } };
    }
    if (Number.isInteger(args.from) && args.from >= 0 && args.from < cursor) {
        const page = [];
        let bytes = 0;
        for (const event of projectPage(agent.events, args.from, Math.min(cursor, args.from + maxEvents), project, args.compact)) {
            bytes += Buffer.byteLength(JSON.stringify(event));
            if (page.length && bytes > maxBytes) break;
            page.push(event);
        }
        return { ...response, agent: { id: agent.id, startCursor: args.from, cursor: args.from + page.length, events: page } };
    }
    if (args.after === cursor && args.status === agent.status) return response;
    const validAfter = Number.isInteger(args.after) && args.after >= 0 && args.after <= cursor;
    const after = validAfter ? args.after : 0;
    const events = [];
    let bytes = 0;
    let latest = args.recent && (!validAfter || cursor - after > maxEvents) ? recentPage(agent.events, cursor, project, args.compact) : null;
    const forward = latest ? [] : projectPage(agent.events, after, Math.min(cursor, after + maxEvents), project, args.compact);
    for (const event of forward) {
        const size = Buffer.byteLength(JSON.stringify(event));
        // An individual event must remain intact, even if it exceeds the page budget.
        if (events.length && bytes + size > maxBytes) break;
        events.push(event);
        bytes += size;
    }
    // Live views must not replay a large backlog one page at a time. Reset to
    // the tail if the missed updates exceed either one page's event or byte cap.
    if (args.recent && !latest && (events.at(-1)?.seq ?? after) < cursor) latest = recentPage(agent.events, cursor, project, args.compact);
    const next = latest?.cursor ?? events.at(-1)?.seq ?? after;
    const usage = args.recent ? fullUsage(agent) : undefined;
    response.agent = {
        id: agent.id, name: agent.name, provider: agent.provider || 'agy', origin: agent.origin, status: agent.status,
        sessionId: agent.sessionId, cwd: agent.cwd, worktree: agent.worktree, ...sessionSettings(agent), archive: agent.archive, info: { protocolVersion: agent.info?.protocolVersion },
        attachmentContext: attachmentContext(agent),
        configOptions: args.stable && !args.choices ? agent.configOptions?.map(({ id, category, currentValue, options }) => ({
            id, category, currentValue, options: options?.filter(option => option.value === currentValue).map(({ value, name, group, modelProvider }) => ({ value, name, group, modelProvider }))
        })) : agent.configOptions, availableCommands: (agent.availableCommands || []).map(({ name }) => ({ name })),
        contextUsage: args.stable ? undefined : agent.contextUsage, pendingPermissions: agent.client?.permissionSnapshots() || [],
        pinned: agent.pinned, preparation: agent.preparation, pendingConfiguration: agent.pendingConfiguration,
        recovery: agent.recovery?.phase === 'needs_model' ? { phase: 'needs_model' } : null,
        error: args.stable ? agent.error?.slice(0, 2048) : agent.error, result: args.stable ? undefined : agent.result, events: latest?.events ?? events, cursor: next, sourceCursor: cursor, hasMore: next < cursor,
        ...(args.recent ? { startCursor: latest?.startCursor ?? after, usage } : {}),
        ...(args.compact ? { detailAvailable: true, historyWindow: true } : {}),
        replace: Boolean(latest) || after !== args.after
    };
    return response;
}
