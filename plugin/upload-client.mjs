const toolName = 'panel_upload';
const chunkSize = 48 * 1024;
const maxRequestLength = 100_000;

function throwIfAborted(signal) {
    if (!signal?.aborted) return;
    const error = new Error('上传已取消');
    error.name = 'AbortError';
    throw error;
}

async function request(invoke, args, signal, withoutSignal = false) {
    throwIfAborted(signal);
    if (JSON.stringify({ name: toolName, arguments: args }).length > maxRequestLength) {
        throw new Error('上传请求长度超过限制');
    }
    if (withoutSignal) return invoke(toolName, args);
    // Never repeat an unkeyed begin, a rejected validation or a cancellation.
    for (let attempt = 0; ; attempt++) {
        try {
            return await invoke(toolName, args, signal);
        } catch (error) {
            throwIfAborted(signal);
            const transient = error?.name === 'TimeoutError' || error?.code === -32001 ||
                /UPLOAD_RECEIPT_INTERRUPTED|failed to fetch|fetch failed|networkerror|ECONNRESET|ETIMEDOUT|socket hang up|^terminated$/i.test(error?.message);
            const retryable = ['chunk', 'finish'].includes(args.action) || args.action === 'begin' && args.beginKey;
            if (attempt >= 2 || !retryable ||
                !transient || error?.name === 'AbortError') throw error;
            await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
            throwIfAborted(signal);
        }
    }
}

async function cancelBestEffort(uploadId, invoke) {
    try {
        await request(invoke, { action: 'cancel', uploadId }, undefined, true);
    } catch {
        // Preserve the error that triggered cleanup.
    }
}

function encodeBase64(bytes) {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
    }
    return globalThis.btoa(binary);
}

async function sha256Hex(bytes, signal) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    throwIfAborted(signal);
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function uploadFile(file, invoke, signal, onProgress = () => {}) {
    if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error('文件大小无效');
    const mime = file.type || '';
    let uploadId;

    try {
        const beginKey = globalThis.crypto.randomUUID();
        const begin = await request(invoke, { action: 'begin', beginKey, name: file.name, size: file.size, mime }, signal);
        uploadId = typeof begin?.uploadId === 'string' && begin.uploadId.length > 0 ? begin.uploadId : undefined;
        throwIfAborted(signal);
        if (uploadId === undefined) throw new Error('服务器未返回有效的上传编号');

        let offset = 0;
        while (offset < file.size) {
            throwIfAborted(signal);
            const nextOffset = Math.min(offset + chunkSize, file.size);
            const bytes = new Uint8Array(await file.slice(offset, nextOffset).arrayBuffer());
            throwIfAborted(signal);
            if (bytes.byteLength !== nextOffset - offset) throw new Error('文件块长度异常');
            const sha256 = await sha256Hex(bytes, signal);
            const receipt = await request(invoke, {
                action: 'chunk', uploadId, offset, data: encodeBase64(bytes), sha256
            }, signal);
            throwIfAborted(signal);
            if (receipt?.offset !== nextOffset) throw new Error('服务器返回的上传偏移无效');
            offset = nextOffset;
            await onProgress(offset);
            throwIfAborted(signal);
        }

        const finish = await request(invoke, { action: 'finish', uploadId }, signal);
        throwIfAborted(signal);
        if (finish?.size !== file.size) throw new Error('服务器返回的文件大小与原文件不符');
        if (finish?.id !== uploadId) throw new Error('服务器返回的附件 ID 与上传编号不符');
        uploadId = undefined;
        return finish;
    } catch (error) {
        if (uploadId !== undefined) await cancelBestEffort(uploadId, invoke);
        throw error;
    }
}

export async function discardUpload(uploadId, invoke) {
    return request(invoke, { action: 'cancel', uploadId }, undefined, true);
}
