// Opt-in only. Uses the authenticated AGY account and four model requests.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { AcpClient } from '../plugin/acp.mjs';
import { providers } from '../plugin/providers.mjs';
import { initializeParams } from '../plugin/identity.mjs';
import { enableImageMeters } from '../plugin/image-meter.mjs';
import { largeSample } from './multimodal-sample.mjs';

assert.ok(process.argv.includes('--live'), 'Pass --live only when authorized to use the AGY account');
const cwd = await mkdtemp(path.join(tmpdir(), 'dock-agy-meter-'));
const { agy } = await enableImageMeters(providers, { agy: true });
const bytes = largeSample(384);
const image = { type: 'image', mimeType: 'image/png', data: bytes.toString('base64') };
let client;
let toolCalls = 0;
async function open(sessionId) {
    client = new AcpClient(providers.agy.command, cwd, (method, params) => {
        if (params.update?.sessionUpdate === 'tool_call') toolCalls++;
    }, { args: [...providers.agy.args, '--disable-telemetry', '--include-default-customizations=false'] });
    const info = await client.request('initialize', initializeParams());
    console.log('AGY', info.agentInfo.version);
    const result = await client.request(sessionId ? 'session/load' : 'session/new', { cwd, sessionId, mcpServers: [] }, 60000);
    return sessionId ?? result.sessionId;
}
try {
    const sessionId = await open();
    const sizes = [];
    for (const [index, count] of [1, 1, 2, 2].entries()) {
        if (index === 3) {
            client.stop();
            await open(sessionId);
        }
        const prompt = [{ type: 'text', text: 'Synthetic attachment check ' + index + '. Do not use tools. Reply only OK.' }];
        if (index % 2 === 0) prompt.push(image);
        const result = await agy.measure(sessionId, prompt, () => client.request('session/prompt', { sessionId, prompt }, 120000));
        console.log({ index, original: bytes.length, samples: result.imageRequests });
        assert.equal(result.stopReason, 'end_turn');
        assert.equal(toolCalls, 0);
        const last = result.imageRequests.at(-1);
        assert.equal(last?.inlineCount, count);
        assert.ok(last.inlineBytes > 0);
        sizes.push(last.inlineBytes);
    }
    assert.deepEqual(sizes, [sizes[0], sizes[0], 2 * sizes[0], 2 * sizes[0]]);
} finally {
    client?.stop();
    agy.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 4 });
}
