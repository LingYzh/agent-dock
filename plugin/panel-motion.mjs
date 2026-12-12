// A surface and its descendants share one playhead. Reverse it in place so
// rapid open/close input cannot snap the plates or hide a reopened control.
const transitions = new Map();

export function project(surface, opening, complete) {
    const previous = transitions.get(surface);
    if (previous?.opening === opening) return;
    surface.classList.toggle('leaving', !opening);
    const style = getComputedStyle(surface);
    const duration = Number(style.getPropertyValue('--dv-pop-ms')) + Number(style.getPropertyValue('--dv-spread-ms'));
    function finish() {
        if (transitions.get(surface)?.finish !== finish) return;
        transitions.delete(surface);
        surface.style.setProperty('--dv-reveal', opening ? 1 : 0);
        animation?.cancel();
        surface.classList.remove('leaving');
        complete?.();
    }
    let animation = previous?.animation;
    const reduced = document.body.dataset.dvMotion === 'reduced' || !CSS.registerProperty;
    if (!reduced && !animation) {
        animation = surface.animate([{ '--dv-reveal': 0 }, { '--dv-reveal': 1 }], { duration, fill: 'both' });
        animation.currentTime = opening ? 0 : duration;
    }
    transitions.set(surface, { animation, opening, finish });
    if (reduced) return finish();
    animation.onfinish = finish;
    animation.playbackRate = opening ? 1 : -2;
    animation.play();
}

export function openDialog(dialog) {
    if (!dialog.open) dialog.showModal();
    project(dialog, true);
}

export function closeDialog(dialog, complete) {
    if (!dialog.open) return;
    project(dialog, false, function finishClose() {
        dialog.close();
        complete?.();
    });
}

export function setupAppearance() {
    const contrast = document.querySelector('#contrast');
    const glass = document.querySelector('#glass');
    const motion = document.querySelector('#motion');
    const forced = matchMedia('(forced-colors: active)');
    const reduce = matchMedia('(prefers-reduced-motion: reduce)');
    const opaque = matchMedia('(prefers-reduced-transparency: reduce)');
    const canBlur = CSS.supports('backdrop-filter', 'blur(1px)') || CSS.supports('-webkit-backdrop-filter', 'blur(1px)');
    // A sandboxed MCP App may deny storage. Preferences still work in memory.
    const key = 'agent-dock.display.v1';
    const saved = { glass: true, contrast: false, motion: false };
    try {
        const preferences = JSON.parse(localStorage.getItem(key));
        for (const name of Object.keys(saved)) if (typeof preferences?.[name] === 'boolean') saved[name] = preferences[name];
    } catch {}
    function apply() {
        contrast.disabled = forced.matches;
        contrast.checked = saved.contrast || forced.matches;
        glass.disabled = contrast.checked || opaque.matches || !canBlur;
        glass.checked = saved.glass && !glass.disabled;
        motion.disabled = reduce.matches;
        motion.checked = saved.motion || reduce.matches;
        document.body.dataset.dvContrast = contrast.checked ? 'high' : 'normal';
        document.body.dataset.dvGlass = glass.checked ? 'on' : 'off';
        document.body.dataset.dvMotion = motion.checked ? 'reduced' : 'full';
        if (motion.checked) {
            for (const entry of [...transitions.values()]) entry.finish();
        }
    }
    for (const field of [contrast, glass, motion]) {
        field.onchange = function changePreference() {
            saved[field.id] = field.checked;
            try { localStorage.setItem(key, JSON.stringify(saved)); } catch {}
            apply();
        };
    }
    for (const query of [forced, reduce, opaque]) query.addEventListener('change', apply);
    apply();
}

// Keep popovers in the native top layer until the reverse projection completes.
export function setupMenus() {
    let active;
    function dismiss(restore = false) {
        if (!active) return;
        const { menu, trigger } = active;
        active = undefined;
        trigger.setAttribute('aria-expanded', 'false');
        if (restore && !trigger.disabled) trigger.focus({ preventScroll: true });
        menu.inert = true;
        project(menu, false, () => menu.hidePopover());
    }
    for (const trigger of document.querySelectorAll('[popovertarget]')) {
        const menu = trigger.popoverTargetElement;
        trigger.setAttribute('aria-expanded', 'false');
        trigger.onclick = function toggle(event) {
            event.preventDefault();
            if (active?.menu === menu) return dismiss(true);
            dismiss();
            const bounds = trigger.getBoundingClientRect();
            const top = bounds.bottom + 8;
            menu.style.top = top + 'px';
            menu.style.right = Math.max(10, window.innerWidth - bounds.right) + 'px';
            menu.style.setProperty('--room', Math.max(64, window.innerHeight - top - 24) + 'px');
            menu.inert = false;
            active = { menu, trigger };
            trigger.setAttribute('aria-expanded', 'true');
            if (!menu.matches(':popover-open')) menu.showPopover({ source: trigger });
            project(menu, true);
            if (event.detail === 0) menu.querySelector(':is(input,button):enabled')?.focus();
        };
        // Return focus to the invoker before a menu command opens a native dialog.
        menu.addEventListener('click', function select(event) {
            if (event.target.closest('button')) dismiss(true);
        }, true);
    }
    function outside(event) {
        if (active && !active.trigger.contains(event.target) && !active.menu.contains(event.target)) dismiss();
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', function escape(event) {
        if (event.key !== 'Escape' || !active) return;
        event.preventDefault();
        dismiss(true);
    });
    window.addEventListener('resize', () => dismiss());
    return dismiss;
}
