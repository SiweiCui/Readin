// 单语书的端到端检查：没有左右对照页的 PDF，App 要自己认出是哪门语言，
// 把「中文 / 英文 / 双语」那一行藏起来并给出说明，而且每一块都只有书本身那种语言。
// 用法: node e2e_mono.mjs [--shots dir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const FIX = path.join(ROOT, 'tools', 'fixtures');
const shotIdx = process.argv.indexOf('--shots');
const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : '/tmp/shots-mono';

// 样本由 make_fixtures.mjs 生成，文件名里的 zh / en 就是这本书应该被认成的语言
const CASES = [
  { pdf: path.join(FIX, 'mono-zh.pdf'), lang: 'zh' },
  { pdf: path.join(FIX, 'mono-en.pdf'), lang: 'en' },
];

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
const ok = (name, cond, extra = '') => console.log(`${cond ? 'OK  ' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`);

await page.goto(`http://127.0.0.1:${port}/index.html`);
await page.waitForSelector('#shelf:not(.hidden)', { timeout: 30000 });

for (const c of CASES) {
  const tag = path.basename(c.pdf, '.pdf');
  console.log(`--- ${tag}（期望 ${c.lang}）`);
  await page.click('#btnImport');
  await page.waitForSelector('#importDlg:not(.hidden)');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#importDlg [data-kind="auto"]')]);
  await chooser.setFiles(c.pdf);
  await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
  await page.waitForTimeout(400);

  const st = await page.evaluate((lang) => {
    const other = lang === 'zh' ? 'en' : 'zh';
    const blocks = [...document.querySelectorAll('#content .blk')];
    const text = blocks.filter((b) => b.querySelector('.zh, .en'));
    const wrong = text.filter((b) => !b.querySelector('.' + lang) || b.querySelector('.' + other));
    const imgs = [...document.querySelectorAll('#content img[data-key]')];
    return {
      mode: document.body.dataset.mode,
      rowHidden: document.querySelector('#rowMode').classList.contains('hidden'),
      noteShown: !document.querySelector('#monoNote').classList.contains('hidden'),
      note: document.querySelector('#monoNote').textContent,
      blocks: blocks.length,
      textBlocks: text.length,
      wrong: wrong.slice(0, 3).map((b) => b.textContent.slice(0, 40)),
      chapters: document.querySelectorAll('#tocList .toc-item').length,
      imgs: imgs.length,
      loaded: imgs.filter((i) => i.src && i.naturalWidth > 0).length,
    };
  }, c.lang);

  const word = c.lang === 'zh' ? '中文' : '英文';
  ok('语言切换那一行藏起来了', st.rowHidden);
  ok('给出了单语说明', st.noteShown && st.note.includes(word), JSON.stringify(st.note));
  ok('正文按书的语言显示', st.mode === c.lang, st.mode);
  ok('每一块都只有这一门语言', st.wrong.length === 0 && st.textBlocks > 0, JSON.stringify(st.wrong));
  ok('有章节和正文', st.chapters >= 1 && st.blocks > 1, `${st.chapters} 章 / ${st.blocks} 块`);
  ok('插图、表格、公式都渲染出来了', st.imgs > 0 && st.loaded === st.imgs, `${st.loaded}/${st.imgs}`);
  await page.screenshot({ path: path.join(shotDir, `${tag}.png`) });

  await page.evaluate(() => window.appBack());
  await page.waitForSelector('#shelf:not(.hidden)');
}

console.log('errors:', errors.length ? errors.slice(0, 12).join('\n') : 'none');
await browser.close();
server.close();
