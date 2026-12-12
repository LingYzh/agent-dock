import { Brain, ChevronDown, RotateCcw } from 'lucide';
import { thoughtOpenState } from '../../../plugin/panel-view.mjs';
import { project } from '../../../plugin/panel-motion.mjs';
import { renderStats as displayStats } from './usage-details.mjs';
export { setupUsage } from './usage-details.mjs';
import { icon } from './picker.mjs';

// Offline fixtures for layout review. These are not provider limits or measurements.
export const examples = {
    comparison: { seconds: 2.4, tps: 46.8, used: 41472, size: 128000, inputTotalTokens: 40960, cachedReadTokens: 32768 },
    assignment: { seconds: 1.36, tps: 57.2, used: 28672, size: 200000, inputTotalTokens: 26624, cachedReadTokens: 20480 },
    history: { seconds: 0.86, tps: 38.2, used: 96384, size: 128000, inputTotalTokens: 94208, cachedReadTokens: 81920 },
    permissions: { seconds: 1.12, tps: 52.4, used: 36352, size: 200000, inputTotalTokens: 35840, cachedReadTokens: 28672 },
    components: { seconds: 0.68, tps: 61.5, used: 19584, size: 128000 },
    reply: { seconds: 0.84, tps: 42.6, used: 15360, size: 128000, inputTotalTokens: 14336, cachedReadTokens: 10240 }
};

export function renderStats(item) {
    const stats = document.querySelector('.turn-stats');
    stats.hidden = !item.started;
    if (stats.hidden) return;
    const last = item.turns.at(-1);
    const sample = item.busy && !last.partial ? null : last.stats;
    const context = sample || item.turns.at(-2)?.stats;
    displayStats({ sample, context, previous: !sample, demo: true });
}

// Keep the disclosure mounted so manual toggles and replay use the same transition.
export function updateSummary(row, turn, streaming) {
    const details = row.querySelector('details');
    details.dataset.streaming = String(streaming);
    details.open = thoughtOpenState(streaming, turn.disclosure);
    turn.disclosure = { streaming, open: details.open };
    details.querySelector('.summary-label').textContent = streaming ? '思考中' : '思考摘要';
    details.querySelector('.elapsed').textContent = streaming ? '演示中' : turn.stats.seconds.toFixed(1) + ' s · 示例';
    const button = row.querySelector('.replay');
    if (button) button.hidden = streaming;
}

// A public QA comparison, shown as a foldable demo summary. No private transcript is used.
export function renderSummary(turn, streaming, replay) {
    const row = document.createElement('div');
    row.className = 'timeline-row thought-row';
    const details = document.createElement('details');
    details.className = 'thought';
    details.ontoggle = () => {
        if (details.isConnected) turn.disclosure.open = details.open;
    };
    const header = document.createElement('summary');
    const arrow = icon(ChevronDown);
    arrow.dataset.disclosure = '';
    const duration = document.createElement('span');
    duration.className = 'elapsed';
    const label = document.createElement('span');
    label.className = 'summary-label';
    header.append(icon(Brain), label, duration, arrow);
    const body = document.createElement('div');
    body.className = 'thought-body';
    body.textContent = '对照两次发送时记录的模型和推理强度。';
    for (const [label, setting] of turn.comparison) {
        const line = document.createElement('div');
        line.className = 'observation';
        const value = document.createElement('strong');
        value.textContent = setting;
        line.append(label, value);
        body.append(line);
    }
    details.append(header, body);
    row.append(details);
    if (replay) {
        const button = document.createElement('button');
        button.className = 'quiet replay';
        button.title = '重播本轮思考摘要和回复';
        button.append(icon(RotateCcw), '重播');
        button.onclick = replay;
        row.append(button);
    }
    updateSummary(row, turn, streaming);
    return row;
}
