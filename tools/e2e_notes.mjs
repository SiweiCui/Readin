// 高亮 / 评论的端到端检查。
// 用法: node e2e_notes.mjs <pdf> [--shots dir] [--tag name]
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
const shotDir = arg('--shots', '/tmp/shots-notes');
const tag = arg('--tag', 'notes');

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
  if (m.type() === 'error') errors.push(`[error] ${m.text()}`);
});
page.on('pageerror', (e) => errors.push('[pageerror] ' + e.message));

fs.mkdirSync(shotDir, { recursive: true });
const ok = (name, cond, extra = '') => console.log(`${cond ? 'OK  ' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`);

// 选中第 n 个文本块的 [from, to)
const select = (n, from, to, side = 'zh') =>
  page.evaluate(
    ([n, from, to, side]) => {
      // 第 n 个「有这一门语言文字」的块（图、表格、公式没有 .zh/.en）
      const blk = [...document.querySelectorAll('#content .blk')].filter((b) => b.querySelector('.' + side))[n];
      const sp = blk && blk.querySelector('.' + side);
      if (!sp) return null;
      sp.scrollIntoView({ block: 'center' });
      const w = document.createTreeWalker(sp, NodeFilter.SHOW_TEXT);
      const t = w.nextNode();
      const r = document.createRange();
      r.setStart(t, from);
      r.setEnd(t, Math.min(to, t.nodeValue.length));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      window.__readin.updateSel();
      const bar = document.querySelector('#selBar');
      return {
        text: sel.toString(),
        barShown: !bar.classList.contains('hidden'),
        top: Math.round(bar.getBoundingClientRect().top),
        left: Math.round(bar.getBoundingClientRect().left),
        sel: window.__readin.S.sel ? { block: window.__readin.S.sel.block, start: window.__readin.S.sel.start, end: window.__readin.S.sel.end } : null,
      };
    },
    [n, from, to, side],
  );

const state = () =>
  page.evaluate(async () => {
    const db = await new Promise((res) => {
      const r = indexedDB.open('readin');
      r.onsuccess = () => res(r.result);
    });
    const stored = await new Promise((res) => {
      const q = db.transaction('notes').objectStore('notes').getAll();
      q.onsuccess = () => res(q.result);
    });
    const vis = (el) => !!el && getComputedStyle(el).display !== 'none';
    return {
      marks: document.querySelectorAll('#content mark.hl').length,
      markText: [...document.querySelectorAll('#content mark.hl')].map((m) => m.textContent),
      annos: document.querySelectorAll('#content .anno-item').length,
      annoText: [...document.querySelectorAll('#content .anno-item')].map((m) => m.textContent),
      annoVisible: [...document.querySelectorAll('#content .anno')].some(vis),
      inMemory: window.__readin.S.notes.length,
      stored: stored.length,
      storedComments: stored.map((n) => n.comment),
      noComments: document.body.classList.contains('no-comments'),
    };
  });

// ---------------------------------------------------------------- 导入
await page.goto(`http://127.0.0.1:${port}/index.html`);
await page.waitForSelector('#shelf:not(.hidden)');
const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#btnImport')]);
await chooser.setFiles(pdfPath);
await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
await page.waitForTimeout(500);

// ---------------------------------------------------------------- 1. 高亮
const s1 = await select(1, 0, 8);
ok('选中文字后弹出工具条', s1 && s1.barShown, JSON.stringify(s1 && s1.sel));
await page.screenshot({ path: path.join(shotDir, `${tag}-1-selbar.png`) });

await page.click('#selBar .dot.d-g');
await page.waitForTimeout(400);
let st = await state();
ok('点绿色 → 生成一条高亮', st.marks === 1 && st.inMemory === 1 && st.stored === 1, JSON.stringify(st.markText));
ok('高亮文字和选区一致', st.markText[0] === s1.text, `${st.markText[0]} / ${s1.text}`);
const markCls = await page.evaluate(() => document.querySelector('#content mark.hl').className);
ok('高亮颜色是绿色', markCls.includes('hl-g'), markCls);
await page.screenshot({ path: path.join(shotDir, `${tag}-2-mark.png`) });

// ---------------------------------------------------------------- 2. 高亮 + 评论
const s2 = await select(2, 0, 10);
await page.click('#selBar [data-act=comment]');
await page.waitForTimeout(300);
const dlgOpen = await page.evaluate(() => !document.querySelector('#noteDlg').classList.contains('hidden'));
ok('点「评论」→ 弹出输入框', dlgOpen);
await page.fill('#noteDlgText', '这一段讲的是训练负荷，注意别练过头。');
await page.screenshot({ path: path.join(shotDir, `${tag}-3-dlg.png`) });
await page.click('#noteDlg [data-act=save]');
await page.waitForTimeout(400);
st = await state();
ok('保存后段落下面出现评论', st.annos === 1 && st.annoText[0].includes('训练负荷'), JSON.stringify(st.annoText));
ok('评论也存进了数据库', st.stored === 2 && st.storedComments.some((c) => c.includes('训练负荷')));
await page.screenshot({ path: path.join(shotDir, `${tag}-4-anno.png`) });

// ---------------------------------------------------------------- 3. 隐藏评论
await page.click('#btnMenu');
await page.waitForTimeout(200);
await page.click('#segComments button[data-comments="false"]');
await page.waitForTimeout(300);
await page.evaluate(() => document.querySelector('.scrim')?.click());
await page.waitForTimeout(300);
st = await state();
ok('隐藏评论：评论不可见、高亮还在', !st.annoVisible && st.marks === 2, JSON.stringify({ annoVisible: st.annoVisible, marks: st.marks }));
await page.screenshot({ path: path.join(shotDir, `${tag}-5-hidden.png`) });

await page.click('#btnMenu');
await page.waitForTimeout(200);
await page.click('#segComments button[data-comments="true"]');
await page.waitForTimeout(300);
await page.evaluate(() => document.querySelector('.scrim')?.click());
await page.waitForTimeout(300);
st = await state();
ok('再打开：评论又回来了', st.annoVisible && st.annos === 1);

// ---------------------------------------------------------------- 4. 点高亮 → 气泡
await page.locator('#content mark.hl').first().scrollIntoViewIfNeeded();
await page.waitForTimeout(200);
const diag = await page.evaluate(() => {
  const m = document.querySelector('#content mark.hl');
  const r = m.getBoundingClientRect();
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;
  const top = document.elementFromPoint(cx, cy);
  const sel = window.getSelection();
  return {
    rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    topTag: top && top.tagName,
    topCls: top && top.className,
    selCollapsed: sel.isCollapsed,
    selText: sel.toString().slice(0, 40),
    scrollTop: Math.round(document.querySelector('#content').scrollTop),
  };
});
console.log('diag:', JSON.stringify(diag));
const mb = await page.locator('#content mark.hl').first().boundingBox();
await page.mouse.click(mb.x + mb.width / 2, mb.y + mb.height / 2);
await page.waitForTimeout(300);
const pop = await page.evaluate(() => ({
  shown: !document.querySelector('#notePop').classList.contains('hidden'),
  q: document.querySelector('#notePopQ').textContent,
  c: document.querySelector('#notePopC').textContent,
  btn: document.querySelector('#notePop [data-act=edit]').textContent,
}));
ok('点高亮 → 弹出气泡', pop.shown && pop.q === s1.text, JSON.stringify(pop));
await page.screenshot({ path: path.join(shotDir, `${tag}-6-pop.png`) });

// 改颜色
await page.click('#notePop .dot.d-p');
await page.waitForTimeout(300);
const cls2 = await page.evaluate(() => document.querySelector('#content mark.hl').className);
ok('在气泡里改成粉色', cls2.includes('hl-p'), cls2);

// 改评论
await page.locator('#content mark.hl').first().click();
await page.waitForTimeout(300);
await page.click('#notePop [data-act=edit]');
await page.waitForTimeout(300);
await page.fill('#noteDlgText', '改过的评论');
await page.click('#noteDlg [data-act=save]');
await page.waitForTimeout(400);
st = await state();
ok('改评论后段落下的文字更新', st.annoText[0] === '改过的评论', JSON.stringify(st.annoText));

// ---------------------------------------------------------------- 5. 批注列表
await page.click('#btnToc');
await page.waitForTimeout(250);
await page.click('#drawerTabs button[data-tab=notes]');
await page.waitForTimeout(250);
const list = await page.evaluate(() => ({
  tab: document.querySelector('#tabNotes').textContent,
  items: [...document.querySelectorAll('#noteList .note-item')].map((e) => e.textContent.slice(0, 40)),
  empty: !!document.querySelector('#noteList .note-empty'),
}));
ok('批注列表列出两条', list.items.length === 2 && list.tab.includes('2'), JSON.stringify(list));
await page.screenshot({ path: path.join(shotDir, `${tag}-7-notelist.png`) });
await page.click('#noteList .note-item:last-child');
await page.waitForTimeout(900);
const jumped = await page.evaluate(() => {
  const n = window.__readin.S.notes[window.__readin.S.notes.length - 1];
  const el = document.querySelector(`#content .blk[data-i="${n.block}"]`);
  const r = el.getBoundingClientRect();
  const c = document.querySelector('#content').getBoundingClientRect();
  return { visible: r.bottom > c.top && r.top < c.bottom, flash: !!document.querySelector('#content mark.hl.flash') };
});
ok('从列表跳转并闪一下', jumped.visible, JSON.stringify(jumped));
await page.waitForTimeout(1500);

// ---------------------------------------------------------------- 6. 删除
await page.locator('#content mark.hl').first().click();
await page.waitForTimeout(300);
await page.click('#notePop [data-act=del]');
await page.waitForTimeout(400);
st = await state();
ok('删除一条高亮', st.marks === 1 && st.inMemory === 1 && st.stored === 1 && st.annos === 1, JSON.stringify(st));

// ---------------------------------------------------------------- 7. 翻页模式下也能用
await page.click('#btnMenu');
await page.waitForTimeout(200);
await page.click('#segPaging button[data-paging="page"]');
await page.waitForTimeout(300);
await page.evaluate(() => document.querySelector('.scrim')?.click());
await page.waitForTimeout(600);
const s3 = await select(1, 0, 6);
ok('翻页模式下选中文字也能弹工具条', s3 && s3.barShown);
await page.click('#selBar .dot.d-b');
await page.waitForTimeout(500);
st = await state();
ok('翻页模式下高亮成功', st.marks === 2 && st.inMemory === 2, JSON.stringify(st.markText));
const pgInfo = await page.evaluate(() => ({
  ind: document.querySelector('#pageInd').textContent,
  marksOnPage: [...document.querySelectorAll('#content mark.hl')].filter((m) => {
    const r = m.getBoundingClientRect();
    const c = document.querySelector('#content').getBoundingClientRect();
    return r.right > c.left && r.left < c.right;
  }).length,
}));
ok('高亮在当前页可见', pgInfo.marksOnPage >= 1, JSON.stringify(pgInfo));
await page.screenshot({ path: path.join(shotDir, `${tag}-8-paged.png`) });

// ---------------------------------------------------------------- 8. 重开书还在
await page.evaluate(() => window.appBack());
await page.waitForSelector('#shelf:not(.hidden)');
await page.click('#bookList .book');
await page.waitForSelector('#reader:not(.hidden)');
await page.waitForTimeout(600);
st = await state();
ok('关掉重开：高亮和评论都还在', st.marks === 2 && st.annos === 1 && st.annoText[0].includes('训练负荷') && st.stored === 2, JSON.stringify(st));
await page.screenshot({ path: path.join(shotDir, `${tag}-9-reopen.png`) });

console.log('errors:', errors.length ? errors.slice(0, 12).join('\n') : 'none');
await browser.close();
server.close();
