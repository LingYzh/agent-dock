// Runs in DSH's native Cordis host. Only announce settings after the native
// permission projection and the mounted tool set agree with the session log.
export const name = 'agent-dock-launch';
export const inject = ['agents', 'permissionPresets'];

export function apply(ctx) {
    const workMode = process.env.AGENT_DOCK_DSH_WORK_MODE;
    ctx.on('agent/created', async function confirmLaunch({ agent, source }) {
        if (!['startup', 'resume'].includes(source) || agent.session.header?.origin === 'subagent') return;
        const permissionMode = ctx.permissionPresets.current(agent.session);
        if (workMode) {
            const registry = ctx.get('agentPresets');
            if (!registry) throw new Error('DSH agent preset registry unavailable');
            if (source === 'startup') await registry.select(agent, workMode);
            else if (registry.presetForSession(agent.session) === workMode) await registry.mount(agent.ctx, workMode);
            if (registry.presetForSession(agent.session) !== workMode || registry.composedPreset(agent.ctx) !== workMode) {
                throw new Error('DSH did not confirm the requested preset');
            }
        }
        const params = { sessionId: agent.id, permissionMode, workMode };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'dock/dsh_launch', params }) + '\n');
    });
}
