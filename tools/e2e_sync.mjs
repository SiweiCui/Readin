// 批注同步的端到端检查：一个假 GitHub（真跨域、真预检、真 sha）＋ 两个浏览器上下文当两台设备。
//   · A：建批注 → 配好私仓 → 点同步 → 推上去（仓库是空的，带 branch 写不进去，要去掉再试）
//   · B：全新设备，点同步 → 弹层 → 「保存并同步」→ 拉下来，逐条一致、换本机新 id
//   · 再往后：重复同步零 PUT、改评论 / 改色后写赢、删除跟着同步、复活、409 重试收敛、
//     401 只提示且本地不变、两本书只推有批注的那本、远端有本机没有的书、连点两次只同步一次、
//     同步期间写入口被锁、emoji / 中文 / 孤立代理项原样往返、分支不存在、看不懂的文件不覆盖
// 用法: node e2e_sync.mjs [pdf路径] [--shots dir]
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
const pdf2Path = path.join(ROOT, 'tools/fixtures/mono-zh.pdf');
const shotIdx = process.argv.indexOf('--shots');
const shotDir = shotIdx > 0 ? process.argv[shotIdx + 1] : '/tmp/shots-sync';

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
  if (u === '/__pdf__' || u === '/__pdf2__') {
    const f = u === '/__pdf__' ? pdfPath : pdf2Path;
    if (!fs.existsSync(f)) return void res.writeHead(404).end('no fixture');
    res.writeHead(200, { 'Content-Type': 'application/pdf' });
    fs.createReadStream(f).pipe(res);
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
// 真的走跨域 + 预检；sha 用 git blob sha1；base64 每 60 个字符插一个换行——
// 客户端要是没处理这些，表现和真 GitHub 一样会崩。
const TOKEN = 'good-token';
const DEFAULT_BRANCH = 'main';
const store = new Map(); // path -> { text, sha }
const stats = { repo: 0, lists: 0, gets: 0, puts: 0, writes: 0, withCookie: 0 };
const faults = { auth: false, emptyRepo: false, noBranch: false, race: false, raceNote: null, slowPut: 0 };
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization,content-type,x-github-api-version',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
  'Access-Control-Max-Age': '600',
};
const blobSha = (text) => {
  const buf = Buffer.from(text, 'utf8');
  return crypto.createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${buf.length}\0`), buf])).digest('hex');
};
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64').replace(/(.{60})/g, '$1\n');

const gh = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://gh.local');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  const send = (code, obj) => {
    res.writeHead(code, { ...CORS, 'Content-Type': 'application/json; charset=utf-8' });
    res.end(obj === undefined ? '' : JSON.stringify(obj));
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }
  // 控制口：只有测试脚本会碰，页面永远看不见它
  if (u.pathname === '/__ctl__') {
    const o = JSON.parse(raw || '{}');
    if (o.op === 'faults') Object.assign(faults, o.value);
    else if (o.op === 'put') store.set(o.path, { text: o.text, sha: blobSha(o.text) });
    else if (o.op === 'del') store.delete(o.path);
    else if (o.op === 'race') {
      faults.race = true;
      faults.raceNote = o.note;
    } else if (o.op === 'stats') {
      return send(200, {
        ...stats,
        files: [...store.keys()].sort(),
        contents: Object.fromEntries([...store].map(([k, v]) => [k, v.text])),
      });
    }
    return send(200, { ok: true });
  }
  if (req.headers.cookie) stats.withCookie++;
  const auth = req.headers.authorization || '';
  if (faults.auth || auth !== 'Bearer ' + TOKEN) return send(401, { message: 'Bad credentials' });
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
      // 真 GitHub 对「只有一个 README」的仓库就报 0（体积是 KB 向上取整的），
      // 所以拿 size 判断仓库空不空是错的——这里照真的一直给 0
      size: 0,
      permissions: { push: true, admin: true },
    });
  }
  if (segs[3] !== 'contents') return send(404, { message: 'Not Found' });
  const rest = segs.slice(4).join('/');
  const ref = u.searchParams.get('ref') || '';
  if (faults.noBranch && ref) return send(404, { message: 'Branch not found' });

  if (req.method === 'GET') {
    if (faults.emptyRepo) return send(404, { message: 'Not Found' });
    if (!rest) {
      // 根目录：只要仓库有提交就一定列得出来（客户端靠它判断仓库空不空）
      return send(200, [{ name: 'README.md', path: 'README.md', sha: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391', size: 0, type: 'file' }]);
    }
    const hit = store.get(rest);
    if (hit) {
      stats.gets++;
      return send(200, {
        name: rest.split('/').pop(),
        path: rest,
        sha: hit.sha,
        size: Buffer.byteLength(hit.text),
        type: 'file',
        encoding: 'base64',
        content: b64(hit.text),
      });
    }
    const prefix = rest + '/';
    const kids = [...store.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'));
    if (kids.length) {
      stats.lists++;
      return send(200, kids.sort().map((k) => ({ name: k.slice(prefix.length), path: k, sha: store.get(k).sha, size: Buffer.byteLength(store.get(k).text), type: 'file' })));
    }
    return send(404, { message: 'Not Found' });
  }

  if (req.method === 'PUT') {
    stats.puts++;
    let body;
    try {
      body = JSON.parse(raw);
    } catch (e) {
      return send(422, { message: 'Invalid body' });
    }
    if (faults.noBranch && body.branch) return send(404, { message: 'Branch not found' });
    if (faults.emptyRepo && body.branch) return send(409, { message: 'Git Repository is empty.' });
    const cur = store.get(rest);
    if (faults.race) {
      // 另一台设备刚好抢先推了一次：先把文件改了，再回 409
      faults.race = false;
      if (cur && faults.raceNote) {
        const doc = JSON.parse(cur.text);
        doc.notes.push(faults.raceNote);
        const text = JSON.stringify(doc, null, 2);
        store.set(rest, { text, sha: blobSha(text) });
      }
      return send(409, { message: "sha wasn't supplied" });
    }
    if (cur) {
      if (!body.sha) return send(422, { message: "sha wasn't supplied" });
      if (body.sha !== cur.sha) return send(409, { message: "sha wasn't supplied" });
    } else if (body.sha) {
      return send(422, { message: "sha wasn't supplied" });
    }
    if (faults.slowPut) await new Promise((r) => setTimeout(r, faults.slowPut));
    const text = Buffer.from(String(body.content || '').replace(/\s+/g, ''), 'base64').toString('utf8');
    const sha = blobSha(text);
    store.set(rest, { text, sha });
    stats.writes++;
    return send(cur ? 200 : 201, { content: { path: rest, sha } });
  }
  return send(405, { message: 'Method Not Allowed' });
});
await new Promise((r) => gh.listen(0, '127.0.0.1', r));
const ghBase = `http://127.0.0.1:${gh.address().port}`;
const ctl = async (o) => (await fetch(`${ghBase}/__ctl__`, { method: 'POST', body: JSON.stringify(o) })).json();
const ghStats = () => ctl({ op: 'stats' });

// ================================================================ 浏览器
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
});

// 401 / 404 / 409 / 422 是这些场景里故意造出来的，浏览器会替 fetch 打一条 console error；
// 别的报错（真 bug）才算数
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
  return { ctx, page };
};

const openByUrl = async (page, pdf = '__pdf__', name = path.basename(pdfPath)) => {
  await page.goto(`${base}/index.html?pdf=${pdf}&name=${encodeURIComponent(name)}`);
  await page.waitForSelector('#reader:not(.hidden)', { timeout: 600000 });
  await page.waitForSelector('#content .blk');
  await page.waitForTimeout(400);
};

// ---- 和 e2e_notesio.mjs 一样的挑段 / 选中 / 建批注
const listBlocks = (page, side) =>
  page.evaluate((side) => {
    const out = [];
    [...document.querySelectorAll('#content .blk')].forEach((b) => {
      const sp = b.querySelector('.' + side);
      if (!sp) return;
      out.push({ n: out.length, dataI: Number(b.dataset.i), len: sp.textContent.length });
    });
    return out;
  }, side);

const pick = (page, { n, side, len = 8, avoid = [] }) =>
  page.evaluate(
    ([n, side, len, avoid]) => {
      const blk = [...document.querySelectorAll('#content .blk')].filter((b) => b.querySelector('.' + side))[n];
      if (!blk) return null;
      const t = blk.querySelector('.' + side).textContent;
      const norm = t.replace(/\s+/g, ' ').trim();
      for (let i = 2; i + len + 2 <= t.length; i++) {
        const sub = t.slice(i, i + len);
        if (/^\s|\s$/.test(sub)) continue;
        if (/\s/.test(t[i - 1]) || /\s/.test(t[i + len])) continue;
        if (t.indexOf(sub) !== i || t.indexOf(sub, i + 1) !== -1) continue;
        if (norm.split(sub.replace(/\s+/g, ' ')).length - 1 !== 1) continue;
        if (avoid.some(([a, b]) => i < b && a < i + len)) continue;
        return { n, side, block: Number(blk.dataset.i), start: i, end: i + len, text: sub };
      }
      return null;
    },
    [n, side, len, avoid],
  );

const pickLen = async (page, opts, lens = [12, 10, 8, 6]) => {
  for (const len of lens) {
    const r = await pick(page, { ...opts, len });
    if (r) return r;
  }
  return null;
};

/** 单语书只有一侧有字，zh 挑不到就换 en */
const pickAny = async (page, opts, lens = [8, 6, 5]) => {
  for (const side of ['zh', 'en']) {
    const blocks = (await listBlocks(page, side)).filter((b) => b.len >= 24);
    if (!blocks.length) continue;
    for (const b of blocks) {
      const r = await pickLen(page, { ...opts, n: b.n, side }, lens);
      if (r) return r;
    }
  }
  return null;
};

const selectRange = (page, r) =>
  page.evaluate(
    ([block, side, start, end]) => {
      const blk = document.querySelector(`#content .blk[data-i="${block}"]`);
      const sp = blk && blk.querySelector('.' + side);
      if (!sp) return null;
      sp.scrollIntoView({ block: 'center' });
      const locate = (off) => {
        const w = document.createTreeWalker(sp, NodeFilter.SHOW_TEXT);
        let acc = 0;
        let t;
        while ((t = w.nextNode())) {
          const l = t.nodeValue.length;
          if (off <= acc + l) return [t, off - acc];
          acc += l;
        }
        return null;
      };
      const a = locate(start);
      const b = locate(end);
      if (!a || !b) return null;
      const rg = document.createRange();
      rg.setStart(a[0], a[1]);
      rg.setEnd(b[0], b[1]);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(rg);
      window.__readin.updateSel();
      const S = window.__readin.S;
      return { barShown: !document.querySelector('#selBar').classList.contains('hidden'), sel: S.sel ? { ...S.sel } : null };
    },
    [r.block, r.side, r.start, r.end],
  );

const addNoteOn = async (page, r, { color = 'y', comment = '' } = {}) => {
  const sel = await selectRange(page, r);
  if (!sel || !sel.barShown) return null;
  if (comment) {
    await page.click('#selBar [data-act=comment]');
    await page.waitForSelector('#noteDlg:not(.hidden)');
    await page.fill('#noteDlgText', comment);
    await page.click('#noteDlg [data-act=save]');
  } else {
    await page.click(`#selBar .dot.d-${color}`);
  }
  await page.waitForTimeout(350);
  return sel;
};

/** 点开某条批注的气泡 */
const openPop = async (page, id) => {
  await page.evaluate((id) => {
    const m = [...document.querySelectorAll('#content mark.hl, #content .anno-item')].find((x) => String(x.dataset.note || '').split(',').includes(id));
    if (!m) throw new Error('界面上找不到批注 ' + id);
    m.scrollIntoView({ block: 'center' });
    m.click();
  }, id);
  await page.waitForSelector('#notePop:not(.hidden)');
};
const editComment = async (page, id, text, raw = false) => {
  await openPop(page, id);
  await page.click('#notePop [data-act=edit]');
  await page.waitForSelector('#noteDlg:not(.hidden)');
  if (raw) {
    // 孤立代理项走 Input.insertText 会被 Chromium 换成 U+FFFD，直接写 value
    await page.evaluate((t) => {
      const ta = document.querySelector('#noteDlgText');
      ta.value = t;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }, text);
  } else {
    await page.fill('#noteDlgText', text);
  }
  await page.click('#noteDlg [data-act=save]');
  await page.waitForTimeout(250);
};
const recolor = async (page, id, color) => {
  await openPop(page, id);
  await page.click(`#notePop .dot.d-${color}`);
  await page.waitForTimeout(250);
};
const removeNote = async (page, id) => {
  await openPop(page, id);
  await page.click('#notePop [data-act=del]');
  await page.waitForTimeout(300);
};

/** 设备上全部状态：库里所有批注、书 meta、阅读器里的内存列表、界面上的高亮 */
const readState = (page) =>
  page.evaluate(async () => {
    const R = window.__readin;
    const db = await new Promise((res) => {
      const r = indexedDB.open('readin');
      r.onsuccess = () => res(r.result);
    });
    const all = (name) =>
      new Promise((res) => {
        const q = db.transaction(name).objectStore(name).getAll();
        q.onsuccess = () => res(q.result);
      });
    const notes = await all('notes');
    const books = await all('books');
    const slim = (n) => ({ id: n.id, bookId: n.bookId, block: n.block, side: n.side, start: n.start, end: n.end, text: n.text, color: n.color, comment: n.comment || '', createdAt: n.createdAt, updatedAt: n.updatedAt });
    const sort = (a, b) => a.block - b.block || a.start - b.start || a.createdAt - b.createdAt;
    return {
      notes: notes.map(slim).sort(sort),
      books: books.map((b) => ({ id: b.id, title: b.title, fingerprint: b.fingerprint || '', blockCount: b.blockCount, tombstones: (b.tombstones || []).map((t) => ({ text: t.text, deletedAt: t.deletedAt })) })),
      mine: R.S.meta ? R.S.notes.map(slim).sort(sort) : null,
      meta: R.S.meta ? { id: R.S.meta.id, title: R.S.meta.title, fingerprint: R.S.meta.fingerprint || '', tombstones: (R.S.meta.tombstones || []).length } : null,
      marks: [...document.querySelectorAll('#content mark.hl')].map((m) => ({ text: m.textContent, cls: m.className })),
      annos: [...document.querySelectorAll('#content .anno-item')].map((m) => m.textContent),
      listed: document.querySelectorAll('#noteList .note-item').length,
      inReader: !document.querySelector('#reader').classList.contains('hidden'),
    };
  });

const notesOf = (st, bookId) => st.notes.filter((n) => n.bookId === bookId);
const keyOf = (n) => `${n.block}|${n.side}|${n.start}|${n.end}|${n.text}`;
const sameNote = (a, b) => keyOf(a) === keyOf(b) && a.color === b.color && (a.comment || '') === (b.comment || '');

const toastText = (page) => page.evaluate(() => document.querySelector('#toast').textContent);
/** 记下每一条 toast（进度提示一闪而过，最后只剩汇总那句） */
const watchToasts = (page) =>
  page.evaluate(() => {
    window.__toasts = [];
    const el = document.querySelector('#toast');
    new MutationObserver(() => window.__toasts.push(el.textContent)).observe(el, { childList: true, characterData: true, subtree: true });
  });
const toasts = (page) => page.evaluate(() => window.__toasts || []);
const hidden = (page, sel) => page.evaluate((s) => document.querySelector(s).classList.contains('hidden'), sel);
const waitSync = (page) =>
  page
    .waitForFunction(
      () => /同步完成|同步没全成功|同步失败|书架上没有书|正在同步…/.test(document.querySelector('#toast').textContent) && !window.__readin.sync.isSyncing(),
      null,
      { timeout: 90000 },
    )
    .catch(() => {});
const openNotesTab = async (page) => {
  await page.click('#btnToc');
  await page.waitForSelector('#toc:not(.hidden)');
  await page.click('#drawerTabs button[data-tab=notes]');
  await page.waitForSelector('#noteTools:not(.hidden)');
};
const syncFromDrawer = async (page) => {
  await page.click('#btnSyncNotes');
  await waitSync(page);
};
const toShelf = async (page) => {
  // 返回键一层一层退：弹层 → 气泡 → 抽屉 → 书架
  for (let i = 0; i < 8; i++) {
    const onShelf = await page.evaluate(() => !document.querySelector('#shelf').classList.contains('hidden'));
    if (onShelf) break;
    await page.evaluate(() => window.appBack());
    await page.waitForTimeout(150);
  }
  await page.waitForSelector('#shelf:not(.hidden)');
};
const openBook = async (page, id) => {
  await page.evaluate((id) => window.__readin.openBook(id), id);
  await page.waitForSelector('#reader:not(.hidden)');
  await page.waitForSelector('#content .blk');
  await page.waitForTimeout(300);
};
const fillSyncDlg = async (page, { repo = 'me/notes', token = TOKEN } = {}) => {
  await page.fill('#syncRepo', repo);
  await page.fill('#syncApi', ghBase);
  await page.fill('#syncToken', token);
};
const noteText = (page) => page.evaluate(() => document.querySelector('#syncNote').textContent);

// ================================================================ A 设备：建批注
const { ctx: ctxA, page: A } = await newDevice('A');
await openByUrl(A);
const idA = await A.evaluate(() => window.__readin.S.meta.id);
const zhA = (await listBlocks(A, 'zh')).filter((b) => b.len >= 60);
const enA = (await listBlocks(A, 'en')).filter((b) => b.len >= 60);
ok('样本里有足够长的中英文块', zhA.length >= 3 && enA.length >= 1, JSON.stringify({ zh: zhA.length, en: enA.length }));

const r1 = await pickLen(A, { n: zhA[0].n, side: 'zh' }, [8]);
const r2 = r1 && (await pickLen(A, { n: zhA[0].n, side: 'zh', avoid: [[r1.start, r1.end]] }, [8]));
const r3 = zhA[1] && (await pickLen(A, { n: zhA[1].n, side: 'zh' }, [10]));
const r4 = enA[0] && (await pickLen(A, { n: enA[0].n, side: 'en' }, [12]));
ok('挑到了四段可以高亮的文字', !!(r1 && r2 && r3 && r4), JSON.stringify([r1, r2, r3, r4]));
const s1 = r1 && (await addNoteOn(A, r1, { color: 'g' }));
const s2 = r2 && (await addNoteOn(A, r2, { color: 'p' }));
const s3 = r3 && (await addNoteOn(A, r3, { comment: '这一段讲的是训练负荷，注意别练过头。' }));
const s4 = r4 && (await addNoteOn(A, r4, { comment: 'English side comment, with a comma.' }));
ok('A 上建了 4 条批注', !!(s1 && s2 && s3 && s4) && (await readState(A)).notes.length === 4);

// ================================================================ 没配置：点同步开弹层
await toShelf(A);
await A.click('#btnSync');
await A.waitForSelector('#syncDlg:not(.hidden)');
ok('没配置时点同步会开配置弹层', true);
await A.keyboard.press('Escape');
ok('书架上 Esc 关得掉弹层', await hidden(A, '#syncDlg'));
await A.click('#btnSync');
await A.waitForSelector('#syncDlg:not(.hidden)');
ok('安卓返回键也关得掉', (await A.evaluate(() => window.appBack())) === true && (await hidden(A, '#syncDlg')));

await A.click('#btnSync');
await A.waitForSelector('#syncDlg:not(.hidden)');
await A.fill('#syncRepo', '这不是仓库');
await A.click('#syncDlg [data-act=save]');
ok('仓库写错：只提示、不关弹层', (await noteText(A)).includes('owner/repo') && !(await hidden(A, '#syncDlg')), await noteText(A));
await A.fill('#syncRepo', 'me/notes');
await A.fill('#syncToken', '');
await A.click('#syncDlg [data-act=save]');
ok('没填 Token：只提示', (await noteText(A)).includes('Token') && !(await hidden(A, '#syncDlg')), await noteText(A));
await fillSyncDlg(A, { token: 'bad-token' });
await A.click('#syncDlg [data-act=test]');
await A.waitForFunction(() => /Token/.test(document.querySelector('#syncNote').textContent), null, { timeout: 20000 }).catch(() => {});
ok('测试连接：Token 不对有提示', (await noteText(A)).includes('Token 无效'), await noteText(A));
await fillSyncDlg(A);
await A.click('#syncDlg [data-act=test]');
await A.waitForFunction(() => /连上了/.test(document.querySelector('#syncNote').textContent), null, { timeout: 20000 }).catch(() => {});
ok('测试连接：成功并报出仓库和文件数', (await noteText(A)).includes('连上了 me/notes') && (await noteText(A)).includes('0 份批注文件'), await noteText(A));
await A.click('#syncDlg [data-act=save]');
const savedCfg = await A.evaluate(() => JSON.parse(localStorage.getItem('readin.settings') || '{}').sync);
ok('保存后弹层关掉、配置存进本机', (await hidden(A, '#syncDlg')) && savedCfg.owner === 'me' && savedCfg.repo === 'notes' && savedCfg.prefix === 'readin-notes' && savedCfg.token === TOKEN, JSON.stringify(savedCfg));

// ================================================================ A 首次推送（仓库还是空的）
await ctl({ op: 'faults', value: { emptyRepo: true } });
await A.click('#btnSync');
await waitSync(A);
await ctl({ op: 'faults', value: { emptyRepo: false } });
let gs1 = await ghStats();
ok('空仓库：带 branch 写不进去，去掉 branch 再试一次就成了', gs1.puts === 2 && gs1.writes === 1 && gs1.files.length === 1, JSON.stringify({ puts: gs1.puts, writes: gs1.writes, files: gs1.files }));
const book1Path = gs1.files[0];
ok('文件名只用指纹：readin-notes/books/<指纹>.json', /^readin-notes\/books\/fnv1a32-[0-9a-f]{8}\.json$/.test(book1Path), book1Path);
const stA0 = await readState(A);
const fpA = stA0.books.find((b) => b.id === idA).fingerprint;
const doc1 = JSON.parse(gs1.contents[book1Path]);
ok(
  '推上去的文件里是 A 的 4 条批注，带指纹',
  doc1.format === 'readin-notes' && doc1.version === 1 && doc1.notes.length === 4 && doc1.book.fingerprint === fpA && !('deleted' in doc1),
  JSON.stringify({ n: doc1.notes.length, fp: doc1.book.fingerprint }),
);
ok('提示里说了推上 1 本', (await toastText(A)).includes('推上 1 本'), await toastText(A));
await A.screenshot({ path: path.join(shotDir, 'A-shelf-synced.png') });

// ================================================================ B 设备：全新设备，保存并同步
const { ctx: ctxB, page: B } = await newDevice('B');
await openByUrl(B);
const idB = await B.evaluate(() => window.__readin.S.meta.id);
await watchToasts(B);
// 假装 B 的解析器版本和 A 不一样（指纹对不上）：只能靠书名认，认上了就得把远端那份指纹收下来
await B.evaluate(async (fp) => {
  const R = window.__readin;
  R.S.meta.fingerprint = fp;
  const db = await new Promise((res) => {
    const r = indexedDB.open('readin');
    r.onsuccess = () => res(r.result);
  });
  await new Promise((res, rej) => {
    const t = db.transaction('books', 'readwrite');
    t.objectStore('books').put(R.S.meta);
    t.oncomplete = res;
    t.onerror = rej;
  });
}, 'fnv1a32:00000000');
await openNotesTab(B);
await B.click('#btnSyncNotes');
await B.waitForSelector('#syncDlg:not(.hidden)');
ok('阅读器里点同步、没配置也会开弹层', true);
await fillSyncDlg(B, { repo: 'https://github.com/me/notes.git' }); // 网址也认
await B.click('#syncDlg [data-act=sync]');
await waitSync(B);
const stB1 = await readState(B);
ok('B 拉下来 4 条，位置逐条一致', stB1.mine && stB1.mine.length === 4 && stA0.notes.every((a) => stB1.mine.some((b) => sameNote(a, b))), JSON.stringify(stB1.mine && stB1.mine.map(keyOf)));
ok('B 用的是自己的新 id', stB1.mine.every((b) => !stA0.notes.some((a) => a.id === b.id)));
ok('界面上的高亮和评论都画出来了', stB1.marks.length === 4 && stB1.annos.length === 2 && stB1.listed === 4, JSON.stringify({ marks: stB1.marks.length, annos: stB1.annos.length, listed: stB1.listed }));
ok('提示里说了拉下 4 条', (await toastText(B)).includes('拉下 4 条'), await toastText(B));
ok('指纹对不上时按书名认上了，并且把远端那份指纹收了下来', (await toastText(B)).includes('按书名认上了') && stB1.meta.fingerprint === fpA, JSON.stringify({ toast: await toastText(B), fp: stB1.meta.fingerprint, fpA }));
ok('B 拉下来之后没有多推一次，远端也没多出一份文件', (await ghStats()).writes === 1 && (await ghStats()).files.length === 1);
await B.screenshot({ path: path.join(shotDir, 'B-pulled.png') });

// ================================================================ 重复同步：零 PUT
await openBook(A, idA);
await openNotesTab(A);
await syncFromDrawer(A);
await syncFromDrawer(B);
const gs2 = await ghStats();
ok('重复同步不产生任何提交', gs2.puts === gs1.puts && gs2.writes === gs1.writes, JSON.stringify({ puts: gs2.puts, writes: gs2.writes }));
ok('提示里说没有变化', (await toastText(A)).includes('没有变化') && (await toastText(B)).includes('没有变化'), `${await toastText(A)} / ${await toastText(B)}`);

// ================================================================ A 改评论 → B 同步后更新（id 不变）
const beforeB = (await readState(B)).mine;
const targetB = beforeB.find((n) => n.text === r2.text);
await editComment(A, (await readState(A)).mine.find((n) => n.text === r2.text).id, 'A 后来改的评论');
await syncFromDrawer(A);
const gs3 = await ghStats();
ok('A 改了评论：推了一次', gs3.writes === gs2.writes + 1, JSON.stringify({ writes: gs3.writes }));
await syncFromDrawer(B);
const afterB = (await readState(B)).mine;
const updB = afterB.find((n) => n.text === r2.text);
ok('B 同步后评论更新了', !!updB && updB.comment === 'A 后来改的评论', JSON.stringify(updB));
ok('B 那条的 id 没变（改的是本机那一条）', !!updB && updB.id === targetB.id && afterB.length === beforeB.length);
ok('B 没多推', (await ghStats()).writes === gs3.writes);

// ================================================================ B 改色 → A 同步后更新，远端不重复
await recolor(B, afterB.find((n) => n.text === r1.text).id, 'b');
await syncFromDrawer(B);
await syncFromDrawer(A);
const stA2 = await readState(A);
ok('A 同步后颜色跟着变', stA2.mine.find((n) => n.text === r1.text).color === 'b', JSON.stringify(stA2.mine.map((n) => n.color)));
const gs4 = await ghStats();
ok('远端还是 4 条，没有重复', JSON.parse(gs4.contents[book1Path]).notes.length === 4 && gs4.writes === gs3.writes + 1, JSON.stringify({ writes: gs4.writes }));

// ================================================================ A 删除 → B 同步后也删，墓碑进 meta
const delId = stA2.mine.find((n) => n.text === r4.text).id;
await removeNote(A, delId);
await syncFromDrawer(A);
const gs5 = await ghStats();
const doc5 = JSON.parse(gs5.contents[book1Path]);
ok('A 删除后推上去：文件里带 1 条删除记录', !!doc5.deleted && doc5.deleted.length === 1 && doc5.deleted[0].text === r4.text && doc5.notes.length === 3, JSON.stringify(doc5.deleted));
ok('A 的 meta 里留着墓碑', (await readState(A)).meta.tombstones === 1);
await syncFromDrawer(B);
const stB5 = await readState(B);
ok('B 同步后同一条也没了', stB5.mine.length === 3 && !stB5.mine.some((n) => n.text === r4.text) && stB5.marks.length === 3, JSON.stringify(stB5.mine.map(keyOf)));
ok('B 的 meta 里也留着墓碑', stB5.meta.tombstones === 1);
ok('B 没有多推', (await ghStats()).writes === gs5.writes);

// ================================================================ B 重新高亮同一段 → 复活
await addNoteOn(B, r4, { color: 'y' });
await syncFromDrawer(B);
await syncFromDrawer(A);
const stA6 = await readState(A);
const stB6 = await readState(B);
ok('删除之后重新高亮的那条活下来（编辑比删除新）', stA6.mine.length === 4 && stB6.mine.length === 4 && stA6.mine.some((n) => n.text === r4.text) && stB6.mine.some((n) => n.text === r4.text));
ok('A 的墓碑还在（没被复活的那条顶掉）', stA6.meta.tombstones === 1);

// ================================================================ 409：另一台设备抢先推了，重试后收敛
const rX = zhA[2] ? await pickLen(A, { n: zhA[2].n, side: 'zh' }, [8]) : null;
const rB = r3 && (await pickLen(B, { n: zhA[1].n, side: 'zh', avoid: [[r3.start, r3.end]] }, [8]));
ok('挑到了两段新的：一条给「第三台设备」，一条给 B', !!rX && !!rB, JSON.stringify({ rX, rB }));
await ctl({
  op: 'race',
  note: { srcId: 'x1', block: rX.block, side: rX.side, start: rX.start, end: rX.end, text: rX.text, pre: '', post: '', color: 'p', comment: 'X 设备加的', createdAt: Date.now(), updatedAt: Date.now() },
});
const gsBefore = await ghStats();
await addNoteOn(B, rB, { color: 'g' });
await syncFromDrawer(B);
const gs6 = await ghStats();
const doc6 = JSON.parse(gs6.contents[book1Path]);
ok('409 之后重试：远端两条都在（自己的 + 别人抢先推的）', gs6.puts === gsBefore.puts + 2 && gs6.writes === gsBefore.writes + 1 && doc6.notes.length === 6, JSON.stringify({ puts: gs6.puts, writes: gs6.writes, n: doc6.notes.length }));
const stB7 = await readState(B);
ok('B 自己也拿到了 X 那条', stB7.mine.length === 6 && stB7.mine.some((n) => n.comment === 'X 设备加的'), JSON.stringify(stB7.mine.map((n) => n.comment)));
await syncFromDrawer(A);
const stA7 = await readState(A);
ok('A 同步后也收敛到 6 条，没有再推', stA7.mine.length === 6 && (await ghStats()).writes === gs6.writes, JSON.stringify(stA7.mine.map((n) => n.comment)));

// ================================================================ 401：只提示，本地不变
await ctl({ op: 'faults', value: { auth: true } });
const gsBefore401 = await ghStats();
await syncFromDrawer(A);
ok('Token 失效：提示里说 Token', (await toastText(A)).includes('同步失败') && (await toastText(A)).includes('Token'), await toastText(A));
ok('401 之后本地批注没动、远端也没动', (await readState(A)).mine.length === 6 && (await ghStats()).writes === gsBefore401.writes);
await ctl({ op: 'faults', value: { auth: false } });

// ================================================================ emoji / 中文 / 孤立代理项原样往返
const WEIRD = '中文 😀 表情 \uD800 尾巴';
const weirdText = stA7.mine[0].text;
await editComment(A, stA7.mine[0].id, WEIRD, true);
ok('A 本机存下的评论原样带着孤立代理项', (await readState(A)).mine.find((n) => n.text === weirdText).comment === WEIRD);
await syncFromDrawer(A);
await syncFromDrawer(B);
const stB8 = await readState(B);
const weirdB = stB8.mine.find((n) => n.text === weirdText);
ok('emoji + 中文 + 孤立代理项原样到 B', !!weirdB && weirdB.comment === WEIRD, JSON.stringify(weirdB && weirdB.comment));
ok('没有变成问号或替换字符', !!weirdB && !/[?�]/.test(weirdB.comment));

// ================================================================ 两本书：没批注的那本不建文件
await openByUrl(A, '__pdf2__', 'mono-zh.pdf');
const idA2 = await A.evaluate(() => window.__readin.S.meta.id);
await watchToasts(A);
ok('A 上多了一本单语书', idA2 !== idA && (await readState(A)).books.length === 2);
await toShelf(A);
const gsBefore2 = await ghStats();
await A.click('#btnSync');
await waitSync(A);
const gs7 = await ghStats();
ok('没批注的书不建远端文件', gs7.files.length === 1 && gs7.writes === gsBefore2.writes, JSON.stringify({ files: gs7.files, writes: gs7.writes }));
const prog = await toasts(A);
ok('书架同步把两本都走了一遍', prog.some((t) => /正在同步 1\/2/.test(t)) && prog.some((t) => /正在同步 2\/2/.test(t)), JSON.stringify(prog));

await openBook(A, idA2);
const rM = await pickAny(A, {});
ok('给第二本书挑到一段', !!rM, JSON.stringify(rM));
await addNoteOn(A, rM, { color: 'b' });
await toShelf(A);
await A.click('#btnSync');
await waitSync(A);
const gs8 = await ghStats();
ok('第二本书有批注之后就建了自己的文件', gs8.files.length === 2 && gs8.files.every((f) => /^readin-notes\/books\/fnv1a32-[0-9a-f]{8}\.json$/.test(f)), JSON.stringify(gs8.files));

// ================================================================ 远端有本机没有的书
await toShelf(B);
await B.click('#btnSync');
await waitSync(B);
const gs9 = await ghStats();
ok('B 没有第二本书：只提示，不建书、不动文件', (await toastText(B)).includes('远端还有 1 本') && gs9.writes === gs8.writes && (await readState(B)).books.length === 1, await toastText(B));
await openBook(B, idB);

// ================================================================ 连点两次只同步一次；同步期间写入口被锁
await openBook(A, idA);
await openNotesTab(A);
const rA2 = r1 && r2 && (await pickLen(A, { n: zhA[0].n, side: 'zh', avoid: [[r1.start, r1.end], [r2.start, r2.end]] }, [8]));
ok('再给 A 挑一段还没批注的', !!rA2, JSON.stringify(rA2));
await addNoteOn(A, rA2, { color: 'p' });
const gsBeforeSlow = await ghStats();
await ctl({ op: 'faults', value: { slowPut: 1500 } });
const dbl = await A.evaluate(() => {
  const R = window.__readin;
  R.syncAll();
  R.syncAll();
  const before = R.S.notes.length;
  R.addNote({ block: 0, side: 'zh', start: 0, end: 2, text: '锁' }, 'y', false);
  const afterAdd = R.S.notes.length;
  const t0 = R.S.notes.find((x) => x.color !== 'g') || R.S.notes[0];
  const c0 = t0.color;
  R.setNoteColor(t0, 'g');
  const color = t0.color;
  R.removeNote(R.S.notes[0]);
  const afterDel = R.S.notes.length;
  R.openNoteDlg(R.S.notes[0]);
  document.querySelector('#noteDlgText').value = '同步期间打的字';
  R.saveNoteDlg();
  return {
    syncing: R.sync.isSyncing(),
    before,
    afterAdd,
    afterDel,
    color,
    c0,
    toast: document.querySelector('#toast').textContent,
    dlgOpen: !document.querySelector('#noteDlg').classList.contains('hidden'),
    comment: R.S.notes[0].comment,
  };
});
ok('连点两次只同步一次', dbl.syncing === true);
ok('同步期间不能新建 / 删除高亮', dbl.afterAdd === dbl.before && dbl.afterDel === dbl.before, JSON.stringify(dbl));
ok('同步期间不能改色', dbl.color === dbl.c0, JSON.stringify({ c0: dbl.c0, color: dbl.color }));
ok('同步期间存不了评论，但弹层不关（不丢用户打的字）', dbl.dlgOpen === true && dbl.comment !== '同步期间打的字' && /正在同步/.test(dbl.toast), JSON.stringify(dbl));
await A.click('#noteDlg [data-act=cancel]');
await waitSync(A);
await ctl({ op: 'faults', value: { slowPut: 0 } });
const gs10 = await ghStats();
ok('慢同步只写了一次', gs10.writes === gsBeforeSlow.writes + 1, JSON.stringify({ writes: gs10.writes, before: gsBeforeSlow.writes }));

// ================================================================ 分支不存在：提示，不写到默认分支去
await ctl({ op: 'faults', value: { noBranch: true } });
const gsBeforeBr = await ghStats();
await syncFromDrawer(A);
const tBr = await toastText(A);
ok('分支不存在：提示里说了分支', /分支/.test(tBr) && (await readState(A)).mine.length === (await readState(A)).notes.filter((n) => n.bookId === idA).length, tBr);
ok('分支不存在时一个文件都没写', (await ghStats()).writes === gsBeforeBr.writes);
await ctl({ op: 'faults', value: { noBranch: false } });

// ================================================================ 远端文件读不懂：绝不覆盖
const gsBeforeBad = await ghStats();
await ctl({ op: 'put', path: book1Path, text: '这不是 JSON' });
await syncFromDrawer(A);
const tBad = await toastText(A);
const gs11 = await ghStats();
ok('远端文件读不懂：跳过这一本并说明原因', /跳过/.test(tBad) && /读不懂/.test(tBad), tBad);
ok('读不懂的文件原样留着，本机批注没动', gs11.contents[book1Path] === '这不是 JSON' && gs11.writes === gsBeforeBad.writes && (await readState(A)).mine.length > 0);

console.log(`预期的网络错误（401 / 404 / 409 / 422）: ${expected.length} 条`);
console.log('errors:', unexpected.length ? unexpected.slice(0, 12).join('\n') : 'none');
await ctxA.close();
await ctxB.close();
await browser.close();
server.close();
gh.close();
