// GitHub 书库：把原 PDF 存进同步用的那个私仓。
//
// 目录结构和 Drive 版本不同，是因为 GitHub 没有「文件描述」这种东西：
//   <prefix>/library/<sha256>.pdf    原 PDF，路径只用指纹，改名不影响认书
//   <prefix>/library/<sha256>.json   书的标题 / 页数 / 解析器版本 / 大小
// 先传 PDF 再传说明文件；列表只认「两份都在」的书，避免看到半截上传。
//
// GitHub 单文件上限 100 MB，但 Contents API 要把整本书 base64 塞进一次 JSON 请求，
// 请求体会再大三分之一，手机内存也吃不消；这里卡在 50 MB，更大的书请用 Drive。
// 二进制走 Contents API；下载超过 1 MB 时 Contents API 只回 sha，需要再用 blob 接口取。
import * as gs from './gitsync.js';
import { sha256Hex } from './hash.js';

export const MAX_BYTES = 50 * 1024 * 1024;

function libraryDir(prefix) {
  return (gs.normalizePrefix(prefix) || 'readin-notes').replace(/\/+$/, '') + '/library';
}

function hashName(hash, ext) {
  const h = String(hash || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) throw new gs.GhError('validation', '文件指纹不对，不能放到 GitHub 书库');
  return h + ext;
}

export function pdfPath(prefix, hash) {
  return libraryDir(prefix) + '/' + hashName(hash, '.pdf');
}

export function metaPath(prefix, hash) {
  return libraryDir(prefix) + '/' + hashName(hash, '.json');
}

function cleanTitle(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, 300) || '未命名';
}

function makeItem(meta, pdf) {
  const title = String(meta.title || pdf.name.replace(/\.pdf$/i, '') || '未命名').slice(0, 300);
  return {
    backend: 'github',
    // 复用云书架的 fileId 字段当路由键；这里就是仓库里的路径
    fileId: pdf.path,
    path: pdf.path,
    name: title + '.pdf',
    size: Number(pdf.size) || Number(meta.size) || 0,
    modifiedAt: Number(meta.addedAt) || 0,
    addedAt: Number(meta.addedAt) || 0,
    hash: String(meta.hash || '').toLowerCase(),
    title,
    kind: meta.kind || 'auto',
    pages: Number(meta.pages) || 0,
    parserVersion: Number(meta.parserVersion) || 0,
  };
}

function metaFor(book, hash, size) {
  return {
    format: 'readin-book',
    version: 1,
    hash,
    title: cleanTitle(book.title),
    kind: book.kind || 'auto',
    pages: Number(book.pages) || 0,
    stats: book.stats || {},
    parserVersion: Number(book.parserVersion) || 0,
    size,
    addedAt: Number(book.addedAt) || Date.now(),
  };
}

async function readMeta(cfg, path) {
  const f = await gs.getFile(cfg, path);
  if (!f) return null;
  try {
    const meta = JSON.parse(f.text);
    if (meta && meta.format === 'readin-book' && /^[0-9a-f]{64}$/i.test(String(meta.hash || ''))) return meta;
  } catch (e) {
    /* 看不懂的说明文件当没有，不挡上传 */
  }
  return null;
}

/** 列出书库。只返回 PDF 和说明文件都存在的书，按上传时间倒序。 */
export async function listBooks(cfg) {
  // listDir 会把 404 当空目录；先确认仓库本身存在、Token 有效，别把配置错误显示成「没有书」
  await gs.getRepo(cfg);
  const dir = libraryDir(cfg.prefix);
  const entries = (await gs.listDir(cfg, dir)).filter((e) => e.type !== 'dir');
  const pdfs = new Map();
  for (const e of entries) if (/^[0-9a-f]{64}\.pdf$/i.test(e.name)) pdfs.set(e.name.slice(0, -4), e);
  const out = [];
  for (const e of entries) {
    if (!/^[0-9a-f]{64}\.json$/i.test(e.name)) continue;
    const pdf = pdfs.get(e.name.slice(0, -5));
    if (!pdf) continue;
    let meta;
    try {
      meta = await readMeta(cfg, e.path);
    } catch (err) {
      continue;
    }
    if (!meta) continue;
    out.push(makeItem(meta, pdf));
  }
  return out.sort((a, b) => b.addedAt - a.addedAt || a.title.localeCompare(b.title));
}

/** 按原 PDF 的 sha256 找远端那本书。 */
export async function findBook(cfg, hash) {
  const h = String(hash || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) return null;
  let meta;
  try {
    meta = await readMeta(cfg, metaPath(cfg.prefix, h));
  } catch (e) {
    return null;
  }
  if (!meta || String(meta.hash).toLowerCase() !== h) return null;
  const pdf = await gs.getEntry(cfg, pdfPath(cfg.prefix, h));
  return pdf ? makeItem(meta, pdf) : null;
}

/** 分支名写错 / 仓库还是空的时，去掉 branch 再试一次；和批注同步一个规矩。 */
async function withBranch(cfg, fn) {
  let branch = cfg.branch;
  try {
    return await fn(branch);
  } catch (e) {
    if (e.kind === 'nobranch' && branch) {
      let empty = false;
      try {
        empty = await gs.isEmptyRepo(cfg);
      } catch (err) {
        empty = false;
      }
      if (empty) return fn('');
    }
    throw e;
  }
}

/**
 * 上传一本原 PDF。同一个 sha256 已经在云端就直接返回，不重复提交。
 * onProgress(done, total) 只有起点和终点：GitHub 的 Contents API 没有分块。
 */
export async function uploadBook(cfg, book, onProgress) {
  const bytes = book.bytes;
  const total = bytes && bytes.length;
  if (!total) throw new gs.GhError('validation', '原 PDF 是空的');
  if (total > MAX_BYTES) {
    throw new gs.GhError('toolarge', `这本 PDF 有 ${Math.round(total / 1024 / 1024)} MB，超过 GitHub 书库 ${MAX_BYTES / 1024 / 1024} MB 的上限`);
  }
  // 和第 404 条错误区分开：仓库写错 / Token 没权限时，别等到 PUT 才报成「分支不存在」
  await gs.getRepo(cfg);
  const hash = String(book.hash || (await sha256Hex(bytes))).toLowerCase();
  const pp = pdfPath(cfg.prefix, hash);
  const mp = metaPath(cfg.prefix, hash);
  let [metaEntry, pdfEntry] = await Promise.all([gs.getEntry(cfg, mp), gs.getEntry(cfg, pp)]);
  if (metaEntry && pdfEntry) {
    let old = null;
    try {
      old = await readMeta(cfg, mp);
    } catch (e) {
      old = null;
    }
    if (old && String(old.hash).toLowerCase() === hash) return { ...makeItem(old, pdfEntry), existing: true };
  }

  const meta = metaFor(book, hash, total);
  if (onProgress) onProgress(0, total);
  let branch = cfg.branch;
  // 先传 PDF，再写说明文件：中途失败最多留一个列表看不见的孤儿 PDF，不会出现「有说明没文件」
  const putPdf = (br) => gs.putFileBytes(cfg, pp, { bytes, message: `readin: 上传《${meta.title}》原 PDF`, sha: pdfEntry ? pdfEntry.sha : '', branch: br });
  const first = await withBranch(cfg, (br) => {
    branch = br;
    return putPdf(br);
  });
  if (onProgress) onProgress(total, total);
  const putMeta = (br) => gs.putFile(cfg, mp, { text: JSON.stringify(meta, null, 2) + '\n', message: `readin: 写入《${meta.title}》书信息`, sha: metaEntry ? metaEntry.sha : '', branch: br });
  if (first && first.sha && !pdfEntry) pdfEntry = { path: pp, sha: first.sha, size: total };
  await putMeta(branch);
  return { ...makeItem(meta, pdfEntry || { path: pp, size: total }), existing: false };
}

/** 只改说明文件里的书名：PDF 内容、路径和指纹都不动。云端还没有说明文件时返回 null。 */
export async function renameBook(cfg, item, title) {
  const h = String(item.hash || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) throw new gs.GhError('validation', '不知道这本书的指纹，改不了云端书名');
  const mp = metaPath(cfg.prefix, h);
  const entry = await gs.getEntry(cfg, mp);
  if (!entry) return null;
  const old = await readMeta(cfg, mp);
  if (!old) return null;
  const meta = { ...old, title: cleanTitle(title) };
  await gs.putFile(cfg, mp, {
    text: JSON.stringify(meta, null, 2) + '\n',
    message: `readin: 修改《${meta.title}》书名`,
    sha: entry.sha,
  });
  return makeItem(meta, { path: item.path || pdfPath(cfg.prefix, h), size: item.size || Number(old.size) || 0 });
}

/** 下载原 PDF 并校验 sha256。 */
export async function downloadBook(cfg, item, onProgress) {
  const f = await gs.getFileBytes(cfg, item.path);
  if (!f) throw new gs.GhError('notfound', 'GitHub 上这本书已经不在了');
  if (onProgress) onProgress(f.bytes.length, item.size || f.bytes.length);
  const hash = await sha256Hex(f.bytes);
  if (item.hash && hash !== String(item.hash).toLowerCase()) {
    throw new gs.GhError('verify', '下载校验失败：文件内容和 GitHub 上记录的不一致');
  }
  return { bytes: f.bytes, hash, size: f.bytes.length };
}

/** 从 GitHub 书库删掉一本。先删说明文件，列表里马上就看不到它了。 */
export async function deleteBook(cfg, item) {
  const hash = String(item.hash || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new gs.GhError('validation', '不知道这本书的指纹，删不了');
  const pp = pdfPath(cfg.prefix, hash);
  const mp = metaPath(cfg.prefix, hash);
  const [pdfEntry, metaEntry] = await Promise.all([gs.getEntry(cfg, pp), gs.getEntry(cfg, mp)]);
  await gs.deleteFile(cfg, mp, { sha: metaEntry ? metaEntry.sha : '', message: `readin: 删除《${item.title || '书'}》书信息` });
  await gs.deleteFile(cfg, pp, { sha: pdfEntry ? pdfEntry.sha : '', message: `readin: 删除《${item.title || '书'}》原 PDF` });
}

export async function testConnection(cfg) {
  const repo = await gs.getRepo(cfg);
  const books = await listBooks(cfg);
  return { ...repo, count: books.length };
}

export function describeError(e) {
  if (!e) return '未知错误';
  if (e.kind === 'verify' || e.kind === 'toolarge') return e.message || String(e);
  return gs.describeError(e);
}