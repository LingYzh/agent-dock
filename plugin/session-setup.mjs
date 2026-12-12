import { agyModes, claudeModes, needsModelSelection } from './session-config.mjs';

export function sessionChoice(agent, category, fallbackIds) {
    const config = agent?.configOptions?.find((item) => item.category === category) || agent?.configOptions?.find((item) => fallbackIds.includes(item.id));
    if (config?.type !== 'select') return null;
    const options = (config.options || []).flatMap((item) => item.options ? item.options.map((child) => ({ ...child, group: item.name })) : [item]);
    if (category === 'model' && needsModelSelection(agent)) return { ...config, currentValue: undefined, options };
    // Custom provider models can be confirmed even when no catalog is exposed.
    if (config.currentValue && !options.length) options.push({ value: config.currentValue, name: config.currentValue });
    return { ...config, options };
}

export function permissionChoice(agent) {
    if (!['agy', 'claude'].includes(agent?.provider)) return null;
    const mode = sessionChoice(agent, 'mode', ['mode']);
    if (!mode) return null;
    const labels = {
        default: ['手动', '按当前 Agent 的规则请求审批'],
        'accept-edits': ['接受编辑', '工作区内的文件编辑免审批'],
        plan: ['计划', '先制定计划，确认后再执行'],
        auto: ['自动', '由 Claude Code 审查操作，仍可能要求确认'],
        acceptEdits: ['接受编辑', '自动接受文件编辑，其他操作由 Claude Code 判断'],
        bypassPermissions: ['跳过权限审批', 'Bypass permissions · 工具可直接写文件和运行命令']
    };
    // A provider can list other modes. Only expose values accepted by this bridge.
    const allowed = agent.provider === 'agy' ? agyModes : claudeModes;
    const options = mode.options.filter((item) => allowed.includes(item.value))
        .map((item) => ({ value: item.value, name: labels[item.value][0], description: labels[item.value][1] }));
    return { ...mode, options };
}
