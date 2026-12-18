// Opt-in only. One authenticated AGY prompt with synthetic data outside the workspace.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { AcpClient } from '../plugin/acp.mjs';
import { providers } from '../plugin/providers.mjs';
import { initializeParams } from '../plugin/identity.mjs';
import { enableImageMeters } from '../plugin/image-meter.mjs';
import { refreshSystemProxy } from '../plugin/system-proxy.mjs';
import { documentBlocks } from './multimodal-documents.mjs';

assert.ok(process.argv.includes('--live'), 'Pass --live only when authorized to use the AGY account');
await refreshSystemProxy();
const root = await mkdtemp(path.join(tmpdir(), 'dock-agy-docs-'));
const cwd = path.join(root, 'empty');
await mkdir(cwd);
const { agy } = await enableImageMeters(providers, { agy: true }, refreshSystemProxy);
let client, reply = '', tools = 0;
try {
    client = new AcpClient(providers.agy.command, cwd, (method, params) => {
        if (params.update?.sessionUpdate === 'tool_call') tools++;
        if (params.update?.sessionUpdate === 'agent_message_chunk') reply += params.update.content?.text || '';
    }, { args: [...providers.agy.args, '--disable-telemetry', '--include-default-customizations=false'] });
    const info = await client.request('initialize', initializeParams());
    const { sessionId } = await client.request('session/new', { cwd, mcpServers: [] }, 60000);
    const prompt = [{ type: 'text', text: 'Read the PDF and text attachment. Only return the two codes, PDF first. No tools.' },
        ...await documentBlocks(root, 'agy', info)];
    const result = await agy.measure(sessionId, prompt, () => client.request('session/prompt', { sessionId, prompt }, 60000));
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(tools, 0);
    assert.match(reply, /ORCHID-3947[\s\S]*TULIP-4562/);
    assert.ok(result.imageRequests.length && result.imageRequests.every(row => row?.inlineCount === 0 && row.inlineBytes === 0));
    console.log('AGY', info.agentInfo.version, 'PDF + text verified without tools or inline images');
} finally {
    client?.stop();
    agy.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
