import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findAgy, installationSettings } from './environment.mjs';
import { dshProvider } from './dsh.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const settings = installationSettings();
const dsh = dshProvider(settings.home);
// Keep launch commands server-owned; model callers cannot inject arbitrary executables.
export const providers = {
    ...(dsh && { dsh }),
    agy: {
        name: 'Antigravity',
        command: findAgy(settings),
        // Use the account's current default when no model was requested.
        args: ['acp']
    },
    claude: {
        name: 'Claude Code',
        defaultPermissionMode: settings.claudePermissionMode,
        command: process.execPath,
        args: [path.join(root, 'node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js')],
        // The adapter can wait up to five seconds for its cancelled turns to settle.
        sessionCloseTimeoutMs: 6000
    }
};

export function providerList() {
    return Object.entries(providers).map(([id, provider]) => ({ id, name: provider.name, defaultModel: provider.defaultModel }));
}
