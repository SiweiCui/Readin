import fs from 'node:fs';
import path from 'node:path';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { pageLines, detectLayout } from '../web/js/convert.js';
const pdfPath = "/root/.orca/agent-session-attachments/ee2b0ba6-d955-4acf-ae85-52de1c571b46/vertical-foundations-the-physiology-biomechanics-and-technique-of-explosive-vertical-jumping_compress.compare.pdf";
const data = new Uint8Array(fs.readFileSync(pdfPath));
const doc = await pdfjsLib.getDocument({ data, cMapUrl: path.join(process.cwd(),'node_modules/pdfjs-dist/cmaps')+'/', cMapPacked:true, standardFontDataUrl: path.join(process.cwd(),'node_modules/pdfjs-dist/standard_fonts')+'/', verbosity:0 }).promise;
const lay = await detectLayout(doc);
const want = Number(process.argv[2]||37);
const page = await doc.getPage(want);
const lines = await pageLines(page, lay.pageH, lay.mid, new Map());
for (const side of ['L','R']) {
  console.log('--- side', side);
  for (const l of lines[side]) {
    const top = Math.round(l.bbox[1]);
    if (top < 380 || top > 460) continue;
    console.log(`  top=${String(top).padStart(4)} x0=${l.x0.toFixed(1).padStart(7)} x1=${l.x1.toFixed(1).padStart(7)} sz=${l.size.toFixed(1)} "${l.text.slice(0,60)}"`);
  }
}
