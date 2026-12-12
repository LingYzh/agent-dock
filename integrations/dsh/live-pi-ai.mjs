// Optional DSH profile plugin. Install beside the ACP profile, independent of Agent Dock.
// The native adapter still owns routing, model resolution, credentials and inference.
export const name = 'live-pi-ai';
export const inject = ['llm', 'credentials'];

const efforts = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function responseModels(payload, prefix = '', excludePrefixes = []) {
    const rows = payload?.data ?? payload?.models;
    if (!Array.isArray(rows)) throw new Error('DSH: unsupported /models response');
    const models = new Map();
    for (const row of rows) {
        const id = row?.id ?? row?.slug;
        if (typeof id !== 'string' || !id.trim() || row.visibility === 'hide' || row.supported_in_api === false) continue;
        if (models.has(id) || !id.startsWith(prefix) || excludePrefixes.some(value => id.startsWith(value))) continue;
        const entry = { id, name: row.display_name || id };
        if (Number.isSafeInteger(row.context_window) && row.context_window > 0) entry.contextWindow = row.context_window;
        if (Array.isArray(row.input_modalities)) {
            entry.input = row.input_modalities.filter(kind => ['text', 'image'].includes(kind));
            if (!entry.input.includes('text')) continue;
        }
        if (Array.isArray(row.supported_reasoning_levels)) {
            const levels = row.supported_reasoning_levels.map(item => item?.effort ?? item).filter(level => efforts.has(level));
            entry.reasoningEfforts = levels.length ? Object.fromEntries(levels.map(level => [level, level])) : false;
        }
        models.set(id, entry);
    }
    if (!models.size) throw new Error('DSH: /models returned no usable models');
    return [...models.values()];
}

async function discover(ctx, route, filter, signal) {
    if (!['openai-responses', 'openai-completions'].includes(route.api)) throw new Error('Live discovery requires an OpenAI-compatible /models endpoint');
    const endpoint = new URL(route.baseURL);
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(endpoint.hostname);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
        !(endpoint.protocol === 'https:' || local && endpoint.protocol === 'http:')) throw new Error('Invalid model discovery endpoint');
    const headers = new Headers(route.headers);
    headers.set('Accept', 'application/json');
    if (route.apiKeyEnv) {
        const key = (await ctx.credentials.resolve(route.apiKeyEnv))?.value;
        if (!key) throw new Error('DSH: missing model discovery credential');
        headers.set('Authorization', 'Bearer ' + key);
    }
    const timeout = AbortSignal.timeout(10000);
    const response = await fetch(endpoint.href.replace(/\/+$/, '') + '/models', {
        redirect: 'error', cache: 'no-store', headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (!response.ok) throw new Error('DSH: /models HTTP ' + response.status);
    return responseModels(await response.json(), filter.prefix, filter.excludePrefixes);
}

export async function apply(ctx, config) {
    const { Config, apply: applyPi } = await import('@deepseek-ai/dsh-llm-pi-ai');
    const routes = config.providers || {};
    const live = Object.entries(config.onlineModels || {});
    let current = Config({ providers: routes }).providers.get();
    applyPi(ctx, { providers: { get: () => current } });
    // DSH awaits this native hook before returning the model and effort selectors.
    // Publish a whole new snapshot so a running stream retains its original model.
    ctx.on('agent/created', async function refresh({ agent, source, signal }) {
        if (source !== 'startup' && source !== 'resume') return;
        const selected = agent.model.current();
        const next = { ...routes };
        await Promise.all(live.map(async ([id, filter]) => {
            const route = routes[id];
            if (!route) return;
            try {
                const models = await discover(ctx, route, filter, signal);
                next[id] = { ...route, models };
            } catch (error) {
                if (signal?.aborted || selected?.provider === id) throw error;
                // A failed optional route must not block a different provider or
                // silently reappear with pi-ai's built-in catalog.
                delete next[id];
                ctx.logger.warn('Model discovery unavailable for ' + id);
            }
        }));
        const available = next[selected?.provider]?.models;
        if (source === 'startup' && selected && config.onlineModels?.[selected.provider]?.useFirstIfMissing &&
            available?.length && !available.some(model => model.id === selected.model)) {
            agent.model.select({ provider: selected.provider, model: available[0].id });
        }
        current = Config({ providers: next }).providers.get();
    });
    ctx.provide('livePiAiReady', true);
}
