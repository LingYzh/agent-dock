import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { divisionPreviewStyles } from '../docs/division-ui/stylesheet.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const controls = new URL('../docs/division-ui/composer-demo/', import.meta.url);
const license = await readFile(new URL('icons/LICENSE-DeepSeek.txt', controls), 'utf8');
const bundle = await build({
    loader: { '.svg': 'dataurl' }, nodePaths: [path.join(root, 'node_modules')],
    banner: { js: '/*! DSH icon\n' + license + '*/' }, entryPoints: [path.join(root, 'panel.mjs')],
    bundle: true, write: false, format: 'esm', platform: 'browser', minify: true
});
const template = await readFile(path.join(root, 'panel-template.html'), 'utf8');
const css = await divisionPreviewStyles() + '\n' + await readFile(path.join(root, 'panel.css'), 'utf8');
const composer = await readFile(new URL('composer.css', controls), 'utf8');
const icon = await readFile(path.join(root, 'assets/icon.svg'));
const html = template.replace('__AGENT_DOCK_ICON__', `data:image/svg+xml;base64,${icon.toString('base64')}`).replace('/* PANEL_CSS */', () => css + '\n' + composer).replace('/* PANEL_JS */', () => bundle.outputFiles[0].text.replaceAll('</script', '<\\/script'));
await writeFile(path.join(root, 'panel.html'), html);
console.log(`Built panel.html (${Buffer.byteLength(html)} bytes)`);
