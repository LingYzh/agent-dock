import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { AcpClient } from './acp.mjs';
import { configureSession, sessionDefaults, needsModelSelection } from './session-config.mjs';
import { permissionChoice } from './session-setup.mjs';
import { cacheHitRate, tokenComposition, usageSummary } from './usage.mjs';

const fake = `
import { createInterface } from 'node:readline';
let prompt;
let results = [];
function send(value) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n'); }
createInterface({ input: process.stdin }).on('line', function receive(line) {
    const message = JSON.parse(line);
    if (message.method === 'session/prompt') {
        if (message.params.sessionId === 'independent') return;
        prompt = message;
        results = [];
        for (const id of [101, 102]) send({ id, method: 'session/request_permission', params: { sessionId: 'test', id: 'untrusted-id', toolCall: { toolCallId: String(id), title: '<b>Untrusted title</b>' }, options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }, { optionId: 'no', kind: 'reject_once', name: 'Deny' }] } });
    } else if (message.result) {
        results.push(message.result.outcome);
        if (results.length === 2) send({ id: prompt.id, result: { stopReason: 'end_turn', outcomes: results } });
    }
});`;
const client = new AcpClient(process.execPath, process.cwd(), function ignore() {}, { args: ['--input-type=module', '-e', fake], onPermission: function ignore() {} });
async function waitPending() {
    const deadline = Date.now() + 3000;
    while (client.permissions.size !== 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(client.permissions.size, 2);
    return client.permissionSnapshots();
}
try {
    const turn = client.request('session/prompt', { sessionId: 'test' }, 500);
    const independent = assert.rejects(client.request('session/prompt', { sessionId: 'independent' }, 500), /ACP timeout/);
    const pending = await waitPending();
    assert.notEqual(pending[0].id, 'untrusted-id');
    assert.throws(() => client.resolvePermission(pending[0].id, 'invented'), /not offered/);
    assert.equal(client.permissions.size, 2);
    // A human may take longer than the model-turn timeout to review a request.
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.ok([...client.pending.values()].every((request) => request.sessionId !== 'independent'), 'Other session still timed out while approvals were pending');
    await independent;
    client.resolvePermission(pending[0].id, 'yes');
    assert.equal([...client.pending.values()][0].timer, null, 'Second outstanding approval keeps the prompt clock paused');
    assert.throws(() => client.resolvePermission(pending[0].id, 'yes'), /no longer pending/);
    client.resolvePermission(pending[1].id, 'no');
    assert.deepEqual((await turn).outcomes, [{ outcome: 'selected', optionId: 'yes' }, { outcome: 'selected', optionId: 'no' }]);

    const cancelled = client.request('session/prompt', { sessionId: 'test' }, 1000);
    await waitPending();
    client.notify('session/cancel', { sessionId: 'test' });
    assert.deepEqual((await cancelled).outcomes, [{ outcome: 'cancelled' }, { outcome: 'cancelled' }]);

    const requestCancelled = client.request('session/prompt', { sessionId: 'test' }, 1000);
    const again = await waitPending();
    client.receive(JSON.stringify({ method: '$/cancel_request', params: { requestId: 101 } }));
    client.resolvePermission(again[1].id, 'no');
    assert.deepEqual((await requestCancelled).outcomes, [{ outcome: 'cancelled' }, { outcome: 'selected', optionId: 'no' }]);

    const broken = client.request('session/prompt', { sessionId: 'test' }, 1000);
    const rejected = assert.rejects(broken, /exited/);
    await waitPending();
    client.process.kill();
    await rejected;
    assert.equal(client.permissions.size, 0);
} finally { client.stop(); }

const calls = [];
const config = { sessionId: 'config-test', configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'old', options: [] }], client: {
    async request(method, params) {
        calls.push({ method, ...params });
        return { configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'flash', options: [] }, { id: 'effort', category: 'thought_level', type: 'select', currentValue: params.configId === 'effort' ? params.value : 'high', options: [{ value: 'low' }, { value: 'high' }] }] };
    }
} };
await configureSession(config, { model: 'flash', thoughtLevel: 'low' });
assert.deepEqual(calls.map((item) => [item.configId, item.value]), [['model', 'flash'], ['effort', 'low']]);
await assert.rejects(configureSession(config, { thoughtLevel: 'invented' }), /Unsupported thoughtLevel/);
assert.equal(calls.length, 2);
const selectionCalls = [];
const catalog = { id: 'model', type: 'select', category: 'model', options: [{ options: [{ value: 'current' }] }] };
const picker = {
    provider: 'agy', preparation: true, status: 'starting', sessionId: 'picker',
    configOptions: [{ ...catalog, currentValue: 'retired' }],
    client: {
        async request(method, args) {
            selectionCalls.push([args.configId, args.value]);
            return { configOptions: [
                { ...catalog, currentValue: 'current' },
                { id: 'effort', type: 'select', category: 'thought_level', currentValue: 'medium', options: [{ value: 'medium' }] }
            ] };
        }
    }
};
assert.equal(sessionDefaults({ defaultModel: 'retired' }, {}).model, undefined);
await configureSession(picker, {});
assert.equal(needsModelSelection(picker), true);
await assert.rejects(configureSession(picker, { model: 'retired', thoughtLevel: 'medium' }), /Unsupported model/);
assert.deepEqual(selectionCalls, []);
await configureSession(picker, { model: 'current', thoughtLevel: 'medium' });
assert.equal(needsModelSelection(picker), false);
assert.deepEqual(selectionCalls, [['model', 'current'], ['effort', 'medium']]);
picker.configOptions = [{ ...catalog, currentValue: 'current' }];
await configureSession(picker, {});
assert.equal(selectionCalls.length, 3);
assert.equal(picker.configOptions[1].currentValue, 'medium');
const local = { defaultPermissionMode: 'bypassPermissions' };
assert.equal(sessionDefaults({}, {}).permissionMode, undefined);
assert.equal(sessionDefaults(local, {}).permissionMode, 'bypassPermissions');
assert.equal(sessionDefaults(local, { permissionMode: 'plan' }).permissionMode, 'plan');
assert.equal(sessionDefaults(local, { permissionMode: 'default' }).permissionMode, 'default');
const modes = {
    id: 'mode', category: 'mode', type: 'select', currentValue: 'plan',
    options: ['plan', 'default', 'auto', 'acceptEdits', 'bypassPermissions', 'unrecognized'].map((value) => ({ value }))
};
const cc = {
    provider: 'claude', sessionId: 'mode-check', configOptions: [modes],
    client: { async request(method, params) {
        assert.equal(method, 'session/set_config_option');
        assert.equal(params.configId, 'mode');
        return { configOptions: [{ ...modes, currentValue: params.value }] };
    } }
};
await configureSession(cc, sessionDefaults(local, {}));
assert.equal(permissionChoice(cc).currentValue, 'bypassPermissions');
assert.deepEqual(permissionChoice(cc).options.map((option) => option.value), ['plan', 'default', 'auto', 'acceptEdits', 'bypassPermissions']);
for (const permissionMode of ['default', 'auto', 'acceptEdits', 'bypassPermissions']) {
    await configureSession(cc, sessionDefaults(local, { permissionMode }));
    assert.equal(permissionChoice(cc).currentValue, permissionMode);
}
await assert.rejects(configureSession(cc, { permissionMode: 'unrecognized' }), /not allowed/);
await assert.rejects(configureSession({ ...cc, provider: 'agy' }, { permissionMode: 'bypassPermissions' }), /not allowed/);
await assert.rejects(configureSession({ ...cc, configOptions: [{ ...modes, options: [{ value: 'default' }] }] }, sessionDefaults(local, {})), /Unsupported permissionMode/);
await assert.rejects(configureSession({ ...cc, client: { async request() { return { configOptions: [modes] }; } } }, sessionDefaults(local, {})), /did not confirm/);
await assert.rejects(configureSession({ ...cc, provider: 'agy' }, { permissionMode: 'auto' }), /not allowed/);
const agyMode = { ...modes, options: [...modes.options, { value: 'accept-edits' }] };
const agy = { provider: 'agy', configOptions: [agyMode], client: {
    async request(method, { value }) { return { configOptions: [{ ...agyMode, currentValue: value }] }; }
} };
await configureSession(agy, { permissionMode: 'accept-edits' });
assert.equal(permissionChoice(agy).currentValue, 'accept-edits');
assert.deepEqual(permissionChoice(agy).options.map(option => option.value), ['plan', 'default', 'accept-edits']);
await assert.rejects(configureSession(agy, { permissionMode: 'acceptEdits' }), /not allowed/);
await assert.rejects(configureSession(cc, { permissionMode: 'accept-edits' }), /not allowed/);
await assert.rejects(configureSession({ ...cc, configOptions: [{ ...modes, options: [] }] }, { permissionMode: 'auto' }), /Unsupported permissionMode/);
await assert.rejects(configureSession({ ...cc, client: { async request() { return { configOptions: [modes] }; } } }, { permissionMode: 'auto' }), /did not confirm/);
const summary = usageSummary({ events: [
    { inputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 90 },
    { inputTokens: 2, cachedReadTokens: 36, cachedWriteTokens: 2 }
].map((usage) => ({ method: 'bridge/turn_end', params: { usage } })) });
assert.equal(cacheHitRate(summary.turn), 90);
assert.equal(cacheHitRate(summary.session), 36 / 140 * 100);
assert.equal(cacheHitRate({ inputTokens: 10, cachedReadTokens: 4 }), null);
const composition = tokenComposition({ inputTokens: 100, outputTokens: 20, thoughtTokens: 10, cachedReadTokens: 80, cachedWriteTokens: 0 });
assert.equal(composition.total, 200);
assert.equal(composition.segments.reduce((sum, item) => sum + item.percent, 0), 100);
assert.equal(tokenComposition({}).segments.length, 0);
assert.equal(tokenComposition({ inputTokens: 0 }).segments[0].value, 0);
const result = { passed: true, scope: 'Local synthetic ACP stdio transport, not real upstream or Codex host acceptance', queuedRequests: 2, allowAndDeny: true, staleAndInvalidOptionsRejected: true, approvalWaitExcludedFromPromptTimeout: true, cancelAll: true, cancelRequest: true, transportFailureCleanup: true, reasoningCatalogAfterModel: true, thoughtTokensNotDoubleCounted: true };
await writeFile(new URL('work/evidence/permissions-unit.json', import.meta.url), JSON.stringify(result, null, 4));
console.log(JSON.stringify(result));
