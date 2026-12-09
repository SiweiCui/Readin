import fs from 'node:fs';
const book = JSON.parse(fs.readFileSync('/tmp/book.json','utf8'));
const all = book.chapters.flatMap(c=>c.blocks);
const want = Number(process.argv[2]||20);
for (const b of all.filter(b=>b.page===want)) {
  const lines = b.en.split('\n');
  console.log(`[${b.type}] y=${Math.round(b.bbox[1])}-${Math.round(b.bbox[3])} x=${Math.round(b.bbox[0])}-${Math.round(b.bbox[2])} (${lines.length}行)`);
  console.log('   EN:', b.en.replace(/\n/g,' ⏎ ').slice(0,100));
  console.log('   ZH:', (b.zh||'(missing)').replace(/\n/g,' ⏎ ').slice(0,100));
}
