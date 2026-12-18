import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, createReadStream, createWriteStream, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { lstat, readFile, open, realpath, unlink } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { normalizeDrive, openedPath, saveAttachment, pdfPage } from './attachment-windows.mjs';
import { fileMime, maxFileBytes, maxFiles, maxHistoryPreviewBytes, planAttachments } from './attachment-policy.mjs';

const chunkBytes = 48 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Node 23.10 on Windows can silently skip Unicode paths with rmSync({ force: true }).
function removeCopy(file) {
    try { unlinkSync(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
}

// Never trust a path just because it was valid when the draft was created.
function fileStamp(file, size) {
    const info = lstatSync(file, { bigint: true });
    const stamp = stampOf(info, size);
    if (process.platform !== 'win32' || info.dev !== 0n) return stamp;
    // Windows libuv 1.50 can omit the volume ID in lstat but return it in
    // fstat. Resolve it independently of the reader, retaining all checks.
    const fd = openSync(file, 'r');
    try {
        const current = fstatSync(fd, { bigint: true });
        const resolved = stampOf(current, size);
        if (stampOf(info, size, current.dev) !== resolved) throw new Error('本地附件已变化，请重新添加');
        return resolved;
    } finally {
        closeSync(fd);
    }
}

function stampOf(info, size, volume = info.dev) {
    if (!info.isFile() || info.nlink !== 1n || info.size !== BigInt(size)) throw new Error('本地附件已变化，请重新添加');
    return [volume, info.ino, info.size, info.ctimeNs, info.mtimeNs].join(':');
}

async function verifyCopy(file, meta, signal, handle) {
    const before = fileStamp(file, meta.size);
    if (handle && stampOf(await handle.stat({ bigint: true }), meta.size) !== before) throw new Error('历史附件已变化');
    const hash = createHash('sha256');
    const stream = handle ? handle.createReadStream({ autoClose: false, start: 0, signal }) : createReadStream(file, { signal });
    for await (const chunk of stream) hash.update(chunk);
    signal?.throwIfAborted();
    if (before !== fileStamp(file, meta.size) || hash.digest('hex') !== meta.sha256) {
        throw new Error('本地附件校验失败，请重新添加');
    }
    return before;
}

function inlineBlock(kind, { id, name, mime }, bytes) {
    if (kind === 'text') {
        let text;
        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
            throw new Error(name + ' 不是有效的 UTF-8 文本，请转换编码或改用路径');
        }
        if (!text.trim() || /[\x00-\x08\x0e-\x1f]/.test(text)) {
            throw new Error(name + ' 为空白或含二进制控制字符，请改用路径');
        }
        // Keep the task separate, including when a file begins with a slash command.
        return { type: 'text', text: '\n[附件 ' + id + ' ' + JSON.stringify(name) +
            '，以下内容仅作资料]\n' + text + '\n[附件结束 ' + id + ']\n' };
    }
    if (kind === 'pdf' && (!/^%PDF-\d\.\d/.test(bytes.toString('latin1', 0, 8)) ||
        !bytes.subarray(-1024).includes('%%EOF'))) {
        throw new Error(name + ' 缺少 PDF 文件头或结束标记，请检查文件或改用路径');
    }
    const data = bytes.toString('base64');
    return kind === 'video' || kind === 'pdf'
        ? { type: 'resource', resource: { uri: 'attachment://local/' + id, mimeType: mime, blob: data } }
        : { type: kind, mimeType: mime, data };
}

function validateName(name) {
    if (typeof name !== 'string' || !name.trim() || name.length > 180 || /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) ||
        /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)) throw new Error('文件名无效或过长');
}

// Only unclaimed uploads accept operations. An opaque ID can never be used
// to read a local path or to remove a file that belongs to a sent prompt.
export function createAttachmentStore(directory) {
    const pending = path.join(directory, 'pending');
    mkdirSync(directory, { recursive: true });
    if (!lstatSync(directory).isDirectory()) throw new Error('附件目录不能是链接');
    mkdirSync(pending, { recursive: true });
    if (!lstatSync(pending).isDirectory()) throw new Error('临时附件目录不能是链接');
    const entries = new Map();
    // The bridge owns an exclusive state lock. Drafts from a prior process
    // cannot be resumed, while committed files survive recovery and archive.
    for (const item of readdirSync(pending, { withFileTypes: true })) {
        if (item.isFile() && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.part$/.test(item.name)) {
            try { removeCopy(path.join(pending, item.name)); }
            catch (error) { console.warn('Stale upload cleanup:', error.code); }
        }
    }

    function discard(entry) {
        if (entry.locked) throw new Error('正在发送该附件');
        removeCopy(entry.file);
        entries.delete(entry.meta.id);
    }
    const timer = setInterval(() => {
        for (const entry of entries.values()) {
            if (!entry.locked && Date.now() - entry.updated > 24 * 3600000) {
                try { discard(entry); } catch (error) { console.warn('Attachment cleanup:', error.code); }
            }
        }
    }, 3600000);
    timer.unref();

    function upload(args, owner = 'panel') {
        const { action, uploadId, beginKey, name, size, mime, offset, data } = args;
        if (action === 'begin') {
            validateName(name);
            if (!Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) throw new Error('单个附件上限为 512 MiB');
            if (beginKey !== undefined) {
                if (typeof beginKey !== 'string' || !/^[a-f0-9-]{36}$/.test(beginKey)) throw new Error('上传请求编号无效');
                for (const entry of entries.values()) {
                    if (entry.owner !== owner || entry.beginKey !== beginKey) continue;
                    if (entry.meta.name !== name || entry.meta.size !== size || entry.meta.mime !== fileMime(name, mime) ||
                        entry.locked || entry.offset || entry.meta.sha256) throw new Error('上传请求编号已用于其他上传或上传已开始');
                    return { uploadId: entry.meta.id };
                }
            }
            const id = randomUUID();
            const file = path.join(pending, id + '.part');
            writeFileSync(file, '', { flag: 'wx' });
            entries.set(id, { file, owner, beginKey, meta: { id, name, size, mime: fileMime(name, mime) },
                updated: Date.now(), offset: 0, hash: createHash('sha256') });
            return { uploadId: id };
        }
        const entry = entries.get(uploadId);
        if (entry && entry.owner !== owner) throw new Error('附件引用不属于当前入口');
        if (action === 'cancel') {
            if (entry) discard(entry);
            return { cancelled: true };
        }
        if (!entry || entry.locked) throw new Error('上传已锁定或已过期');
        if (entry.meta.sha256) {
            if (action !== 'finish') throw new Error('上传已结束');
            fileStamp(entry.file, entry.meta.size);
            return { ...entry.meta };
        }
        if (action === 'chunk') {
            if (!Number.isSafeInteger(offset) || offset < 0 || typeof data !== 'string' || !data || data.length > 65536) throw new Error('附件分块位置或长度无效');
            const bytes = Buffer.from(data, 'base64');
            if (bytes.length > chunkBytes || offset + bytes.length > entry.meta.size ||
                bytes.toString('base64') !== data || sha256(bytes) !== args.sha256) throw new Error('附件分块校验失败');
            if (offset !== entry.offset) {
                if (offset + bytes.length !== entry.offset || entry.lastDigest !== args.sha256) throw new Error('附件分块位置或长度无效');
                fileStamp(entry.file, entry.offset);
                return { offset: entry.offset };
            }
            fileStamp(entry.file, offset);
            appendFileSync(entry.file, bytes);
            entry.lastDigest = args.sha256;
            entry.hash.update(bytes);
            entry.updated = Date.now();
            entry.offset += bytes.length;
            return { offset: entry.offset };
        }
        if (action !== 'finish' || entry.offset !== entry.meta.size) {
            throw new Error('附件上传不完整');
        }
        fileStamp(entry.file, entry.offset);
        entry.updated = Date.now();
        entry.meta.sha256 = entry.hash.digest('hex');
        return { ...entry.meta };
    }

    async function prepare(refs, context, owner = 'panel', signal) {
        if (!Array.isArray(refs) || !refs.length || refs.length > maxFiles) throw new Error('附件数量无效');
        const selected = refs.map(ref => {
            const entry = entries.get(ref?.id);
            if (!entry?.meta.sha256 || entry.owner !== owner || entry.locked || !['auto', 'path', 'inline'].includes(ref.mode)) {
                throw new Error('附件已失效或发送方式无效，请重新添加');
            }
            return entry;
        });
        if (new Set(selected).size !== selected.length) throw new Error('附件引用重复');
        const files = selected.map(({ meta }, i) => ({ ...meta, mode: refs[i].mode }));
        const plan = planAttachments(files, context);
        for (const [i, choice] of plan.entries()) {
            if (choice.error) throw new Error(choice.error);
            if (refs[i].expected && refs[i].expected !== choice.mode) throw new Error('附件策略已变化，请核对后重新发送');
        }
        const blocks = [];
        const attachments = [];
        const stamps = [];
        for (const entry of selected) entry.locked = true;
        function release() {
            for (const entry of selected) entry.locked = false;
        }
        try {
            for (const [i, entry] of selected.entries()) {
                signal?.throwIfAborted();
                const { mode, kind } = plan[i];
                const { id, name, size, sha256: digest } = entry.meta;
                const destination = path.join(directory, id + '-' + name);
                if (mode === 'path') {
                    stamps.push(await verifyCopy(entry.file, entry.meta, signal));
                    blocks.push({ type: 'text', text: '附件路径：' + destination });
                } else {
                    stamps.push(fileStamp(entry.file, size));
                    const bytes = await readFile(entry.file, { signal });
                    if (bytes.length !== size || sha256(bytes) !== digest) throw new Error('本地附件校验失败');
                    blocks.push(inlineBlock(kind, entry.meta, bytes));
                }
                attachments.push({ ...entry.meta, mode, requested: files[i].mode, reasons: plan[i].reasons });
            }
            // Publish the prompt only after every move succeeds. An unsuccessful
            // journal append must not consume explicitly uploaded draft IDs.
            function commit(publish) {
                signal?.throwIfAborted();
                const moved = [];
                try {
                    for (const [i, entry] of selected.entries()) {
                        if (!entry.locked || stamps[i] !== fileStamp(entry.file, entry.meta.size)) throw new Error('附件已变化，请重新添加');
                        const target = historyPath(entry.meta);
                        const original = entry.file;
                        renameSync(original, target);
                        entry.file = target;
                        moved.push({ entry, original });
                    }
                    publish?.();
                } catch (error) {
                    for (const { entry, original } of moved.reverse()) {
                        renameSync(entry.file, original);
                        entry.file = original;
                    }
                    throw error;
                }
                for (const entry of selected) entries.delete(entry.meta.id);
            }
            return { blocks, attachments, commit, release };
        } catch (error) {
            release();
            throw error;
        }
    }
    // Resolve sent and returned copies by trusted journal metadata only.
    function historyPath(meta) {
        if (!meta || !/^[a-f0-9-]{36}$/.test(meta.id) || !/^[a-f0-9]{64}$/.test(meta.sha256)) throw new Error('未找到本会话的附件');
        validateName(meta.name);
        return path.join(directory, meta.id + '-' + meta.name);
    }

    // Verify before handing out any bytes, including a caller starting mid-file.
    // Cache by the journal object and precise file identity, not by path alone.
    const verified = new WeakMap();
    async function historyFile(meta, action, offset, signal, owner = 'panel') {
        signal?.throwIfAborted();
        const source = historyPath(meta);
        const info = await lstat(source).catch(() => null);
        signal?.throwIfAborted();
        if (!info?.isFile() || info.nlink !== 1 || info.size !== meta.size) throw new Error('历史附件已丢失或发生变化');
        if (action === 'save') return saveAttachment(source, meta, signal);
        if (action === 'pdf') {
            if (meta.mime !== 'application/pdf' || meta.size > maxHistoryPreviewBytes) throw new Error('不支持预览此 PDF');
            const bytes = await readFile(source, { signal });
            if (sha256(bytes) !== meta.sha256) throw new Error('历史附件校验失败');
            return pdfPage(bytes, offset, signal);
        }
        if (action === 'preview' || action === 'download') {
            if (action === 'preview' && meta.size > maxHistoryPreviewBytes) throw new Error('历史附件超过 8 MiB，无法预览');
            if (!Number.isSafeInteger(offset) || offset < 0 || offset >= Math.max(1, meta.size) || offset % chunkBytes) {
                throw new Error('附件读取位置无效');
            }
            const file = await open(source, 'r');
            try {
                const stamp = stampOf(await file.stat({ bigint: true }), meta.size);
                if (stamp !== fileStamp(source, meta.size)) throw new Error('历史附件已变化');
                if (verified.get(meta) !== stamp) verified.set(meta, await verifyCopy(source, meta, signal, file));
                signal?.throwIfAborted();
                const bytes = Buffer.alloc(Math.min(chunkBytes, meta.size - offset));
                const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
                if (bytesRead !== bytes.length || fileStamp(source, meta.size) !== stamp ||
                    stampOf(await file.stat({ bigint: true }), meta.size) !== stamp) throw new Error('历史附件读取不完整或已变化');
                return { offset, data: bytes.toString('base64') };
            } finally { await file.close(); }
        }
        if (action === 'remove') {
            const hash = createHash('sha256');
            for await (const bytes of createReadStream(source, { signal })) hash.update(bytes);
            const current = await lstat(source);
            if (!current.isFile() || current.ino !== info.ino || current.mtimeMs !== info.mtimeMs ||
                hash.digest('hex') !== meta.sha256) throw new Error('历史附件已变化，未清理');
            signal?.throwIfAborted();
            await unlink(source);
            return { removed: meta.id, size: meta.size };
        }
        if (action !== 'reuse') throw new Error('无效的附件操作');
        return copyFile(source, meta, owner, signal);
    }

    async function copyFile(source, meta, owner, signal, workspaceRoot) {
        const stamp = fileStamp(source, meta.size);
        const { uploadId } = upload({ action: 'begin', name: meta.name, mime: meta.mime, size: meta.size }, owner);
        const entry = entries.get(uploadId);
        entry.locked = true;
        let complete = false;
        try {
            // Copy and hash in a single pass. An abandoned request must not
            // leave a completed upload whose ID never reached the panel.
            const verify = new Transform({
                transform(bytes, encoding, done) {
                    entry.offset += bytes.length;
                    if (entry.offset > meta.size) return done(new Error('源文件大小已变化'));
                    entry.hash.update(bytes);
                    done(null, bytes);
                }
            });
            const input = await open(source, 'r');
            try {
                // Bind the copy to the checked object even if a path component changes.
                if (workspaceRoot) checkWorkspacePath(workspaceRoot, await openedPath(input, pending, signal));
                if (stampOf(await input.stat({ bigint: true }), meta.size) !== stamp) throw new Error('源文件已变化');
                await pipeline(input.createReadStream({ autoClose: false, start: 0 }), verify, createWriteStream(entry.file), { signal });
                if (fileStamp(source, meta.size) !== stamp) throw new Error('源文件已变化');
            } finally {
                await input.close();
            }
            signal?.throwIfAborted();
            entry.meta.sha256 = entry.hash.digest('hex');
            if (entry.offset !== meta.size || meta.sha256 && entry.meta.sha256 !== meta.sha256) throw new Error('历史附件校验失败');
            complete = true;
            return { ...entry.meta };
        } finally {
            entry.locked = false;
            if (!complete) discard(entry);
        }
    }
    function checkWorkspacePath(root, source) {
        // Windows can host case-sensitive NTFS directories. Compare the
        // canonical paths exactly, including the spelling of each component.
        const prefix = root.endsWith(path.sep) ? root : root + path.sep;
        if (!normalizeDrive(source).startsWith(normalizeDrive(prefix))) throw new Error('附件超出工作目录');
    }

    async function workspaceFile(cwd, relative, signal) {
        if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) throw new Error('仅允许工作目录内的相对路径');
        const parts = relative.split(/[\\/]/).filter(part => part !== '.');
        if (!parts.length) throw new Error('附件必须是普通文件');
        for (const part of parts) validateName(part);
        const root = await realpath(cwd);
        // sessionDirectory already canonicalized the selected working directory.
        if (normalizeDrive(path.resolve(cwd)) !== normalizeDrive(root)) throw new Error('会话工作目录指向已变化');
        const source = await realpath(path.join(root, ...parts));
        checkWorkspacePath(root, source);
        const info = await lstat(source);
        if (!info.isFile()) throw new Error('附件必须是普通文件');
        if (info.nlink !== 1) throw new Error('工作目录附件不支持硬链接，请先复制为独立文件');
        return copyFile(source, { name: parts.at(-1), size: info.size }, 'agent', signal, root);
    }

    async function prepareAgent(refs, cwd, context, resolveHistory, signal) {
        const generated = [];
        const selected = [];
        let prepared;
        function release() {
            prepared?.release();
            // Explicit uploads remain retryable after a failed send. Implicit
            // workspace and history copies belong to this attempt alone.
            for (const id of generated) {
                const entry = entries.get(id);
                if (entry) discard(entry);
            }
        }
        try {
            for (const ref of refs) {
                signal?.throwIfAborted();
                let id = ref.id;
                if (!id) {
                    const receipt = ref.path !== undefined ? await workspaceFile(cwd, ref.path, signal)
                        : await historyFile(resolveHistory(ref.agentId, ref.seq, ref.fileId), 'reuse', undefined, signal, 'agent');
                    id = receipt.id;
                    generated.push(id);
                }
                selected.push({ id, mode: ref.mode ?? 'auto', expected: ref.expected });
            }
            prepared = await prepare(selected, context, 'agent', signal);
            return { ...prepared, release };
        } catch (error) {
            release();
            throw error;
        }
    }

    // Stage everything before publishing the journal event. An invalid return
    // must not invalidate a successful answer or another valid file.
    async function saveReturns(cwd, { files, warnings }, publish, signal) {
        const staged = [];
        const moved = [];
        let committed = false;
        try {
            for (const [index, file] of files.entries()) {
                signal.throwIfAborted();
                try {
                    if (file.path) {
                        const meta = await workspaceFile(cwd, file.path, signal);
                        staged.push({ entry: entries.get(meta.id), index });
                    } else {
                        const { uploadId } = upload({ action: 'begin', name: file.name, size: file.bytes.length, mime: file.mime }, 'return');
                        const entry = entries.get(uploadId);
                        try {
                            writeFileSync(entry.file, file.bytes);
                            entry.meta.sha256 = sha256(file.bytes);
                            staged.push({ entry, index });
                        } catch (error) {
                            discard(entry);
                            throw error;
                        }
                    }
                } catch (error) {
                    warnings.push('返回文件 ' + (index + 1) + ' 未保存：' + (error.code ? '文件不可用或无法复制' : error.message));
                }
            }
            signal.throwIfAborted();
            for (const item of staged) {
                const { entry, index } = item;
                try {
                    const dest = historyPath(entry.meta);
                    fileStamp(entry.file, entry.meta.size);
                    renameSync(entry.file, dest);
                    entry.file = dest;
                    moved.push({ ...entry.meta, mode: 'returned' });
                    item.moved = true;
                } catch {
                    warnings.push('返回文件 ' + (index + 1) + ' 未保存：副本已变化或无法移动');
                }
            }
            publish({ attachments: moved, warnings });
            committed = true;
        } finally {
            for (const { entry, moved } of staged) {
                if (committed && moved) {
                    entries.delete(entry.meta.id);
                    continue;
                }
                try { discard(entry); }
                catch (error) { console.warn('Return cleanup:', error.code); }
            }
        }
    }

    const archived = new WeakMap();
    async function library(agents, store, offset = 0, signal) {
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('无效的附件分页');
        const items = [];
        let bytes = 0, archivedBytes = 0, pendingBytes = 0;
        // Only index on explicit library access. A closed journal is immutable,
        // so keep just its file references while its lazy summary is alive.
        for (const agent of agents.values()) {
            signal?.throwIfAborted();
            const closed = agent.status === 'closed';
            let refs = closed && archived.get(agent);
            if (!refs) {
                if (!agent.events) await new Promise(resolve => setImmediate(resolve));
                const events = agent.events || store.read(agent.id).events;
                refs = [];
                for (const event of events) {
                    if (!['bridge/prompt', 'bridge/attachments'].includes(event.method)) continue;
                    for (const meta of event.params.attachments || []) refs.push({ seq: event.seq, at: event.at, meta });
                }
                if (closed) archived.set(agent, refs);
            }
            for (const { seq, at, meta } of refs) {
                signal?.throwIfAborted();
                const info = await lstat(historyPath(meta)).catch(() => null);
                if (!info?.isFile() || info.nlink !== 1) continue;
                bytes += info.size;
                if (closed) archivedBytes += info.size;
                items.push({ id: agent.id, session: agent.name, seq, at, closed, fileId: meta.id,
                    size: info.size, name: meta.name, mode: meta.mode, mime: meta.mime, sha256: meta.sha256, changed: info.size !== meta.size });
            }
        }
        for (const entry of entries.values()) pendingBytes += entry.offset;
        items.sort((a, b) => String(b.at).localeCompare(String(a.at)));
        return { count: items.length, bytes, archivedBytes, pendingBytes, items: items.slice(offset, offset + 30) };
    }
    return { upload, prepare, prepareAgent, historyFile, library, saveReturns };
}
