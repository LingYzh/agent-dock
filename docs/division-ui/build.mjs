// Bundle only the maintained handbook sources. The exported HTML has no runtime dependencies.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { divisionPreviewStyles } from './stylesheet.mjs';

const fromPlugin = createRequire(new URL('../../plugin/package.json', import.meta.url));
const { marked } = await import(pathToFileURL(fromPlugin.resolve('marked')));
const output = new URL('../../dist/', import.meta.url);
const [markdown, example] = await Promise.all(['README.md', 'examples.html'].map(name =>
    readFile(new URL(name, import.meta.url), 'utf8')
));

const style = await divisionPreviewStyles();

const titles = [];
let contents = marked(markdown).replace(/<h1>.*?<\/h1>/, '')
    .replace(/<h2>(\d\d)　([^<]*)<\/h2>/g, (_, n, title) => {
        titles.push([n, title]);
        return '<h2 id="ch-' + n + '"><span>' + n + '</span>' + title + '</h2>';
    })
    .replaceAll('<blockquote>', '<blockquote class="dv-glass">')
    .replaceAll('<pre>', '<pre class="dv-glass">')
    .replaceAll('<table>', '<div class="scroll-table dv-glass" tabindex="0" role="region" aria-label="对照表"><table>')
    .replaceAll('</table>', '</table></div>')
    .replace(/<code>(#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?)<\/code>/g, '<code><i class="swatch" style="background:$1"></i>$1</code>')
    .replace(/<p><strong>使用方法.*?<\/p>/, '<p>做第一屏先读 01–05，接入组件看 06–10，处理适配和验收看 11–15。顶部样例可交互，样式与原文可单独保存。</p>');
const specimen = example.match(/<figure id="type-specimen">[\s\S]*?<\/figure>/)[0];
contents = contents.replace('<h3>字体与字号</h3>', () => specimen + '\n<h3>字体与字号</h3>')
    .replace(/<td>(\d+)–(\d+) ms<\/td>\s*<td>(新选中边、锚点|旧装饰面|新连接线|新底板|标题|图标、次要读数)<\/td>/g, (_, start, end, object) =>
        '<td>' + start + '–' + end + ' ms<div class="track" aria-hidden="true"><i style="margin-left:' + start / 3 + '%;width:' + (end - start) / 3 + '%"></i></div></td><td>' + object + '</td>');
const nav = titles.map(([n, title]) => '<a class="dv-row dv-stack" href="#ch-' + n + '"><span>' + n + '</span>' + title + '</a>').join('\n');
const downloads = [['division.css', style], ['README.md', markdown]].map(([name, value]) => '<a download="' + name + '" href="data:text/plain;charset=utf-8;base64,' + Buffer.from(value).toString('base64') + '">保存 ' + name + '</a>').join('');
const paper = `
        .reading {
            display: grid; grid-template-columns: 236px minmax(0, 1fr);
            gap: clamp(24px, 4vw, 68px); margin-top: 48px; align-items: start;
        }
        .reading a { color: var(--dv-info); text-underline-offset: .2em; overflow-wrap: anywhere; }
        .reading a:hover { text-decoration-thickness: 2px; }
        .reading nav {
            display: grid; gap: 9px 10px; position: sticky; top: 16px; max-height: calc(100dvh - 32px);
            overflow: auto; padding: 12px 8px 12px 10px; border-block: 1px solid var(--dv-line);
            scrollbar-width: thin; scrollbar-color: var(--dv-boundary) var(--dv-panel);
        }
        .reading nav strong { color: var(--dv-muted); display: block; font-size: .85rem; letter-spacing: .15em; padding: 0 0 5px 8px; }
        .reading nav a {
            display: flex; padding: 7px 12px 7px 10px; gap: 10px; align-items: baseline;
            color: var(--dv-muted); text-decoration: none;
            font-size: .925rem; line-height: 1.5;
        }
        .reading nav .dv-row { min-height: 38px; --dv-row-bg: var(--dv-panel); }
        .reading nav .dv-row:is(:hover, :focus-visible, [aria-current]) { color: var(--dv-text); }
        .reading nav .dv-row[aria-current] { font-weight: 500; }
        .reading nav a span, article h2 span { font: 500 .94rem var(--dv-display); color: var(--dv-muted); }
        .reading nav a span { flex: none; white-space: nowrap; }
        .reading nav a[aria-current] span { color: var(--dv-focus); }
        .reading nav a[download] { color: var(--dv-info); font-size: .85rem; }
        .reading article { min-width: 0; line-height: 1.85; overflow-wrap: anywhere; }
        .reading article p { margin-bottom: 1em; }
        .reading article h2 {
            display: flex; gap: 16px; align-items: baseline; border-top: 1px solid var(--dv-line);
            font-family: var(--dv-display); font-size: clamp(1.5rem, 3vw, 2.1rem); font-weight: 500; line-height: 1.4;
            margin: 2em 0 .85em; padding-top: 1em; scroll-margin-top: 16px;
        }
        .reading article h2 span { font-size: .78em; color: var(--dv-accent); }
        .reading article h3 { font-size: 1.2rem; font-weight: 600; margin: 1.75em 0 .6em; color: var(--dv-text); }
        .reading blockquote { margin: 24px 0; padding: 18px 22px; border-top: 2px solid var(--dv-accent); }
        .reading blockquote p:last-child { margin-bottom: 0; }
        .reading article ul, .reading article ol { padding-left: 1.4em; }
        .reading article li { margin-bottom: 12px; }
        .reading article li::marker { color: var(--dv-accent); }
        .scroll-table { overflow-x: auto; margin-block: 20px; }
        .scroll-table:focus-visible { outline-offset: -2px; }
        .reading table { width: 100%; border-collapse: collapse; text-align: start; min-width: 520px; font-size: .94rem; line-height: 1.7; }
        .reading tr { border-bottom: 1px solid var(--dv-line); }
        .reading :is(th, td) { padding: 12px; vertical-align: top; text-align: start; }
        .reading th { background: var(--dv-plate); font-weight: 600; }
        .reading td:first-child { min-width: 8em; color: var(--dv-focus); }
        .reading code { font: .92em/1.55 var(--dv-mono); color: var(--dv-focus); }
        .reading pre { margin-block: 20px; padding: 16px; overflow: auto; }
        .swatch { display: inline-block; width: 16px; height: 16px; outline: 1px solid var(--dv-boundary); vertical-align: middle; margin: 0 8px 2px 0; }
        .track { height: 6px; background: var(--dv-plate); width: min(152px, 100%); margin-top: 8px; }
        .track i { display: block; height: 100%; background: var(--dv-accent); }
        .reading article td:has(.track) { min-width: 165px; }
        .reading footer { border-top: 1px solid var(--dv-line); margin-top: 2em; padding: 20px 0; }
        @media (max-width: 850px) {
            .reading { display: block; margin-top: 24px; }
            .reading nav { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); position: static; max-height: none; margin-bottom: 30px; }
            .reading nav strong { grid-column: 1 / -1; }
            .reading nav :is(a, .dv-row) { min-height: 44px; align-items: center; }
            .reading table { min-width: 0; }
            .reading tr { display: grid; padding: 12px 0; gap: 8px; }
            .reading thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
            .reading td { padding: 0; }
            .reading td::before { content: attr(data-label); display: block; color: var(--dv-muted); font-size: .8rem; }
        }
        @media print {
            body.dv-ui { color-scheme: light; --dv-bg: white; --dv-panel: #efefef; --dv-plate: #ddd; --dv-text: black; --dv-muted: #222; --dv-accent: #803700; --dv-focus: #703200; --dv-info: #004567; --dv-line: #bbb; --dv-shadow: none; }
            .lab, .note, .reading nav, .reading footer, .font-actions, .specimen-actions { display: none; }
            .sheet { padding: 0; }
            .reading { display: block; }
            .reading article { line-height: 1.55; }
            .reading pre { white-space: pre-wrap; }
            .reading tr, .reading blockquote { break-inside: avoid; }
            .reading h2, .reading h3 { break-after: avoid; }
        }
`;
const layout = '<div class="reading"><nav class="dv-glass" aria-label="章节目录"><strong>章节索引</strong><a class="dv-row dv-stack" href="#top">交互样例</a>' + nav + downloads +
    '</nav><article>' + contents + '<footer><a href="#top">返回交互样例</a></footer></article></div>';
const reader = `
        const chapters = Array.from(document.querySelectorAll('article h2'));
        for (const table of document.querySelectorAll('article table')) {
            const labels = Array.from(table.querySelectorAll('th'), th => th.textContent);
            for (const row of table.tBodies[0].rows) {
                Array.from(row.cells).forEach((cell, i) => cell.dataset.label = labels[i]);
            }
        }
        let highlighted;
        function markChapter() {
            const chapter = chapters.findLast(h => h.getBoundingClientRect().top <= 90);
            const link = document.querySelector('nav a[href="#' + (chapter?.id ?? 'top') + '"]');
            if (highlighted === link) return;
            highlighted?.removeAttribute('aria-current');
            link.setAttribute('aria-current', 'location');
            highlighted = link;
            const nav = link.parentElement;
            // Keep the reader's place in the index until the active row actually leaves it.
            if (nav.scrollHeight <= nav.clientHeight) return;
            const bottom = link.offsetTop + link.offsetHeight + 8;
            if (link.offsetTop < nav.scrollTop + 4) nav.scrollTop = link.offsetTop - 4;
            else if (bottom > nav.scrollTop + nav.clientHeight) nav.scrollTop = bottom - nav.clientHeight;
        }
        markChapter();
        window.addEventListener('scroll', markChapter, { passive: true });
`;
const html = example.replace(specimen, '').replace('UI · 交互样例', 'UI · 前端设计指南')
    .replace('UI 交互样例', 'UI 前端设计指南')
    .replace('<body class="dv-ui">', '<body class="dv-ui" id="top">')
    .replace('<link rel="stylesheet" href="solid-button.css">', '')
    .replace('<link rel="stylesheet" href="division.css">', () => '<style>\n' + style + '\n' + paper + '    </style>')
    .replace('    </main>', () => layout + '\n    </main>')
    .replace('    </script>', () => reader + '    </script>');

if (!titles.length || !html.includes('<figure id="type-specimen">') || !html.includes('class="track"')) {
    throw new Error('Check the chapter numbering, specimen location and motion table before exporting.');
}
await mkdir(output, { recursive: true });
await writeFile(new URL('division.css', output), style);
await writeFile(new URL('division-ui-handbook.html', output), html);
console.log(titles.length, 'chapters exported to dist/division-ui-handbook.html');
