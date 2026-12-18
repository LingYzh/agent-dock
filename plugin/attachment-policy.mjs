// Shared by the composer and bridge. Enforce the same decisions again after
// session/new or a pending model change has confirmed the live capabilities.
export const MiB = 1024 * 1024;
export const maxFiles = 16;
export const maxFileBytes = 512 * MiB;
export const maxInlineBytes = 32 * MiB;
export const maxHistoryPreviewBytes = 8 * MiB;

const types = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', pdf: 'application/pdf',
    txt: 'text/plain', log: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
    csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json', jsonl: 'application/x-ndjson',
    yml: 'application/yaml', yaml: 'application/yaml', xml: 'application/xml', html: 'text/html', css: 'text/css'
};
const sourceExtensions = new Set(('js jsx mjs cjs ts tsx vue svelte scss less py java kt go rs rb php c h cpp hpp cs swift ' +
    'sh ps1 bat sql toml ini conf diff patch rst tex graphql').split(' '));

export function isTextMime(mime) {
    return mime.startsWith('text/') || /^application\/(json|x-ndjson|yaml|x-yaml|xml|javascript|toml)$/.test(mime);
}

export function fileMime(name, type) {
    const ext = name.includes('.') && name.split('.').pop().toLowerCase();
    if (Object.hasOwn(types, ext)) return types[ext];
    if (sourceExtensions.has(ext)) return 'text/plain';
    return typeof type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(type) && type.length <= 100
        ? type.toLowerCase() : 'application/octet-stream';
}

export function inlineKind(mime, context) {
    const { capabilities = {}, provider } = context;
    // An older bridge does not advertise document delivery. Keep its path-only UI.
    if (context.documents?.text && isTextMime(mime)) return 'text';
    if (context.documents?.pdf && mime === 'application/pdf') return 'pdf';
    if (!Object.values(types).includes(mime)) return;
    if (mime.startsWith('image/') && capabilities.image === true) return 'image';
    if (mime.startsWith('audio/') && capabilities.audio === true) return 'audio';
    // embeddedContext alone is not evidence of video support in other adapters.
    if (mime.startsWith('video/') && provider === 'agy' && capabilities.embeddedContext === true) return 'video';
}

export function planAttachments(files, context) {
    // null = no observation for the next upstream request. File IDs cost
    // zero inline bytes only when their reuse is actually confirmed.
    let images = context.historyBytes ?? 0;
    // A later manual override must also reduce the budget for earlier
    // automatic images. Preserve the original order of the ACP blocks.
    for (const file of files) {
        if (file.mode === 'inline' && inlineKind(file.mime, context) === 'image') images += file.size;
    }
    let total = 0;
    return files.map(file => {
        const kind = inlineKind(file.mime, context);
        const requested = file.mode || 'auto';
        const reasons = [];
        if (kind === 'image' && requested !== 'path') {
            if (file.size > 2 * MiB) reasons.push('单张超过 2 MiB');
            if (context.historyBytes == null) reasons.push('历史图片重传量未知');
            const projected = requested === 'inline' ? images : images + file.size;
            if (projected > 10 * MiB) reasons.push('预计图片超过 10 MiB');
        }
        const automatic = kind === 'image' && file.size > 0 && !reasons.length;
        const mode = requested === 'auto' ? (automatic ? 'inline' : 'path') : requested;
        let error;
        if (mode === 'inline') {
            if (!kind || !file.size) error = '此文件或 Harness 不支持直接注入，请改用路径';
            if (kind === 'image' && requested === 'auto') images += file.size;
            total += file.size;
            if (total > maxInlineBytes) error = '本轮直接注入超过 32 MiB，请改用路径';
        }
        return { kind, mode, reasons, error };
    });
}
