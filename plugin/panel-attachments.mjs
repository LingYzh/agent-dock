import { createElement, X } from 'lucide';
import { uploadFile, discardUpload } from './upload-client.mjs';
import { fileMime, isTextMime, planAttachments, MiB, maxFiles, maxFileBytes, maxHistoryPreviewBytes } from './attachment-policy.mjs';
import { openDialog, closeDialog } from './panel-motion.mjs';
import { playLocalMedia } from './panel-media.mjs';

export function fileSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    return bytes < MiB ? Math.ceil(bytes / 1024) + ' KiB' : (bytes / MiB).toFixed(2) + ' MiB';
}

export function measuredImages(sample) {
    const route = { 'cloud-code': 'Cloud Code', messages: 'Messages', responses: 'Responses' }[sample.protocol];
    return '上次主请求 · ' + route + ' · 内联 ' + sample.inlineCount + ' 张（' + fileSize(sample.inlineBytes) +
        '） · 文件 ID ' + sample.fileCount + ' · 链接 ' + sample.urlCount;
}

export function budgetText(items, choices, context) {
    if (!items.some(item => item.mime.startsWith('image/'))) return '';
    if (!context) return '选择 Harness 后估算图片用量';
    const route = { agy: 'Antigravity', claude: 'Claude Code', dsh: 'DSH' }[context.provider];
    const total = items.reduce((sum, item, i) => sum + (choices[i].kind === 'image' && choices[i].mode === 'inline' ? item.size : 0), 0);
    const history = context.historyBytes == null ? '未知' : fileSize(context.historyBytes);
    const label = [route, context.modelProvider, context.pending && '待确认'].filter(Boolean).join(' · ');
    return label + ' · 本轮图片 ' + fileSize(total) + ' + 历史 ' + history + ' / 10 MiB';
}

function previewableImage(file) {
    return /^image\/(png|jpeg|webp|gif)$/.test(file.mime);
}

async function loadPreview(file, ref, invoke, signal) {
    if (file.source) return file.source;
    if (file.size > maxHistoryPreviewBytes) throw new Error('历史附件超过 8 MiB，仅显示文件信息。');
    const bytes = new Uint8Array(file.size);
    for (let offset = 0; offset < bytes.length; offset += 48 * 1024) {
        signal.throwIfAborted();
        const chunk = await invoke('panel_action', { action: 'preview', ...ref, offset }, signal);
        const raw = atob(chunk.data);
        if (chunk.offset !== offset || raw.length !== Math.min(48 * 1024, bytes.length - offset)) throw new Error('预览数据不完整');
        for (let i = 0; i < raw.length; i++) bytes[offset + i] = raw.charCodeAt(i);
    }
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    if (hash !== file.sha256) throw new Error('历史附件校验失败');
    return new Blob([bytes], { type: file.mime });
}

export function setupAttachments({ invoke, update, showError }) {
    const pick = document.querySelector('#attach');
    const input = document.querySelector('#attach-input');
    const tray = document.querySelector('#attachments');
    const strip = document.querySelector('#image-strip');
    const warnings = document.querySelector('#image-warnings');
    const otherFiles = document.querySelector('#file-list');
    const drop = document.querySelector('#file-drop');
    const budget = document.querySelector('#image-budget');
    const dialog = document.querySelector('#media-dialog');
    const content = document.querySelector('#media-content');
    const reuse = document.querySelector('#media-reuse');
    const save = document.querySelector('#media-save');
    const status = document.querySelector('#media-status');
    let downloads = false;
    const library = document.querySelector('#attachment-library');
    const libraryFiles = document.querySelector('#library-files');
    const libraryNote = document.querySelector('#library-note');
    const pages = document.querySelector('#library-pages');
    let reading;
    let preview;
    let objectUrl;
    const drafts = new Map();
    let uploadEpoch;
    function syncUploads(epoch) {
        if (!epoch || uploadEpoch === epoch) return;
        if (uploadEpoch) {
            for (const items of drafts.values()) {
                for (const item of items) {
                    item.controller.abort();
                    item.id = undefined;
                    item.error = '桥接服务已重启，请移除并重新添加此附件';
                }
            }
        }
        const changed = uploadEpoch && drafts.size;
        uploadEpoch = epoch;
        if (changed) update();
    }
    let owner;
    let enabled = false;
    let choices = [];
    let pickerOwner;
    let lastRender;
    let queue = Promise.resolve();
    let thumbnails = Promise.resolve();

    // Decode one local image at a time. Keep only a small bitmap for display
    // across policy changes, without requiring blob: permission in the host.
    function prepareThumbnail(item, source) {
        if (!previewableImage(item) || !source) return;
        const tile = document.createElement('span');
        tile.textContent = item.name;
        item.thumbnail = tile;
        thumbnails = thumbnails.then(async function drawThumbnail() {
            const signal = item.controller.signal;
            let bitmap;
            try {
                const blob = await source;
                if (signal.aborted) return;
                bitmap = await createImageBitmap(blob);
                if (signal.aborted) return;
                const canvas = document.createElement('canvas');
                canvas.width = canvas.height = 288;
                const side = Math.min(bitmap.width, bitmap.height);
                canvas.getContext('2d').drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2,
                    side, side, 0, 0, canvas.width, canvas.height);
                tile.replaceChildren(canvas);
            } catch {
                // A failed preview must not prevent sending the original file.
                tile.title = item.name + ' · 无法生成缩略图';
            } finally {
                bitmap?.close();
            }
        });
    }

    function files() {
        return drafts.get(owner) || [];
    }

    function clearPreview() {
        preview?.abort();
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        objectUrl = undefined;
        content.replaceChildren();
        reuse.onclick = null;
        save.onclick = null;
        status.textContent = '';
    }
    dialog.addEventListener('close', clearPreview);
    // The dismissal animation may finish after the server returns.
    dialog.addEventListener('cancel', () => preview?.abort());
    dialog.querySelector('[data-dismiss]').addEventListener('click', () => preview?.abort());

    async function showPdf(ref, page, signal) {
        content.textContent = '正在渲染第 ' + page + ' 页…';
        try {
            const result = await invoke('panel_action', { action: 'pdf', ...ref, page }, signal);
            if (signal.aborted) return;
            const image = document.createElement('img');
            image.className = 'pdf-page';
            image.alt = 'PDF 第 ' + page + ' 页';
            image.src = 'data:image/png;base64,' + result.data;
            const controls = document.createElement('div');
            controls.className = 'pdf-pages';
            const prev = libraryButton('上一页', () => showPdf(ref, page - 1, signal));
            const next = libraryButton('下一页', () => showPdf(ref, page + 1, signal));
            prev.disabled = page === 1;
            next.disabled = page >= result.pages;
            controls.append(prev, page + ' / ' + result.pages, next);
            content.replaceChildren(image, controls);
        } catch (error) {
            if (!signal.aborted) content.textContent = error.message;
        }
    }

    async function showFile(file, ref) {
        clearPreview();
        preview = new AbortController();
        const { signal } = preview;
        let previewSource;
        document.querySelector('#media-title').textContent = file.name;
        document.querySelector('#media-meta').textContent = [file.mime || '文件', fileSize(file.size),
            ref && (file.mode === 'returned' ? '子代理返回' : file.mode === 'inline' ? '已直接注入' : '已按路径发送')].filter(Boolean).join(' · ');
        save.hidden = !ref || !downloads;
        save.disabled = false;
        save.onclick = async function saveFile() {
            save.disabled = true;
            reuse.disabled = true;
            status.textContent = '请在系统窗口中选择新的文件名…';
            try {
                const result = await invoke('panel_action', { action: 'save', ...ref }, signal);
                if (!signal.aborted) status.textContent = result.cancelled ? '已取消保存' : '已保存到 ' + result.path;
            } catch (error) {
                if (!signal.aborted) status.textContent = error.message;
            } finally {
                if (!signal.aborted) save.disabled = reuse.disabled = false;
            }
        };
        const destination = owner;
        reuse.hidden = !ref || !enabled;
        reuse.textContent = ref && ref.id !== owner ? '添加到当前草稿' : '重新添加到草稿';
        reuse.disabled = false;
        reuse.onclick = async function addAgain() {
            if (!enabled || owner !== destination) return;
            if (files().length >= maxFiles) {
                content.textContent = '本轮附件已满，请先移除其他附件。';
                return;
            }
            reuse.disabled = true;
            save.disabled = true;
            try {
                // Keep verified preview bytes with the new draft. Its archived
                // source may be removed while the draft is still open.
                const source = previewSource && await previewSource.catch(() => undefined);
                if (signal.aborted) return;
                const receipt = await invoke('panel_action', { action: 'reuse', ...ref }, signal);
                if (signal.aborted || !enabled || owner !== destination || files().length >= maxFiles) {
                    await discardUpload(receipt.id, invoke);
                    return;
                }
                const list = files();
                const copy = { ...receipt, source, ref, controller: new AbortController(),
                    mode: receipt.mime.startsWith('image/') ? 'auto' : 'path' };
                prepareThumbnail(copy, source);
                list.push(copy);
                drafts.set(owner, list);
                preview.abort();
                closeDialog(dialog, () => { if (library.open) closeDialog(library); });
                update();
            } catch (error) {
                if (!signal.aborted) {
                    content.textContent = error.message;
                    save.disabled = reuse.disabled = false;
                }
            }
        };
        openDialog(dialog);
        if (file.mime === 'application/pdf' && downloads && ref) {
            if (file.size <= maxHistoryPreviewBytes) return showPdf(ref, 1, signal);
            content.textContent = 'PDF 超过 8 MiB，可另存为后查看。';
            return;
        }
        const kind = /^(image|audio|video)\//.exec(file.mime)?.[1];
        const text = isTextMime(fileMime(file.name, file.mime));
        if (!text && (!kind || kind === 'image' && !previewableImage(file))) {
            content.textContent = '此格式仅显示文件信息。';
            return;
        }
        content.textContent = '正在读取预览…';
        try {
            previewSource = loadPreview(file, ref || file.ref, invoke, signal);
            const blob = await previewSource;
            if (signal.aborted) return;
            if (text) {
                const pre = document.createElement('pre');
                pre.textContent = await blob.slice(0, 65536).text() + (blob.size > 65536 ? '\n…仅显示前 64 KiB' : '');
                if (!signal.aborted) content.replaceChildren(pre);
                return;
            }
            const media = document.createElement(kind === 'image' ? 'img' : kind);
            if (kind === 'image') media.alt = file.name;
            else {
                media.controls = true;
                // Detaching a player alone can leave playback or decoding
                // active, especially when the host required a data URL.
                signal.addEventListener('abort', () => {
                    media.onerror = null;
                    media.pause();
                    media.removeAttribute('src');
                    media.load();
                }, { once: true });
            }
            function failed() {
                if (!signal.aborted) content.textContent = '当前浏览器无法预览该媒体。';
            }
            function decodeLocal() {
                if (signal.aborted) return;
                media.onerror = null;
                media.removeAttribute('src');
                media.load();
                content.textContent = '正在解码预览…';
                playLocalMedia(content, blob, kind, signal, failed).catch(failed);
            }
            media.onerror = function retryLocalPreview() {
                if (signal.aborted) return;
                // Some embedded panels block blob: sources. Retry once with
                // local data, capped so a large draft cannot expand in memory.
                if (blob.size > maxHistoryPreviewBytes) return failed();
                URL.revokeObjectURL(objectUrl);
                objectUrl = undefined;
                const reader = new FileReader();
                signal.addEventListener('abort', () => reader.abort(), { once: true });
                reader.onerror = failed;
                reader.onload = () => {
                    if (signal.aborted) return;
                    media.onerror = kind === 'image' ? failed : decodeLocal;
                    media.src = reader.result;
                };
                reader.readAsDataURL(blob.slice(0, blob.size, file.mime));
            };
            objectUrl = URL.createObjectURL(blob);
            media.src = objectUrl;
            content.replaceChildren(media);
        } catch (error) {
            if (!signal.aborted) content.textContent = error.message;
        }
    }

    function sentFile(file, id, seq, interactive) {
        const node = document.createElement(interactive ? 'button' : 'div');
        node.className = 'sent-file';
        node.textContent = file.name + ' · ' + fileSize(file.size) +
            (file.mode === 'returned' ? ' · 子代理返回' : file.mode === 'inline' ? ' · 直接注入' : ' · 按需路径');
        if (interactive) {
            node.type = 'button';
            node.title = downloads ? '查看附件或另存为' : '查看附件';
            node.onclick = () => showFile(file, { id, seq, fileId: file.id });
        }
        return node;
    }

    function libraryButton(label, action) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary dv-button';
        button.textContent = label;
        button.onclick = action;
        return button;
    }

    function libraryRow(item, offset, signal) {
        const row = document.createElement('article');
        const { id, seq, fileId } = item;
        const ref = { id, seq, fileId };
        const info = document.createElement('div');
        const name = libraryButton(item.name, () => showFile({ ...item, id: fileId }, ref));
        name.className = 'library-name';
        const meta = document.createElement('small');
        const sentAt = item.at && new Date(item.at).toLocaleString();
        meta.textContent = [fileSize(item.size), item.mode === 'returned' ? '子代理返回' : '已发送', item.closed ? '已归档' : '未归档', item.session, sentAt,
            item.changed && '副本大小已变化'].filter(Boolean).join(' · ');
        info.append(name, meta);
        row.append(info);
        if (!item.closed || item.changed) return row;

        const remove = libraryButton('清理', function confirmRemoval() {
            const warning = document.createElement('div');
            warning.className = 'confirm-copy';
            warning.textContent = '清理「' + item.session + '」的 ' + item.name + '（' + fileSize(item.size) +
                '）？消息和原文件会保留，此副本将无法再预览或复用。';
            const cancel = libraryButton('取消', () => {
                row.replaceChildren(info, remove);
                remove.focus();
            });
            const confirm = libraryButton('确认清理', async function cleanCopy() {
                confirm.disabled = cancel.disabled = true;
                try {
                    await invoke('panel_action', { action: 'remove', ...ref, confirm: true });
                    if (!signal.aborted) await loadLibrary(offset);
                } catch (error) {
                    if (!signal.aborted) {
                        libraryNote.textContent = error.message;
                        row.replaceChildren(info, remove);
                    }
                }
            });
            confirm.classList.add('confirm-remove');
            row.replaceChildren(warning, cancel, confirm);
            cancel.focus();
        });
        remove.setAttribute('aria-label', '清理 ' + item.name);
        row.append(remove);
        return row;
    }

    async function loadLibrary(offset) {
        reading?.abort();
        reading = new AbortController();
        const { signal } = reading;
        const total = document.querySelector('#library-total');
        total.textContent = '正在统计附件…';
        libraryFiles.replaceChildren();
        pages.hidden = true;
        libraryNote.textContent = '';
        try {
            const data = await invoke('panel_action', { action: 'library', offset }, signal);
            if (signal.aborted) return;
            if (offset && !data.items.length) return loadLibrary(0);
            total.textContent = '共 ' + data.count + ' 件 · ' + fileSize(data.bytes) + '　归档占用 ' +
                fileSize(data.archivedBytes) + '　临时文件 ' + fileSize(data.pendingBytes);
            libraryNote.textContent = !data.count ? '暂无附件。' : enabled
                ? '点击文件名预览或添加到当前草稿。清理只影响所选的归档副本。'
                : '点击文件名预览。在可发送消息的会话中打开附件库，可将副本添加到草稿。';
            for (const item of data.items) libraryFiles.append(libraryRow(item, offset, signal));
            libraryFiles.scrollTop = 0;
            const end = offset + data.items.length;
            pages.hidden = !offset && end === data.count;
            pages.querySelector('span').textContent = (offset + 1) + '–' + end + ' / ' + data.count;
            const prev = pages.querySelector('#library-prev');
            const next = pages.querySelector('#library-next');
            prev.disabled = !offset;
            next.disabled = end >= data.count;
            prev.onclick = () => loadLibrary(Math.max(0, offset - 30));
            next.onclick = () => loadLibrary(end);
        } catch (error) {
            if (!signal.aborted) total.textContent = error.message;
        }
    }

    document.querySelector('#library-open').onclick = function openLibrary() {
        openDialog(library);
        void loadLibrary(0);
    };
    library.addEventListener('close', () => reading?.abort());
    library.querySelector('[data-dismiss]').onclick = () => closeDialog(library);

    function render({ id, active, locked, supported, context }) {
        const switched = id !== owner;
        if (switched && dialog.open) {
            clearPreview();
            dialog.close();
        }
        if (switched && library.open) library.close();
        owner = id;
        enabled = active && !locked && supported;
        pick.disabled = !enabled;
        pick.title = supported ? '添加文件 · 可粘贴或拖入' : '需要更新并重启 Agent Dock 桥接服务';
        if (!enabled) drop.hidden = true;
        const items = files();
        choices = planAttachments(items, context || {});
        const signature = JSON.stringify([owner, enabled, context, items.map(({ name, size, mode, error, id }) =>
            [name, size, mode, error, id])]);
        if (signature !== lastRender) {
            lastRender = signature;
            const estimate = budgetText(items, choices, context);
            budget.hidden = !estimate;
            if (switched || !estimate) budget.open = false;
            budget.querySelector('summary').textContent = estimate;
            budget.querySelector('#image-measured').textContent = context?.lastRequest ? measuredImages(context.lastRequest) : '';
            tray.hidden = !items.length;
            const scroll = switched ? 0 : strip.scrollLeft;
            const listScroll = switched ? 0 : otherFiles.scrollTop;
            const messages = new Map();
            strip.replaceChildren();
            otherFiles.replaceChildren();
            for (const [index, item] of items.entries()) {
                const choice = choices[index];
                const entry = row(item, choice, context);
                entry.dataset.index = index;
                if (!item.thumbnail) {
                    otherFiles.append(entry);
                    continue;
                }
                strip.append(entry);
                const error = item.error || choice.error;
                for (const message of error ? [error] : choice.reasons) {
                    if (!messages.has(message)) messages.set(message, []);
                    messages.get(message).push(strip.childElementCount);
                }
            }
            strip.hidden = !strip.childElementCount;
            otherFiles.hidden = !otherFiles.childElementCount;
            strip.scrollLeft = scroll;
            otherFiles.scrollTop = listScroll;
            warnings.hidden = !messages.size;
            warnings.textContent = [...messages].map(([message, numbers]) =>
                (numbers.length === strip.childElementCount ? '' : '图 ' + numbers.join('、') + ' · ') + message).join('；');
        }
        if (!items.length) return {};
        const reason = items.some(item => item.error) ? '请移除上传失败的附件。' :
            items.some(item => !item.id) ? '正在上传附件。' : choices.find(choice => choice.error)?.error;
        return { present: true, reason };
    }

    function row(item, choice, context) {
        const article = document.createElement('div');
        article.className = item.thumbnail ? 'image-tile' : 'file-row';
        const label = document.createElement('button');
        label.type = 'button';
        label.onclick = () => showFile(item);
        label.setAttribute('aria-label', '预览 ' + item.name);
        label.className = 'file-name';
        label.title = item.name;
        label.append(item.thumbnail || item.name);
        const size = document.createElement('small');
        size.title = item.size.toLocaleString() + ' 字节';
        size.className = 'file-size';
        size.textContent = item.id ? fileSize(item.size) : item.error ? '失败' : item.progress + '%';
        const select = document.createElement('select');
        select.setAttribute('aria-label', item.name + ' 发送方式');
        const automatic = context ? (choice.mode === 'inline' ? '自动 · 注入' : '自动 · 路径') : '自动 · 待选择';
        if (item.mime.startsWith('image/')) select.add(new Option(item.mode === 'auto' ? automatic : '自动', 'auto'));
        select.add(new Option('按需路径', 'path'));
        if (choice.kind || item.mode === 'inline') select.add(new Option('直接注入', 'inline'));
        select.value = item.mode;
        select.disabled = !enabled || select.options.length === 1;
        select.title = '路径只发送本机副本位置，读取受 Harness 权限限制。直接注入会把内容发给模型。';
        select.onchange = function changeMode() {
            item.mode = select.value;
            update();
        };
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'icon-button remove-file';
        remove.disabled = !enabled;
        const cross = createElement(X);
        cross.setAttribute('aria-hidden', 'true');
        remove.append(cross);
        remove.title = (item.id || item.error ? '移除 ' : '取消上传 ') + item.name;
        remove.setAttribute('aria-label', remove.title);
        remove.onclick = function removeFile() {
            const list = files();
            list.splice(list.indexOf(item), 1);
            if (!list.length) drafts.delete(owner);
            item.controller.abort();
            if (item.id) void discardUpload(item.id, invoke).catch(error => showError(error.message));
            update();
        };
        article.append(label, size, select, remove);
        const warning = item.error || choice.error || choice.reasons.join('、');
        if (item.thumbnail) {
            article.classList.toggle('has-warning', Boolean(warning));
            if (warning) {
                select.title = warning + ' · ' + select.title;
                select.setAttribute('aria-describedby', 'image-warnings');
            }
            return article;
        }
        const note = document.createElement('small');
        note.className = warning ? 'file-warning' : '';
        let action = '仅发送本机副本路径，读取受权限限制';
        if (choice.mode === 'inline') {
            action = choice.kind === 'text' ? '将完整发送 UTF-8 正文，预览长度不影响发送'
                : choice.kind === 'pdf' ? '将发送 PDF 原件，需模型和端点支持' : '文件内容将发送给模型';
        } else if (context && item.mime === 'application/pdf' && !choice.kind) {
            action = '此 Harness 仅支持 PDF 路径，读取受权限限制';
        }
        note.textContent = item.error || choice.error || (warning ? warning + ' · ' + action : action);
        article.append(note);
        return article;
    }

    function add(list) {
        if (!enabled) return;
        const key = owner;
        const items = files();
        drafts.set(key, items);
        for (const file of list) {
            if (items.length >= maxFiles) {
                showError('每轮最多添加 ' + maxFiles + ' 个文件');
                break;
            }
            if (file.size > maxFileBytes) {
                showError(file.name + ' 超过单个附件上限 512 MiB');
                continue;
            }
            const mime = fileMime(file.name, file.type);
            const controller = new AbortController();
            const item = { name: file.name, size: file.size, mime, controller, progress: 0, source: file,
                mode: mime.startsWith('image/') ? 'auto' : 'path' };
            items.push(item);
            prepareThumbnail(item, file);
            // Serialize chunks across files to avoid saturating the MCP connection.
            queue = queue.then(async function transfer() {
                if (controller.signal.aborted) return;
                try {
                    const receipt = await uploadFile(file, invoke, controller.signal, bytes => {
                        const percent = Math.floor(bytes * 100 / file.size);
                        if (percent === item.progress) return;
                        item.progress = percent;
                        // Avoid replacing the mode picker while the user is choosing.
                        const row = key === owner && tray.querySelector('[data-index="' + items.indexOf(item) + '"]');
                        if (row) row.querySelector('.file-size').textContent = percent + '%';
                    });
                    if (!controller.signal.aborted) item.id = receipt.id;
                } catch (error) {
                    item.error ||= error.message;
                }
                if (key === owner) update();
            });
        }
        update();
    }

    pick.onclick = function chooseFiles() {
        pickerOwner = owner;
        input.click();
    };
    input.onchange = function selectedFiles() {
        if (owner === pickerOwner) add(input.files);
        input.value = '';
    };
    document.addEventListener('paste', event => {
        if (!enabled || !event.clipboardData?.files.length || event.target.closest?.('dialog, input, textarea:not(#prompt), [contenteditable]')) return;
        event.preventDefault();
        add(event.clipboardData.files);
    }, true);
    for (const type of ['dragenter', 'dragover', 'dragleave', 'drop']) {
        document.addEventListener(type, event => {
            if (type === 'dragleave') {
                if (!event.relatedTarget) drop.hidden = true;
                return;
            }
            if (!event.dataTransfer?.types.includes('Files')) return;
            event.preventDefault();
            drop.hidden = !enabled || type === 'drop';
            if (type === 'drop') add(event.dataTransfer.files);
            else event.dataTransfer.dropEffect = enabled ? 'copy' : 'none';
        }, true);
    }

    function references() {
        if (!files().length) return;
        return files().map(({ id, mode }, index) => ({ id, mode, expected: choices[index].mode }));
    }
    function sent(id) {
        for (const item of drafts.get(id) || []) item.controller.abort();
        drafts.delete(id);
    }
    function enableDownloads() {
        downloads = true;
        document.querySelector('#return-help').hidden = false;
    }
    return { render, references, sentFile, sent, enableDownloads, syncUploads };
}
