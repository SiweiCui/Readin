import fs from 'node:fs';
const book = JSON.parse(fs.readFileSync('/tmp/book.json','utf8'));
const all = book.chapters.flatMap(c=>c.blocks);
const miss = all.filter(b=>b.type!=='fig'&&b.type!=='table'&&!b.zh);
console.log('missing:', miss.length);
const byPage = {};
for (const b of miss) (byPage[b.page]=byPage[b.page]||[]).push(b);
for (const p of Object.keys(byPage).map(Number).sort((a,b)=>a-b)) {
  for (const b of byPage[p]) {
    const idx = all.indexOf(b);
    const prev = all[idx-1], next = all[idx+1];
    console.log(`p${p} [${b.type}] y=${Math.round(b.bbox[1])} ${b.en.replace(/\n/g,' ').slice(0,60)}`);
    if (prev && prev.page===p) console.log(`      ↑prev ${prev.type}${prev.zh?'':'(nozh)'}: ${(prev.en||'').replace(/\n/g,' ').slice(0,50)} | zh:${(prev.zh||'-').slice(0,40)}`);
    if (next && next.page===p) console.log(`      ↓next ${next.type}${next.zh?'':'(nozh)'}: ${(next.en||'').replace(/\n/g,' ').slice(0,50)} | zh:${(next.zh||'-').slice(0,40)}`);
  }
}
