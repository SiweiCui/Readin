// 电脑端试用流程：文件选择器导入 + 键盘翻页 + 滚轮缩放。
// 用法: node e2e_desktop.mjs [pdf路径] [--shots dir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const pdfPath = process.argv[2] || process.env.PDF;
const shotIdx = process.argv.indexOf('--shots');
const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : '/tmp/shots-desktop';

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
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${m.type()}] ${m.text()}`);
});
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));

fs.mkdirSync(shotDir, { recursive: true });
const t0 = Date.now();
await page.goto(`http://127.0.0.1:${port}/index.html`);
await page.waitForSelector('#shelf:not(.hidden)', { timeout: 30000 });

// 电脑端走的是 <input type=file>
await page.click('#btnImport');
await page.waitForSelector('#importDlg:not(.hidden)');
const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#importDlg [data-kind="auto"]')]);
await chooser.setFiles(pdfPath);
await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
console.log('converted in %ss', ((Date.now() - t0) / 1000).toFixed(1));

const info = await page.evaluate(() => {
  const c = document.querySelector('#content');
  const first = document.querySelector('#content .blk');
  const r = first.getBoundingClientRect();
  return {
    blocks: document.querySelectorAll('#content .blk').length,
    chapters: document.querySelectorAll('#tocList .toc-item').length,
    contentWidth: Math.round(c.clientWidth),
    firstBlockLeft: Math.round(r.left),
    firstBlockWidth: Math.round(r.width),
    bookTitle: document.querySelector('#bookTitle').textContent,
  };
});
console.log('info:', JSON.stringify(info));
await page.screenshot({ path: path.join(shotDir, 'd1-reader.png') });

// 键盘翻页
const before = await page.evaluate(() => document.querySelector('#content').scrollTop);
await page.keyboard.press('PageDown');
await page.waitForTimeout(700);
await page.keyboard.press('ArrowDown');
await page.waitForTimeout(400);
const after = await page.evaluate(() => document.querySelector('#content').scrollTop);
console.log('keyboard scroll:', before, '->', after, after > before ? 'OK' : 'FAIL');
await page.screenshot({ path: path.join(shotDir, 'd2-scrolled.png') });

// 目录
await page.click('#btnToc');
await page.waitForTimeout(400);
await page.screenshot({ path: path.join(shotDir, 'd3-toc.png') });
await page.keyboard.press('Escape');
await page.evaluate(() => document.querySelector('.scrim')?.click());

// 设置：中文 + 深色
await page.click('#btnMenu');
await page.waitForTimeout(300);
await page.click('#segMode button[data-mode="zh"]');
await page.click('#segTheme button[data-theme="dark"]');
await page.waitForTimeout(300);
await page.screenshot({ path: path.join(shotDir, 'd4-settings.png') });
await page.evaluate(() => document.querySelector('.scrim')?.click());
await page.waitForTimeout(300);
await page.screenshot({ path: path.join(shotDir, 'd5-dark-zh.png') });

// 找一张图，滚轮放大
const imgOk = await page.evaluate(() => {
  const img = [...document.querySelectorAll('#content img[data-key]')].find((i) => i.src);
  if (!img) return false;
  img.closest('.blk').scrollIntoView({ block: 'center' });
  return true;
});
await page.waitForTimeout(1200);
if (imgOk) {
  await page.evaluate(() => {
    const img = [...document.querySelectorAll('#content img[data-key]')].find((i) => i.src);
    img.click();
  });
  await page.waitForTimeout(500);
  await page.mouse.move(720, 450);
  await page.mouse.wheel(0, -400);
  await page.waitForTimeout(300);
  const scale = await page.evaluate(() => document.querySelector('#viewerImg').style.transform);
  console.log('viewer transform after wheel:', scale);
  await page.screenshot({ path: path.join(shotDir, 'd6-viewer.png') });
  await page.click('#viewerClose');
}

console.log('errors:', errors.length ? errors.slice(0, 12).join('\n') : 'none');
await browser.close();
server.close();
