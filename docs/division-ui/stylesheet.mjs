import { readFile } from 'node:fs/promises';

// Both offline surfaces ship the same font files, license and projection rules.
export async function divisionStyles() {
    const [css, license] = await Promise.all(['division.css', 'fonts/LICENSE'].map(name =>
        readFile(new URL(name, import.meta.url), 'utf8')
    ));
    let style = '/*!\n' + license.trim() + '\n*/\n' + css;
    for (const [url, file] of css.matchAll(/url\("\.\/fonts\/([\w-]+\.woff2)"\)/g)) {
        const bytes = await readFile(new URL('fonts/' + file, import.meta.url));
        style = style.replace(url, 'url("data:font/woff2;base64,' + bytes.toString('base64') + '")');
    }
    return style;
}

// Preview shared components in the handbook and composer before panel adoption.
export async function divisionPreviewStyles() {
    const sheets = await Promise.all([divisionStyles(), readFile(new URL('solid-button.css', import.meta.url), 'utf8')]);
    return sheets.join('\n');
}
