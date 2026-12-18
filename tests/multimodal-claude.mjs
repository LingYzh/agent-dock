import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { AcpClient } from '../plugin/acp.mjs';
import { initializeParams } from '../plugin/identity.mjs';
import { createImageMeter } from '../plugin/image-meter.mjs';
import { sessionParams } from '../plugin/session-recovery.mjs';
import { sampleImage, largeSample, samplePdf } from './multimodal-sample.mjs';
import { documentBlocks } from './multimodal-documents.mjs';

const profile = mkdtempSync(path.join(tmpdir(), 'dock-p0-'));
const cwd = path.join(profile, 'workspace');
mkdirSync(cwd);
const data = sampleImage().toString('base64');
const image = { type: 'image', mimeType: 'image/png', data };
const requests = new Map();
let sequence = 0;
const readFile = path.join(cwd, 'fixture.png');
writeFileSync(readFile, sampleImage());
let readRequested = false;
let info, documentsReceived = false;
const marker = 'dock-p0-fixture';

function sendReply(response, model, read) {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    function emit(type, fields = {}) {
        response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
    }
    emit('message_start', { message: { id: 'msg_' + ++sequence, type: 'message', role: 'assistant', model,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
    if (read) {
        emit('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'toolu_fixture', name: 'Read', input: {} } });
        emit('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: readFile }) } });
    } else {
        emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } });
    }
    emit('content_block_stop', { index: 0 });
    emit('message_delta', { delta: { stop_reason: read ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
    emit('message_stop');
    response.end();
}

const server = createServer(async (request, response) => {
    if (request.url.split('?')[0] !== '/v1/messages') return response.writeHead(404).end();
    let body = '';
    for await (const chunk of request) body += chunk;
    const { messages, model, tools } = JSON.parse(body);
    const blocks = messages.flatMap(message => message.content);
    // Summaries and other background calls can quote the marker. Match the latest exact user turn.
    const label = blocks.map(block => block.text ?? block).findLast(text =>
        typeof text === 'string' && text.startsWith(marker + ' ') && /^\d+$/.test(text.slice(marker.length + 1)));
    let read = false;
    if (tools?.length && label) {
        const turn = Number(label.slice(marker.length + 1));
        if (turn === 10) {
            documentsReceived = blocks.some(block => block.type === 'document' && block.source?.media_type === 'application/pdf'
                && block.source.data === samplePdf().toString('base64')) &&
                blocks.some(block => block.type === 'text' && block.text.includes('TULIP-4562'));
        }
        // A real Read adds an image nested inside tool_result, not a top-level image.
        const images = blocks.flatMap(block => block.type === 'tool_result' ? block.content : block)
            .filter(block => block.type === 'image');
        if (!readRequested && turn === 5) {
            readRequested = true;
            read = true;
        }
        const sizes = images.map(block => Buffer.byteLength(block.source.data, 'base64'));
        if (!requests.has(turn)) requests.set(turn, []);
        requests.get(turn).push(sizes);
        console.log('Messages', turn, sizes);
    }
    sendReply(response, model, read);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const meter = await createImageMeter('claude', 'http://127.0.0.1:' + server.address().port);
// Only the OS environment, a fresh profile and a loopback endpoint. No user authentication.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|PROGRAMFILES|PROGRAMFILES\(X86\))$/i.test(key)));
Object.assign(env, {
    HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile, TEMP: profile, TMP: profile,
    CLAUDE_CONFIG_DIR: path.join(profile, '.claude'), ANTHROPIC_API_KEY: 'local-fixture',
    ANTHROPIC_BASE_URL: meter.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
});
// CC Switch writes this setting. A process env override alone gets bypassed.
mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true });
writeFileSync(path.join(env.CLAUDE_CONFIG_DIR, 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + server.address().port }
}));
const adapter = fileURLToPath(new URL('../plugin/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js', import.meta.url));
let client;
async function open(sessionId) {
    client = new AcpClient(process.execPath, cwd, () => {}, { args: [adapter], launchEnv: env });
    info = await client.request('initialize', initializeParams());
    assert.equal(info.agentCapabilities.promptCapabilities.image, true);
    client.imageMeterUrl = meter.url;
    const params = sessionParams({ cwd, provider: 'claude', client });
    const result = await client.request(sessionId ? 'session/load' : 'session/new', { ...params, sessionId }, 60000);
    return sessionId ?? result.sessionId;
}
try {
    const sessionId = await open();
    async function turn(n, ...media) {
        const prompt = [{ type: 'text', text: marker + ' ' + n }, ...media];
        const result = await meter.measure(sessionId, prompt, () => client.request('session/prompt', { sessionId, prompt }, 45000));
        assert.equal(result.stopReason, 'end_turn');
        assert.deepEqual(result.imageRequests.map(row => [row.inlineCount, row.inlineBytes]),
            requests.get(n).map(images => [images.length, images.reduce((sum, size) => sum + size, 0)]));
    }
    await turn(1, image);
    await turn(2);
    await turn(3, image);
    client.stop();
    await open(sessionId);
    await turn(4);
    const size = Buffer.byteLength(data, 'base64');
    assert.deepEqual([1, 2, 3, 4].map(n => requests.get(n)?.[0]), [[size], [size], [size, size], [size, size]]);
    await turn(5);
    await turn(6);
    assert.equal(readRequested, true);
    assert.deepEqual(requests.get(5).slice(0, 2).map(row => row.length), [2, 3]);
    assert.equal(requests.get(6)[0].length, 3);
    const large = largeSample();
    console.log('Original PNG bytes', large.length);
    await turn(7, { ...image, data: large.toString('base64') });
    await turn(8);
    const processed = requests.get(7)[0];
    assert.equal(processed.length, 4);
    assert.ok(processed[3] > 0 && processed[3] < large.length);
    assert.deepEqual(requests.get(8)[0], processed);
    const compact = await client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '/compact' }] }, 45000);
    assert.equal(compact.stopReason, 'end_turn');
    await turn(9);
    assert.deepEqual(requests.get(9)[0], []);
    const documents = await documentBlocks(profile, 'claude', info);
    await turn(10, ...documents);
    assert.ok(documentsReceived);
    assert.deepEqual(requests.get(10)[0], []);
    await turn(11, image);
    // Without a task string, the current document must still identify the
    // request. Only the earlier image contributes to its image counters.
    for (const block of documents) {
        const prompt = [block];
        const result = await meter.measure(sessionId, prompt, () => client.request('session/prompt', { sessionId, prompt }, 45000));
        assert.equal(result.stopReason, 'end_turn');
        assert.deepEqual(result.imageRequests.map(row => row?.inlineBytes), [size], block.type);
    }
} finally {
    client?.stop();
    meter.close();
    server.close();
    server.closeAllConnections();
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}
