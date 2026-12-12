const overscan = 650;

// Mount only the rows around the scroll viewport. Measured heights are keyed
// by event identity, so prepending history does not move the reader's anchor.
export function createTimelineWindow(container, renderRow, rememberRow, { onOlder, onNewer, onFollow }) {
    const layer = document.createElement('div');
    layer.className = 'timeline-window';
    container.replaceChildren(layer);
    let rows = [];
    let offsets = [0];
    let indexByKey = new Map();
    const heights = new Map();
    const mounted = new Map();
    let frame = 0;
    let disposed = false;
    let prependAnchor;
    let lastScroll = 0;
    let viewportHeight = 0;
    let following = true;
    let lastWheel = -Infinity;

    function estimate(row) {
        if (['user', 'assistant', 'notice', 'error'].includes(row.type)) return 54 + Math.min(420, Math.ceil((row.text?.length || 0) / 60) * 18);
        return row.type === 'empty' ? 115 : 42;
    }
    function padding() {
        return parseFloat(getComputedStyle(container).paddingTop) || 0;
    }
    function indexAt(position) {
        let low = 0;
        let high = rows.length;
        while (low < high) {
            const mid = (low + high) >>> 1;
            if (offsets[mid + 1] <= position) low = mid + 1;
            else high = mid;
        }
        return low;
    }
    function anchor(prepend = false) {
        if (!rows.length || (!prepend && following)) return { tail: true };
        const position = container.scrollTop - padding();
        let index = Math.min(indexAt(position), rows.length - 1);
        if (prepend && rows[index]?.type === 'history' && rows[index + 1]) index++;
        return { key: rows[index]?.key, offset: position - offsets[index], scroll: container.scrollTop,
            row: rows[index], fromBottom: position - offsets[index + 1] };
    }
    function layout(saved) {
        offsets = [0];
        for (const row of rows) offsets.push(offsets.at(-1) + (heights.get(row.key) ?? estimate(row)));
        layer.style.height = `${offsets.at(-1)}px`;
        if (saved.tail) container.scrollTop = container.scrollHeight;
        else {
            const index = indexByKey.get(saved.key);
            if (index === undefined) container.scrollTop = saved.scroll;
            else container.scrollTop = padding() + (saved.merged ? offsets[index + 1] + saved.fromBottom : offsets[index] + saved.offset);
        }
        lastScroll = container.scrollTop;
        viewportHeight = container.clientHeight;
        // Position measured rows in this paint. Waiting for another frame after
        // moving the scrollbar can briefly expose stale rows or an empty tail.
        for (const [key, element] of mounted) element.style.top = `${offsets[indexByKey.get(key)]}px`;
    }
    function unmount(key, element, merged) {
        rememberRow(element, merged);
        observer.unobserve(element);
        element.remove();
        mounted.delete(key);
    }
    function renderWindow() {
        frame = 0;
        if (disposed || !container.clientHeight) return;
        const scroll = container.scrollTop - padding();
        const from = indexAt(Math.max(0, scroll - overscan));
        const to = Math.min(rows.length, indexAt(scroll + container.clientHeight + overscan) + 1);
        const visible = new Set(rows.slice(from, to).map((row) => row.key));
        for (const [key, element] of mounted) {
            if (!visible.has(key) && !element.contains(document.activeElement)) unmount(key, element);
        }
        for (let index = from; index < to; index++) {
            const row = rows[index];
            let element = mounted.get(row.key);
            if (!element) {
                element = document.createElement('div');
                element.className = row.type === 'thought' ? 'timeline-row thought-row' : 'timeline-row';
                element.dataset.rowKey = row.key;
                element.append(renderRow(row));
                const next = [...layer.children].find((child) => indexByKey.get(child.dataset.rowKey) > index);
                layer.insertBefore(element, next ?? null);
                mounted.set(row.key, element);
                observer.observe(element);
            }
            element.style.top = `${offsets[index]}px`;
        }
    }
    function schedule() {
        if (!disposed && !frame) frame = requestAnimationFrame(renderWindow);
    }
    function setFollowing(value) {
        if (following === value) return;
        following = value;
        onFollow(value);
    }
    function onScroll() {
        if (!container.clientHeight || container.clientHeight !== viewportHeight) return;
        const top = container.scrollTop;
        const delta = top - lastScroll;
        lastScroll = top;
        // Layout writes also fire scroll events. Only actual upward movement
        // should fetch another page, never the initial jump or a prepend.
        if (Math.abs(delta) > 0.5) {
            prependAnchor = undefined;
            const threshold = Math.max(320, container.clientHeight * 1.5);
            const distance = container.scrollHeight - top - container.clientHeight;
            const gap = delta > 0 && distance <= threshold && onNewer?.();
            setFollowing(delta > 0 && distance < 12 && !gap);
            if (delta < 0 && top <= threshold) onOlder();
        }
        schedule();
    }
    function onWheel(event) {
        // A short page may have no scroll range. Treat one upward gesture at
        // the top as intent, without chaining requests through wheel inertia.
        const first = event.timeStamp - lastWheel > 220;
        lastWheel = event.timeStamp;
        if (!first || event.deltaY >= 0 || container.scrollTop > 0 || event.ctrlKey) return;
        if (event.target.closest('pre')?.scrollTop > 0) return;
        onOlder();
    }
    const observer = new ResizeObserver(function measure(entries) {
        if (disposed || !container.clientHeight) return;
        const saved = prependAnchor ?? anchor();
        let changed = viewportHeight !== container.clientHeight;
        for (const entry of entries) {
            const key = entry.target.dataset.rowKey;
            if (mounted.get(key) !== entry.target) continue;
            const height = entry.target.getBoundingClientRect().height;
            if (height > 0 && Math.abs((heights.get(key) ?? 0) - height) > 0.5) {
                heights.set(key, height);
                changed = true;
            }
        }
        if (changed) layout(saved);
        schedule();
    });
    observer.observe(container);
    container.addEventListener('scroll', onScroll, { passive: true });
    container.addEventListener('wheel', onWheel, { passive: true });
    return {
        pause() {
            setFollowing(false);
        },
        update(items, prepend) {
            if (prepend) setFollowing(false);
            const saved = anchor(prepend);
            // Newly mounted rows can report their true heights over several
            // frames. Keep the same message pinned until the reader scrolls.
            prependAnchor = prepend && saved.key ? saved : undefined;
            const next = new Map(items.map((row, index) => [row.key, index]));
            // Prepending may extend the first text block or tool group. Match
            // its existing suffix and anchor to the bottom of that block.
            if (prepend && saved.row && !next.has(saved.key)) {
                const merged = findMergedRow(items, saved.row);
                if (merged) {
                    saved.key = merged.key;
                    saved.merged = true;
                    heights.set(merged.key, heights.get(saved.row.key) ?? estimate(saved.row));
                }
            }
            for (const [key, element] of mounted) {
                const old = rows[indexByKey.get(key)];
                const row = items[next.get(key)];
                if (!row || !sameRow(old, row)) {
                    const merged = prepend && !row ? findMergedRow(items, old) : undefined;
                    unmount(key, element, merged);
                }
            }
            for (const key of heights.keys()) if (!next.has(key)) heights.delete(key);
            rows = items;
            indexByKey = next;
            layout(saved);
            cancelAnimationFrame(frame);
            renderWindow();
        },
        locate(key) {
            const index = indexByKey.get(key);
            if (index === undefined) return;
            prependAnchor = { key, offset: -24, scroll: 0 };
            layout(prependAnchor);
            cancelAnimationFrame(frame);
            renderWindow();
            const target = mounted.get(key);
            target?.classList.add('located');
            if (target) setTimeout(() => target.classList.remove('located'), 2200);
        },
        jumpToLatest() {
            prependAnchor = undefined;
            setFollowing(true);
            container.scrollTop = container.scrollHeight;
            lastScroll = container.scrollTop;
            cancelAnimationFrame(frame);
            renderWindow();
        },
        dispose() {
            disposed = true;
            cancelAnimationFrame(frame);
            observer.disconnect();
            container.removeEventListener('scroll', onScroll);
            container.removeEventListener('wheel', onWheel);
        }
    };
}

function findMergedRow(items, previous) {
    if (previous.lastSeq && previous.type !== 'tool') return items.find(row => row.type === previous.type && row.lastSeq === previous.lastSeq);
    if (previous.type === 'tool' || previous.type === 'tool-group') {
        const id = previous.children?.[0].id ?? previous.id;
        return items.find(row => row.type === 'tool-group' && row.children.some(tool => tool.id === id));
    }
}

// Projection creates fresh row wrappers, but unchanged events keep the same
// scalar fields and detail references. Preserve their DOM and disclosure state.
function sameRow(previous, current) {
    if (current.type === 'tool-group') {
        return previous.children.length === current.children.length
            && current.children.every((tool, index) => sameRow(previous.children[index], tool));
    }
    const keys = Object.keys(current);
    return keys.length === Object.keys(previous).length && keys.every(key => previous[key] === current[key]);
}
