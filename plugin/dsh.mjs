import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { agentEnvironment } from './identity.mjs';
import { AcpSessionPool } from './acp-pool.mjs';
import { dshModes, dshRoute, dshWorkModes } from './session-config.mjs';

// A separate install, owned by Agent Dock. Never resolve dsh or Node from PATH.
export function dshProvider(home) {
    const root = path.join(home, 'dsh');
    const command = path.join(root, 'node_modules/node-win-x64/bin/node.exe');
    const cli = path.join(root, 'node_modules/@deepseek-ai/dsh/lib/bin.js');
    if (![command, cli].every(existsSync)) return undefined;
    return { name: 'DeepSeek Harness', root, command, args: [cli, 'acp'], sessionCloseTimeoutMs: 6000 };
}

export function dshEnvironment(root) {
    const env = agentEnvironment();
    for (const key of Object.keys(env)) {
        if (/^(?:ANTHROPIC|GEMINI|CLAUDE|GOOGLE|CLOUDSDK)_/i.test(key)) delete env[key];
    }
    const home = path.join(root, 'profile');
    const temp = path.join(root, 'tmp');
    return {
        ...env, USERPROFILE: home, HOME: home, HOMEDRIVE: path.parse(home).root.slice(0, 2), HOMEPATH: home.slice(2),
        APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'),
        TEMP: temp, TMP: temp, TMPDIR: temp, XDG_CACHE_HOME: path.join(root, 'cache'),
        npm_config_cache: path.join(root, 'npm-cache'), PNPM_HOME: path.join(root, 'pnpm'),
        DSH_HOME: path.join(root, 'data'),
        NODE_USE_SYSTEM_CA: '1'
    };
}

// ACP selectors are opaque. Keep them intact across setup, worktree creation
// and recovery, including when several providers serve the same model ID.
export function dshOptions(options) {
    return options.map(option => {
        if (option.category !== 'model' || option.type !== 'select') return option;
        const choices = option.options.flatMap(group => group.options
            ? group.options.map(item => ({ ...item, group: group.name || group.group }))
            : [group]).map(item => ({ ...item, modelProvider: dshRoute(item.value)?.[0] }));
        return { ...option, options: choices };
    });
}

export function dshSession(pool, handlers, launch) {
    let calls = [];
    let confirmed;
    const client = pool.acquire({
        ...handlers,
        onEvent(method, params) {
            if (method === 'dock/dsh_launch') {
                confirmed = params;
                return;
            }
            if (method === 'dock/dsh_usage') {
                calls.push(params.usage);
                return;
            }
            if (params?.update?.sessionUpdate === 'config_option_update') {
                params.update.configOptions = dshOptions(params.update.configOptions);
            }
            handlers.onEvent(method, params);
        }
    });
    const request = client.request.bind(client);
    client.request = async function dshRequest(method, params, timeout) {
        if (method === 'session/prompt') calls = [];
        const opening = launch && ['session/new', 'session/resume', 'session/load'].includes(method);
        if (opening) confirmed = undefined;
        const result = await request(method, params, timeout ?? (method === 'initialize' ? 60000 : undefined));
        if (opening) {
            if (!confirmed || confirmed.sessionId !== (result.sessionId ?? params.sessionId) ||
                confirmed.workMode !== launch.workMode || !dshModes.includes(confirmed.permissionMode) ||
                (launch.permissionMode !== undefined && confirmed.permissionMode !== launch.permissionMode)) {
                throw new Error('DSH 未确认所选权限或工作模式，请检查本机 ACP 与原生预设是否兼容');
            }
            result.dshLaunch = { permissionMode: confirmed.permissionMode, workMode: confirmed.workMode };
        }
        if (result.configOptions) result.configOptions = dshOptions(result.configOptions);
        if (method === 'session/prompt' && calls.length) {
            result.requests = calls;
            result.usage = {};
            for (const key of ['inputTotalTokens', 'inputTokens', 'outputTokens', 'totalTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens']) {
                if (calls.every(call => Number.isFinite(call[key]))) result.usage[key] = calls.reduce((sum, call) => sum + call[key], 0);
            }
        }
        return result;
    };
    return client;
}

// DSH's ACP profile does not enable hot reload by default. A changed native
// patch or plugin manifest starts a new pool without disrupting existing turns.
export function dshProfileKey(root) {
    const hash = createHash('sha256');
    for (const file of ['profiles/acp/package.json', 'profiles/acp/cordis.yml', 'profiles/acp/cordis.patch.yml', 'cordis.patch.yml']) {
        const target = path.join(root, 'data', file);
        if (existsSync(target)) hash.update(file).update(readFileSync(target));
    }
    // .env is loaded by DSH at startup. Only inspect metadata, never the key values.
    const env = statSync(path.join(root, 'data', '.env'), { throwIfNoEntry: false });
    if (env) hash.update('.env').update(String(env.mtimeMs));
    return 'dsh-' + hash.digest('hex');
}

function presetPath(root, workMode) {
    return path.join(root, 'node_modules/@deepseek-ai/dsh-web-app/presets', workMode + '.patch.yml');
}

export function installedWorkModes(root) {
    return dshWorkModes.filter(mode => existsSync(presetPath(root, mode)));
}

export function dshProcess(provider, launch, resume) {
    const args = [...provider.args];
    const launchEnv = dshEnvironment(provider.root);
    if (launch?.permissionMode !== undefined) {
        if (!dshModes.includes(launch.permissionMode)) throw new Error('Unsupported DSH permissionMode');
        launchEnv.DSH_PERMISSION_MODE = launch.permissionMode;
    }
    if (launch?.workMode !== undefined) {
        if (!dshWorkModes.includes(launch.workMode)) throw new Error('Unsupported DSH workMode');
        const preset = presetPath(provider.root, launch.workMode);
        if (!existsSync(preset)) throw new Error('当前 DSH 未安装原生预设 ' + launch.workMode);
        launchEnv.AGENT_DOCK_DSH_WORK_MODE = launch.workMode;
        args.push('--patch', path.join(import.meta.dirname, 'dsh-preset.yml'), '--patch', preset);
    }
    if (resume) launchEnv.AGENT_DOCK_DSH_RESUME = JSON.stringify(resume);
    if (launch || resume) args.push('--patch', path.join(import.meta.dirname, 'dsh-launch.yml'));
    return { ...provider, args, launchEnv };
}

export async function acquireDsh(provider, cwd, handlers, pools, launch, resume) {
    const { root } = provider;
    // DSH derives its sandbox root from process.cwd(), even when ACP also
    // receives a per-session cwd. Never share a host across these boundaries.
    const profile = dshProfileKey(root);
    // Node reads proxy variables at process startup. A new route needs a new
    // child, but it does not invalidate the user's confirmed model selection.
    const route = createHash('sha256').update(JSON.stringify([
        process.env.HTTP_PROXY, process.env.HTTPS_PROXY, process.env.NO_PROXY
    ])).digest('hex');
    const key = profile + route + JSON.stringify([cwd, launch?.permissionMode, launch?.workMode, resume]);
    if (!pools[key]?.host) {
        await Promise.all(['tmp', 'profile', 'data'].map(dir => mkdir(path.join(root, dir), { recursive: true })));
        if (!pools[key]?.host) {
            for (const name of Object.keys(pools)) if (name.startsWith('dsh-') && !pools[name].host) delete pools[name];
            pools[key] = new AcpSessionPool(dshProcess(provider, launch, resume), cwd);
        }
    }
    const client = dshSession(pools[key], handlers, launch);
    client.profile = profile;
    client.resume = resume;
    return client;
}
