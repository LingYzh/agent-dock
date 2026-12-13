// These are request values. Only the provider's live catalog determines availability.
export const claudeModes = ['default', 'plan', 'auto', 'acceptEdits', 'bypassPermissions'];
export const agyModes = ['default', 'plan', 'accept-edits'];
export const dshModes = ['read-only', 'workspace-write', 'danger-full-access'];
export const dshWorkModes = ['standard', 'minimal', 'ptc', 'cordis'];

export function validateConfiguration(provider, args, creating = false) {
    if (!creating) {
        for (const key of ['provider', 'cwd', 'worktreeRepo', 'workMode']) {
            if (args[key] !== undefined) throw new Error(key + ' can only be set on agent_spawn');
        }
        if (provider === 'dsh' && args.permissionMode !== undefined) throw new Error('DSH permissionMode can only be set on agent_spawn');
        if (args.clearPending !== undefined && typeof args.clearPending !== 'boolean') throw new Error('clearPending must be a boolean');
    }
    if (args.cwd !== undefined && args.worktreeRepo !== undefined) throw new Error('Choose either cwd or worktreeRepo');
    if (args.workMode !== undefined && (provider !== 'dsh' || !dshWorkModes.includes(args.workMode))) {
        throw new Error('Unsupported DSH workMode');
    }
    const modes = provider === 'dsh' ? dshModes : provider === 'claude' ? claudeModes : agyModes;
    if (args.permissionMode !== undefined && !modes.includes(args.permissionMode)) throw new Error('Permission mode not allowed for this provider: ' + args.permissionMode);
    if (args.modelProvider !== undefined && (provider !== 'dsh' || typeof args.modelProvider !== 'string' || !args.modelProvider.trim() || !args.model)) {
        throw new Error('modelProvider requires a DSH model and a nonempty provider ID');
    }
    for (const key of ['model', 'thoughtLevel']) {
        const value = args[key];
        if (value === undefined || (provider === 'dsh' && key === 'thoughtLevel' && value === '')) continue;
        if (typeof value !== 'string' || !value.trim()) throw new Error(key + ' must be a nonempty string');
    }
}

export function sessionDefaults(provider, args) {
    return {
        model: args.model,
        modelProvider: args.modelProvider,
        thoughtLevel: args.thoughtLevel,
        permissionMode: args.permissionMode === undefined ? provider.defaultPermissionMode : args.permissionMode
    };
}

function values(option) {
    return (option.options || []).flatMap((item) => item.options || [item]).map((item) => item.value);
}

const selectors = [
    ['model', 'model', ['model']],
    ['thoughtLevel', 'thought_level', ['thought_level', 'effort', 'reasoning_effort']],
    ['permissionMode', 'mode', ['mode']]
];

function selection(agent, category, ids) {
    return agent.configOptions?.find(item => item.category === category) || agent.configOptions?.find(item => ids.includes(item.id));
}

// Keep the exact opaque selector in the journal. Only split it for caller-facing fields.
export function savedConfiguration(agent) {
    const requested = {};
    for (const [key, category, ids] of selectors) {
        const option = selection(agent, category, ids);
        if (agent.provider === 'dsh' && key === 'permissionMode') continue;
        if (option?.currentValue || (agent.provider === 'dsh' && key === 'thoughtLevel' && option?.currentValue === '' && values(option).includes(''))) {
            requested[key] = option.currentValue;
        }
    }
    return requested;
}

export function sessionSettings(agent) {
    const settings = savedConfiguration(agent);
    if (agent.provider === 'dsh') {
        const route = dshRoute(settings.model);
        if (route) [settings.modelProvider, settings.model] = route;
        Object.assign(settings, agent.dshLaunch);
    }
    return settings;
}

export function dshRoute(selector) {
    if (typeof selector !== 'string' || !selector.trimStart().startsWith('[')) return;
    try {
        const route = JSON.parse(selector);
        if (Array.isArray(route) && route.length === 2 && route.every(item => typeof item === 'string')) return route;
    } catch { /* A legacy model ID is not a route. */ }
}

function dshSelector(value, choices, restoring, provider) {
    if (provider !== undefined) {
        const route = dshRoute(value);
        if (route && route[0] !== provider) throw new Error('DSH modelProvider 与模型选项不一致');
        return choices.find(choice => {
            const pair = dshRoute(choice);
            return pair?.[0] === provider && pair[1] === (route?.[1] ?? value);
        });
    }
    if (choices.includes(value)) return value;
    // Older journals stored only the model ID and always used the openai route.
    // Never restore a conversation through a different provider with a matching ID.
    if (restoring) return JSON.stringify(['openai', value]);
    const matches = choices.filter(choice => dshRoute(choice)?.[1] === value);
    if (matches.length > 1) throw new Error('多个 DSH Provider 提供同名模型，请指定 modelProvider 或使用 ACP 返回的完整模型选项值');
    return matches[0] ?? value;
}

// ACP session/new may return a retired currentValue alongside a newer list.
// Do not surface dependent controls until a listed model has been confirmed.
export function needsModelSelection(agent) {
    if (agent?.recovery?.phase === 'needs_model') return true;
    const model = agent?.configOptions?.find(item => item.category === 'model' || item.id === 'model');
    if (!model || model.type !== 'select') return false;
    const catalog = values(model);
    return catalog.length > 0 && !catalog.includes(model.currentValue);
}

function resolveOption(agent, requested, [argument, category, fallbackIds]) {
    const option = selection(agent, category, fallbackIds);
    if (!option || option.type !== 'select') throw new Error(`Agent does not expose ${argument}`);
    const choices = values(option);
    let value = requested[argument];
    if (argument === 'model' && agent.provider === 'dsh') {
        value = dshSelector(value, choices, agent.recovery?.phase === 'loading', requested.modelProvider);
        if (value === undefined || !choices.includes(value)) throw new Error('DSH 未提供所选 Provider 与模型，请检查原生 ACP 配置');
    }
    // Explicit custom CC routes outside the picker still require ACP confirmation.
    const checkModel = choices.length && (agent.preparation || agent.provider !== 'claude');
    if ((argument !== 'model' || checkModel) && !choices.includes(value)) throw new Error(`Unsupported ${argument}: ${value}; available: ${choices.join(', ')}`);
    if (argument === 'thoughtLevel' && agent.preparation && needsModelSelection(agent)) throw new Error('请先选择当前可用的模型');
    return { option, value };
}

// Pin a queued route to the exact selector. A model switch can replace the
// effort catalog, so defer that check until ACP confirms the new model.
export function nextConfiguration(agent, args) {
    validateConfiguration(agent.provider, args);
    const pending = args.clearPending ? {} : { ...agent.pendingConfiguration };
    for (const selector of selectors) {
        const [key] = selector;
        if (args[key] === undefined) continue;
        pending[key] = key === 'thoughtLevel' && pending.model !== undefined
            ? args[key] : resolveOption(agent, args, selector).value;
    }
    return Object.keys(pending).length ? pending : undefined;
}

export async function configureSession(agent, requested) {
    validateConfiguration(agent.provider, requested);
    // Some providers attach the effort picker only to the model-selection
    // response. Re-select only a confirmed current entry, never a cached ID.
    if (agent.preparation && agent.status === 'starting' && requested.model === undefined) {
        const model = agent.configOptions?.find(item => item.category === 'model' || item.id === 'model');
        const hasEffort = agent.configOptions?.some(item => item.category === 'thought_level' || ['thought_level', 'effort', 'reasoning_effort'].includes(item.id));
        if (!hasEffort && model?.currentValue && values(model).includes(model.currentValue)) {
            requested = { ...requested, model: model.currentValue };
        }
    }
    // Apply model first: its response can change the available reasoning-level catalog.
    for (const selector of selectors) {
        const [argument] = selector;
        if (requested[argument] === undefined) continue;
        const { option, value } = resolveOption(agent, requested, selector);
        const changed = await agent.client.request('session/set_config_option', { sessionId: agent.sessionId, configId: option.id, value });
        agent.configOptions = changed.configOptions;
        if (agent.configOptions?.find((item) => item.id === option.id)?.currentValue !== value) throw new Error(`Agent did not confirm requested ${argument}: ${value}`);
    }
}
