import { mkdir, open } from 'node:fs/promises';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { toolOutput } from './panel-view.mjs';

// Only user-visible content belongs in a transcript. Session configuration,
// approval payloads, raw tool inputs and protocol envelopes stay in diagnostics.
function entry(event) {
    const update = event.params?.update;
    if (event.method === 'bridge/attachments') {
        return { role: '返回文件', text: [...event.params.attachments.map(file => file.name), ...event.params.warnings].join('\n') };
    }
    if (event.method === 'bridge/prompt') {
        const files = event.params.attachments?.map(file => file.name + (file.mode === 'inline' ? ' · 直接注入' : ' · 按需路径')) || [];
        return { role: '你', text: [event.params.text, ...files].filter(Boolean).join('\n') };
    }
    if (event.method === 'bridge/error') return { role: '错误', text: event.params.message };
    if (['agent_message_chunk', 'agent_thought_chunk'].includes(update?.sessionUpdate)) {
        return { role: update.sessionUpdate === 'agent_message_chunk' ? '助手' : '思考', text: update.content?.text || '', chunk: true };
    }
    if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
        const output = toolOutput(update);
        const title = update.title || update.name;
        return { role: '工具', text: [title, typeof output === 'string' ? output : JSON.stringify(output, null, 4)].filter(Boolean).join('\n') };
    }
}

export async function searchHistory(agent, { query, before }, signal) {
    if (typeof query !== 'string' || !query.trim() || query.length > 256) throw new Error('请填写 1 至 256 个字符');
    const term = query.trim().toLowerCase();
    const matches = [];
    const end = agent.events.length;
    let suffix = '';
    let role;
    // Carry the start of the next chunks across boundaries, including when
    // paging search results. Report one excerpt per matching source event.
    const limit = Math.min(end, (before ?? end + 1) - 1);
    for (let index = Math.min(end, limit + term.length + 64) - 1; index >= 0; index--) {
        if (index % 512 === 0) await setImmediate(undefined, { signal });
        const event = agent.events[index];
        const item = entry(event);
        if (!item) {
            if (['bridge/turn_end', 'bridge/recovered'].includes(event.method)) role = undefined;
            continue;
        }
        if (!item.chunk || item.role !== role) suffix = '';
        const text = item.text + suffix;
        role = item.role;
        suffix = item.chunk ? text.slice(0, term.length + 64) : '';
        if (index >= limit || !item.text) continue;
        const pos = text.toLowerCase().indexOf(term);
        if (pos < 0 || pos >= item.text.length) continue;
        matches.push({ seq: event.seq, role, tool: role === '工具', at: event.at, excerpt: text.slice(Math.max(0, pos - 48), pos + term.length + 64) });
        if (matches.length === 40) return { matches, before: index > 0 ? event.seq : null };
    }
    return { matches, before: null };
}

export async function exportHistory(agent, directory) {
    const end = agent.events.length;
    const name = agent.name;
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, 'agent-dock-' + agent.id + '-' + Date.now() + '.md');
    const handle = await open(file, 'wx', 0o600);
    let buffer = '# ' + name + '\n';
    let previous;
    let fence = '';
    try {
        for (let index = 0; index < end; index++) {
            const event = agent.events[index];
            const item = entry(event);
            if (!item) {
                if (['bridge/turn_end', 'bridge/recovered'].includes(event.method)) previous = undefined;
                continue;
            }
            if (!item.text) continue;
            if (!item.chunk || item.role !== previous) {
                buffer += fence + '\n\n## ' + item.role + (event.at ? ' · ' + event.at : '') + '\n\n';
                fence = '';
                if (item.role === '工具') {
                    let length = 3;
                    for (const match of item.text.matchAll(/^ {0,3}~{3,}/gm)) length = Math.max(length, match[0].length + 1);
                    const delimiter = '~'.repeat(length);
                    buffer += delimiter + 'text\n';
                    fence = '\n' + delimiter;
                }
            }
            buffer += item.text;
            previous = item.role;
            if (buffer.length >= 65536) {
                await handle.writeFile(buffer);
                buffer = '';
            } else if (index % 512 === 0) await setImmediate();
        }
        await handle.writeFile(buffer + fence + '\n');
        await handle.sync();
    } finally {
        await handle.close();
    }
    return { file, cursor: end };
}
