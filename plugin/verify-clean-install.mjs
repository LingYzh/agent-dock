import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { uploadFile, discardUpload } from './upload-client.mjs';

const plugin = path.dirname(fileURLToPath(import.meta.url));
const qa = path.resolve(plugin, '../.qa');
await mkdir(qa, { recursive: true });
const root = await mkdtemp(path.join(qa, 'clean-install-'));
const user = path.join(root, 'empty user');
const local = path.join(user, 'Local');
const home = path.join(root, 'home & 空格');
await mkdir(local, { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => ['SYSTEMROOT', 'WINDIR', 'COMSPEC', 'OS', 'TEMP', 'TMP', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'].includes(key.toUpperCase())));
Object.assign(env, { PATH: path.dirname(process.execPath), USERPROFILE: user, HOME: user, LOCALAPPDATA: local, APPDATA: path.join(user, 'Roaming'), AGENT_DOCK_HOME: home });
function node(argv) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, argv, { cwd: plugin, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve(stdout) : reject(new Error(stderr || `exit ${code}`)));
    });
}
const doctor = JSON.parse(await node(['bootstrap.mjs', '--doctor']));
assert.equal(doctor.providers.antigravity.executableFound, false);
assert.equal(doctor.errors.length, 0);
const prepared = JSON.parse(await node(['bootstrap.mjs', '--prepare']));
assert.ok(prepared.runtime.startsWith(home));
// Preparation must not write a user locator unless --install was explicitly used.
await assert.rejects(readFile(path.join(local, 'AgentDock/installation.json')), { code: 'ENOENT' });
await writeFile(path.join(home, 'settings.json'), JSON.stringify({ claudePermissionMode: 'bypassPermissions', imageMeter: { claude: false } }));
const installed = JSON.parse(await node(['bootstrap.mjs', '--install']));
assert.equal(JSON.parse(await readFile(path.join(home, 'settings.json'), 'utf8')).claudePermissionMode, 'bypassPermissions');
assert.deepEqual(JSON.parse(await readFile(path.join(home, 'settings.json'), 'utf8')).imageMeter, { claude: false });
assert.equal(JSON.parse(await readFile(path.join(local, 'AgentDock/installation.json'), 'utf8')).home, home);
const firstMarker = await readFile(path.join(installed.runtime, '.ready.json'), 'utf8');
assert.equal(JSON.parse(await node(['bootstrap.mjs', '--prepare'])).runtime, prepared.runtime);
assert.equal(await readFile(path.join(installed.runtime, '.ready.json'), 'utf8'), firstMarker);
const client = new Client({ name: 'clean-profile-check', version: '1' });
let service;
try {
    // Exercise the declared launcher from an unrelated directory. This tests
    // the bootstrap, while native Codex discovery tests host path expansion.
    const { mcpServers: { agent_dock: launch } } = JSON.parse(await readFile(path.join(plugin, 'mcp.json'), 'utf8'));
    await client.connect(new StdioClientTransport({
        command: launch.command,
        args: launch.args.map(arg => arg.replace('${PLUGIN_ROOT}', () => plugin)),
        cwd: launch.cwd ?? root,
        env,
    }));
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 19);
    const download = tools.tools.find(tool => tool.name === 'agent_download');
    assert.deepEqual(download.inputSchema.required, ['id', 'seq', 'fileId', 'offset']);
    assert.equal(download.annotations.readOnlyHint, true);
    const actions = tools.tools.find(tool => tool.name === 'panel_action').inputSchema.properties.action.enum;
    assert.ok(actions.includes('save') && actions.includes('pdf'));
    assert.deepEqual(tools.tools.find(tool => tool.name === 'agent_upload')._meta.ui.visibility, ['model']);
    for (const name of ['agent_spawn', 'agent_send']) {
        const options = tools.tools.find(tool => tool.name === name).inputSchema.properties;
        assert.equal(options.attachments.maxItems, 16);
        assert.equal(options.attachments.items.properties.path.type, 'string');
    }
    assert.ok(tools.tools.find(tool => tool.name === 'agent_spawn').inputSchema.properties.provider.enum.includes('dsh'));
    const spawnOptions = tools.tools.find(tool => tool.name === 'agent_spawn').inputSchema.properties;
    const configureOptions = tools.tools.find(tool => tool.name === 'agent_configure').inputSchema.properties;
    const liveModes = ['default', 'plan', 'auto', 'acceptEdits', 'bypassPermissions', 'accept-edits'];
    assert.deepEqual(configureOptions.permissionMode.enum, liveModes);
    assert.deepEqual(spawnOptions.permissionMode.enum, [...liveModes, 'read-only', 'workspace-write', 'danger-full-access']);
    assert.deepEqual(spawnOptions.workMode.enum, ['standard', 'minimal', 'ptc', 'cordis']);
    assert.equal(spawnOptions.cwd.type, 'string');
    assert.equal(configureOptions.clearPending.type, 'boolean');
    assert.ok(!configureOptions.workMode && !configureOptions.cwd);
    for (const options of [spawnOptions, configureOptions]) assert.equal(options.modelProvider.type, 'string');
    for (const name of ['panel_action', 'panel_upload', 'panel_manage', 'panel_search', 'panel_export']) {
        assert.deepEqual(tools.tools.find(tool => tool.name === name)._meta.ui.visibility, ['app']);
    }
    const list = await client.callTool({ name: 'agent_list', arguments: {} });
    assert.ok(!list.isError);
    assert.deepEqual(list.structuredContent.agents, []);
    service = JSON.parse(await readFile(path.join(home, 'state/.local.json'), 'utf8'));
    assert.equal(service.sessionConfig, true);
    assert.equal(service.agentAttachments, true);
    async function transfer(name, args) {
        const response = await client.callTool({ name, arguments: args });
        assert.ok(!response.isError, response.content[0].text);
        return response.structuredContent;
    }
    const file = new File([new Uint8Array(100001)], 'bridge.bin');
    const receipt = await uploadFile(file, transfer);
    assert.equal(receipt.size, file.size);
    await discardUpload(receipt.id, transfer);
    assert.equal((await fetch(service.url + '/health')).status, 401);
    const missing = await client.callTool({ name: 'agent_spawn', arguments: { provider: 'agy', name: 'missing provider test' } });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /CLI was not found/);
    const panel = await client.callTool({ name: 'open_panel', arguments: {} });
    assert.ok(!panel.isError);
    assert.deepEqual(panel.structuredContent.agents, []);
    const entry = tools.tools.find(tool => tool.name === 'open_panel');
    const uri = entry._meta.ui.resourceUri;
    assert.equal(uri, 'ui://agy-acp-probe/panel-v2.html');
    assert.equal(entry._meta['openai/outputTemplate'], uri);
    const html = await client.readResource({ uri });
    assert.match(html.contents[0].text, /status-message/);
    assert.match(html.contents[0].text, /id="history-dialog"/);
    assert.match(html.contents[0].text, /provider-group/);
    assert.match(html.contents[0].text, /model-filter/);
    assert.match(html.contents[0].text, /id="assigned-tools"/);
    assert.doesNotMatch(html.contents[0].text, /id="session-setup"/);
    const result = { passed: true, emptyProfile: true, missingAgyActionable: true, noLoginOrCCSRequiredForPanel: true, customPathWithSpacesAndUnicode: true, installIdempotent: true, liveSessions: 0, promptsSent: 0 };
    await writeFile(path.join(qa, 'clean-install-result.json'), JSON.stringify(result, null, 4));
    console.log(JSON.stringify(result));
} finally {
    await client.close();
    if (service) process.kill(service.pid);
}
