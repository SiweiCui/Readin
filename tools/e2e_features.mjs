// 新功能的端到端检查：翻页模式 / 单语书 / 公式块。
// 用法: node e2e_features.mjs <pdf> [--shots dir] [--tag name]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const pdfPath = process.argv[2];
const arg = (k, d) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : d;
};
const shotDir = arg('--shots', '/tmp/shots-features');
const tag = arg('--tag', 'book');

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

fs.mkdirSync(shotDir, { recursive: true });
const t0 = Date.now();
await page.goto(`http://127.0.0.1:${port}/index.html`);
await page.waitForSelector('#shelf:not(.hidden)');
await page.click('#btnImport');
await page.waitForSelector('#importDlg:not(.hidden)');
const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#importDlg [data-kind="auto"]')]);
await chooser.setFiles(pdfPath);
await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
console.log('converted in %ss', ((Date.now() - t0) / 1000).toFixed(1));

const info = await page.evaluate(() => ({
  title: document.querySelector('#bookTitle').textContent,
  blocks: document.querySelectorAll('#content .blk').length,
  formulas: document.querySelectorAll('#content .blk.formula').length,
  figs: document.querySelectorAll('#content .blk.fig').length,
  li: document.querySelectorAll('#content .blk.li').length,
  mode: document.body.dataset.mode,
  modeRowHidden: document.querySelector('#rowMode').classList.contains('hidden'),
  monoNote: document.querySelector('#monoNote').textContent,
  chap: document.querySelector('#chapTitle').textContent,
}));
console.log('info:', JSON.stringify(info));
await page.screenshot({ path: path.join(shotDir, `${tag}-1-scroll.png`) });

// 滚动模式下正文不该能横向滚动：长链接之类没有空格的长串会把整页撑宽，往右滑出一片空白
const hs = await page.evaluate(() => {
  const c = document.querySelector('#content');
  return { scrollW: c.scrollWidth, clientW: c.clientWidth, overflowX: getComputedStyle(c).overflowX };
});
console.log('横向溢出:', JSON.stringify(hs), hs.scrollW <= hs.clientW + 1 ? 'OK' : 'FAIL');

// ---- 切到翻页模式
await page.click('#btnMenu');
await page.waitForTimeout(200);
await page.click('#segPaging button[data-paging="page"]');
await page.waitForTimeout(300);
await page.evaluate(() => document.querySelector('.scrim')?.click());
await page.waitForTimeout(400);

const pg1 = await page.evaluate(() => {
  const c = document.querySelector('#content');
  return {
    paged: c.classList.contains('paged'),
    ind: document.querySelector('#pageInd').textContent,
    scrollLeft: Math.round(c.scrollLeft),
    scrollWidth: c.scrollWidth,
    clientWidth: c.clientWidth,
    colW: c.style.columnWidth,
    overflowY: getComputedStyle(c).overflowY,
  };
});
console.log('paged:', JSON.stringify(pg1));
await page.screenshot({ path: path.join(shotDir, `${tag}-2-page1.png`) });

// 键盘翻页
await page.keyboard.press('ArrowRight');
await page.waitForTimeout(600);
const pg2 = await page.evaluate(() => ({
  ind: document.querySelector('#pageInd').textContent,
  scrollLeft: Math.round(document.querySelector('#content').scrollLeft),
  chap: document.querySelector('#chapTitle').textContent,
}));
console.log('after ArrowRight:', JSON.stringify(pg2), pg2.scrollLeft > pg1.scrollLeft ? 'OK' : 'FAIL');

// 点右侧翻页，再点左侧翻回去
const box = await page.locator('#content').boundingBox();
const closeViewer = async () => {
  if (await page.evaluate(() => !document.querySelector('#viewer').classList.contains('hidden'))) {
    await page.click('#viewerClose');
    await page.waitForTimeout(200);
  }
};
await page.mouse.click(box.x + box.width * 0.92, box.y + box.height * 0.12);
await page.waitForTimeout(600);
const pg3 = await page.evaluate(() => document.querySelector('#pageInd').textContent);
await closeViewer();
await page.mouse.click(box.x + box.width * 0.06, box.y + box.height * 0.12);
await page.waitForTimeout(600);
const pg4 = await page.evaluate(() => document.querySelector('#pageInd').textContent);
await closeViewer();
console.log('tap right ->', pg3, '| tap left ->', pg4);
await page.screenshot({ path: path.join(shotDir, `${tag}-3-page3.png`) });

// 目录跳转
const tocN = await page.evaluate(() => document.querySelectorAll('#tocList .toc-item').length);
if (tocN > 1) {
  await page.click('#btnToc');
  await page.waitForTimeout(300);
  await page.click('#tocList .toc-item:last-child');
  await page.waitForTimeout(900);
  const after = await page.evaluate(() => ({
    ind: document.querySelector('#pageInd').textContent,
    chap: document.querySelector('#chapTitle').textContent,
  }));
  console.log('toc jump ->', JSON.stringify(after));
  await page.screenshot({ path: path.join(shotDir, `${tag}-4-tocjump.png`) });
}

// 翻到最后一页，确认没有空白页
await page.keyboard.press('End');
await page.waitForTimeout(2500);
const last = await page.evaluate(() => {
  const c = document.querySelector('#content');
  const first = [...document.querySelectorAll('#content .blk')].pop();
  const r = first.getBoundingClientRect();
  const cr = c.getBoundingClientRect();
  return {
    ind: document.querySelector('#pageInd').textContent,
    lastBlockVisible: r.top < cr.bottom && r.bottom > cr.top,
    lastBlockLeft: Math.round(r.left - cr.left),
  };
});
console.log('last page:', JSON.stringify(last), last.lastBlockVisible ? 'OK' : 'FAIL');
await page.screenshot({ path: path.join(shotDir, `${tag}-5-last.png`) });

// 公式块：点开看大图
if (info.formulas) {
  await page.keyboard.press('Home');
  await page.waitForTimeout(500);
  const ok = await page.evaluate(() => {
    const img = document.querySelector('#content .blk.formula img[data-key]');
    if (!img) return null;
    // 翻页模式下左右各 30% 是翻页区，点那儿不会开大图；先把图滚到屏幕正中
    img.scrollIntoView({ block: 'center', inline: 'center' });
    return { w: img.clientWidth, h: img.clientHeight, natural: img.naturalWidth };
  });
  await page.waitForTimeout(800);
  const fb = await page.locator('#content .blk.formula img[data-key]').first().boundingBox();
  if (fb) await page.mouse.click(fb.x + fb.width / 2, fb.y + fb.height / 2);
  await page.waitForTimeout(500);
  const viewer = await page.evaluate(() => !document.querySelector('#viewer').classList.contains('hidden'));
  console.log('formula img:', JSON.stringify(ok), 'viewer open:', viewer);
  await page.screenshot({ path: path.join(shotDir, `${tag}-6-formula.png`) });
  await page.click('#viewerClose');
}

// 切回滚动
await closeViewer();
await page.click('#btnMenu');
await page.waitForTimeout(200);
await page.click('#segPaging button[data-paging="scroll"]');
await page.waitForTimeout(300);
await page.evaluate(() => document.querySelector('.scrim')?.click());
await page.waitForTimeout(400);
const back = await page.evaluate(() => {
  const c = document.querySelector('#content');
  return { paged: c.classList.contains('paged'), scrollTop: Math.round(c.scrollTop), scrollHeight: c.scrollHeight };
});
console.log('back to scroll:', JSON.stringify(back));

console.log('errors:', errors.length ? errors.slice(0, 12).join('\n') : 'none');
await browser.close();
server.close();
