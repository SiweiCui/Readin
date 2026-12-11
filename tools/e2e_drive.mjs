// Google Drive 书库的端到端检查：假 OAuth + 假 Drive（真跨域、真预检、真分块上传、真 Range 下载）
// ＋ 两个浏览器上下文当两台设备。
//   · A：先连 Drive（device flow：一次 authorization_pending 再成功）→ 导入 PDF → 确认原文件进了本机
//     → 点 ☁ 上传 → 远端出现一本，sha256 / 标题 / 页数 / appProperties 都对
//   · A：再用 17 MB 假文件走直接上传，确认 8 MiB 分块 → 3 块；故意改坏远端一个字节，下载必须校验失败
//   · A：改书名后 Drive 文件名和 description 跟着变，PDF 不重传
//   · B：全新设备，连 Drive → 云书架里看到 A 的书 → 下载 → 解析进书架，sourceHash 和改后的书名都对
//   · A：重复上传不再新建文件；从云端删除后本机的书还在
// 用法: node e2e_drive.mjs [pdf路径] [--shots dir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const pdfPath =
  process.argv[2] && !process.argv[2].startsWith('--')
    ? process.argv[2]
    : process.env.PDF || path.join(ROOT, 'tools/fixtures/dual.compare.pdf');
// 第二本样本：给「老书补原 PDF」那一段用，hash 和主样本不同，才测得到真正的新上传
const altPath = process.env.ALT_PDF || path.join(ROOT, 'tools/fixtures/mono-zh.pdf');
const shotIdx = process.argv.indexOf('--shots');
const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : '/tmp/shots-drive';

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

// ================================================================ 静态服务器
const servePdf = (res, p) => {
  if (!fs.existsSync(p)) return void res.writeHead(404).end('no fixture');
  res.writeHead(200, { 'Content-Type': 'application/pdf' });
  fs.createReadStream(p).pipe(res);
};
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  if (u === '/__pdf__') return servePdf(res, pdfPath);
  if (u === '/__pdf2__') return servePdf(res, altPath);
  const file = path.join(WEB, u === '/' ? '/index.html' : u);
  if (!file.startsWith(WEB)) return void res.writeHead(403).end();
  fs.readFile(file, (err, buf) => {
    if (err) return void res.writeHead(404).end('nf');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(buf);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// ================================================================ 假 Google
const CLIENT_ID = 'readin-test.apps.googleusercontent.com';
const CLIENT_SECRET = 'test-secret';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization,content-type,content-range,range',
  'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  'Access-Control-Expose-Headers': 'Location,Range,Content-Range',
  'Access-Control-Max-Age': '600',
};
const FOLDER_MIME = 'application/vnd.google-apps.folder';

const stats = {
  deviceCodes: 0,
  tokenCalls: 0,
  refreshCalls: 0,
  lists: 0,
  folderCreates: 0,
  resumableInits: 0,
  putChunks: 0,
  rangeGets: 0,
  deletes: 0,
};
const files = new Map(); // id -> { id, name, mimeType, parents, description, appProperties, bytes, modifiedTime, corrupt }
const sessions = new Map(); // session id -> { meta, chunks: Buffer[], received, total, complete }
const devices = new Map(); // device_code -> { pending: n }
let fileSeq = 0;
let sessionSeq = 0;
let deviceSeq = 0;
let pendingAuth = 1;

const b64u = (obj) =>
  Buffer.from(JSON.stringify(obj), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const idToken = `${b64u({ alg: 'none', typ: 'JWT' })}.${b64u({ email: 'reader@example.com', email_verified: true })}.sig`;
const json = (res, code, obj) => {
  res.writeHead(code, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
};
const fileJson = (f) => ({
  id: f.id,
  name: f.name,
  mimeType: f.mimeType,
  size: String(f.bytes.length),
  modifiedTime: f.modifiedTime,
  description: f.description || '',
  appProperties: f.appProperties || {},
  parents: f.parents || [],
});
const newFileId = () => 'f' + ++fileSeq;
const now = () => new Date().toISOString();

const g = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://google.local');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  // 测试控制口
  if (u.pathname === '/__ctl__') {
    const o = JSON.parse(raw.toString('utf8') || '{}');
    if (o.op === 'stats') {
      return json(res, 200, {
        ...stats,
        files: [...files.values()].map((f) => ({ ...fileJson(f), hash: (f.appProperties || {}).readinHash || '', corrupt: !!f.corrupt })),
      });
    }
    if (o.op === 'pending') pendingAuth = Number(o.value) || 0;
    else if (o.op === 'corrupt') {
      const f = files.get(o.fileId);
      if (f) f.corrupt = true;
    } else if (o.op === 'heal') {
      const f = files.get(o.fileId);
      if (f) f.corrupt = false;
    } else if (o.op === 'clear') {
      files.clear();
      sessions.clear();
      devices.clear();
    }
    return json(res, 200, { ok: true });
  }

  // ---- OAuth device flow
  if (u.pathname === '/device/code' && req.method === 'POST') {
    const form = new URLSearchParams(raw.toString('utf8'));
    if (form.get('client_id') !== CLIENT_ID) return json(res, 400, { error: 'invalid_client' });
    if (!String(form.get('scope') || '').includes('drive.file')) return json(res, 400, { error: 'invalid_scope' });
    stats.deviceCodes++;
    const code = 'dev-' + ++deviceSeq;
    devices.set(code, { pending: pendingAuth });
    return json(res, 200, {
      device_code: code,
      user_code: 'TEST-CODE',
      verification_url: `http://127.0.0.1:${g.address().port}/device`,
      expires_in: 600,
      interval: 0.1,
    });
  }
  if (u.pathname === '/device') {
    res.writeHead(200, { ...CORS, 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<h1>fake device authorization</h1>');
  }
  if (u.pathname === '/token' && req.method === 'POST') {
    const form = new URLSearchParams(raw.toString('utf8'));
    stats.tokenCalls++;
    if (form.get('client_id') !== CLIENT_ID || form.get('client_secret') !== CLIENT_SECRET) {
      return json(res, 400, { error: 'invalid_client' });
    }
    if (form.get('grant_type') === 'refresh_token') {
      if (!String(form.get('refresh_token') || '').startsWith('rt-')) return json(res, 400, { error: 'invalid_grant' });
      stats.refreshCalls++;
      return json(res, 200, { access_token: 'at-refreshed-' + stats.refreshCalls, expires_in: 3600, token_type: 'Bearer' });
    }
    const dev = devices.get(form.get('device_code'));
    if (!dev) return json(res, 400, { error: 'expired_token' });
    if (dev.pending > 0) {
      dev.pending--;
      return json(res, 400, { error: 'authorization_pending' });
    }
    return json(res, 200, {
      access_token: 'at-' + deviceSeq,
      refresh_token: 'rt-' + deviceSeq,
      expires_in: 3600,
      token_type: 'Bearer',
      id_token: idToken,
      scope: 'openid email https://www.googleapis.com/auth/drive.file',
    });
  }

  // ---- Drive（下面所有接口都要 Bearer；只有 resumable 会话 URL 不需要——
  // 真实 Google 的 session URI 本身就带着授权，后续 PUT 不再要求 Authorization）
  const auth = req.headers.authorization || '';
  if (!u.pathname.startsWith('/upload/session/') && !/^Bearer at-/.test(auth)) {
    stats.authFailures = (stats.authFailures || 0) + 1;
    return json(res, 401, { error: { code: 401, message: 'Login Required.', errors: [{ reason: 'required' }] } });
  }

  // 列举
  if (u.pathname === '/drive/v3/files' && req.method === 'GET') {
    stats.lists++;
    const q = u.searchParams.get('q') || '';
    let list = [...files.values()];
    if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) list = list.filter((f) => f.mimeType === FOLDER_MIME);
    const pm = /'([^']+)' in parents/.exec(q);
    if (pm) list = list.filter((f) => (f.parents || []).includes(pm[1]));
    const am = /appProperties has \{key='([^']+)' and value='([^']*)'\}/.exec(q);
    if (am) list = list.filter((f) => f.appProperties && f.appProperties[am[1]] === am[2]);
    return json(res, 200, { files: list.map(fileJson) });
  }

  // 建文件夹 / 元数据
  if (u.pathname === '/drive/v3/files' && req.method === 'POST') {
    let body = {};
    try {
      body = JSON.parse(raw.toString('utf8') || '{}');
    } catch (e) {
      return json(res, 400, { error: { message: 'invalid json' } });
    }
    const f = {
      id: newFileId(),
      name: body.name || 'untitled',
      mimeType: body.mimeType || 'application/octet-stream',
      parents: body.parents || [],
      description: body.description || '',
      appProperties: body.appProperties || {},
      bytes: Buffer.alloc(0),
      modifiedTime: now(),
    };
    if (f.mimeType === FOLDER_MIME) stats.folderCreates++;
    files.set(f.id, f);
    return json(res, 200, fileJson(f));
  }

  // 可续传上传：初始化
  if (u.pathname === '/upload/drive/v3/files' && req.method === 'POST' && u.searchParams.get('uploadType') === 'resumable') {
    let meta = {};
    try {
      meta = JSON.parse(raw.toString('utf8') || '{}');
    } catch (e) {
      return json(res, 400, { error: { message: 'invalid json' } });
    }
    stats.resumableInits++;
    const sid = 'sess-' + ++sessionSeq;
    sessions.set(sid, { meta, chunks: [], received: 0, total: 0, complete: false });
    res.writeHead(200, { ...CORS, Location: `http://127.0.0.1:${g.address().port}/upload/session/${sid}` });
    return res.end('');
  }

  // 可续传上传：分块
  if (u.pathname.startsWith('/upload/session/') && req.method === 'PUT') {
    const sid = u.pathname.split('/').pop();
    const s = sessions.get(sid);
    if (!s) return json(res, 404, { error: { message: 'session not found' } });
    const cr = req.headers['content-range'] || '';
    if (/^bytes \*\/\d+$/.test(cr)) {
      const total = Number(cr.split('/')[1]);
      s.total = total;
      if (s.received >= total) return finalizeSession(res, s);
      res.writeHead(308, { ...CORS, Range: `bytes=0-${Math.max(0, s.received - 1)}` });
      return res.end();
    }
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
    if (!m) return json(res, 400, { error: { message: 'bad content-range' } });
    const start = Number(m[1]);
    const end = Number(m[2]);
    const total = Number(m[3]);
    if (start !== s.received || raw.length !== end - start + 1) {
      return json(res, 400, { error: { message: 'bad chunk offset' } });
    }
    s.chunks.push(Buffer.from(raw));
    s.received += raw.length;
    s.total = total;
    stats.putChunks++;
    if (s.received < total) {
      res.writeHead(308, { ...CORS, Range: `bytes=0-${s.received - 1}` });
      return res.end();
    }
    return finalizeSession(res, s);
  }

  // 单文件：媒体 / 元数据 / 删除
  if (u.pathname.startsWith('/drive/v3/files/')) {
    const id = decodeURIComponent(u.pathname.slice('/drive/v3/files/'.length));
    const f = files.get(id);
    if (!f) return json(res, 404, { error: { code: 404, message: 'File not found.' } });
    if (req.method === 'GET' && u.searchParams.get('alt') === 'media') {
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d+)-(\d+)/.exec(range);
        if (!m) return json(res, 416, { error: { message: 'bad range' } });
        const a = Number(m[1]);
        const b = Math.min(Number(m[2]), f.bytes.length - 1);
        stats.rangeGets++;
        let out = Buffer.from(f.bytes.subarray(a, b + 1));
        if (f.corrupt && out.length) out[0] ^= 0xff;
        res.writeHead(206, {
          ...CORS,
          'Content-Type': 'application/pdf',
          'Content-Range': `bytes ${a}-${b}/${f.bytes.length}`,
          'Accept-Ranges': 'bytes',
        });
        return res.end(out);
      }
      res.writeHead(200, { ...CORS, 'Content-Type': 'application/pdf' });
      return res.end(f.bytes);
    }
    if (req.method === 'GET') return json(res, 200, fileJson(f));
    if (req.method === 'PATCH') {
      try {
        Object.assign(f, JSON.parse(raw.toString('utf8') || '{}'));
      } catch (e) {
        return json(res, 400, { error: { message: 'invalid json' } });
      }
      return json(res, 200, fileJson(f));
    }
    if (req.method === 'DELETE') {
      files.delete(id);
      stats.deletes++;
      res.writeHead(204, CORS);
      return res.end();
    }
  }

  return json(res, 404, { error: { code: 404, message: 'Not Found' } });
});

function finalizeSession(res, s) {
  const bytes = Buffer.concat(s.chunks);
  const f = {
    id: newFileId(),
    name: s.meta.name || 'untitled.pdf',
    mimeType: s.meta.mimeType || 'application/octet-stream',
    parents: s.meta.parents || [],
    description: s.meta.description || '',
    appProperties: s.meta.appProperties || {},
    bytes,
    modifiedTime: now(),
  };
  files.set(f.id, f);
  s.complete = true;
  return json(res, 200, fileJson(f));
}

await new Promise((r) => g.listen(0, '127.0.0.1', r));
const fakeBase = `http://127.0.0.1:${g.address().port}`;
const ctl = async (o) => (await fetch(`${fakeBase}/__ctl__`, { method: 'POST', body: JSON.stringify(o) })).json();
const gstats = () => ctl({ op: 'stats' });

// ================================================================ 浏览器
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});
const EXPECTED = /Failed to load resource: the server responded with a status of (400|401|404|409|422)/;
const expected = [];
const unexpected = [];
const watch = (page, tag) => {
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const t = m.text();
    (EXPECTED.test(t) ? expected : unexpected).push(`[${tag}] ${t}`);
  });
  page.on('pageerror', (e) => unexpected.push(`[${tag} pageerror] ${e.message}`));
};
fs.mkdirSync(shotDir, { recursive: true });
const ok = (name, cond, extra = '') => console.log(`${cond ? 'OK  ' : 'FAIL'} ${name}${extra ? ' ' + extra : ''}`);

const newDevice = async (tag) => {
  const ctx = await browser.newContext({ viewport: { width: 412, height: 880 }, deviceScaleFactor: 2 });
  await ctx.addInitScript(
    (s) => {
      // 只在第一次进来时写：后面页面自己保存的 token 不能被覆盖掉
      if (!localStorage.getItem('readin.settings')) localStorage.setItem('readin.settings', JSON.stringify(s));
    },
    { drive: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, oauthBase: fakeBase, apiBase: fakeBase } },
  );
  const page = await ctx.newPage();
  watch(page, tag);
  return { ctx, page };
};

const connectDevice = async (page) => {
  // 两次 pending 是为了让设备码弹层至少停留两个轮询周期：测试要能看见它
  await ctl({ op: 'pending', value: 2 });
  await page.click('#btnDrive');
  await page.waitForSelector('#driveDlg:not(.hidden)');
  await page.fill('#driveClientId', CLIENT_ID);
  await page.fill('#driveClientSecret', CLIENT_SECRET);
  await page.click('#driveDlg [data-act=connect]');
  await page.waitForSelector('#driveCodeDlg:not(.hidden)', { timeout: 15000 });
  const code = (await page.textContent('#driveUserCode')) || '';
  const url = (await page.getAttribute('#driveVerifyUrl', 'href')) || '';
  await page.waitForSelector('#driveCodeDlg', { state: 'hidden', timeout: 30000 });
  await page.waitForFunction(() => document.querySelector('#driveStatus').classList.contains('ok'), null, { timeout: 20000 });
  return { code, url };
};

const closeDrive = async (page) => {
  if (!(await page.evaluate(() => document.querySelector('#driveDlg').classList.contains('hidden')))) {
    await page.click('#driveDlg [data-act=cancel]');
  }
};

const bookMeta = (page, id) =>
  page.evaluate(async (id) => {
    const db = await new Promise((res) => {
      const r = indexedDB.open('readin');
      r.onsuccess = () => res(r.result);
    });
    const book = await new Promise((res) => {
      const r = db.transaction('books').objectStore('books').get(id);
      r.onsuccess = () => res(r.result);
    });
    const rec = await new Promise((res) => {
      const r = db.transaction('files').objectStore('files').get(id);
      r.onsuccess = () => res(r.result);
    });
    return { book, hasFile: !!rec && !!rec.blob && rec.blob.size > 0, fileSize: rec ? rec.blob.size : 0 };
  }, id);

const toastWait = (page, re, timeout = 90000) =>
  page.waitForFunction((src) => new RegExp(src).test(document.querySelector('#toast').textContent), re, { timeout }).catch(() => {});

// ================================================================ A：连接 + 导入 + 上传
const { ctx: ctxA, page: A } = await newDevice('A');
await A.goto(`${base}/index.html`);
await A.waitForSelector('#shelf:not(.hidden)');
await A.waitForSelector('#btnDrive');
const connA = await connectDevice(A);
ok('A 连上 Drive，device flow 先 pending 再成功', connA.code === 'TEST-CODE' && connA.url.startsWith(fakeBase + '/device'), JSON.stringify(connA));
ok('连接后 token 存在本机', await A.evaluate(() => {
  const d = JSON.parse(localStorage.getItem('readin.settings') || '{}').drive || {};
  return String(d.refreshToken || '').startsWith('rt-') && String(d.accessToken || '').startsWith('at-');
}));
ok('UI 显示授权邮箱', (await A.textContent('#driveStatus')).includes('reader@example.com'), await A.textContent('#driveStatus'));
await closeDrive(A);

await A.goto(`${base}/index.html?pdf=__pdf__&name=drive-test.pdf`);
await A.waitForSelector('#reader:not(.hidden)', { timeout: 300000 });
await A.waitForSelector('#content .blk');
await A.waitForTimeout(400);
const idA = await A.evaluate(() => window.__readin.S.meta.id);
const metaA = await A.evaluate(() => ({ ...window.__readin.S.meta }));
const storedA = await bookMeta(A, idA);
const cloudBooks = (s) => s.files.filter((f) => f.mimeType !== FOLDER_MIME);
ok('导入时算了 sha256（64 位十六进制）', /^[0-9a-f]{64}$/.test(metaA.sourceHash || ''), metaA.sourceHash);
ok('连了 Drive 才保留原 PDF，大小对得上', storedA.hasFile && storedA.fileSize === metaA.sourceSize && metaA.hasSource === true, JSON.stringify({ hasFile: storedA.hasFile, fileSize: storedA.fileSize, size: metaA.sourceSize }));
ok('meta 里记了解析器版本', metaA.parserVersion >= 1, String(metaA.parserVersion));

await A.evaluate(() => window.__readin.backToShelf());
await A.waitForSelector('#shelf:not(.hidden)');
const cloudClass = await A.getAttribute('.book .book-cloud', 'class');
ok('书架上的书有云图标，且不是灰色（有原文件）', /book-cloud/.test(cloudClass) && !/off/.test(cloudClass), cloudClass);
await A.click('.book .book-cloud');
await toastWait(A, '已上传|已经在云端|上传失败');
const afterUpA = await bookMeta(A, idA);
const s1 = await gstats();
const b1 = cloudBooks(s1);
ok('上传后本机记下远端 fileId', !!(afterUpA.book.drive && afterUpA.book.drive.fileId), JSON.stringify(afterUpA.book.drive));
ok('云端恰好一本，标题 / 大小 / sha256 都对', b1.length === 1 && b1[0].size === String(metaA.sourceSize) && b1[0].hash === metaA.sourceHash, JSON.stringify(b1));
ok('云端文件是人类可读的 PDF 名字', b1[0].mimeType === 'application/pdf' && b1[0].name.endsWith('.pdf'), b1[0].name);
const desc = JSON.parse(b1[0].description || '{}');
ok('description 里带书的信息', desc.format === 'readin-book' && desc.hash === metaA.sourceHash && desc.pages === metaA.stats.pages && desc.parserVersion >= 1, JSON.stringify(desc));
ok('appProperties 里带 readinType / readinHash', b1[0].appProperties.readinType === 'book' && b1[0].appProperties.readinHash === metaA.sourceHash, JSON.stringify(b1[0].appProperties));

// 重复上传：按 sha256 认出来，不再建第二个文件
const initsBefore = (await gstats()).resumableInits;
await A.evaluate((id) => window.__readin.uploadLocalBookById(id), idA);
await toastWait(A, '已经在云端');
const s2 = await gstats();
ok('同一本书再传一次：不新建远端文件', cloudBooks(s2).length === 1 && s2.resumableInits === initsBefore, JSON.stringify({ files: cloudBooks(s2).length, inits: s2.resumableInits, before: initsBefore }));
ok('提示说已经在云端了', /已经在云端/.test(await A.textContent('#toast')), await A.textContent('#toast'));

// 改书名：本机生效，Drive 的文件名和 description 跟着改，PDF 不重传
const editedTitle = 'Drive 改过名的书';
await A.click('#bookList .book-edit');
await A.waitForSelector('#renameDlg:not(.hidden)');
await A.fill('#renameInput', editedTitle);
await A.click('#renameDlg [data-act=save]');
await A.waitForFunction(() => document.querySelector('#renameDlg').classList.contains('hidden'));
await A.waitForFunction((t) => document.querySelector('#bookList .book-name').textContent === t, editedTitle);
let sRenamed = await gstats();
for (let i = 0; i < 50 && !(cloudBooks(sRenamed)[0] && cloudBooks(sRenamed)[0].name === editedTitle + '.pdf'); i++) {
  await new Promise((r) => setTimeout(r, 100));
  sRenamed = await gstats();
}
const bRenamed = cloudBooks(sRenamed)[0] || {};
ok('Drive 云端文件名改成新书名', bRenamed.name === editedTitle + '.pdf', bRenamed.name);
ok('Drive description 里的书名也改了，认书指纹不变', JSON.parse(bRenamed.description || '{}').title === editedTitle && bRenamed.appProperties.readinHash === metaA.sourceHash, bRenamed.description);
ok('改名没有重传 PDF', sRenamed.resumableInits === initsBefore, JSON.stringify({ inits: sRenamed.resumableInits, before: initsBefore }));

// 打开云书架，应该显示「已在书架」
await A.click('#btnDrive');
await A.waitForSelector('#driveDlg:not(.hidden)');
await A.waitForSelector('#driveList .cloud-item', { timeout: 20000 });
ok('云书架列出了这本，并标成已在书架', (await A.textContent('#driveList .cloud-item')).includes('已在书架'), await A.textContent('#driveList .cloud-item'));
await closeDrive(A);

// ================================================================ 分块上传 / Range 下载 / 校验
const big = await A.evaluate(async () => {
  const R = window.__readin;
  const n = 17 * 1024 * 1024 + 1234;
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i++) bytes[i] = (i * 31 + 7) & 255;
  const hash = await R.sha256Hex(bytes);
  const res = await R.drive.uploadBook(
    { cfg: R.driveCfg(), save() {} },
    { bytes, hash, title: 'chunk-test', kind: 'auto', pages: 1, parserVersion: 1 },
    null,
  );
  return { hash, fileId: res.fileId, size: res.size, expected: n };
});
const s3 = await gstats();
ok('17 MB 按 8 MiB 分块传了 3 次', s3.putChunks - s2.putChunks === 3, JSON.stringify({ chunkPuts: s3.putChunks - s2.putChunks }));
ok('分块拼起来的文件大小对', big.size === big.expected && s3.files.find((f) => f.id === big.fileId).size === String(big.expected), JSON.stringify(big));

await ctl({ op: 'corrupt', fileId: big.fileId });
const bad = await A.evaluate(async (f) => {
  const R = window.__readin;
  try {
    await R.drive.downloadBook({ cfg: R.driveCfg(), save() {} }, { fileId: f.fileId, hash: f.hash, size: f.expected }, null);
    return 'no-error';
  } catch (e) {
    return (e && e.kind) || (e && e.message) || 'unknown';
  }
}, big);
ok('远端内容被改过：sha256 校验拒绝', bad === 'verify', String(bad));
await ctl({ op: 'heal', fileId: big.fileId });
await A.evaluate(async (f) => {
  const R = window.__readin;
  await R.drive.deleteBook({ cfg: R.driveCfg(), save() {} }, { fileId: f.fileId });
}, big);
const s4 = await gstats();
ok('测试用的大文件删掉了', !s4.files.some((f) => f.id === big.fileId) && s4.deletes >= 1, JSON.stringify(s4.files.map((f) => f.id)));

// ================================================================ B：新设备拉书
const { ctx: ctxB, page: B } = await newDevice('B');
await B.goto(`${base}/index.html`);
await B.waitForSelector('#shelf:not(.hidden)');
await B.waitForFunction(() => document.querySelector('#shelfEmpty') && !document.querySelector('#shelfEmpty').classList.contains('hidden'), null, { timeout: 10000 });
const connB = await connectDevice(B);
ok('B 用同一套 client 连上 Drive', connB.code === 'TEST-CODE');
await B.waitForSelector('#driveList .cloud-item', { timeout: 30000 });
const remoteText = await B.textContent('#driveList .cloud-item');
ok('B 的云书架看到 A 上传的那本', remoteText.includes(editedTitle) && remoteText.includes('下载'), remoteText);
const rangeBefore = (await gstats()).rangeGets;
await B.click('#driveList .cloud-item [data-download]');
await B.waitForSelector('#reader:not(.hidden)', { timeout: 300000 });
await B.waitForSelector('#content .blk');
await B.waitForTimeout(500);
const idB = await B.evaluate(() => window.__readin.S.meta.id);
const metaB = await B.evaluate(() => ({ ...window.__readin.S.meta }));
const storedB = await bookMeta(B, idB);
ok('B 下载后解出同一本书的 sha256', metaB.sourceHash === metaA.sourceHash, JSON.stringify({ a: metaA.sourceHash, b: metaB.sourceHash }));
ok('B 下载时走了 Range 分块', (await gstats()).rangeGets > rangeBefore, JSON.stringify({ before: rangeBefore, after: (await gstats()).rangeGets }));
ok('B 也把原 PDF 留在本机了', storedB.hasFile && storedB.fileSize === metaA.sourceSize, JSON.stringify({ hasFile: storedB.hasFile, size: storedB.fileSize }));
ok('B 的 meta 直接记下云端 fileId（下载导入不用再查一次）', metaB.drive && metaB.drive.fileId === b1[0].id, JSON.stringify(metaB.drive));
ok('B 的书名 / 块数和 A 一致', metaB.title === editedTitle && metaB.blockCount === metaA.blockCount, JSON.stringify({ title: metaB.title, blocks: metaB.blockCount, aBlocks: metaA.blockCount }));
ok('B 没有用正文大标题覆盖 Drive 上改过的书名', metaB.title !== metaA.title, JSON.stringify({ local: metaB.title, heading: metaA.title }));

// access_token 过期：不该要求用户重新授权，refresh_token 换一张新的接着用
const refreshBefore = (await gstats()).refreshCalls;
await B.evaluate(async () => {
  const d = window.__readin.S.settings.drive;
  d.accessToken = '';
  d.expiresAt = 0;
  await window.__readin.refreshRemoteList();
});
const refreshAfter = (await gstats()).refreshCalls;
ok('access_token 过期后自动用 refresh_token 换新', refreshAfter > refreshBefore, JSON.stringify({ before: refreshBefore, after: refreshAfter }));
ok('换完 token 云书架照常列出来', !!(await B.$('#driveList .cloud-item')));

// ================================================================ A 从云端删除：本机的书还在
await A.evaluate(() => window.__readin.backToShelf());
await A.waitForSelector('#shelf:not(.hidden)');
await A.click('#btnDrive');
await A.waitForSelector('#driveDlg:not(.hidden)');
await A.waitForSelector('#driveList .cloud-item', { timeout: 20000 });
A.once('dialog', (d) => d.accept());
await A.click('#driveList .cloud-item [data-del]');
await A.waitForFunction(() => /云端还没有书/.test(document.querySelector('#driveNote').textContent), null, { timeout: 20000 }).catch(() => {});
const s5 = await gstats();
const afterDel = await bookMeta(A, idA);
ok('从云端删除后 Drive 里没有书了（Readin 文件夹还在）', cloudBooks(s5).length === 0 && s5.files.length === 1, JSON.stringify(s5.files.map((f) => f.name)));
ok('本机的书还在，只是 drive 状态清掉了', !!afterDel.book && !afterDel.book.drive && afterDel.hasFile, JSON.stringify({ book: !!afterDel.book, drive: afterDel.book && afterDel.book.drive, file: afterDel.hasFile }));
await A.screenshot({ path: path.join(shotDir, 'A-shelf-after-delete.png') });

// ================================================================ C：老书（导入时没连 Drive，没留原 PDF）
// → 补选原 PDF → 上传。用另一本样本，hash 不同，才是真正的新上传而不是被去重。
const altHash = crypto.createHash('sha256').update(fs.readFileSync(altPath)).digest('hex');
const altSize = fs.statSync(altPath).size;
const { ctx: ctxC, page: C } = await newDevice('C');
await C.goto(`${base}/index.html?pdf=__pdf2__&name=legacy.pdf`);
await C.waitForSelector('#reader:not(.hidden)', { timeout: 300000 });
await C.waitForSelector('#content .blk');
await C.waitForTimeout(400);
const idC = await C.evaluate(() => window.__readin.S.meta.id);
const metaC = await C.evaluate(() => ({ ...window.__readin.S.meta }));
const storedC0 = await bookMeta(C, idC);
ok('没连 Drive 时导入：只解析，不留原 PDF', metaC.hasSource === false && !storedC0.hasFile && metaC.sourceSize === altSize, JSON.stringify({ hasSource: metaC.hasSource, hasFile: storedC0.hasFile, size: metaC.sourceSize, expected: altSize }));
ok('没连 Drive 也算了文件的 sha256', metaC.sourceHash === altHash, JSON.stringify({ got: metaC.sourceHash, want: altHash }));
await C.evaluate(() => window.__readin.backToShelf());
await C.waitForSelector('#shelf:not(.hidden)');
const connC = await connectDevice(C);
ok('C 连上 Drive', connC.code === 'TEST-CODE');
await closeDrive(C);
await C.evaluate(async (id) => {
  const g = window.__readin;
  const bytes = new Uint8Array(await (await fetch('__pdf2__')).arrayBuffer());
  await g.attachSource(id, bytes, 'legacy.pdf');
}, idC);
await toastWait(C, '已保存原 PDF', 20000);
const storedC1 = await bookMeta(C, idC);
ok('补选原 PDF 后存进本机', storedC1.hasFile && storedC1.fileSize === altSize && metaC.hasSource === false, JSON.stringify({ file: storedC1.hasFile, size: storedC1.fileSize }));
await C.click('.book .book-cloud');
await toastWait(C, '已上传');
const s6 = await gstats();
const cBook = cloudBooks(s6).find((f) => f.hash === altHash);
ok('老书补上原 PDF 后能传到云端', !!cBook && cBook.size === String(altSize), JSON.stringify(cloudBooks(s6).map((f) => ({ name: f.name, size: f.size, hash: f.hash.slice(0, 8) }))));
// 此时在书架上，S.meta 已经是 null，得从 IndexedDB 里看
const storedC2 = await bookMeta(C, idC);
ok('上传后老书的云图标也亮了', !!(storedC2.book && storedC2.book.drive && storedC2.book.drive.fileId), JSON.stringify(storedC2.book && storedC2.book.drive));

console.log(`预期的网络错误（device flow 的 400）: ${expected.length} 条`);
console.log('errors:', unexpected.length ? unexpected.slice(0, 12).join('\n') : 'none');
await ctxA.close();
await ctxB.close();
await ctxC.close();
await browser.close();
server.close();
g.close();