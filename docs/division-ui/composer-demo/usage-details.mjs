import { project } from '../../../plugin/panel-motion.mjs';
import { cacheHitRate } from '../../../plugin/usage.mjs';

const toggle = document.querySelector('#context-toggle');
const details = document.querySelector('#usage-details');

export function setupUsage() {
    function dismiss() {
        if (details.matches(':popover-open')) details.hidePopover();
    }
    // Bind after the panel's top-down menus are initialized. This popover opens upward.
    toggle.popoverTargetElement = details;
    details.onbeforetoggle = event => {
        toggle.ariaExpanded = String(event.newState === 'open');
        if (event.newState !== 'open') return;
        const rect = toggle.getBoundingClientRect();
        const above = rect.top >= innerHeight - rect.bottom;
        const room = above ? rect.top : innerHeight - rect.bottom;
        details.style.setProperty('--room', Math.max(64, room - 24) + 'px');
        details.style.top = above ? 'auto' : rect.bottom + 8 + 'px';
        details.style.bottom = above ? innerHeight - rect.top + 10 + 'px' : 'auto';
        details.style.right = Math.max(12, Math.min(innerWidth - rect.right, innerWidth - 276)) + 'px';
        details.style.transformOrigin = above ? 'bottom right' : 'top right';
        requestAnimationFrame(() => {
            if (details.matches(':popover-open')) project(details, true);
        });
    };
    document.addEventListener('focusin', event => {
        if (!toggle.contains(event.target) && !details.contains(event.target)) dismiss();
    });
    window.addEventListener('resize', dismiss);
    return dismiss;
}

function renderUsage(context, sample, percent, previous, demo) {
    const format = value => value.toLocaleString('en-US');
    const rate = cacheHitRate(sample || {});
    const total = sample?.inputTotalTokens ?? (sample?.inputTokens + sample?.cachedReadTokens + sample?.cachedWriteTokens);
    const [windowBar, cacheBar] = details.querySelectorAll('.usage-track span');
    windowBar.style.width = Math.min(percent, 100) + '%';
    cacheBar.style.width = (rate ?? 0) + '%';
    details.querySelector('#context-source').textContent = [context && previous && '上一轮', demo && '示例'].filter(Boolean).join(' · ');
    details.querySelector('#used-percent').textContent = context ? percent.toFixed(1) + '%' : '—';
    details.querySelector('#context-used').textContent = context ?
        format(context.used) + ' / ' + format(context.size) + ' tokens' : '—';
    details.querySelector('#context-free').textContent = context ? format(Math.max(0, context.size - context.used)) + ' tokens' : '—';
    details.querySelector('#hit-rate').textContent = rate === null ? '—' : rate.toFixed(1) + '%';
    details.querySelector('#cache-read').textContent = rate === null ? '—' :
        format(sample.cachedReadTokens) + ' / ' + format(total) + ' tokens';
    details.querySelector('#cache-miss').textContent = rate === null ? '—' :
        format(total - sample.cachedReadTokens) + ' tokens';
}

export function renderStats({ context, sample, previous = false, demo = false }) {
    const stats = document.querySelector('.turn-stats');
    stats.hidden = false;
    stats.querySelector('#latency').textContent = sample?.seconds?.toFixed(2) ?? '—';
    stats.querySelector('#throughput').textContent = sample?.tps?.toFixed(1) ?? '—';
    const ring = stats.querySelector('#context-ring');
    const percent = context ? context.used / context.size * 100 : 0;
    ring.style.setProperty('--occupied', Math.min(percent, 100) + '%');
    ring.setAttribute('role', context ? 'meter' : 'img');
    if (context) {
        ring.setAttribute('aria-valuemin', '0');
        ring.setAttribute('aria-valuemax', context.size);
        ring.setAttribute('aria-valuenow', context.used);
        toggle.dataset.tooltip = (previous ? '上一轮上下文 ' : '上下文 ') + percent.toFixed(1) + '% · ' + context.used.toLocaleString() +
            ' / ' + context.size.toLocaleString() + ' tokens' + (demo ? '（示例）' : '');
    } else {
        for (const key of ['min', 'max', 'now']) ring.removeAttribute('aria-value' + key);
        toggle.dataset.tooltip = '上下文占用尚未返回';
    }
    ring.setAttribute('aria-label', toggle.dataset.tooltip);
    toggle.setAttribute('aria-label', toggle.dataset.tooltip + '，查看用量和缓存详情');
    renderUsage(context, sample, percent, previous, demo);
}
