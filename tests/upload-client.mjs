import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { discardUpload, uploadFile } from '../plugin/upload-client.mjs';

const chunkSize = 48 * 1024;
const maxRequestLength = 100_000;

function createBytes(length) {
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index++) bytes[index] = (index * 131 + 17) & 0xff;
    return bytes;
}

function makeFile(name, bytes, type = 'application/octet-stream') {
    const slices = [];
    return {
        name,
        size: bytes.byteLength,
        type,
        slices,
        slice(start, end) {
            slices.push([start, end]);
            const piece = bytes.slice(start, end);
            const buffer = piece.buffer.slice(piece.byteOffset, piece.byteOffset + piece.byteLength);
            return { arrayBuffer: async () => buffer };
        }
    };
}

function recordInvocation(calls, name, args, signal, argumentCount) {
    const serialized = JSON.stringify({ name, arguments: args });
    assert.ok(serialized.length <= maxRequestLength, `请求长度 ${serialized.length} 超出上限`);
    calls.push({ name, args, signal, argumentCount, serializedLength: serialized.length });
}

async function testMultipleChunksAndDigests() {
    const bytes = createBytes(chunkSize * 2 + 7);
    const file = makeFile('多块.bin', bytes);
    const calls = [];
    const progress = [];
    const finishReceipt = {
        id: 'upload-multi',
        name: file.name,
        size: file.size,
        mime: file.type,
        sha256: 'server-file-digest'
    };

    async function invoke(name, args, signal) {
        recordInvocation(calls, name, args, signal, arguments.length);
        assert.equal(name, 'panel_upload');
        if (args.action === 'begin') return { uploadId: 'upload-multi' };
        if (args.action === 'chunk') {
            const expected = bytes.subarray(args.offset, Math.min(args.offset + chunkSize, bytes.length));
            const decoded = Buffer.from(args.data, 'base64');
            assert.deepEqual(decoded, Buffer.from(expected));
            assert.equal(args.sha256, createHash('sha256').update(expected).digest('hex'));
            return { offset: args.offset + decoded.byteLength };
        }
        if (args.action === 'finish') return finishReceipt;
        assert.fail(`不应收到操作 ${args.action}`);
    }

    const result = await uploadFile(file, invoke, undefined, (sent) => progress.push(sent));
    assert.equal(result, finishReceipt, '完成回执应原样返回');
    assert.deepEqual(file.slices, [[0, chunkSize], [chunkSize, chunkSize * 2], [chunkSize * 2, bytes.length]]);
    assert.deepEqual(progress, [chunkSize, chunkSize * 2, bytes.length]);
    assert.deepEqual(calls.map(call => call.args.action), ['begin', 'chunk', 'chunk', 'chunk', 'finish']);
    for (const call of calls) assert.ok(call.serializedLength <= maxRequestLength);
}

async function testEmptyFile() {
    const file = makeFile('empty.dat', new Uint8Array(0), '');
    const calls = [];
    const progress = [];
    const finishReceipt = { id: 'upload-empty', name: file.name, size: 0, mime: '', sha256: 'empty-digest' };

    async function invoke(name, args, signal) {
        recordInvocation(calls, name, args, signal, arguments.length);
        if (args.action === 'begin') return { uploadId: 'upload-empty' };
        if (args.action === 'finish') return finishReceipt;
        if (args.action === 'cancel') return { cancelled: true };
        assert.fail(`空文件不应收到操作 ${args.action}`);
    }

    const result = await uploadFile(file, invoke, undefined, (sent) => progress.push(sent));
    assert.equal(result, finishReceipt);
    assert.deepEqual(file.slices, []);
    assert.deepEqual(progress, []);
    assert.deepEqual(calls.map(call => call.args.action), ['begin', 'finish']);
}

async function testDamagedReceipts() {
    const offsetFile = makeFile('offset.bin', Uint8Array.of(1));
    const offsetCalls = [];

    async function offsetInvoke(name, args, signal) {
        recordInvocation(offsetCalls, name, args, signal, arguments.length);
        if (args.action === 'begin') return { uploadId: 'upload-offset' };
        if (args.action === 'chunk') return { offset: 0 };
        if (args.action === 'cancel') return { cancelled: true };
        assert.fail(`不应收到操作 ${args.action}`);
    }

    await assert.rejects(uploadFile(offsetFile, offsetInvoke), /上传偏移/);
    assert.deepEqual(offsetCalls.map(call => call.args.action), ['begin', 'chunk', 'cancel']);
    assert.equal(offsetCalls.at(-1).argumentCount, 2, '清理请求不能携带 signal');

    const sizeFile = makeFile('wrong-size.bin', new Uint8Array(0));
    const sizeCalls = [];

    async function sizeInvoke(name, args, signal) {
        recordInvocation(sizeCalls, name, args, signal, arguments.length);
        if (args.action === 'begin') return { uploadId: 'upload-size' };
        if (args.action === 'finish') return { id: 'attachment-size', size: 1 };
        if (args.action === 'cancel') return { cancelled: true };
        assert.fail(`不应收到操作 ${args.action}`);
    }

    await assert.rejects(uploadFile(sizeFile, sizeInvoke), /文件大小/);
    assert.deepEqual(sizeCalls.map(call => call.args.action), ['begin', 'finish', 'cancel']);

    const idFile = makeFile('mismatched-id.bin', new Uint8Array(0));
    const idCalls = [];

    async function idInvoke(name, args, signal) {
        recordInvocation(idCalls, name, args, signal, arguments.length);
        if (args.action === 'begin') return { uploadId: 'upload-id' };
        if (args.action === 'finish') return { id: 'wrong-attachment-id', size: 0 };
        if (args.action === 'cancel') return { cancelled: true };
        assert.fail(`不应收到操作 ${args.action}`);
    }

    await assert.rejects(uploadFile(idFile, idInvoke), /附件 ID/);
    assert.deepEqual(idCalls.map(call => call.args.action), ['begin', 'finish', 'cancel']);
}

async function testAbortBeforeBegin() {
    const controller = new AbortController();
    controller.abort();
    let calls = 0;

    async function invoke() {
        calls++;
        return {};
    }

    await assert.rejects(uploadFile(makeFile('cancelled.bin', new Uint8Array(0)), invoke, controller.signal), (error) => {
        assert.equal(error.name, 'AbortError');
        assert.equal(error.message, '上传已取消');
        return true;
    });
    assert.equal(calls, 0);
}

async function testAbortDuringFinish() {
    const controller = new AbortController();
    const file = makeFile('finish-cancel.bin', Uint8Array.of(4));
    const calls = [];
    let finishStartedResolve;
    let finishResolve;
    const finishStarted = new Promise(resolve => { finishStartedResolve = resolve; });
    const finishResponse = new Promise(resolve => { finishResolve = resolve; });

    async function invoke(name, args, signal) {
        recordInvocation(calls, name, args, signal, arguments.length);
        if (args.action === 'begin') return { uploadId: 'upload-finish-cancel' };
        if (args.action === 'chunk') return { offset: 1 };
        if (args.action === 'finish') {
            finishStartedResolve();
            return finishResponse;
        }
        if (args.action === 'cancel') return { cancelled: true };
        assert.fail(`不应收到操作 ${args.action}`);
    }

    const pendingUpload = uploadFile(file, invoke, controller.signal);
    await finishStarted;
    controller.abort();
    finishResolve({ id: 'attachment-too-late', size: 1 });

    await assert.rejects(pendingUpload, (error) => {
        assert.equal(error.name, 'AbortError');
        assert.equal(error.message, '上传已取消');
        return true;
    });
    assert.deepEqual(calls.map(call => call.args.action), ['begin', 'chunk', 'finish', 'cancel']);
    assert.equal(calls.at(-1).argumentCount, 2, 'finish 期间取消后应无 signal 清理');
}

async function testFailurePreservesErrorAndCleansUp() {
    const file = makeFile('failure.bin', Uint8Array.of(8));
    const calls = [];
    const uploadError = new Error('模拟块传输失败');
    const cleanupError = new Error('模拟清理失败');

    async function invoke(name, args, signal) {
        recordInvocation(calls, name, args, signal, arguments.length);
        if (args.action === 'begin') return { uploadId: 'upload-failure' };
        if (args.action === 'chunk') throw uploadError;
        if (args.action === 'cancel') throw cleanupError;
        assert.fail(`不应收到操作 ${args.action}`);
    }

    await assert.rejects(uploadFile(file, invoke), error => error === uploadError);
    assert.deepEqual(calls.map(call => call.args.action), ['begin', 'chunk', 'cancel']);
    assert.equal(calls.at(-1).argumentCount, 2, '失败清理请求不能携带 signal');
}

async function testRequestLengthLimit() {
    const emptyCancelLength = JSON.stringify({
        name: 'panel_upload',
        arguments: { action: 'cancel', uploadId: '' }
    }).length;
    const uploadId = 'x'.repeat(maxRequestLength - emptyCancelLength);
    const cancelLength = JSON.stringify({
        name: 'panel_upload',
        arguments: { action: 'cancel', uploadId }
    }).length;
    const oversizedChunkLength = JSON.stringify({
        name: 'panel_upload',
        arguments: { action: 'chunk', uploadId, offset: 0, data: 'AQ==', sha256: '0'.repeat(64) }
    }).length;
    assert.equal(cancelLength, maxRequestLength);
    assert.ok(oversizedChunkLength > maxRequestLength);

    const calls = [];
    const file = makeFile('one-byte.bin', Uint8Array.of(1));

    async function invoke(name, args, signal) {
        recordInvocation(calls, name, args, signal, arguments.length);
        if (args.action === 'begin') return { uploadId };
        if (args.action === 'cancel') return { cancelled: true };
        assert.fail(`超长块请求不应发送，收到 ${args.action}`);
    }

    await assert.rejects(uploadFile(file, invoke), /请求长度/);
    assert.deepEqual(calls.map(call => call.args.action), ['begin', 'cancel']);
    assert.equal(calls.at(-1).serializedLength, maxRequestLength);
    assert.ok(calls.every(call => call.serializedLength <= maxRequestLength));
}

async function testDiscardUpload() {
    const calls = [];
    const receipt = { cancelled: true };

    async function invoke(name, args, signal) {
        recordInvocation(calls, name, args, signal, arguments.length);
        return receipt;
    }

    assert.equal(await discardUpload('completed-attachment', invoke), receipt);
    assert.deepEqual(calls.map(call => call.args), [{ action: 'cancel', uploadId: 'completed-attachment' }]);
    assert.equal(calls[0].argumentCount, 2, 'discardUpload 不能携带 signal');

    const originalError = new Error('模拟移除失败');

    async function failingInvoke() {
        throw originalError;
    }

    await assert.rejects(discardUpload('completed-attachment', failingInvoke), error => error === originalError);
}

await testMultipleChunksAndDigests();
await testEmptyFile();
await testDamagedReceipts();
await testAbortBeforeBegin();
await testAbortDuringFinish();
const interrupted = new AbortController();
const actions = [];
await assert.rejects(uploadFile(makeFile('abort.bin', Uint8Array.of(1)), async (_, args) => {
    actions.push(args.action);
    if (args.action === 'begin') return { uploadId: 'partial-receipt' };
    if (args.action === 'chunk') {
        interrupted.abort();
        throw new Error('UPLOAD_RECEIPT_INTERRUPTED');
    }
}, interrupted.signal), { name: 'AbortError' });
assert.deepEqual(actions, ['begin', 'chunk', 'cancel']);
await testFailurePreservesErrorAndCleansUp();
await testRequestLengthLimit();
await testDiscardUpload();
console.log('upload-client tests passed');
