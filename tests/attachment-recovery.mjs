import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '../plugin/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../plugin/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { fixture } from './attachment-fixture.mjs';
import { uploadFile } from '../plugin/upload-client.mjs';

const lab = await fixture();
const { call } = lab;
const files = path.join(lab.home, 'work/attachments');
const legacy = process.argv[2] && path.resolve(process.argv[2]);
const previous = process.argv[3] && path.resolve(process.argv[3]);
async function status(id, expected) {
    for (let n = 0; n < 250; n++) {
        const state = await call('agent_get', { id });
        if (state.status === expected) return state;
        if (state.status === 'error') throw new Error(state.error);
        await delay(40);
    }
    throw new Error('Missing status ' + expected);
}

async function legacyChecks() {
    await lab.start(legacy);
    const client = new Client({ name: 'legacy-attachment-test', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, env: lab.env,
        args: [fileURLToPath(new URL('../plugin/mcp.mjs', import.meta.url))] }));
    try {
        const args = { provider: 'agy', prompt: 'must not send', attachments: [{ id: 'expired', mode: 'path' }] };
        for (const [name, values] of [['agent_spawn', args], ['panel_action', { ...args, action: 'create' }]]) {
            const denied = await client.callTool({ name, arguments: values });
            assert.equal(denied.isError, true);
            assert.match(denied.content[0].text, /不支持.*附件/);
        }
        assert.equal((await call('agent_list', {})).agents.length, 0);
        const first = await call('panel_action', { action: 'create', provider: 'agy', prompt: 'Legacy plain text' });
        await status(first.id, 'completed');
        await call('panel_action', { action: 'close', id: first.id });
        return first.id;
    } finally { await client.close(); }
}

try {
    const old = legacy && await legacyChecks();
    await lab.start(previous);
    if (old) {
        const prior = await status(old, 'closed');
        assert.ok(prior.events.some(e => e.params.text === 'Legacy plain text'));
        assert.ok(!prior.events.some(e => e.method === 'bridge/attachments'));
    }
    const original = await call('panel_sync', {});
    const first = await uploadFile(new File(['first'], 'input.txt'), call);
    const { id } = await call('panel_action', { action: 'create', provider: 'agy', prompt: 'normal',
        attachments: [{ id: first.id, mode: 'path' }] });
    const completed = await status(id, 'completed');
    const prompt = completed.events.find(e => e.method === 'bridge/prompt');
    const output = completed.events.find(e => e.method === 'bridge/attachments');
    const inputRef = { id, seq: prompt.seq, fileId: first.id };
    const outputRef = { id, seq: output.seq, fileId: output.params.attachments[0].id };
    await assert.rejects(call('agent_download', { ...outputRef, offset: 0 }), /只能读取主代理/);
    await assert.rejects(call('panel_action', { ...inputRef, action: 'remove', confirm: true }), /已归档/);
    const fresh = await call('panel_action', { ...outputRef, action: 'reuse' });
    await call('panel_action', { action: 'send', id, prompt: 'wait for approval', attachments: [{ id: fresh.id, mode: 'path' }] });
    const blocked = await status(id, 'blocked');
    assert.equal(blocked.pendingPermissions.length, 1);
    const request = blocked.pendingPermissions[0];
    assert.ok(request.toolCall.rawInput.path.includes(fresh.id));
    const orphan = await uploadFile(new File(['lost'], 'draft.txt'), call);
    const unfinished = await call('panel_upload', { action: 'begin', name: 'part.bin', size: 9 });
    assert.equal((await readdir(path.join(files, 'pending'))).length, 2);
    const priorCalls = await readFile(path.join(lab.workspace, 'prompts'), 'utf8');
    await lab.start();
    const recovered = await status(id, 'cancelled');
    assert.ok(recovered.recovery.interrupted);
    assert.deepEqual(recovered.pendingPermissions, []);
    assert.equal(recovered.events.filter(e => e.method === 'bridge/attachments').length, 1);
    assert.ok(!JSON.stringify(recovered).includes('REPLAY'));
    assert.equal(await readFile(path.join(lab.workspace, 'prompts'), 'utf8'), priorCalls);
    assert.deepEqual(await readdir(path.join(files, 'pending')), []);
    assert.notEqual((await call('panel_sync', {})).uploadEpoch, original.uploadEpoch);
    await assert.rejects(call('panel_upload', { action: 'finish', ...unfinished }), /过期/);
    await assert.rejects(call('panel_action', { action: 'approve', id, requestId: request.id, optionId: 'once' }), /not waiting/);
    await assert.rejects(call('panel_action', { action: 'send', id, prompt: 'stale', attachments: [{ id: orphan.id, mode: 'path' }] }), /已失效/);
    await assert.rejects(readFile(path.join(lab.workspace, 'decisions')), { code: 'ENOENT' });
    const retry = await call('panel_action', { ...inputRef, action: 'reuse' });
    await call('panel_action', { action: 'send', id, prompt: 'continue', attachments: [{ id: retry.id, mode: 'inline' }] });
    await status(id, 'completed');
    await call('panel_action', { action: 'close', id });
    await lab.start();
    const library = await call('panel_action', { action: 'library' });
    assert.equal(library.count, 5);
    assert.equal(library.archivedBytes, library.bytes);
    const preview = await call('panel_action', { action: 'preview', ...outputRef, offset: 0 });
    assert.equal(Buffer.from(preview.data, 'base64').toString(), 'synthetic-result');
    await assert.rejects(call('panel_action', { ...outputRef, action: 'remove' }), /确认/);
    await call('panel_action', { ...outputRef, action: 'remove', confirm: true });
    assert.equal((await call('panel_action', { action: 'library' })).count, 4);
    await lab.start();
    await assert.rejects(call('panel_action', { action: 'reuse', ...outputRef }), /已丢失/);
    assert.equal((await call('panel_action', { action: 'library' })).count, 4);
    await writeFile(path.join(files, first.id + '-input.txt'), 'other');
    await assert.rejects(call('panel_action', { ...inputRef, action: 'preview', offset: 0 }), /校验失败/);
    console.log({ recovery: true, noReplay: true, stalePermissionRejected: true, archive: true,
        legacy: !!legacy, upgradedAttachments: !!previous });
} finally { await lab.close(); }
