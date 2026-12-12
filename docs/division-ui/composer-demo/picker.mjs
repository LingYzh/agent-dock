import { harnesses as brands, levels, permissions, presets, initialSettings, setupPicker as controls } from './controls.mjs';
import { dshModels } from './dsh-models.mjs';
export { icon, initialSettings } from './controls.mjs';

// Captured option names from the local provider checks. This is an offline specimen.
const harnesses = {
    dsh: { ...brands.dsh, models: dshModels },
    claude: { ...brands.claude, models: [
        '默认模型', 'Haiku', 'Sonnet', 'Opus', 'Fable'
    ].map(title => ({ value: title, title })) },
    agy: { ...brands.agy, models: [
        'Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen',
        'Orchestrator (Neon)', 'Orchestrator (Carbon)', 'Orchestrator (Argon)',
        'Claude Opus 5.5', 'Claude Sonnet 5.5'
    ].map(title => ({ value: title, title })) }
};
export function selectedModel(config) {
    return harnesses[config.harness]?.models.find(item => item.value === config.model);
}

function efforts(config) {
    if (config.harness === 'agy') return ['low', 'medium', 'high', 'xhigh'];
    const values = ['default', 'low', 'medium', 'high', 'xhigh', 'max'];
    if (config.harness === 'dsh' && /Luna|Terra/.test(selectedModel(config)?.title)) values.splice(1, 0, 'off');
    return values;
}

function optionsFor(key, config) {
    if (key === 'harness') return Object.entries(harnesses).map(([value, h]) => ({
        value, title: h.full, icon: h.icon, description: value === 'dsh' ? 'DSH · OpenAI 直连' : ''
    }));
    if (key === 'model') return harnesses[config.harness].models;
    if (key === 'effort') return efforts(config).map(value => ({ value, title: levels[value], code: value }));
    if (key === 'preset') return config.harness === 'dsh' ? presets : [];
    return permissions[config.harness] || [];
}

export function harnessName(config) {
    return harnesses[config.harness]?.name || '';
}

export function describe(config) {
    const label = harnessName(config);
    return label ? [label, selectedModel(config)?.title, levels[config.effort]].join(' · ') : '';
}

export function setupPicker(getSession, canEdit, changed) {
    const picker = controls(getSession, canEdit, function select(key, value) {
        const { config } = getSession();
        config[key] = value;
        if (key === 'harness') {
            config.model = harnesses[value].models[0].value;
            config.effort = value === 'agy' ? 'high' : 'default';
            Object.assign(config, initialSettings(value));
        }
        if (key === 'model' && !efforts(config).includes(config.effort)) config.effort = efforts(config)[0];
        picker.render();
        changed(key);
    }, optionsFor, true);
    return picker;
}
