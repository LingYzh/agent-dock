// Optional Cordis plugin for the standalone DSH ACP profile. No provider or
// endpoint configuration. Report counters only, never prompts or credentials.
import { AsyncLocalStorage } from 'node:async_hooks';

// Walk only the content slots of these two protocols. Tool arguments, quoted
// JSON, text and schema examples are not images sent to the model.
export function requestImages(body, protocol) {
    const parts = protocol === 'responses' ? body?.input : body?.messages;
    if (!Array.isArray(parts)) return;
    const result = { protocol, inlineBytes: 0, inlineCount: 0, fileCount: 0, urlCount: 0 };
    function count(data) {
        if (typeof data !== 'string' || !data.length || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false;
        result.inlineBytes += Buffer.byteLength(data, 'base64');
        result.inlineCount++;
        return true;
    }
    function visit(part) {
        if (!part || typeof part !== 'object') return true;
        if (part.type === 'input_image' || part.type === 'image') {
            const source = part.source;
            if (source?.type === 'base64') return count(source.data);
            if (part.file_id || source?.file_id) result.fileCount++;
            else {
                const url = part.image_url ?? source?.url;
                if (typeof url !== 'string') return false;
                if (/^data:/i.test(url)) {
                    const prefix = /^data:image\/[^,;]+;base64,/i.exec(url);
                    return !!prefix && count(url.slice(prefix[0].length));
                }
                if (!/^https?:\/\//i.test(url)) return false;
                result.urlCount++;
            }
        } else if (part.role || part.type === 'message' || part.type === 'tool_result') {
            return !Array.isArray(part.content) || part.content.every(visit);
        } else if (part.type === 'function_call_output' && Array.isArray(part.output)) {
            return part.output.every(visit);
        }
        return true;
    }
    if (parts.every(visit)) return result;
}

export function responseUsage(response) {
    const usage = response?.usage;
    const number = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    const total = number(usage?.input_tokens);
    const read = number(usage?.input_tokens_details?.cached_tokens);
    const write = number(usage?.input_tokens_details?.cache_write_tokens);
    const plain = total !== undefined && read !== undefined && write !== undefined && total >= read + write
        ? total - read - write : undefined;
    return {
        model: response?.model, inputTotalTokens: total, inputTokens: plain, cachedReadTokens: read,
        cachedWriteTokens: write, outputTokens: number(usage?.output_tokens),
        thoughtTokens: number(usage?.output_tokens_details?.reasoning_tokens), totalTokens: number(usage?.total_tokens)
    };
}

export function observeUsage(report) {
    const decoder = new TextDecoder();
    let buffer = '';
    let terminal = false;
    function line(value) {
        if (terminal || !value.startsWith('data:') || !/response\.(completed|incomplete|failed)/.test(value)) return;
        let event;
        try { event = JSON.parse(value.slice(5)); } catch { return; }
        if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type)) {
            terminal = true;
            report(responseUsage(event.response));
        }
    }
    return new TransformStream({
        transform(chunk, controller) {
            const lines = (buffer + decoder.decode(chunk, { stream: true })).split('\n');
            buffer = lines.pop();
            for (const part of lines) line(part);
            controller.enqueue(chunk);
        },
        flush() {
            line(buffer + decoder.decode());
            if (!terminal) report({});
        }
    });
}

export function nativeUsage(usage) {
    const total = usage.totalTokens;
    const output = usage.outputTokens;
    return {
        inputTotalTokens: Number.isSafeInteger(total) && Number.isSafeInteger(output) && total >= output ? total - output : undefined,
        inputTokens: usage.inputTokens, outputTokens: output, totalTokens: total,
        cachedReadTokens: usage.cacheReadTokens, cachedWriteTokens: usage.cacheWriteTokens,
        thoughtTokens: usage.reasoningTokens
    };
}

export const name = 'dock-usage';
export const inject = ['llm'];

function usageRows(attempts, totals) {
    const rows = [];
    let samples = [];
    for (const attempt of attempts) {
        samples.push(attempt.images ?? null);
        if (attempt.usage) {
            rows.push({ ...attempt.usage, imageAttempts: samples });
            samples = [];
        }
    }
    // One normalized token report can cover several HTTP attempts. Preserve
    // their order without multiplying the reported token count.
    if (!rows.length) rows.push({ ...nativeUsage(totals), imageAttempts: samples });
    else rows.at(-1).imageAttempts.push(...samples);
    for (const row of rows) {
        row.imageRequest = row.imageAttempts.at(-1) ?? undefined;
        if (row.imageAttempts.length < 2) delete row.imageAttempts;
    }
    return rows;
}

export function apply(ctx) {
    // A session can also run background title generation or compaction.
    // Bind each fetch to its own stream and independently check its wire ID.
    const active = new AsyncLocalStorage();
    // DSH's normalized stream omits some zero counters and reasoning details.
    // Prefer the exact Responses terminal record when the session key matches.
    const original = globalThis.fetch;
    async function measureResponses(url, init) {
        const call = active.getStore();
        const protocol = call && /\/(responses|messages)\/?(?:\?|$)/.exec(url?.url ?? String(url))?.[1];
        if (!protocol) return original(url, init);
        // Allocate the slot before fetch so a failed, unmatched or out-of-order
        // attempt cannot inherit counters from an earlier request.
        const attempt = {};
        call.attempts.push(attempt);
        const response = await original(url, init);
        if (!response.ok || !response.body || typeof init?.body !== 'string' ||
            !response.headers.get('content-type')?.includes('text/event-stream')) return response;
        let images;
        try {
            const body = JSON.parse(init.body);
            const key = protocol === 'responses' ? body.prompt_cache_key :
                new Headers(init.headers).get('x-deepseek-harness-session-id');
            if (key !== call.sessionId) return response;
            if (call.main && call.provider && call.model) {
                const counters = requestImages(body, protocol);
                if (counters) images = { ...counters, provider: call.provider, model: call.model };
            }
        } catch { return response; }
        attempt.images = images;
        if (protocol === 'messages') return response;
        const stream = observeUsage(usage => { attempt.usage = usage; });
        return new Response(response.body.pipeThrough(stream), response);
    }
    ctx.effect(() => {
        globalThis.fetch = measureResponses;
        return () => { if (globalThis.fetch === measureResponses) globalThis.fetch = original; };
    });
    ctx.on('llm/stream', function collect(options, next) {
        const { sessionId } = options;
        if (!sessionId) return next();
        return (async function* measured() {
            const call = { sessionId, attempts: [], main: options.purpose == null, provider: options.provider, model: options.model };
            const iterator = active.run(call, () => next()[Symbol.asyncIterator]());
            try {
                while (true) {
                    const { value: chunk, done } = await active.run(call, () => iterator.next());
                    if (done) return;
                    if (chunk.type === 'usage') {
                        const rows = usageRows(call.attempts.splice(0), chunk.usage);
                        for (const usage of rows) {
                            if (!call.main) usage.auxiliary = true;
                            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'dock/dsh_usage', params: { sessionId, usage } }) + '\n');
                        }
                    }
                    yield chunk;
                }
            } finally {
                await active.run(call, () => iterator.return?.());
            }
        })();
    });
}
