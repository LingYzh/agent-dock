import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { agentEnvironment } from '../plugin/identity.mjs';
import { dshEnvironment } from '../plugin/dsh.mjs';
import { createImageMeter } from '../plugin/image-meter.mjs';
import { applyProxy, windowsProxy } from '../plugin/system-proxy.mjs';

function settings(server) {
    return windowsProxy([
        '    ProxyEnable    REG_DWORD    0x1',
        '    ProxyServer    REG_SZ    ' + server,
        '    ProxyOverride    REG_SZ    <local>;*.internal.test;localhost'
    ].join('\r\n'));
}

const env = { https_proxy: 'http://old', ALL_PROXY: 'http://old', npm_config_proxy: 'http://old', PATH: 'kept' };
applyProxy(env, windowsProxy('unavailable'));
assert.equal(env.https_proxy, 'http://old');
applyProxy(env, settings('http=one.test:80;https=two.test:3128;socks=ignored.test:1080'));
assert.deepEqual(env, {
    PATH: 'kept', HTTP_PROXY: 'http://one.test', HTTPS_PROXY: 'http://two.test:3128',
    NO_PROXY: 'localhost,127.0.0.1,::1,[::1],*.internal.test'
});
assert.equal(agentEnvironment(env).NODE_USE_ENV_PROXY, '1');
applyProxy(env, windowsProxy('    ProxyEnable    REG_DWORD    0x0'));
assert.deepEqual(env, { PATH: 'kept' });
assert.equal(agentEnvironment(env).NODE_USE_ENV_PROXY, undefined);
assert.throws(() => settings('http://user:password@invalid.test'));

// Exercise the real CONNECT path without forwarding any data outside loopback.
// Each proxy returns a distinct status so the same meter must switch routes.
const proxies = [];
const meter = await createImageMeter('agy', 'https://provider.invalid');
try {
    for (const status of [403, 503]) {
        const proxy = createServer();
        proxies.push(proxy);
        proxy.on('connect', (req, socket) => {
            assert.equal(req.url, 'provider.invalid:443');
            socket.end('HTTP/1.1 ' + status + ' Unavailable\r\nContent-Length: 0\r\n\r\n');
        });
        proxy.listen(0, '127.0.0.1');
        await once(proxy, 'listening');
        const address = '127.0.0.1:' + proxy.address().port;
        applyProxy(process.env, settings(address));
        const dsh = dshEnvironment(process.cwd());
        assert.equal(dsh.HTTPS_PROXY, 'http://' + address);
        assert.equal(dsh.NODE_USE_ENV_PROXY, '1');
        const response = await fetch(meter.url + '/check', { signal: AbortSignal.timeout(3000) });
        assert.equal(response.status, status);
        await response.body.cancel();
    }
} finally {
    meter.close();
    for (const proxy of proxies) proxy.close();
}
console.log('Windows proxy priority, bypass, direct mode, DSH fetch and relay changes passed');
