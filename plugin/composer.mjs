import { harnesses, permissions, presets, levels, setupPicker } from '../docs/division-ui/composer-demo/controls.mjs';
import { setupAvailability, setAvailability } from '../docs/division-ui/composer-demo/availability.mjs';
import { setupUsage, renderStats } from '../docs/division-ui/composer-demo/usage-details.mjs';
import { permissionChoice, sessionChoice } from './session-setup.mjs';
import { needsModelSelection } from './session-config.mjs';

const $ = selector => document.querySelector(selector);
const fields = { model: 'model', effort: 'thoughtLevel', mode: 'permissionMode', preset: 'workMode' };

export function harnessLabel(provider) {
    return harnesses[provider]?.name || provider || 'Agent';
}

export function turnLabel(provider, settings) {
    if (!settings) return '';
    return [harnessLabel(provider), settings.modelName || settings.model, levels[settings.thoughtLevel] || settings.thoughtLevel].filter(Boolean).join(' · ');
}

function choices(agent) {
    const model = sessionChoice(agent, 'model', ['model']);
    const effort = sessionChoice(agent, 'thought_level', ['thought_level', 'effort', 'reasoning_effort']);
    const mode = permissionChoice(agent);
    const dsh = agent.provider === 'dsh';
    const allowed = permissions[agent.provider] || [];
    return {
        model: (model?.options || []).map(item => ({
            value: item.value, title: item.name || item.value,
            provider: dsh && (item.group || item.modelProvider), providerId: item.modelProvider
        })),
        effort: (effort?.options || []).map(item => ({
            value: item.value, title: levels[item.value] || item.name || item.value, code: item.value
        })),
        mode: dsh ? allowed : allowed.filter(item => mode?.options.some(option => option.value === item.value)),
        preset: dsh ? presets.filter(item => !agent.workModes || agent.workModes.includes(item.value)) : [],
        modelValue: model?.currentValue, effortValue: effort?.currentValue, modeValue: mode?.currentValue
    };
}

function configured(agent) {
    const options = choices(agent);
    const pending = agent.pendingConfiguration || {};
    return {
        harness: agent.provider, options, reselect: agent.recovery?.phase === 'needs_model',
        model: pending.model ?? options.modelValue,
        effort: pending.thoughtLevel ?? options.effortValue,
        mode: pending.permissionMode ?? agent.permissionMode ?? options.modeValue,
        preset: agent.workMode
    };
}

function validPath(path) {
    return /^[a-z]:[\\/]/i.test(path) || /^\/(?!\/)/.test(path);
}

export function createComposer({ invoke, performAction, update, showError }) {
    setupAvailability();
    const dismissUsage = setupUsage();
    const pane = $('.agent-pane');
    const footer = $('.composer-footer');
    const underbar = $('.underbar');
    const assigned = $('#assigned-tools');
    const folder = $('#worktree');
    const directory = $('#repo');
    const editor = $('#worktree-settings');
    const input = $('#prompt');
    const form = $('#composer');
    let ownerDirectory;
    let defaultDirectory;
    let draft = {};
    let current;
    let view;
    let lastRender;
    let pendingCatalog;
    const harnessOptions = Object.entries(harnesses).map(([value, item]) => ({
        value, title: item.full, icon: item.icon
    }));
    const picker = setupPicker(() => current, () => !view?.readonly, select, (key, config) =>
        key === 'harness' ? harnessOptions : config.options?.[key] || []);

    function workspace() {
        return (draft.directory ?? ownerDirectory ?? defaultDirectory ?? '').trim();
    }
    function bindWorkspace(owner, fallback, fromRoots = false) {
        if ((!fromRoots || !ownerDirectory) && typeof owner === 'string' && validPath(owner.trim())) ownerDirectory = owner.trim();
        if (fallback) defaultDirectory = fallback;
        if (view?.drafting) update();
    }
    function renderDirectory() {
        const { agent, drafting, readonly } = view;
        const path = drafting ? workspace() : agent.cwd || '';
        const isolated = drafting ? draft.isolated : agent.worktree;
        const follows = drafting && draft.directory === undefined;
        const source = isolated ? (drafting ? '独立 worktree 的源仓库' : '独立 worktree') :
            follows && ownerDirectory ? '所属 Codex 会话的工作目录' : '工作目录';
        const title = source + ' · ' + (path || '未返回');
        const name = path.split(/[\\/]/).filter(Boolean).at(-1) || '工作目录';
        folder.querySelector('span').textContent = (isolated ? '独立 · ' : '') +
            (readonly ? path || '未返回工作目录' : follows && !ownerDirectory ? '默认工作区' : name);
        folder.querySelector('[data-lucide="chevron-down"]').toggleAttribute('hidden', !drafting);
        folder.setAttribute('aria-label', title);
        setAvailability(folder, !drafting ? title + (readonly ? ' · 由 Codex 主代理管理，只读。' : ' · 会话开始后工作目录固定。') :
            view.locked && '正在创建会话。', title);
        if (!drafting) return;
        if (document.activeElement !== directory) directory.value = path;
        directory.disabled = $('#isolated').disabled = $('#follow-owner').disabled = view.locked;
        $('#isolated').checked = !!isolated;
        $('#follow-owner').hidden = follows;
        $('#follow-owner').textContent = ownerDirectory ? '恢复所属会话目录' : '恢复默认工作区';
        directory.setAttribute('aria-invalid', String(!validPath(path)));
        $('#workspace-note').textContent = !validPath(path) ? '请输入本机工作目录的绝对路径。' :
            isolated ? '从当前提交创建独立分支和目录，不含未提交的改动。归档后保留工作区。' :
            follows ? ownerDirectory ? '沿用侧栏所属 Codex 会话的工作目录。' : '宿主未提供会话目录，当前使用 Agent Dock 默认工作区。' :
            '此目录仅用于本次新建的会话。';
    }
    function layout() {
        if (!view) return;
        if (!assigned.hidden) {
            if (footer.parentElement !== assigned) assigned.append(footer, underbar);
        } else {
            if (footer.parentElement !== form) form.append(footer);
            if (view.drafting && pane.clientWidth <= 505) {
                if (underbar.parentElement !== footer) footer.insertBefore(underbar, $('.composer-actions'));
            } else if (underbar.previousElementSibling !== form) form.after(underbar);
        }
    }
    new ResizeObserver(layout).observe(pane);

    async function loadDraft(harness, model) {
        const target = draft;
        const request = {};
        target.request = request;
        target.failed = false;
        const previous = target.config;
        if (previous?.harness !== harness) {
            target.config = { harness };
            target.catalog = undefined;
        }
        update();
        try {
            const catalog = await invoke('panel_action', { action: 'catalog', provider: harness, model });
            if (target.request !== request) return;
            const config = configured(catalog);
            const same = previous?.harness === harness;
            if (harness === 'dsh') {
                config.mode = same && previous.mode || 'workspace-write';
                config.preset = same && previous.preset || config.options.preset.find(item => item.value === 'standard')?.value;
            } else if (same && config.options.mode.some(item => item.value === previous.mode)) {
                config.mode = previous.mode;
            }
            if (same && config.options.effort.some(item => item.value === previous.effort)) config.effort = previous.effort;
            target.catalog = catalog;
            target.config = config;
            if (view.drafting) showError();
        } catch (error) {
            if (target.request !== request) return;
            target.failed = error.message;
            target.retryModel = model;
            if (view.drafting) showError(error.message);
        } finally {
            if (target.request === request) {
                delete target.request;
                if (view.drafting) update();
            }
        }
    }

    function select(key, value) {
        if (view.locked || view.readonly) return;
        if (view.drafting) {
            if (key === 'harness') return loadDraft(value);
            if (key === 'model') return loadDraft(draft.config.harness, value);
            draft.config[key] = value;
            update();
            return;
        }
        const { id, provider } = view.agent;
        return performAction(async function changeConfiguration() {
            const result = await invoke('panel_action', { action: 'configure', id, [fields[key]]: value });
            // A pending model can have a different effort list. Probe without
            // touching the active request or using any sample catalog.
            if (key === 'model' && result.pendingConfiguration?.model) {
                const catalog = await invoke('panel_action', { action: 'catalog', provider, model: value });
                pendingCatalog = { id, model: value, options: choices(catalog) };
            }
        });
    }

    function controls(agent, drafting, locked) {
        const config = drafting ? draft.config || {} : configured(agent);
        const unavailable = {};
        const busy = locked ? '正在同步会话设置。' : drafting && draft.request ? '正在读取可选项。' : '';
        if (busy) {
            for (const key of Object.keys(fields)) unavailable[key] = busy;
            if (locked && drafting) unavailable.harness = busy;
        } else if (config.harness) {
            if (!drafting && agent.pendingConfiguration?.model) {
                if (pendingCatalog?.id === agent.id && pendingCatalog.model === config.model) {
                    config.options.effort = pendingCatalog.options.effort;
                    config.effort = agent.pendingConfiguration.thoughtLevel ?? pendingCatalog.options.effortValue;
                } else unavailable.effort = '新模型将在下一次发送前确认，届时将刷新推理强度。';
            }
            for (const key of Object.keys(fields)) {
                if (!config.options?.[key]?.length && !(config.harness === 'dsh' && !drafting && ['mode', 'preset'].includes(key))) {
                    unavailable[key] = '此 Harness 未提供相应选项。';
                }
            }
            if (config.reselect || (drafting && needsModelSelection(draft.catalog))) unavailable.effort = '请先选择可用的模型。';
        }
        current = { config, started: !drafting, unavailable };
        const signature = JSON.stringify([agent?.id, agent?.origin, config.harness, config.model, config.effort, config.mode, config.preset,
            config.options?.model, config.reselect, unavailable]);
        if (signature !== lastRender) {
            lastRender = signature;
            picker.dismiss();
            picker.render();
        }
    }

    function render(next) {
        view = next;
        const { agent, drafting, readonly, locked, conversation, usage } = next;
        const visible = conversation && (drafting || (agent && agent.status !== 'closed'));
        pane.dataset.draft = String(drafting);
        $('.launch').hidden = !visible || readonly;
        assigned.hidden = !visible || !readonly;
        $('#intro').hidden = !drafting;
        if (!visible) return;
        $('.composer-actions').hidden = $('.keys').hidden = readonly;
        layout();
        controls(agent, drafting, locked);
        renderDirectory();
        const busy = !drafting && ['running', 'blocked'].includes(agent.status);
        const pending = !drafting && agent.pendingConfiguration;
        const reselect = !drafting && current.config.reselect;
        const retry = drafting ? draft.failed : reselect && !current.config.options.model.length;
        input.disabled = readonly || locked;
        input.rows = drafting && !next.files.present ? 3 : 2;
        input.placeholder = drafting ? '输入任务或问题…' : '发送后续指令…';
        $('#send').hidden = busy;
        $('#cancel').hidden = !busy;
        setAvailability($('#cancel'), locked && '正在同步会话。', '停止');
        setAvailability($('#preview-toggle'), !input.value.trim() && '输入消息后即可预览 Markdown。', input.hidden ? '继续编辑' : 'Markdown 预览');
        const reason = locked ? '正在等待会话就绪。' : busy ? '请等待当前回复结束。' : next.files.reason ||
            (reselect ? '请重新选择 DSH 模型。' : !input.value.trim() && !next.files.present ? '请输入消息后再发送。' : drafting && !draft.config?.harness ? '请先选择 Harness。' :
            drafting && draft.request ? '正在读取选项。' : retry ? '请重新读取选项。' :
            drafting && !validPath(workspace()) ? '请填写工作目录的绝对路径。' :
            drafting && needsModelSelection(draft.catalog) ? '请先选择可用模型。' : '');
        setAvailability($('#send'), reason, '发送');
        $('#retry-catalog').hidden = !retry;
        $('#discard-pending').hidden = !pending || readonly;
        $('#discard-pending').disabled = locked;
        const hint = $('.feedback');
        hint.classList.toggle('highlight', !!pending || reselect);
        hint.textContent = drafting && draft.request ? '正在读取选项…' : retry ? '读取失败' :
            reselect ? '原模型或线路已变更，请重新选择模型' : pending ? '新设置从下一条消息生效' : drafting && !draft.config?.harness && input.value.trim() ? '请选择 Harness' : '';
        $('.turn-stats').hidden = drafting;
        if (!drafting) {
            const timing = usage?.timing;
            renderStats({
                context: usage?.context, previous: timing && !timing.currentContext,
                sample: { ...(timing?.done === false ? {} : usage?.turn), seconds: timing?.seconds, tps: timing?.tps }
            });
        }
    }
    function dismiss() {
        picker.dismiss();
        dismissUsage();
        editor.hidden = true;
        folder.setAttribute('aria-expanded', 'false');
    }
    folder.onclick = () => {
        editor.hidden = !editor.hidden;
        folder.setAttribute('aria-expanded', String(!editor.hidden));
        if (!editor.hidden) directory.focus();
    };
    directory.oninput = () => { draft.directory = directory.value; update(); };
    directory.onkeydown = event => {
        if (!event.isComposing && ['Enter', 'Escape'].includes(event.key)) {
            event.preventDefault();
            if (event.key === 'Enter' && !validPath(workspace())) return;
            dismiss();
            folder.focus();
        }
    };
    $('#isolated').onchange = event => { draft.isolated = event.target.checked; update(); };
    $('#follow-owner').onclick = () => { delete draft.directory; directory.value = workspace(); update(); };
    $('#retry-catalog').onclick = () => {
        if (view.drafting) return loadDraft(draft.config.harness, draft.retryModel);
        const id = view.agent.id;
        return performAction(() => invoke('panel_action', { action: 'catalog', id }));
    };
    $('#discard-pending').onclick = () => {
        const id = view.agent.id;
        return performAction(() => invoke('panel_action', { action: 'configure', id, clearPending: true }));
    };
    async function create(prompt, attachments) {
        const { harness, model, effort, mode, preset } = draft.config;
        const result = await invoke('panel_action', {
            action: 'create', provider: harness, prompt, attachments, model, thoughtLevel: effort, permissionMode: mode, workMode: preset,
            [draft.isolated ? 'worktreeRepo' : 'cwd']: workspace()
        });
        draft = {};
        return result;
    }
    return { bindWorkspace, create, render, dismiss, draftContext: () => draft.catalog?.attachmentContext };
}
