import path from 'node:path';
import { Lexer } from 'marked';
import { fileURLToPath } from 'node:url';
import { maxFiles, maxInlineBytes } from './attachment-policy.mjs';
import { normalizeDrive } from './attachment-windows.mjs';

const suffixes = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
    'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/flac': 'flac',
    'audio/mp4': 'm4a', 'video/mp4': 'mp4', 'video/webm': 'webm', 'application/pdf': 'pdf'
};

// One collector per active turn. Never parse tool output, reasoning or replay.
export function createReturns(cwd) {
    const files = [];
    const warnings = [];
    const paths = new Set();
    const parts = [];
    let size = 0, count = 0, markdown = '';

    function reserve() {
        if (++count === maxFiles + 1) warnings.push('本轮最多接收 16 个返回文件，其余已忽略');
        return count <= maxFiles;
    }

    function workspace(relative) {
        if (!relative || paths.has(relative) || !reserve()) return;
        paths.add(relative);
        files.push({ path: relative });
    }

    // Use the panel's Markdown grammar, including list containers, tabs and
    // indented code. Only top-level paragraph lines can declare a file.
    function flushText() {
        if (!parts.length || count > maxFiles) return;
        const addition = parts.join('');
        parts.length = 0;
        // A native ACP block separates paragraphs. In particular a later
        // Setext underline cannot turn an earlier declaration into a heading.
        markdown += addition + '\n\n';
        if (!addition.includes('[[dock-file:')) return;
        let tokens;
        try {
            tokens = Lexer.lex(markdown);
        } catch {
            if (reserve()) warnings.push('无法解析返回文件声明');
            return;
        }
        // A native block may separate two halves of a fenced example. Keep
        // prior Markdown for context. workspace() deduplicates earlier paths.
        for (const token of tokens) {
            if (token.type !== 'paragraph') continue;
            for (const line of token.raw.split('\n')) {
                if (line.length <= 4096) workspace(/^ {0,3}\[\[dock-file:([^\r\n]+)\]\]\s*$/.exec(line)?.[1].trim());
                if (count > maxFiles) return;
            }
        }
    }

    function collect(content) {
        if (content?.type === 'text' && typeof content.text === 'string') {
            if (count <= maxFiles) parts.push(content.text);
            return;
        }
        flushText();
        if (content?.type === 'resource_link') {
            // ACP links are explicit. Only local file URLs inside the session
            // may go through the same canonical checks as textual declarations.
            try {
                const url = new URL(content.uri);
                if (url.protocol === 'file:' && !url.host && !url.search && !url.hash) {
                    const local = normalizeDrive(path.normalize(fileURLToPath(url)));
                    const prefix = normalizeDrive(cwd.endsWith(path.sep) ? cwd : cwd + path.sep);
                    if (/^[a-z]:\\/i.test(local) && local.startsWith(prefix)) return workspace(local.slice(prefix.length));
                }
            } catch {}
            if (reserve()) warnings.push('仅支持工作目录内的本机文件引用');
            return;
        }
        if (!['resource', 'image', 'audio', 'video'].includes(content?.type)) return;
        const data = content.type === 'resource' ? content.resource : content;
        const text = content.type === 'resource' && typeof data?.text === 'string' ? data.text : undefined;
        // The collector has the payload. Leave only metadata in the original event.
        if (text !== undefined) {
            delete data.text;
            data.mediaOmitted = true;
        }
        const mime = data?.mimeType || (text === undefined ? 'application/octet-stream' : 'text/plain');
        const blob = content.type === 'resource' ? data?.blob : data.data;
        if (content.type === 'resource' && typeof blob === 'string') {
            delete data.blob;
            data.mediaOmitted = true;
        }
        if (!reserve()) return;
        const length = text !== undefined ? Buffer.byteLength(text) :
            typeof blob === 'string' ? Buffer.byteLength(blob, 'base64') : -1;
        if (length < 0 || size + length > maxInlineBytes) {
            warnings.push(length < 0 ? '返回文件缺少内容' : '返回的内嵌文件合计超过 32 MiB');
            return;
        }
        const bytes = text !== undefined ? Buffer.from(text) : Buffer.from(blob, 'base64');
        if (text === undefined && bytes.toString('base64') !== blob) {
            warnings.push('返回文件的 Base64 无效');
            return;
        }
        size += bytes.length;
        // A resource URI is a suggested filename only, never a read target.
        let name;
        if (content.type === 'resource' && typeof data.uri === 'string' && !/^data:/i.test(data.uri)) {
            try { name = decodeURIComponent(new URL(data.uri).pathname.split('/').pop()); } catch {}
        }
        const ext = suffixes[mime] || (text !== undefined ? 'txt' : 'bin');
        files.push({ name: name || 'agent-' + count + '.' + ext, bytes, mime });
    }

    function finish() {
        flushText();
        return { files, warnings };
    }
    return { collect, finish };
}
