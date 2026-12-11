// Google Drive 的 OAuth：device flow。
//
// 为什么不用重定向登录：安卓壳里的页面从 appassets.androidplatform.net 加载，跳出去
// 登录再跳回来要处理自定义 scheme / 回调页，WebView 里还容易被系统浏览器接管。device
// flow 只要 POST 两个地址、用户自己在浏览器里输一串代码，安卓和桌面走同一套代码。
//
// 用 OAuth client 类型「TVs and Limited Input devices」：它支持 drive.file（非敏感权限，
// 只让应用看自己创建的文件），并且会返回 refresh_token。client_secret 在这个类型里
// 不是机密（Google 文档明确说可以嵌在客户端里），但仍然只存在本机，不写进任何同步文件。

const SCOPE = 'openid email https://www.googleapis.com/auth/drive.file';

export class DriveAuthError extends Error {
  constructor(kind, message) {
    super(message);
    this.name = 'DriveAuthError';
    this.kind = kind; // auth | network | api
  }
}

function formBody(o) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, v);
  return p.toString();
}

async function postForm(url, fields, signal) {
  let r;
  try {
    r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: formBody(fields),
      signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new DriveAuthError('network', '连不上 Google：' + (e && e.message ? e.message : e));
  }
  const data = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data };
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new DOMException('aborted', 'AbortError'));
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new DOMException('aborted', 'AbortError'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 申请一串用户代码，返回 Google 的 device/code 响应 */
export async function requestDeviceCode(cfg, signal) {
  if (!cfg.clientId) throw new DriveAuthError('auth', '还没有填 Client ID');
  const { ok, status, data } = await postForm(
    cfg.oauthBase.replace(/\/+$/, '') + '/device/code',
    { client_id: cfg.clientId, scope: SCOPE },
    signal,
  );
  if (!ok || !data.device_code) {
    throw new DriveAuthError('auth', data.error_description || data.error || `Google 返回 ${status}`);
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code || '',
    verificationUrl: data.verification_url || data.verification_uri || 'https://www.google.com/device',
    expiresIn: Number(data.expires_in) || 600,
    interval: Number(data.interval) || 5,
  };
}

/**
 * 等用户在浏览器里点完「允许」。成功时返回 token 集合；取消 / 拒绝 / 过期都抛错。
 * signal 用来在用户关掉弹层时停掉轮询。
 */
export async function pollDeviceToken(cfg, dev, { signal, onStatus } = {}) {
  let interval = Math.max(0.05, Number(dev.interval) || 5) * 1000;
  const deadline = Date.now() + Math.max(30, Number(dev.expiresIn) || 600) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval, signal);
    const { status, data } = await postForm(
      cfg.oauthBase.replace(/\/+$/, '') + '/token',
      {
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        device_code: dev.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      },
      signal,
    );
    if (data.access_token) {
      return {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || '',
        expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
        idToken: data.id_token || '',
      };
    }
    const err = data.error || '';
    if (err === 'authorization_pending') {
      if (onStatus) onStatus('pending');
      continue;
    }
    if (err === 'slow_down') {
      interval += 5000;
      if (onStatus) onStatus('slow');
      continue;
    }
    if (err === 'access_denied') throw new DriveAuthError('auth', '你拒绝了授权');
    if (err === 'expired_token') throw new DriveAuthError('auth', '代码过期了，重新点一次连接');
    throw new DriveAuthError('auth', data.error_description || err || `授权失败（${status}）`);
  }
  throw new DriveAuthError('auth', '授权超时了，重新点一次连接');
}

/** 用 refresh_token 换一个短期 access_token；顺手把新的过期时间写回设置 */
export async function refreshAccessToken(cfg, save) {
  if (cfg.accessToken && cfg.expiresAt && cfg.expiresAt > Date.now() + 60000) return cfg.accessToken;
  if (!cfg.refreshToken) throw new DriveAuthError('auth', '还没有连接 Google Drive');
  if (cfg._refreshing) return cfg._refreshing;
  cfg._refreshing = (async () => {
    const { ok, status, data } = await postForm(cfg.oauthBase.replace(/\/+$/, '') + '/token', {
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: cfg.refreshToken,
      grant_type: 'refresh_token',
    });
    if (!ok || !data.access_token) {
      if (data.error === 'invalid_grant') throw new DriveAuthError('auth', 'Google Drive 授权过期了，请重新连接');
      throw new DriveAuthError('auth', data.error_description || data.error || `刷新授权失败（${status}）`);
    }
    const patch = {
      accessToken: data.access_token,
      expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    };
    Object.assign(cfg, patch);
    if (save) save(patch);
    return data.access_token;
  })().finally(() => {
    delete cfg._refreshing;
  });
  return cfg._refreshing;
}

/** id_token 只是个 JWT，取 payload 里的 email 显示用；不验签，因为是从 Google 的 token 端点拿的 */
export function emailFromIdToken(idToken) {
  try {
    const part = String(idToken).split('.')[1];
    if (!part) return '';
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const text = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const payload = JSON.parse(text);
    return payload.email || '';
  } catch (e) {
    return '';
  }
}