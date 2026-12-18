import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { providers } from '../plugin/providers.mjs';
import { sampleImage } from './multimodal-sample.mjs';
import { requestImages } from '../plugin/dsh-usage.mjs';

// Optional local integration test. Use only the installed packages, never the active profile.
assert.ok(providers.dsh, 'Requires the Agent Dock private DSH installation');
function loadPackage(name) {
    return import(pathToFileURL(path.join(providers.dsh.root, 'node_modules/@deepseek-ai', name, 'lib/index.js')));
}
const { DeepSeekAdapter, DeepSeekFileStore, DeepSeekUploadIndex, resolveAdapterOptions } = await loadPackage('dsh-llm-deepseek');
const { prepareImageFile, readRequestImageFile } = await loadPackage('dsh-attachment-local');
const root = mkdtempSync(path.join(tmpdir(), 'dock-dsh-p0-'));
const original = globalThis.fetch;
const signal = AbortSignal.timeout(30000);
const requests = [];
let uploads = 0;
let now = Date.now();
let rejectUpload = false;
const captured = new Error('stop at request boundary');

async function capture(url, init) {
    const target = new URL(url);
    assert.equal(target.hostname, '127.0.0.1');
    if (target.pathname.endsWith('/files')) {
        uploads++;
        if (rejectUpload) return Response.json({ error: { message: 'fixture' } }, { status: 404 });
        const file = init.body.get('file');
        return Response.json({ type: 'file', id: 'file_' + uploads, mime_type: file.type, filename: file.name,
            size_bytes: file.size, created_at: new Date(now).toISOString() });
    }
    assert.ok(target.pathname.endsWith('/messages'));
    const { messages } = JSON.parse(init.body);
    const sources = messages.flatMap(message => message.content).filter(block => block.type === 'image').map(block => block.source);
    const measurement = requestImages({ messages }, 'messages');
    assert.equal(measurement.fileCount, sources.filter(item => item.type === 'file').length);
    assert.equal(measurement.inlineBytes, sources.reduce((sum, item) => sum + (item.data ? Buffer.byteLength(item.data, 'base64') : 0), 0));
    requests.push(sources.map(source => source.type === 'file' ? source.file_id : Buffer.byteLength(source.data, 'base64')));
    throw captured;
}

try {
    globalThis.fetch = capture;
    const input = { data: sampleImage(3200, 2560), mediaType: 'image/png' };
    const saved = await prepareImageFile(input, { maxImageBytes: 52428800, maxImagePixels: 64000000, maxImageDimension: 65535 },
        { maxPixels: 4194304, maxDimension: 8192, maxBytes: 4194304 });
    const connection = resolveAdapterOptions({ baseURL: 'http://127.0.0.1:1/anthropic',
        models: [{ id: 'fixture', inputModalities: ['text', 'image'], imagePixelBudget: 512000 }] });
    const store = { readImageRequest(ref, target) {
        assert.equal(ref.attachmentId, saved.ref.attachmentId);
        return readRequestImageFile(root, saved, target, signal);
    } };
    async function run(offloaded = false) {
        const index = new DeepSeekUploadIndex(path.join(root, 'index.json'));
        const adapter = new DeepSeekAdapter({
            prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
            options: () => connection, resolveFiles: () => new DeepSeekFileStore({ index, fetch: capture, now: () => now }),
            resolveAttachments: () => store, resolveUserId: () => 'fixture',
            resolveAuth: async () => ({ headers: { 'x-api-key': 'fixture' } })
        });
        const messages = [
            { role: 'user', content: [{ type: 'image', attachment: saved.ref, offloaded }] },
            { role: 'assistant', source: { kind: 'model', model: 'fixture' }, content: [{ type: 'text', text: 'ok' }] },
            { role: 'user', content: [{ type: 'text', text: 'next' }] }
        ];
        await assert.rejects(adapter.request({ messages, model: 'fixture' }, connection, signal, () => {}).next(), error => error === captured);
    }
    await run();
    await run();
    assert.equal(uploads, 1);
    // The same profile can switch between file references and inline data on consecutive requests.
    now += connection.filePolicy.expiresAfterSeconds * 1000;
    await run();
    assert.equal(uploads, 2);
    now += connection.filePolicy.expiresAfterSeconds * 1000;
    rejectUpload = true;
    await run();
    await run(true);
    console.log({ original: input.data.length, normalized: saved.ref.bytes, uploads, requests });
    assert.equal(uploads, 3);
    assert.deepEqual(requests.slice(0, 3), [['file_1'], ['file_1'], ['file_2']]);
    assert.ok(requests[3].length === 1 && requests[3][0] > 0 && requests[3][0] < saved.ref.bytes);
    assert.deepEqual(requests[4], []);
} finally {
    globalThis.fetch = original;
    rmSync(root, { recursive: true, force: true });
}
