import fs from 'node:fs';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { pageLines, formulaRegions } from '../web/js/convert.js';
const [pdf, pno, y0, y1] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4]), Number(process.argv[5])];
const data = new Uint8Array(fs.readFileSync(pdf));
const doc = await pdfjsLib.getDocument({ data, cMapUrl: 'tools/node_modules/pdfjs-dist/cmaps/', cMapPacked: true, standardFontDataUrl: 'tools/node_modules/pdfjs-dist/standard_fonts/', verbosity: 0 }).promise;
const page = await doc.getPage(pno);
const vp = page.getViewport({ scale: 1 });
const sides = await pageLines(page, vp.height, 611.55, new Map());
for (const side of ['L','R']) {
  const ls = sides[side].filter(l => l.top >= y0 - 12 && l.top <= y1 + 12);
  for (const l of ls) console.log(side, l.x0.toFixed(0), l.x1.toFixed(0), l.top.toFixed(0), 'size', l.size.toFixed(1), JSON.stringify(l.text.slice(0,70)));
  const fr = formulaRegions(sides[side], 476).filter(g => g.bbox[1] >= y0 - 20 && g.bbox[1] <= y1 + 20);
  console.log(side, 'formula groups:', JSON.stringify(fr.map(g => ({ b: g.bbox.map(Math.round), t: g.lines.map(l=>l.text) }))));
}
