// 多模态 LLM 复检：把一页 PDF 的渲染图和解析出来的块交给模型，让它对照图片
// 修正 OCR 错字、段落切分、代码/公式类型和图注。
//
// 只支持两种最常见的协议：
//   · OpenAI 兼容（OpenAI / 通义 / DeepSeek / SiliconFlow / Ollama / vLLM…）
//   · Anthropic Messages API（Claude）
// API Key 只存在本机设置里，不上传、不写进导出文件。请求直接从浏览器发到
// 用户配置的接口；Anthropic 的浏览器直连需要显式的 dangerous 头，已带上。
//
// 这个模块不碰 DOM，方便单独测试；图片由调用方编码成 base64 传进来。

export class LLMError extends Error {
  constructor(kind, message, status) {
    super(message);
    this.name = 'LLMError';
    this.kind = kind; // auth | network | quota | server | api | parse | source
    this.status = status || 0;
  }
}

export const LLM_DEFAULTS = {
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  anthropic: { baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-5-5' },
};

const CORRECTION_TYPES = new Set(['p', 'h', 'li', 'caption', 'note', 'code', 'formula', 'fig', 'table']);
const TYPE_ALIAS = {
  paragraph: 'p',
  text: 'p',
  heading: 'h',
  title: 'h',
  list: 'li',
  bullet: 'li',
  footnote: 'note',
  math: 'formula',
  equation: 'formula',
  figure: 'fig',
  image: 'fig',
  codeblock: 'code',
  'code-block': 'code',
};

function endpoint(cfg) {
  const provider = cfg.provider === 'anthropic' ? 'anthropic' : 'openai';
  let base = String(cfg.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) base = LLM_DEFAULTS[provider].baseUrl;
  if (provider === 'anthropic') {
    if (/\/v1\/messages$/i.test(base)) return base;
    base = base.replace(/\/v1$/i, '');
    return base + '/v1/messages';
  }
  if (/\/chat\/completions$/i.test(base)) return base;
  base = base.replace(/\/v1$/i, '');
  return base + '/v1/chat/completions';
}

function cleanBase(cfg) {
  const provider = cfg.provider === 'anthropic' ? 'anthropic' : 'openai';
  return String(cfg.baseUrl || '').trim() || LLM_DEFAULTS[provider].baseUrl;
}

/** 把一个 JSON/文本响应里的 JSON 抠出来。模型经常包 ```json 或前后带说明。 */
export function extractJson(text) {
  let s = String(text || '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence) s = fence[1].trim();
  try {
    return JSON.parse(s);
  } catch (e) {
    /* 继续往下面找 */
  }
  for (let start = 0; start < s.length; start++) {
    if (s[start] !== '{' && s[start] !== '[') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') {
        inStr = true;
        continue;
      }
      if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(s.slice(start, i + 1));
          } catch (e) {
            break;
          }
        }
      }
    }
  }
  throw new LLMError('parse', '模型返回的不是 JSON：' + s.slice(0, 140));
}

async function readError(r) {
  const raw = await r.text().catch(() => '');
  let data = {};
  try {
    data = JSON.parse(raw);
  } catch (e) {
    /* 有些网关返回纯文本 */
  }
  const msg =
    (data && data.error && (data.error.message || data.error.type)) ||
    (data && data.message) ||
    raw.trim().slice(0, 300) ||
    `模型接口返回 ${r.status}`;
  let kind = 'api';
  if (r.status === 401 || r.status === 403) kind = 'auth';
  else if (r.status === 429) kind = 'quota';
  else if (r.status >= 500) kind = 'server';
  return new LLMError(kind, msg, r.status);
}

/**
 * 调用一次多模态对话。
 * images: [{ mediaType: 'image/jpeg', data: '<base64>' }]
 * 返回 { text, usage }。
 */
export async function chatVision(cfg, { system, user, images = [], maxTokens = 4096, signal } = {}) {
  if (!cfg || !cfg.apiKey) throw new LLMError('auth', '还没有填 API Key');
  const provider = cfg.provider === 'anthropic' ? 'anthropic' : 'openai';
  const model = String(cfg.model || '').trim() || LLM_DEFAULTS[provider].model;
  const url = endpoint(cfg);
  const headers = { 'Content-Type': 'application/json' };
  let body;
  if (provider === 'anthropic') {
    headers['x-api-key'] = cfg.apiKey;
    headers['anthropic-version'] = '2023-06-01';
    // 浏览器里直接调 Anthropic 必须带这个头；不带会被 CORS 拦掉
    headers['anthropic-dangerous-direct-browser-access'] = 'true';
    body = {
      model,
      system: system || '',
      max_tokens: maxTokens,
      temperature: 0,
      messages: [
        {
          role: 'user',
          content: [
            ...images.map((im) => ({
              type: 'image',
              source: { type: 'base64', media_type: im.mediaType || 'image/jpeg', data: im.data },
            })),
            { type: 'text', text: user || '' },
          ],
        },
      ],
    };
  } else {
    headers.Authorization = 'Bearer ' + cfg.apiKey;
    body = {
      model,
      max_tokens: maxTokens,
      temperature: 0,
      messages: [
        { role: 'system', content: system || '' },
        {
          role: 'user',
          content: [
            { type: 'text', text: user || '' },
            ...images.map((im) => ({
              type: 'image_url',
              image_url: { url: `data:${im.mediaType || 'image/jpeg'};base64,${im.data}` },
            })),
          ],
        },
      ],
    };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), 120000);
  const onAbort = () => ctrl.abort(signal && signal.reason);
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new LLMError('network', '已取消');
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  let r;
  try {
    r = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    if (signal && signal.aborted) throw new LLMError('network', '已取消');
    if (e && e.name === 'AbortError') throw new LLMError('network', '模型接口超时了，换个小一点的页数再试');
    throw new LLMError('network', '连不上模型接口：' + (e && e.message ? e.message : e));
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
  if (!r.ok) throw await readError(r);

  let data = {};
  try {
    data = await r.json();
  } catch (e) {
    throw new LLMError('api', '模型接口返回的不是 JSON');
  }
  let text = '';
  if (provider === 'anthropic') {
    text = (data.content || [])
      .filter((c) => c && c.type === 'text')
      .map((c) => c.text || '')
      .join('\n');
  } else {
    const msg = data.choices && data.choices[0] && data.choices[0].message;
    const content = msg && msg.content;
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) text = content.map((c) => (c && (c.text || c.content)) || '').join('\n');
    else if (data.choices && typeof data.choices[0].text === 'string') text = data.choices[0].text;
  }
  if (!text.trim()) throw new LLMError('api', '模型没有返回文字内容');
  return { text, usage: data.usage || null, model: data.model || model };
}

const SYSTEM_PROMPT =
  '你是一个严谨的 PDF 版面与 OCR 校对器。你会看到一页 PDF 的渲染图，以及从这一页文字层解析出来的块列表。' +
  '你的任务是只修正确凿的错误：OCR 错字、乱码、断行/断词、错误的块类型、代码和公式。' +
  '不要翻译、不要改写、不要润色，也不要补写图片里没有的内容。不确定的地方保持原样。';

function blockPayload(b, id) {
  const out = { id, type: b.type || 'p' };
  if (b.page) out.page = b.page;
  if (b.level) out.level = b.level;
  if (b.en) out.en = b.en;
  if (b.zh) out.zh = b.zh;
  if (b.code) out.code = b.code;
  if (b.lang) out.lang = b.lang;
  if (b.latex) out.latex = b.latex;
  if (b.caption && (b.caption.en || b.caption.zh)) out.caption = { en: b.caption.en || '', zh: b.caption.zh || '' };
  if (b.bbox) out.bbox = b.bbox.map((v) => Math.round(v));
  return out;
}

function cleanStr(v, max = 50000) {
  if (typeof v !== 'string') return undefined;
  const s = v.replace(/\r\n?/g, '\n');
  return s.length > max ? s.slice(0, max) : s;
}

function normalizeCorrection(o, allowedIds) {
  if (!o || typeof o !== 'object') return null;
  const id = Number(o.id);
  if (!Number.isFinite(id) || !allowedIds.has(id)) return null;
  let type = typeof o.type === 'string' ? o.type.trim().toLowerCase() : '';
  type = TYPE_ALIAS[type] || type;
  if (!CORRECTION_TYPES.has(type)) type = '';
  const c = { id };
  if (type) c.type = type;
  if (Number.isFinite(Number(o.level))) c.level = Math.max(1, Math.min(3, Math.round(Number(o.level))));
  const en = cleanStr(o.en);
  const zh = cleanStr(o.zh);
  const code = cleanStr(o.code || o.codeText);
  const latex = cleanStr(o.latex || o.math);
  if (en !== undefined) c.en = en;
  if (zh !== undefined) c.zh = zh;
  if (code) c.code = code;
  if (latex) c.latex = latex;
  if (typeof o.lang === 'string') c.lang = o.lang.trim().slice(0, 30);
  const cap = o.caption && typeof o.caption === 'object' ? o.caption : {};
  const ce = cleanStr(o.captionEn !== undefined ? o.captionEn : cap.en, 2000);
  const cz = cleanStr(o.captionZh !== undefined ? o.captionZh : cap.zh, 2000);
  if (ce !== undefined) c.captionEn = ce;
  if (cz !== undefined) c.captionZh = cz;
  if (o.drop === true) c.drop = true;
  if (typeof o.reason === 'string') c.reason = o.reason.slice(0, 300);
  // 至少要有一个实际动作，避免模型返回空对象把块改坏
  if (!c.drop && !c.type && c.level === undefined && c.en === undefined && c.zh === undefined && !c.code && !c.latex && c.captionEn === undefined && c.captionZh === undefined) return null;
  return c;
}

/**
 * 复检一页。blocks 是已经序列化好的块（id 为全书块序号）。
 * 返回 { corrections, note }。
 */
export async function reviewPage(cfg, { pageNo, blocks, image, signal } = {}) {
  const allowedIds = new Set((blocks || []).map((b) => Number(b.id)).filter(Number.isFinite));
  const user =
    `这一页是第 ${pageNo} 页。下面是 PDF 文字层解析出来的块（id 是全书块序号）：\n` +
    JSON.stringify({ page: pageNo, blocks: blocks || [] }) +
    '\n\n请对照图片校对，只返回需要修改的块：\n' +
    '- id 必须来自上面 blocks，不要编造新块。\n' +
    '- en / zh 是对应语言的完整替换文本；保留段落内换行（用 \\n），不要翻译、不要润色。\n' +
    '- 代码：type="code"，code 是完整代码（保留缩进，用空格），lang 写语言名，不要加行号。\n' +
    '- 公式：type="formula"，latex 是 KaTeX 可渲染的 LaTeX，不要加 $、$$ 或 \\[ \\]。\n' +
    '- 图/表：只能通过 captionEn / captionZh 修图注。\n' +
    '- 页眉、页脚、页码、水印等非正文块：drop=true。\n' +
    '- 没有问题的块不要返回；不确定就不要改。\n' +
    '只输出 JSON，不要 Markdown 代码块：\n' +
    '{"corrections":[{"id":1,"type":"p","en":"...","zh":"...","reason":"..."}],"pageNote":"..."}';
  const { text } = await chatVision(cfg, {
    system: SYSTEM_PROMPT,
    user,
    images: image ? [image] : [],
    maxTokens: 4096,
    signal,
  });
  const obj = extractJson(text);
  let raw = Array.isArray(obj) ? obj : Array.isArray(obj.corrections) ? obj.corrections : Array.isArray(obj.fixes) ? obj.fixes : [];
  // 有的模型会把 corrections 返回成 {"1": {...}}；尽量接住，别整页丢掉
  if (!Array.isArray(raw) && raw && typeof raw === 'object') raw = Object.values(raw).flat();
  if (!Array.isArray(raw)) raw = [];
  const corrections = [];
  for (const o of raw) {
    const c = normalizeCorrection(o, allowedIds);
    if (c) corrections.push(c);
  }
  return { corrections, note: typeof obj.pageNote === 'string' ? obj.pageNote.slice(0, 300) : '' };
}

export function describeError(e) {
  if (!e) return '未知错误';
  if (e.kind === 'auth') return '模型接口没有授权：检查 API Key、Base URL 和模型名';
  if (e.kind === 'quota') return '模型接口限流或额度不够：稍后再试，或减少页数';
  if (e.kind === 'network') return e.message || '连不上模型接口';
  if (e.kind === 'server') return '模型服务出错了：' + (e.message || '稍后再试');
  if (e.kind === 'parse') return e.message || '模型返回的内容解析不了';
  if (e.kind === 'source') return e.message || '这本书没有保留原始 PDF';
  return e.message || String(e);
}

export { blockPayload, cleanBase };