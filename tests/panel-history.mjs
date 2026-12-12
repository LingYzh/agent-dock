import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { guardState, waitForChange, wakeReaders } from '../plugin/bridge-lifetime.mjs';
import { panelSync } from '../plugin/panel-sync.mjs';
import { panelDetail } from '../plugin/panel-detail.mjs';
import { searchHistory, exportHistory } from '../plugin/panel-history.mjs';
import { appendPanelHistory, prependPanelHistory } from '../plugin/panel-state.mjs';
import { usageSummary } from '../plugin/usage.mjs';

const directory = await mkdtemp(fileURLToPath(new URL('../.qa/history-', import.meta.url)));
const guard = await guardState(directory);
try { await assert.rejects(guardState(directory), { code: 'EADDRINUSE' }); }
finally {
    const closed = once(guard, 'close');
    guard.close();
    await closed;
}
const events = [];
const agent = { id: randomUUID(), name: 'Test', events, status: 'running' };
const registry = new Map([[agent.id, agent]]);
const args = { id: agent.id, compact: true, recent: true, stable: true };
function add(method, params) {
    events.push({ seq: events.length + 1, method, params });
}
function chunk(text) {
    add('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { text } } });
}
const signal = new AbortController();
const waiting = waitForChange(agent, 0, 3000, signal.signal);
signal.abort();
await waiting;
const wake = waitForChange(agent, 0, 3000);
add('bridge/prompt', { text: 'Test search' });
wakeReaders(agent);
await wake;
chunk('跨分');
chunk('片文本');
const huge = '大'.repeat(80000) + 'target' + '字'.repeat(120000);
chunk(huge);
add('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 't', title: 'Read', rawOutput: { output: 'needle' }, rawInput: { hidden: 'private-input' } } });
add('session/update', { update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'context', description: 'x'.repeat(500000) }] } });
add('bridge/permission_pending', { secret: 'private-approval' });
const first = panelSync(registry, args);
assert.ok(Buffer.byteLength(JSON.stringify(first)) < 16000);
assert.equal(first.agent.events[3].textRef.length, huge.length);
assert.equal(panelDetail(agent, { seq: 4, source: 'text', offset: 80000 }).text.slice(0, 6), 'target');
assert.match(panelDetail(agent, { seq: 7, source: 'event' }).text, /private-approval/);
for (const [query, seq] of [['分片文', 2], ['TARGET', 4], ['needle', 5]]) {
    const found = await searchHistory(agent, { query });
    assert.deepEqual(found.matches.map(hit => hit.seq), [seq]);
}
const exported = await exportHistory(agent, directory);
const md = await readFile(exported.file, 'utf8');
assert.match(md, /跨分片文本/);
assert.ok(md.includes(huge));
assert.match(md, /needle/);
assert.doesNotMatch(md, /private-input|private-approval/);
const memo = {};
usageSummary(agent, memo);
for (let i = 0; i < 8000; i++) {
    add('bridge/prompt', { text: 'turn ' + i });
    chunk('reply ' + i);
    add('bridge/turn_end', { stopReason: 'end_turn', usage: { totalTokens: 20 } });
}
assert.deepEqual(usageSummary(agent, memo), usageSummary(agent));
assert.equal(panelSync(registry, { ...args, revision: first.revision }).agents, undefined);
const hits = await searchHistory(agent, { query: 'reply' });
const more = await searchHistory(agent, { query: 'reply', before: hits.before });
assert.equal(hits.matches.length, 40);
assert.equal(more.matches[0].seq, hits.matches.at(-1).seq - 3);
await assert.rejects(searchHistory(agent, { query: 'missing' }, signal.signal), { name: 'AbortError' });

let window = { ...panelSync(registry, args).agent, readerEnd: events.length };
let pages = 0;
function verify() {
    assert.ok(window.events.length <= 800);
    assert.equal(window.events.length, window.cursor - window.startCursor);
    assert.ok(window.events.every((event, index) => event.seq === window.startCursor + index + 1));
}
while (window.startCursor > 0) {
    const page = panelSync(registry, { ...args, before: window.startCursor }).agent;
    window = prependPanelHistory(window, page);
    verify();
    assert.ok(++pages < 150);
}
assert.ok(pages > 100);
const end = window.readerEnd;
chunk('arrived after reading started');
let forwards = 0;
while (window.cursor < end) {
    const page = panelSync(registry, { ...args, from: window.cursor }).agent;
    window = appendPanelHistory(window, page);
    verify();
    assert.ok(++forwards < 150);
}
assert.equal(window.cursor, end);
console.log(JSON.stringify({ passed: true, pages, forwards, maxWindow: 800, searchAndExport: true, lockAndWake: true }));
