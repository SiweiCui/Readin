// 批注导出 / 导入的端到端检查：A 设备导出 → B 设备导入 → 两边逐条对上。
//   · A：建几条高亮 / 评论，从抽屉里点「导出批注」，把下载下来的文件存到磁盘
//   · B：全新的浏览器上下文（空的 IndexedDB，等于另一台设备）重新导入同一本 PDF，
//        再导入那份文件，断言高亮文字、颜色、评论、位置都和 A 一致；重复导入不多建
//   · C：把文件里的 block 改成越界值，断言仍然按摘录 + 前后文落回原块；
//        再试「书里没有这段话」和「根本不是 JSON」两种坏文件，都只提示、不报错
// 用法: node e2e_notesio.mjs [pdf路径] [--shots dir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const pdfPath =
  process.argv[2] && !process.argv[2].startsWith('--')
    ? process.argv[2]
    : process.env.PDF || path.join(ROOT, 'tools/fixtures/dual.compare.pdf');
const shotIdx = process.argv.indexOf('--shots');
const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : '/tmp/shots-notesio';
const outDir = '/tmp/readin-notesio';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  // 和壳里一样：PDF 从 /__pdf__ 流式读进来，B / C 两台「设备」靠它重新导入同一本书
  if (u === '/__pdf__') {
    res.writeHead(200, { 'Content-Type': 'application/pdf' });
    fs.createReadStream(pdfPath).pipe(res);
    return;
  }
  const file = path.join(WEB, u === '/' ? '/index.html' : u);
  if (!file.startsWith(WEB)) return void res.writeHead(403).end();
  fs.readFile(file, (err, buf) => {
    if (err) return void res.writeHead(404).end('nf');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

const errors = [];
const watch = (page, tag) => {
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`[${tag}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`[${tag} pageerror] ${e.message}`));
};

fs.mkdirSync(shotDir, { recursive: true });
fs.mkdirSync(outDir, { recursive: true });
const ok = (name, cond, extra = '') => console.log(`${cond ? 'OK  ' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`);

const newDevice = async (tag) => {
  const ctx = await browser.newContext({ viewport: { width: 412, height: 880 }, deviceScaleFactor: 2, acceptDownloads: true });
  const page = await ctx.newPage();
  watch(page, tag);
  return { ctx, page };
};

// 打开一本书：A 走文件选择器（和用户一样），B / C 走 ?pdf=__pdf__（省一次弹窗）
const openByChooser = async (page) => {
  await page.goto(`${base}/index.html`);
  await page.waitForSelector('#shelf:not(.hidden)');
  await page.click('#btnImport');
  await page.waitForSelector('#importDlg:not(.hidden)');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#importDlg [data-kind="auto"]')]);
  await chooser.setFiles(pdfPath);
  await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
  await page.waitForSelector('#content .blk');
  await page.waitForTimeout(400);
};
const openByUrl = async (page) => {
  await page.goto(`${base}/index.html?pdf=__pdf__&name=${encodeURIComponent(path.basename(pdfPath))}`);
  await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
  await page.waitForSelector('#content .blk');
  await page.waitForTimeout(400);
};

// 有这一门语言的块，第 n 个（下标和 e2e_notes.mjs 里的 select 一样）
const listBlocks = (page, side) =>
  page.evaluate((side) => {
    const out = [];
    [...document.querySelectorAll('#content .blk')].forEach((b) => {
      const sp = b.querySelector('.' + side);
      if (!sp) return;
      out.push({ n: out.length, dataI: Number(b.dataset.i), len: sp.textContent.length });
    });
    return out;
  }, side);

// 在第 n 块里挑一段：首尾都不是空白、前后都有字、这一块里只出现一次、不碰 avoid 里的区间。
// 中间允许有空白——英文一块里连着 12 个字没空格的地方几乎没有，而摘录本来就要折叠空白
const pick = (page, { n, side, len = 8, avoid = [] }) =>
  page.evaluate(
    ([n, side, len, avoid]) => {
      const blk = [...document.querySelectorAll('#content .blk')].filter((b) => b.querySelector('.' + side))[n];
      if (!blk) return null;
      const t = blk.querySelector('.' + side).textContent;
      const norm = t.replace(/\s+/g, ' ').trim();
      for (let i = 2; i + len + 2 <= t.length; i++) {
        const sub = t.slice(i, i + len);
        if (/^\s|\s$/.test(sub)) continue;
        if (/\s/.test(t[i - 1]) || /\s/.test(t[i + len])) continue;
        if (t.indexOf(sub) !== i || t.indexOf(sub, i + 1) !== -1) continue;
        if (norm.split(sub.replace(/\s+/g, ' ')).length - 1 !== 1) continue; // 折叠空白后也只出现一次
        if (avoid.some(([a, b]) => i < b && a < i + len)) continue;
        return { n, side, block: Number(blk.dataset.i), start: i, end: i + len, text: sub };
      }
      return null;
    },
    [n, side, len, avoid],
  );

const pickLen = async (page, opts, lens = [12, 10, 8, 6]) => {
  for (const len of lens) {
    const r = await pick(page, { ...opts, len });
    if (r) return r;
  }
  return null;
};

// 按原始偏移选中（块里已经有高亮时，文本被 <mark> 切成了好几段，得跨节点定位）
const selectRange = (page, r) =>
  page.evaluate(
    ([block, side, start, end]) => {
      const blk = document.querySelector(`#content .blk[data-i="${block}"]`);
      const sp = blk && blk.querySelector('.' + side);
      if (!sp) return null;
      sp.scrollIntoView({ block: 'center' });
      const locate = (off) => {
        const w = document.createTreeWalker(sp, NodeFilter.SHOW_TEXT);
        let acc = 0;
        let t;
        while ((t = w.nextNode())) {
          const l = t.nodeValue.length;
          if (off <= acc + l) return [t, off - acc];
          acc += l;
        }
        return null;
      };
      const a = locate(start);
      const b = locate(end);
      if (!a || !b) return null;
      const rg = document.createRange();
      rg.setStart(a[0], a[1]);
      rg.setEnd(b[0], b[1]);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(rg);
      window.__readin.updateSel();
      const S = window.__readin.S;
      return {
        text: sel.toString(),
        barShown: !document.querySelector('#selBar').classList.contains('hidden'),
        sel: S.sel ? { block: S.sel.block, side: S.sel.side, start: S.sel.start, end: S.sel.end } : null,
      };
    },
    [r.block, r.side, r.start, r.end],
  );

const addNoteOn = async (page, r, { color = 'y', comment = '' } = {}) => {
  const sel = await selectRange(page, r);
  if (!sel || !sel.barShown) return null;
  if (comment) {
    await page.click('#selBar [data-act=comment]');
    await page.waitForSelector('#noteDlg:not(.hidden)');
    await page.fill('#noteDlgText', comment);
    await page.click('#noteDlg [data-act=save]');
  } else {
    await page.click(`#selBar .dot.d-${color}`);
  }
  await page.waitForTimeout(350);
  return sel;
};

const readNotes = (page) =>
  page.evaluate(async () => {
    const R = window.__readin;
    const db = await new Promise((res) => {
      const r = indexedDB.open('readin');
      r.onsuccess = () => res(r.result);
    });
    const stored = await new Promise((res) => {
      const q = db.transaction('notes').objectStore('notes').getAll();
      q.onsuccess = () => res(q.result);
    });
    return {
      notes: R.S.notes.map((n) => ({
        id: n.id,
        block: n.block,
        side: n.side,
        start: n.start,
        end: n.end,
        text: n.text,
        color: n.color,
        comment: n.comment,
      })),
      stored: stored.length,
      marks: [...document.querySelectorAll('#content mark.hl')].map((m) => ({ text: m.textContent, cls: m.className })),
      annos: [...document.querySelectorAll('#content .anno-item')].map((m) => m.textContent),
      listed: document.querySelectorAll('#noteList .note-item').length,
      fingerprint: R.nio.bookFingerprint(R.S.blocks),
      blockCount: R.S.blocks.length,
      title: (R.S.meta && R.S.meta.title) || '',
      fileName: R.nio.fileNameFor(R.S.meta),
    };
  });

const toastText = (page) => page.evaluate(() => document.querySelector('#toast').textContent);
const toastGone = (page) =>
  page.waitForFunction(() => document.querySelector('#toast').classList.contains('hidden'), null, { timeout: 9000 }).catch(() => {});

const openNotesTab = async (page) => {
  await page.click('#btnToc');
  await page.waitForSelector('#toc:not(.hidden)');
  await page.click('#drawerTabs button[data-tab=notes]');
  await page.waitForSelector('#noteTools:not(.hidden)');
};

const importFile = async (page, file) => {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#btnImportNotes')]);
  await chooser.setFiles(file);
};

const keyOf = (n) => `${n.block}|${n.side}|${n.start}|${n.end}`;
const sameNote = (a, b) =>
  a.block === b.block && a.side === b.side && a.start === b.start && a.end === b.end && a.text === b.text && a.color === b.color && (a.comment || '') === (b.comment || '');

// ================================================================ A 设备
const { ctx: ctxA, page: A } = await newDevice('A');
await openByChooser(A);

const zhA = (await listBlocks(A, 'zh')).filter((b) => b.len >= 60);
const enA = (await listBlocks(A, 'en')).filter((b) => b.len >= 60);
ok('样本里有足够长的中英文块', zhA.length >= 3 && enA.length >= 1, JSON.stringify({ zh: zhA.length, en: enA.length }));

const r1 = await pickLen(A, { n: zhA[0].n, side: 'zh' }, [8]);
const r4 = r1 && (await pickLen(A, { n: zhA[0].n, side: 'zh', avoid: [[r1.start, r1.end]] }, [8]));
const r2 = await pickLen(A, { n: zhA[1].n, side: 'zh' }, [10]);
const r3 = await pickLen(A, { n: enA[0].n, side: 'en' }, [12]);
ok('挑到了四段可以高亮的文字', !!(r1 && r4 && r2 && r3), JSON.stringify([r1, r4, r2, r3]));

const s1 = r1 && (await addNoteOn(A, r1, { color: 'g' }));
const s4 = r4 && (await addNoteOn(A, r4, { color: 'p' }));
const s2 = r2 && (await addNoteOn(A, r2, { comment: '这一段讲的是训练负荷，注意别练过头。' }));
const s3 = r3 && (await addNoteOn(A, r3, { comment: 'English side comment, with a comma.' }));
ok('四段都选中了并且弹出工具条', !!(s1 && s4 && s2 && s3) && s1.sel.block === r1.block, JSON.stringify(s1 && s1.sel));

let stA = await readNotes(A);
ok('A 上建了 4 条批注', stA.notes.length === 4 && stA.stored === 4 && stA.marks.length === 4, JSON.stringify({ n: stA.notes.length, stored: stA.stored, marks: stA.marks.length }));
ok('同一块里的两条高亮互不干扰', stA.marks.length === 4, JSON.stringify(stA.marks.map((m) => m.text)));

await toastGone(A);
await openNotesTab(A);
const fileA = path.join(outDir, 'A.readin-notes.json');
const [dl] = await Promise.all([A.waitForEvent('download', { timeout: 20000 }), A.click('#btnExportNotes')]);
await dl.saveAs(fileA);
const suggested = dl.suggestedFilename();
ok('导出文件名是 <书名>.readin-notes.json', suggested === stA.fileName && /\.readin-notes\.json$/.test(suggested), `${suggested} / ${stA.fileName}`);
ok('点导出后提示条数', (await toastText(A)).includes('4'), await toastText(A));
await A.screenshot({ path: path.join(shotDir, 'A-exported.png') });

const doc = JSON.parse(fs.readFileSync(fileA, 'utf8'));
ok('文件头是 readin-notes v1', doc.format === 'readin-notes' && doc.version === 1, JSON.stringify({ format: doc.format, version: doc.version }));
ok('文件里 4 条批注，字段齐全', doc.notes.length === 4 && doc.notes.every((n) => typeof n.text === 'string' && typeof n.pre === 'string' && typeof n.post === 'string' && typeof n.srcId === 'string' && n.end > n.start), JSON.stringify(doc.notes.map((n) => [n.block, n.side, n.start, n.end, n.text])));
ok('至少一条带上了前后文', doc.notes.some((n) => n.pre && n.post), JSON.stringify(doc.notes.map((n) => [n.pre, n.post])));
ok('指纹和块数写进文件了', /^fnv1a32:[0-9a-f]{8}$/.test(doc.book.fingerprint) && doc.book.fingerprint === stA.fingerprint && doc.book.blockCount === stA.blockCount, `${doc.book.fingerprint} / ${doc.book.blockCount}`);
ok('srcId 是 A 自己的批注 id', doc.notes.every((n) => stA.notes.some((x) => x.id === n.srcId)));
const expected = stA.notes.map((n) => ({ block: n.block, side: n.side, start: n.start, end: n.end, text: n.text, color: n.color, comment: n.comment }));
const nComments = expected.filter((n) => n.comment).length;

// ================================================================ B 设备：另一台空的设备
const { ctx: ctxB, page: B } = await newDevice('B');
await openByUrl(B);
let stB = await readNotes(B);
ok('B 是空的：没有任何批注', stB.notes.length === 0 && stB.stored === 0 && stB.marks.length === 0);
ok('B 上这本书的指纹和 A 一样', stB.fingerprint === doc.book.fingerprint, `${stB.fingerprint} / ${doc.book.fingerprint}`);

// B 自己先有一条批注：导入不该动它
const zhB = (await listBlocks(B, 'zh')).filter((b) => b.len >= 60 && !expected.some((n) => n.block === b.dataI));
const rb = zhB.length ? await pickLen(B, { n: zhB[0].n, side: 'zh' }, [9, 8, 6]) : null;
const sb = rb && (await addNoteOn(B, rb, { color: 'b' }));
ok('B 自己先建了一条高亮', !!(sb && rb) && (await readNotes(B)).notes.length === 1, JSON.stringify(rb));
const ownB = (await readNotes(B)).notes[0];

await toastGone(B);
await openNotesTab(B);
await importFile(B, fileA);
await B.waitForFunction((n) => window.__readin.S.notes.length === n, expected.length + 1, { timeout: 30000 }).catch(() => {});
stB = await readNotes(B);
const tB = await toastText(B);
ok('B 导入后一共 5 条（自己的那条还在）', stB.notes.length === 5 && stB.stored === 5, JSON.stringify({ n: stB.notes.length, stored: stB.stored }));
ok('提示里写了导入条数', tB.includes(`导入 ${expected.length} 条`), tB);

const got = new Map(stB.notes.map((n) => [keyOf(n), n]));
const missing = expected.filter((e) => !got.has(keyOf(e)));
ok('A 的每一条都在 B 的同一块、同一位置', missing.length === 0, JSON.stringify(missing));
ok('颜色、评论、摘录逐条一致', expected.every((e) => got.has(keyOf(e)) && sameNote(e, got.get(keyOf(e)))), JSON.stringify(stB.notes.map((n) => [n.block, n.side, n.start, n.end, n.color, n.comment])));
ok('B 自己的那条没被动过', stB.notes.some((n) => n.id === ownB.id && n.text === ownB.text && n.color === ownB.color), JSON.stringify(ownB));
ok('界面上的高亮和评论都画出来了', stB.marks.length === 5 && stB.annos.length === nComments, JSON.stringify({ marks: stB.marks.map((m) => m.text), annos: stB.annos }));
ok(
  '每条高亮的颜色都对',
  expected.every((e) => stB.marks.some((m) => m.text === e.text && m.cls.includes('hl-' + e.color))),
  JSON.stringify(stB.marks),
);
ok('批注列表里也是 5 条', stB.listed === 5, String(stB.listed));
ok('导入的批注换了本机新 id', stB.notes.every((n) => !doc.notes.some((f) => f.srcId === n.id)));
await B.screenshot({ path: path.join(shotDir, 'B-imported.png') });

// 同一份文件再导一次：一条都不该多建
await toastGone(B);
await importFile(B, fileA);
await B.waitForFunction((n) => /跳过/.test(document.querySelector('#toast').textContent) && window.__readin.S.notes.length === n, expected.length + 1, { timeout: 20000 }).catch(() => {});
const stB2 = await readNotes(B);
ok('重复导入不新增', stB2.notes.length === 5 && stB2.stored === 5 && stB2.marks.length === 5, JSON.stringify({ n: stB2.notes.length, stored: stB2.stored }));
ok('提示里写了跳过重复', (await toastText(B)).includes(`跳过 ${expected.length} 条重复`), await toastText(B));

// ================================================================ C 设备：位置全是错的，靠摘录找回来
const docC = JSON.parse(JSON.stringify(doc));
docC.notes = docC.notes.map((n) => ({ ...n, block: 999999, start: 0, end: 1 }));
docC.notes.push({
  srcId: 'ghost',
  block: 0,
  side: 'zh',
  start: 0,
  end: 5,
  text: '这段文字书里根本不存在',
  pre: '',
  post: '',
  color: 'y',
  comment: '这条不该被导入',
  createdAt: Date.now(),
  updatedAt: Date.now(),
});
const fileC = path.join(outDir, 'C.readin-notes.json');
fs.writeFileSync(fileC, JSON.stringify(docC, null, 2));

const { ctx: ctxC, page: C } = await newDevice('C');
await openByUrl(C);
await openNotesTab(C);
await importFile(C, fileC);
await C.waitForFunction((n) => window.__readin.S.notes.length === n, expected.length, { timeout: 30000 }).catch(() => {});
const stC = await readNotes(C);
const tC = await toastText(C);
const gotC = new Map(stC.notes.map((n) => [keyOf(n), n]));
ok('block 越界也能按摘录落回原块', stC.notes.length === expected.length && expected.every((e) => gotC.has(keyOf(e)) && sameNote(e, gotC.get(keyOf(e)))), JSON.stringify(stC.notes.map((n) => [n.block, n.side, n.start, n.end, n.text])));
ok('对不上的那条只计数', tC.includes('1 条没对上') && !stC.notes.some((n) => n.comment === '这条不该被导入'), tC);
ok('C 上高亮和评论照常显示', stC.marks.length === expected.length && stC.annos.length === nComments, JSON.stringify({ marks: stC.marks.length, annos: stC.annos.length }));
await C.screenshot({ path: path.join(shotDir, 'C-reanchored.png') });

// 另一本书的批注：一条都对不上 → 什么都不导入
const fileX = path.join(outDir, 'X.readin-notes.json');
fs.writeFileSync(
  fileX,
  JSON.stringify({
    format: 'readin-notes',
    version: 1,
    exportedAt: Date.now(),
    book: { title: '另一本书', fingerprint: 'fnv1a32:deadbeef', blockCount: 3 },
    notes: [{ srcId: 'x1', block: 0, side: 'zh', start: 0, end: 5, text: '这段文字书里根本不存在', color: 'y', comment: '', createdAt: 1, updatedAt: 1 }],
  }),
);
await toastGone(C);
await importFile(C, fileX);
await C.waitForFunction(() => /对不上/.test(document.querySelector('#toast').textContent), null, { timeout: 20000 }).catch(() => {});
const stX = await readNotes(C);
ok('别的书的批注不会被硬塞进来', stX.notes.length === expected.length && stX.stored === expected.length, await toastText(C));

// 根本不是 JSON
const fileBad = path.join(outDir, 'bad.json');
fs.writeFileSync(fileBad, '这不是 JSON');
await toastGone(C);
await importFile(C, fileBad);
await C.waitForFunction(() => /JSON/.test(document.querySelector('#toast').textContent), null, { timeout: 20000 }).catch(() => {});
const stBad = await readNotes(C);
ok('不是 JSON 的文件只提示', (await toastText(C)).includes('这不是一个 JSON 文件') && stBad.notes.length === expected.length, await toastText(C));

console.log('errors:', errors.length ? errors.slice(0, 12).join('\n') : 'none');
await ctxA.close();
await ctxB.close();
await ctxC.close();
await browser.close();
server.close();
