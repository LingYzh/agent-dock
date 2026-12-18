// Optional Windows integration. Real DSH and Cordis, temporary ACP profile,
// synthetic input and local Responses endpoint. Never use the daily profile.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { providers } from '../plugin/providers.mjs';
import { dshEnvironment } from '../plugin/dsh.mjs';
import { AcpClient } from '../plugin/acp.mjs';
import { initializeParams } from '../plugin/identity.mjs';
import { sampleImage } from './multimodal-sample.mjs';
import { documentBlocks } from './multimodal-documents.mjs';

assert.ok(providers.dsh, 'Requires the Agent Dock private DSH installation');
const root = await mkdtemp(path.join(tmpdir(), 'dock-images-acp-'));
const profile = path.join(root, 'data/profiles/acp');
const cwd = path.join(root, 'fixture');
const rows = [];
const seen = [];
let receivedText = false;
const server = createServer(async (req, res) => {
    if (req.url !== '/v1/responses') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    receivedText ||= body.input.some(item => item.role === 'user' && JSON.stringify(item.content).includes('TULIP-4562'));
    const images = body.input.flatMap(item => item.content || []).filter(part => part.type === 'input_image');
    const bytes = images.reduce((sum, part) => sum + Buffer.byteLength(part.image_url.split(',')[1], 'base64'), 0);
    seen.push({ bytes, count: images.length });
    const answer = { id: 'resp_' + seen.length, object: 'response', model: 'offline', status: 'completed',
        usage: { input_tokens: 8, output_tokens: 1, total_tokens: 9 }, output: [] };
    const item = { id: 'msg_1', role: 'assistant', type: 'message', status: 'completed',
        content: [{ type: 'output_text', text: 'OK', annotations: [] }] };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    function event(type, data) {
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
    }
    event('response.created', { response: { ...answer, status: 'in_progress' } });
    event('response.output_item.added', { output_index: 0, item: { ...item, content: [] } });
    event('response.content_part.added', { output_index: 0, content_index: 0, part: { ...item.content[0], text: '' } });
    event('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'OK' });
    event('response.output_item.done', { output_index: 0, item });
    event('response.completed', { response: { ...answer, output: [item] } });
    res.end();
});
let client;
try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    for (const dir of [profile, cwd, path.join(root, 'tmp'), path.join(root, 'profile')]) await mkdir(dir, { recursive: true });
    await copyFile(new URL('../plugin/dsh-usage.mjs', import.meta.url), path.join(profile, 'dock-usage.mjs'));
    await writeFile(path.join(profile, 'cordis.patch.yml'), `- id: session-telemetry-otel
  disabled: true
- id: llm-pi-ai
  config:
    providers:
        local:
            api: openai-responses
            apiKeyEnv: DOCK_TEST_KEY
            baseURL: http://127.0.0.1:${server.address().port}/v1
            models:
                - id: offline
                  input: [text, image]
- insert:
    - id: dock-usage
      name: ./dock-usage.mjs
- id: acp
  config:
    provider: local
    model: offline
`);
    const launchEnv = { ...dshEnvironment(root), DOCK_TEST_KEY: 'fixture', NO_PROXY: '127.0.0.1' };
    client = new AcpClient(providers.dsh.command, cwd, (method, params) => {
        if (method === 'dock/dsh_usage' && !params.usage.auxiliary) rows.push(params.usage.imageRequest);
    }, { args: providers.dsh.args, launchEnv });
    const info = await client.request('initialize', initializeParams(), 60000);
    const { sessionId } = await client.request('session/new', { cwd, mcpServers: [] }, 30000);
    const picture = { type: 'image', mimeType: 'image/png', data: sampleImage().toString('base64') };
    for (const parts of [[picture], [], [picture], await documentBlocks(root, 'dsh', info)]) {
        await client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Reply OK' }, ...parts] }, 30000);
    }
    console.log({ seen, rows });
    assert.equal(receivedText, true);
    assert.deepEqual(seen.map(x => x.count), [1, 1, 2, 2]);
    assert.deepEqual(rows.map(x => [x.provider, x.model, x.inlineBytes, x.inlineCount]),
        seen.map(x => ['local', 'offline', x.bytes, x.count]));
} finally {
    client?.stop();
    server.close();
    server.closeAllConnections();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
