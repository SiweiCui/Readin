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
  window.Android = {
    pickPdf() {
      window.__picked = true;
    },
    setInReader(v) {
      window.__inReader = v;
    },
    toast(m) {
      window.__toasts.push(m);
    },
  };
});

fs.mkdirSync(shotDir, { recursive: true });
const t0 = Date.now();
await page.goto(`http://127.0.0.1:${port}/index.html`);
await page.waitForSelector('#shelf:not(.hidden)', { timeout: 30000 });
await page.screenshot({ path: path.join(shotDir, 'a0-shelf-empty.png') });

// 点「导入」→ 壳会弹文件选择器；这里直接当作选完了
await page.click('#btnImport');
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

console.log('errors:', errors.length ? errors.slice(0, 12).join('\n') : 'none');
await browser.close();
server.close();
