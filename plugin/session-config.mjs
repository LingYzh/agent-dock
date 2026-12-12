// These are request values. Only the provider's live catalog determines availability.
export const claudeModes = ['default', 'plan', 'auto', 'acceptEdits', 'bypassPermissions'];

export function sessionDefaults(provider, args) {
    return {
        model: args.model,
        thoughtLevel: args.thoughtLevel,
        permissionMode: args.permissionMode === undefined ? provider.defaultPermissionMode : args.permissionMode
    };
}

function values(option) {
    return (option.options || []).flatMap((item) => item.options || [item]).map((item) => item.value);
}

function dshSelector(value, choices, restoring) {
    if (choices.includes(value)) return value;
    // Older journals stored only the model ID and always used the openai route.
    // Never restore a conversation through a different provider with a matching ID.
    if (restoring) return JSON.stringify(['openai', value]);
    const matches = choices.filter(choice => {
        try {
            const route = JSON.parse(choice);
            return Array.isArray(route) && route.length === 2 && route[1] === value;
        } catch { return false; }
    });
    if (matches.length > 1) throw new Error('多个 DSH Provider 提供同名模型，请使用 ACP 返回的完整模型选项值');
    return matches[0] ?? value;
}

// ACP session/new may return a retired currentValue alongside a newer list.
// Do not surface dependent controls until a listed model has been confirmed.
export function needsModelSelection(agent) {
    const model = agent?.configOptions?.find(item => item.category === 'model' || item.id === 'model');
    if (!model || model.type !== 'select') return false;
    const catalog = values(model);
    return catalog.length > 0 && !catalog.includes(model.currentValue);
}

export async function configureSession(agent, requested) {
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
    for (const [argument, category, fallbackIds] of [
        ['model', 'model', ['model']],
        ['thoughtLevel', 'thought_level', ['thought_level', 'effort', 'reasoning_effort']],
        ['permissionMode', 'mode', ['mode']]
    ]) {
        let value = requested[argument];
        if (value === undefined) continue;
        // DSH uses the empty selector for the explicitly offered provider default.
        const providerDefault = agent.provider === 'dsh' && argument === 'thoughtLevel' && value === '';
        if (typeof value !== 'string' || (!value.trim() && !providerDefault)) throw new Error(`${argument} must be a nonempty string`);
        const option = agent.configOptions?.find((item) => item.category === category) || agent.configOptions?.find((item) => fallbackIds.includes(item.id));
        if (!option || option.type !== 'select') throw new Error(`Agent does not expose ${argument}`);
        const choices = values(option);
        if (argument === 'model' && agent.provider === 'dsh') {
            value = dshSelector(value, choices, agent.recovery?.phase === 'loading');
            if (!choices.includes(value)) throw new Error('DSH 未提供所选 Provider 与模型，请检查原生 ACP 配置');
        }
        // Explicit custom CC routes outside the picker still require ACP confirmation.
        const checkModel = choices.length && (agent.preparation || agent.provider !== 'claude');
        if ((argument !== 'model' || checkModel) && !choices.includes(value)) throw new Error(`Unsupported ${argument}: ${value}; available: ${choices.join(', ')}`);
        if (argument === 'thoughtLevel' && agent.preparation && needsModelSelection(agent)) throw new Error('请先选择当前可用的模型');
        if (argument === 'permissionMode' && !(agent.provider === 'claude' ? claudeModes : ['default', 'plan']).includes(value)) {
            throw new Error(`Permission mode not allowed for this provider: ${value}`);
        }
        const changed = await agent.client.request('session/set_config_option', { sessionId: agent.sessionId, configId: option.id, value });
        agent.configOptions = changed.configOptions;
        if (agent.configOptions?.find((item) => item.id === option.id)?.currentValue !== value) throw new Error(`Agent did not confirm requested ${argument}: ${value}`);
    }
}
