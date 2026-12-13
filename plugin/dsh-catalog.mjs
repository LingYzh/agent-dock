import { dshRoute, nextConfiguration, savedConfiguration } from './session-config.mjs';
import { restoreSession } from './session-recovery.mjs';

const idle = ['completed', 'idle', 'cancelled'];
const modelOption = item => item.category === 'model' || item.id === 'model';

// A resumed ACP session can include its retired selection in the option list.
// Only a fresh native catalog may establish whether the original route exists.
export function dshCatalogState(agent, catalog, profileChanged = false) {
    const model = catalog.configOptions?.find(modelOption);
    if (!model?.options?.length) throw new Error('DSH 未返回可用模型，请检查 Provider 配置并刷新。');
    const saved = agent.recovery?.requested ?? savedConfiguration(agent);
    const selector = dshRoute(saved.model) ? saved.model : JSON.stringify([saved.modelProvider ?? 'openai', saved.model]);
    const offered = value => model.options.some(item => item.value === value);
    const pending = agent.pendingConfiguration?.model;
    const reselect = profileChanged || agent.recovery?.reselect || !offered(selector) || (pending && !offered(pending));
    if (reselect) return { reselect: true, configOptions: [{ ...model, currentValue: undefined }] };
    const configOptions = agent.configOptions?.map(item => modelOption(item) ? { ...model, currentValue: selector } : item);
    return { reselect: false, configOptions };
}

export function createDshCatalog({ probe, record, createClient, profile }) {
    const reading = new WeakMap();

    function requireSelection(agent, configOptions) {
        const previous = agent.status === 'starting' ? agent.recovery?.previousStatus : agent.status;
        const status = idle.includes(previous) ? previous : 'cancelled';
        if (agent.pendingConfiguration) record(agent, 'bridge/configuration_pending', {});
        record(agent, 'bridge/model_required', { configOptions }, {
            status, error: undefined, recovery: { phase: 'needs_model', previousStatus: status, reselect: true }
        });
    }

    async function read(agent, startupCatalogs) {
        const key = profile();
        const changed = Boolean(agent.client && key !== agent.client.profile);
        // Reuse discovery only within one startup pass and identical sandbox boundaries.
        const scope = JSON.stringify([key, agent.cwd, agent.dshLaunch]);
        const catalog = startupCatalogs?.get(scope) ?? await probe(agent, changed);
        if (key !== profile()) throw new Error('DSH 配置已变更，请重新刷新模型列表。');
        startupCatalogs?.set(scope, catalog);
        if (!startupCatalogs && !idle.includes(agent.status)) return;
        const { reselect, configOptions } = dshCatalogState(agent, catalog, changed);
        const different = JSON.stringify(agent.configOptions) !== JSON.stringify(configOptions);
        if (reselect) {
            if (different || agent.recovery?.phase !== 'needs_model') requireSelection(agent, configOptions);
            if (agent.client) {
                const client = agent.client;
                delete agent.client;
                await client.stop();
            }
        } else if (!startupCatalogs && different) {
            record(agent, 'bridge/model_catalog', { configOptions });
        }
    }

    function refresh(agent) {
        if (agent.provider !== 'dsh' || !idle.includes(agent.status)) return;
        if (!reading.has(agent)) reading.set(agent, read(agent).finally(() => reading.delete(agent)));
        return reading.get(agent);
    }

    async function recover(agent, startupCatalogs = new Map()) {
        if (agent.provider === 'dsh' && agent.sessionId) {
            try { await read(agent, startupCatalogs); }
            catch (error) {
                // Do not fall back to a journal catalog after failed discovery.
                console.warn('DSH catalog unavailable during recovery:', error.message);
                requireSelection(agent, []);
            }
            if (agent.recovery?.phase === 'needs_model') return;
        }
        await restoreSession(agent, createClient, record);
    }

    async function reselect(agent, args) {
        if (!args.model) throw new Error('请先重新选择 DSH 模型。');
        const requested = nextConfiguration(agent, args);
        const route = dshRoute(requested.model);
        if (!route) throw new Error('DSH 未返回完整的 Provider 与模型选项。');
        const resume = { sessionId: agent.sessionId, provider: route[0], model: route[1] };
        const options = agent.configOptions;
        agent.recovery = { previousStatus: agent.status, requested, phase: 'loading' };
        await restoreSession(agent, (target, replaying) => createClient(target, replaying, target.dshLaunch, resume), record);
        if (agent.status === 'error') {
            const message = agent.error;
            delete agent.client;
            requireSelection(agent, options);
            throw new Error(message);
        }
    }
    return { refresh, recover, reselect };
}
