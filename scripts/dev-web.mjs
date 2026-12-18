// Run the built panel and real bridge against local ACP fixtures only.
// Keep auth in the ignored launch file, out of console output and chat.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';

const home = process.send ? await mkdtemp(path.join(tmpdir(), 'dock-test-web-')) :
    fileURLToPath(new URL('../.qa/web-dev/', import.meta.url));
process.env.AGENT_DOCK_HOME = home;
process.env.AGENT_DOCK_STATE_DIR = home;
const { providers } = await import('../plugin/providers.mjs');
const preset = path.join(home, 'node_modules/@deepseek-ai/dsh-web-app/presets');
await mkdir(preset, { recursive: true });
await writeFile(path.join(preset, 'standard.patch.yml'), '# Fixture only\n');
for (const key of ['agy', 'claude', 'dsh']) {
    providers[key] = {
        name: 'Web fixture ' + key, root: home, command: process.execPath,
        args: [fileURLToPath(new URL('./dev-acp.mjs', import.meta.url)), key]
    };
}
if (process.send) {
    // Exercise the real counter and panel sync without a provider account.
    const sink = createServer((req, res) => {
        req.resume();
        req.on('end', () => res.end('{}'));
    });
    sink.listen(0, '127.0.0.1');
    await once(sink, 'listening');
    const claudeBaseUrl = 'http://127.0.0.1:' + sink.address().port;
    await writeFile(path.join(home, 'settings.json'), JSON.stringify({ imageMeter: { claude: true, claudeBaseUrl } }));
    providers.claude.args.push('--test-meter');
}
await import('../plugin/service.mjs');
for (let attempt = 0; attempt < 100; attempt++) {
    const local = await readFile(path.join(home, '.local.json'), 'utf8').catch(() => '');
    if (local.endsWith('}') && JSON.parse(local).pid === process.pid) {
        const { url, token } = JSON.parse(local);
        if (process.send) {
            process.send({ home, url, token });
            break;
        }
        const entry = path.join(home, 'open.html');
        await writeFile(entry, '<!doctype html><meta name="referrer" content="no-referrer"><script>location.replace(' +
            JSON.stringify(url + '/#' + token) + ')</script>');
        console.log('Offline ACP fixtures only. Open ' + entry + ' locally. Ctrl+C to stop.');
        break;
    }
    await delay(50);
}
