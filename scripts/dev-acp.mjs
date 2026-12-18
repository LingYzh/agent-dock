import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';

const provider = process.argv[2];
const dsh = provider === 'dsh';
const meters = new Map();
const model = dsh ? JSON.stringify(['fixture', 'offline']) : 'offline';
const configOptions = [
    { type: 'select', category: 'model', id: 'model', currentValue: model, options: [{ value: model, name: '本机模拟 · 不调用模型' }] },
    { type: 'select', category: 'mode', id: 'mode', currentValue: 'default', options: [{ value: 'default', name: '默认' }] }
];
function send(message) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}
for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    const sessionId = params?.sessionId || randomUUID();
    let result = {};
    if (method === 'initialize') {
        result = { protocolVersion: 1, agentInfo: { name: 'dock-web-fixture', version: 'dev' },
            agentCapabilities: { loadSession: true, promptCapabilities: { image: true, audio: provider === 'agy', embeddedContext: true } } };
    } else if (['session/new', 'session/load', 'session/resume'].includes(method)) {
        if (process.argv.includes('--test-meter')) {
            const url = params._meta.claudeCode.options.settings.env.ANTHROPIC_BASE_URL;
            if (new URL(url).hostname !== '127.0.0.1') throw new Error('Expected loopback meter');
            meters.set(sessionId, url);
        }
        if (dsh) send({ method: 'dock/dsh_launch', params: { sessionId, permissionMode: process.env.DSH_PERMISSION_MODE,
            workMode: process.env.AGENT_DOCK_DSH_WORK_MODE } });
        result = { sessionId, configOptions };
    } else if (method === 'session/set_config_option') {
        result = { configOptions };
    } else if (method === 'session/prompt') {
        if (meters.has(sessionId)) {
            const content = params.prompt.map(block => block.type !== 'image' ? block :
                { type: 'image', source: { type: 'base64', data: block.data } });
            await fetch(meters.get(sessionId) + '/v1/messages', {
                method: 'POST', headers: { 'x-claude-code-session-id': sessionId },
                body: JSON.stringify({ messages: [{ role: 'user', content }], tools: [{ name: 'fixture' }] })
            });
        }
        const blocks = params.prompt.map(block => {
            if (block.type === 'text') return block.text.startsWith('附件路径：') ? '路径' : '文字';
            const media = block.resource || block;
            return media.mimeType + ' · ' + Buffer.byteLength(media.blob || media.data, 'base64') + ' B';
        });
        const text = '本机模拟，未访问外部模型。收到 ' + blocks.join('、') + '。';
        if (params.prompt[0]?.text === 'fixture-return') {
            send({ method: 'session/update', params: { sessionId, update: {
                sessionUpdate: 'agent_message_chunk', content: { type: 'resource',
                    resource: { uri: 'attachment://local/result.txt', text: '合成返回内容 <b>safe</b>' } }
            } } });
        }
        send({ method: 'session/update', params: { sessionId, update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }
        } } });
        result = { stopReason: 'end_turn' };
    }
    send({ id, result });
}
