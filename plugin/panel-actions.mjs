import { closeDialog, openDialog, setupMenus } from './panel-motion.mjs';

// The panel can run inside a host iframe without clipboard permission.
function showCopyDialog(title, value) {
    const dialog = document.querySelector('#copy-dialog');
    document.querySelector('#copy-title').textContent = title;
    const field = document.querySelector('#copy-value');
    field.value = value;
    openDialog(dialog);
    field.focus();
    field.select();
}

export function setupPanelActions({ invoke, performAction, current, locate, showMessage }) {
    const closeMenu = setupMenus();
    const drawer = document.querySelector('#drawer');
    const sidebar = document.querySelector('#sidebar');
    const scrim = document.querySelector('.scrim');
    const narrow = matchMedia('(max-width: 680px)');
    const rename = document.querySelector('#rename-dialog');
    const name = document.querySelector('#new-name');
    const dialog = document.querySelector('#history-dialog');
    const query = document.querySelector('#history-query');
    const results = document.querySelector('#history-results');
    const status = document.querySelector('#history-status');
    const more = document.querySelector('#more-hits');
    let search;
    let before;
    let owner;
    function toggleDrawer(open) {
        const active = narrow.matches && open;
        drawer.setAttribute('aria-expanded', String(active));
        sidebar.classList.toggle('open', active);
        scrim.classList.toggle('open', active);
        sidebar.inert = narrow.matches && !active;
        document.querySelector('.agent-pane').inert = active;
        if (active) document.querySelector('#search').focus();
        else if (narrow.matches && sidebar.contains(document.activeElement)) drawer.focus();
    }
    scrim.hidden = false;
    toggleDrawer(false);
    drawer.onclick = () => toggleDrawer(!sidebar.classList.contains('open'));
    scrim.onclick = () => toggleDrawer(false);
    narrow.onchange = () => toggleDrawer(false);
    document.addEventListener('keydown', function closeDrawer(event) {
        if (event.key === 'Escape' && !event.defaultPrevented && sidebar.classList.contains('open') && !document.querySelector('dialog[open]')) toggleDrawer(false);
    });
    function dismiss(surface) {
        if (surface === dialog) search?.abort();
        closeDialog(surface);
    }
    for (const button of document.querySelectorAll('[data-dismiss]')) {
        const surface = button.closest('dialog');
        button.onclick = () => dismiss(surface);
        surface.oncancel = function escape(event) {
            event.preventDefault();
            dismiss(surface);
        };
    }
    document.querySelector('#pin').onclick = function pin() {
        const { id, pinned } = current();
        return performAction(() => invoke('panel_manage', { id, pinned: !pinned }));
    };
    document.querySelector('#rename').onclick = function editName() {
        const agent = current();
        owner = agent.id;
        name.value = agent.name;
        openDialog(rename);
        name.select();
    };
    document.querySelector('#rename-form').onsubmit = function saveName(event) {
        event.preventDefault();
        if (rename.classList.contains('leaving')) return;
        const value = name.value.trim();
        if (!value) return name.focus();
        closeDialog(rename);
        return performAction(() => invoke('panel_manage', { id: owner, name: value }));
    };
    document.querySelector('#export').onclick = function saveTranscript() {
        const { id } = current();
        return performAction(async function exportFile() {
            const { file } = await invoke('panel_export', { id });
            showCopyDialog('已导出 Markdown · 本机路径', file);
        });
    };
    async function copy(value) {
        try {
            await navigator.clipboard.writeText(value);
            closeDialog(document.querySelector('#copy-dialog'));
            showMessage('已复制到剪贴板');
        } catch {
            showCopyDialog('已选中内容，请按 Ctrl+C 复制', value);
        }
    }
    document.querySelector('#copy-value-button').onclick = () => copy(document.querySelector('#copy-value').value);
    function copyButton(read, label = '复制') {
        const button = document.createElement('button');
        button.className = 'icon-button copy-button';
        button.title = label;
        button.setAttribute('aria-label', label);
        const icon = document.createElement('i');
        icon.dataset.lucide = 'copy';
        button.append(icon);
        button.onclick = async function copyContent() {
            button.disabled = true;
            try {
                const value = await read();
                if (button.isConnected) await copy(value);
            } catch (error) { showMessage(error.message); }
            finally { button.disabled = false; }
        };
        return button;
    }
    function resetSearch() {
        search?.abort();
        results.replaceChildren();
        more.hidden = true;
        status.textContent = '';
        before = undefined;
    }
    function displayHit(hit) {
        const button = document.createElement('button');
        const label = document.createElement('small');
        label.textContent = [hit.role, hit.at && new Date(hit.at).toLocaleString()].filter(Boolean).join(' · ');
        const term = query.value.trim();
        const start = hit.excerpt.toLowerCase().indexOf(term.toLowerCase());
        button.append(label);
        if (start < 0) button.append(hit.excerpt);
        else {
            const mark = document.createElement('mark');
            mark.textContent = hit.excerpt.slice(start, start + term.length);
            button.append(hit.excerpt.slice(0, start), mark, hit.excerpt.slice(start + term.length));
        }
        button.onclick = async function jump() {
            search?.abort();
            search = new AbortController();
            const { signal } = search;
            status.textContent = '正在定位…';
            try {
                await locate(hit, signal);
                if (!signal.aborted) {
                    status.textContent = '';
                    closeDialog(dialog);
                }
            } catch (error) {
                if (!signal.aborted) status.textContent = error.message;
            }
        };
        results.append(button);
    }
    async function find(append = false) {
        if (dialog.classList.contains('leaving')) return;
        if (!append) resetSearch();
        if (!query.value.trim()) return;
        search?.abort();
        search = new AbortController();
        const { signal } = search;
        status.textContent = '正在检索完整会话…';
        more.hidden = true;
        try {
            const page = await invoke('panel_search', { id: owner, query: query.value, before }, signal);
            if (signal.aborted) return;
            for (const hit of page.matches) displayHit(hit);
            before = page.before;
            status.textContent = results.children.length ? '找到 ' + results.children.length + ' 条记录' : '没有找到匹配的记录';
            more.hidden = !before;
        } catch (error) {
            if (!signal.aborted) status.textContent = error.message;
        }
    }
    document.querySelector('#find').onclick = function openSearch() {
        owner = current().id;
        openDialog(dialog);
        query.focus();
        query.select();
    };
    document.querySelector('#history-form').onsubmit = function searchText(event) {
        event.preventDefault();
        void find();
    };
    more.onclick = () => find(true);
    query.oninput = resetSearch;
    dialog.onclose = () => search?.abort();
    function reset() {
        resetSearch();
        query.value = '';
        closeDialog(dialog);
        closeDialog(rename);
        closeMenu();
    }
    return { copyButton, reset, closeDrawer: () => toggleDrawer(false) };
}
