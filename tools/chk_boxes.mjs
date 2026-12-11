// 乱码方框检查：把 PDF 转出来，扫一遍渲染后的正文里有没有私用区字符（U+E000–U+F8FF 等）
// 或替换字符（U+FFFD）。这两类字符系统字体里没有，显示出来就是方框。
// 用法: node chk_boxes.mjs <pdf>
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');
const pdfPath = process.argv[2];
const MIME = { '.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.bcmap':'application/octet-stream','.pfb':'application/octet-stream','.ttf':'font/ttf' };
const server = http.createServer((req,res)=>{
  const u = decodeURIComponent(req.url.split('?')[0]);
  const f = path.join(WEB, u==='/'?'/index.html':u);
  if(!f.startsWith(WEB)) return void res.writeHead(403).end();
  fs.readFile(f,(e,b)=>{ if(e) return void res.writeHead(404).end('nf');
    res.writeHead(200,{'Content-Type':MIME[path.extname(f)]||'application/octet-stream'}); res.end(b); });
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const port = server.address().port;
const browser = await chromium.launch({ executablePath:'/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome', args:['--no-sandbox','--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport:{width:412,height:880}, deviceScaleFactor:2 });
const page = await ctx.newPage();
const errors=[]; page.on('pageerror',e=>errors.push(e.message));
await page.goto(`http://127.0.0.1:${port}/index.html`);
await page.waitForSelector('#shelf:not(.hidden)');
await page.click('#btnImport');
await page.waitForSelector('#importDlg:not(.hidden)');
const [ch] = await Promise.all([page.waitForEvent('filechooser'), page.click('#importDlg [data-kind="auto"]')]);
await ch.setFiles(pdfPath);
await page.waitForSelector('#reader:not(.hidden)',{timeout:600000});

// 扫描全部文本里的可疑字符
const scan = await page.evaluate(() => {
  const bad = {};
  const PUA = /[-\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}�]/gu;
  const Z = /[​-‏﻿]/g;
  let total = 0, pua = 0, repl = 0, ctrl = 0;
  const el = document.querySelector('#content');
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let n; let sample = [];
  while ((n = w.nextNode())) {
    const t = n.nodeValue; total += t.length;
    for (const m of t.match(PUA)||[]) { pua++; bad[m.codePointAt(0).toString(16)] = (bad[m.codePointAt(0).toString(16)]||0)+1; if (sample.length<12) sample.push({cp:m.codePointAt(0).toString(16), ctx:t.slice(Math.max(0,t.indexOf(m)-25), t.indexOf(m)+25)}); }
    if (/�/.test(t)) repl++;
    if (Z.test(t)) ctrl++;
  }
  return { total, pua, repl, ctrl, bad, sample };
});
console.log('scan:', JSON.stringify(scan, null, 1));

// 找到第 11 页附近的块
const marks = await page.evaluate(() => [...document.querySelectorAll('#content .page-mark')].slice(0,20).map(e=>e.textContent.trim()));
console.log('page marks:', marks.slice(0,16).join(' | '));
// 截第 11 页附近（之前出现方框的列表页）
const idx = marks.findIndex((m) => m.includes('11'));
if (idx >= 0) {
  await page.evaluate((i) => {
    const el = [...document.querySelectorAll('#content .page-mark')][i];
    el.scrollIntoView({ block: 'start' });
    window.scrollBy(0, -40);
    document.querySelector('#content').scrollTop -= 40;
  }, idx);
  await page.waitForTimeout(1500);
  await page.screenshot({ path: '/tmp/shots-p11.png' });
  const texts = await page.evaluate((i) => {
    const el = [...document.querySelectorAll('#content .page-mark')][i];
    let out = []; let n = el.nextElementSibling;
    for (let k = 0; k < 8 && n; k++, n = n.nextElementSibling) out.push(n.className + ' :: ' + n.textContent.slice(0, 90));
    return out;
  }, idx);
  console.log('blocks after page 11:\n' + texts.join('\n'));
}
// 再截那个列表块
await page.evaluate(() => {
  const el = [...document.querySelectorAll('#content .blk.li')].find((e) => e.textContent.includes('压力水平'));
  if (el) el.scrollIntoView({ block: 'center' });
});
await page.waitForTimeout(800);
await page.screenshot({ path: '/tmp/shots-li.png' });
await browser.close(); server.close();
console.log('errors:', errors.length?errors.join('\n'):'none');
