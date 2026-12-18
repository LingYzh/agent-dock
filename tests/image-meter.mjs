import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createImageMeter, enableImageMeters } from '../plugin/image-meter.mjs';
import { attachmentContext } from '../plugin/attachment-context.mjs';

const providers = { agy: { args: ['acp'] }, claude: {} };
assert.deepEqual(await enableImageMeters(providers, {}), {});
assert.deepEqual(providers, { agy: { args: ['acp'] }, claude: {} });
for (const endpoint of ['http://example.org', 'https://user:token@example.org', 'https://example.org/?key=demo', 'invalid']) {
    await assert.rejects(createImageMeter('claude', endpoint), /无效/);
}
const received = [];
const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push([req.url, req.headers.authorization, Buffer.concat(chunks).toString()]);
    res.writeHead(req.url.endsWith('?fail') ? 429 : 200, { 'content-type': 'text/event-stream' });
    res.write('data: hello\n');
    res.end('\n');
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const endpoint = 'http://127.0.0.1:' + server.address().port + '/base';
const agy = await createImageMeter('agy', endpoint);
const claude = await createImageMeter('claude', endpoint);
const first = randomUUID();
const second = randomUUID();
const prompt = [{ type: 'text', text: 'test' }];
const image = { type: 'image', source: { type: 'base64', data: 'AQI=' } };
const inline = { inlineData: { mimeType: 'image/png', data: 'AQI=' } };
const block = { role: 'user', content: [...prompt, image] };
const messages = { messages: [block], tools: [{ name: 'Read' }] };
async function post(meter, id, body, suffix = '') {
    const route = meter === agy ? '/v1internal:streamGenerateContent' : '/v1/messages';
    const response = await fetch(meter.url + route + suffix, {
        method: 'POST', headers: { authorization: 'Bearer fixture', 'x-claude-code-session-id': id },
        body: typeof body === 'string' ? body : JSON.stringify(body)
    });
    assert.equal(await response.text(), 'data: hello\n\n');
    assert.equal(response.status, suffix === '?fail' ? 429 : 200);
}
try {
    assert.equal((await fetch(new URL('/v1/messages', claude.url))).status, 403);
    assert.equal((await fetch(claude.url + '/v1/messages', { headers: { origin: 'https://example.org' } })).status, 403);
    assert.equal(received.length, 0);
    const cloud = { requestType: 'agent', requestId: 'agent-' + first, request: { contents: [{ parts: [
        inline, { functionResponse: { parts: [inline] } }, { fileData: { mimeType: 'image/png', fileUri: 'gs://fixture' } },
        { inlineData: { mimeType: 'audio/wav', data: 'AQI=' } }, { text: JSON.stringify(inline) }
    ] }] } };
    const { imageRequests: samples } = await agy.measure(first, prompt, async () => {
        await post(agy, first, cloud, '?alt=sse');
        await post(agy, first, { ...cloud, requestType: 'checkpoint' });
        await post(agy, first, { ...cloud, requestId: 'agent-' + second });
        return {};
    });
    assert.deepEqual(received[0], ['/base/v1internal:streamGenerateContent?alt=sse', 'Bearer fixture', JSON.stringify(cloud)]);
    assert.deepEqual(samples, [{ protocol: 'cloud-code', inlineBytes: 4, inlineCount: 2, fileCount: 1, urlCount: 0 }]);
    const [one, two] = await Promise.all([
        claude.measure(first, prompt, async () => {
            await post(claude, first, messages);
            await post(claude, first, { ...messages, tools: [] });
            await post(claude, first, { ...messages, messages: [block, { role: 'user', content: 'background' }] });
            await post(claude, first, { ...messages, metadata: { user_id: JSON.stringify({ session_id: second }) } });
            await post(claude, first, { ...messages, messages: [block, { role: 'user', content: [
                { type: 'tool_result', content: [image] }
            ] }] });
            await post(claude, first, messages, '?fail');
            return {};
        }),
        claude.measure(second, prompt, async () => {
            await post(claude, second, { ...messages, messages: [{ role: 'user', content: prompt }] });
            await post(claude, second, '{');
            return {};
        })
    ]);
    assert.deepEqual(one.imageRequests.map(row => row?.inlineBytes ?? null), [2, 4, null]);
    assert.deepEqual(two.imageRequests.map(row => row?.inlineBytes ?? null), [0, null]);
    assert.deepEqual((await claude.measure(first, prompt, async () => ({}))).imageRequests, []);
    const resource = { mimeType: 'application/pdf', blob: 'JVBERi0xLjQK' };
    const pdfTurn = await claude.measure(first, [{ type: 'resource', resource }], async () => {
        for (const data of ['b3RoZXI=', resource.blob]) {
            const doc = { type: 'document', source: { type: 'base64', media_type: resource.mimeType, data } };
            await post(claude, first, { ...messages, messages: [block, { role: 'user', content: [doc] }] });
        }
        return {};
    });
    assert.deepEqual(pdfTurn.imageRequests.map(row => [row.inlineCount, row.inlineBytes]), [[1, 2]]);
    for (const [provider, imageRequests] of [['agy', samples], ['claude', one.imageRequests]]) {
        const agent = { provider, events: [], configOptions: [{ category: 'model', currentValue: 'fixture' }] };
        const start = { method: 'bridge/prompt', params: { settings: { model: 'fixture' } } };
        agent.events.push(start, { method: 'bridge/turn_end', params: { imageRequests } });
        const context = attachmentContext(agent);
        assert.equal(context.historyBytes, null);
        assert.equal(context.lastRequest?.inlineBytes, provider === 'agy' ? 4 : undefined);
        assert.equal(context.recentImageRequests.length, imageRequests.length);
        assert.deepEqual(attachmentContext(structuredClone(agent)), context);
        agent.pendingConfiguration = { model: 'new-model' };
        assert.equal(attachmentContext(agent).recentImageRequests, undefined);
        delete agent.pendingConfiguration;
        agent.events.push(start);
        assert.equal(attachmentContext(agent).lastRequest, undefined);
    }
    console.log('AGY and Claude counters, proxy round trip, concurrency, failure and history isolation passed');
} finally {
    agy.close();
    claude.close();
    server.close();
}
