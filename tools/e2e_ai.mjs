// AI 复检的端到端检查：真浏览器 + 假的多模态接口。
// 覆盖：OpenAI 兼容协议、Anthropic Messages 协议、页面图片、修改预览、
// 删除块后的批注位置、LaTeX 渲染、修改写回 IndexedDB。
// 用法: node e2e_ai.mjs [code.pdf] [--shots dir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const pdfPath = process.argv[2] || path.join(ROOT, 'tools', 'fixtures', 'code.pdf');
const shotIdx = process.argv.indexOf('--shots');
const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : '/tmp/shots-ai';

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

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function sendJson(res, obj) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Max-Age', '600');
}

// 从提示词里把 {"page":...,"blocks":[...]} 抠出来。块文本里可能有花括号，
// 所以按 JSON 字符串规则数括号，不能拿正则一把梭。
function firstJsonObject(text) {
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(text.slice(start, i + 1));
          } catch (e) {
            break;
          }
        }
      }
    }
  }
  return null;
}

function promptOf(body) {
  const msgs = body.messages || [];
  const c = (msgs.find((m) => m.role === 'user') || msgs[0] || {}).content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((x) => x && x.type === 'text').map((x) => x.text || '').join('\n');
  return '';
}

const apiReqs = [];
const api = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  const raw = await readBody(req);
  let body = {};
  try {
    body = JSON.parse(raw);
  } catch (e) {
    body = {};
  }
  const url = req.url.split('?')[0];
  const prompt = promptOf(body);
  const payload = firstJsonObject(prompt) || { blocks: [] };
  const blocks = payload.blocks || [];
  apiReqs.push({
    url,
    headers: req.headers,
    model: body.model || '',
    blocks,
    prompt,
    // 请求里有没有真的带页面图（OpenAI 的图在第二条 user 消息里，不能只看 messages[0]）
    images: (() => {
      const items = [];
      for (const m of body.messages || []) if (Array.isArray(m.content)) items.push(...m.content);
      return items
        .filter((x) => x && (x.type === 'image' || x.type === 'image_url'))
        .map((x) => ({
          type: x.type,
          bytes: x.type === 'image' ? (x.source && x.source.data || '').length : ((x.image_url || {}).url || '').length,
          media: x.type === 'image' ? x.source && x.source.media_type : ((x.image_url || {}).url || '').slice(0, 22),
        }));
    })(),
  });

  let corrections = [];
  if (url.endsWith('/v1/messages')) {
    // Anthropic：只改代码块，验证协议和写回
    const code = blocks.find((b) => b.type === 'code');
    if (code) {
      corrections.push({
        id: code.id,
        type: 'code',
        code: 'def anthropic():\n    return "ok"',
        lang: 'python',
        reason: 'Anthropic 测试',
      });
    }
  } else {
    // OpenAI 兼容：一次给三种修改——代码缩进、公式、删除页眉
    const code = blocks.filter((b) => b.type === 'code');
    if (code[0]) {
      corrections.push({
        id: code[0].id,
        type: 'code',
        code: 'def parse(lines):\n    blocks = []\n    for line in lines:\n        blocks.append(line)\n    return blocks',
        lang: 'python',
        reason: '恢复代码缩进',
      });
    }
    const p = blocks.filter((b) => b.type === 'p');
    if (p[0]) {
      corrections.push({
        id: p[0].id,
        type: 'formula',
        latex: 'E = mc^2',
        reason: '这一段其实是公式',
      });
    }
    const h = blocks.find((b) => b.type === 'h');
    if (h) corrections.push({ id: h.id, drop: true, reason: '页眉' });
  }
  const text = JSON.stringify({ corrections, pageNote: '假模型' });
  if (url.endsWith('/v1/messages')) {
    sendJson(res, {
      id: 'msg_fake',
      type: 'message',
      role: 'assistant',
      model: body.model || 'fake',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  } else {
    sendJson(res, {
      id: 'chat_fake',
      object: 'chat.completion',
      model: body.model || 'fake',
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }
});
await new Promise((r) => api.listen(0, '127.0.0.1', r));
const apiPort = api.address().port;
const apiBase = `http://127.0.0.1:${apiPort}/v1`;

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

const checks = [];
const check = (name, ok, extra = '') => {
  checks.push([name, !!ok]);
  console.log(name + ':', ok ? 'OK' : 'FAIL', extra || '');
};

fs.mkdirSync(shotDir, { recursive: true });
await page.goto(`http://127.0.0.1:${port}/index.html`);
await page.waitForSelector('#shelf:not(.hidden)');

// 导入 code.pdf（自动识别成单语英文）
await page.click('#btnImport');
await page.waitForSelector('#importDlg:not(.hidden)');
const [chooser] = await Promise.all([
  page.waitForEvent('filechooser'),
  page.click('#importDlg [data-kind="auto"]'),
]);
await chooser.setFiles(pdfPath);
await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });

// 在第 4 块（代码块后面的正文）上放一条高亮，等会儿删掉页眉后检查位置
const noteInfo = await page.evaluate(() => {
  const R = window.__readin;
  const i = R.S.blocks.findIndex((b, k) => k >= 3 && b && typeof b.en === 'string' && b.en.length >= 20 && b.type === 'p');
  if (i < 0) return null;
  const text = R.S.blocks[i].en.slice(0, 20);
  R.addNote({ block: i, side: 'en', start: 0, end: text.length, text }, 'y', false);
  return { block: i, text, blocks: R.S.blocks.length, codeTextId: R.S.blocks.findIndex((b) => b.type === 'code') };
});
await page.waitForTimeout(300);
check('准备了一条正文高亮', !!noteInfo && noteInfo.blocks === 8, JSON.stringify(noteInfo));

// ---- OpenAI 兼容协议
await page.click('#btnMenu');
await page.click('#btnAiReview');
await page.waitForSelector('#aiDlg:not(.hidden)');
await page.selectOption('#aiProvider', 'openai');
await page.fill('#aiBaseUrl', apiBase);
await page.fill('#aiModel', 'fake-vision');
await page.fill('#aiKey', 'sk-test-openai');
await page.selectOption('#aiScope', 'page');
await page.fill('#aiMaxPages', '1');
// 书是没连 Drive 时导入的，本机没留原 PDF：第一次复检会先弹文件选择器。
const [srcChooser] = await Promise.all([
  page.waitForEvent('filechooser'),
  page.click('#aiDlg [data-act="run"]'),
]);
await srcChooser.setFiles(pdfPath);
await page.waitForSelector('#aiReviewDlg:not(.hidden)', { timeout: 60000 });

const preview = await page.evaluate(() => ({
  cards: [...document.querySelectorAll('#aiReviewList .ai-item')].map((x) => x.textContent.replace(/\s+/g, ' ').slice(0, 400)),
  checked: [...document.querySelectorAll('#aiReviewList input[type=checkbox]')].filter((x) => x.checked).length,
  applyText: (document.querySelector('#aiReviewDlg [data-act=apply]') || {}).textContent || '',
}));
console.log('preview:', JSON.stringify(preview, null, 1));
check('预览列出 3 处建议且默认全选', preview.cards.length === 3 && preview.checked === 3);
check('预览里有公式和删除标记', preview.cards.some((s) => s.includes('E = mc^2')) && preview.cards.some((s) => s.includes('删除')));
await page.screenshot({ path: path.join(shotDir, 'ai-1-preview.png') });

await page.click('#aiReviewDlg [data-act="apply"]');
await page.waitForTimeout(900);
const after = await page.evaluate(async () => {
  const R = window.__readin;
  const codeEl = document.querySelector('#content .blk.code .code-text');
  const math = document.querySelector('#content .math-block .katex');
  const note = R.S.notes[0] || null;
  const noteEl = note ? document.querySelector(`#content .blk[data-i="${note.block}"]`) : null;
  const db = await new Promise((res) => {
    const r = indexedDB.open('readin');
    r.onsuccess = () => res(r.result);
  });
  const get = (store, key) =>
    new Promise((res) => {
      const q = db.transaction(store).objectStore(store).get(key);
      q.onsuccess = () => res(q.result);
    });
  const all = (store) =>
    new Promise((res) => {
      const q = db.transaction(store).objectStore(store).getAll();
      q.onsuccess = () => res(q.result);
    });
  const books = await all('books');
  const contents = await all('content');
  const meta = books[0] || {};
  const content = contents[0] ? contents[0].book : null;
  return {
    blocks: R.S.blocks.length,
    codeText: codeEl ? codeEl.textContent : '',
    math: !!math,
    noteBlock: note ? note.block : -1,
    noteText: note ? note.text : '',
    noteInBlock: noteEl ? !!noteEl.querySelector('mark.hl') : false,
    blockAtNote: note ? (R.S.blocks[note.block] || {}).en || '' : '',
    aiReview: meta.aiReview || null,
    blockCount: meta.blockCount || 0,
    storedBlocks: content ? content.chapters.reduce((n, c) => n + c.blocks.length, 0) : -1,
    dbHasKey: JSON.stringify({ books, contents }).includes('sk-test-openai'),
    contentOverflow: document.querySelector('#content').scrollWidth > document.querySelector('#content').clientWidth + 1,
    toasts: document.querySelector('#toast').textContent,
  };
});
console.log('after:', JSON.stringify(after, null, 1));
const req0 = apiReqs.find((r) => r.url.endsWith('/v1/chat/completions'));
check('请求带上了页面 JPEG', !!req0 && req0.images.length === 1 && req0.images[0].bytes > 1000 && req0.images[0].media.startsWith('data:image/jpeg'));
check('OpenAI Key 用 Bearer 发送', !!req0 && /^Bearer sk-test-openai$/.test(req0.headers.authorization || ''));
check('删掉 1 块，全书剩 7 块', after.blocks === 7);
check('代码按模型返回重写并保留缩进', /def parse\(lines\):\n {4}blocks = \[\]/.test(after.codeText));
check('公式用 KaTeX 渲染', after.math);
check('批注跟着块索引前移', after.noteBlock === noteInfo.block - 1 && after.noteInBlock);
check('批注还是落在原来的文字上', after.blockAtNote.includes(after.noteText.slice(0, 10)));
check('元信息记录了 AI 复检', !!after.aiReview && after.aiReview.dropped === 1 && after.aiReview.applied === 2);
check('修改写回 IndexedDB', after.storedBlocks === 7 && after.blockCount === 7);
check('API Key 没写进书籍数据', !after.dbHasKey);
check('应用后页面没有横向溢出', !after.contentOverflow);
await page.screenshot({ path: path.join(shotDir, 'ai-2-applied.png') });

// ---- Anthropic Messages 协议
await page.click('#btnMenu');
await page.click('#btnAiReview');
await page.waitForSelector('#aiDlg:not(.hidden)');
await page.selectOption('#aiProvider', 'anthropic');
await page.fill('#aiBaseUrl', apiBase);
await page.fill('#aiModel', 'claude-fake');
await page.fill('#aiKey', 'sk-ant-test');
await page.selectOption('#aiScope', 'page');
await page.fill('#aiMaxPages', '1');
await page.click('#aiDlg [data-act="run"]');
await page.waitForSelector('#aiReviewDlg:not(.hidden)', { timeout: 60000 });
const anthPreview = await page.evaluate(() => document.querySelectorAll('#aiReviewList .ai-item').length);
check('Anthropic 协议也拿到了建议', anthPreview >= 1);
await page.click('#aiReviewDlg [data-act="apply"]');
await page.waitForTimeout(900);

const anth = await page.evaluate(async () => {
  const R = window.__readin;
  const db = await new Promise((res) => {
    const r = indexedDB.open('readin');
    r.onsuccess = () => res(r.result);
  });
  const books = await new Promise((res) => {
    const q = db.transaction('books').objectStore('books').getAll();
    q.onsuccess = () => res(q.result);
  });
  const code = document.querySelector('#content .blk.code .code-text');
  return {
    codeText: code ? code.textContent : '',
    aiReview: (books[0] || {}).aiReview || null,
    keyInSettings: window.__readin.S.settings.llm.apiKey,
  };
});
console.log('anthropic:', JSON.stringify(anth, null, 1));
const req1 = apiReqs.find((r) => r.url.endsWith('/v1/messages'));
check('Anthropic 请求头正确', !!req1 && req1.headers['x-api-key'] === 'sk-ant-test' && req1.headers['anthropic-version'] && req1.headers['anthropic-dangerous-direct-browser-access'] === 'true');
check('Anthropic 请求也带页面图', !!req1 && req1.images.length === 1 && req1.images[0].type === 'image' && req1.images[0].media === 'image/jpeg');
check('Anthropic 的修改也写回了', anth.codeText.includes('def anthropic()'));
check('元信息记录 Anthropic', !!anth.aiReview && anth.aiReview.provider === 'anthropic');
check('Key 仍只在本机设置里', anth.keyInSettings === 'sk-ant-test');

await page.screenshot({ path: path.join(shotDir, 'ai-3-anthropic.png') });
console.log('api requests:', apiReqs.map((r) => `${r.url} (${r.images.length} img, ${r.blocks.length} blocks)`).join('; '));
console.log('errors:', errors.length ? errors.slice(0, 12).join('\n') : 'none');
const failed = checks.filter(([, ok]) => !ok);
if (failed.length) console.log('FAILED:', failed.map(([n]) => n).join(', '));
await browser.close();
server.close();
api.close();