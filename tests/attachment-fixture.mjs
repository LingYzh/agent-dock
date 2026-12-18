import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export async function fixture() {
    const home = await mkdtemp(path.join(tmpdir(), 'dock-attachment-test-'));
    const workspace = path.join(home, 'work/fixture');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|TEMP|TMP)$/i.test(key)));
    Object.assign(env, { AGY_BIN: process.execPath, AGENT_DOCK_HOME: home, AGENT_DOCK_STATE_DIR: home,
        HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home });
    await mkdir(workspace, { recursive: true });
    await writeFile(path.join(workspace, 'acp'), String.raw`
const { createInterface } = require('node:readline');
const { appendFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
function send(data) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n'); }
createInterface({ input: process.stdin }).on('line', line => {
    const { method, params, id, result } = JSON.parse(line);
    if (!method) {
        appendFileSync('decisions', JSON.stringify(result) + '\n');
        return;
    }
    const sessionId = params.sessionId || randomUUID();
    function emit(content) {
        send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content } } });
    }
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (method === 'session/new' || method === 'session/load') {
        if (method === 'session/load') emit({ type: 'text', text: 'REPLAY\n[[dock-file:ignored.txt]]' });
        send({ id, result: { sessionId, configOptions: [] } });
    } else if (method === 'session/prompt') {
        appendFileSync('prompts', JSON.stringify(params.prompt) + '\n');
        if (params.prompt[0].text === 'wait for approval') {
            send({ method: 'session/request_permission', id: 311, params: { sessionId,
                options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }],
                toolCall: { toolCallId: 'read', title: 'Read', rawInput: { path: params.prompt[1].text } } } });
            return;
        }
        emit({ type: 'resource', resource: { uri: 'attachment://local/out.txt', text: 'synthetic-result' } });
        send({ id, result: { stopReason: 'end_turn' } });
    } else send({ id, result: {} });
});
`);
    let service, local;
    async function stop() {
        if (service?.exitCode === null && !service.signalCode) {
            const stopped = once(service, 'exit');
            service.kill();
            await stopped;
        }
    }
    async function start(script = fileURLToPath(new URL('../plugin/service.mjs', import.meta.url))) {
        await stop();
        service = spawn(process.execPath, [script], { env, cwd: workspace, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
        for (let i = 0; i < 250; i++) {
            if (service.exitCode !== null) break;
            try { local = JSON.parse(await readFile(path.join(home, '.local.json'), 'utf8')); } catch {}
            if (local?.pid === service.pid) return local;
            await delay(40);
        }
        throw new Error('Isolated service did not start');
    }
    async function call(name, args, signal) {
        const response = await fetch(local.url + '/tool', { method: 'POST', signal,
            headers: { Authorization: 'Bearer ' + local.token }, body: JSON.stringify({ name, arguments: args }) });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error);
        return data;
    }
    async function close() {
        await stop();
        await rm(home, { recursive: true, force: true, maxRetries: 5 });
    }
    return { home, workspace, env, start, stop, call, close };
}
