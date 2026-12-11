// 导入类型 + 代码块 / 公式渲染的端到端检查。
// 用法: node e2e_code.mjs [code.pdf] [--shots dir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const pdfPath = process.argv[2] || path.join(ROOT, 'tools', 'fixtures', 'code.pdf');
const shotIdx = process.argv.indexOf('--shots');
const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : '/tmp/shots-code';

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

// 选「单语英文」再选文件：导入类型要跟着书一起存下来
await page.click('#btnImport');
await page.waitForSelector('#importDlg:not(.hidden)');
const [chooser] = await Promise.all([
  page.waitForEvent('filechooser'),
  page.click('#importDlg [data-kind="mono-en"]'),
]);
await chooser.setFiles(pdfPath);
await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
console.log('converted in %ss', ((Date.now() - t0) / 1000).toFixed(1));

const info = await page.evaluate(async () => {
  const db = await new Promise((res) => {
    const r = indexedDB.open('readin');
    r.onsuccess = () => res(r.result);
  });
  const books = await new Promise((res) => {
    const q = db.transaction('books').objectStore('books').getAll();
    q.onsuccess = () => res(q.result);
  });
  const meta = books[0] || {};
  const code = [...document.querySelectorAll('#content .blk.code')];
  const first = code[0] ? code[0].querySelector('.code-text') : null;
  return {
    kind: meta.kind || '',
    mono: !!meta.mono,
    lang: meta.lang || '',
    codeBlocks: code.length,
    langs: code.map((e) => (e.querySelector('.code-lang') || {}).textContent || ''),
    codeText: first ? first.textContent : '',
    pageOverflow: document.querySelector('#content').scrollWidth <= document.querySelector('#content').clientWidth + 1,
    forceMode: document.body.dataset.mode,
  };
});
console.log('info:', JSON.stringify(info));

const checks = [];
const check = (name, ok) => {
  checks.push([name, !!ok]);
  console.log(name + ':', ok ? 'OK' : 'FAIL');
};
check('导入类型保存为 mono-en', info.kind === 'mono-en');
check('按单语英文展示', info.mono && info.lang === 'en' && info.forceMode === 'en');
check('识别出两个代码块', info.codeBlocks === 2);
check('代码语言标记', info.langs.includes('python') && info.langs.includes('javascript'));
check('保留代码缩进', /\n {2,}(blocks|return|if|=>)/.test(info.codeText));
check('代码块没有把正文撑宽', info.pageOverflow);

// 公式块：模拟 AI 复检返回 LaTeX，前端应该用 KaTeX 渲染，而不是只留一张图
await page.evaluate(() => {
  window.__readin.S.blocks.push({
    type: 'formula',
    page: 1,
    latex: 'E = mc^2',
    imgs: {},
    caption: null,
  });
  window.__readin.renderReader();
});
await page.waitForTimeout(300);
const math = await page.evaluate(() => {
  const el = document.querySelector('#content .math-block .katex');
  return { found: !!el, text: el ? el.textContent : '' };
});
console.log('math:', JSON.stringify(math));
check('LaTeX 用 KaTeX 渲染', math.found && math.text.replace(/\s/g, '').includes('E=mc2'));

await page.screenshot({ path: path.join(shotDir, 'code-1.png'), fullPage: false });
console.log('errors:', errors.length ? errors.slice(0, 12).join('\n') : 'none');
const failed = checks.filter(([, ok]) => !ok);
if (failed.length) console.log('FAILED:', failed.map(([n]) => n).join(', '));
await browser.close();
server.close();