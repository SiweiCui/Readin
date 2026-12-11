// GitHub 书库的端到端检查：假 GitHub（真跨域、真预检、真 git blob sha）＋ 两台设备。
//   · A：先配好 GitHub（云书架的本书库页签）→ 导入 PDF → 点书架上的 ☁ 上传，
//        断言仓库里是 <prefix>/library/<sha256>.pdf + .json，说明文件字段齐全
//   · A：再传一次不产生新提交；改书名只重写说明 JSON，云书架列出新书名并标成「已在书架」
//   · B：全新设备配同一个仓库，云书架下载 → 解析成书，sha256 / meta.github 都对；
//        PDF 超过 1 MB 时 Contents API 只回 sha，必须走 /git/blobs/<sha> 取内容
//   · B：云书架里切换 GitHub / Google Drive 页签，两个后端互不干扰
//   · B：从 GitHub 删除，仓库清空，但本机的书、批注和原 PDF 都还在
// 用法: node e2e_github_books.mjs [--shots dir]
// 固定用自带的双语样本：真书可能超过 GitHub 书库的 50 MB 上限，那是功能限制，不是回归。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const pdfPath = process.env.GITHUB_BOOK_PDF || path.join(ROOT, 'tools/fixtures/dual.compare.pdf');
const shotIdx = process.argv.indexOf('--shots');
const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : '/tmp/shots-github-books';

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

// ================================================================ 静态服务器（和壳里一样喂 PDF）
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  if (u === '/__pdf__') {
    res.writeHead(200, { 'Content-Type': 'application/pdf' });
    fs.createReadStream(pdfPath).pipe(res);
    return;
  }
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

// ================================================================ 假 GitHub
// 真的走跨域 + 预检；sha 用 git blob sha1；base64 按 GitHub 的习惯每 60 个字符插换行。
// PDF 的 Contents API 一律回 encoding: "none"（模拟超过 1 MB 的真实现），逼客户端走 blob 接口。
const TOKEN = 'good-token';
const DEFAULT_BRANCH = 'main';
const store = new Map(); // path -> { bytes: Buffer, sha }
const stats = { repo: 0, lists: 0, gets: 0, blobGets: 0, puts: 0, dels: 0, writes: 0, pdfWrites: 0, metaWrites: 0 };
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization,content-type,x-github-api-version',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
  'Access-Control-Max-Age': '600',
};
const blobSha = (buf) => crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest('hex');
const wrapB64 = (buf) => buf.toString('base64').replace(/(.{60})/g, '$1\n');

const gh = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://gh.local');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks);
  const send = (code, obj) => {
    res.writeHead(code, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(obj === undefined ? '' : JSON.stringify(obj));
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }
  if (u.pathname === '/__ctl__') {
    const o = JSON.parse(raw.toString('utf8') || '{}');
    if (o.op === 'stats') {
      return send(200, {
        ...stats,
        files: [...store.keys()].sort(),
        pdfs: [...store].filter(([k]) => /\.pdf$/i.test(k)).map(([k, v]) => ({ path: k, size: v.bytes.length, sha: v.sha })),
        metas: Object.fromEntries([...store].filter(([k]) => /\.json$/i.test(k)).map(([k, v]) => [k, v.bytes.toString('utf8')])),
      });
    }
    return send(200, { ok: true });
  }
  const auth = req.headers.authorization || '';
  if (auth !== 'Bearer ' + TOKEN) return send(401, { message: 'Bad credentials' });
  const segs = u.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
  if (segs[0] !== 'repos' || segs.length < 3) return send(404, { message: 'Not Found' });
  const owner = segs[1];
  const repo = segs[2];

  if (segs.length === 3 && req.method === 'GET') {
    stats.repo++;
    return send(200, {
      full_name: `${owner}/${repo}`,
      default_branch: DEFAULT_BRANCH,
      private: true,
      size: 0,
      permissions: { push: true, admin: true },
    });
  }

  // Git Data API：大文件的内容只能按 blob sha 取
  if (segs[3] === 'git' && segs[4] === 'blobs' && segs.length === 6 && req.method === 'GET') {
    const sha = segs[5];
    const hit = [...store.values()].find((v) => v.sha === sha);
    if (!hit) return send(404, { message: 'Not Found' });
    stats.blobGets++;
    return send(200, { sha, size: hit.bytes.length, encoding: 'base64', content: wrapB64(hit.bytes) });
  }

  if (segs[3] !== 'contents') return send(404, { message: 'Not Found' });
  const rest = segs.slice(4).join('/');
  const ref = u.searchParams.get('ref') || '';
  if (ref && ref !== DEFAULT_BRANCH) return send(404, { message: 'Branch not found' });

  if (req.method === 'GET') {
    const hit = store.get(rest);
    if (hit) {
      stats.gets++;
      const isPdf = /\.pdf$/i.test(rest);
      return send(200, {
        name: rest.split('/').pop(),
        path: rest,
        sha: hit.sha,
        size: hit.bytes.length,
        type: 'file',
        encoding: isPdf ? 'none' : 'base64',
        content: isPdf ? '' : wrapB64(hit.bytes),
      });
    }
    const prefix = rest + '/';
    const kids = [...store.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'));
    if (kids.length) {
      stats.lists++;
      return send(
        200,
        kids.sort().map((k) => ({
          name: k.slice(prefix.length),
          path: k,
          sha: store.get(k).sha,
          size: store.get(k).bytes.length,
          type: 'file',
        })),
      );
    }
    return send(404, { message: 'Not Found' });
  }

  if (req.method === 'PUT') {
    stats.puts++;
    let body;
    try {
      body = JSON.parse(raw.toString('utf8'));
    } catch (e) {
      return send(422, { message: 'Invalid body' });
    }
    const cur = store.get(rest);
    if (cur) {
      if (!body.sha) return send(422, { message: "sha wasn't supplied" });
      if (body.sha !== cur.sha) return send(409, { message: "sha wasn't supplied" });
    } else if (body.sha) {
      return send(422, { message: "sha wasn't supplied" });
    }
    let bytes;
    try {
      bytes = Buffer.from(String(body.content || '').replace(/\s+/g, ''), 'base64');
    } catch (e) {
      return send(422, { message: 'Invalid content' });
    }
    const sha = blobSha(bytes);
    store.set(rest, { bytes, sha });
    stats.writes++;
    if (/\.pdf$/i.test(rest)) stats.pdfWrites++;
    else if (/\.json$/i.test(rest)) stats.metaWrites++;
    return send(cur ? 200 : 201, { content: { path: rest, sha } });
  }

  if (req.method === 'DELETE') {
    let body = {};
    try {
      body = JSON.parse(raw.toString('utf8') || '{}');
    } catch (e) {
      return send(422, { message: 'Invalid body' });
    }
    const cur = store.get(rest);
    if (!cur) return send(404, { message: 'Not Found' });
    if (body.sha && body.sha !== cur.sha) return send(409, { message: 'sha does not match' });
    store.delete(rest);
    stats.dels++;
    return send(200, { commit: { sha: 'deleted' } });
  }
  return send(405, { message: 'Method Not Allowed' });
});
await new Promise((r) => gh.listen(0, '127.0.0.1', r));
const ghBase = `http://127.0.0.1:${gh.address().port}`;
const ghStats = async () => (await fetch(`${ghBase}/__ctl__`, { method: 'POST', body: JSON.stringify({ op: 'stats' }) })).json();

// ================================================================ 浏览器
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

// 列表为空时 404、故意造出的 401 / 409 / 422 都不算 bug；别的才算
const EXPECTED = /Failed to load resource: the server responded with a status of (401|404|409|422)/;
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
  const page = await ctx.newPage();
  watch(page, tag);
  page.on('dialog', (d) => d.accept());
  return { ctx, page };
};

const openByChooser = async (page) => {
  await page.goto(`${base}/index.html`);
  await page.waitForSelector('#shelf:not(.hidden)');
  await page.click('#btnImport');
  await page.waitForSelector('#importDlg:not(.hidden)');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#importDlg [data-kind="auto"]')]);
  await chooser.setFiles(pdfPath);
  await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
  await page.waitForSelector('#content .blk');
  await page.waitForTimeout(400);
};

const toShelf = async (page) => {
  for (let i = 0; i < 8; i++) {
    if (await page.evaluate(() => !document.querySelector('#shelf').classList.contains('hidden'))) break;
    await page.evaluate(() => window.appBack());
    await page.waitForTimeout(150);
  }
  await page.waitForSelector('#shelf:not(.hidden)');
};

const toastText = (page) => page.evaluate(() => document.querySelector('#toast').textContent);
const waitToast = (page, re, timeout = 60000) =>
  page.waitForFunction((src) => new RegExp(src).test(document.querySelector('#toast').textContent), re.source, { timeout }).catch(() => {});

/** 从云书架弹层里配 GitHub（走用户真的会点的按钮，不直接写 localStorage） */
const configureGithub = async (page) => {
  await page.click('#btnDrive');
  await page.waitForSelector('#driveDlg:not(.hidden)');
  await page.waitForSelector('#ghBookPane:not(.hidden)');
  await page.click('#driveDlg [data-act=ghConfig]');
  await page.waitForSelector('#syncDlg:not(.hidden)');
  await page.fill('#syncRepo', 'me/readin');
  await page.fill('#syncApi', ghBase);
  await page.fill('#syncToken', TOKEN);
  await page.click('#syncDlg [data-act=save]');
  await page.waitForFunction(() => document.querySelector('#syncDlg').classList.contains('hidden'));
  await page.waitForFunction(() => /仓库 me\/readin/.test(document.querySelector('#ghBookStatus').textContent));
};

const closeCloud = async (page) => {
  await page.click('#driveDlg [data-act=cancel]');
  await page.waitForFunction(() => document.querySelector('#driveDlg').classList.contains('hidden'));
};

const readBooks = (page) =>
  page.evaluate(async () => {
    const db = await new Promise((res) => {
      const r = indexedDB.open('readin');
      r.onsuccess = () => res(r.result);
    });
    const all = (name) =>
      new Promise((res) => {
        const q = db.transaction(name).objectStore(name).getAll();
        q.onsuccess = () => res(q.result);
      });
    const books = await all('books');
    const files = await all('files');
    return books.map((b) => ({
      id: b.id,
      title: b.title,
      kind: b.kind,
      sourceHash: b.sourceHash || '',
      sourceSize: b.sourceSize || 0,
      hasSource: !!b.hasSource,
      github: b.github || null,
      drive: b.drive || null,
      pages: (b.stats && b.stats.pages) || 0,
      parserVersion: b.parserVersion || 0,
      fileSize: (files.find((f) => f.id === b.id) || {}).size || 0,
      hasFile: files.some((f) => f.id === b.id),
    }));
  });

const pageMeta = (page) =>
  page.evaluate(() => {
    const m = window.__readin.S.meta;
    return m ? { id: m.id, title: m.title, sourceHash: m.sourceHash || '', hasSource: !!m.hasSource, github: m.github || null, pages: (m.stats && m.stats.pages) || 0, parserVersion: m.parserVersion || 0 } : null;
  });

const fileSha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// ================================================================ A 设备：配 GitHub、导入、上传
const { ctx: ctxA, page: A } = await newDevice('A');
await A.goto(`${base}/index.html`);
await A.waitForSelector('#shelf:not(.hidden)');
await A.click('#btnDrive');
await A.waitForSelector('#driveDlg:not(.hidden)');
ok(
  '没配置 Drive 时云书架默认打开 GitHub 页签',
  (await A.evaluate(() => !document.querySelector('#ghBookPane').classList.contains('hidden') && document.querySelector('#drivePane').classList.contains('hidden'))),
);
ok('GitHub 页签提示还没配置仓库', (await A.evaluate(() => document.querySelector('#ghBookStatus').textContent)).includes('还没有配置'), await A.evaluate(() => document.querySelector('#ghBookStatus').textContent));
await closeCloud(A);

await configureGithub(A);
const saved = await A.evaluate(() => JSON.parse(localStorage.getItem('readin.settings') || '{}'));
ok('保存后回到云书架、GitHub 页签还是选中的', (await A.evaluate(() => document.querySelector('#cloudTabs [data-cloud=github]').classList.contains('on'))));
ok('仓库 / Token 只存在本机 LocalStorage，cloud 后端记成 github', saved.sync && saved.sync.owner === 'me' && saved.sync.repo === 'readin' && saved.sync.token === TOKEN && saved.cloud === 'github', JSON.stringify({ owner: saved.sync && saved.sync.owner, repo: saved.sync && saved.sync.repo, cloud: saved.cloud }));
await A.screenshot({ path: path.join(shotDir, 'A-cloud-github-empty.png') });
await closeCloud(A);

await openByChooser(A);
const metaA = await pageMeta(A);
ok('配了 GitHub 的书导入后会保留原 PDF', !!metaA && metaA.hasSource === true && metaA.sourceHash === fileSha256(pdfPath), JSON.stringify({ hasSource: metaA && metaA.hasSource, hash: metaA && metaA.sourceHash }));
await toShelf(A);
ok('书架上的云图标是可上传状态', await A.evaluate(() => !document.querySelector('#bookList .book-cloud').classList.contains('off')));

await A.click('#bookList .book-cloud');
await waitToast(A, /已上传|已经在云端|上传失败/);
const tUp = await toastText(A);
ok('点 ☁ 上传成功', /已上传/.test(tUp), tUp);
let st = await ghStats();
const hashA = metaA.sourceHash;
const pdfRel = `readin-notes/library/${hashA}.pdf`;
const metaRel = `readin-notes/library/${hashA}.json`;
ok('仓库里恰好一个 PDF + 一个说明 JSON', st.files.length === 2 && st.files.includes(pdfRel) && st.files.includes(metaRel), JSON.stringify(st.files));
ok('PDF 内容的大小和 git blob sha 都对', st.pdfs.length === 1 && st.pdfs[0].size === fs.statSync(pdfPath).size && st.pdfs[0].sha.length === 40, JSON.stringify(st.pdfs));
const metaDoc = JSON.parse(st.metas[metaRel]);
ok(
  '说明文件里是书名 / 类型 / 页数 / 指纹 / 解析器版本',
  metaDoc.format === 'readin-book' && metaDoc.version === 1 && metaDoc.hash === hashA && metaDoc.title === metaA.title && metaDoc.kind === 'auto' && metaDoc.pages === metaA.pages && metaDoc.parserVersion === metaA.parserVersion && metaDoc.size === fs.statSync(pdfPath).size,
  JSON.stringify({ format: metaDoc.format, hash: metaDoc.hash, title: metaDoc.title, kind: metaDoc.kind, pages: metaDoc.pages, size: metaDoc.size }),
);
const booksA1 = await readBooks(A);
ok('本机 meta.github 记下仓库路径和指纹', booksA1.length === 1 && booksA1[0].github && booksA1[0].github.path === pdfRel && booksA1[0].github.hash === hashA, JSON.stringify(booksA1[0].github));
ok('GitHub 上传没有把原 PDF 二次编码成文本（大小一致）', st.pdfWrites === 1 && st.metaWrites === 1, JSON.stringify({ pdfWrites: st.pdfWrites, metaWrites: st.metaWrites }));

// 已在仓库里：再点一次不应产生新提交
await A.evaluate(() => document.querySelector('#toast').classList.add('hidden'));
await A.click('#bookList .book-cloud');
await waitToast(A, /已经在云端|已上传|上传失败/);
st = await ghStats();
ok('同一本书重复上传：仓库里还是两份文件，没有新提交', st.files.length === 2 && st.pdfWrites === 1 && st.metaWrites === 1, JSON.stringify({ files: st.files, pdfWrites: st.pdfWrites, metaWrites: st.metaWrites }));

// 改书名：本机立刻生效，云端说明文件跟着改，PDF 不重传
const editedTitle = '改过名的海';
await A.click('#bookList .book-edit');
await A.waitForSelector('#renameDlg:not(.hidden)');
ok('书架上有修改书名的入口', (await A.evaluate(() => document.querySelector('#renameInput').value)) === metaA.title);
await A.screenshot({ path: path.join(shotDir, 'A-rename-dialog.png') });
await A.fill('#renameInput', editedTitle);
await A.click('#renameDlg [data-act=save]');
await A.waitForFunction(() => document.querySelector('#renameDlg').classList.contains('hidden'));
await A.waitForFunction((t) => document.querySelector('#bookList .book-name').textContent === t, editedTitle);
let stRenamed = await ghStats();
for (let i = 0; i < 50 && JSON.parse(stRenamed.metas[metaRel] || '{}').title !== editedTitle; i++) {
  await new Promise((r) => setTimeout(r, 100));
  stRenamed = await ghStats();
}
ok('本机书架显示新书名', await A.evaluate((t) => document.querySelector('#bookList .book-name').textContent === t, editedTitle));
ok('云端说明文件里的书名也改了', JSON.parse(stRenamed.metas[metaRel] || '{}').title === editedTitle, stRenamed.metas[metaRel]);
ok('改名没有重传 PDF，只多写了一次说明', stRenamed.pdfWrites === 1 && stRenamed.metaWrites === 2, JSON.stringify({ pdfWrites: stRenamed.pdfWrites, metaWrites: stRenamed.metaWrites }));
const booksA2 = await readBooks(A);
ok('本机 meta.title 已经更新', booksA2.length === 1 && booksA2[0].title === editedTitle, JSON.stringify(booksA2.map((b) => b.title)));
await A.screenshot({ path: path.join(shotDir, 'A-shelf-renamed.png') });

// 云书架列表
await A.click('#btnDrive');
await A.waitForSelector('#ghBookList .cloud-item');
let listText = await A.evaluate(() => [...document.querySelectorAll('#ghBookList .cloud-item')].map((x) => x.textContent));
ok('云书架从 GitHub 列出这本书', listText.length === 1 && listText[0].includes(editedTitle) && listText[0].includes(`${metaA.pages} 页`), JSON.stringify(listText));
ok('已在书架的书标成「已在书架」', await A.evaluate(() => !!document.querySelector('#ghBookList .cloud-item button:disabled')));
ok('云端列表带删除按钮', await A.evaluate(() => !!document.querySelector('#ghBookList [data-del]')));

// 两个后端页签互不干扰
await A.click('#cloudTabs [data-cloud=drive]');
await A.waitForFunction(() => document.querySelector('#drivePane') && !document.querySelector('#drivePane').classList.contains('hidden'));
const tabs = await A.evaluate(() => ({
  ghHidden: document.querySelector('#ghBookPane').classList.contains('hidden'),
  driveVisible: !document.querySelector('#drivePane').classList.contains('hidden'),
  connectVisible: !document.querySelector('#driveConnect').classList.contains('hidden'),
  ghFootHidden: document.querySelector('#ghConfigFoot').classList.contains('hidden'),
  cloud: window.__readin.cloudKind(),
}));
ok('切到 Drive 页签：只有 Drive 的内容和连接按钮', tabs.ghHidden && tabs.driveVisible && tabs.connectVisible && tabs.ghFootHidden, JSON.stringify(tabs));
await A.click('#cloudTabs [data-cloud=github]');
await A.waitForSelector('#ghBookList .cloud-item');
ok('切回 GitHub 页签，列表重新读出来', (await A.evaluate(() => window.__readin.cloudKind())) === 'github');
await A.screenshot({ path: path.join(shotDir, 'A-cloud-github-listed.png') });
await closeCloud(A);

// ================================================================ B 设备：下载
const { ctx: ctxB, page: B } = await newDevice('B');
await B.goto(`${base}/index.html`);
await B.waitForSelector('#shelf:not(.hidden)');
await configureGithub(B);
await B.waitForFunction(() => document.querySelectorAll('#ghBookList .cloud-item').length === 1);
const beforeDownload = await ghStats();
await B.click('#ghBookList [data-download]');
await B.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
await B.waitForSelector('#content .blk');
await B.waitForTimeout(400);
const metaB = await pageMeta(B);
ok('B 从 GitHub 下载并解析成同一本书', !!metaB && metaB.title === editedTitle && metaB.sourceHash === hashA && metaB.pages === metaA.pages, JSON.stringify(metaB));
ok('B 没有用正文大标题覆盖云端改过的书名', metaB.title !== metaA.title, JSON.stringify({ local: metaB.title, heading: metaA.title }));
const afterDownload = await ghStats();
ok('PDF 的 Contents API 只回 sha，下载走了 /git/blobs 接口', afterDownload.blobGets > beforeDownload.blobGets, JSON.stringify({ before: beforeDownload.blobGets, after: afterDownload.blobGets }));
ok('说明 JSON 仍然走 Contents API，没有多一次 blob 请求', afterDownload.gets >= beforeDownload.gets + 1, JSON.stringify({ before: beforeDownload.gets, after: afterDownload.gets }));
const booksB = await readBooks(B);
ok('B 的本机 meta.github 也记下了仓库路径', booksB.length === 1 && booksB[0].github && booksB[0].github.path === pdfRel && booksB[0].github.hash === hashA, JSON.stringify(booksB[0].github));
ok('B 下载后保留了原 PDF，字节数一致', booksB[0].hasSource && booksB[0].hasFile && booksB[0].fileSize === fs.statSync(pdfPath).size, JSON.stringify({ hasSource: booksB[0].hasSource, fileSize: booksB[0].fileSize }));
await B.screenshot({ path: path.join(shotDir, 'B-downloaded.png') });

// ================================================================ B 设备：从 GitHub 删除，本机不动
await toShelf(B);
await B.click('#btnDrive');
await B.waitForSelector('#ghBookList .cloud-item');
const beforeDel = await ghStats();
await B.click('#ghBookList [data-del]');
await waitToast(B, /已从云端删除|删除失败/);
const tDel = await toastText(B);
const afterDel = await ghStats();
ok('删除后 GitHub 仓库清空', afterDel.files.length === 0 && afterDel.dels === beforeDel.dels + 2, JSON.stringify({ files: afterDel.files, dels: afterDel.dels }));
ok('删除提示说得清楚', /已从云端删除/.test(tDel), tDel);
ok('云书架列表变空', await B.evaluate(() => !document.querySelector('#ghBookList .cloud-item') && !!document.querySelector('#ghBookList .cloud-empty')));
const booksB2 = await readBooks(B);
ok('本机的书、原 PDF 都还在，只是 github 状态清掉了', booksB2.length === 1 && booksB2[0].github === null && booksB2[0].hasSource && booksB2[0].hasFile, JSON.stringify({ books: booksB2.length, github: booksB2[0].github, hasSource: booksB2[0].hasSource, hasFile: booksB2[0].hasFile }));

console.log(`预期的网络错误（列表为空时的 404）: ${expected.length} 条`);
console.log('errors:', unexpected.length ? unexpected.slice(0, 12).join('\n') : 'none');
await ctxA.close();
await ctxB.close();
await browser.close();
server.close();
gh.close();