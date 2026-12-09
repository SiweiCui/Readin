import fs from 'node:fs';
import path from 'node:path';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { detectLayout, pageLines, detectBands } from '../web/js/convert.js';
const pdfPath = "/root/.orca/agent-session-attachments/ee2b0ba6-d955-4acf-ae85-52de1c571b46/vertical-foundations-the-physiology-biomechanics-and-technique-of-explosive-vertical-jumping_compress.compare.pdf";
const doc = await pdfjsLib.getDocument({ data: new Uint8Array(fs.readFileSync(pdfPath)), cMapUrl: path.join(process.cwd(),'node_modules/pdfjs-dist/cmaps')+'/', cMapPacked:true, standardFontDataUrl: path.join(process.cwd(),'node_modules/pdfjs-dist/standard_fonts')+'/', verbosity:0 }).promise;
const lay = await detectLayout(doc);
const pages = [];
const fc = new Map();
for (let i=1;i<=doc.numPages;i++){ const p = await doc.getPage(i); const lines = await pageLines(p, lay.pageH, lay.mid, fc); pages.push({pageNo:i, lines}); }
const bands = detectBands(pages, lay.pageH);
console.log('pageH', lay.pageH, 'bands', JSON.stringify(bands.map(b=>({side:b.side, base:Math.round(b.base)}))));
// 统计底/顶部行的分布
const bins = new Map();
for (const pl of pages) for (const side of ['L','R']) for (const ln of pl.lines[side]) {
  const frac = ln.top / lay.pageH;
  if (frac > 0.1 && frac < 0.9) continue;
  if (ln.text.length > 120) continue;
  const key = side+':'+Math.round(ln.base/4)*4;
  if(!bins.has(key)) bins.set(key,{n:0,texts:new Map()});
  const b=bins.get(key); b.n++;
  const norm = ln.text.replace(/\d+/g,'#').replace(/\s+/g,'');
  b.texts.set(norm,(b.texts.get(norm)||0)+1);
}
for (const [k,b] of [...bins].sort((a,b)=>b[1].n-a[1].n).slice(0,8)) {
  const top=[...b.texts].sort((x,y)=>y[1]-x[1]).slice(0,3);
  console.log(k, 'n='+b.n, 'distinct='+b.texts.size, JSON.stringify(top));
}
