#!/usr/bin/env node
// Regenerates the binary T3.3 ingest fixtures with Node built-ins only:
//   sources/handout.docx  — a minimal valid DOCX (stored ZIP: [Content_Types].xml,
//                           _rels/.rels, word/document.xml) with Cyrillic + Latin text;
//   sources/paper.pdf     — a valid 3-page PDF with a Helvetica text layer;
//   sources/blank.pdf     — a valid 1-page PDF with an empty content stream;
//   sources/broken.docx, sources/broken.pdf — a few bytes of garbage (E502 cases).
//
// Run from the repository root (or anywhere):
//   node fixtures/ingest/scripts/generate.mjs
// The output is deterministic: fixed ZIP timestamps, no PDF dates/IDs, LF only.
// The text sources (lecture-notes.md, notes.txt, article.html, empty.md) and
// this script are the origin; the fixtures are original teaching prose written
// for the project (no third-party content). No network is used.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const sources = join(here, '..', 'sources');
mkdirSync(sources, { recursive: true });

/* -------------------------------------------------------------------------- */
/* ZIP writer (stored entries, fixed timestamp, CRC-32)                        */
/* -------------------------------------------------------------------------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStored(entries) {
  const LOCAL_SIG = 0x04034b50;
  const CENTRAL_SIG = 0x02014b50;
  const END_SIG = 0x06054b50;
  const DOS_TIME = 0;
  const DOS_DATE = 0x0021; // 1980-01-01, fixed for deterministic bytes

  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const dataBytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    const crc = crc32(dataBytes);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(0, 8); // method: stored
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBytes.length, 18);
    local.writeUInt32LE(dataBytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    localParts.push(local, nameBytes, dataBytes);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIG, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0, 8); // flags
    central.writeUInt16LE(0, 10); // method
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBytes.length, 20);
    central.writeUInt32LE(dataBytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42); // local header offset
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + dataBytes.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_SIG, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDir, end]);
}

/* -------------------------------------------------------------------------- */
/* handout.docx                                                               */
/* -------------------------------------------------------------------------- */

function xmlEscape(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const DOCX_PARAGRAPHS = [
  'Dynamic Arrays: конспект лекции',
  'Массив растёт удвоением ёмкости: при переполнении копируются все элементы в новый блок памяти.',
  'Each push costs O(1) amortized time; a resize copies n elements and happens rarely enough to pay for itself.',
  'Кириллица и латиница вместе: анализ амортизации, метод потенциалов и агрегатный метод.',
  'Итог: динамический массив — простой пример структуры данных с амортизированной оценкой O(1) на операцию.',
];

function paragraphXml(text) {
  return `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`;
}

const contentTypes = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
  '<Default Extension="xml" ContentType="application/xml"/>',
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
  '</Types>',
  '',
].join('\n');

const rootRels = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
  '</Relationships>',
  '',
].join('\n');

const documentXml = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
  '<w:body>',
  ...DOCX_PARAGRAPHS.map(paragraphXml),
  '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>',
  '</w:body>',
  '</w:document>',
  '',
].join('\n');

const docx = zipStored([
  { name: '[Content_Types].xml', data: contentTypes },
  { name: '_rels/.rels', data: rootRels },
  { name: 'word/document.xml', data: documentXml },
]);
writeFileSync(join(sources, 'handout.docx'), docx);

// A structurally valid DOCX whose body has no text at all → E502 `empty-text`.
const emptyDocumentXml = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
  '<w:body><w:p/><w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body>',
  '</w:document>',
  '',
].join('\n');
const emptyDocx = zipStored([
  { name: '[Content_Types].xml', data: contentTypes },
  { name: '_rels/.rels', data: rootRels },
  { name: 'word/document.xml', data: emptyDocumentXml },
]);
writeFileSync(join(sources, 'empty.docx'), emptyDocx);

/* -------------------------------------------------------------------------- */
/* PDF writer (classic xref, Helvetica text layer, no dates/IDs)               */
/* -------------------------------------------------------------------------- */

function pdfEscape(text) {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** Builds a valid PDF 1.4 with one Helvetica text block per entry of `pages` (each an array of lines). */
function buildPdf(pages) {
  const objects = [];
  const addObject = (body) => {
    objects.push(body);
    return objects.length;
  };

  // Reserve object numbers: 1 = Catalog, 2 = Pages, then per page: Page, Contents, Font.
  const pageIds = [];
  const pageBodies = [];
  const contentBodies = [];
  const fontBodies = [];
  for (let i = 0; i < pages.length; i += 1) {
    pageIds.push(3 + i * 3);
    contentBodies.push(null);
    fontBodies.push(null);
    pageBodies.push(null);
  }

  objects.push(null); // 1 Catalog
  objects.push(null); // 2 Pages
  for (let i = 0; i < pages.length; i += 1) {
    const lines = pages[i];
    let stream = '';
    if (lines.length > 0) {
      // 14 pt Helvetica keeps every fixture line inside the 612 pt MediaBox;
      // PDF.js drops glyphs that would run past the page edge, so a larger size
      // would silently cut the extracted lines.
      const ops = ['BT', '/F1 14 Tf', '72 720 Td'];
      lines.forEach((line, index) => {
        if (index > 0) ops.push('0 -28 Td');
        ops.push(`(${pdfEscape(line)}) Tj`);
      });
      ops.push('ET');
      stream = `${ops.join('\n')}\n`;
    }
    const contentId = 3 + i * 3 + 1;
    const fontId = 3 + i * 3 + 2;
    const contentStream = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream`;
    objects[contentId - 1] = contentStream;
    objects[fontId - 1] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
    objects[3 + i * 3 - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`;
  }
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;

  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let i = 1; i < offsets.length; i += 1) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const paperPdf = buildPdf([
  [
    'Dynamic Arrays and Amortized Analysis',
    'Page one introduces the doubling rule for a growable array.',
    'Each push usually costs one unit of work.',
    'When the array is full, a resize copies every element to a larger block.',
  ],
  [
    'Aggregate and Potential Bounds',
    'Page two proves that n pushes cost O(n) total time.',
    'Copying half of the elements on resize is the key observation.',
    'The aggregate method sums all costs over the sequence of operations.',
  ],
  [
    'Summary of the Lecture',
    'Page three compares aggregate, banker and potential methods.',
    'Amortized O(1) per push does not mean every individual push is cheap.',
  ],
]);
writeFileSync(join(sources, 'paper.pdf'), paperPdf);

const blankPdf = buildPdf([[]]);
writeFileSync(join(sources, 'blank.pdf'), blankPdf);

/* -------------------------------------------------------------------------- */
/* Negative fixtures                                                          */
/* -------------------------------------------------------------------------- */

writeFileSync(join(sources, 'broken.docx'), Buffer.from('this is not a docx archive, just a few bytes of garbage\n', 'utf8'));
writeFileSync(join(sources, 'broken.pdf'), Buffer.from('%PDF-1.4\nthis is not a real pdf body — broken fixture\n', 'utf8'));

process.stdout.write(
  [
    `handout.docx ${docx.length} bytes`,
    `empty.docx ${emptyDocx.length} bytes (valid DOCX, no text)`,
    `paper.pdf ${paperPdf.length} bytes (${3} pages)`,
    `blank.pdf ${blankPdf.length} bytes (1 page, no text)`,
    'broken.docx, broken.pdf written',
    '',
  ].join('\n'),
);
