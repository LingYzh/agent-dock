// Optional integration test. Use a fresh Chromium profile and an isolated
// fixture service. Never drive the user's browser or installed plugin.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readdir, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { sampleImage, largeSample, samplePdf } from './multimodal-sample.mjs';
import { sampleAudio, sampleVideo } from './media-sample.mjs';

const { chromium } = await import(process.env.DOCK_PLAYWRIGHT ? pathToFileURL(process.env.DOCK_PLAYWRIGHT) : 'playwright-core');
const server = fork(new URL('../scripts/dev-web.mjs', import.meta.url), { windowsHide: true });
let browser;
let home;
try {
    const [fixture] = await once(server, 'message', { signal: AbortSignal.timeout(15000) });
    home = fixture.home;
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const page = await browser.newPage({ viewport: { width: 360, height: 780 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(10000);
    await page.addInitScript(token => sessionStorage.setItem('probe-token', token), fixture.token);
    const blocked = process.argv.includes('--block-media');
    if (blocked || process.argv.includes('--restrict-media')) {
        // Some hosts allow data URLs for images only.
        await page.route(fixture.url + '/', async route => {
            const response = await route.fetch();
            await route.fulfill({ response, headers: {
                ...response.headers(), 'content-security-policy': 'img-src data:; media-src ' + (blocked ? "'none'" : 'data:')
            } });
        });
    }
    if (blocked) {
        // Check actual decoded samples and teardown, independent of device volume.
        await page.addInitScript(() => {
            const start = AudioBufferSourceNode.prototype.start;
            window.playedSamples = [];
            AudioBufferSourceNode.prototype.start = function startBuffer(...args) {
                start.apply(this, args);
                if (this.buffer.getChannelData(0).some(value => Math.abs(value) > 0.01)) {
                    window.playedSamples.push(this.context);
                }
            };
        });
    }
    await page.goto(fixture.url);
    const select = key => page.locator(key);
    async function pickFiles(files) {
        const picker = page.waitForEvent('filechooser');
        await select('#attach').click();
        await (await picker).setFiles(files);
    }
    await select('#start').click();
    await select('#harness').click();
    await page.getByRole('option', { name: /Antigravity/ }).click();
    await select('#model').filter({ hasText: '本机模拟' }).waitFor();
    const image = { name: 'small.png', mimeType: 'image/png', buffer: sampleImage() };
    const large = { name: 'large.png', mimeType: 'image/png', buffer: largeSample() };
    const text = { name: 'text.txt', mimeType: 'text/plain', buffer: Buffer.from('<img src=x>') };
    // Drop the end of a successful JSON response after the server has staged
    // the upload. A retry must use the same ID and leave no extra draft.
    const starts = [];
    async function interruptReceipt(route) {
        const post = route.request().postDataJSON();
        if (post.name !== 'panel_upload' || post.arguments.action !== 'begin') return route.continue();
        const response = await route.fetch();
        starts.push((await response.json()).uploadId);
        if (starts.length === 1) return route.fulfill({ response, body: '{"uploadId":' });
        return route.fulfill({ response });
    }
    await page.route(fixture.url + '/tool', interruptReceipt);
    await pickFiles([image, text, large]);
    await select('[aria-label="移除 text.txt"]').waitFor();
    await select('[aria-label="移除 large.png"]').waitFor();
    await select('#image-strip canvas').nth(1).waitFor();
    await page.unroute(fixture.url + '/tool', interruptReceipt);
    assert.ok(starts.length >= 2 && starts[0] && starts[0] === starts[1]);
    for (const name of ['large.png', 'text.txt']) {
        const remove = select('[aria-label="移除 ' + name + '"]');
        for (const hover of [false, true]) {
            if (hover) await remove.hover();
            const offset = await remove.evaluate(button => {
                const outer = button.getBoundingClientRect();
                const icon = button.querySelector('svg').getBoundingClientRect();
                return Math.hypot(outer.left + outer.width / 2 - icon.left - icon.width / 2,
                    outer.top + outer.height / 2 - icon.top - icon.height / 2);
            });
            assert.ok(offset < 0.5, name + ' remove icon offset ' + offset);
        }
    }
    assert.deepEqual(await select('#image-strip canvas').first().evaluate(canvas =>
        [...canvas.getContext('2d').getImageData(144, 144, 1, 1).data]), [224, 0, 151, 255]);
    assert.match(await select('#image-warnings').innerText(), /图 2 .*单张超过 2 MiB/);
    assert.equal(await select('#image-strip select').nth(1).locator('option:checked').innerText(), '自动 · 路径');
    await select('#image-strip select').nth(1).selectOption('inline');
    assert.match(await select('#image-warnings').innerText(), /单张超过 2 MiB/);
    assert.match(await select('#image-budget summary').innerText(), /3\.01 MiB/);
    await select('[aria-label="移除 large.png"]').click();
    await select('#image-warnings').waitFor({ state: 'hidden' });
    assert.match(await select('#image-budget').innerText(), /历史 0 B/);
    await select('[aria-label="预览 small.png"]').click();
    await page.waitForFunction(() => document.querySelector('#media-content img')?.naturalWidth === 800);
    await select('#media-dialog [data-dismiss]').click();
    await select('#media-dialog').waitFor({ state: 'hidden' });
    await select('[aria-label="预览 text.txt"]').click();
    assert.equal(await select('#media-content pre').innerText(), '<img src=x>');
    assert.equal(await select('#media-content img').count(), 0);
    await select('#media-dialog [data-dismiss]').click();
    await select('#media-dialog').waitFor({ state: 'hidden' });
    await select('#send').click();
    await select('button.sent-file').filter({ hasText: image.name }).click();
    await page.waitForFunction(() => document.querySelector('#media-content img')?.naturalWidth === 800 ||
        document.querySelector('#media-content').textContent.includes('无法'));
    assert.equal(await select('#media-content img').count(), 1, await select('#media-content').innerText());
    if (process.argv.includes('--restrict-media')) {
        assert.ok(await select('#media-content img').evaluate(node => node.src.startsWith('data:image/png;base64,')));
    }
    await select('#media-reuse').click();
    await select('[aria-label="移除 small.png"]').waitFor();
    await select('#image-strip canvas').waitFor();
    assert.match(await select('#image-budget').innerText(), /历史 未知/);
    const mode = select('[aria-label="small.png 发送方式"]');
    assert.match(await mode.locator('option:checked').innerText(), /自动 · 路径/);
    await mode.selectOption('inline');
    assert.match(await select('.file-warning').innerText(), /重传量未知/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await select('[aria-label="移除 small.png"]').click();
    await select('#attachments').waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 1200, height: 900 });
    await select('button.sent-file').filter({ hasText: text.name }).click();
    assert.equal(await select('#media-content pre').innerText(), '<img src=x>');
    assert.deepEqual(await readdir(path.join(home, 'work/attachments/pending')), []);
    await select('#media-dialog [data-dismiss]').click();
    await select('#media-dialog').waitFor({ state: 'hidden' });
    const wave = sampleAudio();
    const video = sampleVideo('webm');
    await page.evaluate(({ wave, video }) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([wave], 'tone.wav', { type: 'audio/wav' }));
        transfer.items.add(new File([video], 'clip.webm', { type: 'video/webm' }));
        document.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    }, { wave: new Uint8Array(wave), video: new Uint8Array(video) });
    await pickFiles({ name: 'movie.mp4', mimeType: 'video/mp4', buffer: sampleVideo('mp4') });
    const media = [['tone.wav', 'audio'], ['clip.webm', 'video'], ['movie.mp4', 'video']];
    async function checkPlayback(name, type, reuse) {
        if (blocked) {
            const toggle = select('.media-controls button');
            const canvas = select('#media-content canvas');
            await page.waitForFunction(() => document.querySelector('.media-controls') ||
                document.querySelector('#media-content').textContent.includes('无法'));
            assert.equal(await toggle.count(), 1, name + ' ' + await select('#media-content').innerText());
            if (type === 'video') {
                assert.ok(await canvas.evaluate(node => node.getContext('2d').getImageData(10, 10, 1, 1).data[0] > 220));
            }
            const before = await page.evaluate(() => window.playedSamples.length);
            await toggle.click();
            await page.waitForFunction(() => document.querySelector('.media-controls input').valueAsNumber > 0.1);
            if (!name.endsWith('.mp4')) await page.waitForFunction(count => window.playedSamples.length > count, before);
            if (type === 'video' && !reuse) {
                await page.waitForFunction(node => node.getContext('2d').getImageData(10, 10, 1, 1).data[2] > 220,
                    await canvas.elementHandle(), { timeout: 4000 });
            }
            await toggle.click();
            assert.equal(await toggle.innerText(), '播放');
            if (type === 'video') {
                await select('.media-controls input').evaluate(node => {
                    node.value = '2.7';
                    node.dispatchEvent(new Event('input'));
                    node.dispatchEvent(new Event('change'));
                });
                await page.waitForFunction(node => node.getContext('2d').getImageData(10, 10, 1, 1).data[2] > 220, await canvas.elementHandle());
            }
            await toggle.click();
            const button = await toggle.elementHandle();
            await select(reuse ? '#media-reuse' : '#media-dialog [data-dismiss]').click();
            await select('#media-dialog').waitFor({ state: 'hidden' });
            assert.equal(await button.evaluate(node => node.textContent), '播放');
            await page.waitForFunction(() => window.playedSamples.every(context => context.state === 'closed'));
            await button.dispose();
            return;
        }
        const player = select('#media-content ' + type);
        await page.waitForFunction(tag => document.querySelector('#media-content ' + tag)?.readyState >= 2 ||
            document.querySelector('#media-content').textContent.includes('无法'), type);
        assert.equal(await player.count(), 1, name + ' ' + await select('#media-content').innerText());
        const handle = await player.elementHandle();
        await handle.evaluate(async node => {
            node.muted = true;
            await node.play();
        });
        await page.waitForFunction(node => node.currentTime > 0.1 && !node.paused, handle);
        if (type === 'video') assert.equal(await handle.evaluate(node => node.videoWidth), 320);
        if (reuse) await select('#media-reuse').click();
        else await select('#media-dialog [data-dismiss]').click();
        await select('#media-dialog').waitFor({ state: 'hidden' });
        await page.waitForFunction(node => node.paused && !node.hasAttribute('src'), handle, { timeout: 1500 });
        await handle.dispose();
    }
    for (const [name, type] of media) {
        await select('[aria-label="移除 ' + name + '"]').waitFor();
        const picker = select('[aria-label="' + name + ' 发送方式"]');
        assert.equal(await picker.inputValue(), 'path');
        await picker.selectOption('inline');
        await select('[aria-label="预览 ' + name + '"]').click();
        await checkPlayback(name, type, false);
    }
    await select('#send').click();
    await select('.message.assistant').filter({ hasText: /audio\/wav.*video\/webm.*video\/mp4/ }).waitFor();
    for (const [name, type] of media) {
        await select('button.sent-file').filter({ hasText: name }).click();
        await checkPlayback(name, type, true);
        assert.equal(await select('[aria-label="' + name + ' 发送方式"]').inputValue(), 'path');
    }
    assert.equal(await select('#image-budget').isVisible(), false);
    await select('#send').click();
    await select('.message.assistant').filter({ hasText: /路径、路径、路径/ }).waitFor();
    if (blocked) {
        await pickFiles({ name: 'bad.mp4', mimeType: 'video/mp4', buffer: Buffer.from('invalid') });
        await select('[aria-label="预览 bad.mp4"]').click();
        await select('#media-content').filter({ hasText: '无法' }).waitFor();
        assert.equal(await select('.media-controls').count(), 0);
        await select('#media-dialog [data-dismiss]').click();
        await select('#media-dialog').waitFor({ state: 'hidden' });
        await select('[aria-label="移除 bad.mp4"]').click();
    }
    for (const [harness, expected] of [['DeepSeek Harness', 'DSH · fixture'], ['Claude Code', 'Claude Code']]) {
        await select('#create').click();
        await select('#harness').click();
        await page.getByRole('option', { name: new RegExp(harness) }).click();
        await select('#model').filter({ hasText: '本机模拟' }).waitFor();
        await pickFiles(image);
        await select('[aria-label="移除 small.png"]').waitFor();
        assert.ok((await select('#image-budget').innerText()).includes(expected));
        await select('#send').click();
        await select('.message.assistant').filter({ hasText: 'image/png' }).waitFor();
    }
    await pickFiles(image);
    await select('[aria-label="移除 small.png"]').waitFor();
    await select('#image-budget summary').click();
    await select('#image-measured').filter({ hasText: '上次主请求 · Messages · 内联 1 张' }).waitFor();
    assert.match(await select('#image-budget').innerText(), /历史 未知/);
    await page.setViewportSize({ width: 360, height: 560 });
    await pickFiles(Array.from({ length: 4 }, (_, index) => ({ ...image, name: 'extra-' + index + '.png' })));
    await select('[aria-label="移除 extra-3.png"]').waitFor();
    await select('#image-strip canvas').nth(4).waitFor();
    assert.ok(await select('#image-strip').evaluate(node => node.scrollWidth > node.clientWidth));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal((await select('#image-warnings').innerText()).match(/历史图片重传量未知/g)?.length, 1);
    await select('[aria-label="extra-3.png 发送方式"]').selectOption('inline');
    assert.match(await select('#image-budget summary').innerText(), /本轮图片 10 KiB/);
    for (let i = 3; i >= 0; i--) await select('[aria-label="移除 extra-' + i + '.png"]').click();
    await page.setViewportSize({ width: 1200, height: 900 });
    await select('[aria-label="移除 small.png"]').click();
    await select('#manage').click();
    await select('[data-open-view="usage"]').click();
    await select('#usage').filter({ hasText: '图片传输' }).waitFor();
    assert.match(await select('#usage').innerText(), /9,?920 B/);
    await select('#manage').click();
    await select('#archive').click();
    await select('#archive').waitFor({ state: 'hidden' });
    await select('#create').click();
    await page.setViewportSize({ width: 360, height: 640 });
    await select('#library-open').click();
    const archived = select('#library-files article').filter({ hasText: '已归档' }).filter({ hasText: 'small.png' });
    await archived.locator('.library-name').click();
    await page.waitForFunction(() => document.querySelector('#media-content img')?.naturalWidth === 800);
    await select('#media-reuse').click();
    await select('#attachment-library').waitFor({ state: 'hidden' });
    await select('#image-strip canvas').waitFor();
    assert.equal(await select('[aria-label="small.png 发送方式"]').inputValue(), 'auto');
    await select('#library-open').click();
    await archived.waitFor();
    const total = await select('#library-total').innerText();
    assert.match(total, /归档占用 10 KiB/);
    assert.equal(await select('#library-files article').filter({ hasText: '未归档' }).locator('[aria-label^="清理"]').count(), 0);
    const clean = select('#library-files [aria-label="清理 small.png"]');
    await clean.click();
    await select('#library-files').getByRole('button', { name: '取消' }).click();
    assert.equal(await select('#library-total').innerText(), total);
    await clean.click();
    await select('.confirm-remove').click();
    await select('#library-total').filter({ hasText: '归档占用 0 B' }).waitFor();
    await select('#attachment-library [data-dismiss]').click();
    await select('#attachment-library').waitFor({ state: 'hidden' });
    await select('.image-tile .file-name').click();
    await page.waitForFunction(() => document.querySelector('#media-content img')?.naturalWidth === 800);
    await select('#media-dialog [data-dismiss]').click();
    await select('[aria-label="移除 small.png"]').click();
    const pdf = { name: 'sheet.pdf', mimeType: 'application/pdf', buffer: samplePdf(true) };
    for (const [index, harness] of ['DeepSeek Harness', 'Claude Code', 'Antigravity'].entries()) {
        // The library check leaves a new draft open at sidebar width.
        if (index > 0) {
            await page.setViewportSize({ width: 1200, height: 900 });
            await select('#create').click();
            await page.setViewportSize({ width: 360, height: 640 });
        }
        await select('#harness').click();
        await page.getByRole('option', { name: new RegExp(harness) }).click();
        await select('#model').filter({ hasText: '本机模拟' }).waitFor();
        await pickFiles([pdf, text]);
        await select('[aria-label="移除 text.txt"]').waitFor();
        const sheetMode = select('[aria-label="sheet.pdf 发送方式"]');
        const textMode = select('[aria-label="text.txt 发送方式"]');
        assert.equal(await sheetMode.inputValue(), 'path');
        assert.equal(await textMode.inputValue(), 'path');
        const pathOnly = harness === 'DeepSeek Harness';
        assert.equal(await sheetMode.isDisabled(), pathOnly);
        if (!pathOnly) await sheetMode.selectOption('inline');
        await textMode.selectOption('inline');
        assert.equal(await select('#image-budget').isVisible(), false);
        await select('#send').click();
        const expected = pathOnly ? '路径、文字' : 'application/pdf · ' + pdf.buffer.length + ' B、文字';
        await select('.message.assistant').filter({ hasText: expected }).waitFor();
    }
    await pickFiles({ ...pdf, name: 'broken.pdf', buffer: Buffer.from('not a PDF') });
    await select('[aria-label="移除 broken.pdf"]').waitFor();
    const brokenMode = select('[aria-label="broken.pdf 发送方式"]');
    await brokenMode.selectOption('inline');
    await select('#send').click();
    await select('#error').filter({ hasText: '缺少 PDF' }).waitFor();
    assert.equal(await brokenMode.inputValue(), 'inline');
    await brokenMode.selectOption('path');
    await select('#send').click();
    await select('.message.assistant').filter({ hasText: '收到 路径。' }).waitFor();
    await select('button.sent-file').filter({ hasText: 'sheet.pdf' }).click();
    // Windows applies the display scale to the requested render dimensions.
    await page.waitForFunction(() => {
        const image = document.querySelector('.pdf-page');
        return image?.naturalHeight >= 1080 && Math.abs(image.naturalWidth / image.naturalHeight - 612 / 792) < 0.01;
    });
    assert.match(await select('.pdf-pages').innerText(), /1 \/ 2/);
    assert.ok(await select('.pdf-pages').getByText('上一页').isDisabled());
    await select('.pdf-pages').getByText('下一页').click();
    await page.waitForFunction(() => {
        const image = document.querySelector('.pdf-page');
        return image?.naturalWidth >= 1080 && Math.abs(image.naturalHeight / image.naturalWidth - 612 / 792) < 0.01;
    });
    assert.match(await select('.pdf-pages').innerText(), /2 \/ 2/);
    assert.ok(await select('.pdf-pages').getByText('下一页').isDisabled());
    assert.ok(await select('#media-save').isVisible());
    await select('#media-dialog [data-dismiss]').click();
    await select('#media-dialog').waitFor({ state: 'hidden' });
    await select('#prompt').fill('fixture-return');
    await select('#send').click();
    // Opening the earlier PDF can pin the history viewport above the latest turn.
    await page.waitForFunction(() => !document.querySelector('#jump-latest').hidden ||
        !!document.querySelector('.message.assistant button.sent-file'));
    if (await select('#jump-latest').isVisible()) await select('#jump-latest').click();
    await select('.message.assistant button.sent-file').filter({ hasText: 'result.txt' }).click();
    assert.equal(await select('#media-content pre').innerText(), '合成返回内容 <b>safe</b>');
    assert.equal(await select('#media-content b').count(), 0);
    assert.ok(await select('#media-save').isVisible());
    await select('#media-reuse').click();
    await select('#media-dialog').waitFor({ state: 'hidden' });
    assert.equal(await select('[aria-label="result.txt 发送方式"]').inputValue(), 'path');
    await select('#prompt').fill('keep the draft');
    await page.route(fixture.url + '/tool', async route => {
        if (route.request().postDataJSON().name !== 'panel_sync') return route.continue();
        const response = await route.fetch();
        const body = await response.json();
        await route.fulfill({ response, json: { ...body, uploadEpoch: 'simulated-restart' } });
    });
    // Simulate returning to the panel without waiting for the idle poll.
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    await page.getByText(/桥接服务已重启/).first().waitFor();
    assert.equal(await select('#prompt').inputValue(), 'keep the draft');
    assert.ok(await select('#send').isDisabled());
    assert.deepEqual(errors, []);
    console.log('Web preview, history, overrides, media, documents and path retry on three ACP fixtures passed');
} finally {
    await browser?.close();
    if (server.exitCode === null) {
        const stopped = once(server, 'exit');
        server.kill();
        await stopped;
    }
    if (home && path.dirname(home) === path.resolve(tmpdir()) && path.basename(home).startsWith('dock-test-web-')) {
        await rm(home, { recursive: true, force: true, maxRetries: 4 });
    }
}
