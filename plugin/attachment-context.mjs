import { dshRoute, sessionSettings } from './session-config.mjs';

const histories = new WeakMap();

// ACP can echo media in user updates or return it inside tool results.
// Preserve structure for history and diagnostics, never persist the blocks.
export function stripMedia(value, omitUserText = false) {
    if (!value || typeof value !== 'object') return;
    // bridge/prompt already records the task. User echoes may merge or split
    // text attachments, so matching individual marked blocks is insufficient.
    if (omitUserText && value.sessionUpdate === 'user_message_chunk' && value.content?.type === 'text') {
        value.content = { type: 'text', text: '', mediaOmitted: true };
    }
    if ((['image', 'audio', 'video'].includes(value.type) || value.type === 'base64' && value.media_type) && typeof value.data === 'string') {
        delete value.data;
        value.mediaOmitted = true;
    }
    if (typeof value.blob === 'string' && (value.uri || value.mimeType || value.mediaOmitted)) {
        delete value.blob;
        value.mediaOmitted = true;
    }
    for (const [key, child] of Object.entries(value)) {
        if (typeof child === 'string' && /^(?:image_url|url|uri)$/.test(key) && /^data:/i.test(child)) {
            value[key] = '[media omitted]';
            value.mediaOmitted = true;
        } else stripMedia(child, omitUserText);
    }
}

function containsImage(value) {
    if (!value || typeof value !== 'object') return false;
    if (value.type === 'image' || value.type === 'input_image' || value.type === 'image_url' ||
        String(value.mimeType || value.media_type || '').startsWith('image/')) return true;
    return Object.values(value).some(containsImage);
}

function imageSample(sample, settings, harness) {
    if (!sample || !settings) return;
    if (harness === 'dsh') {
        if (!settings.modelProvider || sample.provider !== settings.modelProvider || sample.model !== settings.model ||
            !['messages', 'responses'].includes(sample.protocol)) return;
    } else if (sample.protocol !== (harness === 'agy' ? 'cloud-code' : 'messages')) return;
    const { protocol, inlineBytes, inlineCount, fileCount, urlCount } = sample;
    if (![inlineBytes, inlineCount, fileCount, urlCount].every(n => Number.isSafeInteger(n) && n >= 0)) return;
    return { protocol, provider: settings.modelProvider, model: settings.model, inlineBytes, inlineCount, fileCount, urlCount };
}

// Inspect the complete journal incrementally, independent of the panel's
// visible window. Do not promote a previous measurement into a forecast.
export function attachmentContext(agent) {
    const { provider, events = [] } = agent;
    const history = histories.get(events) ?? { cursor: 0, images: false };
    while (history.cursor < events.length) {
        const event = events[history.cursor++];
        if (event.method === 'bridge/prompt') {
            history.settings = event.params.settings;
            history.calls = undefined;
            history.images ||= !!event.params.attachments?.some(file => file.mode === 'inline' && file.mime.startsWith('image/'));
        } else if (event.method === 'bridge/turn_end') {
            // Every observed main call can introduce history. Only the final
            // one describes the latest request, even when it lacks counters.
            const requests = provider === 'dsh' ? event.params?.requests : event.params?.imageRequests;
            if (!Array.isArray(requests)) continue;
            history.calls = [];
            for (const row of requests) {
                if (provider === 'dsh' && row?.auxiliary) continue;
                const samples = provider !== 'dsh' ? [row] :
                    Array.isArray(row?.imageAttempts) ? row.imageAttempts : [row?.imageRequest];
                for (const sample of samples) {
                    const last = imageSample(sample, history.settings, provider);
                    history.calls.push(last ?? null);
                    if (last && (last.inlineCount || last.fileCount || last.urlCount)) history.images = true;
                }
            }
        } else if (!history.images && event.method === 'session/update') {
            history.images = containsImage(event.params?.update);
        }
    }
    histories.set(events, history);
    let { model, modelProvider } = sessionSettings(agent);
    const pending = agent.pendingConfiguration?.model;
    if (pending) {
        model = pending;
        if (provider === 'dsh') [modelProvider, model] = dshRoute(pending) || [undefined, pending];
    }
    const matching = !pending && history.settings?.model === model && history.settings?.modelProvider === modelProvider;
    const calls = matching ? history.calls : undefined;
    const last = calls?.at(-1);
    const capabilities = agent.info?.agentCapabilities?.promptCapabilities ?? {};
    // A proxy behind Claude and DSH's native Files adapter can behave
    // differently even on the same model. No model-name based discounts.
    return {
        provider, model, modelProvider, version: agent.info?.agentInfo?.version,
        ...(pending ? { pending: true } : {}),
        ...(last ? { lastRequest: last } : {}),
        ...(calls?.some(Boolean) ? { recentImageRequests: calls.slice(-12), requestCount: calls.length } : {}),
        capabilities,
        // ACP text is universal. Only these verified adapters forward PDF blobs.
        documents: {
            text: ['agy', 'claude', 'dsh'].includes(provider),
            pdf: capabilities.embeddedContext === true && ['agy', 'claude'].includes(provider)
        },
        historyBytes: history.images ? null : 0
    };
}
