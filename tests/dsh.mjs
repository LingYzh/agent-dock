import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dshEnvironment, dshProfileKey, dshProvider, dshSession } from '../plugin/dsh.mjs';
import { nativeUsage, observeUsage, responseUsage } from '../plugin/dsh-usage.mjs';
import { responseModels } from '../integrations/dsh/live-pi-ai.mjs';
import { cacheHitRate, usageSummary } from '../plugin/usage.mjs';
import { configureSession } from '../plugin/session-config.mjs';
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
const env = dshEnvironment(root);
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
                const options = structuredClone(configOptions);
                if (method === 'session/set_config_option') options[0].currentValue = params.value;
                return { configOptions: options };
            }
        };
    }
};
const client = dshSession(pool, {});
const session = await client.request('session/new', {});
assert.deepEqual(session.configOptions[0].options.map(item => item.group), ['First', 'Second', 'Second']);
const agent = { provider: 'dsh', cwd: root, sessionId: 'original', status: 'completed', configOptions: session.configOptions, events: [], client };
await assert.rejects(configureSession(agent, { model: 'future' }), /同名/);
await assert.rejects(configureSession(agent, { model: 'retired' }), /未提供/);
assert.deepEqual(methods, ['session/new']);
await configureSession(agent, { model: 'unique' });
assert.equal(agent.configOptions[0].currentValue, separate);
await configureSession(agent, { model: other });
await restoreSession(agent, () => client, () => {});
assert.equal(agent.configOptions[0].currentValue, other);
agent.configOptions[0].currentValue = 'future'; // Legacy journal with the provider stripped.
await restoreSession(agent, () => client, () => {});
assert.deepEqual(methods.slice(-3), ['initialize', 'session/resume', 'session/set_config_option']);
assert.equal(agent.configOptions[0].currentValue, opaque);
assert.equal(agent.status, 'completed');
const result = await client.request('session/prompt', {});
assert.equal(result.requests.length, 2);
assert.equal(cacheHitRate(result.usage), 80);
assert.equal(result.usage.cachedWriteTokens, undefined);
agent.events.push({ method: 'bridge/turn_end', params: result });
assert.equal(cacheHitRate(usageSummary(agent).session), 80);
console.log('DSH offline checks passed: native profile, isolation, grouped selectors, legacy resume, SSE, weighted usage');
