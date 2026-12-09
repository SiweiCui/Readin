// 端到端测试：起一个静态服务器，用无头 Chromium 跑真实的转换 + 阅读流程。
// 用法: node e2e.mjs [pdf路径] [--shots dir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pdfPath = process.argv[2] || process.env.PDF;
const shotIdx = process.argv.indexOf('--shots');
const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : '/tmp/shots';
const pdfName = path.basename(pdfPath);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.pdf': 'application/pdf',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.json': 'application/json',
};

const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  const file = u === '/test.pdf' ? pdfPath : path.join(ROOT, u);
  if (!file.startsWith(ROOT) && u !== '/test.pdf') {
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
const url = `http://127.0.0.1:${port}/web/index.html?pdf=/test.pdf&name=${encodeURIComponent(pdfName)}`;

const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.6, isMobile: true, hasTouch: true });
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${m.type()}] ${m.text()}`);
});
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));

fs.mkdirSync(shotDir, { recursive: true });
const t0 = Date.now();
await page.goto(url);

// 等转换完成：阅读器出现
await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
console.log('converted in %ss', ((Date.now() - t0) / 1000).toFixed(1));

const info = await page.evaluate(async () => {
  const blks = document.querySelectorAll('#content .blk');
  const imgs = document.querySelectorAll('#content img[data-key]');
  const loaded = [...imgs].filter((i) => i.src && i.naturalWidth > 0).length;
  const chapters = document.querySelectorAll('#tocList .toc-item').length;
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
    blocks: blks.length,
    imgs: imgs.length,
    loaded,
    chapters,
    books: await count('books'),
    images: await count('images'),
    chapTitle: document.querySelector('#chapTitle').textContent,
    firstText: document.querySelector('#content .blk')?.textContent.slice(0, 60),
  };
});
console.log('info:', JSON.stringify(info, null, 1));

await page.screenshot({ path: path.join(shotDir, '01-top.png') });
// 滚到第一张图
await page.evaluate(() => {
  const img = document.querySelector('#content img[data-key]');
  if (img) img.closest('.blk').scrollIntoView({ block: 'center' });
});
await page.waitForTimeout(1500);
await page.screenshot({ path: path.join(shotDir, '02-figure.png') });

// 打开设置面板切到中文
await page.click('#btnMenu');
await page.waitForTimeout(300);
await page.screenshot({ path: path.join(shotDir, '03-menu.png') });
await page.click('#segMode button[data-mode="zh"]');
await page.click('#segTheme button[data-theme="dark"]');
await page.waitForTimeout(300);
await page.keyboard.press('Escape');
await page.evaluate(() => document.querySelector('.scrim')?.click());
await page.waitForTimeout(400);
await page.screenshot({ path: path.join(shotDir, '04-dark-zh.png') });

// 目录
await page.click('#btnToc');
await page.waitForTimeout(400);
await page.screenshot({ path: path.join(shotDir, '05-toc.png') });
await page.evaluate(() => document.querySelector('.scrim')?.click());

// 点开一张图
await page.evaluate(() => {
  const img = [...document.querySelectorAll('#content img[data-key]')].find((i) => i.src);
  if (img) img.click();
});
await page.waitForTimeout(600);
await page.screenshot({ path: path.join(shotDir, '06-viewer.png') });
await page.click('#viewerClose');
await page.waitForTimeout(300);

// 跳到第三章看正文
await page.evaluate(() => {
  const items = document.querySelectorAll('#tocList .toc-item');
  if (items[3]) items[3].click();
});
await page.waitForTimeout(1200);
await page.screenshot({ path: path.join(shotDir, '07-chapter.png') });

// 找一张带图注的图
const figInfo = await page.evaluate(() => {
  const blks = [...document.querySelectorAll('#content .blk.fig, #content .blk.table')];
  const withCap = blks.find((b) => b.querySelector('.cap'));
  if (withCap) {
    withCap.scrollIntoView({ block: 'center' });
    return { i: withCap.dataset.i, cap: withCap.querySelector('.cap').textContent.slice(0, 60), n: blks.length };
  }
  return { n: blks.length };
});
console.log('figure:', JSON.stringify(figInfo));
await page.waitForTimeout(1500);
await page.screenshot({ path: path.join(shotDir, '08-figcap.png') });

// 找一个表格
await page.evaluate(() => {
  const t = document.querySelector('#content .blk.table');
  if (t) t.scrollIntoView({ block: 'center' });
});
await page.waitForTimeout(1500);
await page.screenshot({ path: path.join(shotDir, '09-table.png') });

console.log('errors:', errors.length ? errors.slice(0, 12).join('\n') : 'none');
await browser.close();
server.close();
