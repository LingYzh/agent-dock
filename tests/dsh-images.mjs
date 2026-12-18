import assert from 'node:assert/strict';
import { apply, requestImages } from '../plugin/dsh-usage.mjs';
import { attachmentContext } from '../plugin/attachment-context.mjs';

const image = { type: 'input_image', image_url: 'data:image/png;base64,YWI=' };
const responses = { input: [
    { role: 'user', content: [image, image, { type: 'input_image', file_id: 'file_private' }] },
    { type: 'function_call_output', output: [image, { type: 'input_image', image_url: 'https://example.invalid/img' }] },
    { role: 'user', content: [{ type: 'input_text', text: JSON.stringify(image) }] }
] };
const messages = { messages: [{ role: 'user', content: [
    { type: 'image', source: { type: 'file', file_id: 'file_private' } },
    { type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', data: 'YQ==' } }] }
] }] };
assert.deepEqual(requestImages(responses, 'responses'), {
    protocol: 'responses', inlineBytes: 6, inlineCount: 3, fileCount: 1, urlCount: 1
});
assert.deepEqual(requestImages(messages, 'messages'), {
    protocol: 'messages', inlineBytes: 1, inlineCount: 1, fileCount: 1, urlCount: 0
});
assert.equal(requestImages({ input: [{ type: 'input_image', image_url: 'data:image/png;base64,??' }] }, 'responses'), undefined);

const original = globalThis.fetch;
const write = process.stdout.write;
const rows = [];
let collect;
let dispose;
try {
    process.stdout.write = function capture(line) {
        const event = JSON.parse(line);
        assert.equal(event.method, 'dock/dsh_usage');
        rows.push(event.params);
        return true;
    };
    globalThis.fetch = async () => new Response('data: {"type":"response.completed","response":{"usage":{"input_tokens":5}}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
    apply({
        effect(fn) { dispose = fn(); },
        on(name, fn) { assert.equal(name, 'llm/stream'); collect = fn; }
    });
    async function probe(sessionId, protocol, purpose, key = sessionId) {
        const options = { sessionId, purpose, model: 'same', provider: 'route-a' };
        const stream = collect(options, async function* next() {
            const body = protocol === 'messages' ? messages : { ...responses, prompt_cache_key: key };
            const response = await fetch('http://127.0.0.1/v1/' + protocol, {
                headers: { 'x-deepseek-harness-session-id': key }, body: JSON.stringify(body)
            });
            assert.match(await response.text(), /response.completed/);
            yield { type: 'usage', usage: { totalTokens: 9, outputTokens: 2 } };
        });
        for await (const chunk of stream) assert.equal(chunk.type, 'usage');
    }
    await Promise.all([probe('a', 'responses'), probe('a', 'messages', 'compaction'), probe('b', 'messages'),
        probe('mismatch', 'responses', undefined, 'a')]);
    const retried = collect({ sessionId: 'retry', provider: 'route-a', model: 'same' }, async function* next() {
        for (const key of ['retry', 'retry', 'wrong']) {
            const response = await fetch('http://127.0.0.1/v1/messages', {
                headers: { 'x-deepseek-harness-session-id': key }, body: JSON.stringify(messages)
            });
            await response.text();
        }
        yield { type: 'usage', usage: { totalTokens: 12, outputTokens: 2 } };
    });
    for await (const chunk of retried) assert.equal(chunk.type, 'usage');
} finally {
    dispose?.();
    globalThis.fetch = original;
    process.stdout.write = write;
}
assert.equal(rows.length, 5);
const retries = rows.find(row => row.sessionId === 'retry').usage;
assert.equal(retries.imageRequest, undefined);
assert.deepEqual(retries.imageAttempts.map(item => item?.inlineBytes), [1, 1, undefined]);
assert.equal(retries.totalTokens, 12);
assert.doesNotMatch(JSON.stringify(rows), /file_private|base64|example\.invalid/);
const main = rows.find(row => row.sessionId === 'a' && !row.usage.auxiliary).usage;
assert.equal(main.imageRequest.inlineBytes, 6);
assert.equal(main.inputTotalTokens, 5);
assert.equal(rows.find(row => row.sessionId === 'b').usage.imageRequest.inlineBytes, 1);
assert.equal(rows.find(row => row.sessionId === 'mismatch').usage.imageRequest, undefined);
const auxiliary = rows.find(row => row.usage.auxiliary).usage;
assert.equal(auxiliary.imageRequest, undefined);
const settings = { model: 'same', modelProvider: 'route-a' };
const agent = { provider: 'dsh', configOptions: [{ id: 'model', currentValue: '["route-a","same"]' }], events: [] };
const retriedContext = attachmentContext({ ...agent, events: [
    { method: 'bridge/prompt', params: { settings } },
    { method: 'bridge/turn_end', params: { requests: [retries, auxiliary] } }
] });
assert.equal(retriedContext.requestCount, 3);
assert.equal(retriedContext.lastRequest, undefined);
assert.equal(retriedContext.historyBytes, null);
assert.equal(attachmentContext(agent).historyBytes, 0);
agent.events.push({ method: 'bridge/prompt', params: { settings } },
    { method: 'bridge/turn_end', params: { requests: [main, main, auxiliary] } });
assert.equal(attachmentContext(agent).lastRequest.inlineBytes, 6);
assert.equal(attachmentContext(agent).historyBytes, null);
agent.pendingConfiguration = { model: '["route-b","same"]' };
assert.equal(attachmentContext(agent).lastRequest, undefined);
assert.equal(attachmentContext(agent).modelProvider, 'route-b');
delete agent.pendingConfiguration;
agent.events.push({ method: 'bridge/prompt', params: { settings } },
    { method: 'bridge/turn_end', params: { requests: [main, {}] } });
assert.equal(attachmentContext(agent).lastRequest, undefined);
assert.equal(attachmentContext(agent).historyBytes, null);
const earlyImage = attachmentContext({ ...agent, events: agent.events.slice(-2) });
assert.equal(earlyImage.lastRequest, undefined);
assert.equal(earlyImage.historyBytes, null);
console.log('DSH image measurements, tool results, stream isolation and route changes passed');
