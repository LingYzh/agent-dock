import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { setImmediate as nextTick } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MiB, planAttachments } from '../plugin/attachment-policy.mjs';
import { attachmentContext, stripMedia } from '../plugin/attachment-context.mjs';
import { createAttachmentStore } from '../plugin/attachment-store.mjs';
import { uploadFile } from '../plugin/upload-client.mjs';
import { samplePdf } from './multimodal-sample.mjs';

const agy = { provider: 'agy', capabilities: { image: true, audio: true, embeddedContext: true }, historyBytes: 0 };
const image = (size, mode = 'auto') => ({ mime: 'image/png', size, mode });
const pair = [image(2 * MiB), image(1)];
const modes = plan => plan.map(item => item.mode);
assert.deepEqual(modes(planAttachments(pair, { ...agy, historyBytes: 8 * MiB })), ['inline', 'path']);
assert.deepEqual(modes(planAttachments([...Array(5).fill(pair[0]), pair[1]], agy)), [...Array(5).fill('inline'), 'path']);
assert.deepEqual(modes(planAttachments([image(2 * MiB + 1), image(100)], agy)), ['path', 'inline']);
// Reserve explicit choices even if the user overrides a later attachment.
const manual = image(9 * MiB, 'inline');
const automatic = image(2 * MiB);
const mixed = planAttachments([automatic, manual], agy);
assert.deepEqual(modes(mixed), ['path', 'inline']);
assert.deepEqual(planAttachments([manual, automatic], agy), [...mixed].reverse());
assert.deepEqual(mixed[0].reasons, ['预计图片超过 10 MiB']);
assert.deepEqual(mixed[1].reasons, ['单张超过 2 MiB']);
assert.deepEqual(modes(planAttachments([image(MiB), manual, image(1)], agy)), ['inline', 'inline', 'path']);
assert.deepEqual(modes(planAttachments([image(1), manual], { ...agy, historyBytes: MiB })), ['path', 'inline']);
assert.deepEqual(modes(planAttachments([automatic, image(11 * MiB, 'path'),
    { mime: 'audio/wav', mode: 'inline', size: 12 * MiB }], agy)), ['inline', 'path', 'inline']);
const forced = planAttachments([automatic, manual, image(2 * MiB, 'inline')], agy);
assert.deepEqual(modes(forced), ['path', 'inline', 'inline']);
assert.ok(forced.every(item => item.reasons.includes('预计图片超过 10 MiB')));
const overrides = planAttachments([image(3 * MiB, 'inline'), image(100)], { ...agy, historyBytes: null });
assert.deepEqual(modes(overrides), ['inline', 'path']);
assert.equal(overrides[0].reasons.length, 2);
assert.match(planAttachments([image(3 * MiB, 'inline')], { ...agy, historyBytes: 9 * MiB })[0].reasons.join(' '), /10 MiB/);
assert.ok(planAttachments([image(33 * MiB, 'inline')], agy)[0].error);
assert.deepEqual(modes(planAttachments(pair, { capabilities: {} })), ['path', 'path']);
assert.ok(planAttachments([image(100, 'inline')], { capabilities: {} })[0].error);

const agent = { provider: 'dsh', events: [] };
const echo = { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'original' } };
stripMedia(echo);
assert.equal(echo.content.text, 'original');
stripMedia(echo, true);
assert.equal(echo.content.text, '');
const response = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } };
stripMedia(response, true);
assert.equal(response.content.text, 'answer');
assert.equal(attachmentContext(agent).historyBytes, 0);
const update = { sessionUpdate: 'tool_call_update', content: [{ type: 'content', content: { type: 'image', data: 'omitted' } }],
    rawOutput: { type: 'resource', resource: { mimeType: 'video/mp4', blob: 'omitted' } } };
stripMedia(update);
assert.ok(!JSON.stringify(update).includes('omitted'));
agent.events.push({ method: 'session/update', params: { update } });
assert.equal(attachmentContext(agent).historyBytes, null);
agent.events.push({ method: 'bridge/recovered' }, ...Array(500).fill({ method: 'bridge/turn_end' }));
assert.equal(attachmentContext(agent).historyBytes, null);

const directory = await mkdtemp(path.join(tmpdir(), 'dock-attachment-policy-'));
try {
    const store = createAttachmentStore(directory);
    const docInfo = { agentCapabilities: { promptCapabilities: agy.capabilities } };
    const docs = attachmentContext({ provider: 'agy', info: docInfo });
    const dsh = attachmentContext({ provider: 'dsh', info: docInfo });
    const claude = attachmentContext({ provider: 'claude', info: docInfo });
    const pdf = { mime: 'application/pdf', size: 12 * MiB, mode: 'inline' };
    assert.equal(planAttachments([pdf], claude)[0].kind, 'pdf');
    assert.ok(planAttachments([pdf], dsh)[0].error);
    assert.ok(planAttachments([pdf], attachmentContext({ provider: 'agy' }))[0].error);
    assert.ok(planAttachments([pdf], agy)[0].error); // Older bridge, no document capability.
    assert.deepEqual(modes(planAttachments([pdf, automatic], docs)), ['inline', 'inline']);
    assert.ok(planAttachments([pdf, { mime: 'text/plain', size: 21 * MiB, mode: 'inline' }], docs)[1].error);
    async function uploadDocument(name, content) {
        const file = await uploadFile(new File([content], name), async (_, args) => store.upload(args));
        return { id: file.id, mode: 'inline' };
    }
    const originalText = '/compact\r\n你好\n' + 'x'.repeat(66000) + '\n末尾';
    const docRefs = [await uploadDocument('表格.PDF', samplePdf()), await uploadDocument('示例.ts', '\ufeff' + originalText)];
    const defaults = await store.prepare(docRefs.map(ref => ({ ...ref, mode: 'auto' })), docs);
    assert.deepEqual(modes(defaults.attachments), ['path', 'path']);
    defaults.release();
    const inline = await store.prepare(docRefs, docs);
    assert.equal(inline.blocks[0].resource.mimeType, 'application/pdf');
    assert.equal(inline.blocks[0].resource.blob, samplePdf().toString('base64'));
    assert.equal(inline.blocks[1].type, 'text');
    assert.ok(inline.blocks[1].text.includes('示例.ts') && inline.blocks[1].text.includes('\n' + originalText + '\n'));
    assert.ok(!inline.blocks[1].text.trim().startsWith('/'));
    assert.ok(!JSON.stringify(inline.attachments).includes('末尾'));
    inline.release();
    for (const ref of docRefs) store.upload({ action: 'cancel', uploadId: ref.id });
    for (const [name, bytes, error] of [['broken.pdf', '%PDF-1.7\ntruncated', /PDF/], ['bad.txt', Buffer.from([0xff]), /UTF-8/],
        ['binary.json', 'a\0b', /二进制/], ['blank.md', '   ', /空白/], ['data.bin', 'test', /不支持/]]) {
        const ref = await uploadDocument(name, bytes);
        await assert.rejects(store.prepare([ref], docs), error);
        const retry = await store.prepare([{ ...ref, mode: 'path' }], docs);
        assert.match(retry.blocks[0].text, /^附件路径/);
        retry.release();
        store.upload({ action: 'cancel', uploadId: ref.id });
    }
    for (const name of ['../escape.txt', 'a\\b', 'nul.txt', 'a:b', 'con', '..', 'a.']) {
        assert.throws(() => store.upload({ action: 'begin', name, size: 1 }));
    }
    const { uploadId } = store.upload({ action: 'begin', name: 'x.txt', size: 1 });
    const chunk = { action: 'chunk', uploadId, offset: 0, data: 'YQ==', sha256: 'invalid' };
    assert.throws(() => store.upload(chunk));
    assert.throws(() => store.upload({ ...chunk, offset: 1 }));
    assert.throws(() => store.upload({ action: 'finish', uploadId }));
    store.upload({ action: 'cancel', uploadId });
    assert.deepEqual(await readdir(path.join(directory, 'pending')), []);

    const sample = Buffer.alloc(2 * 49152 + 37, 7);
    const missed = new Set(['begin', 49152, 98304, 'finish']);
    const offsets = [];
    const receipt = await uploadFile(new File([sample], 'retry.bin'), async (_, args) => {
        const result = store.upload(args);
        if (args.action === 'chunk') {
            const different = Buffer.alloc(Buffer.from(args.data, 'base64').length, 4);
            assert.throws(() => store.upload({ ...args, data: different.toString('base64'),
                sha256: createHash('sha256').update(different).digest('hex') }));
        }
        if (missed.delete(args.offset ?? args.action)) throw new TypeError(args.action === 'begin' ? 'Failed to fetch' :
            args.action === 'finish' ? 'UPLOAD_RECEIPT_INTERRUPTED' : 'terminated');
        return result;
    }, undefined, n => offsets.push(n));
    assert.equal(missed.size, 0);
    assert.deepEqual(offsets, [49152, 98304, sample.length]);
    assert.equal(receipt.sha256, createHash('sha256').update(sample).digest('hex'));
    assert.deepEqual(await readFile(path.join(directory, 'pending', receipt.id + '.part')), sample);
    store.upload({ action: 'cancel', uploadId: receipt.id });
    assert.deepEqual(await readdir(path.join(directory, 'pending')), []);
    assert.throws(() => store.upload({ action: 'finish', uploadId: receipt.id }));

    async function media(name) {
        return uploadFile(new File(['synthetic'], name), async (tool, args) => store.upload(args));
    }
    const first = await media('auto.png');
    const last = await media('forced.png');
    const remaining = { ...agy, historyBytes: 10 * MiB - last.size };
    const mixedRefs = [{ id: first.id, mode: 'auto', expected: 'path' }, { id: last.id, mode: 'inline', expected: 'inline' }];
    const prepared = await store.prepare(mixedRefs, remaining);
    assert.deepEqual(modes(prepared.attachments), ['path', 'inline']);
    assert.deepEqual(prepared.blocks.map(block => block.type), ['text', 'image']);
    prepared.release();
    for (const ref of mixedRefs) store.upload({ action: 'cancel', uploadId: ref.id });

    const audio = await media('tone.wav');
    const video = await media('clip.mp4');
    const refs = [audio, video].map(({ id }) => ({ id, mode: 'inline' }));
    const paths = refs.map(({ id }) => ({ id, mode: 'path' }));
    const parts = paths.map(({ id }) => path.join(directory, 'pending', id + '.part'));
    await assert.rejects(store.prepare(paths, agy, 'panel', AbortSignal.abort()), { name: 'AbortError' });
    const transaction = await store.prepare(paths, agy);
    assert.throws(() => transaction.commit(() => { throw new Error('journal'); }), /journal/);
    transaction.release();
    for (const file of parts) assert.equal(await readFile(file, 'utf8'), 'synthetic');
    const changed = await store.prepare(paths, agy);
    await assert.rejects(store.prepare(paths, agy), /失效/);
    await writeFile(parts[1], 'short');
    assert.throws(() => changed.commit(), /变化/);
    changed.release();
    assert.equal(await readFile(parts[0], 'utf8'), 'synthetic');
    await writeFile(parts[1], 'different');
    for (const selected of [refs, paths]) await assert.rejects(store.prepare(selected, agy), /校验失败/);
    await writeFile(parts[1], 'synthetic');
    await link(parts[1], parts[1] + '.alias');
    await assert.rejects(store.prepare(paths, agy), /变化/);
    await rm(parts[1] + '.alias');
    await assert.rejects(store.prepare(refs, { ...agy, provider: 'claude' }));
    await assert.rejects(store.prepare([refs[0], refs[0]], agy));
    await assert.rejects(store.prepare([{ ...refs[0], expected: 'path' }], agy));
    const ready = await store.prepare(refs, agy);
    assert.equal(ready.blocks[0].type, 'audio');
    assert.equal(ready.blocks[0].mimeType, 'audio/wav');
    assert.equal(ready.blocks[1].type, 'resource');
    assert.equal(ready.blocks[1].resource.mimeType, 'video/mp4');
    assert.equal(ready.blocks[1].resource.blob, Buffer.from('synthetic').toString('base64'));
    assert.throws(() => store.upload({ action: 'cancel', uploadId: video.id }));
    ready.commit();
    ready.release();
    await assert.rejects(store.prepare(refs, agy));
    await media('abandoned.bin');
    createAttachmentStore(directory);
    assert.deepEqual(await readdir(path.join(directory, 'pending')), []);
    assert.equal((await readdir(directory)).length, 3);
    const large = await uploadFile(new File([Buffer.alloc(4 * MiB)], 'reuse.bin'), async (tool, args) => store.upload(args));
    const original = await store.prepare([{ id: large.id, mode: 'path' }], agy);
    original.commit();
    original.release();
    const pending = path.join(directory, 'pending');
    const controller = new AbortController();
    const copying = store.historyFile(large, 'reuse', undefined, controller.signal);
    for (let i = 0; i < 100 && !(await readdir(pending)).length; i++) await nextTick();
    assert.equal((await readdir(pending)).length, 1);
    controller.abort();
    await assert.rejects(copying, { name: 'AbortError' });
    assert.deepEqual(await readdir(pending), []);
    const fresh = await store.historyFile(large, 'reuse');
    assert.equal(fresh.sha256, large.sha256);
    store.upload({ action: 'cancel', uploadId: fresh.id });
} finally {
    await rm(directory, { recursive: true, force: true });
}
console.log('Attachment policy, media, history and storage passed');
