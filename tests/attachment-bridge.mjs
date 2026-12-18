import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { Client } from '../plugin/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../plugin/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { sampleImage, samplePdf } from './multimodal-sample.mjs';
import { uploadFile } from '../plugin/upload-client.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pathPrefix = '附件路径：';

function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function acpSource() {
    return `
    const { createInterface } = require('node:readline');
    const { appendFileSync, existsSync } = require('node:fs');
    const { createHash } = require('node:crypto');
    let serial = 0;
    const sessions = new Set();
    const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\\n');
    const reply = (id, result) => send({ id, result });
    const model = currentValue => [{ id: 'model', category: 'model', type: 'select', currentValue,
        options: [{ value: 'original' }, { value: 'next' }] }];
    function hold(name, id, result) {
        appendFileSync('held' + name, 'ready');
        const wait = setInterval(() => {
            if (!existsSync('release' + name)) return;
            clearInterval(wait);
            reply(id, result);
        }, 15);
    }
    createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === 'initialize') reply(id, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true, audio: true, embeddedContext: true } } });
        else if (method === 'session/new') {
            const sessionId = 'attachment-' + ++serial;
            sessions.add(sessionId);
            if (params.cwd.endsWith('hold-new')) hold('', id, { sessionId, configOptions: [] });
            else reply(id, { sessionId, configOptions: params.cwd.endsWith('hold-model') ? model('original') : [] });
        } else if (method === 'session/set_config_option') {
            hold('config', id, { configOptions: model(params.value) });
        } else if (method === 'session/prompt') {
            const blocks = params.prompt || [];
            if (blocks[0]?.text === 'queue change') return hold('turn', id, { stopReason: 'end_turn' });
            const captured = {
                types: blocks.map(block => block.type),
                resources: blocks.filter(block => block.type === 'resource').map(block => block.resource),
                texts: blocks.filter((block) => block.type === 'text').map((block) => block.text),
                images: blocks.filter((block) => block.type === 'image').map((block) => {
                    const bytes = Buffer.from(block.data, 'base64');
                    return { mimeType: block.mimeType, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
                })
            };
            appendFileSync('received.jsonl', JSON.stringify(captured) + '\\n');
            if (captured.texts[0] === 'Return documents') {
                for (const content of [
                    { type: 'text', text: '[normal](one.png)\\n[[dock-fi' },
                    { type: 'text', text: 'le:sheet.pdf]]\\n[[dock-file:escape/acp]]\\n[[dock-file:../secret]]' },
                    { type: 'resource', resource: { uri: 'attachment://local/output.txt', text: 'private-return' } },
                    { type: 'image', mimeType: 'image/png', data: Buffer.alloc(61000, 29).toString('base64') }
                ]) send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
                    sessionUpdate: 'agent_message_chunk', content } } });
                return reply(id, { stopReason: 'end_turn' });
            }
            for (const block of blocks) {
                send({ method: 'session/update', params: { sessionId: params.sessionId,
                    update: { sessionUpdate: 'user_message_chunk', content: block } } });
            }
            send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture reply' } } } });
            reply(id, { stopReason: 'end_turn' });
        } else if (method === 'session/close') {
            sessions.delete(params.sessionId);
            reply(id, {});
        }
    });
`;
}

async function until(check, message) {
    const end = Date.now() + 10000;
    do {
        const value = await check();
        if (value) return value;
        await delay(30);
    } while (Date.now() < end);
    throw new Error('Timed out waiting for ' + message);
}

async function call(local, name, args, ok = true) {
    const response = await fetch(local.url + '/tool', {
        method: 'POST', headers: { Authorization: `Bearer ${local.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, arguments: args }), signal: AbortSignal.timeout(8000)
    });
    const result = await response.json();
    assert.equal(response.ok, ok, result.error);
    return result;
}

async function upload(local, bytes, name, mime) {
    const file = new File([bytes], name, { type: mime });
    async function invoke(tool, args) { return call(local, tool, args); }
    const item = await uploadFile(file, invoke, new AbortController().signal, function onProgress() {});
    assert.equal(item.name, name);
    assert.equal(item.size, bytes.length);
    assert.equal(item.mime, mime);
    assert.equal(item.sha256, sha256(bytes));
    assert.ok(item.id);
    return item;
}

async function waitCompleted(local, id) {
    return until(async function completedTurn() {
        const agent = await call(local, 'agent_get', { id });
        return agent.status === 'completed' ? agent : null;
    }, 'ACP end_turn');
}

async function readCaptures(fixture, count) {
    return until(async function capturedPrompts() {
        try {
            const rows = (await readFile(path.join(fixture, 'received.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
            return rows.length >= count ? rows : null;
        } catch { return null; }
    }, 'synthetic ACP prompt');
}

function attachmentPath(texts) {
    const matches = texts.filter((text) => typeof text === 'string' && text.startsWith(pathPrefix));
    assert.equal(matches.length, 1, 'One standalone attachment-path text block');
    const filename = matches[0].slice(pathPrefix.length);
    assert.ok(path.isAbsolute(filename), filename);
    return filename;
}

async function checkAgentAttachments(local, directory, fixture, source) {
    // Exercise the real stdio transport and its schemas against the isolated
    // bridge. Only the ACP endpoint is simulated.
    const client = new Client({ name: 'attachment-test', version: '1' });
    await client.connect(new StdioClientTransport({
        command: process.execPath, args: [path.join(root, 'plugin/mcp.mjs')],
        env: { AGENT_DOCK_HOME: directory, AGENT_DOCK_STATE_DIR: directory }
    }));
    async function tool(name, args, ok = true) {
        const result = await client.callTool({ name, arguments: args });
        assert.equal(!result.isError, ok, result.content[0]?.text?.slice(0, 140));
        return result.structuredContent;
    }
    try {
        const workspace = path.join(directory, 'workspace');
        await mkdir(workspace);
        await writeFile(path.join(workspace, 'one.png'), sampleImage());
        await symlink(fixture, path.join(workspace, 'escape'), 'junction');
        const settings = { provider: 'agy', cwd: workspace, prompt: 'agent test' };
        for (const ref of [{ path: '../work/fixture/acp' }, { path: 'escape/acp' }, { path: path.join(workspace, 'one.png') },
            { path: 'one.png:stream' }, { path: 'one.png', id: 'other' }, { path: 'one.png', expected: 'path' }]) {
            await tool('agent_spawn', { ...settings, attachments: [ref] }, false);
        }
        assert.equal((await tool('agent_list', {})).agents.length, 1);
        const staged = await uploadFile(new File([Buffer.alloc(120000, 7)], 'report.txt', { type: 'text/plain' }),
            (_, args) => tool('agent_upload', args));
        // Cancel while session/new is suspended. Reuse the very same staged ID below.
        const hold = path.join(workspace, 'hold-new');
        await mkdir(hold);
        const abort = new AbortController();
        const cancelled = client.callTool({ name: 'agent_spawn', arguments: { ...settings,
            cwd: hold, attachments: [{ id: staged.id }] } }, undefined, { signal: abort.signal });
        await until(() => readFile(path.join(fixture, 'held')).catch(() => false), 'session/new barrier');
        abort.abort();
        await assert.rejects(cancelled);
        await tool('agent_list', {});
        await writeFile(path.join(fixture, 'release'), 'go');
        await delay(300);
        assert.equal((await tool('agent_list', {})).agents.length, 1);
        assert.equal((await readCaptures(fixture, 3)).length, 3);
        await call(local, 'panel_upload', { action: 'cancel', uploadId: staged.id }, false);
        await tool('agent_spawn', { ...settings, preparation: true, attachments: [{ id: staged.id }] }, false);
        const first = await tool('agent_spawn', { ...settings, attachments: [{ path: './one.png' }, { id: staged.id }] });
        assert.equal(first.origin, 'codex');
        assert.deepEqual(first.attachments.map(item => item.mode), ['inline', 'path']);
        assert.equal(first.attachmentContext.historyBytes, null);
        const agent = await waitCompleted(local, first.id);
        const pending = path.join(directory, 'work/attachments/pending');
        const cancelSend = new AbortController();
        const sending = client.callTool({ name: 'agent_send', arguments: { id: first.id,
            attachments: [{ path: 'one.png' }] } }, undefined, { signal: cancelSend.signal });
        await until(async () => (await readdir(pending)).some(name => name.endsWith('.part')), 'file preparation');
        cancelSend.abort();
        await assert.rejects(sending);
        await until(async () => !(await readdir(pending)).length, 'cancelled send cleanup');
        const afterCancel = await waitCompleted(local, first.id);
        assert.equal(afterCancel.events.filter(event => event.method === 'bridge/prompt').length, 1);
        assert.equal((await readCaptures(fixture, 4)).length, 4);
        const prompt = agent.events.find(event => event.method === 'bridge/prompt');
        assert.equal(first.promptSeq, prompt.seq);
        assert.equal(prompt.params.attachments[0].sha256, sha256(sampleImage()));
        const captured = (await readCaptures(fixture, 4))[3];
        assert.equal(captured.images[0].sha256, sha256(sampleImage()));
        assert.deepEqual(await readFile(attachmentPath(captured.texts)), Buffer.alloc(120000, 7));
        const history = { agentId: source.id, seq: source.seq, fileId: source.fileId };
        for (const ref of [{ id: staged.id }, { ...history, seq: 999 }, { ...history, expected: 'inline' }]) {
            await tool('agent_send', { id: first.id, attachments: [{ path: 'one.png' }, ref] }, false);
        }
        await tool('agent_send', { id: first.id, prompt: '/usage', attachments: [history] }, false);
        assert.deepEqual(await readdir(path.join(directory, 'work/attachments/pending')), []);
        const second = await tool('agent_send', { id: first.id, attachments: [history] });
        assert.equal(second.attachments[0].mode, 'path');
        assert.notEqual(second.attachments[0].id, source.fileId);
        assert.ok(second.attachments[0].reasons.includes('历史图片重传量未知'));
        await waitCompleted(local, first.id);
        const copy = attachmentPath((await readCaptures(fixture, 5))[4].texts);
        const remove = { action: 'remove', id: first.id, seq: prompt.seq, fileId: first.attachments[0].id };
        await call(local, 'panel_action', { ...remove, confirm: true }, false);
        await tool('agent_close', { id: first.id });
        await call(local, 'panel_action', remove, false);
        const library = await call(local, 'panel_action', { action: 'library' });
        assert.equal(library.count, 7);
        assert.equal(library.pendingBytes, 0);
        assert.equal(library.archivedBytes, sampleImage().length + 120000 + (await readFile(copy)).length);
        await call(local, 'panel_action', { ...remove, confirm: true });
        await call(local, 'panel_action', { ...remove, confirm: true }, false);
        assert.equal((await call(local, 'panel_action', { action: 'library' })).count, 6);
        assert.deepEqual(await readFile(path.join(workspace, 'one.png')), sampleImage());
        assert.ok((await call(local, 'panel_action', source)).data);
        const textCopy = attachmentPath(captured.texts);
        await writeFile(textCopy, Buffer.alloc(staged.size, 8));
        await call(local, 'panel_action', { ...remove, fileId: staged.id, confirm: true }, false);
        assert.equal((await readFile(textCopy))[0], 8);
        await writeFile(path.join(workspace, 'test.wav'), 'audio fixture');
        await writeFile(path.join(workspace, 'test.mp4'), 'video fixture');
        const media = [{ path: 'test.wav' }, { path: 'test.mp4' }];
        const target = await tool('agent_spawn', { provider: 'agy', cwd: workspace });
        assert.equal(target.status, 'idle');
        const paths = await tool('agent_send', { id: target.id, attachments: media });
        assert.deepEqual(paths.attachments.map(item => item.mode), ['path', 'path']);
        await waitCompleted(local, target.id);
        await tool('agent_send', { id: target.id, attachments: media.map(item => ({ ...item, mode: 'inline' })) });
        await waitCompleted(local, target.id);
        const turns = await readCaptures(fixture, 7);
        assert.deepEqual(turns[5].types, ['text', 'text']);
        assert.deepEqual(turns[6].types, ['audio', 'resource']);
        await writeFile(path.join(workspace, 'sheet.pdf'), samplePdf());
        const doc = await uploadFile(new File(['synthetic-document-body'], 'note.md'), (_, args) => tool('agent_upload', args));
        const docs = await tool('agent_send', { id: target.id, prompt: 'Read both', attachments: [
            { path: 'sheet.pdf', mode: 'inline' }, { id: doc.id, mode: 'inline' }
        ] });
        assert.deepEqual(docs.attachmentContext.documents, { text: true, pdf: true });
        await waitCompleted(local, target.id);
        const sent = (await readCaptures(fixture, 8))[7];
        assert.deepEqual(sent.types, ['text', 'resource', 'text']);
        assert.equal(sent.resources[0].blob, samplePdf().toString('base64'));
        assert.match(sent.texts[1], /synthetic-document-body/);
        const journal = await readFile(path.join(directory, 'work/sessions', target.id + '.jsonl'), 'utf8');
        for (const value of [journal, JSON.stringify(await tool('agent_get', { id: target.id }))]) {
            assert.ok(value.includes('Read both') && !value.includes('synthetic-document-body'));
            assert.ok(!value.includes(samplePdf().toString('base64')));
        }
        await tool('agent_send', { id: target.id, prompt: 'Return documents' });
        const completed = await waitCompleted(local, target.id);
        const returned = completed.events.find(row => row.method === 'bridge/attachments');
        assert.equal(returned.params.warnings.length, 2);
        const [pdf, note, png] = returned.params.attachments;
        assert.equal(returned.params.attachments.length, 3);
        assert.equal(pdf.name, 'sheet.pdf');
        assert.equal(pdf.sha256, sha256(samplePdf()));
        assert.equal(note.name, 'output.txt');
        assert.equal(note.sha256, sha256('private-return'));
        const sync = await call(local, 'panel_sync', { id: target.id, recent: true, compact: true });
        assert.deepEqual(sync.agent.events.find(row => row.seq === returned.seq).params, returned.params);
        for (const value of [JSON.stringify(completed), JSON.stringify(sync),
            await readFile(path.join(directory, 'work/sessions', target.id + '.jsonl'), 'utf8')]) {
            assert.ok(!value.includes('private-return') && !value.includes(Buffer.alloc(128, 29).toString('base64').slice(0, 120)));
        }
        const download = { id: target.id, seq: returned.seq, fileId: png.id, offset: 0 };
        await tool('agent_download', { ...download, offset: 1 }, false);
        await tool('agent_download', { ...download, seq: docs.promptSeq, fileId: doc.id }, false);
        const received = [];
        for (const offset of [0, 49152]) {
            const chunk = await tool('agent_download', { ...download, offset });
            assert.equal(chunk.offset, offset);
            assert.equal(chunk.sha256, png.sha256);
            received.push(Buffer.from(chunk.data, 'base64'));
        }
        assert.deepEqual(Buffer.concat(received), Buffer.alloc(61000, 29));
        await writeFile(path.join(workspace, 'sheet.pdf'), 'changed original');
        await tool('agent_close', { id: target.id });
        const duplicateTarget = await tool('agent_spawn', { ...settings, attachments: [
            { agentId: target.id, seq: returned.seq, fileId: pdf.id, mode: 'inline' }
        ] });
        await waitCompleted(local, duplicateTarget.id);
        assert.equal((await readCaptures(fixture, 10))[9].resources[0].blob, samplePdf().toString('base64'));
        await tool('agent_close', { id: duplicateTarget.id });
        const outputs = await call(local, 'panel_action', { action: 'library' });
        assert.ok(outputs.items.some(item => item.fileId === pdf.id && item.mode === 'returned' && item.closed));
        await call(local, 'panel_action', { action: 'remove', ...download, fileId: pdf.id, confirm: true });
        assert.equal(await readFile(path.join(workspace, 'sheet.pdf'), 'utf8'), 'changed original');
        const saved = await readFile(path.join(directory, 'work/sessions', first.id + '.jsonl'), 'utf8');
        assert.ok(!saved.includes(sampleImage().toString('base64')));
        assert.ok(saved.includes(first.attachments[0].id));
        const gated = path.join(workspace, 'hold-model');
        await mkdir(gated);
        const task = await tool('agent_spawn', { provider: 'agy', cwd: gated, prompt: 'queue change' });
        await tool('agent_configure', { id: task.id, model: 'next' });
        await writeFile(path.join(fixture, 'releaseturn'), 'go');
        await waitCompleted(local, task.id);
        const cancelText = new AbortController();
        const textSend = client.callTool({ name: 'agent_send', arguments: { id: task.id,
            prompt: 'must never run' } }, undefined, { signal: cancelText.signal });
        await until(() => readFile(path.join(fixture, 'heldconfig')).catch(() => false), 'model selection barrier');
        cancelText.abort();
        await assert.rejects(textSend);
        await tool('agent_list', {});
        await writeFile(path.join(fixture, 'releaseconfig'), 'go');
        const final = await waitCompleted(local, task.id);
        assert.equal(final.model, 'next');
        assert.equal(final.events.filter(event => event.method === 'bridge/prompt').length, 1);
        await tool('agent_close', { id: task.id });
    } finally {
        await client.close();
    }
}

async function main() {
    const directory = await mkdtemp(path.join(await realpath(tmpdir()), 'attachment-bridge-'));
    const fixture = path.join(directory, 'work', 'fixture');
    let bridge;
    const stateAlias = path.join(directory, 'redirected-state');
    const stateTarget = path.join(directory, 'state-target');
    try {
        await mkdir(fixture, { recursive: true });
        await mkdir(stateTarget);
        await symlink(stateTarget, stateAlias, 'junction');
        await symlink(path.join(directory, 'work'), path.join(stateTarget, 'work'), 'junction');
        await writeFile(path.join(fixture, 'acp'), acpSource());
        // PowerShell and its Add-Type compiler need a usable Windows profile
        // even in the isolated bridge. Never inherit the runner's user data.
        const osEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
            /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|OS|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|PROGRAMDATA)$/i.test(name)));
        Object.assign(osEnv, { HOME: directory, USERPROFILE: directory, LOCALAPPDATA: directory,
            APPDATA: directory, TMP: directory, TEMP: directory,
            PSModulePath: path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules') });
        bridge = spawn(process.execPath, [path.join(root, 'plugin/service.mjs')], {
            env: { ...osEnv, AGY_BIN: process.execPath, AGENT_DOCK_HOME: directory, AGENT_DOCK_STATE_DIR: stateAlias },
            stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true
        });
        const local = await until(async function serviceReady() {
            try { return JSON.parse(await readFile(path.join(stateAlias, '.local.json'), 'utf8')); }
            catch { return null; }
        }, 'isolated service');
        const largePng = Buffer.concat([sampleImage(), Buffer.alloc(128 * 1024)]);
        const smallPng = sampleImage();
        const noteText = 'synthetic attachment text\n';
        assert.ok(largePng.length > 100_000);
        const firstImage = await upload(local, largePng, 'first.png', 'image/png');
        const note = await upload(local, Buffer.from(noteText), 'note.txt', 'text/plain');
        const firstPrompt = 'Inspect the synthetic attachments';
        await call(local, 'panel_action', { action: 'create', provider: 'agy', prompt: firstPrompt,
            attachments: [{ id: firstImage.id, mode: 'auto', expected: 'path' }] }, false);
        assert.equal((await call(local, 'agent_list', {})).agents.length, 0);
        const agent = await call(local, 'panel_action', {
            action: 'create', provider: 'agy', prompt: firstPrompt,
            attachments: [{ id: firstImage.id, mode: 'auto' }, { id: note.id, mode: 'path' }]
        });
        assert.ok(agent.id);
        await waitCompleted(local, agent.id);
        const firstCapture = (await readCaptures(fixture, 1))[0];
        assert.ok(firstCapture.texts.includes(firstPrompt));
        assert.deepEqual(firstCapture.images, [{ mimeType: 'image/png', size: largePng.length, sha256: firstImage.sha256 }]);
        assert.equal(await readFile(attachmentPath(firstCapture.texts), 'utf8'), noteText);

        await call(local, 'panel_action', { action: 'send', id: agent.id, prompt: 'Reject unknown', attachments: [{ id: randomUUID(), mode: 'inline' }] }, false);
        await call(local, 'panel_action', { action: 'send', id: agent.id, prompt: 'Reject consumed', attachments: [{ id: firstImage.id, mode: 'inline' }] }, false);
        assert.equal((await call(local, 'agent_get', { id: agent.id })).events.filter((event) => event.method === 'bridge/prompt').length, 1);

        const secondImage = await upload(local, smallPng, 'second.png', 'image/png');
        await call(local, 'panel_action', { action: 'send', id: agent.id, prompt: 'Auto after image history', attachments: [{ id: secondImage.id, mode: 'auto' }] });
        await waitCompleted(local, agent.id);
        const secondCapture = (await readCaptures(fixture, 2))[1];
        assert.deepEqual(secondCapture.images, []);
        assert.deepEqual(await readFile(attachmentPath(secondCapture.texts)), smallPng);

        const inlineImage = await upload(local, smallPng, 'inline.png', 'image/png');
        assert.notEqual(inlineImage.id, secondImage.id);
        await call(local, 'agent_send', { id: agent.id, prompt: 'No root upload', attachments: [{ id: inlineImage.id, mode: 'inline' }] }, false);
        await call(local, 'panel_action', { action: 'send', id: agent.id, prompt: '/usage', attachments: [{ id: inlineImage.id, mode: 'inline' }] }, false);
        await call(local, 'panel_action', { action: 'send', id: agent.id, prompt: 'Explicit inline resend', attachments: [{ id: inlineImage.id, mode: 'inline' }] });
        const finalAgent = await waitCompleted(local, agent.id);
        const captures = await readCaptures(fixture, 3);
        assert.deepEqual(captures[2].images, [{ mimeType: 'image/png', size: smallPng.length, sha256: inlineImage.sha256 }]);
        assert.deepEqual(finalAgent.events.filter((event) => event.method === 'bridge/turn_end').map((event) => event.params.stopReason), ['end_turn', 'end_turn', 'end_turn']);

        const sync = await call(local, 'panel_sync', { id: agent.id, recent: true, compact: true });
        const prompts = sync.agent.events.filter((event) => event.method === 'bridge/prompt');
        assert.deepEqual(prompts.map((event) => event.params.text), [firstPrompt, 'Auto after image history', 'Explicit inline resend']);
        assert.deepEqual(prompts.map((event) => event.params.attachments.map(({ name, mode }) => ({ name, mode }))), [
            [{ name: 'first.png', mode: 'inline' }, { name: 'note.txt', mode: 'path' }],
            [{ name: 'second.png', mode: 'path' }],
            [{ name: 'inline.png', mode: 'inline' }]
        ]);
        assert.equal(sync.attachmentHistory, true);
        const preview = { id: agent.id, seq: prompts[0].seq, fileId: firstImage.id, action: 'preview', offset: 0 };
        const chunks = [];
        for (let offset = 0; offset < largePng.length; offset += 48 * 1024) {
            const part = await call(local, 'panel_action', { ...preview, offset });
            assert.equal(part.offset, offset);
            chunks.push(Buffer.from(part.data, 'base64'));
        }
        assert.deepEqual(Buffer.concat(chunks), largePng);
        for (const invalid of [{ seq: prompts[1].seq }, { id: randomUUID() }, { fileId: '../x' }, { offset: -1 }, { offset: 1 }]) {
            await call(local, 'panel_action', { ...preview, ...invalid }, false);
        }
        const duplicate = await call(local, 'panel_action', { ...preview, action: 'reuse' });
        assert.notEqual(duplicate.id, firstImage.id);
        assert.equal(duplicate.sha256, firstImage.sha256);
        await call(local, 'panel_upload', { action: 'cancel', uploadId: duplicate.id });
        assert.ok((await call(local, 'panel_action', preview)).data);
        await writeFile(attachmentPath(firstCapture.texts), Buffer.alloc(note.size));
        await call(local, 'panel_action', { ...preview, action: 'reuse', fileId: note.id }, false);
        const sessionLog = await readFile(path.join(directory, 'work', 'sessions', agent.id + '.jsonl'), 'utf8');
        for (const bytes of [largePng, smallPng]) {
            const base64 = bytes.toString('base64');
            assert.equal(JSON.stringify(finalAgent).includes(base64), false, 'agent_get excludes image base64');
            assert.equal(JSON.stringify(sync).includes(base64), false, 'panel_sync excludes image base64');
            assert.equal(sessionLog.includes(base64), false, 'session journal excludes image base64');
        }
        await checkAgentAttachments(local, stateAlias, fixture, preview);
        await writeFile(path.join(fixture, 'default.txt'), 'local');
        const implicit = await call(local, 'agent_spawn', { provider: 'agy', prompt: 'default workspace',
            attachments: [{ path: 'default.txt', mode: 'path' }] });
        assert.equal(implicit.cwd, fixture);
        await waitCompleted(local, implicit.id);
        await call(local, 'agent_close', { id: implicit.id });
        console.log(JSON.stringify({ passed: true, chunkedUpload: true, pathAndInlineModes: true, oneUseIds: true,
            redactedHistory: true, agentDispatch: true, archiveCleanup: true }));
    } finally {
        if (bridge?.exitCode === null) { bridge.kill(); await once(bridge, 'exit'); }
        // Windows can retain the fixture child's working directory briefly after bridge exit.
        await rm(directory, { recursive: true, force: true, maxRetries: 4 });
    }
}

await main();
