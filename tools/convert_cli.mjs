// 在 node 里跑解析器，用来对着 PyMuPDF 的基准数据验证。
// 用法: node convert_cli.mjs <pdf> [--dump out.json] [--page N]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { convertPdf } from '../web/js/convert.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pdfPath = process.argv[2];
const dumpIdx = process.argv.indexOf('--dump');
const dumpPath = dumpIdx > 0 ? process.argv[dumpIdx + 1] : null;
const pageIdx = process.argv.indexOf('--page');
const wantPage = pageIdx > 0 ? Number(process.argv[pageIdx + 1]) : null;

const data = new Uint8Array(fs.readFileSync(pdfPath));
const doc = await pdfjsLib.getDocument({
  data,
  cMapUrl: path.join(__dirname, 'node_modules/pdfjs-dist/cmaps') + '/',
  cMapPacked: true,
  standardFontDataUrl: path.join(__dirname, 'node_modules/pdfjs-dist/standard_fonts') + '/',
  verbosity: 0,
}).promise;

const t0 = Date.now();
const book = await convertPdf(doc, { OPS: pdfjsLib.OPS, renderCrop: null });
const dt = Date.now() - t0;

console.log('title:', book.title);
console.log('stats:', JSON.stringify(book.stats));
console.log('chapters:', book.chapters.length);
console.log('time: %ss', (dt / 1000).toFixed(1));

const all = book.chapters.flatMap((c) => c.blocks);
const count = (t) => all.filter((b) => b.type === t).length;
console.log(`blocks: ${all.length}  p=${count('p')} h=${count('h')} li=${count('li')} note=${count('note')} fig=${count('fig')} table=${count('table')} caption=${count('caption')}`);
console.log('figs with both en+zh image:', all.filter((b) => b.type === 'fig' && b.imgs.en && b.imgs.zh).length,
  '| en only:', all.filter((b) => b.type === 'fig' && b.imgs.en && !b.imgs.zh).length,
  '| zh only:', all.filter((b) => b.type === 'fig' && !b.imgs.en && b.imgs.zh).length);
console.log('figs with caption:', all.filter((b) => (b.type === 'fig' || b.type === 'table') && b.caption).length);

console.log('\n--- chapters');
for (const c of book.chapters) console.log(`  ${c.title.slice(0, 52).padEnd(52)} | ${(c.titleZh || '').slice(0, 20).padEnd(20)} | ${c.blocks.length} blocks`);

if (wantPage) {
  console.log('\n--- page', wantPage);
  for (const b of all.filter((x) => x.page === wantPage)) {
    const head = b.type === 'fig' || b.type === 'table'
      ? `[${b.type}] bbox=${b.bbox.map((v) => Math.round(v))} imgs=${Object.keys(b.imgs).join('+')} cap=${b.caption ? JSON.stringify(b.caption.en.slice(0, 40)) : '-'}`
      : `[${b.type}] ${b.en.slice(0, 70)}`;
    console.log(' ', head);
    if (b.zh) console.log('      ZH:', b.zh.slice(0, 70));
    else if (b.type !== 'fig' && b.type !== 'table') console.log('      ZH: (missing)');
  }
}

if (dumpPath) {
  fs.writeFileSync(dumpPath, JSON.stringify(book, null, 1));
  console.log('\ndumped ->', dumpPath);
}
