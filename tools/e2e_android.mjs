// 模拟安卓壳的行为做端到端验证：
//   · 页面从「根目录」提供（和 assets/web/... 一样）
//   · 注入 window.Android 桥
//   · 用 window.onPdfPicked(name) 触发导入，PDF 从 /__pdf__ 流式读入
// 用法: node e2e_android.mjs [pdf路径] [--shots dir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const pdfPath = process.argv[2] || process.env.PDF;
const shotIdx = process.argv.indexOf('--shots');
const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : '/tmp/shots-android';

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
  if (u === '/__pdf__') {
    // 和壳里一样：不管有没有 query，直接把整个文件流回去
    res.writeHead(200, { 'Content-Type': 'application/pdf' });
    fs.createReadStream(pdfPath).pipe(res);
    return;
  }
  const rel = u === '/' ? '/index.html' : u;
  const file = path.join(WEB, rel);
  if (!file.startsWith(WEB)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404).end('nf');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const ctx = await browser.newContext({
  viewport: { width: 412, height: 915 },
  deviceScaleFactor: 2.6,
  isMobile: true,
  hasTouch: true,
});
const page = await ctx.newPage();
const errors = [];
const toasts = [];
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${m.type()}] ${m.text()}`);
});
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));

// 壳在页面脚本之前注入桥
await page.addInitScript(() => {
  window.__toasts = [];
  window.__saved = null; // 导出：壳存下内容，等用户在「另存为」里选完位置再写出去
  window.__notes = ''; // 导入：壳把选中的文件读进内存，页面同步来取
  window.__pickedNotes = false;
  window.Android = {
    pickPdf() {
      window.__picked = true;
      window.__pickedKind = window.__readin && window.__readin.getImportKind();
    },
    setInReader(v) {
      window.__inReader = v;
    },
    toast(m) {
      window.__toasts.push(m);
    },
    saveFile(name, content) {
      window.__saved = { name, content };
      // 真实壳里是用户选完位置、写完文件之后才回调；这里直接当写成功了
      setTimeout(() => window.onNotesSaved && window.onNotesSaved(true, name), 0);
    },
    pickNotes() {
      window.__pickedNotes = true;
    },
    pickSource(bookId) {
      window.__pickedSource = bookId;
    },
    takeNotes() {
      const s = window.__notes;
      window.__notes = '';
      return s;
    },
  };
});

fs.mkdirSync(shotDir, { recursive: true });
const t0 = Date.now();
await page.goto(`http://127.0.0.1:${port}/index.html`);
await page.waitForSelector('#shelf:not(.hidden)', { timeout: 30000 });
await page.screenshot({ path: path.join(shotDir, 'a0-shelf-empty.png') });

// 点「导入」→ 选类型 → 壳弹文件选择器；这里直接当作选完了
await page.click('#btnImport');
await page.waitForSelector('#importDlg:not(.hidden)');
await page.click('#importDlg [data-kind="auto"]');
await page.waitForTimeout(200);
const picked = await page.evaluate(() => window.__picked === true);
await page.evaluate((n) => window.onPdfPicked(n), path.basename(pdfPath));

await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
console.log('converted in %ss', ((Date.now() - t0) / 1000).toFixed(1));

const info = await page.evaluate(async () => {
  const imgs = [...document.querySelectorAll('#content img[data-key]')];
  const db = await new Promise((res) => {
    const r = indexedDB.open('readin');
    r.onsuccess = () => res(r.result);
  });
  const count = (name) =>
    new Promise((res) => {
      const q = db.transaction(name).objectStore(name).count();
      q.onsuccess = () => res(q.result);
    });
  return {
    bridgePickCalled: window.__picked === true,
    inReader: window.__inReader,
    blocks: document.querySelectorAll('#content .blk').length,
    imgs: imgs.length,
    loadedImgs: imgs.filter((i) => i.src && i.naturalWidth > 0).length,
    chapters: document.querySelectorAll('#tocList .toc-item').length,
    books: await count('books'),
    images: await count('images'),
    title: document.querySelector('#chapTitle').textContent,
    toasts: window.__toasts,
  };
});
console.log('info:', JSON.stringify(info, null, 1));

await page.screenshot({ path: path.join(shotDir, 'a1-reader.png') });

// 返回键：阅读器 → 书架
const back = await page.evaluate(() => window.appBack());
await page.waitForTimeout(400);
const onShelf = await page.evaluate(() => !document.querySelector('#shelf').classList.contains('hidden'));
console.log('appBack ->', back, 'onShelf:', onShelf, 'inReader:', await page.evaluate(() => window.__inReader));
await page.screenshot({ path: path.join(shotDir, 'a2-shelf.png') });

// 再点开书
await page.click('#shelf .book');
await page.waitForSelector('#reader:not(.hidden)', { timeout: 20000 });
await page.waitForTimeout(800);
await page.screenshot({ path: path.join(shotDir, 'a3-reopen.png') });
console.log(
  'reopen blocks:',
  await page.evaluate(() => document.querySelectorAll('#content .blk').length),
);

// 中文模式下不该有整块被吞掉的内容
const zhCheck = await page.evaluate(() => {
  const prev = document.body.dataset.mode;
  document.body.dataset.mode = 'zh';
  const bad = [...document.querySelectorAll('#content .blk')].filter((b) => {
    if (b.classList.contains('fig') || b.classList.contains('table')) return false;
    if (b.querySelector('.zh')) return false;
    const en = b.querySelector('.en');
    if (!en) return true;
    return getComputedStyle(en).display === 'none';
  });
  document.body.dataset.mode = prev;
  return { hiddenBlocks: bad.length, sample: bad.slice(0, 3).map((b) => b.textContent.slice(0, 50)) };
});
console.log('zh-mode check:', JSON.stringify(zhCheck));

// ---------------------------------------------------------------- 批注的导出 / 导入（走壳里的桥）
// 新加的断言要打出 FAIL 才拦得住发版（build_apk.sh 的 run() 是靠 grep 输出判定的）
const ok = (name, cond, extra = '') => console.log(`${cond ? 'OK  ' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`);
const toastNow = () => page.evaluate(() => document.querySelector('#toast').textContent);

// 先在这台设备上建一条高亮
const noteInfo = await page.evaluate(() => {
  const R = window.__readin;
  const i = R.S.blocks.findIndex((b) => b && typeof b.zh === 'string' && b.zh.length >= 60 && ['fig', 'table', 'formula'].indexOf(b.type) < 0);
  if (i < 0) return null;
  const t = R.S.blocks[i].zh;
  const info = { block: i, side: 'zh', start: 2, end: 12, text: t.slice(2, 12) };
  R.addNote(info, 'g', false);
  return info;
});
await page.waitForTimeout(400);
ok('建了一条高亮', !!noteInfo && (await page.evaluate(() => window.__readin.S.notes.length)) === 1, JSON.stringify(noteInfo));

if (noteInfo) {
  // 导出：壳里没有 DownloadListener，<a download> 下不了东西，页面得走 Android.saveFile
  await page.click('#btnToc');
  await page.waitForSelector('#toc:not(.hidden)');
  await page.click('#drawerTabs button[data-tab=notes]');
  await page.waitForSelector('#noteTools:not(.hidden)');
  await page.click('#btnExportNotes');
  await page.waitForFunction(() => !!window.__saved, null, { timeout: 10000 }).catch(() => {});
  const saved = await page.evaluate(() => window.__saved);
  let savedDoc = null;
  try {
    savedDoc = JSON.parse(saved && saved.content);
  } catch (e) {
    savedDoc = null;
  }
  ok(
    '导出走的是桥 saveFile，内容是 readin-notes v1',
    !!saved && /\.readin-notes\.json$/.test(saved.name) && !!savedDoc && savedDoc.format === 'readin-notes' && savedDoc.version === 1 && savedDoc.notes.length === 1,
    JSON.stringify(saved && { name: saved.name, bytes: saved.content.length }),
  );
  await page.waitForFunction(() => /已导出到/.test(document.querySelector('#toast').textContent), null, { timeout: 5000 }).catch(() => {});
  ok('存完回调 onNotesSaved 弹了提示', (await toastNow()).includes('已导出到'), await toastNow());
  await page.screenshot({ path: path.join(shotDir, 'a4-exported.png') });

  // 导入：另一台设备导出的文件，位置全是错的，靠摘录找回来；内容由桥同步交给页面
  const ghost = await page.evaluate((info) => {
    const R = window.__readin;
    const t = R.S.blocks[info.block].zh;
    const norm = t.replace(/\s+/g, ' ').trim();
    for (let from = 20; from + 10 <= t.length; from++) {
      const sub = t.slice(from, from + 8);
      if (/^\s|\s$/.test(sub) || /\s/.test(t[from - 1]) || /\s/.test(t[from + 8])) continue;
      if (norm.split(sub.replace(/\s+/g, ' ')).length - 1 !== 1) continue;
      window.__notes = JSON.stringify({
        format: 'readin-notes',
        version: 1,
        exportedAt: Date.now(),
        book: { title: '另一台设备', fingerprint: '', blockCount: 0 },
        notes: [
          {
            srcId: 'ghost',
            block: 999999,
            side: 'zh',
            start: 0,
            end: 1,
            text: sub,
            pre: '',
            post: '',
            color: 'b',
            comment: '从另一台设备来的',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
      });
      return { text: sub, from };
    }
    return null;
  }, noteInfo);
  ok('准备好了另一台设备的批注文件', !!ghost, JSON.stringify(ghost));

  await page.click('#btnImportNotes');
  await page.waitForTimeout(200);
  ok('点导入 → 壳的 pickNotes 被调用', await page.evaluate(() => window.__pickedNotes === true));
  // 真实壳里是用户选完文件、读进内存之后才回调 onNotesPicked
  await page.evaluate(() => window.onNotesPicked());
  await page.waitForFunction(() => window.__readin.S.notes.length === 2, null, { timeout: 15000 }).catch(() => {});
  const after = await page.evaluate(() => ({
    n: window.__readin.S.notes.length,
    got: window.__readin.S.notes.map((x) => ({ block: x.block, text: x.text, color: x.color, comment: x.comment })),
    marks: [...document.querySelectorAll('#content mark.hl')].map((m) => m.textContent),
    annos: [...document.querySelectorAll('#content .anno-item')].map((m) => m.textContent),
    toast: document.querySelector('#toast').textContent,
    left: window.Android.takeNotes(),
  }));
  ok('导入后多了一条，位置按摘录落回原块', after.n === 2 && after.got.some((x) => x.block === noteInfo.block && x.comment === '从另一台设备来的'), JSON.stringify(after.got));
  ok('高亮和评论都画出来了', after.marks.length === 2 && after.annos.some((a) => a.includes('从另一台设备来的')), JSON.stringify({ marks: after.marks, annos: after.annos }));
  ok('提示里写了导入条数', after.toast.includes('导入 1 条'), after.toast);
  ok('桥里的内容取完即清', after.left === '');
  await page.screenshot({ path: path.join(shotDir, 'a5-imported.png') });
}

// ---------------------------------------------------------------- 云同步：老书没有原 PDF 时走壳的 pickSource
const bookId = await page.evaluate(() => (window.__readin.S.meta ? window.__readin.S.meta.id : ''));
await page.evaluate(() => window.__readin.backToShelf());
await page.waitForSelector('#shelf:not(.hidden)');
await page.waitForSelector('#bookList .book .book-cloud');
const srcPick = await page.evaluate(async () => {
  // 只把内存里的设置标成「已连接」：本机没有原 PDF，uploadLocalBook 会直接去调壳，
  // 不会真的发网络请求
  const d = window.__readin.S.settings.drive;
  d.clientId = 'test-client.apps.googleusercontent.com';
  d.clientSecret = 'test-secret';
  d.refreshToken = 'rt-fake';
  d.accessToken = 'at-fake';
  d.expiresAt = Date.now() + 3600000;
  document.querySelector('#bookList .book .book-cloud').click();
  await new Promise((r) => setTimeout(r, 400));
  return { picked: window.__pickedSource || '', toast: document.querySelector('#toast').textContent };
});
ok('老书补原 PDF 会调壳的 pickSource', srcPick.picked === bookId && !!bookId, JSON.stringify({ got: srcPick.picked, want: bookId }));
ok('提示让用户去选原 PDF', srcPick.toast.includes('选一下这本书的原 PDF'), srcPick.toast);

console.log('errors:', errors.length ? errors.slice(0, 12).join('\n') : 'none');
await browser.close();
server.close();
