import { project, setupAppearance } from './panel-motion.mjs';
import { App } from '@modelcontextprotocol/ext-apps';
import { projectEvents, groupConsecutiveTools, thoughtOpenState, toolPreview, states, usageSummary, recoveryMessage } from './panel-view.mjs';
import { renderMarkdown } from './markdown.mjs';
import { linkTarget } from './link-target.mjs';
import { tokenComposition, cacheHitRate } from './usage.mjs';
import { panelSyncArgs, readPanelUpdate, mergePanelState, prependPanelHistory, appendPanelHistory, pollDelay, createPanelCache } from './panel-state.mjs';
import { createIcons, Paperclip, Brain, Eye, Folder, Square, ArrowUp, Check, ChevronDown, Plus, RefreshCw, Pencil, Terminal, FileSearch, CircleCheck, X, Pin, Copy, PanelLeft, Search, Ellipsis, Download, Archive, SlidersHorizontal, MessagesSquare, ChartNoAxesColumn, Activity, Network, Workflow } from 'lucide';
import { createComposer, harnessLabel, turnLabel } from './composer.mjs';
import { setupPanelActions } from './panel-actions.mjs';
import { createTimelineWindow } from './timeline-window.mjs';
import { setupAttachments, measuredImages } from './panel-attachments.mjs';

// Import only used control icons; the header uses the original Agent Dock brand asset.
createIcons({ icons: { Paperclip, Eye, Folder, Square, ArrowUp, Check, ChevronDown, Plus, RefreshCw, CircleCheck, X, Pin, Copy, PanelLeft, Search, Ellipsis, Download, Archive, Pencil, SlidersHorizontal, MessagesSquare, ChartNoAxesColumn, Activity, Network, Workflow }, attrs: { class: 'ui-icon', width: 16, height: 16, 'stroke-width': 1.75, 'aria-hidden': 'true', focusable: 'false' } });

const embedded = window.parent !== window;
// A full-height panel scrolls internally. Measuring its intrinsic document height
// during history changes can grow the host iframe and add a second scrollbar.
const app = embedded ? new App({ name: 'agent-dock-panel', version: '1.0.0' }, {}, { autoResize: false }) : null;
const token = location.hash.slice(1) || sessionStorage.getItem('probe-token');
if (token && !embedded) {
    sessionStorage.setItem('probe-token', token);
    history.replaceState(null, '', location.pathname);
}
let selected;
let drafting = false;
let agents = [];
let state;
let filter = 'current';
let generation = 0;
let refreshing;
let pendingRefresh = false;
let selectionSync = true;
const panelCache = createPanelCache();
let actionPending = false;
let rendered = '';
let previewing = false;
let currentView = 'conversation';
let listRevision;
let pollTimer;
let failures = 0;
let pageActive = true;
let connectionReady = !app;
let loadingHistory;
let selectionLifetime = new AbortController();
let inlineSize;
const viewKeys = {};
const listScroll = { current: 0, archive: 0, prepared: 0 };
let usageState;
let messageTimer;
let recoveryNoticeAfter;
let timeline;
let timelineAgent;
let readingState;
const jumpLatest = document.querySelector('#jump-latest');
const disclosures = new Map();
const detailPages = new Map();
const drafts = new Map();
const promptField = document.querySelector('#prompt');
setupAppearance();
const panelActions = setupPanelActions({ invoke, performAction, current: () => state, locate, showMessage });
const composer = createComposer({ invoke, performAction, update: updateComposer, showError });
let uploadsSupported = false;
let attachmentHistory = false;
const attachments = setupAttachments({ invoke, update: updateComposer, showError });
let hit;
let targetKey;

function dismissMessage() {
    clearTimeout(messageTimer);
    document.querySelector('#status-message').hidden = true;
    document.querySelector('#status-message-text').textContent = '';
}
function showMessage(text) {
    dismissMessage();
    document.querySelector('#status-message').hidden = false;
    document.querySelector('#status-message-text').textContent = text;
    messageTimer = setTimeout(dismissMessage, 4000);
}
document.querySelector('#dismiss-message').onclick = dismissMessage;

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className === 'secondary' ? 'secondary dv-button dv-stack' : className;
    if (text !== undefined) node.textContent = text;
    return node;
}
function showError(message = '', scope = 'action') {
    const target = document.querySelector('#error');
    target.textContent = message;
    target.hidden = !message;
    target.dataset.scope = scope;
}
function markdownBody(className, text) {
    const body = element('div', `${className} markdown`);
    body.append(renderMarkdown(text, openMarkdownLink));
    return body;
}
// Sandboxed MCP Apps cannot open normal target=_blank links themselves.
// Delegate user-activated links to the host; never open links during rendering.
async function openMarkdownLink(event) {
    const link = event.target.closest?.('.markdown a[href]');
    if (!link || !app || (event.type === 'auxclick' && event.button !== 1)) return;
    event.preventDefault();
    event.stopPropagation();
    const url = link.href;
    if (!linkTarget(url)) return;
    try {
        const result = await app.openLink({ url }, { timeout: 5000 });
        if (result.isError) throw new Error('宿主未允许打开此链接');
        // Some hosts acknowledge file URLs without opening an editor. Keep the
        // actual destination visible instead of claiming the file was opened.
        if (url.startsWith('file:')) showError(`已请求宿主打开本地文件。若未打开，可复制路径：${decodeURI(new URL(url).pathname).replace(/^\/([A-Za-z]:)/, '$1')}${new URL(url).hash}`, 'link-info');
        else showError();
    } catch (error) {
        showError(`链接未打开：${error.message}。可复制地址：${url}`);
    }
}

function disclosureSummary(text, leadingIcon) {
    const summary = element('summary');
    if (leadingIcon) {
        const leading = element('i');
        leading.dataset.lucide = leadingIcon;
        summary.append(leading);
    }
    const icon = element('i');
    icon.dataset.lucide = 'chevron-down';
    icon.dataset.disclosure = 'true';
    const label = element('span', 'disclosure-label', text);
    summary.title = text;
    summary.append(label, icon);
    return summary;
}
function lazyDetails(details, renderBody) {
    // Restoring a disclosure after virtual scrolling is not a user activation.
    details.firstElementChild.addEventListener('click', function revealDetails() {
        details.classList.toggle('revealing', !details.open);
    });
    function mountBody() {
        if (!details.open || details.dataset.mounted) return;
        details.dataset.mounted = 'true';
        details.append(renderBody());
        renderTimelineIcons(details);
    }
    details.addEventListener('toggle', mountBody);
    mountBody();
    return details;
}
function renderTimelineIcons(root) {
    createIcons({ icons: { Brain, ChevronDown, Pencil, Terminal, FileSearch, Copy }, root, attrs: { class: 'ui-icon', width: 16, height: 16, 'aria-hidden': 'true', focusable: 'false' } });
}
async function fullText(id, ref) {
    const parts = [];
    let offset = 0;
    do {
        const page = await invoke('panel_detail', { id, seq: ref.seq, source: ref.source, offset }, selectionLifetime.signal);
        parts.push(page.text);
        offset = page.next;
    } while (offset !== null);
    return parts.join('');
}
async function messageText(id, item) {
    let text = item.text;
    for (const ref of (item.refs || []).toReversed()) {
        const original = await fullText(id, ref);
        text = ref.end ? text.slice(0, ref.end - ref.size) + original + text.slice(ref.end) : original;
    }
    return text;
}
function renderPagedText(id, ref, preview = '') {
    const key = `${id}:${ref.seq}:${ref.source}`;
    let entry = detailPages.get(key);
    if (!entry) {
        entry = { offsets: [0], index: 0 };
        if (detailPages.size >= 12) detailPages.delete(detailPages.keys().next().value);
        detailPages.set(key, entry);
    }
    const wrapper = element('div', 'paged-detail');
    const content = element('pre', '', preview);
    const controls = element('div', 'detail-paging');
    const previous = element('button', 'secondary', '上一段');
    const next = element('button', 'secondary', '下一段');
    const retry = element('button', 'secondary', '重试');
    const status = element('span', 'detail-page-status');
    status.setAttribute('role', 'status');
    controls.append(previous, status, next, retry, panelActions.copyButton(() => content.textContent, '复制本段'));
    if (ref.source !== 'event') controls.append(panelActions.copyButton(() => fullText(id, ref), '复制完整原文'));
    wrapper.append(content, controls);
    function draw() {
        const page = entry.page;
        if (page) content.textContent = page.text;
        status.textContent = entry.pending ? '正在读取原文…' : entry.error || (page ? `第 ${entry.index + 1} 段 · ${(page.offset + page.text.length).toLocaleString()} / ${page.length.toLocaleString()} 字符` : '');
        previous.disabled = Boolean(entry.pending) || entry.index === 0;
        next.disabled = Boolean(entry.pending) || page?.next == null;
        retry.hidden = !entry.error;
    }
    function load(offset, index) {
        if (!entry.pending) {
            entry.error = '';
            entry.retry = { offset, index };
            entry.pending = invoke('panel_detail', { id, seq: ref.seq, source: ref.source, offset }, selectionLifetime.signal).then((page) => {
                entry.page = page;
                entry.index = index;
                entry.offsets[index] = offset;
            }).catch((error) => { entry.error = error.message; }).finally(() => { entry.pending = undefined; });
        }
        draw();
        void entry.pending.then(draw);
    }
    previous.onclick = () => load(entry.offsets[entry.index - 1], entry.index - 1);
    next.onclick = () => load(entry.page.next, entry.index + 1);
    retry.onclick = () => load(entry.retry.offset, entry.retry.index);
    if (!entry.page && !entry.error) load(0, 0);
    else {
        draw();
        if (entry.pending) void entry.pending.then(draw);
    }
    return wrapper;
}
function renderTool(item, id) {
    const details = element('details', 'tool');
    details.dataset.id = item.id;
    details.dataset.status = item.status;
    details.open = disclosures.get(item.id)?.open === true;
    const editing = ['edit', 'delete', 'move'].includes(item.kind);
    const verb = editing ? '编辑' : item.kind === 'read' || item.kind === 'search' ? '读取' : '运行';
    const status = item.status === 'completed' ? `已${verb}` : item.status === 'failed' ? `${verb}失败` : `正在${verb}`;
    details.append(disclosureSummary(`${status} ${item.title || item.name || '工具调用'}`, editing ? 'pencil' : verb === '读取' ? 'file-search' : 'terminal'));
    return lazyDetails(details, function toolBody() {
        const output = toolPreview(item);
        if (output.ref) return renderPagedText(id, output.ref, output.text);
        const body = element('div', 'tool-body');
        if (output.text) body.append(panelActions.copyButton(() => output.text, '复制工具输出'));
        body.append(element('pre', '', output.text || (item.status === 'completed' ? '已完成，未返回文本输出' : item.status === 'failed' ? '工具执行失败，未返回文本输出' : '等待工具输出…')));
        return body;
    });
}
async function invoke(name, args = {}, signal) {
    if (name.startsWith('agent_')) {
        args = { ...args, action: name.slice(6) };
        name = 'panel_action';
    }
    const panelRead = ['panel_sync', 'panel_detail', 'panel_search'].includes(name);
    if (app) {
        if (!connectionReady) throw new Error('面板尚未连接');
        const result = await app.callServerTool({ name, arguments: args }, { timeout: panelRead ? 15000 : 125000, signal });
        if (result.isError) throw new Error(result.content?.[0]?.text || '工具调用失败');
        return result.structuredContent || JSON.parse(result.content[0].text);
    }
    const timeout = panelRead ? AbortSignal.timeout(15000) : undefined;
    const response = await fetch('/tool', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ name, arguments: args }), signal: signal && timeout ? AbortSignal.any([signal, timeout]) : signal || timeout });
    const result = await response.json().catch(error => {
        if (signal?.aborted || error?.name === 'AbortError') throw error;
        if (response.ok && name === 'panel_upload') throw new Error('UPLOAD_RECEIPT_INTERRUPTED');
        throw error;
    });
    if (!response.ok) throw new Error(result.error || '连接失败');
    return result;
}

function visibleAgents() {
    return agents.filter(agent => {
        if (filter === 'prepared') return agent.status === 'closed' && agent.preparation;
        if (filter === 'archive') return agent.status === 'closed' && !agent.preparation;
        return agent.status !== 'closed';
    }).reverse().sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
}
function renderList() {
    const nav = document.querySelector('#agents');
    const query = document.querySelector('#search').value.trim().toLowerCase();
    const matches = visibleAgents().filter(agent => agent.name.toLowerCase().includes(query));
    const key = JSON.stringify([filter, agents.length, ...matches.map(agent => [
        agent.id, agent.name, agent.status, agent.provider, agent.origin, agent.pinned, drafts.has(agent.id), selected === agent.id
    ])]);
    if (nav.dataset.key === key) return;
    nav.dataset.key = key;
    const scrollTop = nav.scrollTop;
    // Retain the buttons themselves: recreating them resets keyboard focus and
    // replays selection effects every time a session or draft changes.
    const rows = new Map(Array.from(nav.querySelectorAll('.agent-row'), row => [row.dataset.id, row]));
    nav.querySelector('.empty-list')?.remove();
    let position = nav.firstElementChild;
    for (const agent of matches) {
        const id = agent.id;
        let button = rows.get(id);
        if (!button) {
            button = element('button', 'agent-row dv-row dv-stack');
            button.dataset.id = id;
            const dot = element('span', 'status-dot');
            dot.setAttribute('aria-hidden', 'true');
            const copy = element('span', 'agent-copy');
            copy.append(element('span', 'agent-name'), element('span', 'agent-caption'));
            button.append(dot, copy);
            button.onclick = function selectAgent() {
                panelActions.closeDrawer();
                if (selected === id) return;
                selectSession(id);
                renderList();
                void refresh();
            };
        }
        rows.delete(id);
        const status = states[agent.status] || agent.status;
        button.setAttribute('aria-current', String(selected === id));
        button.setAttribute('aria-label', agent.name);
        button.setAttribute('aria-description', status);
        button.title = `${agent.name} · ${status}`;
        button.querySelector('.status-dot').dataset.status = agent.status;
        button.querySelector('.agent-name').textContent = agent.name;
        const caption = [agent.pinned && '已置顶', harnessLabel(agent.provider), agent.origin === 'codex' ? 'Codex 只读' : status, drafts.has(id) && '草稿'];
        button.querySelector('.agent-caption').textContent = caption.filter(Boolean).join(' · ');
        if (position !== button) nav.insertBefore(button, position);
        position = button.nextElementSibling;
    }
    for (const stale of rows.values()) stale.remove();
    if (!matches.length) nav.append(element('p', 'empty-list', query ? '没有匹配的会话' : emptyTitle()));
    nav.scrollTop = scrollTop;
}
function emptyTitle() {
    return filter === 'archive' ? '暂无归档会话' : filter === 'prepared' ? '暂无准备记录' : '暂无会话';
}
function showWelcome() {
    const welcome = document.querySelector('#welcome');
    const title = document.querySelector('#welcome-title');
    const changed = welcome.hidden || title.textContent !== emptyTitle();
    welcome.hidden = false;
    if (changed) title.textContent = emptyTitle();
    document.querySelector('#welcome-note').textContent = filter === 'archive' ? '归档后可在这里查看完整对话和工具记录。'
        : filter === 'prepared' ? '已关闭的准备会话会保留在这里。' : '新建子代理，选择模型后即可发送任务。';
    const other = document.querySelector('#switch-filter');
    other.hidden = filter === 'current' && !agents.some(agent => agent.status === 'closed' && !agent.preparation);
    other.querySelector('span').textContent = filter === 'current' ? '查看归档' : '返回会话';
    if (changed) project(title, true);
}
function selectSession(id, newDraft = false) {
    drafting = newDraft;
    composer.dismiss();
    if (drafting) showError();
    selectionLifetime.abort();
    selectionLifetime = new AbortController();
    panelActions.reset();
    hit = undefined;
    panelCache.remember(state);
    refreshing?.controller.abort();
    loadingHistory?.controller.abort();
    loadingHistory = undefined;
    pendingRefresh = false;
    selected = id;
    generation++;
    selectionSync = true;
    state = panelCache.get(id);
    usageState = undefined;
    const known = agents.find(agent => agent.id === id);
    if (state && (['running', 'starting', 'configuring', 'blocked', 'cancelling'].includes(known?.status) || known?.cursor !== state.cursor || known?.status !== state.status)) state = undefined;
    recoveryNoticeAfter = undefined;
    dismissMessage();
    clearDetail();
    rendered = '';
    promptField.value = drafts.get(id) || '';
    document.querySelector('#welcome').hidden = true;
    const header = document.querySelector('.agent-header');
    header.style.removeProperty('--dv-reveal');
    header.classList.toggle('syncing', Boolean(id && !state));
    header.classList.remove('arrive');
    previewing = false;
    updatePreview();
    if (state) renderSelectedAgent();
    updateComposer();
}
function clearDetail() {
    timeline?.dispose();
    timeline = undefined;
    timelineAgent = undefined;
    readingState = undefined;
    jumpLatest.hidden = true;
    document.querySelector('#state-label').textContent = '';
    disclosures.clear();
    detailPages.clear();
    if (document.querySelector('#error').dataset.scope === 'session') showError();
    document.querySelector('#agent-title').title = '';
    document.querySelector('#agent-title').textContent = '正在加载会话…';
    document.querySelector('#agent-state').removeAttribute('data-status');
    document.querySelector('#agent-meta').textContent = '';
    document.querySelector('#agent-state').hidden = true;
    document.querySelector('#permissions').hidden = true;
    for (const id of ['conversation', 'usage', 'diagnostics']) document.getElementById(id).replaceChildren();
    for (const view of Object.keys(viewKeys)) delete viewKeys[view];
}
function renderHistoryControl(older) {
    const control = element('div', 'history-control');
    const button = element('button', 'secondary', loadingHistory ? '正在加载…' : older ? '加载更早的记录' : '加载后续记录');
    button.disabled = loadingHistory;
    button.dataset.direction = older ? 'older' : 'newer';
    button.onclick = () => loadHistory(!older);
    control.append(button);
    return control;
}
function renderConversationRow(item, id) {
    let row;
    if (item.type === 'thought') {
        const details = element('details', 'thought');
        details.dataset.id = item.id;
        const previous = disclosures.get(item.id);
        const collapse = previous?.streaming && previous.open && !item.streaming && document.body.dataset.dvMotion !== 'reduced';
        details.open = collapse || thoughtOpenState(item.streaming, previous);
        details.dataset.streaming = String(Boolean(item.streaming));
        const label = item.unavailable ? `思考 · ${item.tokens} tokens · 上游未返回片段` : item.streaming ? '思考中' : '思考过程';
        details.append(disclosureSummary(label, 'brain'));
        row = lazyDetails(details, function thoughtBody() {
            const body = markdownBody('thought-body', item.unavailable ? '代理返回了思考 token 用量，但本轮 ACP 事件中没有思考文本。这里仅展示上游实际返回的内容。' : item.text);
            if (item.text) body.prepend(panelActions.copyButton(() => messageText(id, item), '复制思考内容'));
            return body;
        });
        // The virtual timeline replaces the streaming row at settlement.
        // Paint its previous open size once so the same CSS transition runs.
        if (collapse) requestAnimationFrame(() => {
            if (!details.isConnected) return;
            details.getBoundingClientRect();
            details.open = false;
        });
    } else if (item.type === 'tool') {
        row = renderTool(item, id);
    } else if (item.type === 'tool-group') {
        const details = element('details', 'tool-group');
        details.dataset.id = item.id;
        details.open = disclosures.get(item.id)?.open === true;
        const completed = item.children.filter((tool) => tool.status === 'completed').length;
        const failed = item.children.filter((tool) => tool.status === 'failed').length;
        const running = item.children.length - completed - failed;
        const counts = [`工具调用 · ${item.children.length} 项`, running && `${running} 执行中`, failed && `${failed} 失败`, completed && `${completed} 已完成`].filter(Boolean);
        details.dataset.status = failed ? 'failed' : running ? 'in_progress' : 'completed';
        details.append(disclosureSummary(counts.join(' · '), item.children.some((tool) => tool.kind === 'edit') ? 'pencil' : 'terminal'));
        row = lazyDetails(details, function groupBody() {
            const children = element('div', 'tool-group-items');
            for (const tool of item.children) children.append(renderTool(tool, id));
            return children;
        });
    } else if (item.type === 'end') {
        const usage = item.usage?.totalTokens ? ` · ${item.usage.totalTokens.toLocaleString()} tokens` : '';
        row = element('div', 'turn-end', item.text + usage);
    } else if (item.type === 'history') {
        row = renderHistoryControl(item.older);
    } else if (item.type === 'empty') {
        row = element('div', 'empty');
        if (item.older) row.append(element('span', '', '本页没有对话内容，向上滚动或点击上方按钮查看更早的记录。'));
        else row.append(element('strong', '', item.closed ? '会话已关闭' : '子代理已就绪'), element('span', '', item.closed ? '此会话没有对话记录。' : state?.origin === 'codex' ? '等待 Codex 主代理发送任务。' : '在下方发送任务，执行进度会显示在这里。'));
    } else {
        const message = element('div', `message ${item.type}`);
        message.append(element('div', 'message-label', item.type === 'user' ? '任务指令' : item.type === 'assistant' ? '子代理' : '执行提示'), ['user', 'assistant'].includes(item.type) ? markdownBody('message-body', item.text) : element('div', 'message-body', item.text));
        for (const file of item.attachments || []) {
            message.append(attachments.sentFile(file, id, item.seq, attachmentHistory));
        }
        if (item.type === 'assistant' && item.settings) {
            const setting = element('small', '', turnLabel(state?.provider, item.settings));
            setting.title = [setting.textContent, item.settings.providerName || item.settings.modelProvider].filter(Boolean).join(' · ');
            message.firstChild.append(setting);
        }
        message.firstChild.append(panelActions.copyButton(() => messageText(id, item), '复制消息'));
        row = message;
    }
    const wrapper = element('div');
    if (item.hit) wrapper.append(element('div', 'matched-text', item.hit));
    wrapper.append(row);
    for (const ref of item.refs || []) {
        const original = element('details', 'original');
        original.append(disclosureSummary('查看完整原文 · ' + ref.length.toLocaleString() + ' 字符'));
        wrapper.append(lazyDetails(original, () => renderPagedText(id, ref)));
    }
    renderTimelineIcons(wrapper);
    return wrapper;
}
function rememberDisclosures(row, merged) {
    const first = row.querySelector('details[data-id]');
    for (const node of row.querySelectorAll('details[data-id]')) {
        const saved = { open: node.open, streaming: node.dataset.streaming === 'true' };
        disclosures.set(node.dataset.id, saved);
        if (merged && node === first) disclosures.set(merged.id, saved);
    }
}
function updateJumpButton() {
    jumpLatest.hidden = !readingState || currentView !== 'conversation';
    jumpLatest.textContent = readingState && state.cursor > readingState.readerEnd ? '有更新 · 回到最新' : '回到最新';
}
function followConversation(following) {
    // Keep live metadata and approvals in state. Only the timeline the reader
    // is inspecting stays put while a new tail or a backlog reset arrives.
    if (!following) {
        if (!Number.isInteger(state?.startCursor)) return;
        const { id, cursor, startCursor, events } = state;
        readingState = { id, cursor, readerEnd: cursor, startCursor, events, historyWindow: state.historyWindow };
    } else if (readingState) {
        loadingHistory?.controller.abort();
        loadingHistory = undefined;
        if (readingState.cursor === state.cursor && readingState.startCursor < state.startCursor) {
            state = { ...state, startCursor: readingState.startCursor, events: readingState.events };
            rendered = detailKey(state);
        }
        readingState = undefined;
        hit = undefined;
        delete viewKeys.conversation;
        renderActiveView();
    }
    updateJumpButton();
}
function requestOlder() {
    if ((readingState ?? state)?.startCursor > 0) void loadHistory();
}
jumpLatest.onclick = function returnToLatest() {
    timeline?.jumpToLatest();
};
function renderConversation(agent, prepending = false) {
    if (!timeline || timelineAgent !== agent.id) {
        timeline?.dispose();
        timelineAgent = agent.id;
        const id = agent.id;
        timeline = createTimelineWindow(document.querySelector('#conversation'), (row) => renderConversationRow(row, id), rememberDisclosures, {
            onOlder: requestOlder,
            onNewer() {
                if (!readingState || readingState.cursor >= readingState.readerEnd) return false;
                void loadHistory(true);
                return true;
            },
            onFollow: followConversation
        });
    }
    const items = groupConsecutiveTools(projectEvents(agent.events, agent)).map((item, index) => ({ ...item, key: `${item.type}:${item.id ?? index}` }));
    if (!items.length) items.push({ type: 'empty', key: 'empty', closed: agent.status === 'closed', older: agent.startCursor > 0 });
    if (agent.startCursor > 0) items.unshift({ type: 'history', key: 'history', older: true });
    else if (agent.startCursor === undefined && agent.hasMore) items.push({ type: 'history', key: 'history', older: false });
    if (agent.cursor < agent.readerEnd) items.push({ type: 'history', key: 'newer', older: false });
    if (hit) {
        const target = items.find(row => row.key === targetKey || row.lastSeq === hit.seq
            || row.children?.some(tool => tool.lastSeq === hit.seq) || row.id === 'user-' + hit.seq || row.id === 'error-' + hit.seq);
        if (target) {
            // Plain messages already display the match. Supply an excerpt for
            // collapsed tools, thought blocks and truncated originals.
            if (!target.text?.includes(hit.excerpt) || target.type === 'thought' || target.text.length > 1200) target.hit = hit.excerpt;
            targetKey = target.key;
        }
    }
    timeline.update(items, prepending);
}
async function locate(match, signal) {
    const { id } = state;
    const args = { id, recent: true, compact: true, stable: true, revision: listRevision };
    const [page, next] = await Promise.all([
        invoke('panel_sync', { ...args, before: match.seq }, signal),
        !match.tool && match.seq < state.cursor ? invoke('panel_sync', { ...args, from: match.seq }, signal) : undefined
    ]);
    if (signal.aborted || id !== selected) return;
    if (page.agent?.cursor !== match.seq) throw new Error('记录已变更，请重新查找');
    loadingHistory?.controller.abort();
    loadingHistory = undefined;
    document.querySelector('[data-view="conversation"]').click();
    timeline.pause();
    hit = match;
    targetKey = undefined;
    readingState = { ...page.agent, readerEnd: Math.max(state.cursor, match.seq), historyWindow: true };
    // Resolve the target before adjacent assistant chunks or tools merge.
    const rows = groupConsecutiveTools(projectEvents(page.agent.events, { ...page.agent, hasMore: true }));
    const row = rows.find(item => item.lastSeq === match.seq || item.children?.some(tool => tool.lastSeq === match.seq)
        || item.id === 'user-' + match.seq || item.id === 'error-' + match.seq);
    if (row) targetKey = row.type + ':' + row.id;
    if (next?.agent && row) readingState = appendPanelHistory(readingState, next.agent);
    delete viewKeys.conversation;
    renderActiveView();
    timeline.locate(targetKey);
}
async function loadHistory(newer = false) {
    if (loadingHistory || !state || selectionSync) return;
    const { id, startCursor, cursor } = readingState ?? state;
    if (!newer && startCursor === 0) return;
    const version = generation;
    const request = { controller: new AbortController() };
    loadingHistory = request;
    const button = document.querySelector(newer ? '[data-direction="newer"]' : '[data-direction="older"]');
    if (button) { button.disabled = true; button.textContent = '正在加载…'; }
    try {
        if (startCursor === undefined) {
            await refresh(true);
            return;
        }
        timeline.pause();
        const result = await invoke('panel_sync', { id, ...(newer ? { from: cursor } : { before: startCursor }), recent: true, compact: true, stable: true, revision: listRevision }, request.controller.signal);
        if (generation !== version || selected !== id || request.controller.signal.aborted) return;
        const merged = newer ? appendPanelHistory(readingState, result.agent) : prependPanelHistory(readingState, result.agent);
        if (merged === readingState) throw new Error('未能加载相邻记录，请刷新后重试');
        readingState = merged;
        loadingHistory = undefined;
        if (document.querySelector('#error').dataset.scope === 'history') showError();
        renderActiveView();
    } catch (error) {
        if (generation === version && selected === id && !request.controller.signal.aborted) showError(error.message, 'history');
    } finally {
        if (generation !== version || selected !== id || (loadingHistory && loadingHistory !== request)) return;
        loadingHistory = undefined;
        for (const current of document.querySelectorAll('.history-control button')) {
            current.disabled = false;
            current.textContent = current.dataset.direction === 'older' ? '加载更早的记录' : '加载后续记录';
        }
    }
}
function renderDiagnostics(agent) {
    const container = document.querySelector('#diagnostics');
    container.replaceChildren();
    const list = element('dl');
    const fields = [['会话', agent.sessionId || '—'], ['工作目录', agent.cwd], ['连接方式', app ? 'MCP App' : '内置浏览器'], ['协议', `ACP ${agent.info?.protocolVersion || '—'}`], ['已加载事件', `${agent.events.length} / ${agent.sourceCursor}`]];
    if (agent.worktree) fields.push(['Git 分支', agent.worktree.branch], ['源仓库', agent.worktree.repo]);
    if (agent.archive) {
        const { storageMs, cleanup, acp, process, cleanupMs, diagnosticsSaved } = agent.archive;
        const rpcLabels = { closed: '已确认关闭', already_closed: '会话已关闭', timeout: '等待超时', unsupported: '未实现关闭请求', failed: '返回错误', skipped: '未发送' };
        const processLabels = { tree_stopped: '已回收进程树', shared_kept: '其他会话仍在使用', stop_requested: '已请求停止', already_exited: '进程已退出', not_started: '无待回收进程', unconfirmed: '未能确认', failed: '回收失败' };
        fields.push(['归档 · 本地保存', storageMs === undefined ? '已写入' : `已写入 · ${storageMs} ms`]);
        if (cleanup === 'pending') fields.push(['归档 · 清理', '尚未记录完成']);
        else {
            fields.push(['归档 · ACP 关闭', [rpcLabels[acp?.state] || '—', acp?.code, acp?.ms === undefined ? null : `${acp.ms} ms`].filter((part) => part != null).join(' · ')]);
            fields.push(['归档 · 进程', `${processLabels[process] || '—'} · ${cleanupMs} ms`]);
            if (diagnosticsSaved === false) fields.push(['归档 · 诊断', '本次结果未能写入磁盘']);
        }
    }
    for (const [name, value] of fields) {
        list.append(element('dt', '', name), element('dd', '', String(value)));
    }
    const details = element('details');
    details.append(element('summary', '', '原始事件'));
    container.append(list, lazyDetails(details, function diagnosticBody() {
        const reader = element('div', 'event-reader');
        if (!agent.events.length) return element('p', 'usage-note', '没有已加载的事件');
        const controls = element('div', 'detail-paging');
        const older = element('button', 'secondary', '上一条事件');
        const newer = element('button', 'secondary', '下一条事件');
        const label = element('span', 'detail-page-status');
        const body = element('div');
        let index = agent.events.length - 1;
        function display() {
            const event = agent.events[index];
            label.textContent = `#${event.seq} · ${event.method}`;
            older.disabled = index === 0;
            newer.disabled = index === agent.events.length - 1;
            body.replaceChildren(agent.detailAvailable ? renderPagedText(agent.id, { seq: event.seq, source: 'event' }) : element('pre', '', JSON.stringify(event, null, 4)));
        }
        older.onclick = () => { index--; display(); };
        newer.onclick = () => { index++; display(); };
        controls.append(older, label, newer);
        reader.append(controls, body);
        display();
        return reader;
    }));
}
function renderPermissions(agent) {
    const container = document.querySelector('#permissions');
    const pending = agent.pendingPermissions || [];
    container.hidden = !pending.length;
    const key = JSON.stringify([agent.id, agent.origin, pending]);
    if (container.dataset.key === key) return;
    container.dataset.key = key;
    container.replaceChildren();
    for (const permission of pending) {
        const card = element('div', 'permission-card');
        const tool = permission.toolCall || {};
        card.append(element('h3', '', '等待操作审批'), element('p', 'permission-title', tool.title || tool.toolCallId || '代理请求权限'));
        // Agent-authored titles are only labels; show the full request before its choices.
        const details = element('details');
        details.open = true;
        details.append(element('summary', '', `操作详情 · ${tool.kind || '未提供类型'}`), element('pre', '', JSON.stringify(tool, null, 4)));
        card.append(details);
        if (permission.options?.some((option) => option.kind.endsWith('_always'))) card.append(element('p', 'usage-note', '“始终”类选项的记忆范围由 Agent 决定。'));
        if (agent.origin === 'codex') {
            card.append(element('p', 'usage-note', '由 Codex 主代理处理审批。'));
            container.append(card);
            continue;
        }
        const choices = element('div', 'permission-actions');
        for (const option of permission.options || []) {
            const kinds = { allow_once: '允许一次', allow_always: '持续允许', reject_once: '拒绝一次', reject_always: '持续拒绝' };
            const button = element('button', 'secondary', `${kinds[option.kind] || '选择'} · ${option.name}`);
            button.dataset.kind = option.kind;
            button.onclick = function answerPermission() {
                return performAction(async function approve() { await invoke('agent_approve', { id: agent.id, requestId: permission.id, optionId: option.optionId }); });
            };
            choices.append(button);
        }
        const cancel = element('button', 'secondary', '取消请求');
        cancel.onclick = function cancelPermission() {
            return performAction(async function decline() { await invoke('agent_approve', { id: agent.id, requestId: permission.id }); });
        };
        const stop = element('button', 'secondary', '停止任务');
        stop.onclick = function stopBlockedTurn() {
            return performAction(async function cancelTurn() { await invoke('agent_cancel', { id: agent.id }); });
        };
        choices.append(cancel, stop);
        card.append(choices);
        container.append(card);
    }
}

function renderComposition(segments, label) {
    const wrapper = element('div', 'composition');
    const bar = element('div', 'composition-bar');
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', `${label}：${segments.map((item) => `${item.label} ${tokenText(item.value)}`).join('，')}`);
    const legend = element('div', 'composition-legend');
    for (const item of segments) {
        const segment = element('span');
        segment.style.width = `${item.percent}%`;
        segment.style.background = item.color;
        segment.title = `${item.label} · ${tokenText(item.value)} · ${item.percent.toFixed(1)}%`;
        bar.append(segment);
        const entry = element('span', 'legend-entry');
        const swatch = element('i');
        swatch.style.background = item.color;
        entry.append(swatch, document.createTextNode(`${item.label} ${tokenText(item.value)}`));
        legend.append(entry);
    }
    wrapper.append(bar, legend);
    return wrapper;
}
function updateComposer() {
    const readonly = state?.origin === 'codex';
    const locked = !connectionReady || actionPending || (!drafting &&
        (selectionSync || !['idle', 'completed', 'cancelled', 'running', 'blocked'].includes(state?.status)));
    const ready = !locked && !readonly && !drafting && state?.recovery?.phase !== 'needs_model' && !['running', 'blocked'].includes(state?.status);
    const conversation = currentView === 'conversation';
    const files = attachments.render({ id: selected, active: conversation && !readonly && (drafting || !!selected),
        locked, supported: uploadsSupported, context: drafting ? composer.draftContext() : state?.attachmentContext });
    composer.render({ drafting, readonly, locked, agent: state, conversation, usage: usageState, files });
    document.querySelector('#closed-hint').hidden = state?.status !== 'closed';
    for (const button of document.querySelectorAll('#manage, #find, #pin, #rename, #export')) button.disabled = !state || selectionSync || actionPending;
    for (const button of document.querySelectorAll('#pin, #rename')) button.hidden = readonly;
    for (const button of document.querySelectorAll('#start, #create, #quick-new')) button.disabled = actionPending || !connectionReady;
    document.querySelector('#archive').disabled = !state || !['idle', 'completed', 'cancelled', 'error'].includes(state.status) || actionPending || selectionSync;
    document.querySelector('#archive').hidden = readonly || state?.status === 'closed';
    for (const button of document.querySelectorAll('#permissions button')) button.disabled = actionPending || selectionSync || readonly;
    for (const button of document.querySelectorAll('[data-usage-command]')) button.disabled = !ready || !state?.availableCommands?.some(item => item.name === button.dataset.usageCommand);
    resizeComposer();
}
function updatePreview() {
    const input = document.querySelector('#prompt');
    const preview = document.querySelector('#prompt-preview');
    const toggle = document.querySelector('#preview-toggle');
    input.hidden = previewing;
    preview.hidden = !previewing;
    const label = previewing ? '继续编辑' : 'Markdown 预览';
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
    toggle.setAttribute('aria-pressed', String(previewing));
    if (previewing) preview.replaceChildren(renderMarkdown(input.value || '*暂无内容*', openMarkdownLink));
    resizeComposer();
}
function resizeComposer() {
    const input = document.querySelector('#prompt');
    if (!input.offsetParent) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(160, Math.max(44, input.scrollHeight))}px`;
}
function tokenText(value) {
    return Number.isFinite(value) ? value.toLocaleString('zh-CN') : '未返回';
}
function usageCard(label, value) {
    const card = element('div', 'usage-card');
    card.append(element('span', 'usage-label', label), element('strong', '', value));
    return card;
}
function usageSection(title) {
    const section = element('section', 'usage-section');
    section.append(element('h3', '', title));
    return section;
}
function reportTime(report) {
    return report?.at ? `${new Date(report.at).toLocaleTimeString('zh-CN', { hour12: false })} 查询${report.stale ? ' · 已有新对话，可刷新' : ''}` : '尚未查询';
}
function reportTable(table) {
    const wrapper = element('div', 'usage-table');
    const node = element('table');
    const head = element('thead');
    const row = element('tr');
    for (const text of table.headers) row.append(element('th', '', text));
    head.append(row);
    const body = element('tbody');
    for (const cells of table.rows) {
        const row = element('tr');
        for (const text of cells) row.append(element('td', '', text));
        body.append(row);
    }
    node.append(head, body);
    wrapper.append(node);
    return wrapper;
}
function renderUsage(agent) {
    const container = document.querySelector('#usage');
    const opened = new Set([...container.querySelectorAll('details[open]')].map((item) => item.dataset.report));
    const summary = usageState;
    const { session, reports } = summary;
    const actions = element('div', 'usage-actions');
    for (const [name, label] of [['usage', '刷新用量'], ['context', '刷新上下文']]) {
        const button = element('button', 'secondary', label);
        button.dataset.usageCommand = name;
        button.disabled = !summary.commands.includes(name) || !['idle', 'completed', 'cancelled'].includes(agent.status) || actionPending;
        button.title = summary.commands.includes(name) ? `查询 /${name} 并更新本页` : `此 Agent 未提供 /${name}`;
        button.onclick = function queryReport() { return sendCommand(agent.id, name); };
        actions.append(button);
    }
    actions.hidden = agent.origin === 'codex';
    container.replaceChildren(actions);
    const imageContext = agent.attachmentContext;
    if (imageContext?.recentImageRequests) {
        const label = [harnessLabel(agent.provider), imageContext.modelProvider].filter(Boolean).join(' / ');
        const images = usageSection('图片传输 · ' + label);
        const sample = imageContext.lastRequest;
        images.append(element('p', 'usage-note', sample ? measuredImages(sample) : '最后一次主请求未取得计量'));
        const grid = element('div', 'usage-grid');
        const start = imageContext.requestCount - imageContext.recentImageRequests.length;
        for (const [index, row] of imageContext.recentImageRequests.entries()) {
            const title = '主请求 ' + (start + index + 1) + (row ? ' · 内联 ' + row.inlineCount + ' 张' : '');
            grid.append(usageCard(title, row ? row.inlineBytes.toLocaleString() + ' B' : '未知'));
        }
        images.append(grid, element('p', 'usage-note',
            '最近一轮的主请求，最多显示末 12 次。按 Harness 发出的图片内容计量，不含 Base64 开销、文件上传或后续代理转发。'));
        container.append(images);
    }
    const totals = usageSection('会话累计');
    totals.append(element('p', 'usage-note', session.fromReport ? `来自 /usage 报告${session.approximate ? ' · 缩写数字按估算显示' : ''}` : `${session.turns} 轮对话 · tokens`));
    const grid = element('div', 'usage-grid');
    for (const [label, key] of [['总 tokens', 'totalTokens'], ['未缓存输入', 'inputTokens'], ['输出', 'outputTokens'], ['缓存读取', 'cachedReadTokens'], ['缓存写入', 'cachedWriteTokens']]) grid.append(usageCard(label, tokenText(session[key])));
    if (Number.isFinite(session.inputTotalTokens)) grid.append(usageCard('总输入（含缓存）', tokenText(session.inputTotalTokens)));
    const hitRate = cacheHitRate(session);
    grid.append(usageCard('缓存命中率', hitRate === null ? '未返回' : `${hitRate.toFixed(1)}%`));
    totals.append(grid);
    totals.append(element('p', 'usage-note', '缓存命中率 = 缓存读取 ÷ 总输入。按输入 tokens 加权，包含首轮。读取或总输入未知时不估算。'));
    const composition = tokenComposition(session);
    if (composition.segments.length) totals.append(renderComposition(composition.segments, '已知 token 构成'), element('p', 'usage-note', `已知 token 构成${composition.partial ? ' · 部分类型未返回' : ''}。思考已包含在输出中。`));
    const extra = element('div', 'usage-grid');
    const cost = summary.cost ? `${Number(summary.cost.amount).toLocaleString('zh-CN', { maximumFractionDigits: 6 })} ${summary.cost.currency}` : reports.usage?.reportedCost || '未返回';
    extra.append(usageCard('代理上报费用', cost), usageCard('API 耗时', reports.usage?.apiTime || '未返回'), usageCard('会话活跃时间', reports.usage?.activeTime || '未返回'));
    totals.append(extra, element('p', 'usage-note', `耗时来自 /usage · ${reportTime(reports.usage)}。费用为代理上报值。`));
    container.append(totals);
    const context = usageSection('上下文窗口');
    if (summary.context) {
        const { used, size } = summary.context;
        const headline = element('div', 'context-headline');
        headline.append(element('strong', '', `${(used / size * 100).toFixed(1)}%`), element('span', '', `${tokenText(used)} / ${tokenText(size)} tokens`));
        const progress = element('progress');
        progress.max = size;
        progress.value = used;
        progress.setAttribute('aria-label', '上下文窗口占用');
        context.append(headline, progress, element('p', 'usage-note', '代理上报的当前上下文占用。'));
    } else context.append(element('p', 'usage-note', '此 Agent 尚未返回上下文占用与窗口上限。'));
    if (reports.context?.categories.length) {
        const labels = { 'System prompt': '系统提示', 'System tools': '系统工具', 'MCP server instructions': 'MCP 指令', 'MCP tools (deferred)': 'MCP 工具（按需加载）', 'System tools (deferred)': '系统工具（按需加载）', 'Memory files': '记忆文件', 'Skills': '技能', 'Messages': '消息', 'Free space': '剩余空间' };
        context.append(element('h4', '', '分类估算'));
        const estimate = reports.context.contextEstimate;
        context.append(element('p', 'usage-note', `${estimate ? `报告估算 ${tokenText(estimate.used)} / ${tokenText(estimate.size)} tokens · ` : ''}${reportTime(reports.context)}。按需加载项可能不计入当前占用。`));
        const palette = ['#6495ed', '#a78bfa', '#54b995', '#e8ad50', '#e184a0', '#52b6cc', '#9ba66b'];
        const categories = reports.context.categories.filter((item) => !/deferred|Free space/i.test(item.name) && Number.isFinite(item.tokens) && item.tokens >= 0);
        const categoryTotal = categories.reduce((sum, item) => sum + item.tokens, 0);
        if (categoryTotal) {
            context.append(renderComposition(categories.map((item, index) => ({ label: labels[item.name] || item.name, value: item.tokens, percent: item.tokens / categoryTotal * 100, color: palette[index % palette.length] })), '分类估算构成'));
            context.append(element('p', 'usage-note', '色条表示已列出类别的相对构成，不代表窗口占比；不含按需加载项与剩余空间。'));
        }
        const rows = element('div', 'context-categories');
        for (const category of reports.context.categories) {
            const row = element('div', 'category-row');
            row.append(element('span', '', labels[category.name] || category.name), element('span', '', `${tokenText(category.tokens)}${category.percent === null ? '' : ` · ${category.percent}%`}`));
            if (category.percent !== null) {
                const meter = element('progress');
                meter.max = 100;
                meter.value = category.percent;
                meter.setAttribute('aria-label', labels[category.name] || category.name);
                row.append(meter);
            }
            rows.append(row);
        }
        context.append(rows);
    }
    container.append(context);
    const latest = usageSection('最近一轮对话');
    const list = element('dl');
    const latestRate = cacheHitRate(summary.turn || {});
    if (Number.isFinite(summary.turn?.inputTotalTokens)) list.append(element('dt', '', '总输入（含缓存）'), element('dd', '', tokenText(summary.turn.inputTotalTokens)));
    list.append(element('dt', '', '本轮缓存命中率'), element('dd', '', latestRate === null ? '未返回' : `${latestRate.toFixed(1)}%`));
    for (const [label, key] of [['未缓存输入', 'inputTokens'], ['输出', 'outputTokens'], ['思考', 'thoughtTokens'], ['缓存读取', 'cachedReadTokens'], ['缓存写入', 'cachedWriteTokens'], ['合计', 'totalTokens']]) list.append(element('dt', '', label), element('dd', '', tokenText(summary.turn?.[key])));
    latest.append(list);
    container.append(latest);
    const quota = usageSection('账号配额');
    const quotaTables = (reports.usage?.tables || []).filter((table) => /quota|limit|plan|account|weekly|daily|配额|限额/i.test(table.title));
    if (quotaTables.length) for (const table of quotaTables) quota.append(element('h4', '', table.title), reportTable(table));
    else quota.append(element('p', 'usage-note', reports.usage ? '此 Agent 返回了会话统计，但没有返回账号额度或重置时间。' : summary.commands.includes('usage') ? '刷新用量后显示代理实际提供的额度信息。' : '此 Agent 未提供账号配额查询。'));
    container.append(quota);
    // Keep detailed command tables inspectable as UI tables, without flooding the summary.
    for (const [kind, report] of Object.entries(reports)) {
        for (const [index, table] of report.tables.entries()) {
            if (kind === 'context' && table.headers.includes('Category')) continue;
            if (quotaTables.includes(table)) continue;
            const details = element('details', 'usage-report');
            details.dataset.report = `${kind}:${index}`;
            details.open = opened.has(details.dataset.report);
            details.append(element('summary', '', `${table.title || '统计明细'} · /${kind}`), reportTable(table));
            container.append(details);
        }
    }
}
function sendCommand(id, command) {
    return performAction(async function sendSlashCommand() {
        await invoke('agent_send', { id, prompt: `/${command}` });
        document.querySelector('[data-view="usage"]').click();
    });
}
function detailKey(agent) {
    return `${agent.id}:${agent.startCursor}:${agent.cursor}:${agent.status}:${agent.name}:${Boolean(agent.pinned)}`;
}
function renderSelectedAgent() {
    const agent = state;
    const key = detailKey(agent);
    // Cache revalidation resets the data key without replaying the entrance.
    const header = document.querySelector('.agent-header');
    if (!header.classList.contains('arrive')) {
        header.classList.remove('syncing');
        header.classList.add('arrive');
        project(header, true);
    }
    if (rendered !== key) {
        document.querySelector('#agent-title').textContent = agent.name;
        document.querySelector('#agent-title').title = agent.name;
        if (agent.status === 'error' && agent.error) showError(agent.error, 'session');
        const meta = document.querySelector('#agent-meta');
        meta.textContent = harnessLabel(agent.provider);
        meta.title = meta.textContent;
        const badge = document.querySelector('#agent-state');
        badge.hidden = false;
        badge.textContent = '';
        badge.title = states[agent.status] || agent.status;
        badge.setAttribute('aria-label', badge.title);
        badge.dataset.status = agent.status;
        document.querySelector('#state-label').textContent = badge.title + (agent.origin === 'codex' ? ' · Codex 只读' : '');
        document.querySelector('#pin span').textContent = agent.pinned ? '取消置顶' : '置顶';
        usageState = agent.usage ?? usageSummary(agent);
        // Hidden tabs retain no heavy transcript/JSON DOM from another session.
        for (const view of ['conversation', 'usage', 'diagnostics']) {
            if (!viewKeys[view]?.startsWith(`${agent.id}:`)) {
                document.getElementById(view).replaceChildren();
                delete viewKeys[view];
            }
        }
        renderPermissions(agent);
        rendered = key;
    }
    updateComposer();
    renderActiveView();
}
async function refreshDshModels(agent) {
    if (agent?.provider !== 'dsh' || !['idle', 'completed', 'cancelled'].includes(agent.status)) return;
    const version = generation;
    try {
        const result = await invoke('panel_action', { action: 'catalog', id: agent.id });
        if (version === generation && result.cursor > state?.cursor) await refresh();
    } catch (error) {
        if (version === generation) showError(error.message);
    }
}

async function refresh(loadLegacyHistory = false) {
    clearTimeout(pollTimer);
    if (!connectionReady || !pageActive || document.hidden) return;
    if (refreshing?.version === generation && !refreshing.controller.signal.aborted) { pendingRefresh = true; return; }
    const version = generation;
    const request = { version, controller: new AbortController() };
    refreshing = request;
    try {
        const args = panelSyncArgs(state, selected, listRevision, loadLegacyHistory === true, selectionSync);
        const result = await readPanelUpdate(params => invoke('panel_sync', { ...params, stable: true, choices: true }, request.controller.signal), args);
        if (generation !== version || request.controller.signal.aborted) return;
        attachments.syncUploads(result.uploadEpoch);
        if (result.uploads) uploadsSupported = true;
        if (result.attachmentHistory) attachmentHistory = true;
        if (result.attachmentDownloads) attachments.enableDownloads();
        if (result.attachmentLibrary) document.querySelector('#library-open').hidden = false;
        if (result.defaultCwd) composer.bindWorkspace(result.ownerCwd, result.defaultCwd, true);
        if (result.agents) agents = result.agents;
        listRevision = result.revision;
        const visible = visibleAgents();
        if (!drafting && !visible.some((agent) => agent.id === selected)) {
            const next = visible[0]?.id;
            if (next !== selected) {
                selectSession(next);
                pendingRefresh = true;
            }
        }
        document.querySelector('#count').textContent = visible.length;
        if (result.agents) {
            const running = agents.filter(item => item.status === 'running').length;
            const blocked = agents.filter(item => item.status === 'blocked').length;
            document.querySelector('#session-summary').textContent = `${running} 运行中　${blocked} 待审批`;
        }
        document.querySelector('#connection').dataset.state = 'ready';
        document.querySelector('#connection').textContent = '已连接';
        renderList();
        if (generation !== version) return;
        if (selected) {
            const id = selected;
            if (result.agent?.id !== id && (!state || selectionSync)) { pendingRefresh = true; return; }
            const agent = mergePanelState(state, result.agent?.id === id ? result.agent : undefined);
            // A selection change invalidates all in-flight detail responses.
            if (generation !== version || selected !== id) return;
            // Baseline the full source cursor once, so paged history and session
            // switches never replay old recovery toasts. Deltas show only the latest.
            if (selectionSync) recoveryNoticeAfter = agent.sourceCursor;
            else {
                const message = recoveryMessage(result.agent?.events, recoveryNoticeAfter);
                if (message) showMessage(message);
                recoveryNoticeAfter = Math.max(recoveryNoticeAfter, agent.cursor);
            }
            const checkModels = selectionSync || ['running', 'blocked', 'cancelling'].includes(state?.status);
            state = agent;
            const listed = agents.find(item => item.id === id);
            if (listed) listed.cursor = agent.sourceCursor ?? agent.cursor;
            // Revalidate metadata and permissions even when the tail cursor is
            // unchanged; cached windows intentionally contain no approval data.
            if (selectionSync) rendered = '';
            selectionSync = false;
            renderSelectedAgent();
            if (checkModels) void refreshDshModels(agent);
        } else if (drafting) {
            updateComposer();
        } else {
            state = undefined;
            rendered = '';
            showWelcome();
            document.querySelector('#agent-title').textContent = emptyTitle();
            document.querySelector('#agent-meta').textContent = '在会话列表中新建子代理';
            document.querySelector('#agent-state').hidden = true;
            for (const id of ['conversation', 'usage', 'diagnostics', 'permissions']) document.getElementById(id).replaceChildren();
            for (const view of Object.keys(viewKeys)) delete viewKeys[view];
            document.querySelector('#permissions').hidden = true;
            delete document.querySelector('#permissions').dataset.key;
            updateComposer();
        }
        if (document.querySelector('#error').dataset.scope === 'connection') showError();
        failures = 0;
    } catch (error) {
        if (generation !== version || request.controller.signal.aborted) return;
        failures++;
        document.querySelector('#connection').dataset.state = 'offline';
        document.querySelector('#connection').textContent = '连接中断';
        showError(error.message, 'connection');
    } finally {
        // A cancelled response must not clear or reschedule a newer selection.
        if (refreshing !== request) return;
        refreshing = undefined;
        if (pendingRefresh && !document.hidden && pageActive) { pendingRefresh = false; void refresh(); }
        else scheduleRefresh();
    }
}
function renderActiveView() {
    updateJumpButton();
    if (!state) return;
    const conversation = readingState
        ? { ...readingState, status: state.status, hasMore: readingState.cursor < state.cursor }
        : state;
    const key = currentView === 'conversation' ? `${detailKey(conversation)}:${conversation.hasMore}`
        : currentView === 'diagnostics' ? `${rendered}:${conversation.startCursor}` : rendered;
    if (viewKeys[currentView] === key) return;
    if (currentView === 'conversation') renderConversation(conversation, Boolean(readingState));
    else if (currentView === 'usage') renderUsage(state);
    else renderDiagnostics(readingState ? { ...state, events: readingState.events } : state);
    viewKeys[currentView] = key;
}
function scheduleRefresh() {
    clearTimeout(pollTimer);
    const delay = pollDelay({ hidden: document.hidden || !pageActive, active: filter === 'current' && agents.some((agent) => ['starting', 'configuring', 'running', 'blocked', 'cancelling'].includes(agent.status)), failures });
    if (delay !== null) pollTimer = setTimeout(refresh, delay);
}
document.addEventListener('visibilitychange', function visibilityChanged() {
    if (document.hidden) clearTimeout(pollTimer);
    else void refresh();
});
window.addEventListener('pagehide', function pageHidden() { pageActive = false; clearTimeout(pollTimer); });
window.addEventListener('pageshow', function pageShown() { pageActive = true; void refresh(); });
async function performAction(action) {
    if (actionPending) return;
    actionPending = true;
    updateComposer();
    let failure;
    try { await action(); showError(); }
    catch (error) { failure = error.message; }
    finally {
        actionPending = false;
        updateComposer();
        await refresh();
        if (failure) showError(failure);
    }
}
document.querySelector('#refresh').onclick = async function manualRefresh() {
    this.classList.add('updating');
    try {
        await refresh();
        await refreshDshModels(state);
    }
    finally { this.classList.remove('updating'); }
};
document.querySelector('#search').oninput = renderList;
promptField.oninput = function saveDraft() {
    if (promptField.value) drafts.set(selected, promptField.value);
    else drafts.delete(selected);
    renderList();
    updateComposer();
};
document.querySelector('#preview-toggle').onclick = function togglePreview() {
    previewing = !previewing;
    updatePreview();
    if (!previewing) document.querySelector('#prompt').focus();
};
new ResizeObserver(resizeComposer).observe(document.querySelector('#composer'));
document.querySelector('#prompt').onkeydown = function submitShortcut(event) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !document.querySelector('#send').disabled) {
        event.preventDefault();
        document.querySelector('#composer').requestSubmit();
    }
};
for (const button of document.querySelectorAll('[data-filter]')) button.onclick = function changeFilter() {
    if (filter === button.dataset.filter) return;
    const nav = document.querySelector('#agents');
    listScroll[filter] = nav.scrollTop;
    dismissMessage();
    filter = button.dataset.filter;
    selectSession(visibleAgents()[0]?.id);
    for (const item of document.querySelectorAll('[data-filter]')) item.setAttribute('aria-pressed', String(item === button));
    renderList();
    nav.scrollTop = listScroll[filter];
    updateComposer();
    void refresh();
};
for (const button of document.querySelectorAll('[data-open-view]')) button.onclick = () => {
    document.querySelector('[data-view="' + button.dataset.openView + '"]').click();
};
for (const button of document.querySelectorAll('[data-view]')) button.onclick = function changeView() {
    const changed = currentView !== button.dataset.view;
    if (changed) composer.dismiss();
    currentView = button.dataset.view;
    for (const item of document.querySelectorAll('[data-view]')) item.setAttribute('aria-pressed', String(item === button));
    document.querySelector('#conversation').hidden = button.dataset.view !== 'conversation';
    document.querySelector('#diagnostics').hidden = button.dataset.view !== 'diagnostics';
    document.querySelector('#usage').hidden = button.dataset.view !== 'usage';
    renderActiveView();
    updateComposer();
    if (changed && document.body.dataset.dvMotion !== 'reduced') {
        // Animate just the viewport. Its scroll position and measured rows stay intact.
        document.getElementById(currentView).animate([{ opacity: .45 }, { opacity: 1 }], { duration: 160 });
    }
};
document.querySelector('#start').onclick = () => document.querySelector('#create').click();
document.querySelector('#switch-filter').onclick = function switchWelcomeFilter() {
    document.querySelector(filter === 'current' ? '[data-filter="archive"]' : '[data-filter="current"]').click();
};
document.querySelector('#quick-new').onclick = () => document.querySelector('#create').click();
document.querySelector('#create').onclick = function createAgent() {
    panelActions.closeDrawer();
    filter = 'current';
    document.querySelector('#search').value = '';
    for (const item of document.querySelectorAll('[data-filter]')) item.setAttribute('aria-pressed', String(item.dataset.filter === filter));
    selectSession(undefined, true);
    document.querySelector('[data-view="conversation"]').click();
    renderList();
    promptField.focus();
    void refresh();
};
document.querySelector('#cancel').onclick = function cancelAgent() {
    return performAction(async function cancel() { await invoke('agent_cancel', { id: selected }); });
};
document.querySelector('#archive').onclick = function archiveAgent() {
    return performAction(async function close() { await invoke('agent_close', { id: selected }); });
};
document.querySelector('#composer').onsubmit = function sendPrompt(event) {
    event.preventDefault();
    const prompt = promptField.value.trim();
    const refs = attachments.references();
    if ((!prompt && !refs) || document.querySelector('#send').disabled || state?.origin === 'codex' || (!drafting && !selected)) return;
    const id = selected;
    const draft = promptField.value;
    return performAction(async function send() {
        if (!id) {
            const agent = await composer.create(prompt, refs);
            attachments.sent(id);
            drafts.delete(undefined);
            if (!drafting) return;
            agents = [...agents.filter(item => item.id !== agent.id), agent];
            listRevision = undefined;
            selectSession(agent.id);
            renderList();
            return;
        }
        await invoke('agent_send', { id, prompt, attachments: refs });
        attachments.sent(id);
        if (drafts.get(id) === draft) drafts.delete(id);
        if (id !== selected || promptField.value !== draft) return;
        promptField.value = '';
        previewing = false;
        updatePreview();
    });
};
if (app) {
    app.ontoolinput = params => composer.bindWorkspace(params.arguments?.cwd);
    app.ontoolresult = params => composer.bindWorkspace(params.structuredContent?.cwd);
    function updateHostContext(context) {
        composer.bindWorkspace(context.cwd ?? context.workingDirectory);
        // Inline embeds need an initial height; full panels get it from the host.
        if (context.displayMode === 'inline') {
            const dimensions = context.containerDimensions;
            const height = dimensions?.height ?? Math.min(640, dimensions?.maxHeight ?? 640);
            const width = dimensions?.width ?? window.innerWidth;
            const size = `${width}:${height}`;
            if (size !== inlineSize) {
                inlineSize = size;
                void app.sendSizeChanged({ width, height }).catch(() => {});
            }
        } else inlineSize = undefined;
    }
    app.onhostcontextchanged = function updateContext() {
        if (connectionReady) updateHostContext(app.getHostContext() || {});
    };
    updateComposer();
    await app.connect();
    connectionReady = true;
    updateHostContext(app.getHostContext() || {});
}
await refresh();
