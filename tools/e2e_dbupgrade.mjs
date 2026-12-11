// 老用户升级检查：先造一个 v1 的库（没有 notes / files 表），再让 App 打开它，
// 确认书还在、notes 和 files 表都补上了。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const MIME = { '.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.bcmap':'application/octet-stream','.pfb':'application/octet-stream','.ttf':'font/ttf' };
const server = http.createServer((req,res)=>{
  const u = decodeURIComponent(req.url.split('?')[0]);
  if (u === '/__blank__') {
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
    return void res.end('<!doctype html><meta charset=utf-8><title>blank</title>');
  }
  const f = path.join(WEB, u==='/'?'/index.html':u);
  if(!f.startsWith(WEB)) return void res.writeHead(403).end();
  fs.readFile(f,(e,b)=>{ if(e) return void res.writeHead(404).end('nf');
    res.writeHead(200,{'Content-Type':MIME[path.extname(f)]||'application/octet-stream'}); res.end(b); });
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const port = server.address().port;
const browser = await chromium.launch({ executablePath:'/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome', args:['--no-sandbox','--disable-dev-shm-usage'] });
const page = await (await browser.newContext({ viewport:{width:412,height:880} })).newPage();
const errors=[]; page.on('pageerror',e=>errors.push(e.message));
// 先在一个不跑 App 的同源空页里造 v1 的库（App 自己会开着连接，删库会被卡住）
await page.goto(`http://127.0.0.1:${port}/__blank__`);
const made = await page.evaluate(async () => {
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open('readin', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('books', { keyPath: 'id' });
      d.createObjectStore('content', { keyPath: 'id' });
      d.createObjectStore('images', { keyPath: 'key' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  await new Promise((res) => {
    const t = db.transaction(['books', 'content'], 'readwrite');
    t.objectStore('books').put({ id: 'old1', title: '老书', addedAt: 1, lastRead: 1, stats: { pages: 3, figs: 0, tables: 0 } });
    t.objectStore('content').put({ id: 'old1', book: { chapters: [{ title: '开始', blocks: [{ type: 'p', zh: '老书的第一段文字', page: 1 }] }], stats: {}, mono: true, lang: 'zh' } });
    t.oncomplete = () => res();
  });
  db.close();
  return true;
});
console.log('v1 库造好:', made);

await page.goto(`http://127.0.0.1:${port}/index.html`);
await page.waitForSelector('#shelf:not(.hidden)');
await page.waitForTimeout(400);
const after = await page.evaluate(async () => {
  const db = await new Promise((res) => { const r = indexedDB.open('readin'); r.onsuccess = () => res(r.result); });
  const stores = [...db.objectStoreNames];
  const books = await new Promise((res) => { const q = db.transaction('books').objectStore('books').getAll(); q.onsuccess = () => res(q.result); });
  const hasNotesIdx = db.transaction('notes').objectStore('notes').indexNames.contains('bookId');
  db.close();
  return { version: db.version, stores, books: books.map((b) => b.title), hasNotesIdx, shelf: document.querySelector('#bookList').textContent.trim().slice(0, 40) };
});
console.log('升级后:', JSON.stringify(after));
const ok =
  after.version >= 3 &&
  after.stores.includes('notes') &&
  after.stores.includes('files') &&
  after.hasNotesIdx &&
  after.books.includes('老书') &&
  after.shelf.includes('老书');
console.log(ok ? 'OK   v1 → v3 升级没丢书，notes / files 表补上了' : 'FAIL 升级有问题');

// 老书上能正常加高亮
await page.click('#bookList .book');
await page.waitForSelector('#reader:not(.hidden)');
await page.waitForTimeout(400);
const hl = await page.evaluate(() => {
  const sp = document.querySelector('#content .blk .zh');
  const t = sp.firstChild;
  const r = document.createRange(); r.setStart(t, 0); r.setEnd(t, 3);
  const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
  window.__readin.updateSel();
  return !document.querySelector('#selBar').classList.contains('hidden');
});
await page.click('#selBar .dot.d-y');
await page.waitForTimeout(300);
const n = await page.evaluate(() => ({ marks: document.querySelectorAll('#content mark.hl').length, stored: window.__readin.S.notes.length }));
console.log('老书上高亮:', JSON.stringify(n), hl && n.marks === 1 ? 'OK' : 'FAIL');
console.log('errors:', errors.length ? errors.join('\n') : 'none');
await browser.close(); server.close();
