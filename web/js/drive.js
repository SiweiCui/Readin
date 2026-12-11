// Google Drive：书库（原 PDF）的上传 / 下载 / 列举 / 删除。
//
// 目录结构刻意做得很浅：Drive 里一个 Readin/ 文件夹，每本书就是一份 PDF，书的信息
// （标题、页数、解析器版本…）塞在文件的 description 里。这样用户自己的 Drive 里看到的
// 是能认出来的 PDF，而不是一堆看不懂的 sidecar；应用靠 appProperties 里的
// readinHash 认书，标题改了也不影响。
//
// 权限只有 drive.file：应用只能看见它自己创建的文件。同一份 client ID 在所有设备上
// 用，手机和电脑才能看到同一个 Readin/。
import { refreshAccessToken } from './driveauth.js';
import { sha256Hex } from './hash.js';

export class DriveError extends Error {
  constructor(kind, message, status) {
    super(message);
    this.name = 'DriveError';
    this.kind = kind; // auth | network | quota | api | verify
    this.status = status || 0;
  }
}

const FOLDER_NAME = 'Readin';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
// 分块上传：Google 要求除最后一块外都是 256 KiB 的整数倍
const CHUNK = 8 * 1024 * 1024;
const MAX_PAGES = 50;

function base(cfg) {
  return String(cfg.apiBase || 'https://www.googleapis.com').replace(/\/+$/, '');
}

function errKind(status, reason, msg) {
  if (status === 401) return 'auth';
  if (status === 429) return 'quota';
  if (status === 403 && /quota|rateLimit|dailyLimit|storageQuota/i.test(`${reason} ${msg}`)) return 'quota';
  return 'api';
}

async function readError(r) {
  let j = {};
  try {
    j = await r.json();
  } catch (e) {
    /* 有些错误页不是 JSON */
  }
  const e = (j && j.error) || {};
  const reason = e.errors && e.errors[0] ? e.errors[0].reason || '' : '';
  const msg = e.message || `Google Drive 返回 ${r.status}`;
  return new DriveError(errKind(r.status, reason, msg), msg, r.status);
}

/** 带 Bearer token 的请求；token 过期时刷新一次再重试 */
async function call(ctx, url, opts = {}) {
  const abs = /^https?:\/\//i.test(url) ? url : base(ctx.cfg) + url;
  const token = await refreshAccessToken(ctx.cfg, ctx.save);
  const headers = new Headers(opts.headers || {});
  headers.set('Authorization', 'Bearer ' + token);
  let r;
  try {
    r = await fetch(abs, { ...opts, headers });
  } catch (e) {
    throw new DriveError('network', '连不上 Google Drive：' + (e && e.message ? e.message : e));
  }
  if (r.status === 401 && !opts._retried) {
    // access_token 可能被撤销 / 提前过期：清掉缓存，用 refresh_token 再换一次
    ctx.cfg.accessToken = '';
    ctx.cfg.expiresAt = 0;
    return call(ctx, url, { ...opts, _retried: true });
  }
  if (!r.ok) throw await readError(r);
  return r;
}

function filesUrl(cfg, params) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  return `${base(cfg)}/drive/v3/files?${p.toString()}`;
}

async function ensureFolder(ctx) {
  if (ctx.cfg.folderId) return ctx.cfg.folderId;
  const q = `name = '${FOLDER_NAME}' and mimeType = '${FOLDER_MIME}' and trashed = false and 'root' in parents`;
  const r = await call(ctx, filesUrl(ctx.cfg, { q, spaces: 'drive', fields: 'files(id,name)', pageSize: 10 }));
  const d = await r.json().catch(() => ({}));
  const hit = (d.files || [])[0];
  if (hit && hit.id) {
    ctx.cfg.folderId = hit.id;
    if (ctx.save) ctx.save({ folderId: hit.id });
    return hit.id;
  }
  const cr = await call(ctx, `${base(ctx.cfg)}/drive/v3/files?fields=id,name`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ name: FOLDER_NAME, mimeType: FOLDER_MIME, parents: ['root'] }),
  });
  const made = await cr.json().catch(() => ({}));
  if (!made.id) throw new DriveError('api', '建不了 Google Drive 里的 Readin 文件夹');
  ctx.cfg.folderId = made.id;
  if (ctx.save) ctx.save({ folderId: made.id });
  return made.id;
}

function parseItem(f) {
  let desc = {};
  try {
    desc = JSON.parse(f.description || '{}');
  } catch (e) {
    /* 用户手改过 description 也不能让整个书架打不开 */
  }
  const props = f.appProperties || {};
  return {
    fileId: f.id,
    name: f.name || '',
    size: Number(f.size) || 0,
    modifiedAt: Date.parse(f.modifiedTime) || 0,
    hash: props.readinHash || desc.hash || '',
    title: desc.title || String(f.name || '').replace(/\.pdf$/i, '') || '未命名',
    kind: desc.kind || 'auto',
    pages: Number(desc.pages) || 0,
    parserVersion: Number(desc.parserVersion) || Number(props.readinParser) || 0,
    addedAt: Number(desc.addedAt) || Date.parse(f.modifiedTime) || 0,
    description: desc,
  };
}

/** 列出 Readin/ 里的所有书，按更新时间倒序 */
export async function listBooks(ctx) {
  const folderId = await ensureFolder(ctx);
  const q = `'${folderId}' in parents and trashed = false and appProperties has {key='readinType' and value='book'}`;
  const out = [];
  let pageToken = '';
  for (let i = 0; i < MAX_PAGES; i++) {
    const r = await call(
      ctx,
      filesUrl(ctx.cfg, {
        q,
        spaces: 'drive',
        fields: 'nextPageToken,files(id,name,size,modifiedTime,description,appProperties)',
        pageSize: 1000,
        pageToken,
      }),
    );
    const d = await r.json().catch(() => ({}));
    for (const f of d.files || []) out.push(parseItem(f));
    pageToken = d.nextPageToken || '';
    if (!pageToken) break;
  }
  return out.sort((a, b) => b.modifiedAt - a.modifiedAt || a.title.localeCompare(b.title));
}

/** 按原 PDF 的 sha256 找远端那本书（标题、文件名变了也认得出） */
export async function findBook(ctx, hash) {
  if (!hash) return null;
  const q = `appProperties has {key='readinHash' and value='${hash}'} and trashed = false`;
  const r = await call(ctx, filesUrl(ctx.cfg, { q, spaces: 'drive', fields: 'files(id,name,size,modifiedTime,description,appProperties)', pageSize: 10 }));
  const d = await r.json().catch(() => ({}));
  const f = (d.files || [])[0];
  return f ? parseItem(f) : null;
}

function safeName(title) {
  const s = String(title || 'book')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return (s || 'book') + '.pdf';
}

async function putChunk(session, bytes, start, end, total) {
  try {
    return await fetch(session, {
      method: 'PUT',
      headers: {
        // 分块的大小固定是 256 KiB 的倍数，浏览器自己算 Content-Length
        'Content-Range': `bytes ${start}-${end - 1}/${total}`,
      },
      body: bytes.subarray(start, end),
    });
  } catch (e) {
    return null;
  }
}

/** 分块传输出错后问服务器收到哪儿了：返回已确认的字节数，读不到 Range 就返回 0 */
async function ackOffset(session, total) {
  let r;
  try {
    r = await fetch(session, { method: 'PUT', headers: { 'Content-Range': `bytes */${total}` } });
  } catch (e) {
    return 0;
  }
  if (r.status === 200 || r.status === 201) return { done: true, res: r };
  if (r.status === 308) {
    const range = r.headers.get('Range') || r.headers.get('range');
    const m = range && /bytes=0-(\d+)/.exec(range);
    return { done: false, ack: m ? Number(m[1]) + 1 : 0 };
  }
  return { done: false, ack: 0 };
}

function bookMeta(book, hash, size) {
  return {
    format: 'readin-book',
    version: 1,
    hash,
    title: String(book.title == null ? '' : book.title).replace(/\s+/g, ' ').trim().slice(0, 300) || '未命名',
    kind: book.kind || 'auto',
    pages: Number(book.pages) || 0,
    stats: book.stats || {},
    parserVersion: Number(book.parserVersion) || 0,
    size,
    addedAt: Number(book.addedAt) || Date.now(),
  };
}

/**
 * 上传一本原 PDF。已经有了（同一个 sha256）就直接返回远端那条，不重复占空间。
 * onProgress(sent, total) 用来画进度条。
 */
export async function uploadBook(ctx, book, onProgress) {
  const bytes = book.bytes;
  const total = bytes && bytes.length;
  if (!total) throw new DriveError('api', '原 PDF 是空的');
  const hash = book.hash || (await sha256Hex(bytes));
  const existing = await findBook(ctx, hash);
  if (existing) return { ...existing, existing: true };
  const folderId = await ensureFolder(ctx);
  const meta = bookMeta(book, hash, total);
  const parserVersion = meta.parserVersion;
  const init = await call(ctx, `${base(ctx.cfg)}/upload/drive/v3/files?uploadType=resumable&fields=id,name,size,modifiedTime,description,appProperties`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({
      name: safeName(book.title),
      parents: [folderId],
      mimeType: 'application/pdf',
      description: JSON.stringify(meta),
      appProperties: { readinType: 'book', readinHash: hash, readinParser: String(parserVersion) },
    }),
  });
  const session = init.headers.get('Location') || init.headers.get('location');
  if (!session) throw new DriveError('api', 'Google 没有返回上传地址，换个网络再试');

  let off = 0;
  let retries = 0;
  while (off < total) {
    const end = Math.min(off + CHUNK, total);
    let r = await putChunk(session, bytes, off, end, total);
    if (r && (r.status === 200 || r.status === 201)) {
      if (onProgress) onProgress(total, total);
      const d = await r.json().catch(() => ({}));
      return {
        fileId: d.id || '',
        name: d.name || safeName(book.title),
        size: Number(d.size) || total,
        modifiedAt: Date.parse(d.modifiedTime) || Date.now(),
        hash,
        title: meta.title,
        kind: meta.kind,
        pages: meta.pages,
        parserVersion,
        description: meta,
      };
    }
    if (r && r.status === 308) {
      off = end;
      if (onProgress) onProgress(off, total);
      retries = 0;
      continue;
    }
    if (r && r.status >= 400 && r.status < 500) {
      let d = {};
      try {
        d = await r.json();
      } catch (e) {
        /* 空 body */
      }
      const msg = (d.error && d.error.message) || `上传失败（${r.status}）`;
      throw new DriveError(errKind(r.status, '', msg), msg, r.status);
    }
    // 网络断了 / 5xx：问一下服务器已经收到多少，从那儿接着传
    if (++retries > 4) throw new DriveError('network', '上传中断了，网络恢复后再试一次');
    await new Promise((res) => setTimeout(res, 400 * retries));
    const ack = await ackOffset(session, total);
    if (ack && ack.done) {
      const d = await ack.res.json().catch(() => ({}));
      return {
        fileId: d.id || '',
        name: d.name || safeName(book.title),
        size: Number(d.size) || total,
        modifiedAt: Date.parse(d.modifiedTime) || Date.now(),
        hash,
        title: meta.title,
        kind: meta.kind,
        pages: meta.pages,
        parserVersion,
        description: meta,
      };
    }
    off = ack ? ack.ack : 0;
    if (onProgress) onProgress(off, total);
  }
  throw new DriveError('network', '上传没有完成，再试一次');
}

/**
 * 只改云端文件的显示名和 description 里的书名；PDF 内容和 appProperties（认书指纹）不动。
 * item 只要 fileId 即可，其余字段用本机 meta 补。
 */
export async function renameBook(ctx, item, book) {
  const id = String((item && item.fileId) || '');
  if (!id) throw new DriveError('validation', '不知道这本书的云端文件 ID，改不了书名');
  const hash = String(book.hash || item.hash || '').toLowerCase();
  const meta = bookMeta(book, hash, Number(book.size) || Number(item.size) || 0);
  const fields = 'id,name,size,modifiedTime,description,appProperties';
  const r = await call(ctx, `${base(ctx.cfg)}/drive/v3/files/${encodeURIComponent(id)}?fields=${encodeURIComponent(fields)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ name: safeName(meta.title), description: JSON.stringify(meta) }),
  });
  const d = await r.json().catch(() => ({}));
  return {
    ...item,
    name: d.name || safeName(meta.title),
    title: meta.title,
    description: meta,
    modifiedAt: Date.parse(d.modifiedTime) || item.modifiedAt || Date.now(),
  };
}

/** 下载一本原 PDF，分块 Range 取，边下边校验 sha256 */
export async function downloadBook(ctx, item, onProgress) {
  const id = item.fileId;
  let size = Number(item.size) || 0;
  if (!size) {
    const mr = await call(ctx, `${base(ctx.cfg)}/drive/v3/files/${encodeURIComponent(id)}?fields=id,size`);
    const md = await mr.json().catch(() => ({}));
    size = Number(md.size) || 0;
  }
  if (!size) throw new DriveError('api', '远端文件没有大小，下载不了');
  const out = new Uint8Array(size);
  let off = 0;
  while (off < size) {
    const end = Math.min(off + CHUNK, size) - 1;
    const token = await refreshAccessToken(ctx.cfg, ctx.save);
    let r;
    try {
      r = await fetch(`${base(ctx.cfg)}/drive/v3/files/${encodeURIComponent(id)}?alt=media`, {
        headers: { Authorization: 'Bearer ' + token, Range: `bytes=${off}-${end}` },
      });
    } catch (e) {
      throw new DriveError('network', '下载中断了：' + (e && e.message ? e.message : e));
    }
    if (r.status !== 206 && r.status !== 200) throw await readError(r);
    const buf = new Uint8Array(await r.arrayBuffer());
    if (!buf.length) throw new DriveError('api', '下载到的内容是空的');
    if (r.status === 200) {
      // 服务器忽略了 Range：整份都在这了
      if (buf.length !== size) {
        const full = new Uint8Array(buf.length);
        full.set(buf);
        off = buf.length;
        return finishDownload(full, item, onProgress, off);
      }
      out.set(buf);
      off = buf.length;
    } else {
      if (off + buf.length > size) throw new DriveError('api', '远端文件大小对不上');
      out.set(buf, off);
      off += buf.length;
    }
    if (onProgress) onProgress(off, size);
  }
  return finishDownload(out, item, onProgress, size);
}

async function finishDownload(bytes, item, onProgress, size) {
  if (onProgress) onProgress(size, size);
  const hash = await sha256Hex(bytes);
  if (item.hash && hash !== item.hash) throw new DriveError('verify', '下载校验失败：文件内容和云端记录不一致');
  return { bytes, hash, size: bytes.length };
}

/** 从云端删掉一本（连同它的原 PDF；description 不是单独的文件，不用管） */
export async function deleteBook(ctx, item) {
  try {
    await call(ctx, `${base(ctx.cfg)}/drive/v3/files/${encodeURIComponent(item.fileId)}`, { method: 'DELETE' });
  } catch (e) {
    if (e && e.status === 404) return;
    throw e;
  }
}

export async function testConnection(ctx) {
  const folderId = await ensureFolder(ctx);
  const books = await listBooks(ctx);
  return { folderId, count: books.length };
}

export function describeError(e) {
  if (!e) return '未知错误';
  if (e.kind === 'network') return e.message || '网络连不上';
  if (e.kind === 'auth') return e.message || '授权失效了，重新连接 Google Drive';
  if (e.kind === 'quota') return 'Google Drive 额度不够了：' + (e.message || '稍后再试');
  if (e.kind === 'verify') return e.message || '文件校验没通过';
  return e.message || String(e);
}