// Optional Cordis plugin for the standalone DSH ACP profile. No provider or
// endpoint configuration. Report counters only, never prompts or credentials.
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

export function apply(ctx) {
    const active = new Map();
    // DSH's normalized stream omits some zero counters and reasoning details.
    // Prefer the exact Responses terminal record when the session key matches.
    const original = globalThis.fetch;
    async function measureResponses(url, init) {
        const response = await original(url, init);
        if (!active.size || !String(url).endsWith('/responses') || !response.ok || !response.body ||
            !response.headers.get('content-type')?.includes('text/event-stream')) return response;
        let key;
        try { key = JSON.parse(init.body).prompt_cache_key; } catch { return response; }
        const call = active.get(key);
        if (!call) return response;
        const stream = observeUsage(usage => { call.responses.push(usage); });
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
            const call = { responses: [] };
            active.set(sessionId, call);
            try {
                for await (const chunk of next()) {
                    if (chunk.type === 'usage') {
                        const rows = call.responses.length ? call.responses.splice(0) : [nativeUsage(chunk.usage)];
                        for (const usage of rows) {
                            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'dock/dsh_usage', params: { sessionId, usage } }) + '\n');
                        }
                    }
                    yield chunk;
                }
            } finally {
                if (active.get(sessionId) === call) active.delete(sessionId);
            }
        })();
    });
}
