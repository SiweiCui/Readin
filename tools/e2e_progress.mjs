// 阅读进度的端到端检查：读到一半 → 回书架 → 再点开，应该接着读，而不是从头（或跳到末尾）。
// 三个场景：热开（正文还在 DOM 里）、冷开（刷新页面，等于重启应用）、翻页模式。
// 用法: node e2e_progress.mjs [pdf路径] [--shots dir]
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
const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : '/tmp/shots-progress';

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
const ctx = await browser.newContext({ viewport: { width: 412, height: 880 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`[error] ${m.text()}`);
});
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));

fs.mkdirSync(shotDir, { recursive: true });
const ok = (name, cond, extra = '') => console.log(`${cond ? 'OK  ' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`);

// 内存里的进度、界面上的位置、库里存的进度（存库有 800ms 防抖，要等一下再读）
const prog = () =>
  page.evaluate(async () => {
    const R = window.__readin;
    const c = document.querySelector('#content');
    const db = await new Promise((res) => {
      const r = indexedDB.open('readin');
      r.onsuccess = () => res(r.result);
    });
    const books = await new Promise((res) => {
      const q = db.transaction('books').objectStore('books').getAll();
      q.onsuccess = () => res(q.result);
    });
    const mine = books.find((x) => R.S.meta && x.id === R.S.meta.id) || books[0];
    const sub = document.querySelector('#bookList .book-sub');
    return {
      index: R.S.meta ? R.S.meta.progress.index : -1,
      pct: R.S.meta ? R.S.meta.progress.pct : -1,
      scrollTop: Math.round(c.scrollTop),
      scrollLeft: Math.round(c.scrollLeft),
      ind: document.querySelector('#pageInd').textContent,
      db: mine ? mine.progress : null,
      shelf: sub ? sub.textContent : '',
      blocks: R.S.blocks.length,
    };
  });

const openReader = async () => {
  await page.click('#bookList .book');
  await page.waitForSelector('#reader:not(.hidden)');
  await page.waitForTimeout(700);
};
const toShelf = async () => {
  await page.evaluate(() => window.appBack());
  await page.waitForSelector('#shelf:not(.hidden)');
  await page.waitForTimeout(400);
};

// ---------------------------------------------------------------- 导入
await page.goto(`${base}/index.html`);
await page.waitForSelector('#shelf:not(.hidden)');
await page.click('#btnImport');
await page.waitForSelector('#importDlg:not(.hidden)');
const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#importDlg [data-kind="auto"]')]);
await chooser.setFiles(pdfPath);
await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
await page.waitForTimeout(800);

// ---------------------------------------------------------------- 1. 滚动模式：读到 60%
await page.evaluate(() => {
  const c = document.querySelector('#content');
  c.scrollTop = Math.round((c.scrollHeight - c.clientHeight) * 0.6);
});
await page.waitForTimeout(1500); // 等存库的防抖
const saved = await prog();
ok('滚到中间后进度记下来了', saved.index > 0 && saved.pct > 30 && saved.pct < 90 && saved.db && saved.db.index === saved.index, JSON.stringify(saved));

await toShelf();
const shelf = await prog();
ok('书架上显示已读百分比', shelf.shelf.includes(`已读 ${saved.pct}%`), shelf.shelf);

// ---------------------------------------------------------------- 2. 热开：正文还在 DOM 里
await openReader();
const warm = await prog();
ok('热开：接着读，没有回到开头', warm.index === saved.index && warm.scrollTop > 0, JSON.stringify(warm));
ok('热开：库里的进度没被冲掉', warm.db && warm.db.index === saved.index, JSON.stringify(warm.db));
await page.screenshot({ path: path.join(shotDir, '1-warm-reopen.png') });

// ---------------------------------------------------------------- 3. 冷开：刷新页面，等于重启应用
await toShelf();
await page.reload();
await page.waitForSelector('#shelf:not(.hidden)');
await page.waitForTimeout(400);
await openReader();
const cold = await prog();
ok('冷开：接着读，没有回到开头', cold.index === saved.index && cold.scrollTop > 0, JSON.stringify(cold));
ok('冷开：库里的进度没被冲掉', cold.db && cold.db.index === saved.index, JSON.stringify(cold.db));
await page.screenshot({ path: path.join(shotDir, '2-cold-reopen.png') });

// ---------------------------------------------------------------- 4. 翻页模式
await page.click('#btnMenu');
await page.waitForTimeout(200);
await page.click('#segPaging button[data-paging="page"]');
await page.waitForTimeout(300);
await page.evaluate(() => document.querySelector('.scrim')?.click());
await page.waitForTimeout(500);
await page.keyboard.press('ArrowRight');
await page.waitForTimeout(600);
await page.keyboard.press('ArrowRight');
await page.waitForTimeout(1500);
const paged = await prog();
ok('翻页模式下翻了两页', /\d+ \/ \d+/.test(paged.ind) && paged.scrollLeft > 0 && paged.db && paged.db.index > 0, JSON.stringify(paged));

await toShelf();
await openReader();
const pagedBack = await prog();
ok('翻页模式：重新打开还在原来那一页', pagedBack.ind === paged.ind && pagedBack.scrollLeft === paged.scrollLeft, JSON.stringify({ before: paged.ind, after: pagedBack.ind, left: pagedBack.scrollLeft }));
await page.screenshot({ path: path.join(shotDir, '3-paged-reopen.png') });

console.log('errors:', errors.length ? errors.slice(0, 12).join('\n') : 'none');
await browser.close();
server.close();
