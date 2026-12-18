// Opt-in: writes a full 512 MiB test file, using bounded local chunks and no provider account.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fixture } from './attachment-fixture.mjs';
import { uploadFile } from '../plugin/upload-client.mjs';
import { MiB } from '../plugin/attachment-policy.mjs';

const lab = await fixture();
const pending = path.join(lab.home, 'work/attachments/pending');
try {
    await lab.start();
    const size = 512 * MiB;
    let hash = createHash('sha256');
    let chunks = 0;
    const input = { name: 'large.bin', size, slice(start, end) {
        assert.ok(end - start <= 48 * 1024);
        const part = Buffer.alloc(end - start, chunks++ % 251);
        hash.update(part);
        return new Blob([part]);
    } };
    await assert.rejects(lab.call('panel_upload', { action: 'begin', name: input.name, size: size + 1 }), /512 MiB/);
    const cancel = new AbortController();
    await assert.rejects(uploadFile(input, lab.call, cancel.signal, offset => {
        if (offset > MiB) cancel.abort();
    }), /取消/);
    assert.deepEqual(await readdir(pending), []);
    chunks = 0;
    hash = createHash('sha256');
    const start = performance.now();
    const file = await uploadFile(input, lab.call);
    assert.equal(file.sha256, hash.digest('hex'));
    assert.equal(chunks, Math.ceil(size / (48 * 1024)));
    const { id } = await lab.call('panel_action', { action: 'create', provider: 'agy', prompt: 'path only',
        attachments: [{ id: file.id, mode: 'path' }] });
    const session = await lab.call('agent_get', { id });
    if (session.status === 'running') await lab.call('agent_wait', { id, after: session.cursor });
    const event = session.events.find(row => row.method === 'bridge/prompt');
    assert.equal(event.params.attachments[0].size, size);
    const ref = { id, seq: event.seq, fileId: file.id };
    await assert.rejects(lab.call('panel_action', { ...ref, action: 'preview', offset: 0 }), /8 MiB/);
    const prompt = await readFile(path.join(lab.workspace, 'prompts'), 'utf8');
    assert.ok(prompt.length < 1024 && prompt.includes(file.id));
    assert.deepEqual(await readdir(pending), []);
    console.log({ size, chunks, elapsedSeconds: (performance.now() - start) / 1000, pathOnly: true });
} finally { await lab.close(); }
