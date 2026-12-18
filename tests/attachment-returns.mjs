import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createReturns } from '../plugin/attachment-returns.mjs';
import { createAttachmentStore } from '../plugin/attachment-store.mjs';
import { copyVerified } from '../plugin/attachment-windows.mjs';
import { searchHistory, exportHistory } from '../plugin/panel-history.mjs';

// Mirror sessionDirectory even when Windows exposes TEMP through a short name or alias.
const root = await mkdtemp(path.join(await fs.promises.realpath(tmpdir()), 'dock-return-'));
try {
    const mixed = createReturns(root);
    mixed.collect({ type: 'text', text: '[[dock-file:sheet.pdf]]' });
    mixed.collect({ type: 'resource', resource: { uri: 'attachment://local/output.txt', text: 'reply' } });
    assert.deepEqual(mixed.finish().files.map(item => item.path || item.name), ['sheet.pdf', 'output.txt']);
    const examples = createReturns(root);
    for (const text of [' \t[[dock-file:indented.txt]]\n   \t[[dock-file:also-code]]\n~',
        '~~' + 'x'.repeat(4100), '\n[[dock-file:fenced]]\n~~~' + ' '.repeat(5000),
        '\n[[dock-file:outside]]\n', '~'.repeat(4100), '\n~~~\n[[dock-file:still-inside]]\n',
        '~'.repeat(4101), '\n[[dock-file:after]]']) examples.collect({ type: 'text', text });
    assert.deepEqual(examples.finish().files.map(item => item.path), ['outside', 'after']);
    const listed = createReturns(root);
    for (const text of ['- ~~', '~text\n  [[dock-file:hidden.txt]]\n  ~~~\n',
        '10. ' + '\x60'.repeat(3) + 'js\n    [[dock-file:private.txt]]\n    ' + '\x60'.repeat(3),
        '\n[[dock-file:public.txt]]']) listed.collect({ type: 'text', text });
    assert.deepEqual(listed.finish().files, [{ path: 'public.txt' }]);
    const outdent = createReturns(root);
    outdent.collect({ type: 'text', text: '- ~~~text\n  示例\n~~~\n[[dock-file:notes.txt]]\n~~~\n' });
    assert.deepEqual(outdent.finish().files, []);
    const sibling = createReturns(path.join(root, 'work'));
    sibling.collect({ type: 'resource_link', uri: pathToFileURL(path.join(root, 'Work', 'report.txt')).href });
    assert.deepEqual(sibling.finish().files, []);
    const drive = createReturns('E:\\repo');
    drive.collect({ type: 'resource_link', uri: 'file:///e:/repo/report.txt' });
    assert.deepEqual(drive.finish().files, [{ path: 'report.txt' }]);
    const paragraphs = createReturns(root);
    paragraphs.collect({ type: 'text', text: '[[dock-file:first.txt]]' });
    paragraphs.collect({ type: 'image', mimeType: 'image/png', data: 'YQ==' });
    paragraphs.collect({ type: 'text', text: '---\n[[dock-file:second.txt]]' });
    assert.deepEqual(paragraphs.finish().files.map(item => item.path || item.name), ['first.txt', 'agent-2.png', 'second.txt']);
    const heading = createReturns(root);
    heading.collect({ type: 'text', text: '[[dock-file:heading.txt]]\n---\n[[dock-file:second.txt]]' });
    assert.deepEqual(heading.finish().files, [{ path: 'second.txt' }]);
    const collector = createReturns(root);
    for (const text of ['[link](secret.txt)\n    [[dock-file:ignored]]\n~~~txt\n[[dock-file:ignored]]\n~~~\n',
        '[[dock-fi', 'le:文件.txt]]\r\n[[dock-file:文件.txt]]\n', 'inline [[dock-file:ignored]]\n']) {
        collector.collect({ type: 'text', text });
    }
    const uri = pathToFileURL(path.join(root, '文件.txt')).href;
    collector.collect({ type: 'resource_link', uri });
    collector.collect({ type: 'resource_link', uri: 'https://example.invalid/remote' });
    collector.collect({ type: 'audio', mimeType: 'audio/wav', data: 'YQ==' });
    collector.collect({ type: 'resource', resource: { uri: 'file:///output.pdf', mimeType: 'application/pdf', blob: 'Yg==' } });
    collector.collect({ type: 'resource', resource: { uri: 'file:///bad.png', blob: 'not-base64' } });
    const returns = collector.finish();
    assert.deepEqual(returns.files.map(item => item.path || item.name), ['文件.txt', 'agent-3.wav', 'output.pdf']);
    assert.equal(returns.warnings.length, 2);
    const limit = createReturns(root);
    for (let i = 0; i < 20; i++) limit.collect({ type: 'text', text: '[[dock-file:' + i + ']]\n' });
    const capped = limit.finish();
    assert.equal(capped.files.length, 16);
    assert.equal(capped.warnings.length, 1);
    const folder = path.join(root, 'managed');
    const store = createAttachmentStore(folder);
    const source = path.join(root, '文件.txt');
    const body = Buffer.alloc(130000, 23);
    await writeFile(source, body);
    const signal = new AbortController().signal;
    const workspace = path.join(root, 'workspace');
    await mkdir(workspace);
    await link(source, path.join(workspace, 'alias.txt'));
    const alias = { path: 'alias.txt' };
    await assert.rejects(store.prepareAgent([alias], workspace, {}, () => {}, signal), /硬链接/);
    await store.saveReturns(workspace, { files: [alias], warnings: [] }, result => {
        assert.deepEqual(result.attachments, []);
        assert.match(result.warnings[0], /硬链接/);
    }, signal);
    assert.deepEqual(await readdir(path.join(folder, 'pending')), []);
    await rm(path.join(workspace, 'alias.txt'));
    // Swap a directory only during open. Both surrounding pathname checks
    // see the original file, while the inherited handle refers outside.
    const subdir = path.join(workspace, 'sub');
    const parked = path.join(workspace, 'original');
    const other = path.join(root, 'other');
    await mkdir(subdir);
    await mkdir(other);
    await writeFile(path.join(subdir, 'test.txt'), 'inside');
    await writeFile(path.join(other, 'test.txt'), 'beyond');
    const openFile = fs.promises.open;
    const realpath = fs.promises.realpath;
    try {
        fs.promises.realpath = async file => file === path.join(workspace, 'sub', 'test.txt')
            ? path.join(root, 'Workspace', 'sub', 'test.txt') : realpath(file);
        syncBuiltinESMExports();
        await assert.rejects(store.prepareAgent([{ path: 'sub/test.txt' }], workspace, {}, () => {}, signal), /超出工作目录/);
    } finally {
        fs.promises.realpath = realpath;
        syncBuiltinESMExports();
    }
    let swapped = 0;
    try {
        fs.promises.open = async function replaceParent(file, flags) {
            if (file !== path.join(subdir, 'test.txt')) return openFile(file, flags);
            await fs.promises.rename(subdir, parked);
            await fs.promises.symlink(other, subdir, 'junction');
            try {
                swapped++;
                return await openFile(file, flags);
            } finally {
                await fs.promises.unlink(subdir);
                await fs.promises.rename(parked, subdir);
            }
        };
        syncBuiltinESMExports();
        const ref = { path: 'sub/test.txt' };
        await assert.rejects(store.prepareAgent([ref], workspace, {}, () => {}, signal), /超出工作目录/);
        await store.saveReturns(workspace, { files: [ref], warnings: [] }, result => {
            assert.deepEqual(result.attachments, []);
            assert.match(result.warnings[0], /超出工作目录/);
        }, signal);
        assert.equal(swapped, 2);
    } finally {
        fs.promises.open = openFile;
        syncBuiltinESMExports();
    }
    await assert.rejects(store.saveReturns(root, returns, () => { throw new Error('journal'); }, signal), /journal/);
    assert.deepEqual(await readdir(folder), ['pending']);
    assert.deepEqual(await readdir(path.join(folder, 'pending')), []);
    const rename = fs.renameSync;
    let partial;
    try {
        fs.renameSync = function failSecondMove(from, to) {
            if (to.endsWith('-locked.txt')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
            return rename(from, to);
        };
        syncBuiltinESMExports();
        const files = ['a.txt', 'locked.txt', 'b.txt'].map(name => ({ name, bytes: Buffer.from(name) }));
        await store.saveReturns(root, { files, warnings: [] }, data => { partial = data; }, signal);
    } finally {
        fs.renameSync = rename;
        syncBuiltinESMExports();
    }
    assert.deepEqual(partial.attachments.map(item => item.name), ['a.txt', 'b.txt']);
    assert.match(partial.warnings[0], /返回文件 2/);
    assert.deepEqual(await readdir(path.join(folder, 'pending')), []);
    for (const file of partial.attachments) await store.historyFile(file, 'remove', undefined, signal);
    const controller = new AbortController();
    const saving = store.saveReturns(root, returns, () => assert.fail('cancelled'), controller.signal);
    controller.abort();
    await assert.rejects(saving, /abort/i);
    assert.deepEqual(await readdir(path.join(folder, 'pending')), []);
    let params;
    await store.saveReturns(root, returns, data => { params = data; }, signal);
    const meta = params.attachments[0];
    assert.equal(meta.sha256, createHash('sha256').update(body).digest('hex'));
    const cached = await store.historyFile(meta, 'preview', 0, signal);
    assert.deepEqual(Buffer.from(cached.data, 'base64'), body.subarray(0, 49152));
    if (process.platform === 'win32') {
        // Reproduce Node 23.10 on Windows even on hosts with newer libuv.
        const lstat = fs.lstatSync;
        try {
            fs.lstatSync = (file, options) => {
                const info = lstat(file, options);
                if (options?.bigint) info.dev = 0n;
                return info;
            };
            syncBuiltinESMExports();
            const chunk = await store.historyFile({ ...meta }, 'download', 49152, signal);
            assert.deepEqual(Buffer.from(chunk.data, 'base64'), body.subarray(49152, 98304));
            const draft = await store.historyFile(meta, 'reuse', undefined, signal);
            assert.equal(draft.sha256, meta.sha256);
            store.upload({ action: 'cancel', uploadId: draft.id });
            // A zero path volume must never turn the reader's volume into a wildcard.
            fs.promises.open = async (...args) => {
                const reader = await openFile(...args);
                const stat = reader.stat.bind(reader);
                reader.stat = async options => {
                    const info = await stat(options);
                    info.dev += 1n;
                    return info;
                };
                return reader;
            };
            syncBuiltinESMExports();
            for (const action of ['preview', 'download', 'reuse']) {
                await assert.rejects(store.historyFile(meta, action, 0, signal), /已变化/);
            }
        } finally {
            fs.lstatSync = lstat;
            fs.promises.open = openFile;
            syncBuiltinESMExports();
        }
    }
    const replacement = path.join(other, 'replacement.txt');
    await writeFile(replacement, Buffer.alloc(body.length, 42));
    try {
        // Only redirect the descriptor. All lstat calls still see the verified copy.
        fs.promises.open = () => openFile(replacement, 'r');
        syncBuiltinESMExports();
        for (const action of ['preview', 'download']) {
            await assert.rejects(store.historyFile(meta, action, 49152, signal), /已变化/);
        }
    } finally {
        fs.promises.open = openFile;
        syncBuiltinESMExports();
    }
    const event = { method: 'bridge/attachments', seq: 1, params };
    const agent = { id: 'returns', name: 'fixture', events: [event] };
    const found = await searchHistory(agent, { query: 'output.pdf' });
    assert.equal(found.matches[0].seq, 1);
    const transcript = await exportHistory(agent, root);
    assert.match(await readFile(transcript.file, 'utf8'), /output\.pdf/);
    const destination = path.join(root, '另存为.txt');
    await copyVerified(source, meta, destination, signal);
    assert.deepEqual(await readFile(destination), body);
    await assert.rejects(copyVerified(source, meta, destination, signal), /已存在/);
    await writeFile(source, Buffer.alloc(body.length));
    const changed = path.join(root, 'bad.txt');
    await assert.rejects(copyVerified(source, meta, changed, signal), /校验失败/);
    await assert.rejects(readFile(changed), { code: 'ENOENT' });
    console.log('Agent returns, limits, rollback, cancellation, history and verified copies passed');
} finally {
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
