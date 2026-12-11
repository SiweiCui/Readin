// GitHub REST（Contents API）的最小封装：只碰 fetch，不碰 DOM、不碰 db。
//
// · 每个请求都带 Authorization: Bearer <PAT>——不带的话一个 IP 只有 60 次/小时，带上是 5000 次。
// · 路径按段 encodeURIComponent；分支留空就不带 ref / branch，用仓库默认分支。
// · 不用 AbortSignal.timeout：老 WebView 里没有那个方法，自己起 AbortController。
// · 401/403 的响应也带 CORS 头（实测过），所以页面读得到状态码，错误才能分门别类地提示。

const API_DEFAULT = 'https://api.github.com';
const TIMEOUT = 20000;
const HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
};

export class GhError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'GhError';
    this.kind = kind; // auth | forbidden | ratelimit | notfound | conflict | validation | nobranch | toolarge | parse | server | net | timeout | other
  }
}

/** 给用户看的一句话。GhError 自带中文 message，别的错误兜一层。 */
export function describeError(e) {
  if (e && e.kind) return e.message;
  return (e && e.message) || String(e);
}

/** owner/repo、https://github.com/owner/repo、git@github.com:owner/repo.git 都认 */
export function parseRepo(input) {
  let s = String(input || '').trim();
  if (!s) return null;
  s = s.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, ''); // https://
  s = s.replace(/^git@[^:]*:/, ''); // git@github.com:
  const parts = s.split('/').filter(Boolean);
  if (parts.length > 2 && parts[0].includes('.')) parts.shift(); // github.com/owner/repo
  if (parts.length < 2) return null;
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, '');
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return null;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  return { owner, repo };
}

/** 远端放批注的目录前缀。留空用 readin-notes；含 .. 或怪字符的返回 null（不合法） */
export function normalizePrefix(input) {
  const segs = String(input == null ? '' : input)
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!segs.length) return 'readin-notes';
  for (const s of segs) {
    if (s === '.' || s === '..' || !/^[\w.\- ]+$/.test(s)) return null;
  }
  return segs.join('/');
}

/** 路由键只用指纹、不掺书名：两台设备书名不同也只会命中同一个文件，路径是纯 ASCII */
export function fingerprintToFileName(fingerprint) {
  const s = String(fingerprint || '')
    .replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (s || 'book') + '.json';
}

export function booksDir(prefix) {
  return String(prefix || 'readin-notes').replace(/\/+$/, '') + '/books';
}

export function bookPath(prefix, fingerprint) {
  return booksDir(prefix) + '/' + fingerprintToFileName(fingerprint);
}

export function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  const CH = 0x8000; // 分块拼，免得长字符串把调用栈撑爆
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(bin);
}

export function decodeBase64Utf8(b64) {
  return new TextDecoder().decode(decodeBase64Bytes(b64));
}

/** 二进制 base64。分块 btoa，块长取 3 的倍数；大 PDF 别把整个二进制串拼进一个字符串。 */
export function encodeBase64Bytes(bytes) {
  const CH = 0x7ffe; // 32766，能被 3 整除
  const parts = [];
  for (let i = 0; i < bytes.length; i += CH) {
    const sub = bytes.subarray(i, Math.min(i + CH, bytes.length));
    parts.push(btoa(String.fromCharCode.apply(null, sub)));
  }
  return parts.join('');
}

/** 解码二进制 base64。GitHub 每 60 个字符插一个换行，先去掉空白。 */
export function decodeBase64Bytes(b64) {
  const s = String(b64 || '').replace(/\s+/g, '');
  if (!s) return new Uint8Array(0);
  const CH = 0x8000; // 32768 个 base64 字符，能被 4 整除
  const chunks = [];
  let total = 0;
  for (let i = 0; i < s.length; i += CH) {
    const bin = atob(s.slice(i, i + CH));
    const u = new Uint8Array(bin.length);
    for (let j = 0; j < bin.length; j++) u[j] = bin.charCodeAt(j);
    chunks.push(u);
    total += u.length;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const u of chunks) {
    out.set(u, off);
    off += u.length;
  }
  return out;
}

function encPath(path) {
  return String(path || '')
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
}

function errorFor(res, data) {
  const msg = (data && data.message) || '';
  const remain = res.headers.get('x-ratelimit-remaining');
  const reset = Number(res.headers.get('x-ratelimit-reset')) || 0;
  if (res.status === 401) return new GhError('auth', 'Token 无效或已过期，重新生成一个再填进来');
  if (res.status === 403) {
    if (remain === '0' || /rate limit|abuse detection/i.test(msg)) {
      const mins = reset ? Math.max(1, Math.ceil((reset * 1000 - Date.now()) / 60000)) : 0;
      return new GhError('ratelimit', mins ? `GitHub 的请求次数用完了，${mins} 分钟后再试` : 'GitHub 的请求次数用完了，过一会儿再试');
    }
    return new GhError('forbidden', '这个 Token 对仓库没有写权限（要带 repo 权限的 Token）');
  }
  if (res.status === 404) return new GhError('notfound', '仓库或路径不存在');
  if (res.status === 409) return new GhError('conflict', '远端文件刚被改过');
  if (res.status === 413 || /too large|content is too large|maximum.*size/i.test(msg)) {
    return new GhError('toolarge', 'GitHub 不接受这个大小的文件（单文件上限 100 MB）');
  }
  if (res.status === 422) return new GhError('validation', msg ? 'GitHub 不接受这次写入：' + msg : 'GitHub 不接受这次写入');
  if (res.status >= 500) return new GhError('server', 'GitHub 那边出错了，过一会儿再试');
  return new GhError('other', msg || 'GitHub 返回 ' + res.status);
}

async function request(cfg, method, tail, body) {
  const base = String(cfg.apiBase || API_DEFAULT).replace(/\/+$/, '');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT);
  let res;
  try {
    res = await fetch(base + '/repos/' + encodeURIComponent(cfg.owner) + '/' + encodeURIComponent(cfg.repo) + tail, {
      method,
      headers: { ...HEADERS, Authorization: 'Bearer ' + cfg.token, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctl.signal,
      credentials: 'omit', // 不带 cookie：PAT 已经够了
      cache: 'no-store',
      mode: 'cors',
    });
  } catch (e) {
    clearTimeout(timer);
    if (e && e.name === 'AbortError') throw new GhError('timeout', '连 GitHub 超时了，检查一下网络');
    throw new GhError('net', '连不上 GitHub，检查一下网络');
  }
  clearTimeout(timer);
  const text = await res.text().catch(() => '');
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch (e) {
    data = null;
  }
  if (!res.ok) throw errorFor(res, data);
  return data;
}

function refQuery(cfg) {
  return cfg.branch ? '?ref=' + encodeURIComponent(cfg.branch) : '';
}

export async function getRepo(cfg) {
  const d = await request(cfg, 'GET', '');
  return {
    fullName: (d && d.full_name) || cfg.owner + '/' + cfg.repo,
    defaultBranch: (d && d.default_branch) || '',
    isPrivate: !!(d && d.private),
    size: Number(d && d.size) || 0, // KB，只是体积：只有一个 README 的仓库也是 0，别拿它判断仓库空不空
    canPush: !!(d && d.permissions && d.permissions.push),
  };
}

/**
 * 仓库里还没有任何提交（连 README 都没有）。根目录的 Contents API 这时候是 404。
 * 别用 repo.size 判断——体积是 KB 向上取整的，只有一个小 README 的仓库照样是 0。
 */
export async function isEmptyRepo(cfg) {
  try {
    await request(cfg, 'GET', '/contents/');
    return false;
  } catch (e) {
    if (e.kind === 'notfound') return true; // getRepo 已经成功过，所以这个 404 只能是「仓库是空的」
    throw e;
  }
}

/** 列目录。目录还不存在（404）是正常的，当空目录。 */
export async function listDir(cfg, path) {
  let d;
  try {
    d = await request(cfg, 'GET', '/contents/' + encPath(path) + refQuery(cfg));
  } catch (e) {
    if (e.kind === 'notfound') return [];
    throw e;
  }
  if (!Array.isArray(d)) return []; // 这个路径上是个文件
  return d
    .filter((e) => e && e.name)
    .map((e) => ({ name: e.name, path: e.path || path + '/' + e.name, sha: e.sha || '', size: Number(e.size) || 0, type: e.type || 'file' }));
}

/** 读文件。404 → null。超过 1 MB（encoding 不是 base64）读不了，直接报 toolarge。 */
export async function getFile(cfg, path) {
  let d;
  try {
    d = await request(cfg, 'GET', '/contents/' + encPath(path) + refQuery(cfg));
  } catch (e) {
    if (e.kind === 'notfound') return null;
    throw e;
  }
  if (!d || d.type === 'dir') throw new GhError('parse', '这个路径上不是文件');
  if (d.encoding !== 'base64' || typeof d.content !== 'string') {
    throw new GhError('toolarge', '这个文件超过 1 MB，Readin 读不了');
  }
  let text;
  try {
    text = decodeBase64Utf8(d.content);
  } catch (e) {
    throw new GhError('parse', '远端文件的内容读不出来');
  }
  return { sha: d.sha || '', size: Number(d.size) || 0, text };
}

/** 只读文件的元信息（sha / 大小），不下载内容。文件不存在返回 null。 */
export async function getEntry(cfg, path) {
  let d;
  try {
    d = await request(cfg, 'GET', '/contents/' + encPath(path) + refQuery(cfg));
  } catch (e) {
    if (e.kind === 'notfound') return null;
    throw e;
  }
  if (!d || Array.isArray(d) || d.type === 'dir') return null;
  return { path: d.path || path, sha: d.sha || '', size: Number(d.size) || 0, type: d.type || 'file' };
}

/**
 * 读二进制文件。Contents API 对超过 1 MB 的文件只回 encoding: "none"，
 * 这时用 Git Data API 的 blob 接口按 sha 取（上限同样是 100 MB）。
 */
export async function getFileBytes(cfg, path) {
  let d;
  try {
    d = await request(cfg, 'GET', '/contents/' + encPath(path) + refQuery(cfg));
  } catch (e) {
    if (e.kind === 'notfound') return null;
    throw e;
  }
  if (!d || d.type === 'dir') throw new GhError('parse', '这个路径上不是文件');
  if (d.encoding === 'base64' && typeof d.content === 'string') {
    return { sha: d.sha || '', size: Number(d.size) || 0, bytes: decodeBase64Bytes(d.content) };
  }
  if (!d.sha) throw new GhError('parse', '远端文件的内容读不出来');
  let b;
  try {
    b = await request(cfg, 'GET', '/git/blobs/' + encodeURIComponent(d.sha));
  } catch (e) {
    if (e.kind === 'notfound') throw new GhError('toolarge', '这个文件超过 100 MB，Readin 读不了');
    throw e;
  }
  if (!b || b.encoding !== 'base64' || typeof b.content !== 'string') {
    throw new GhError('toolarge', '这个文件太大，Readin 读不了');
  }
  return { sha: d.sha, size: Number(d.size) || 0, bytes: decodeBase64Bytes(b.content) };
}

/** 写文件。o.branch 传 '' 表示不带 branch（用默认分支）。返回新 sha。 */
export async function putFile(cfg, path, o) {
  const body = { message: o.message, content: encodeBase64Utf8(o.text) };
  if (o.sha) body.sha = o.sha;
  const branch = o.branch === undefined ? cfg.branch : o.branch;
  if (branch) body.branch = branch;
  let d;
  try {
    d = await request(cfg, 'PUT', '/contents/' + encPath(path), body);
  } catch (e) {
    // 空仓库带 branch 写也会 404，但那种情况 sync.js 会先问 isEmptyRepo 再自动去掉 branch 重试，
    // 走到这里说明仓库是有提交的：多半是分支名写错了
    if (e.kind === 'notfound') throw new GhError('nobranch', '分支不存在——检查一下分支名，或者把「分支」这一栏清空用默认分支');
    throw e;
  }
  return { sha: (d && d.content && d.content.sha) || '' };
}

/** 写二进制文件（PDF）。o.branch 传 '' 表示不带 branch。返回新 sha。 */
export async function putFileBytes(cfg, path, o) {
  const body = { message: o.message, content: encodeBase64Bytes(o.bytes) };
  if (o.sha) body.sha = o.sha;
  const branch = o.branch === undefined ? cfg.branch : o.branch;
  if (branch) body.branch = branch;
  let d;
  try {
    d = await request(cfg, 'PUT', '/contents/' + encPath(path), body);
  } catch (e) {
    if (e.kind === 'notfound') throw new GhError('nobranch', '分支不存在——检查一下分支名，或者把「分支」这一栏清空用默认分支');
    throw e;
  }
  return { sha: (d && d.content && d.content.sha) || '' };
}

/** 删除一个文件。o.sha 必须是当前文件的 blob sha；不存在当成功。 */
export async function deleteFile(cfg, path, o = {}) {
  const body = { message: o.message || 'readin: 删除文件' };
  if (o.sha) body.sha = o.sha;
  const branch = o.branch === undefined ? cfg.branch : o.branch;
  if (branch) body.branch = branch;
  try {
    await request(cfg, 'DELETE', '/contents/' + encPath(path), body);
  } catch (e) {
    if (e.kind === 'notfound') return;
    throw e;
  }
}

/** 配置弹层里的「测试连接」：看一眼仓库、能不能写、已经有多少份批注文件 */
export async function testConnection(cfg) {
  const repo = await getRepo(cfg);
  const files = (await listDir(cfg, booksDir(cfg.prefix))).filter((e) => e.type !== 'dir' && /\.json$/i.test(e.name)).length;
  return { ...repo, files };
}
