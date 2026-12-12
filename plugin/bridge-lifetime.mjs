import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { realpath, appendFile, rename, stat } from 'node:fs/promises';
import { once } from 'node:events';

// The OS owns the pipe until the bridge exits, including during journal load.
// A slow health response cannot grant another process write access.
export async function guardState(directory) {
    const resolved = await realpath(directory);
    const windows = process.platform === 'win32';
    const key = createHash('sha256').update(windows ? resolved.toLowerCase() : resolved).digest('hex');
    const server = createServer(socket => socket.destroy());
    server.listen((windows ? '\\\\.\\pipe\\' : '\0') + 'agent-dock-' + key);
    await once(server, 'listening');
    return server;
}

export function createDiagnostics(file) {
    let chain = Promise.resolve();
    let pending = 0;
    return function writeDiagnostic(entry) {
        // Optional telemetry never delays or poisons the durable session log.
        if (process.env.AGENT_DOCK_DIAGNOSTICS !== '1' || pending >= 256) return;
        pending++;
        chain = chain.then(async () => {
            const size = await stat(file).then(info => info.size, error => {
                if (error.code !== 'ENOENT') throw error;
                return 0;
            });
            if (size >= 4 * 1024 * 1024) await rename(file, file + '.previous');
            await appendFile(file, JSON.stringify(entry) + '\n');
        }).catch(error => console.warn('Diagnostics unavailable:', error.code)).finally(() => { pending--; });
    };
}

const listeners = new WeakMap();

export function wakeReaders(agent) {
    for (const finish of listeners.get(agent) || []) finish();
}

export async function waitForChange(agent, after, timeout, signal) {
    if (signal?.aborted || timeout <= 0 || agent.events.length > after || !['running', 'cancelling'].includes(agent.status)) return;
    await new Promise(resolve => {
        const readers = listeners.get(agent) ?? new Set();
        listeners.set(agent, readers);
        function finish() {
            clearTimeout(timer);
            readers.delete(finish);
            signal?.removeEventListener('abort', finish);
            resolve();
        }
        const timer = setTimeout(finish, timeout);
        readers.add(finish);
        signal?.addEventListener('abort', finish, { once: true });
    });
}
