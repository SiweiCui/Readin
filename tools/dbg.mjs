import fs from 'node:fs';
import path from 'node:path';
import * as pdfjsLib from './node_modules/pdfjs-dist/legacy/build/pdf.mjs';
import { pageLines, pageGraphics, groupRects, tableRegions, detectBands, inBand } from '../web/js/convert.js';
const data = new Uint8Array(fs.readFileSync(process.argv[2]));
const doc = await pdfjsLib.getDocument({data, verbosity:0}).promise;
const mid=611.556838, pageH=792;
const pages=[92,119,120];
const all=[];
for (let i=1;i<=doc.numPages;i++){const p=await doc.getPage(i);all.push({pageNo:i,lines:await pageLines(p,pageH,mid,new Map())});}
const bands=detectBands(all,pageH);
console.log('bands:',JSON.stringify(bands));
for (const pno of pages){
  const p=await doc.getPage(pno);
  const gfx=await pageGraphics(p,pageH,pdfjsLib.OPS);
  const lines=all[pno-1].lines;
  const body={L:lines.L.filter(l=>!inBand(l,bands)),R:lines.R.filter(l=>!inBand(l,bands))};
  const xs0=body.L.map(l=>l.x0), xs1=body.L.map(l=>l.x1);
  const col=[Math.min(...xs0),Math.max(...xs1)];
  console.log(`\n=== page ${pno}  col=${col.map(v=>v.toFixed(0))}  imgs=${gfx.imgs.length} paths=${gfx.paths.length}`);
  const big=gfx.paths.filter(r=>(r[2]-r[0])>60||(r[3]-r[1])>60);
  console.log('  big paths:',big.slice(0,12).map(r=>r.map(v=>Math.round(v)).join(',')).join(' | '));
  console.log('  h-rules:',gfx.paths.filter(r=>(r[2]-r[0])>=0.45*(col[1]-col[0])&&(r[3]-r[1])<=5).length,
              ' v-rules:',gfx.paths.filter(r=>(r[3]-r[1])>=18&&(r[2]-r[0])<=5).length);
  console.log('  tableRegions:',JSON.stringify(tableRegions(gfx.paths,col[0],col[1]).map(r=>r.map(v=>Math.round(v)))));
  const sizes={};
  for(const l of body.L){const k=l.size.toFixed(1);sizes[k]=(sizes[k]||0)+l.text.length;}
  console.log('  L line sizes:',JSON.stringify(sizes));
  console.log('  L first 6 lines:',body.L.slice(0,6).map(l=>`[${l.size.toFixed(0)}] ${l.text.slice(0,45)}`).join(' || '));
}
