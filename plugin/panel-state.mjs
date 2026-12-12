// Duplicate deltas cannot duplicate tokens or transcript rows. Selection refreshes
// request the latest window even when an immediately displayed cache exists.
export function panelSyncArgs(state, selected, revision, loadLegacyHistory = false, latest = false) {
    const current = state && state.id === selected;
    // A bridge left running across an upgrade may still return oldest-first pages.
    if (!latest && current && state.hasMore && state.startCursor === undefined && !loadLegacyHistory) return { revision };
    const incremental = current && !latest && (!state.hasMore || loadLegacyHistory);
    return { id: selected, after: incremental ? state.cursor : undefined, status: incremental ? state.status : undefined, revision, recent: true, compact: true };
}

// Some earlier bridges page a large delta forward even in recent mode. Discard
// that intermediate page and ask once for the tail before publishing any rows.
export async function readPanelUpdate(sync, args) {
    const result = await sync(args);
    if (!args.recent || !result.agent?.hasMore || result.agent.startCursor === undefined) return result;
    const tail = await sync({ id: args.id, recent: true, compact: true, revision: args.revision });
    if (!tail.agent || tail.agent.hasMore) throw new Error('无法定位最新记录，请刷新会话或更新桥接服务');
    return { ...tail, agent: { ...tail.agent, replace: true } };
}

// Retain only a few compact recent windows, never complete loaded histories or
// approval payloads. This keeps switching responsive without growing per session.
export function createPanelCache() {
    const entries = new Map();
    const encoder = new TextEncoder();
    const maxBytes = 256 * 1024;
    return {
        remember(state) {
            if (!state || state.hasMore || !Number.isInteger(state.cursor)) return;
            entries.delete(state.id);
            const events = state.events.slice(-200);
            const cached = { ...state, events: [], pendingPermissions: [], replace: false, hasMore: false };
            // Leave room for the new start cursor and array punctuation.
            let bytes = encoder.encode(JSON.stringify(cached)).length + 64;
            let start = events.length;
            for (let index = events.length - 1; index >= 0; index--) {
                const size = encoder.encode(JSON.stringify(events[index])).length + 1;
                if (bytes + size > maxBytes) break;
                bytes += size;
                start = index;
            }
            if (bytes > maxBytes || (events.length && start === events.length)) return;
            cached.events = events.slice(start);
            cached.startCursor = cached.events.length ? cached.events[0].seq - 1 : state.cursor;
            entries.set(state.id, cached);
            while (entries.size > 4) entries.delete(entries.keys().next().value);
        },
        get(id) {
            const cached = entries.get(id);
            if (!cached) return;
            entries.delete(id);
            entries.set(id, cached);
            return cached;
        }
    };
}

export function mergePanelState(previous, incoming) {
    if (!incoming) return previous;
    if (!previous || previous.id !== incoming.id || incoming.replace) return incoming;
    if (incoming.cursor < previous.cursor) return previous;
    const added = incoming.events.filter((event) => event.seq > previous.cursor);
    if (!added.length) return { ...incoming, startCursor: previous.startCursor, events: previous.events };
    const events = [...previous.events, ...added];
    // Trim two pages back to one. A reader looking at history
    // holds a separate window, and forward-only clients must keep their prefix.
    if (Number.isInteger(previous.startCursor) && events.length > 400) {
        const recent = events.slice(-200);
        const prompt = recent.findIndex(event => event.method === 'bridge/prompt');
        const tail = prompt > 0 ? recent.slice(prompt) : recent;
        return { ...incoming, startCursor: tail[0].seq - 1, events: tail };
    }
    return { ...incoming, startCursor: previous.startCursor, events };
}

export function prependPanelHistory(state, page) {
    if (!state || page?.id !== state.id || page.cursor !== state.startCursor || !Number.isInteger(page.startCursor) || page.startCursor >= page.cursor) return state;
    const events = [...page.events, ...state.events];
    if (state.historyWindow && events.length > 800) events.length = 800;
    return { ...state, startCursor: page.startCursor, cursor: events.at(-1).seq, events };
}

// Keep a contiguous window in either direction. Only discard distant rows
// when the bridge supports reloading the other side of the window.
export function appendPanelHistory(state, page) {
    if (!state || page?.id !== state.id || page.startCursor !== state.cursor || !page.events?.length) return state;
    const newer = page.events.filter(event => event.seq <= state.readerEnd);
    if (!newer.length || newer[0].seq !== state.cursor + 1) return state;
    const events = [...state.events, ...newer].slice(-800);
    return { ...state, startCursor: events[0].seq - 1, cursor: events.at(-1).seq, events };
}

export function pollDelay({ hidden, active, failures = 0 }) {
    if (hidden) return null;
    if (failures) return Math.min(60000, 2000 * 2 ** Math.min(failures, 5));
    return active ? 2000 : 15000;
}
