import { crc32, deflateSync } from 'node:zlib';
import { Resvg } from '../plugin/node_modules/@resvg/resvg-js/index.js';

// Pages with selectable text. Compute byte offsets so strict PDF readers
// can consume the same fixture as the ACP and browser tests.
export function samplePdf(twoPages = false) {
    const stream = 'BT /F1 24 Tf 50 700 Td (ORCHID-3947) Tj ET\n';
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        '<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream'
    ];
    if (twoPages) {
        objects[1] = '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>';
        objects.push(objects[2].replace('612 792', '792 612').replace('5 0 R', '7 0 R'));
        objects.push(objects[4].replace('700 Td', '500 Td').replace('ORCHID-3947', 'DAHLIA-5678'));
    }
    let pdf = '%PDF-1.4\n';
    const count = objects.length + 1;
    let xref = 'xref\n0 ' + count + '\n0000000000 65535 f \n';
    for (const [i, body] of objects.entries()) {
        xref += String(pdf.length).padStart(10, '0') + ' 00000 n \n';
        pdf += (i + 1) + ' 0 obj\n' + body + '\nendobj\n';
    }
    return Buffer.from(pdf + xref + 'trailer\n<< /Size ' + count + ' /Root 1 0 R >>\nstartxref\n' + pdf.length + '\n%%EOF\n');
}

export function sampleImage(width = 800, height = 640) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 800 640">' +
        '<rect width="100%" height="100%" fill="white"/><circle cx="400" cy="320" r="220" fill="#e00097"/></svg>';
    return new Resvg(svg).render().asPng();
}

// Use the same seed for upload comparisons. The default fixture exceeds 2 MiB.
export function largeSample(side = 1024) {
    const stride = side * 3 + 1;
    const pixels = Buffer.alloc(side * stride);
    let state = 7;
    for (let i = 0; i < pixels.length; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        if (i % stride) pixels[i] = state >>> 24;
    }
    function chunk(name, bytes) {
        const part = Buffer.alloc(12 + bytes.length);
        part.writeUInt32BE(bytes.length);
        part.write(name, 4);
        bytes.copy(part, 8);
        part.writeUInt32BE(crc32(part.subarray(4, -4)), part.length - 4);
        return part;
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(side);
    header.writeUInt32BE(side, 4);
    header[8] = 8;
    header[9] = 2;
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
        chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}
