// 文件指纹：云同步用 sha256 认书。Web Crypto 只在安全上下文里才有——
// Android 壳的 appassets 域名和 localhost 都算，普通 HTTP 的局域网地址不算。

export async function sha256Hex(data) {
  if (!globalThis.crypto || !crypto.subtle) {
    throw new Error('云同步需要 HTTPS 或 localhost 才能计算文件指纹');
  }
  const digest = await crypto.subtle.digest('SHA-256', data);
  const out = new Uint8Array(digest);
  let s = '';
  for (let i = 0; i < out.length; i++) s += out[i].toString(16).padStart(2, '0');
  return s;
}

export function formatBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10 * 1024 ? 1 : 0) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}