import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { agentEnvironment } from './identity.mjs';
import { AcpSessionPool } from './acp-pool.mjs';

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
        DSH_HOME: path.join(root, 'data')
    };
}

// ACP selectors are opaque. Keep them intact across setup, worktree creation
// and recovery, including when several providers serve the same model ID.
export function dshOptions(options) {
    return options.map(option => {
        if (option.category !== 'model' || option.type !== 'select') return option;
        const choices = option.options.flatMap(group => group.options
            ? group.options.map(item => ({ ...item, group: group.name || group.group }))
            : [group]);
        return { ...option, options: choices };
    });
}

export function dshSession(pool, handlers) {
    let calls = [];
    const client = pool.acquire({
        ...handlers,
        onEvent(method, params) {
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
        const result = await request(method, params, timeout);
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

export async function acquireDsh(provider, cwd, handlers, pools) {
    const { root } = provider;
    const key = dshProfileKey(root);
    if (!pools[key]?.host) {
        await Promise.all(['tmp', 'profile', 'data'].map(dir => mkdir(path.join(root, dir), { recursive: true })));
        if (!pools[key]?.host) {
            for (const name of Object.keys(pools)) if (name.startsWith('dsh-') && !pools[name].host) delete pools[name];
            pools[key] = new AcpSessionPool({ ...provider, launchEnv: dshEnvironment(root) }, cwd);
        }
    }
    return dshSession(pools[key], handlers);
}
