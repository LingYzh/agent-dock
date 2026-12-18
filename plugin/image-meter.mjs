import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { getProxyForUrl } from 'proxy-from-env';
import { requestImages } from './dsh-usage.mjs';

const cloudCode = 'https://daily-cloudcode-pa.googleapis.com';
const maxObservedBytes = 64 * 1024 * 1024;

// Cloud Code puts inline media directly in parts or nested function responses.
// Do not descend into tool arguments, text, schema descriptions or metadata.
function cloudImages(body) {
    if (!Array.isArray(body?.contents)) return;
    const images = [];
    function visit(part) {
        const inline = part?.inlineData ?? part?.inline_data;
        const file = part?.fileData ?? part?.file_data;
        if (inline || file) {
            const mime = (inline || file).mimeType ?? (inline || file).mime_type;
            if (!mime) return false;
            if (/^image\//i.test(mime)) {
                if (inline) images.push({ type: 'image', source: { type: 'base64', data: inline.data } });
                else if (file.fileUri || file.file_uri) {
                    const uri = file.fileUri || file.file_uri;
                    images.push(/^https?:\/\//i.test(uri) ? { type: 'image', image_url: uri } : { type: 'image', file_id: true });
                }
                else return false;
            }
        }
        const response = part?.functionResponse ?? part?.function_response;
        return !response?.parts || Array.isArray(response.parts) && response.parts.every(visit);
    }
    for (const content of body.contents) {
        if (!Array.isArray(content.parts) || !content.parts.every(visit)) return;
    }
    return requestImages({ messages: images }, 'cloud-code');
}

function matchesPrompt(messages, prompt) {
    if (!Array.isArray(messages)) return false;
    // The latest user message may be a tool result. Walk past those but
    // never match a quote or an older task inside a background request.
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i]?.role !== 'user') continue;
        const content = messages[i].content;
        if (typeof content === 'string') return !!prompt.text && content === prompt.text;
        if (!Array.isArray(content)) return false;
        if (content.some(block => block.type === 'tool_result')) continue;
        if (prompt.text) return content.some(block => block.type === 'text' && block.text === prompt.text);
        // A document-only turn still retransmits images from previous turns.
        if (prompt.pdf) return content.some(block => block.type === 'document' &&
            block.source?.media_type === 'application/pdf' && block.source.data === prompt.pdf);
        return prompt.image && content.some(block => block.type === 'image');
    }
    return false;
}

function requestSession(provider, headers, body, active) {
    if (provider === 'agy') {
        // Checkpoints carry copies of images too. The outer request ID, not
        // Cloud Code's internal numeric sessionId, names the ACP conversation.
        if (body.requestType !== 'agent' || typeof body.requestId !== 'string') return;
        const ids = body.requestId.match(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/ig) ?? [];
        const matches = ids.filter(id => active.has(id));
        if (matches.length === 1) return matches[0];
    } else {
        // Claude Code's background title requests share the session header
        // but do not carry the main agent's tools.
        if (!Array.isArray(body.tools) || !body.tools.length) return;
        const id = headers['x-claude-code-session-id'];
        if (!id || !active.has(id) || !matchesPrompt(body.messages, active.get(id))) return;
        if (body.metadata?.user_id?.startsWith?.('{')) {
            const meta = JSON.parse(body.metadata.user_id);
            if (meta.session_id && meta.session_id !== id) return;
        }
        return id;
    }
}

function cleanHeaders(headers) {
    const cleaned = { ...headers };
    for (const key of ['host', 'connection', 'proxy-connection', 'proxy-authorization', 'keep-alive', 'upgrade',
        'transfer-encoding', 'te', 'trailer', ...(headers.connection || '').toLowerCase().split(',')]) {
        delete cleaned[key.trim()];
    }
    return cleaned;
}

// An opt-in, process-local reverse proxy. Both incoming host and upstream
// origin are fixed. The request path cannot supply a new forwarding target.
export async function createImageMeter(provider, endpoint, refreshProxy) {
    if (typeof endpoint !== 'string' || !URL.canParse(endpoint)) throw new Error('无效的图片计量端点');
    const target = new URL(endpoint);
    const local = ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname);
    if (target.username || target.password || target.search || target.hash ||
        !(target.protocol === 'https:' || local && target.protocol === 'http:')) throw new Error('无效的图片计量端点');
    let proxy;
    let agent;
    const prefix = '/' + randomBytes(24).toString('hex');
    const active = new Map();
    const server = createServer(async (req, res) => {
        if (req.headers.host !== '127.0.0.1:' + server.address()?.port || req.headers.origin ||
            !req.url.startsWith(prefix + '/') || req.url.startsWith(prefix + '//')) {
            res.writeHead(403).end();
            return;
        }
        const path = target.pathname.replace(/\/$/, '') + req.url.slice(prefix.length);
        const route = path.split('?')[0];
        const inspect = provider === 'agy' ? /:(?:streamGenerateContent|generateContent)$/.test(route) : /\/v1\/messages\/?$/.test(route);
        const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
        let upstream;
        const row = {};
        try {
            // The bridge can outlive a change of Windows proxy. Keep in-flight
            // requests on their original agent and route only new requests.
            if (!local && refreshProxy) await refreshProxy();
            if (res.destroyed) return;
            const next = local ? '' : getProxyForUrl(target.href);
            if (proxy !== next) {
                agent = next ? new HttpsProxyAgent(next) : undefined;
                proxy = next;
            }
            upstream = request(target, { method: req.method, path, agent, headers: cleanHeaders(req.headers) });
            res.on('close', () => upstream.destroy());
            upstream.on('error', () => {
                if (!res.headersSent) res.writeHead(502).end();
                else res.destroy();
            });
            upstream.on('response', response => {
                row.accepted = response.statusCode >= 200 && response.statusCode < 300;
                res.writeHead(response.statusCode, cleanHeaders(response.headers));
                response.on('error', () => res.destroy());
                response.pipe(res);
            });
            if (!inspect || !active.size || req.method !== 'POST') {
                await pipeline(req, upstream);
                return;
            }
            // Stream the original bytes as received. A format change or a
            // large payload must never block delivery or turn into a zero.
            const chunks = [];
            let size = req.headers['content-encoding'] ? Infinity : 0;
            const turns = new Map(active);
            await pipeline(req, new Transform({
                transform(bytes, encoding, done) {
                    size += bytes.length;
                    if (size <= maxObservedBytes) chunks.push(bytes);
                    else chunks.length = 0;
                    done(null, bytes);
                },
                flush(done) {
                    try {
                        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                        const session = requestSession(provider, req.headers, body, turns);
                        if (session) {
                            row.counters = provider === 'agy' ? cloudImages(body.request) : requestImages(body, 'messages');
                            turns.get(session).calls.push(row);
                        }
                    } catch {
                        // An unreadable request can make a preceding call stale.
                        // Without a session identifier never attribute bytes to a turn.
                        const id = req.headers['x-claude-code-session-id'];
                        for (const [key, turn] of turns) {
                            if (provider === 'agy' || id === key) turn.unreadableAfter = turn.calls.length;
                        }
                    }
                    chunks.length = 0;
                    done();
                }
            }), upstream);
        } catch {
            upstream?.destroy();
            if (!res.headersSent) res.writeHead(502).end();
            else res.destroy();
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + prefix;
    return {
        url,
        async measure(sessionId, prompt, run) {
            const calls = [];
            const turn = { calls, text: prompt.find(block => block.type === 'text')?.text,
                image: prompt.some(block => block.type === 'image') };
            if (provider === 'claude' && !turn.text) {
                turn.pdf = prompt.find(block => block.resource?.mimeType === 'application/pdf')?.resource.blob;
            }
            active.set(sessionId, turn);
            try {
                const result = await run();
                result.imageRequests = calls.map(row => row.accepted && row.counters ? row.counters : null);
                if (turn.unreadableAfter === calls.length) result.imageRequests.push(null);
                return result;
            } finally {
                if (active.get(sessionId) === turn) active.delete(sessionId);
            }
        },
        close() {
            server.close();
            server.closeAllConnections();
            agent?.destroy();
        }
    };
}

export async function enableImageMeters(providers, settings, refreshProxy) {
    const meters = {};
    if (settings?.agy === true) {
        meters.agy = await createImageMeter('agy', cloudCode, refreshProxy);
        providers.agy.args = [...providers.agy.args, '--cloud_code_endpoint', meters.agy.url];
    }
    if (settings?.claude === true) {
        const base = settings.claudeBaseUrl || process.env.ANTHROPIC_BASE_URL;
        try {
            meters.claude = await createImageMeter('claude', base, refreshProxy);
            providers.claude.env = { ...providers.claude.env, ANTHROPIC_BASE_URL: meters.claude.url };
        } catch {
            meters.claude = { error: 'Claude Code 图片计量无法启动，请检查当前端点 claudeBaseUrl 或关闭计量' };
        }
    }
    return meters;
}
