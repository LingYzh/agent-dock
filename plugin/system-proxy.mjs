import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'];

function endpoint(address) {
    if (!address) return;
    // A Windows "https=host:port" entry selects the destination protocol.
    // The proxy itself normally accepts HTTP CONNECT.
    const url = new URL(address.includes('://') ? address : 'http://' + address);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) throw new Error('Unsupported proxy');
    return url.origin;
}

export function windowsProxy(output) {
    const values = {};
    for (const line of output.split(/\r?\n/)) {
        const match = /^\s*Proxy(Enable|Server|Override)\s+REG_(?:DWORD|SZ)\s+(.+?)\s*$/i.exec(line);
        if (match) values[match[1].toLowerCase()] = match[2];
    }
    if (!values.enable) return;
    if (Number(values.enable) === 0) return {};
    if (!values.server) return;
    const routes = {};
    for (const entry of values.server.split(';')) {
        const parts = entry.trim().split('=');
        if (parts.length === 1 && parts[0]) routes.http = routes.https = parts[0];
        else if (/^https?$/i.test(parts[0])) routes[parts[0].toLowerCase()] = parts[1]?.trim();
    }
    if (!routes.http && !routes.https) return;
    const bypass = (values.override || '').split(';').map(item => item.trim())
        .filter(item => item && !item.startsWith('<'));
    return {
        HTTP_PROXY: endpoint(routes.http),
        HTTPS_PROXY: endpoint(routes.https),
        NO_PROXY: [...new Set([...loopback, ...bypass])].join(',')
    };
}

// Run only inside the private service. Never modify the desktop, user registry
// or the caller's environment. A disabled manual proxy means direct access.
export function applyProxy(env, proxy) {
    if (!proxy) return;
    for (const name of Object.keys(env)) {
        if (/^(?:(?:https?|all|no)_proxy|npm_config_(?:(?:https?|no)_)?proxy)$/i.test(name)) delete env[name];
    }
    for (const [name, value] of Object.entries(proxy)) if (value) env[name] = value;
}

let pending;
let checkedAt = -Infinity;
export async function refreshSystemProxy() {
    if (process.platform !== 'win32' || !process.env.SystemRoot) return;
    if (pending) return pending;
    // A single session can trigger many concurrent discovery and service calls.
    if (performance.now() - checkedAt < 2000) return;
    checkedAt = performance.now();
    const reg = path.join(process.env.SystemRoot, 'System32', 'reg.exe');
    pending = run(reg, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
        '/f', 'Proxy*', '/v'], { windowsHide: true, timeout: 2000 })
        .then(({ stdout }) => applyProxy(process.env, windowsProxy(stdout)))
        .catch(() => {
            // Keep the last usable environment if the registry is unavailable.
        })
        .finally(() => { pending = undefined; });
    return pending;
}
