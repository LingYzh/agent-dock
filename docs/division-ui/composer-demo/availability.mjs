const tip = document.createElement('div');
tip.className = 'availability-tip';
tip.popover = 'manual';
tip.setAttribute('role', 'tooltip');
let anchor;
let timer;

function dismissTip() {
    clearTimeout(timer);
    anchor = null;
    if (tip.matches(':popover-open')) tip.hidePopover();
}

export function setAvailability(button, reason, title) {
    if (anchor === button && reason !== button.ariaDescription) dismissTip();
    button.disabled = Boolean(reason);
    button.ariaDescription = reason || null;
    if (reason) button.removeAttribute('title');
    else button.title = title;
}

function showTip() {
    const control = anchor.control || anchor;
    if (anchor.ariaExpanded === 'true' || !anchor.matches(':hover, :focus-visible') ||
        (!control.disabled && !anchor.dataset.tooltip)) return;
    const rect = anchor.getBoundingClientRect();
    const bounds = anchor.closest('form')?.getBoundingClientRect() || { left: 0, right: innerWidth };
    tip.style.maxWidth = Math.min(312, bounds.right - bounds.left - 16) + 'px';
    tip.textContent = anchor.dataset.tooltip || control.ariaDescription;
    tip.showPopover();
    const left = rect.left + (rect.width - tip.offsetWidth) / 2;
    const top = rect.top - tip.offsetHeight - 8;
    tip.style.left = Math.max(bounds.left + 8, Math.min(left, bounds.right - tip.offsetWidth - 8)) + 'px';
    tip.style.top = (top < 8 ? rect.bottom + 8 : top) + 'px';
}

export function setupAvailability() {
    document.body.append(tip);
    // The panel disables these display settings when browser or system preferences take priority.
    const displayReasons = {
        glass: () => document.querySelector('#contrast').checked ? '高对比模式下不使用毛玻璃。' :
            '当前系统或浏览器不支持透明效果。',
        contrast: () => '系统已启用强制颜色模式。',
        motion: () => '系统已启用减弱动效。'
    };
    for (const input of document.querySelectorAll('#display-menu input')) {
        function describe() {
            input.ariaDescription = input.disabled ? displayReasons[input.id]() : null;
        }
        describe();
        new MutationObserver(describe).observe(input, { attributes: true, attributeFilter: ['disabled'] });
    }
    function requestTip(event) {
        const target = event.target.closest('[data-tooltip], button:disabled, label:has(input:disabled)');
        if (!target || target === anchor || !(target.dataset.tooltip || (target.control || target).ariaDescription)) return;
        dismissTip();
        anchor = target;
        timer = setTimeout(showTip, 260);
    }
    document.addEventListener('pointerover', requestTip);
    document.addEventListener('focusin', requestTip);
    document.addEventListener('focusout', dismissTip);
    document.addEventListener('pointerout', event => {
        if (anchor && !anchor.contains(event.relatedTarget)) dismissTip();
    });
    document.addEventListener('keydown', dismissTip);
    document.addEventListener('pointerdown', dismissTip);
    window.addEventListener('scroll', dismissTip, true);
    window.addEventListener('resize', dismissTip);
}
