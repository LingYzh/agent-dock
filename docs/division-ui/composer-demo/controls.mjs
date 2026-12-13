import { createElement, Blocks, Check, ChevronDown, ShieldCheck, Layers, Search } from 'lucide';
import { project } from '../../../plugin/panel-motion.mjs';
import { setAvailability } from './availability.mjs';
import dsh from './icons/dsh.svg';
import claude from './icons/claude.svg';
import antigravity from './icons/antigravity.svg';

export const harnesses = {
    dsh: { name: 'DSH', full: 'DeepSeek Harness', icon: dsh },
    claude: { name: 'Claude Code', full: 'Claude Code', icon: claude },
    agy: { name: 'Antigravity', full: 'Antigravity', icon: antigravity }
};
export const levels = { '': '默认', default: '默认', off: '关闭', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高' };
// AGY and Claude expose session options. DSH's base profile sets a launch policy
// instead. Only the bridge applies settings after native confirmation.
export const permissions = {
    dsh: [
        { value: 'read-only', title: '仅可查看', description: '文件沙箱只读，按需请求审批' },
        { value: 'workspace-write', title: '工作区内修改', description: '允许写入工作区，按需请求审批' },
        { value: 'danger-full-access', title: '完全权限', description: '解除沙箱限制，跳过工具审批' }
    ],
    agy: [
        { value: 'default', title: '默认审批', description: '按权限设置确认编辑与命令' },
        { value: 'accept-edits', title: '接受编辑', description: '工作区内的文件编辑免审批' },
        { value: 'plan', title: '计划模式', description: '先制定计划，再执行任务' }
    ],
    claude: [
        { value: 'default', title: '手动审批' },
        { value: 'plan', title: '计划模式' },
        { value: 'acceptEdits', title: '接受编辑' },
        { value: 'auto', title: '自动审批' },
        { value: 'bypassPermissions', title: '跳过审批', description: '可直接执行命令和修改文件' }
    ]
};

// DSH Web preset IDs. The stock ACP profile does not compose these presets.
export const presets = [
    { value: 'standard', title: '标准模式', description: '日常检索、文件编辑和终端操作' },
    { value: 'minimal', title: '极简模式', description: '精简工具集，适合基础能力对照' },
    { value: 'ptc', title: 'PTC 模式', description: '批量调用工具，筛选和汇总结果' },
    { value: 'cordis', title: '创造模式', description: '开发 DSH 插件，定制工具和模式' }
];

export function initialSettings(harness) {
    return harness === 'dsh' ? { mode: 'workspace-write', preset: 'standard' } :
        { mode: 'default', preset: undefined };
}

const labels = { harness: 'Harness', model: '模型', effort: '推理强度', mode: '权限模式', preset: 'DSH 工作模式' };
const icons = { harness: Layers, mode: ShieldCheck, preset: Blocks };
const list = document.querySelector('#choice-list');
const popup = document.querySelector('#choices');

export function icon(source) {
    const svg = createElement(source);
    svg.setAttribute('class', 'ui-icon');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('stroke-width', '1.75');
    return svg;
}

function harnessIcon(source) {
    const image = new Image();
    image.className = 'harness-icon';
    image.alt = '';
    image.draggable = false;
    image.src = source;
    return image;
}

function node(name, style, text) {
    const element = document.createElement(name);
    element.className = style;
    element.textContent = text;
    return element;
}

export function setupPicker(getSession, canEdit, changed, optionsFor, preview = false) {
    let active;
    const buttons = Object.fromEntries(Object.keys(labels).map(key => [key, document.getElementById(key)]));
    const filter = node('label', 'model-filter', '');
    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = '搜索模型或 Provider';
    search.setAttribute('aria-label', search.placeholder);
    search.setAttribute('aria-controls', list.id);
    filter.append(icon(Search), search);
    list.before(filter);
    const empty = node('div', 'model-empty', '没有匹配的模型');
    empty.setAttribute('role', 'status');
    list.after(empty);

    function visibleOptions() {
        return [...list.querySelectorAll('[role="option"]:not([hidden])')];
    }
    search.oninput = function filterModels() {
        const terms = search.value.trim().toLowerCase().split(/\s+/);
        let total = 0;
        for (const group of list.children) {
            let count = 0;
            for (const row of group.querySelectorAll('[role="option"]')) {
                row.hidden = !terms.every(term => row.dataset.search.includes(term));
                if (!row.hidden) count++;
            }
            group.hidden = !count;
            group.querySelector('small').textContent = count;
            total += count;
        }
        empty.hidden = total > 0;
        list.scrollTop = 0;
    };
    search.onkeydown = function navigateSearch(event) {
        if (event.isComposing || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
        event.preventDefault();
        const target = visibleOptions().at(event.key === 'ArrowUp' ? -1 : 0);
        if (event.key === 'Enter') target?.click();
        else target?.focus();
    };

    function render() {
        const { config, started, unavailable = {} } = getSession();
        const editable = canEdit();
        const h = harnesses[config.harness];
        const model = h && optionsFor('model', config).find(item => item.value === config.model);
        const mode = permissions[config.harness]?.find(item => item.value === config.mode);
        const preset = presets.find(item => item.value === config.preset);
        const launchOnly = config.harness === 'dsh' && started;
        const selected = {
            harness: h?.name || '选择 Harness',
            model: model?.title || config.model || (config.reselect ? '重新选择模型' : '模型'),
            effort: levels[config.effort] || config.effort || '推理强度',
            mode: mode?.title || config.mode || (started ? '未返回权限' : '权限模式'),
            preset: preset?.title || (started ? 'ACP 默认' : '工作模式')
        };
        const reasons = {
            harness: started && h?.name + ' · 会话已开始，如需切换 Harness，请新建会话。',
            model: !h && '请先选择 Harness，再选择模型。',
            effort: !h && '请先选择 Harness，再调整推理强度。',
            mode: launchOnly && 'DSH 启动权限 · ' + selected.mode + '。当前 ACP 不支持会话内切换，请在新建时选择。',
            preset: launchOnly && selected.preset + ' · 首发后固定，请在新建会话时选择。',
            ...unavailable
        };
        buttons.harness.dataset.short = config.harness === 'claude' ? 'CC' : config.harness?.toUpperCase() || '';
        for (const [key, button] of Object.entries(buttons)) {
            const label = labels[key] + ' · ' + selected[key];
            const description = key === 'model' ? model?.provider :
                key === 'preset' ? '首发前可选' : key === 'mode' && mode?.description;
            const title = description ? label + ' · ' + description : label;
            setAvailability(button, editable ? reasons[key] : title + ' · 由 Codex 主代理管理，只读。', title);
            button.hidden = (key === 'mode' && !h) || (key === 'preset' && config.harness !== 'dsh');
            button.setAttribute('aria-label', label);
            button.setAttribute('aria-expanded', String(active === key));
            button.setAttribute('aria-controls', list.id);
            button.classList.toggle('blank', !h);
            button.replaceChildren(node('span', '', selected[key]));
            if (icons[key]) button.prepend(key === 'harness' && h ? harnessIcon(h.icon) : icon(icons[key]));
            if (editable && !(started && button.disabled)) {
                const chevron = icon(ChevronDown);
                chevron.dataset.lucide = 'chevron-down';
                button.append(chevron);
            }
        }
    }

    function dismiss(restore = false) {
        if (!active) return;
        const trigger = buttons[active];
        active = undefined;
        trigger.setAttribute('aria-expanded', 'false');
        if (restore) trigger.focus({ preventScroll: true });
        popup.inert = true;
        project(popup, false, () => popup.hidePopover());
    }

    function select(key, value) {
        const { config } = getSession();
        if (key !== active) return;
        dismiss(true);
        if (!canEdit() || buttons[key].disabled || config[key] === value) return;
        changed(key, value);
    }

    function show(key, focusList = false) {
        const trigger = buttons[key];
        if (!canEdit() || trigger.hidden || trigger.disabled) return;
        if (key === active) return dismiss(true);
        dismiss();
        active = key;
        trigger.setAttribute('aria-expanded', 'true');
        const { config } = getSession();
        list.setAttribute('aria-label', labels[key]);
        popup.querySelector('.picker-title span').textContent = key === 'mode' && config.harness === 'dsh' ?
            'DSH 启动权限 · 首发前可选' : labels[key];
        if (preview) popup.querySelector('#preset-note').hidden = key !== 'preset';
        popup.dataset.key = key;
        popup.dataset.harness = config.harness || '';
        const grouped = key === 'model' && config.harness === 'dsh';
        const groups = new Map();
        filter.hidden = !grouped;
        empty.hidden = true;
        list.style.minHeight = '';
        search.value = '';
        list.replaceChildren();
        for (const item of optionsFor(key, config)) {
            const row = node('button', 'setup-option dv-row dv-stack', '');
            row.type = 'button';
            row.setAttribute('role', 'option');
            row.setAttribute('aria-selected', String(item.value === config[key]));
            row.tabIndex = -1;
            if (item.icon) row.append(harnessIcon(item.icon));
            const caption = node('span', 'setup-option-copy', item.title);
            if (item.description) caption.append(node('small', '', item.description));
            const check = node('span', 'option-check', '');
            check.append(icon(Check));
            row.append(caption);
            if (item.code) row.append(node('span', 'level', item.code));
            row.append(check);
            row.onclick = () => select(key, item.value);
            if (!grouped) {
                list.append(row);
                continue;
            }
            const id = item.providerId || item.provider || 'DSH';
            const label = item.provider && item.provider.toLowerCase() !== id.toLowerCase() ? item.provider + ' · ' + id : item.provider || id;
            if (!groups.has(id)) {
                const group = node('div', 'provider-group', '');
                group.setAttribute('role', 'group');
                group.setAttribute('aria-label', label);
                const heading = node('div', 'provider-heading', label);
                heading.setAttribute('aria-hidden', 'true');
                heading.append(node('small', '', ''));
                group.append(heading);
                groups.set(id, group);
                list.append(group);
            }
            row.dataset.search = [label, item.title, item.value].join(' ').toLowerCase();
            row.title = item.title + ' · ' + label;
            groups.get(id).append(row);
        }
        if (grouped) search.oninput();
        const rect = trigger.getBoundingClientRect();
        const up = rect.top >= innerHeight - rect.bottom;
        const room = (up ? rect.top : innerHeight - rect.bottom) - (grouped ? 104 : key === 'preset' ? 82 : 64);
        popup.style.setProperty('--room', Math.max(62, room) + 'px');
        popup.style.top = up ? 'auto' : rect.bottom + 8 + 'px';
        popup.style.bottom = up ? innerHeight - rect.top + 12 + 'px' : 'auto';
        popup.style.transformOrigin = up ? 'bottom left' : 'top left';
        popup.inert = false;
        if (!popup.matches(':popover-open')) popup.showPopover({ source: trigger });
        // An upward-opening picker must keep the search field under the pointer.
        if (grouped) list.style.minHeight = list.offsetHeight + 'px';
        popup.style.left = Math.max(15, Math.min(rect.left, innerWidth - popup.offsetWidth - 12)) + 'px';
        project(popup, true);
        const target = list.querySelector('[aria-selected="true"]') || list.querySelector('[role="option"]');
        if (!target) return dismiss();
        list.scrollTop = target.offsetTop - (grouped ? 35 : 12);
        if (grouped) search.focus({ preventScroll: true });
        else if (focusList) target.focus({ preventScroll: true });
    }

    for (const [key, button] of Object.entries(buttons)) {
        button.onclick = event => show(key, event.detail === 0);
        button.onkeydown = event => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                show(key, true);
            }
        };
    }
    list.onkeydown = event => {
        const items = visibleOptions();
        const index = items.indexOf(document.activeElement);
        const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        if (!filter.hidden && next < 0) return search.focus();
        items[(next + items.length) % items.length].focus();
    };
    function outside(event) {
        if (active && !buttons[active].contains(event.target) && !popup.contains(event.target)) dismiss();
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', event => {
        if (event.isComposing) return;
        if (active && event.key === 'Tab') dismiss(true);
        if (active && event.key === 'Escape') {
            event.preventDefault();
            dismiss(true);
        }
    });
    window.addEventListener('resize', () => dismiss());
    return { render, dismiss, show };
}
