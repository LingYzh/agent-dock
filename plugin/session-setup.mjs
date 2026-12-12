import { createIcons, Check, ChevronDown } from 'lucide';
import { closeDialog, openDialog, project } from './panel-motion.mjs';
import { claudeModes, needsModelSelection } from './session-config.mjs';

function node(tag, className, text) {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
}

export function sessionChoice(agent, category, fallbackIds) {
    const config = agent?.configOptions?.find((item) => item.category === category) || agent?.configOptions?.find((item) => fallbackIds.includes(item.id));
    if (config?.type !== 'select') return null;
    const options = (config.options || []).flatMap((item) => item.options ? item.options.map((child) => ({ ...child, group: item.name })) : [item]);
    if (category === 'model' && needsModelSelection(agent)) return { ...config, currentValue: undefined, options };
    // Custom provider models can be confirmed even when no catalog is exposed.
    if (config.currentValue && !options.length) options.push({ value: config.currentValue, name: config.currentValue });
    return { ...config, options };
}

export function permissionChoice(agent) {
    if (agent?.provider !== 'claude') return null;
    const mode = sessionChoice(agent, 'mode', ['mode']);
    if (!mode) return null;
    const labels = {
        default: ['手动', '按 Claude Code 规则请求审批'],
        plan: ['计划', '先制定计划，确认后再执行'],
        auto: ['自动', '由 Claude Code 审查操作，仍可能要求确认'],
        acceptEdits: ['接受编辑', '自动接受文件编辑，其他操作由 Claude Code 判断'],
        bypassPermissions: ['跳过权限审批', 'Bypass permissions · 工具可直接写文件和运行命令']
    };
    // A provider can list other modes. Only expose values accepted by this bridge.
    const options = mode.options.filter((item) => claudeModes.includes(item.value))
        .map((item) => ({ value: item.value, name: labels[item.value][0], description: labels[item.value][1] }));
    return { ...mode, options };
}

// ACP exposes model-dependent choices only after session/new. Prepare one idle session,
// configure that same session, and never send a prompt before the user starts using it.
export function createSessionSetup(invoke) {
    const dialog = document.querySelector('#session-setup');
    const fields = dialog.querySelector('.setup-fields');
    const cancel = dialog.querySelector('#setup-cancel');
    const confirm = dialog.querySelector('#setup-confirm');
    const status = dialog.querySelector('#setup-status');
    const errorBox = dialog.querySelector('#setup-error');
    const isolate = dialog.querySelector('#setup-isolate');
    const repo = dialog.querySelector('#setup-repo');
    const worktreeFields = dialog.querySelector('#setup-worktree-fields');
    const worktree = dialog.querySelector('.setup-worktree');
    let agent;
    let busy = false;
    let finish;
    let provider;
    let sessionName;

    function showError(message = '') {
        errorBox.textContent = message;
        errorBox.hidden = !message;
    }
    function updateConfirm() {
        confirm.disabled = busy || !agent || needsModelSelection(agent) || !['idle', 'completed', 'cancelled'].includes(agent.status) || (isolate.checked && !repo.value.trim());
        confirm.textContent = isolate.checked ? '创建 worktree 并开始' : '开始使用';
    }
    function setBusy(value, message = '') {
        busy = value;
        dialog.setAttribute('aria-busy', String(value));
        status.textContent = message;
        status.hidden = !message;
        cancel.disabled = value;
        isolate.disabled = value;
        repo.disabled = value;
        updateConfirm();
        for (const button of fields.querySelectorAll('button')) button.disabled = value;
    }
    function closeMenus(afterClose) {
        const menu = fields.querySelector('.setup-options:popover-open:not([inert])');
        if (!menu) return;
        for (const trigger of fields.querySelectorAll('[aria-haspopup="listbox"]')) trigger.setAttribute('aria-expanded', 'false');
        menu.inert = true;
        project(menu, false, function finishMenu() {
            menu.hidePopover();
            afterClose?.();
        });
    }
    function picker(label, property, choice) {
        const field = node('div', 'setup-field');
        const labelId = `setup-${property}-label`;
        const labelNode = node('span', 'setup-label', label);
        labelNode.id = labelId;
        field.append(labelNode);
        if (!choice?.options.length) {
            field.append(node('div', 'setup-unavailable', '由 Agent 管理，未提供可选项'));
            return field;
        }
        const wrapper = node('div', 'setup-picker');
        const trigger = node('button', 'setup-trigger dv-button dv-stack');
        trigger.type = 'button';
        trigger.id = `setup-${property}`;
        trigger.setAttribute('aria-labelledby', labelId);
        trigger.setAttribute('aria-haspopup', 'listbox');
        trigger.setAttribute('aria-expanded', 'false');
        trigger.setAttribute('aria-controls', `setup-${property}-options`);
        const selected = choice.options.find((item) => item.value === choice.currentValue);
        const placeholder = property === 'provider' ? '请选择 Agent' : `请选择${label}`;
        const title = selected?.name || choice.currentValue || placeholder;
        trigger.append(node('span', '', selected?.group ? `${title} · ${selected.group}` : title));
        const chevron = node('i');
        chevron.dataset.lucide = 'chevron-down';
        trigger.append(chevron);
        const menu = node('div', 'setup-options dv-stack dv-project');
        const list = node('div', 'option-list');
        menu.append(list);
        list.id = `setup-${property}-options`;
        menu.popover = 'manual';
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-labelledby', labelId);
        for (const option of choice.options) {
            const button = node('button', 'setup-option dv-row dv-stack');
            button.type = 'button';
            button.tabIndex = -1;
            button.dataset.value = option.value;
            button.setAttribute('role', 'option');
            button.setAttribute('aria-selected', String(option.value === choice.currentValue));
            const copy = node('span', 'setup-option-copy');
            copy.append(node('span', '', option.name || option.value));
            if (option.description || option.group) copy.append(node('small', '', [option.group, option.description].filter(Boolean).join(' · ')));
            const check = node('span', 'option-check');
            const icon = node('i');
            icon.dataset.lucide = 'check';
            check.append(icon);
            button.append(copy, check);
            button.onclick = function selectOption() {
                if (busy) return;
                trigger.focus({ preventScroll: true });
                if (option.value === choice.currentValue && (property !== 'provider' || agent)) return closeMenus();
                // Keep the existing menu mounted for the entire reverse transition.
                setBusy(true);
                closeMenus(async function applySelection() {
                    await configure(property, option.value);
                    fields.querySelector(`#setup-${property}`)?.focus();
                });
            };
            list.append(button);
        }
        function openMenu() {
            closeMenus();
            menu.inert = false;
            if (!menu.matches(':popover-open')) menu.showPopover({ source: trigger });
            // Anchor to the trigger without resizing the centered native dialog.
            const rect = trigger.getBoundingClientRect();
            const above = rect.top - 22;
            const below = window.innerHeight - rect.bottom - 22;
            const up = below < 202 && above > below;
            menu.style.width = rect.width + 'px';
            menu.style.left = rect.left + 'px';
            menu.style.top = up ? 'auto' : rect.bottom + 5 + 'px';
            menu.style.bottom = up ? window.innerHeight - rect.top + 9 + 'px' : 'auto';
            menu.style.transformOrigin = up ? 'bottom center' : 'top center';
            menu.style.setProperty('--room', Math.min(210, Math.max(60, up ? above : below)) + 'px');
            menu.scrollTop = 0;
            trigger.setAttribute('aria-expanded', 'true');
            const selectedOption = list.querySelector('[aria-selected="true"]') || list.firstElementChild;
            selectedOption.focus({ preventScroll: true });
            list.scrollTop = selectedOption.offsetTop - (list.clientHeight - selectedOption.offsetHeight) / 2;
            project(menu, true);
        }
        trigger.onclick = function toggleMenu() { if (trigger.getAttribute('aria-expanded') === 'true') closeMenus(); else openMenu(); };
        trigger.onkeydown = function triggerKeyboard(event) {
            if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); openMenu(); }
        };
        menu.onkeydown = function optionKeyboard(event) {
            const options = [...menu.querySelectorAll('[role="option"]')];
            const index = options.indexOf(document.activeElement);
            if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                event.preventDefault();
                options[event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length].focus();
            } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                closeMenus();
                trigger.focus();
            } else if (event.key === 'Tab') {
                trigger.focus({ preventScroll: true });
                closeMenus();
            }
        };
        wrapper.append(trigger, menu);
        field.append(wrapper);
        return field;
    }
    function render(changingModel = false) {
        const providers = [
            { value: 'agy', name: 'Antigravity' },
            { value: 'claude', name: 'Claude Code' },
            { value: 'dsh', name: 'DeepSeek Harness', description: 'DSH · 原生 Provider 与插件' }
        ];
        fields.replaceChildren(picker('Agent', 'provider', { currentValue: provider, options: providers }));
        const mode = permissionChoice(agent);
        if (agent) {
            fields.append(picker('模型', 'model', sessionChoice(agent, 'model', ['model'])));
            if (!changingModel && !needsModelSelection(agent)) {
                fields.append(picker('思考强度', 'thoughtLevel', sessionChoice(agent, 'thought_level', ['thought_level', 'effort', 'reasoning_effort'])));
            }
            if (provider === 'claude') fields.append(picker('权限模式', 'permissionMode', mode));
        }
        dialog.querySelector('#setup-mode-note').hidden = mode?.currentValue !== 'bypassPermissions';
        createIcons({ root: fields, icons: { Check, ChevronDown }, attrs: { class: 'ui-icon', width: 16, height: 16, 'stroke-width': 1.75, 'aria-hidden': 'true', focusable: 'false' } });
    }
    async function configure(property, value) {
        if (property === 'provider') {
            setBusy(true, '正在切换 Agent 并读取模型选项…');
            showError();
            try {
                // Retain the old preparation if closing fails, so Cancel can retry.
                if (agent) await invoke('agent_close', { id: agent.id });
                agent = undefined;
                provider = value;
                render();
                setBusy(true, '正在读取可用模型…');
                agent = await invoke('agent_spawn', { provider, name: sessionName, preparation: true });
            } catch (error) { showError(error.message); }
            finally { render(); setBusy(false); }
            return;
        }
        const progress = { model: '正在确认模型并读取思考强度…', thoughtLevel: '正在设置思考强度…', permissionMode: '正在设置权限模式…' };
        if (property === 'model') render(true);
        setBusy(true, progress[property]);
        showError();
        try {
            agent = await invoke('agent_configure', { id: agent.id, [property]: value });
        } catch (error) {
            // Failed configuration can still apply earlier options. Re-read confirmed state.
            try { agent = await invoke('agent_get', { id: agent.id }); }
            catch { agent = { ...agent, status: 'error' }; }
            showError(error.message);
        } finally { render(); setBusy(false); }
    }
    async function dismiss() {
        if (busy || dialog.classList.contains('leaving')) return;
        if (!agent) return closeDialog(dialog, () => finish(null));
        setBusy(true, '正在关闭会话…');
        try {
            await invoke('agent_close', { id: agent.id });
            closeDialog(dialog, () => finish(null));
        } catch (error) { showError(error.message); }
        finally { setBusy(false); }
    }
    cancel.onclick = dismiss;
    confirm.onclick = async function useSession() {
        if (busy || confirm.disabled || dialog.classList.contains('leaving')) return;
        if (isolate.checked) {
            const draft = agent;
            setBusy(true, '正在创建 Git worktree 并启动会话…');
            showError();
            try {
                agent = await invoke('agent_spawn', {
                    provider, name: sessionName, worktreeRepo: repo.value.trim(),
                    model: sessionChoice(draft, 'model', ['model'])?.currentValue,
                    thoughtLevel: sessionChoice(draft, 'thought_level', ['thought_level', 'effort', 'reasoning_effort'])?.currentValue || undefined,
                    permissionMode: permissionChoice(draft)?.currentValue
                });
                isolate.checked = false;
                worktreeFields.hidden = true;
                worktree.hidden = true;
                await invoke('agent_close', { id: draft.id });
            } catch (error) {
                showError(agent === draft ? error.message : `worktree 会话已创建；准备会话未归档：${error.message}。可继续使用新会话。`);
                return;
            } finally { setBusy(false); }
        }
        if (agent.preparation) {
            setBusy(true, '正在保存会话…');
            try { await invoke('panel_manage', { id: agent.id, confirm: true }); }
            catch (error) { showError(error.message); return; }
            finally { setBusy(false); }
        }
        closeDialog(dialog, () => finish(agent));
    };
    isolate.onchange = function toggleWorktree() { worktreeFields.hidden = !isolate.checked; updateConfirm(); };
    repo.oninput = updateConfirm;
    dialog.oncancel = function escapeDialog(event) {
        event.preventDefault();
        if (dialog.classList.contains('leaving')) return;
        const expanded = fields.querySelector('[aria-expanded="true"]');
        if (expanded) {
            closeMenus();
            expanded.focus();
        } else void dismiss();
    };
    dialog.addEventListener('pointerdown', function outsidePicker(event) {
        if (!event.target.closest('.setup-picker')) closeMenus();
    });
    dialog.querySelector('.dv-dialog-body').addEventListener('scroll', () => closeMenus(), { passive: true });
    window.addEventListener('resize', () => closeMenus());

    function open(name) {
        // Opening the picker is local. Only an explicit Agent selection starts ACP.
        provider = undefined;
        agent = undefined;
        sessionName = name;
        isolate.checked = false;
        worktree.hidden = false;
        repo.value = '';
        worktreeFields.hidden = true;
        render();
        showError();
        const completion = new Promise((resolve) => { finish = resolve; });
        setBusy(false);
        openDialog(dialog);
        fields.querySelector('button')?.focus();
        return completion;
    }
    return { open };
}
