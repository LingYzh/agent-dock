import assert from 'node:assert/strict';
import path from 'node:path';
import { createAttachmentStore } from '../plugin/attachment-store.mjs';
import { attachmentContext } from '../plugin/attachment-context.mjs';
import { uploadFile } from '../plugin/upload-client.mjs';
import { samplePdf } from './multimodal-sample.mjs';

// Exercise the actual transport builder, not a hand-written ACP envelope.
export async function documentBlocks(root, provider, info) {
    const context = attachmentContext({ provider, info });
    assert.deepEqual(context.documents, { text: true, pdf: provider !== 'dsh' });
    const store = createAttachmentStore(path.join(root, 'document-fixture'));
    const files = [new File([samplePdf()], 'sheet.pdf'), new File(['TULIP-4562'], 'note.txt')];
    const refs = [];
    for (const file of files) {
        const { id } = await uploadFile(file, async (_, args) => store.upload(args));
        refs.push({ id, mode: 'inline' });
    }
    if (provider === 'dsh') {
        await assert.rejects(store.prepare(refs, context), /不支持直接注入/);
        refs.shift();
    }
    const prepared = await store.prepare(refs, context);
    prepared.release();
    return prepared.blocks;
}
