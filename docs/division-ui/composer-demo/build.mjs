// Standalone preview. Share the shell and UI primitives, never connect to MCP.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { divisionPreviewStyles } from '../stylesheet.mjs';

const root = new URL('../../../', import.meta.url);
const plugin = new URL('plugin/', root);
const { build } = createRequire(new URL('package.json', plugin))('esbuild');
const read = (name, base = import.meta.url) => readFile(new URL(name, base), 'utf8');
const [panel, pane, theme, styles, extension, logo, bundle] = await Promise.all([
    read('panel-template.html', plugin), read('pane.html'), divisionPreviewStyles(), read('panel.css', plugin),
    read('composer.css'), readFile(new URL('assets/icon.svg', plugin)),
    build({
        entryPoints: [fileURLToPath(new URL('preview.mjs', import.meta.url))],
        nodePaths: [fileURLToPath(new URL('node_modules/', plugin))],
        // Stand in for the owning Codex thread in the offline preview.
        define: { __SIDEBAR_CWD__: JSON.stringify(process.cwd()) },
        loader: { '.svg': 'dataurl' },
        banner: { js: '/*! DSH icon\n' + await read('icons/LICENSE-DeepSeek.txt') + '*/' },
        bundle: true, platform: 'browser', minify: true, write: false
    })
]);

const shell = panel.split('<section class="agent-pane"')[0];
const beacon = panel.match(/<div class="beacon"[\s\S]*?<\/div>/)[0];
const html = shell
    .replace('Agent Dock · 子代理', 'Agent Dock · 新会话交互预览')
    .replace('/* PANEL_CSS */', () => [theme, styles, extension].join('\n'))
    .replace('__AGENT_DOCK_ICON__', 'data:image/svg+xml;base64,' + logo.toString('base64'))
    .replace(/<span class="connection"[\s\S]*?(?=<button class="icon-button" id="appearance")/,
        '<span class="connection" id="connection" data-state="demo" title="仅在当前页面模拟，内容不会发送到模型">交互预览</span>\n' +
        '<button class="icon-button" id="quick-new" title="新建会话" aria-label="新建会话"><i data-lucide="plus"></i></button>\n')
    .replaceAll('新建子代理', '新建会话').replaceAll('搜索子代理', '搜索会话')
    .replace('<i data-lucide="plus"></i>新建</button>', '<i data-lucide="plus"></i></button>')
    + pane.replace('<!-- beacon -->', beacon)
    + '<script>' + bundle.outputFiles[0].text.replaceAll('</script', '<\\/script') + '</script></body></html>\n';
await mkdir(new URL('dist/', root), { recursive: true });
await writeFile(new URL('dist/agent-dock-composer.html', root), html);
console.log('Built dist/agent-dock-composer.html');
