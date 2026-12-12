import { createIcons, ArrowUp, Check, ChevronDown, Eye, EyeOff, Folder, Network, PanelLeft,
    Pencil, Plus, Search, SlidersHorizontal, Square, TextCursorInput, Workflow, X } from 'lucide';
import { setupAppearance, setupMenus } from '../../../plugin/panel-motion.mjs';
import { renderMarkdown } from '../../../plugin/markdown.mjs';
import { describe, harnessName, icon, initialSettings, selectedModel, setupPicker } from './picker.mjs';
import { setAvailability, setupAvailability } from './availability.mjs';
import { examples, renderStats, renderSummary, setupUsage, updateSummary } from './turn-preview.mjs';

const $ = selector => document.querySelector(selector);
const prompt = $('#prompt');
const feed = $('#conversation');
const pane = $('.agent-pane');
const nav = $('#agents');
const narrow = matchMedia('(max-width: 680px)');
createIcons({
    icons: { ArrowUp, Check, ChevronDown, Eye, Folder, Network, PanelLeft, Pencil, Plus,
        Search, SlidersHorizontal, Square, TextCursorInput, Workflow, X },
    attrs: { class: 'ui-icon', width: 16, height: 16, 'stroke-width': 1.75, 'aria-hidden': 'true' }
});
setupAppearance();
setupAvailability();
const dismissDisplay = setupMenus();
const dismissUsage = setupUsage();
const ownerDirectory = __SIDEBAR_CWD__;

function blank() {
    return { origin: 'manual', name: '新会话', config: {}, text: '', turns: [],
        started: false, repo: ownerDirectory };
}

function sample(name, harness, model, effort, question, answer, stats, group = 'current') {
    const config = { harness, model, effort, ...initialSettings(harness) };
    return { ...blank(), name, config, started: true, group, turns: [{ config: { ...config }, question, answer, stats }] };
}

const comparison = sample('切换模型验收 · CoT', 'dsh', '["openai","gpt-6-astra"]', 'xhigh',
    '复核一下刚才的测试。第一条回复生成时从 Terra 切到 Luna，哪条消息用上了新配置？',
    '**第二条。** 第一条回复继续用 Terra，推理强度为「高」。第二条才切换到 Luna，推理强度为「最高」。' +
    '\n\n每条回复旁都保留了发送时的配置，可以随时回看。', examples.comparison);
comparison.turns[0].comparison = [['第一条', 'GPT-6.1 Terra · 高'], ['第二条', 'GPT-6 Luna · 最高']];
comparison.turns[0].disclosure = { streaming: false, open: true };

const assignment = sample('复核新会话入口', 'claude', 'Haiku', 'max',
    '检查新会话的首发流程，记录会话列表和工作目录的变化。',
    '首条消息发出前，草稿只保留在输入区，会话数不变。发送后，列表新增一条记录。\n\n' +
    '新会话沿用所属 Codex 会话的工作目录。手动指定的目录只对这次新建的会话生效。', examples.assignment);
assignment.origin = 'codex';

const conversations = [
    comparison,
    assignment,
    sample('长会话滚动回归', 'dsh', '["openai","gpt-6.1-terra"]', 'high', '切换会话后，应该看到哪一段内容？',
        '默认定位到最新消息。向上读取历史时，保持当前的阅读位置。', examples.history),
    sample('审查权限队列', 'claude', 'Sonnet', 'high', '梳理一下审批规则。',
        '每个会话维护独立的审批队列，保留工具提供的完整选项。', examples.permissions),
    sample('整理组件示例', 'agy', 'Gemini 4 Neon', 'medium', '记录一下选中态。',
        '选中行使用灰色背景和一条橙色高亮边。', examples.components),
    sample('离线报告验收', 'dsh', '["openai","gpt-6-luna"]', 'low', '检查小屏。',
        '图表与明细表可以分别横向滚动。', null, 'archive')
];
let draft = blank();
let session = draft;
let filter = 'current';
let preview = false;
const picker = setupPicker(() => session, canEdit, updateComposer);
const buttons = new WeakMap();

function canEdit() {
    return session.origin === 'manual' && session.group !== 'archive';
}

function node(tag, className, text = '') {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = text;
    return element;
}

function drawer(open) {
    $('.sidebar').classList.toggle('open', open);
    $('.sidebar').inert = narrow.matches && !open;
    $('.scrim').hidden = !open;
    $('.scrim').classList.toggle('open', open);
    $('#drawer').setAttribute('aria-expanded', String(open));
    if (open) $('#create').focus({ preventScroll: true });
}

function newSession() {
    $('#search').value = '';
    filter = 'current';
    choose(draft);
    nav.scrollTop = 0;
}

function status(item) {
    if (item.origin === 'codex') return 'Codex 主代理 · 只读';
    return item.busy ? '回复中' : item.group === 'archive' ? '已归档' : '已就绪';
}

function renderList() {
    const query = $('#search').value.trim().toLowerCase();
    const saved = conversations.filter(item => item.group === filter);
    $('#count').textContent = saved.length;
    $('#session-summary').textContent = '本地演示 · 不会调用模型';
    for (const button of document.querySelectorAll('[data-filter]')) {
        button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
    }
    const matches = saved.filter(item => item.name.toLowerCase().includes(query));
    const visible = new Set();
    let position = nav.firstElementChild;
    for (const item of matches) {
        let button = buttons.get(item);
        if (!button) {
            button = node('button', 'agent-row dv-row dv-stack');
            const copy = node('span', 'agent-copy');
            copy.append(node('span', 'agent-name'), node('span', 'agent-caption'));
            button.append(node('span', 'status-dot'), copy);
            button.onclick = () => choose(item);
            buttons.set(item, button);
        }
        button.firstElementChild.dataset.status = item.busy ? 'running' : 'completed';
        button.querySelector('.agent-name').textContent = item.name;
        const state = item.origin === 'codex' ? 'Codex 只读' : status(item);
        button.querySelector('.agent-caption').textContent =
            [harnessName(item.config), state, item.text && '草稿'].filter(Boolean).join(' · ');
        button.setAttribute('aria-current', String(session === item));
        if (position !== button) nav.insertBefore(button, position);
        position = button.nextElementSibling;
        visible.add(button);
    }
    for (const row of [...nav.children]) if (!visible.has(row)) row.remove();
    if (!matches.length) nav.append(node('p', 'empty-list', query ? '没有匹配的会话' : '暂无记录'));
}

function renderHeader() {
    $('.agent-header').hidden = !session.started;
    $('#agent-title').textContent = session.name;
    $('#agent-meta').textContent = harnessName(session.config);
    $('#agent-state').dataset.status = session.busy ? 'running' : 'completed';
    $('#state-label').textContent = status(session);
}

function message(role, label, text, config) {
    const row = node('div', 'timeline-row');
    const body = node('article', 'message ' + role);
    const title = node('div', 'message-label', label);
    if (config) {
        const settings = node('small', '', describe(config));
        const model = selectedModel(config);
        if (model?.provider) settings.title = model.title + ' · ' + model.provider;
        title.append(settings);
    }
    body.append(title);
    if (text) {
        const content = node('div', 'message-body markdown');
        content.append(renderMarkdown(text, event => event.preventDefault()));
        body.append(content);
    } else {
        const loading = node('div', 'streaming', '正在模拟回复…');
        const dot = node('span', 'status-dot');
        dot.dataset.status = 'running';
        loading.prepend(dot);
        body.append(loading);
    }
    row.append(body);
    return row;
}

function renderConversation() {
    renderStats(session);
    feed.hidden = !session.started;
    feed.replaceChildren();
    for (const turn of session.turns) {
        feed.append(message('user', session.origin === 'codex' ? 'Codex 主代理' : '你', turn.question));
        if (turn.comparison) {
            const canReplay = canEdit() && turn === session.turns.at(-1);
            feed.append(renderSummary(turn, turn === session.busy, canReplay ? replaySummary : null));
        }
        const reply = message('assistant', '子代理', turn.answer || turn.partial, turn.config);
        reply.hidden = !!turn.comparison && turn === session.busy;
        feed.append(reply);
    }
    feed.scrollTop = feed.scrollHeight;
}

function validDirectory() {
    return /^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+|\/)/i.test(session.repo.trim());
}

function renderDirectory() {
    const { started, isolated } = session;
    const path = session.repo.trim();
    const follows = path === ownerDirectory;
    const assigned = session.origin === 'codex';
    const name = path.split(/[\\/]/).filter(Boolean).at(-1) || path || '工作目录';
    const source = isolated ? '独立 worktree 的源仓库' : follows ? '所属 Codex 会话的工作目录' : '自定义工作目录';
    const title = source + ' · ' + path;
    const button = $('#worktree');
    button.querySelector('span').textContent = (isolated ? '独立 · ' : '') + (assigned ? path : name);
    button.querySelector('[data-lucide="chevron-down"]').toggleAttribute('hidden', started);
    button.setAttribute('aria-label', title);
    setAvailability(button, started && title + (assigned ? ' · 由 Codex 主代理管理，只读。' :
        ' · 会话已开始，如需更换目录，请新建会话。'), title);
    if (started) return;
    $('#follow-owner').hidden = follows;
    $('#repo').setAttribute('aria-invalid', String(!validDirectory()));
    $('#workspace-note').textContent = !validDirectory() ? '请输入完整的工作目录绝对路径。' : isolated ?
        '从所选仓库的当前提交创建独立分支和目录，不含未提交的改动。此预览不会创建文件。' :
        follows ? '沿用侧栏所属 Codex 会话的工作目录。' : '此目录仅用于本次新建的会话。';
}

function updateComposer() {
    const { config, started, busy, text } = session;
    $('#intro').hidden = started;
    renderDirectory();
    $('#example').hidden = started || !!text.trim();
    $('#cancel').hidden = !busy;
    $('#send').hidden = !!busy;
    const sendReason = !text.trim() ? (config.harness ? '请输入消息后再发送。' : '请输入消息并选择 Harness。') :
        !config.harness ? '请选择 Harness 后再发送。' :
        !validDirectory() ? '请先填写完整的工作目录绝对路径。' : '';
    setAvailability($('#send'), sendReason, '发送');
    setAvailability($('#preview-toggle'), !text.trim() && '输入消息后即可预览 Markdown。', preview ? '继续编辑' : 'Markdown 预览');
    const next = busy && ['model', 'effort', 'mode'].some(key => config[key] !== busy.config[key]);
    const hint = $('.feedback');
    hint.classList.toggle('highlight', !!next);
    hint.textContent = next ? '新设置从下一条消息生效' : !config.harness && text.trim() ? '请选择 Harness' : '';
    if (started) renderHeader();
    renderList();
}

function resizeInput() {
    prompt.style.height = 'auto';
    prompt.style.height = prompt.scrollHeight + 'px';
}

function layoutTools() {
    const bar = $('.underbar');
    const footer = $('.composer-footer');
    const assigned = $('#assigned-tools');
    if (!assigned.hidden) {
        if (footer.parentElement !== assigned) assigned.append(footer, bar);
        return;
    }
    if (footer.parentElement === assigned) {
        $('#composer').append(footer);
        $('#composer').after(bar);
    }
    if (!session.started && pane.clientWidth <= 505) {
        if (bar.parentElement !== footer) footer.insertBefore(bar, $('.composer-actions'));
    } else if (bar.parentElement === footer) {
        $('#composer').after(bar);
    }
    if (!preview) resizeInput();
}

function showPreview(show) {
    preview = show;
    $('#preview-toggle').setAttribute('aria-pressed', String(show));
    $('#preview-toggle').replaceChildren(icon(show ? EyeOff : Eye));
    const label = show ? '继续编辑' : 'Markdown 预览';
    if (!$('#preview-toggle').disabled) $('#preview-toggle').title = label;
    $('#preview-toggle').setAttribute('aria-label', label);
    prompt.hidden = show;
    $('#prompt-preview').hidden = !show;
    $('#prompt-preview').replaceChildren();
    if (show) $('#prompt-preview').append(renderMarkdown(session.text, event => event.preventDefault()));
    else resizeInput();
}

function choose(item) {
    picker.dismiss();
    dismissDisplay();
    dismissUsage();
    drawer(false);
    session = item;
    pane.dataset.draft = String(!item.started);
    $('.launch').hidden = !canEdit();
    $('#assigned-tools').hidden = item.origin !== 'codex';
    $('.composer-actions').hidden = !canEdit();
    $('.keys').hidden = !canEdit();
    $('#closed-hint').hidden = item.group !== 'archive';
    $('#edit-title').hidden = !canEdit();
    $('#worktree-settings').hidden = true;
    $('#worktree').setAttribute('aria-expanded', 'false');
    $('#isolated').checked = !!item.isolated;
    $('#repo').value = item.repo;
    prompt.rows = item.started ? 2 : 3;
    prompt.placeholder = item.started ? '发送后续指令…' : '输入任务或问题…';
    prompt.value = item.text;
    layoutTools();
    picker.render();
    renderHeader();
    renderConversation();
    updateComposer();
    showPreview(false);
    if (!item.started) prompt.focus({ preventScroll: true });
    feed.scrollTop = feed.scrollHeight;
}

function updateReplay(turn) {
    const playing = turn === session.busy;
    const row = feed.querySelector('.thought-row');
    updateSummary(row, turn, playing);
    row.nextElementSibling.hidden = playing;
    renderStats(session);
    updateComposer();
}

function replaySummary() {
    const item = session;
    const turn = item.turns.at(-1);
    if (!canEdit() || item.busy || !turn.comparison) return;
    item.busy = turn;
    turn.disclosure = null;
    item.timer = setTimeout(() => finish(item), turn.stats.seconds * 1000);
    updateReplay(turn);
}

function finish(item, cancelled = false) {
    if (!item.busy) return;
    clearTimeout(item.timer);
    clearTimeout(item.firstToken);
    const turn = item.busy;
    if (!turn.comparison) {
        turn.answer = cancelled ? '已停止本轮回复。' :
            '已收到这条消息。' + (turn.question === example ? '我会先检查新建入口，再验证发送前后的设置变化。' :
                '这是本地模拟回复，没有向模型发送内容。');
    }
    item.busy = null;
    if (item === session) {
        if (turn.comparison) return updateReplay(turn);
        renderConversation();
        updateComposer();
    } else renderList();
}

function send(event) {
    event.preventDefault();
    if (!canEdit() || session.busy || !session.text.trim() || !validDirectory()) return;
    if (!session.config.harness) return picker.show('harness', true);
    picker.dismiss();
    const item = session;
    const wasDraft = !item.started;
    const top = $('#composer').getBoundingClientRect().top;
    const turn = { config: { ...item.config }, question: item.text.trim() };
    if (wasDraft) {
        item.repo = item.repo.trim();
        item.started = true;
        item.group = 'current';
        item.name = Array.from(turn.question.split('\n')[0]).slice(0, 24).join('');
        conversations.unshift(item);
        draft = blank();
        filter = 'current';
        $('#search').value = '';
    }
    item.turns.push(turn);
    item.busy = turn;
    item.text = '';
    item.firstToken = setTimeout(() => {
        turn.partial = '已收到这条消息。';
        turn.stats = examples.reply;
        if (item === session) renderConversation();
    }, examples.reply.seconds * 1000);
    item.timer = setTimeout(() => finish(item), 5800);
    choose(item);
    if (wasDraft && document.body.dataset.dvMotion !== 'reduced') {
        const shift = top - $('#composer').getBoundingClientRect().top;
        $('.launch').animate([{ transform: 'translateY(' + shift + 'px)' }, { transform: 'none' }],
            { duration: 280, easing: 'cubic-bezier(.2,0,.2,1)' });
    }
    prompt.focus({ preventScroll: true });
}

function rename() {
    if (!canEdit()) return;
    const field = node('input', '');
    field.id = 'title-field';
    field.value = session.name;
    field.maxLength = 80;
    field.setAttribute('aria-label', '会话名称');
    const title = $('#agent-title');
    const item = session;
    title.hidden = true;
    title.after(field);
    field.select();
    field.onkeydown = event => {
        if (event.isComposing) return;
        if (event.key === 'Escape') field.value = item.name;
        if (event.key === 'Enter' || event.key === 'Escape') field.blur();
    };
    field.onblur = () => {
        item.name = field.value.trim() || item.name;
        field.remove();
        title.hidden = false;
        renderHeader();
        renderList();
    };
}

const example = '帮我检查新建会话的交互流程。';
$('#example').onclick = () => {
    if (!canEdit() || session.started) return;
    session.text = prompt.value = example;
    updateComposer();
    resizeInput();
    prompt.focus();
};
prompt.oninput = () => {
    if (!canEdit()) return;
    session.text = prompt.value;
    resizeInput();
    updateComposer();
};
prompt.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) send(event);
};
$('#composer').onsubmit = send;
$('#cancel').onclick = () => canEdit() && finish(session, true);
$('#edit-title').onclick = rename;
$('#preview-toggle').onclick = () => {
    if (!canEdit()) return;
    showPreview(!preview);
    if (!preview) prompt.focus();
};
$('#worktree').onclick = () => {
    if (!canEdit() || session.started) return;
    const fields = $('#worktree-settings');
    fields.hidden = !fields.hidden;
    $('#worktree').setAttribute('aria-expanded', String(!fields.hidden));
    if (!fields.hidden) {
        fields.scrollIntoView({ block: 'nearest' });
        $('#repo').select();
    }
};
$('#isolated').onchange = event => {
    if (!canEdit() || session.started) return;
    session.isolated = event.target.checked;
    updateComposer();
};
$('#repo').oninput = event => {
    if (!canEdit() || session.started) return;
    session.repo = event.target.value;
    updateComposer();
};
$('#follow-owner').onclick = () => {
    if (!canEdit() || session.started) return;
    session.repo = $('#repo').value = ownerDirectory;
    updateComposer();
    $('#repo').select();
};
$('#repo').onkeydown = event => {
    if (event.isComposing || !['Escape', 'Enter'].includes(event.key)) return;
    if (event.key === 'Enter' && !validDirectory()) return;
    $('#worktree').click();
    prompt.focus();
};
$('#create').onclick = $('#quick-new').onclick = newSession;
$('#search').oninput = renderList;
$('#drawer').onclick = () => drawer(!$('.sidebar').classList.contains('open'));
$('.scrim').onclick = () => drawer(false);
narrow.addEventListener('change', () => drawer(false));
new ResizeObserver(layoutTools).observe(pane);
document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && $('.sidebar').classList.contains('open')) drawer(false);
});
for (const button of document.querySelectorAll('[data-filter]')) {
    button.onclick = () => {
        filter = button.dataset.filter;
        renderList();
    };
}
newSession();
