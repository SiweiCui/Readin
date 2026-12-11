// 影印版（整页扫描图 + OCR 文字层）的端到端检查。
// 样本 tools/fixtures/scan.ocr.pdf 由 make_scan_fixture.mjs 生成：
//   第 1 页 = 位图 + 不可见文字层（正文、图内标签、Figure 1 图注）
//   第 2 页 = 只有位图，没有文字层（验证整页兜底）
// 用法: node e2e_scan.mjs [--shots dir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const PDF = path.join(ROOT, 'tools', 'fixtures', 'scan.ocr.pdf');
const shotIdx = process.argv.indexOf('--shots');
const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : '/tmp/shots-scan';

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
const port = server.address().port;

const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const ctx = await browser.newContext({ viewport: { width: 412, height: 880 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => {
  if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${m.type()}] ${m.text()}`);
});
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));
const ok = (name, cond, extra = '') => console.log(`${cond ? 'OK  ' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`);

fs.mkdirSync(shotDir, { recursive: true });
await page.goto(`http://127.0.0.1:${port}/index.html`);
await page.waitForSelector('#shelf:not(.hidden)', { timeout: 30000 });

await page.click('#btnImport');
await page.waitForSelector('#importDlg:not(.hidden)');
const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#importDlg [data-kind="auto"]')]);
await chooser.setFiles(PDF);
await page.waitForSelector('#reader:not(.hidden)', { timeout: 120000 });
await page.waitForTimeout(600);

const st = await page.evaluate(() => {
  const blocks = window.__readin.S.blocks;
  const figs = blocks.filter((b) => b.type === 'fig');
  const figEls = [...document.querySelectorAll('#content .blk.fig')];
  const imgs = [...document.querySelectorAll('#content .blk.fig img[data-key]')];
  const text = [...document.querySelectorAll('#content .blk')].map((b) => b.textContent).join('\n');
  const pText = [...document.querySelectorAll('#content .blk.p, #content .blk.li')].map((b) => b.textContent).join('\n');
  return {
    stats: window.__readin.S.meta.stats,
    blocks: blocks.length,
    types: blocks.reduce((m, b) => ((m[b.type] = (m[b.type] || 0) + 1), m), {}),
    figs: figs.map((b) => ({ page: b.page, bbox: b.bbox.map((v) => Math.round(v)), cap: b.caption ? b.caption.en || b.caption.zh : null })),
    figEls: figEls.length,
    capEls: figEls.filter((f) => f.querySelector('.cap')).length,
    capText: figEls.map((f) => (f.querySelector('.cap')?.textContent || '').trim()).filter(Boolean),
    captionBlocks: document.querySelectorAll('#content .blk.caption').length,
    imgs: imgs.length,
    loaded: imgs.filter((i) => i.naturalWidth > 0 && i.src.startsWith('blob:')).length,
    text,
    pText,
  };
});

const page2 = st.figs.find((f) => f.page === 2);
ok('扫描页被认成影印版', st.stats && st.stats.figs === 2, JSON.stringify(st.stats));
ok('正文仍来自 OCR 文字层', st.text.includes('invisible OCR layer'));
ok('图区被裁成图片并渲染', st.figEls === 2 && st.imgs === 2 && st.loaded === 2, `${st.loaded}/${st.imgs}`);
ok('图注挂在图下面', st.capEls >= 1 && st.capText.some((t) => t.includes('Figure 1')), JSON.stringify(st.capText));
ok('没有文字层的整页有兜底图', !!page2 && page2.bbox[2] >= 480 && page2.bbox[3] >= 720, JSON.stringify(page2));
ok('图内标签没有被当成正文', !st.pText.includes('CLK') && st.captionBlocks === 0, `caption 块 ${st.captionBlocks}`);
await page.screenshot({ path: path.join(shotDir, 'scan.png') });

console.log('errors:', errors.length ? errors.slice(0, 12).join('\n') : 'none');
await browser.close();
server.close();