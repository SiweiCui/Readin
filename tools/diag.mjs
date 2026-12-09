import fs from 'node:fs';
const book = JSON.parse(fs.readFileSync('/tmp/book.json','utf8'));
const all = book.chapters.flatMap(c=>c.blocks);
const miss = all.filter(b=>b.type!=='fig'&&b.type!=='table'&&!b.zh);
console.log('missing:', miss.length, JSON.stringify(miss.reduce((m,b)=>(m[b.type]=(m[b.type]||0)+1,m),{})));
const byPage = {};
for (const b of miss) (byPage[b.page]=byPage[b.page]||[]).push(b);
for (const p of Object.keys(byPage).map(Number).sort((a,b)=>byPage[b].length-byPage[a].length).slice(0,10)) {
  console.log(`  page ${p}: ${byPage[p].length}`);
  for (const b of byPage[p].slice(0,5)) console.log(`     [${b.type}] y=${Math.round(b.bbox[1])}-${Math.round(b.bbox[3])} x=${Math.round(b.bbox[0])} ${b.en.replace(/\n/g,' / ').slice(0,62)}`);
}
console.log('\n=== p12 是否还有图内标签残留');
for (const b of all.filter(b=>b.page===12)) console.log(`  [${b.type}] y=${Math.round(b.bbox[1])} ${b.en.replace(/\n/g,' / ').slice(0,60)}`);
console.log('\n=== p20 配对结果');
for (const b of all.filter(b=>b.page===20)) { console.log(`  [${b.type}] ${b.en.slice(0,50)}`); console.log(`      ZH ${(b.zh||'(missing)').slice(0,50)}`); }
