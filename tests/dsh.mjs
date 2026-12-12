import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { acquireDsh, dshEnvironment, dshProcess, dshProfileKey, dshProvider, dshSession } from '../plugin/dsh.mjs';
import { agentEnvironment } from '../plugin/identity.mjs';
import { nativeUsage, observeUsage, responseUsage } from '../plugin/dsh-usage.mjs';
import { responseModels } from '../integrations/dsh/live-pi-ai.mjs';
import { cacheHitRate, usageSummary } from '../plugin/usage.mjs';
import { configureSession, nextConfiguration, sessionSettings, validateConfiguration } from '../plugin/session-config.mjs';
import { restoreSession } from '../plugin/session-recovery.mjs';

await mkdir(new URL('../.qa/', import.meta.url), { recursive: true });
const home = await mkdtemp(fileURLToPath(new URL('../.qa/dsh-check-', import.meta.url)));
const root = path.join(home, 'dsh');
assert.equal(dshProvider(home), undefined);
for (const file of ['node_modules/node-win-x64/bin/node.exe', 'node_modules/@deepseek-ai/dsh/lib/bin.js']) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), '');
}
assert.deepEqual(dshProvider(home).args, [path.join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), 'acp']);
const parentSystemCA = process.env.NODE_USE_SYSTEM_CA;
const env = dshEnvironment(root);
assert.equal(env.NODE_USE_SYSTEM_CA, '1');
assert.equal(env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
assert.equal(process.env.NODE_USE_SYSTEM_CA, parentSystemCA);
assert.equal(agentEnvironment().NODE_USE_SYSTEM_CA, undefined);
for (const key of ['USERPROFILE', 'HOME', 'TEMP', 'TMP', 'LOCALAPPDATA', 'DSH_HOME', 'npm_config_cache']) {
    assert.ok(env[key].startsWith(root + path.sep));
}
assert.equal(env.DOCK_RESPONSES_KEY, undefined);
const originalKey = dshProfileKey(root);
await writeFile(path.join(root, 'responses.json'), 'ignored');
assert.equal(dshProfileKey(root), originalKey);
await mkdir(path.join(env.DSH_HOME, 'profiles/acp'), { recursive: true });
await writeFile(path.join(env.DSH_HOME, 'profiles/acp/cordis.patch.yml'), '[]');
const configuredKey = dshProfileKey(root);
assert.notEqual(configuredKey, originalKey);
await writeFile(path.join(env.DSH_HOME, '.env'), 'TEST_ONLY=placeholder');
assert.notEqual(dshProfileKey(root), configuredKey);
const rows = [{ slug: 'test/one', supported_reasoning_levels: ['low'] }, { slug: 'test/hidden', visibility: 'hide' }, { slug: 'other/two' }];
assert.deepEqual(responseModels({ models: rows }, 'test/'), [{ id: 'test/one', name: 'test/one', reasoningEfforts: { low: 'low' } }]);
assert.throws(() => responseModels({ data: [] }), /no usable models/);
assert.deepEqual(responseModels({ data: [{ id: 'future' }, { id: 'future' }] }), [{ id: 'future', name: 'future' }]);
assert.equal(cacheHitRate(nativeUsage({ inputTokens: 100, cacheReadTokens: 300, outputTokens: 2, totalTokens: 402 })), 75);

// The observer must preserve every byte, including split UTF-8 and split SSE lines.
const bytes = new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"测试"}\r\n\r\ndata: {"type":"response.completed","response":{"model":"future","usage":{"input_tokens":1200,"input_tokens_details":{"cached_tokens":900,"cache_write_tokens":290},"output_tokens":3,"total_tokens":1203}}}\n\n');
const measured = [];
const source = new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
    controller.close();
} });
const observed = source.pipeThrough(observeUsage(usage => measured.push(usage)));
assert.deepEqual(new Uint8Array(await new Response(observed).arrayBuffer()), bytes);
assert.equal(measured.length, 1);
assert.equal(measured[0].inputTokens, 10);
assert.equal(cacheHitRate(measured[0]), 75);
const partial = responseUsage({ usage: { input_tokens: 800, input_tokens_details: { cached_tokens: 700 } } });
assert.equal(partial.cachedWriteTokens, undefined);
assert.equal(partial.inputTokens, undefined);
assert.equal(cacheHitRate(partial), 87.5);
assert.equal(cacheHitRate(responseUsage({ usage: { input_tokens: 900 } })), null);

const opaque = JSON.stringify(['openai', 'future']);
const other = JSON.stringify(['custom', 'future']);
const separate = JSON.stringify(['custom', 'unique']);
const configOptions = [
    { category: 'model', type: 'select', id: 'model', currentValue: opaque, options: [
        { group: 'openai', name: 'First', options: [{ value: opaque, name: 'Future' }] },
        { group: 'custom', name: 'Second', options: [{ value: other, name: 'Future' }, { value: separate, name: 'Only here' }] }
    ] },
    { category: 'thought_level', type: 'select', id: 'reasoning_effort', currentValue: '', options: [{ value: '' }, { value: 'high' }] }
];
const methods = [];
let currentOptions = structuredClone(configOptions);
const pool = {
    acquire(handlers) {
        return {
            async request(method, params) {
                methods.push(method);
                if (method === 'initialize') return { agentCapabilities: { sessionCapabilities: { resume: {} } } };
                if (method === 'session/prompt') {
                    for (const usage of [measured[0], partial]) handlers.onEvent('dock/dsh_usage', { usage });
                    return { stopReason: 'end_turn' };
                }
                if (method === 'session/set_config_option') currentOptions.find(item => item.id === params.configId).currentValue = params.value;
                else currentOptions = structuredClone(configOptions);
                return { configOptions: structuredClone(currentOptions) };
            }
        };
    }
};
const client = dshSession(pool, {});
const session = await client.request('session/new', {});
assert.deepEqual(session.configOptions[0].options.map(item => item.group), ['First', 'Second', 'Second']);
assert.deepEqual(session.configOptions[0].options.map(item => item.modelProvider), ['openai', 'custom', 'custom']);
const agent = { provider: 'dsh', cwd: root, sessionId: 'original', status: 'completed', configOptions: session.configOptions, events: [], client };
await assert.rejects(configureSession(agent, { model: 'future' }), /同名/);
await assert.rejects(configureSession(agent, { model: 'retired' }), /未提供/);
await assert.rejects(configureSession(agent, { model: 'unique', modelProvider: 'openai' }), /未提供/);
await assert.rejects(configureSession(agent, { model: opaque, modelProvider: 'custom' }), /不一致/);
await assert.rejects(configureSession(agent, { modelProvider: 'custom' }), /requires/);
for (const args of [{ cwd: root }, { worktreeRepo: root }, { provider: 'agy' }, { workMode: 'ptc' }, { permissionMode: 'read-only' }]) {
    await assert.rejects(configureSession(agent, args), /agent_spawn/);
}
assert.deepEqual(methods, ['session/new']);
assert.deepEqual(nextConfiguration(agent, { model: 'future', modelProvider: 'custom', thoughtLevel: '' }), { model: other, thoughtLevel: '' });
assert.throws(() => nextConfiguration(agent, { model: 'future' }), /同名/);
await configureSession(agent, { modelProvider: 'custom', model: 'future', thoughtLevel: 'high' });
assert.equal(agent.configOptions[0].currentValue, other);
assert.deepEqual(sessionSettings(agent), { modelProvider: 'custom', model: 'future', thoughtLevel: 'high' });
await configureSession(agent, { thoughtLevel: '' });
await configureSession(agent, { model: 'unique' });
assert.equal(agent.configOptions[0].currentValue, separate);
await configureSession(agent, { model: other });
await restoreSession(agent, () => client, () => {});
assert.equal(agent.configOptions[0].currentValue, other);
agent.configOptions[0].currentValue = 'future'; // Legacy journal with the provider stripped.
await restoreSession(agent, () => client, () => {});
assert.deepEqual(methods.slice(-4), ['initialize', 'session/resume', 'session/set_config_option', 'session/set_config_option']);
assert.equal(sessionSettings(agent).thoughtLevel, '');
assert.equal(agent.configOptions[0].currentValue, opaque);
assert.equal(agent.status, 'completed');
const result = await client.request('session/prompt', {});
assert.equal(result.requests.length, 2);
assert.equal(cacheHitRate(result.usage), 80);
assert.equal(result.usage.cachedWriteTokens, undefined);
agent.events.push({ method: 'bridge/turn_end', params: result });
assert.equal(cacheHitRate(usageSummary(agent).session), 80);

const provider = dshProvider(home);
assert.deepEqual(dshProcess(provider).args, provider.args);
assert.throws(() => dshProcess(provider, { workMode: '../unsafe' }), /workMode/);
assert.throws(() => dshProcess(provider, { workMode: 'standard' }), /未安装/);
assert.throws(() => validateConfiguration('dsh', { permissionMode: 'default' }, true), /not allowed/);
assert.throws(() => validateConfiguration('agy', { workMode: 'minimal' }, true), /workMode/);
assert.throws(() => validateConfiguration('claude', { model: 'a', modelProvider: 'route' }, true), /modelProvider/);
assert.equal(dshProcess(provider, { permissionMode: 'danger-full-access' }).launchEnv.DSH_PERMISSION_MODE, 'danger-full-access');
const presetDir = path.join(root, 'node_modules/@deepseek-ai/dsh-web-app/presets');
await mkdir(presetDir, { recursive: true });
for (const workMode of ['standard', 'minimal', 'ptc', 'cordis']) {
    const file = path.join(presetDir, workMode + '.patch.yml');
    await writeFile(file, '[]');
    const launch = dshProcess(provider, { workMode, permissionMode: 'read-only' });
    assert.ok(launch.args.includes(file));
    assert.equal(launch.launchEnv.AGENT_DOCK_DSH_WORK_MODE, workMode);
    assert.equal(launch.launchEnv.DSH_PERMISSION_MODE, 'read-only');
}
const launch = { workMode: 'standard', permissionMode: 'read-only' };
await assert.rejects(dshSession(pool, {}, launch).request('session/new', {}), /未确认/);
const stub = path.join(home, 'dsh-stub.mjs');
await writeFile(stub, `
    import { createInterface } from 'node:readline';
    const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
    let serial = 0;
    createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, params } = JSON.parse(line);
        if (method !== 'session/new') return send({ id, result: {} });
        const sessionId = String(++serial);
        const workMode = process.env.AGENT_DOCK_DSH_WORK_MODE;
        const permissionMode = params.wrong ? 'workspace-write' : process.env.DSH_PERMISSION_MODE;
        send({ method: 'dock/dsh_launch', params: { sessionId, permissionMode, workMode } });
        send({ id, result: { sessionId, cwd: process.cwd(), pid: process.pid, systemCA: process.env.NODE_USE_SYSTEM_CA } });
    });
`);
const pools = {};
const handles = [];
async function open(cwd, settings, wrong = false) {
    const handle = await acquireDsh({ root, command: process.execPath, args: [stub] }, cwd, { onEvent: assert.fail, onDisconnect: assert.fail }, pools, settings);
    handles.push(handle);
    return handle.request('session/new', { cwd, wrong });
}
try {
    const [first, shared, directory, mode, permission] = await Promise.all([
        open(home, launch), open(home, launch), open(root, launch),
        open(home, { ...launch, workMode: 'minimal' }), open(home, { ...launch, permissionMode: 'workspace-write' })
    ]);
    assert.deepEqual(first.dshLaunch, launch);
    assert.equal(first.systemCA, '1');
    assert.equal(first.pid, shared.pid);
    assert.equal(directory.cwd, root);
    assert.equal(new Set([first.pid, directory.pid, mode.pid, permission.pid]).size, 4);
    await assert.rejects(open(home, launch, true), /未确认/);
} finally {
    await Promise.all(handles.map(handle => handle.stop()));
}
console.log('DSH offline checks passed: native launch, pool isolation, grouped selectors, legacy resume, SSE, weighted usage');
