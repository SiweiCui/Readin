import fs from 'node:fs';
import * as pdfjsLib from './node_modules/pdfjs-dist/legacy/build/pdf.mjs';
const data = new Uint8Array(fs.readFileSync(process.argv[2]));
const doc = await pdfjsLib.getDocument({data, verbosity:0}).promise;
const ol = await doc.getOutline();
console.log('outline entries:', ol ? ol.length : 0);
if (ol) for (const o of ol.slice(0,25)) console.log('  ', JSON.stringify(o.title).slice(0,70), o.dest ? 'dest' : '');
