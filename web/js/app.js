// Readin —— 把 pdf2zh 的双语对照 PDF 变成手机上的电子书
import { convertPdf, CFG, PARSER_VERSION } from './convert.js';
import { openPdf, closePdf, renderCrop, renderPage, renderPageJpeg, pdfjsLib } from './pdfview.js';
import katex from 'katex';
import * as db from './db.js';
import * as nio from './notesio.js';
import * as gs from './gitsync.js';
import * as sync from './sync.js';
import * as drive from './drive.js';
import * as driveauth from './driveauth.js';
import * as ghbooks from './ghbooks.js';
import * as llm from './llm.js';
import { sha256Hex, formatBytes } from './hash.js';

const $ = (s) => document.querySelector(s);
const Android = window.Android || null;

// 导入类型：自动识别之外，允许用户指定版面。自动检测在双语/单语上通常够用，
// 但影印件、被裁过边的扫描页、或者两栏分得不整齐的 PDF 会认错，这时候就让用户兜底。
const IMPORT_KIND_LABEL = {
  auto: '自动识别',
  dual: '双语对照',
  'mono-zh': '单语中文',
  'mono-en': '单语英文',
  scan: '影印版',
  mono: '单语',
};
let pendingImportKind = 'auto';

const S = {
  meta: null,
  book: null,
  blocks: [],
  chapters: [],
  urls: new Map(),
  offsets: null,
  cancel: false,
  imgSeq: 0,
  settings: null,
  forceMode: null, // 单语书：强制显示成书本身的语言
  notes: [], // 这本书的高亮/评论
  noteMap: new Map(), // 块序号 -> 这块上的高亮
  sel: null, // 当前选中的一段文字（准备高亮）
  selColor: 'y',
};

// ------------------------------------------------------------------ 设置
const DEF = {
  mode: 'both',
  size: 17,
  theme: 'light',
  family: 'sans',
  lh: 1.8,
  en: 0.92,
  paging: 'scroll',
  comments: true,
  cloud: '', // 书库后端：'' 自动选 / 'github' / 'drive'
  sync: { owner: '', repo: '', branch: '', prefix: 'readin-notes', apiBase: 'https://api.github.com', token: '' },
  drive: {
    clientId: '',
    clientSecret: '',
    oauthBase: 'https://oauth2.googleapis.com',
    apiBase: 'https://www.googleapis.com',
    refreshToken: '',
    accessToken: '',
    expiresAt: 0,
    email: '',
    folderId: '',
  },
  llm: {
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    apiKey: '',
    scope: 'chapter',
    maxPages: 20,
  },
};

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem('readin.settings') || '{}');
    const out = { ...DEF, ...saved };
    // 嵌套对象要单独合：老版本存下来的 sync 没有新字段，直接展开会把默认值整个盖掉
    out.sync = { ...DEF.sync, ...(saved.sync || {}) };
    out.drive = { ...DEF.drive, ...(saved.drive || {}) };
    out.llm = { ...DEF.llm, ...(saved.llm || {}) };
    return out;
  } catch (e) {
    return { ...DEF };
  }
}

function saveSettings() {
  try {
    localStorage.setItem('readin.settings', JSON.stringify(S.settings));
  } catch (e) {
    /* 存不了就算了，界面上的设置还是生效的 */
  }
}

function applySettings() {
  const s = S.settings;
  const b = document.body;
  b.dataset.mode = S.forceMode || s.mode;
  b.dataset.theme = s.theme;
  b.dataset.font = s.family;
  const rs = document.documentElement.style;
  rs.setProperty('--font-size', s.size + 'px');
  rs.setProperty('--lh', s.lh);
  rs.setProperty('--en-scale', s.en);
  const mark = (id, attr, val) => {
    document.querySelectorAll(`#${id} button`).forEach((el) => el.classList.toggle('on', el.dataset[attr] === String(val)));
  };
  const fs = document.getElementById('fontSizeLabel');
  if (fs) fs.textContent = s.size + 'px';
  mark('segMode', 'mode', s.mode);
  mark('segTheme', 'theme', s.theme);
  mark('segFontFamily', 'font', s.family);
  mark('segLh', 'lh', s.lh);
  mark('segEnSize', 'en', s.en);
  mark('segPaging', 'paging', s.paging);
  mark('segComments', 'comments', s.comments);
  b.classList.toggle('no-comments', !s.comments);
  const rowMode = document.getElementById('rowMode');
  if (rowMode) rowMode.classList.toggle('hidden', !!S.forceMode);
  const monoNote = document.getElementById('monoNote');
  if (monoNote) {
    monoNote.classList.toggle('hidden', !S.forceMode);
    monoNote.textContent = S.forceMode ? `这本书是单语（${S.forceMode === 'zh' ? '中文' : '英文'}），没有对照版` : '';
  }
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.content = s.theme === 'dark' ? '#14151a' : s.theme === 'sepia' ? '#f4ecd8' : '#ffffff';
  saveSettings();
  relayout();
}

function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}

// ------------------------------------------------------------------ 书架
async function renderShelf() {
  const books = await db.listBooks();
  const list = $('#bookList');
  list.innerHTML = '';
  $('#shelfEmpty').classList.toggle('hidden', books.length > 0);
  for (const b of books) {
    const el = document.createElement('div');
    el.className = 'book';
    const cover = document.createElement('div');
    cover.className = 'book-cover';
    cover.textContent = '📕';
    if (b.coverKey) {
      const blob = await db.getImage(b.coverKey);
      if (blob) cover.style.backgroundImage = `url(${URL.createObjectURL(blob)})`;
    }
    const meta = document.createElement('div');
    meta.className = 'book-meta';
    const pct = Math.round((b.progress && b.progress.pct) || 0);
    meta.innerHTML = `<div class="book-name"></div><div class="book-sub"></div><div class="book-bar"><i style="width:${pct}%"></i></div>`;
    meta.querySelector('.book-name').textContent = b.title || '未命名';
    const st = b.stats || {};
    const kindLabel = IMPORT_KIND_LABEL[b.kind] || (b.mono ? (b.lang === 'zh' ? '单语中文' : '单语英文') : '双语对照');
    const parts = [kindLabel, `${st.pages || '?'} 页`, `${st.figs || 0} 图`, `${st.tables || 0} 表`];
    if (st.formulas) parts.push(`${st.formulas} 公式`);
    parts.push(`已读 ${pct}%`);
    meta.querySelector('.book-sub').textContent = parts.join(' · ');
    const cloud = document.createElement('button');
    const places = [];
    if (b.github && b.github.path) places.push('GitHub');
    if (b.drive && b.drive.fileId) places.push('Google Drive');
    cloud.className = 'book-cloud' + (places.length ? ' on' : b.hasSource ? '' : ' off');
    cloud.textContent = '☁';
    cloud.title = places.length
      ? `已上传到 ${places.join(' 和 ')}`
      : b.hasSource
        ? `上传到${cloudKindLabel(cloudKind())}`
        : '需要原始 PDF 才能上传';
    cloud.onclick = (ev) => {
      ev.stopPropagation();
      onCloudBook(b);
    };
    const edit = document.createElement('button');
    edit.className = 'book-edit';
    edit.textContent = '✎';
    edit.title = '修改书名';
    edit.onclick = (ev) => {
      ev.stopPropagation();
      openRenameDlg(b);
    };
    const del = document.createElement('button');
    del.className = 'book-del';
    del.textContent = '✕';
    del.onclick = async (ev) => {
      ev.stopPropagation();
      if (!confirm(`删除《${b.title}》？`)) return;
      await db.deleteBook(b.id);
      renderShelf();
    };
    el.append(cover, meta, edit, cloud, del);
    el.onclick = () => openBook(b.id);
    list.appendChild(el);
  }
}

// ------------------------------------------------------------------ 导入
function newId() {
  return 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function showLoading(title) {
  $('#loadingTitle').textContent = title;
  $('#loadingText').textContent = '准备中';
  $('#loadingBar').style.width = '0%';
  $('#loading').classList.remove('hidden');
}

function hideLoading() {
  $('#loading').classList.add('hidden');
}

function setProgress(done, total, stage) {
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : 0;
  $('#loadingBar').style.width = pct + '%';
  $('#loadingText').textContent =
    stage === 'text' ? `读取文字层 ${done}/${total}` : stage === 'layout' ? `排版与裁图 ${done - total / 2}/${total / 2}` : `${done}/${total}`;
}

// ---- 导入类型选择
function openImportDlg() {
  pendingImportKind = 'auto';
  const d = $('#importDlg');
  if (!d) return;
  d.classList.remove('hidden');
  d.querySelectorAll('[data-kind]').forEach((b) => b.classList.toggle('on', b.dataset.kind === 'auto'));
}

function closeImportDlg() {
  const d = $('#importDlg');
  if (d) d.classList.add('hidden');
}

function chooseImportKind(kind) {
  pendingImportKind = kind || 'auto';
  closeImportDlg();
  if (Android) {
    Android.pickPdf();
    return;
  }
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'application/pdf';
  inp.onchange = async () => {
    const f = inp.files[0];
    if (!f) return;
    const k = pendingImportKind;
    pendingImportKind = 'auto';
    importPdf({ bytes: new Uint8Array(await f.arrayBuffer()), name: f.name, kind: k });
  };
  inp.click();
}

async function importPdf(source) {
  const id = newId();
  const kind = source.kind || 'auto';
  S.cancel = false;
  S.imgSeq = 0;
  showLoading('正在转换…');
  let doc = null;
  try {
    setProgress(0, 1, 'text');
    const raw = source.bytes || new Uint8Array(await (await fetch(source.url)).arrayBuffer());
    const data = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    // 原 PDF 的 sha256 就是云端认书的键：同名不同文件、同文件改了名都靠它区分
    let sourceHash = '';
    try {
      sourceHash = (source.drive && source.drive.hash) || (source.github && source.github.hash) || (await sha256Hex(data));
    } catch (e) {
      console.warn('计算文件指纹失败，这本书暂时不能云同步：', e && e.message);
    }
    const sourceSize = data.length;
    // pdf.js 可能把 data 的 buffer 转移给 worker：openPdf 之后 data 会变成空数组，
    // 再 new Blob([data]) 就只剩 0 字节了。要存的原文件必须在 openPdf 之前就交给 Blob。
    let sourceBlob = null;
    if (sourceHash && (source.drive || source.github || cloudConfigured())) {
      try {
        sourceBlob = new Blob([data], { type: 'application/pdf' });
      } catch (e) {
        console.warn('原 PDF 没能暂存成 Blob，这本书暂时不能云同步：', e && e.message);
      }
    }
    doc = await openPdf(data);
    const book = await convertPdf(doc, {
      OPS: pdfjsLib.OPS,
      kind,
      title: (source.name || '').replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim(),
      onProgress: (done, total, stage) => {
        if (S.cancel) throw new Error('cancelled');
        setProgress(done, total, stage);
      },
      renderCrop: async (pi, bbox, scale) => {
        if (S.cancel) throw new Error('cancelled');
        const out = await renderCrop(doc, pi, bbox, scale);
        if (!out || out.flat) return null; // 纯色块（水印底图）直接不要
        const key = `${id}:${S.imgSeq++}`;
        await db.putImage(key, out.blob);
        return { key, w: out.w, h: out.h };
      },
    });

    // 封面：渲染第一页
    let coverKey = null;
    try {
      const blob = await renderPage(doc, 1, 320);
      if (blob) {
        coverKey = `${id}:cover`;
        await db.putImage(coverKey, blob);
      }
    } catch (e) {
      /* 封面失败不影响正文 */
    }

    // 两版都没裁出图的块直接去掉；AI 复检给了 LaTeX 的公式没有图也要留着
    for (const ch of book.chapters) {
      ch.blocks = ch.blocks.filter((b) => {
        if (b.type !== 'fig' && b.type !== 'table' && b.type !== 'formula') return true;
        const hasImg = b.imgs && (b.imgs.en || b.imgs.zh);
        return hasImg || (b.type === 'formula' && !!b.latex);
      });
    }

    // 中英两版图完全一样时（纯照片）只留一张，省得上下出现两张相同的图
    await markSameImages(book, id);

    await db.putContent(id, book);
    const blockCount = book.chapters.reduce((s, c) => s + c.blocks.length, 0);
    // 指纹跟着书走：同步时用它认远端那个文件（路由键要稳定，不能每次现算）
    const flat = [];
    for (const ch of book.chapters) for (const b of ch.blocks) flat.push(b);
    const fingerprint = nio.bookFingerprint(flat);
    // 书名优先用云端元数据里的（用户可能改过），其次正文里字号最大的那条，
    // 文件名（xxx_compress.compare）太丑放最后
    const firstCh = book.chapters[0];
    const cand = firstCh
      ? firstCh.blocks
          .slice(0, 6)
          .filter((b) => {
            const t = b.en || b.zh;
            return t && t.length >= 4 && t.length <= 90 && (b.type === 'h' || b.type === 'note' || b.type === 'p');
          })
          .sort((a, b) => (b.size || 0) - (a.size || 0))
      : [];
    const cloudTitle = source.title ? String(source.title).trim().slice(0, 200) : '';
    const title = cloudTitle || (cand[0] && (cand[0].en || cand[0].zh)) || book.title || source.name || '未命名';

    // 配了云书架（GitHub 或 Drive）才留原 PDF：不留的话本机只存解析结果，省一大半空间。
    // 从云端下载回来的书一定要留，否则下次想再上传/重解析就没源文件了。
    let hasSource = false;
    if (sourceBlob) {
      try {
        await db.putFile(id, sourceBlob, { name: source.name || title + '.pdf' });
        hasSource = true;
      } catch (e) {
        console.warn('原 PDF 没能存进本地库（可能空间不够），这本书暂时不能云同步：', e && e.message);
      }
    }

    const meta = {
      id,
      title,
      addedAt: Date.now(),
      lastRead: Date.now(),
      coverKey,
      blockCount,
      fingerprint,
      mono: !!book.mono,
      lang: book.lang || null,
      kind: book.kind || kind,
      parserVersion: PARSER_VERSION,
      sourceHash,
      sourceSize,
      hasSource,
      stats: {
        pages: book.stats.pages,
        figs: book.stats.figs,
        tables: book.stats.tables,
        formulas: book.stats.formulas || 0,
      },
      progress: { index: 0, pct: 0 },
    };
    if (source.drive && source.drive.fileId) {
      meta.drive = {
        fileId: source.drive.fileId,
        hash: source.drive.hash || sourceHash,
        name: source.drive.name || '',
        uploadedAt: Date.now(),
      };
    }
    if (source.github && source.github.path) {
      meta.github = {
        path: source.github.path,
        hash: source.github.hash || sourceHash,
        name: source.github.name || '',
        size: source.github.size || sourceSize,
        uploadedAt: Date.now(),
      };
    }
    await db.putBook(meta);
    await closePdf(doc);
    doc = null;
    hideLoading();
    await openBook(id);
  } catch (e) {
    if (doc) await closePdf(doc);
    hideLoading();
    await db.deleteBook(id).catch(() => {});
    if (String(e && e.message) === 'cancelled') toast('已取消');
    else {
      console.error(e);
      toast('转换失败：' + (e && e.message ? e.message : e), 4000);
    }
  }
}

// ------------------------------------------------------------------ 修改书名
// 自动解析出来的书名偶尔是页眉、文件名的残留；改名只动 meta.title（以及云端的说明），
// 不重新解析，也不碰原 PDF。
let renameId = null;

function openRenameDlg(b) {
  if (!b) return;
  renameId = b.id;
  const inp = $('#renameInput');
  inp.value = b.title || '';
  $('#renameNote').textContent =
    b.github || b.drive
      ? '保存后会一起更新已上传云端的书名；原 PDF 和指纹都不动。'
      : '只改显示的书名；之后上传到云端时会用新名字。';
  $('#renameDlg').classList.remove('hidden');
  setTimeout(() => {
    inp.focus();
    inp.select();
  }, 30);
}

function closeRenameDlg() {
  $('#renameDlg').classList.add('hidden');
  renameId = null;
}

async function saveRenameDlg() {
  const id = renameId;
  if (!id) return;
  const title = $('#renameInput').value.replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!title) return toast('书名不能为空');
  closeRenameDlg();
  const b = await db.getBook(id);
  if (!b || title === b.title) return;
  await patchBookMeta(id, { title });
  if (S.meta && S.meta.id === id) {
    S.meta.title = title;
    $('#bookTitle').textContent = title;
  }
  renderShelf();
  toast('已改名');
  // 云端更新是尽力而为：离线 / 仓库没权限时本机已经改好了，单独提示，不回滚
  renameCloud(b, title).catch((e) => console.warn('云端书名没有更新成功：', e && e.message ? e.message : e));
}

async function renameCloud(b, title) {
  const fails = [];
  if (b.github && b.github.path) {
    const cfg = githubBookCfg();
    if (cfg) {
      try {
        const r = await ghbooks.renameBook(cfg, b.github, title);
        if (r) await patchBookMeta(b.id, { github: Object.assign({}, b.github, { name: r.name || b.github.name }) });
      } catch (e) {
        fails.push('GitHub：' + ghbooks.describeError(e));
      }
    }
  }
  if (b.drive && b.drive.fileId && driveConnected()) {
    try {
      const r = await drive.renameBook(driveCtx(), b.drive, {
        title,
        hash: b.sourceHash || b.drive.hash || '',
        kind: b.kind || 'auto',
        pages: (b.stats && b.stats.pages) || 0,
        stats: b.stats || {},
        parserVersion: b.parserVersion || PARSER_VERSION,
        addedAt: b.addedAt || Date.now(),
        size: b.sourceSize || 0,
      });
      if (r) await patchBookMeta(b.id, { drive: Object.assign({}, b.drive, { name: r.name || b.drive.name }) });
    } catch (e) {
      fails.push('Google Drive：' + drive.describeError(e));
    }
  }
  if (fails.length) toast('本机已改名，云端更新失败——' + fails.join('；'), 6000);
}

/** 比较中英两版图是否像素级相同（纯照片会相同，带翻译标注的不同）。 */
async function markSameImages(book, id) {
  const jobs = [];
  for (const ch of book.chapters) {
    for (const b of ch.blocks) {
      if (!b.imgs || !b.imgs.en || !b.imgs.zh) continue;
      jobs.push(b);
    }
  }
  for (const b of jobs) {
    try {
      const [a, c] = await Promise.all([db.getImage(b.imgs.en.key), db.getImage(b.imgs.zh.key)]);
      if (!a || !c) continue;
      const same = await sameImage(a, c);
      if (same) b.imgs.same = true;
    } catch (e) {
      /* 比较失败就当不同 */
    }
  }
}

function loadBitmap(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('decode'));
    };
    img.src = url;
  });
}

async function sameImage(blobA, blobB) {
  if (Math.abs(blobA.size - blobB.size) / Math.max(blobA.size, blobB.size) > 0.35) return false;
  const [ia, ib] = await Promise.all([loadBitmap(blobA), loadBitmap(blobB)]);
  const W = 512;
  const draw = (img) => {
    const h = Math.max(1, Math.round((img.height / img.width) * W));
    const c = document.createElement('canvas');
    c.width = W;
    c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, W, h);
    return ctx.getImageData(0, 0, W, h).data;
  };
  const da = draw(ia);
  const db2 = draw(ib);
  const n = Math.min(da.length, db2.length);
  let diff = 0;
  for (let i = 0; i < n; i += 4) {
    if (Math.abs(da[i] - db2[i]) > 28 || Math.abs(da[i + 1] - db2[i + 1]) > 28 || Math.abs(da[i + 2] - db2[i + 2]) > 28) diff++;
  }
  const total = n / 4;
  return diff / total < 0.0004;
}

// ------------------------------------------------------------------ 阅读器
async function openBook(id) {
  const meta = await db.getBook(id);
  const book = await db.getContent(id);
  if (!meta || !book) return toast('这本书读不出来了');
  // 进度要在任何东西改它之前读出来：applySettings() → relayout() → updateProgress() 会把
  // S.meta.progress 冲成「当前滚动位置」，而这时候正文还没渲染、阅读器还藏着，量出来的
  // 位置是假的（冷开是 0，热开是最后一块），进度就丢了
  const saved = Math.max(0, Number(meta.progress && meta.progress.index) || 0);
  closeBookUrls();
  // 壳里再塞进来一个 PDF 时阅读器可能还开着：上一本读到的位置还在防抖里没存，先存掉
  if (S.meta) {
    clearTimeout(saveTimer);
    db.putBook(Object.assign({}, S.meta, { lastRead: Date.now() })).catch(() => {});
  }
  S.meta = null; // 打开过程中不让 relayout() / updateProgress() 动到任何一本书的进度
  S.book = book;
  S.chapters = book.chapters;
  S.blocks = [];
  book.chapters.forEach((ch, ci) => ch.blocks.forEach((b) => S.blocks.push(Object.assign(b, { _ci: ci }))));
  // 单语书：没有对照版，强制显示成书本身的语言
  S.forceMode = book.mono ? book.lang || 'en' : null;
  S.notes = await db.listNotes(id).catch(() => []);
  noteIndex();
  applySettings();
  S.meta = meta;
  $('#bookTitle').textContent = meta.title;
  renderReader();
  $('#shelf').classList.add('hidden');
  $('#reader').classList.remove('hidden');
  if (Android) Android.setInReader(true);
  S.offsets = null;
  PG.blockPage = null;
  applyPaging();
  requestAnimationFrame(() => {
    scrollToBlock(saved, false);
    updateProgress();
    loadNear();
  });
}

function closeBookUrls() {
  for (const u of S.urls.values()) URL.revokeObjectURL(u);
  S.urls.clear();
}

function renderReader() {
  const c = $('#content');
  c.innerHTML = '';
  const frag = document.createDocumentFragment();
  let lastPage = 0;
  S.blocks.forEach((b, i) => {
    if (b.page !== lastPage) {
      lastPage = b.page;
      const pm = document.createElement('div');
      pm.className = 'page-mark';
      pm.textContent = `· ${b.page} ·`;
      frag.appendChild(pm);
    }
    const el = blockEl(b, i);
    if (el) frag.appendChild(el);
  });
  c.appendChild(frag);
  observeImages();
  renderToc();
  renderNotes();
}

// KaTeX 只接受纯 LaTeX；模型有时会带着 $...$ / \[...\] 返回，先剥掉。
function cleanLatex(s) {
  return String(s || '')
    .trim()
    .replace(/^\$\$?/, '')
    .replace(/\$\$?$/, '')
    .replace(/^\\\[/, '')
    .replace(/\\\]$/, '')
    .trim();
}

function mountMath(node, latex) {
  try {
    katex.render(cleanLatex(latex), node, {
      displayMode: true,
      throwOnError: false,
      trust: false,
      strict: 'ignore',
    });
    return true;
  } catch (e) {
    console.warn('KaTeX 渲染失败：', e && e.message);
    return false;
  }
}

function appendCaption(el, b) {
  if (!b.caption) return;
  const cap = document.createElement('div');
  cap.className = 'cap' + (b.caption.zh ? '' : ' en-only');
  if (b.caption.zh) {
    const z = document.createElement('span');
    z.className = 'zh';
    z.textContent = b.caption.zh;
    cap.appendChild(z);
  }
  if (b.caption.en) {
    const e = document.createElement('span');
    e.className = 'en';
    e.textContent = b.caption.en;
    cap.appendChild(e);
  }
  el.appendChild(cap);
}

function codeEl(b, i) {
  const el = document.createElement('div');
  el.className = 'blk code';
  el.dataset.i = i;
  const wrap = document.createElement('div');
  wrap.className = 'code-wrap';
  const head = document.createElement('div');
  head.className = 'code-head';
  const lang = document.createElement('span');
  lang.className = 'code-lang';
  lang.textContent = b.lang || 'code';
  const copy = document.createElement('button');
  copy.className = 'txt-btn code-copy';
  copy.textContent = '复制';
  copy.onclick = async (ev) => {
    ev.stopPropagation();
    try {
      await navigator.clipboard.writeText(b.code || '');
      toast('已复制代码');
    } catch (e) {
      toast('复制失败，长按选择代码复制');
    }
  };
  head.append(lang, copy);
  const pre = document.createElement('pre');
  pre.className = 'code-block';
  const code = document.createElement('code');
  code.className = 'code-text';
  code.textContent = b.code || '';
  pre.appendChild(code);
  wrap.append(head, pre);
  el.appendChild(wrap);
  appendAnnos(el, i);
  return el;
}

function blockEl(b, i) {
  const el = document.createElement('div');
  el.className =
    'blk ' + b.type + (b.type === 'h' ? ' h' + (b.level || 2) : '') + (b.num ? ' li-num' : '');
  el.dataset.i = i;

  if (b.type === 'code' && b.code) return codeEl(b, i);

  // AI 复检/OCR 给出 LaTeX 的公式优先用 KaTeX；没有 LaTeX 时仍显示原公式截图
  if (b.type === 'formula' && b.latex) {
    const math = document.createElement('div');
    math.className = 'math-block';
    if (mountMath(math, b.latex)) {
      el.appendChild(math);
      appendCaption(el, b);
      appendAnnos(el, i);
      return el;
    }
    // 解析失败且没有图可退：至少把 LaTeX 原文留下
    if (!b.imgs || (!b.imgs.en && !b.imgs.zh)) {
      const pre = document.createElement('pre');
      pre.className = 'math-raw';
      pre.textContent = b.latex;
      el.appendChild(pre);
      appendCaption(el, b);
      appendAnnos(el, i);
      return el;
    }
  }

  if (b.type === 'fig' || b.type === 'table' || b.type === 'formula') {
    b.imgs = b.imgs || {};
    if (!b.imgs.zh && b.imgs.en) el.classList.add('en-only');
    const sides = [];
    if (b.imgs.zh) sides.push('zh');
    if (b.imgs.en && !b.imgs.same) sides.push('en');
    if (!sides.length && b.imgs.en) sides.push('en');
    for (const side of sides) {
      const wrap = document.createElement('div');
      wrap.className = 'imgwrap';
      wrap.dataset.side = side;
      const img = document.createElement('img');
      img.dataset.key = b.imgs[side].key;
      img.dataset.i = i;
      img.dataset.side = side;
      img.alt = b.type === 'formula' ? '公式' : side === 'zh' ? '插图' : 'Figure';
      img.width = b.imgs[side].w;
      img.height = b.imgs[side].h;
      if (b.type === 'formula') {
        // 公式按原始大小放大 1.5 倍显示（裁剪是 4 倍的图，缩回去才和纸面上差不多大）
        const w = Math.round((b.imgs[side].w / CFG.formulaScale) * 1.5);
        img.style.width = w + 'px';
      }
      wrap.appendChild(img);
      el.appendChild(wrap);
    }
    appendCaption(el, b);
    appendAnnos(el, i);
    return el;
  }

  if (b.zh) {
    const z = document.createElement('span');
    z.className = 'zh';
    z.textContent = b.zh;
    el.appendChild(z);
  }
  if (b.en) {
    if (!b.zh) el.classList.add('en-only'); // 没配到译文，中文模式也得留着
    const e = document.createElement('span');
    e.className = 'en';
    e.textContent = b.en;
    el.appendChild(e);
  }
  if (!b.zh && !b.en) return null;
  applyMarks(el, i);
  return el;
}

// ------------------------------------------------------------------ 高亮 / 评论
const NOTE_COLORS = ['y', 'g', 'b', 'p'];

function newNoteId() {
  return 'n' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function noteIndex() {
  const m = new Map();
  for (const n of S.notes) {
    if (!m.has(n.block)) m.set(n.block, []);
    m.get(n.block).push(n);
  }
  for (const arr of m.values()) arr.sort((a, b) => a.start - b.start || a.end - b.end || a.createdAt - b.createdAt);
  S.noteMap = m;
}

/** 把这一块上的高亮套进 .zh / .en 两个 span 里（重叠的部分合成一段，取最上面那条的颜色）。 */
function applyMarks(el, i) {
  const notes = S.noteMap.get(i);
  if (!notes || !notes.length) return;
  for (const side of ['zh', 'en']) {
    const span = el.querySelector('.' + side);
    const mine = notes.filter((n) => n.side === side);
    if (!span || !mine.length) continue;
    const raw = span.textContent;
    const cut = new Set([0, raw.length]);
    for (const n of mine) {
      cut.add(Math.max(0, Math.min(raw.length, n.start)));
      cut.add(Math.max(0, Math.min(raw.length, n.end)));
    }
    const pts = [...cut].sort((a, b) => a - b);
    const frag = document.createDocumentFragment();
    for (let k = 0; k < pts.length - 1; k++) {
      const a = pts[k];
      const b = pts[k + 1];
      if (b <= a) continue;
      const hits = mine.filter((n) => n.start <= a && n.end >= b);
      const txt = raw.slice(a, b);
      if (!hits.length) {
        frag.appendChild(document.createTextNode(txt));
        continue;
      }
      const m = document.createElement('mark');
      m.className = 'hl hl-' + hits[hits.length - 1].color;
      m.dataset.note = hits.map((n) => n.id).join(',');
      m.textContent = txt;
      frag.appendChild(m);
    }
    span.textContent = '';
    span.appendChild(frag);
  }
  appendAnnos(el, i);
}

/** 段落下面挂评论（设置里关掉「评论」时整块不显示） */
function appendAnnos(el, i) {
  const notes = (S.noteMap.get(i) || []).filter((n) => n.comment && n.comment.trim());
  if (!notes.length) return;
  const box = document.createElement('div');
  box.className = 'anno';
  for (const n of notes) {
    const it = document.createElement('div');
    it.className = 'anno-item hl-' + n.color;
    it.dataset.note = n.id;
    it.textContent = n.comment;
    box.appendChild(it);
  }
  el.appendChild(box);
}

/** 重建某一块（高亮/评论变了之后），图片要重新懒加载 */
function rerenderBlock(i) {
  const c = $('#content');
  const old = c.querySelector(`.blk[data-i="${i}"]`);
  const b = S.blocks[i];
  if (!old || !b) return;
  const el = blockEl(b, i);
  if (!el) return;
  old.replaceWith(el);
  S.offsets = null;
  observeImages();
  loadNear();
  if (pagingOn()) {
    measurePaging();
    showPageInd();
  }
}

/** 批量重建若干块（导入批注时用）：observeImages / loadNear / 测量只做一次，
 *  循环调 rerenderBlock 会对全书反复量，手机上会卡 */
function rerenderBlocks(idx) {
  const c = $('#content');
  for (const i of idx) {
    const old = c.querySelector(`.blk[data-i="${i}"]`);
    const b = S.blocks[i];
    if (!old || !b) continue;
    const el = blockEl(b, i);
    if (el) old.replaceWith(el);
  }
  S.offsets = null;
  observeImages();
  loadNear();
  if (pagingOn()) {
    measurePaging();
    showPageInd();
  }
}

// ---- 选中文字
function offsetIn(span, node, off) {
  const r = document.createRange();
  r.selectNodeContents(span);
  r.setEnd(node, off);
  return r.toString().length;
}

function sideSpan(node) {
  const el = node.nodeType === 1 ? node : node.parentElement;
  if (!el || !el.closest) return null;
  const sp = el.closest('.zh, .en');
  return sp && sp.parentElement && sp.parentElement.classList.contains('blk') ? sp : null;
}

/** 当前选区如果落在同一段的 .zh / .en 里，就返回它的锚点信息 */
function selInfo() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  const txt = r.toString();
  if (!txt.trim()) return null;
  const c = $('#content');
  if (!c.contains(r.commonAncestorContainer)) return null;
  // 选区碰到评论框 / 图注一律不算：下面的兜底分支会造出一条「盖住整块、摘录却是评论
  // 文字」的假批注，这种批注导出后在别的设备上永远对不上
  const inBox = (n) => {
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    return !!(el && el.closest && el.closest('.anno, .cap'));
  };
  if (inBox(r.startContainer) || inBox(r.endContainer) || inBox(r.commonAncestorContainer)) return null;
  let s1 = sideSpan(r.startContainer);
  let s2 = sideSpan(r.endContainer);
  if (!s1 || !s2) {
    // 三击选中整段时，端点可能落在块元素上：退回到这一块的第一个/最后一个语言 span
    const host = r.commonAncestorContainer.nodeType === 1 ? r.commonAncestorContainer : r.commonAncestorContainer.parentElement;
    const blk = host && host.closest ? host.closest('.blk') : null;
    const spans = blk ? [...blk.children].filter((x) => x.classList.contains('zh') || x.classList.contains('en')) : [];
    if (!spans.length) return null;
    if (!s1) s1 = spans[0];
    if (!s2) s2 = spans[spans.length - 1];
  }
  if (s1 !== s2) return { cross: true };
  const blk = s1.parentElement;
  const a = s1.contains(r.startContainer) ? offsetIn(s1, r.startContainer, r.startOffset) : 0;
  const b = s1.contains(r.endContainer) ? offsetIn(s1, r.endContainer, r.endOffset) : s1.textContent.length;
  if (a === b) return null;
  return {
    span: s1,
    block: Number(blk.dataset.i),
    side: s1.classList.contains('zh') ? 'zh' : 'en',
    start: Math.min(a, b),
    end: Math.max(a, b),
    text: txt,
  };
}

function hideSelBar() {
  const bar = $('#selBar');
  if (bar) bar.classList.add('hidden');
  S.sel = null;
}

function showSelBar(info) {
  const bar = $('#selBar');
  S.sel = info;
  bar.querySelectorAll('.dot').forEach((d) => d.classList.toggle('on', d.dataset.color === S.selColor));
  // 位置由 CSS 钉在屏幕底部，不跟着选区走：系统自己的复制菜单就在选区上方，
  // 工具条放那儿会被它盖住（z-index 拦不住，菜单是 Android 框架画的浮层）
  bar.classList.remove('hidden');
}

function updateSel() {
  if ($('#reader').classList.contains('hidden')) return;
  const info = selInfo();
  if (!info) return;
  if (info.cross) {
    hideSelBar();
    return toast('一次只能高亮同一段里的文字');
  }
  showSelBar(info);
}

let selTimer = null;
function scheduleSel() {
  clearTimeout(selTimer);
  selTimer = setTimeout(updateSel, 260);
}

// 注意：这里必须同步做完界面上的事（清选区、隐藏工具条、重画），
// 否则 pointerup 会再跑一次 updateSel，把同一条高亮建两遍。
function addNote(info, color, withComment) {
  if (!S.meta || !info) return;
  if (sync.isSyncing()) return toast('正在同步，稍等一下');
  const n = {
    id: newNoteId(),
    bookId: S.meta.id,
    block: info.block,
    side: info.side,
    start: info.start,
    end: info.end,
    text: info.text.replace(/\s+/g, ' ').trim(),
    color,
    comment: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  S.notes.push(n);
  noteIndex();
  hideSelBar();
  window.getSelection().removeAllRanges();
  rerenderBlock(n.block);
  renderNotes();
  db.putNote(n).catch(() => {});
  if (withComment) openNoteDlg(n);
  else toast('已高亮');
}

// ---- 点高亮后的气泡
let popNote = null;

function hideNotePop() {
  const pop = $('#notePop');
  if (pop) pop.classList.add('hidden');
  popNote = null;
}

function openNotePop(target) {
  const ids = String(target.dataset.note || '').split(',').filter(Boolean);
  const n = S.notes.find((x) => x.id === ids[0]);
  if (!n) return;
  hideSelBar();
  popNote = n;
  const pop = $('#notePop');
  $('#notePopQ').textContent = n.text;
  const cm = $('#notePopC');
  cm.textContent = n.comment || '还没有评论';
  cm.classList.toggle('none', !n.comment);
  pop.querySelectorAll('.dot').forEach((d) => d.classList.toggle('on', d.dataset.color === n.color));
  pop.querySelector('[data-act=edit]').textContent = n.comment ? '改评论' : '写评论';
  pop.classList.remove('hidden');
  const r = target.getBoundingClientRect();
  const pw = pop.offsetWidth;
  const ph = pop.offsetHeight;
  let left = r.left + r.width / 2 - pw / 2;
  left = Math.max(8, Math.min(window.innerWidth - pw - 8, left));
  let top = r.bottom + 8;
  if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 8);
  pop.style.left = Math.round(left) + 'px';
  pop.style.top = Math.round(top) + 'px';
}

function setNoteColor(n, color) {
  if (!n || n.color === color) return;
  if (sync.isSyncing()) return toast('正在同步，稍等一下');
  n.color = color;
  n.updatedAt = Date.now();
  rerenderBlock(n.block);
  renderNotes();
  db.putNote(n).catch(() => {});
}

function removeNote(n) {
  if (!n) return;
  if (sync.isSyncing()) return toast('正在同步，稍等一下');
  // 删之前先留一条删除记录（墓碑）：别的设备同步时靠摘录 + 前后文把同一条也删掉，
  // 不留的话 A 上删掉的批注，B 同步时又会被推回来
  if (S.meta && n.text) {
    const t = nio.tombstoneOf(n, S.blocks);
    if (t) {
      const list = (Array.isArray(S.meta.tombstones) ? S.meta.tombstones : []).concat(t);
      list.sort((a, b) => (a.deletedAt || 0) - (b.deletedAt || 0));
      S.meta.tombstones = list.slice(-nio.MAX_TOMBSTONES);
      db.putBook(S.meta).catch(() => {});
    }
  }
  S.notes = S.notes.filter((x) => x.id !== n.id);
  noteIndex();
  hideNotePop();
  rerenderBlock(n.block);
  renderNotes();
  db.deleteNote(n.id).catch(() => {});
  toast('已删除');
}

// ---- 写评论
let dlgNote = null;

function openNoteDlg(n) {
  dlgNote = n;
  $('#noteDlgQ').textContent = n.text;
  const ta = $('#noteDlgText');
  ta.value = n.comment || '';
  $('#noteDlg').classList.remove('hidden');
  setTimeout(() => ta.focus(), 60);
}

function closeNoteDlg() {
  $('#noteDlg').classList.add('hidden');
  dlgNote = null;
}

function saveNoteDlg() {
  const n = dlgNote;
  if (!n) return closeNoteDlg();
  // 早退但不关弹层：同步完再点保存，别把用户刚打的字丢了
  if (sync.isSyncing()) return toast('正在同步，稍等一下');
  n.comment = $('#noteDlgText').value.trim();
  n.updatedAt = Date.now();
  closeNoteDlg();
  rerenderBlock(n.block);
  renderNotes();
  db.putNote(n).catch(() => {});
  toast(n.comment ? '评论已保存' : '评论已清空');
}

// ---- 抽屉里的批注列表
function renderNotes() {
  const list = $('#noteList');
  if (!list) return;
  const tab = $('#tabNotes');
  if (tab) tab.textContent = S.notes.length ? `批注 ${S.notes.length}` : '批注';
  list.innerHTML = '';
  if (!S.notes.length) {
    const e = document.createElement('div');
    e.className = 'note-empty';
    e.textContent = '还没有批注。长按（或用鼠标拖选）正文里的一段文字，就能高亮或者写评论。';
    list.appendChild(e);
    return;
  }
  for (const n of S.notes) {
    const btn = document.createElement('button');
    btn.className = 'note-item hl-' + n.color;
    const q = document.createElement('div');
    q.className = 'q';
    q.textContent = n.text;
    btn.appendChild(q);
    if (n.comment) {
      const c = document.createElement('div');
      c.className = 'c';
      c.textContent = n.comment;
      btn.appendChild(c);
    }
    btn.onclick = () => {
      closePanels();
      scrollToBlock(n.block, true);
      flashNote(n.id);
    };
    list.appendChild(btn);
  }
}

function flashNote(id) {
  setTimeout(() => {
    document.querySelectorAll('#content mark.hl').forEach((m) => {
      if (!String(m.dataset.note || '').split(',').includes(id)) return;
      m.classList.remove('flash');
      void m.offsetWidth;
      m.classList.add('flash');
    });
  }, 350);
}

function setTab(tab) {
  document.querySelectorAll('#drawerTabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  $('#tocList').classList.toggle('hidden', tab !== 'toc');
  $('#noteList').classList.toggle('hidden', tab !== 'notes');
  const tools = $('#noteTools');
  if (tools) tools.classList.toggle('hidden', tab !== 'notes');
  if (tab === 'notes') renderNotes();
}

// ---- 批注的导出 / 导入（把这一本书的批注搬到另一台设备上）
function exportNotes() {
  if (!S.meta) return;
  if (!S.notes.length) return toast('这本书还没有批注');
  const json = nio.serialize(nio.buildExport(S.meta, S.blocks, S.notes));
  const name = nio.fileNameFor(S.meta);
  // 壳里没有 DownloadListener，<a download> 下不了东西，得走系统「另存为」，结果由 onNotesSaved 回报
  if (Android && Android.saveFile) return Android.saveFile(name, json);
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000); // 立刻 revoke 的话有些浏览器会把下载取消掉
  toast(`已导出 ${S.notes.length} 条批注`);
}

let importing = false;

function importNotes() {
  if (!S.meta) return;
  if (importing) return toast('正在导入…');
  if (Android && Android.pickNotes) return Android.pickNotes(); // 壳里走系统文件选择器，结果由 onNotesPicked 回报
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = '.json,application/json';
  inp.onchange = async () => {
    const f = inp.files[0];
    if (f) applyNotesFile(await f.text(), f.name);
  };
  inp.click();
}

async function applyNotesFile(text) {
  if (importing) return;
  if (sync.isSyncing()) return toast('正在同步，稍等一下');
  const bookId = S.meta && S.meta.id;
  if (!bookId) return toast('先打开一本书');
  const bookTitle = S.meta.title || '';
  importing = true;
  try {
    const parsed = nio.parseImport(text);
    if (parsed.error) return toast(parsed.error, 3200);
    const { file, bad } = parsed;
    if (!file.notes.length) return toast(bad ? '文件里没有可用的批注' : '这份文件里没有批注');
    const idx = currentIndex(); // 改 DOM 之前先记下读到哪儿：批注会把块撑高，页码会漂
    const plan = nio.planMerge(S.notes, file.notes, S.blocks);
    const same = !file.book.fingerprint || file.book.fingerprint === nio.bookFingerprint(S.blocks);
    if (!same && !plan.add.length && !plan.update.length) {
      return toast(`这份批注来自《${file.book.title || '另一本书'}》，和这本书对不上，没有导入`, 4200);
    }
    const fresh = plan.add.map((n) => ({ ...n, id: newNoteId(), bookId }));
    // 选文件、读文件都是异步的，这中间书可能被切走 / 删掉
    if (!S.meta || S.meta.id !== bookId) return toast('书已经切走了，批注没有导入');
    // 先落库，写成功了再动内存和界面——反过来会留下「界面上有、重开就没」的批注
    await db.putNotes(fresh.concat(plan.update));
    // 写库这一下里书也可能被切走：这时候 S.notes 已经是另一本书的了，别去动它
    // （批注已经写进原来那本书的库里，切回去会从库里重新读出来）
    if (!S.meta || S.meta.id !== bookId) return toast(`已导入到《${bookTitle}》，切回去就能看到`, 4200);
    const patched = new Map(plan.update.map((n) => [n.id, n]));
    S.notes = S.notes.map((n) => patched.get(n.id) || n).concat(fresh);
    S.notes.sort((a, b) => a.block - b.block || a.start - b.start || a.createdAt - b.createdAt);
    noteIndex();
    rerenderBlocks(new Set(fresh.concat(plan.update).map((n) => n.block)));
    applyPaging();
    scrollToBlock(idx, false);
    updateProgress();
    renderNotes();
    const parts = [];
    if (!same) parts.push(`来自《${file.book.title || '另一本书'}》`);
    parts.push(`导入 ${fresh.length} 条`);
    if (plan.update.length) parts.push(`补全 ${plan.update.length} 条`);
    if (plan.skipped) parts.push(`跳过 ${plan.skipped} 条重复`);
    if (plan.unmatched) parts.push(`${plan.unmatched} 条没对上`);
    if (bad) parts.push(`${bad} 条格式不对`);
    toast(parts.join('，'), 4200);
  } catch (e) {
    console.error(e);
    toast('导入失败：' + (e && e.message ? e.message : e), 4000);
  } finally {
    importing = false;
  }
}

// ---- 批注同步：一个私仓管书架上所有书的批注
function syncCfg() {
  const s = (S.settings && S.settings.sync) || {};
  const owner = String(s.owner || '').trim();
  const repo = String(s.repo || '').trim();
  const token = String(s.token || '').trim();
  const prefix = gs.normalizePrefix(s.prefix);
  if (!owner || !repo || !token || !prefix) return null;
  const apiBase = String(s.apiBase || '').trim() || 'https://api.github.com';
  return { owner, repo, token, prefix, apiBase, branch: String(s.branch || '').trim() };
}

function syncHooks() {
  return {
    newNoteId,
    onProgress: (t) => toast(t, 60000),
    // 正在读的那本必须原地改 S.meta：backToShelf / 进度防抖里的 putBook 会把墓碑冲掉
    patchMeta: async (id, fields) => {
      if (S.meta && S.meta.id === id) {
        Object.assign(S.meta, fields);
        await db.putBook(S.meta).catch(() => {});
        return;
      }
      const m = await db.getBook(id);
      if (!m) return;
      Object.assign(m, fields);
      await db.putBook(m).catch(() => {});
    },
  };
}

function syncFail(e) {
  if (!(e && e.kind)) console.error(e); // 预期里的网络错误（401 / 409…）已经给用户看过话了，不刷控制台
  toast('同步失败：' + gs.describeError(e), 4500);
}

async function syncAll() {
  const cfg = syncCfg();
  if (!cfg) return openSyncDlg('all');
  if (sync.isSyncing()) return toast('正在同步…');
  toast('正在同步…', 60000);
  try {
    const res = await sync.runSync({ cfg, hooks: syncHooks() });
    if (res.error) return toast(res.error);
    toast(res.summary, 5200);
  } catch (e) {
    syncFail(e);
  }
}

async function syncBook() {
  if (!S.meta) return;
  const cfg = syncCfg();
  if (!cfg) return openSyncDlg('book');
  if (sync.isSyncing()) return toast('正在同步…');
  const bookId = S.meta.id;
  const bookTitle = S.meta.title || '';
  const idx = currentIndex(); // 改 DOM 之前先记下读到哪儿：批注会把块撑高，页码会漂
  toast('正在同步…', 60000);
  try {
    const res = await sync.runSync({ cfg, bookIds: [bookId], hooks: syncHooks() });
    if (res.error) return toast(res.error);
    // 选书、切书都是异步的，这中间书可能被切走 / 删掉
    if (!S.meta || S.meta.id !== bookId) return toast(`已同步《${bookTitle}》，切回去就能看到`, 4200);
    // 以库为准重读一遍，不信计划里的内存对象
    S.notes = await db.listNotes(bookId);
    noteIndex();
    const mine = res.books.find((b) => b.id === bookId);
    const changed = new Set((mine && mine.changed) || []);
    if (changed.size) rerenderBlocks(changed);
    applyPaging();
    scrollToBlock(idx, false);
    updateProgress();
    renderNotes();
    toast(res.summary, 5200);
  } catch (e) {
    syncFail(e);
  }
}

// ---- 同步配置弹层（书架上也能开，所以用 .dlg 那套而不是挂在 #reader 上的抽屉）
let syncAfter = null; // 关掉弹层后要同步什么：'all' 整个书架 / 'book' 当前这本
let syncBusy = false;

function syncNote(msg, isErr) {
  const el = $('#syncNote');
  if (!el) return;
  el.textContent = msg || '';
  el.classList.toggle('err', !!isErr);
}

function openSyncDlg(after) {
  syncAfter = after || 'all';
  const s = (S.settings && S.settings.sync) || {};
  $('#syncRepo').value = s.owner && s.repo ? s.owner + '/' + s.repo : s.repo || '';
  $('#syncBranch').value = s.branch || '';
  $('#syncPrefix').value = s.prefix || 'readin-notes';
  $('#syncApi').value = s.apiBase || 'https://api.github.com';
  $('#syncToken').value = s.token || '';
  syncNote('');
  $('#syncDlg').classList.remove('hidden');
}

function closeSyncDlg() {
  $('#syncDlg').classList.add('hidden');
  syncAfter = null;
}

function readSyncDlg() {
  const pr = gs.parseRepo($('#syncRepo').value);
  if (!pr) return { error: '仓库要写成 owner/repo，或者直接粘 GitHub 网址' };
  const prefix = gs.normalizePrefix($('#syncPrefix').value);
  if (!prefix) return { error: '路径前缀里有不合法的字符' };
  const apiBase = $('#syncApi').value.trim() || 'https://api.github.com';
  if (!/^https?:\/\//i.test(apiBase)) return { error: 'API 地址要以 https:// 开头' };
  const token = $('#syncToken').value.trim();
  if (!token) return { error: '还没有填 Token' };
  return { cfg: { owner: pr.owner, repo: pr.repo, branch: $('#syncBranch').value.trim(), prefix, apiBase, token } };
}

async function testSyncDlg() {
  if (syncBusy) return;
  const r = readSyncDlg();
  if (r.error) return syncNote(r.error, true);
  syncBusy = true;
  syncNote('正在连接…');
  try {
    const info = await gs.testConnection(r.cfg);
    const parts = [`连上了 ${info.fullName}`, info.isPrivate ? '私仓' : '公开仓库', `默认分支 ${info.defaultBranch || '（还没有）'}`, `${info.files} 份批注文件`];
    if (!info.canPush) parts.push('但这个 Token 看起来没有写权限');
    syncNote(parts.join('，'), !info.canPush);
  } catch (e) {
    syncNote(gs.describeError(e), true);
  } finally {
    syncBusy = false;
  }
}

function saveSyncDlg(andSync) {
  const r = readSyncDlg();
  if (r.error) return syncNote(r.error, true);
  S.settings.sync = { ...r.cfg };
  saveSettings();
  const after = syncAfter;
  closeSyncDlg();
  if (after === 'cloud') {
    S.settings.cloud = 'github';
    saveSettings();
    openDriveDlg({ kind: 'github' });
    const pending = pendingUploadId;
    pendingUploadId = null;
    if (pending) uploadLocalBookById(pending);
    if (!andSync) return toast('GitHub 配置已保存');
    return syncAll();
  }
  if (andSync && after) return after === 'book' ? syncBook() : syncAll();
  toast('同步配置已保存');
}

// ------------------------------------------------------------------ 云书架（GitHub / Google Drive）
// 书的原 PDF 存在用户自己的 GitHub 私仓或 Drive 里，批注始终走 GitHub。
// 当前后端由 cloudKind() 决定；Drive 认证用 device flow，见 driveauth.js 顶部。
let cloudBusy = false;
let driveAuthCtrl = null;
let driveAuthGen = 0;
let driveCodeUrl = '';
let driveCodeText = '';
let cloudListSeq = 0;
let remoteBooks = [];
let remoteKind = 'drive'; // remoteBooks 属于哪个后端，GitHub / Drive 的列表不能混着用
let pendingUploadId = null;

function cloudKindLabel(kind) {
  return kind === 'drive' ? 'Google Drive' : 'GitHub';
}

/** 书库后端。没手动选过时：配了 Drive 就用 Drive（老用户），否则默认 GitHub。 */
function cloudKind() {
  const saved = S.settings && S.settings.cloud;
  if (saved === 'github' || saved === 'drive') return saved;
  const d = driveCfg();
  if (d && (d.refreshToken || d.clientId)) return 'drive';
  return 'github';
}

/** GitHub 书库复用批注同步那套仓库 / Token / 前缀。 */
function githubBookCfg() {
  return syncCfg();
}

function cloudConfigured() {
  return !!(githubBookCfg() || driveConnected());
}

function driveCfg() {
  const d = (S.settings && S.settings.drive) || {};
  const clientId = String(d.clientId || '').trim();
  if (!clientId) return null;
  return {
    clientId,
    clientSecret: String(d.clientSecret || '').trim(),
    oauthBase: String(d.oauthBase || '').trim() || 'https://oauth2.googleapis.com',
    apiBase: String(d.apiBase || '').trim() || 'https://www.googleapis.com',
    refreshToken: String(d.refreshToken || ''),
    accessToken: String(d.accessToken || ''),
    expiresAt: Number(d.expiresAt) || 0,
    email: String(d.email || ''),
    folderId: String(d.folderId || ''),
  };
}

function driveConnected() {
  const c = driveCfg();
  return !!(c && c.refreshToken);
}

function driveCtx() {
  const cfg = driveCfg();
  if (!cfg) return null;
  return {
    cfg,
    save: (patch) => {
      if (!S.settings.drive) S.settings.drive = { ...DEF.drive };
      Object.assign(S.settings.drive, patch);
      saveSettings();
    },
  };
}

function driveNote(msg, isErr) {
  const el = $('#driveNote');
  if (!el) return;
  el.textContent = msg || '';
  el.classList.toggle('err', !!isErr);
}

function ghBookNote(msg, isErr) {
  const el = $('#ghBookNote');
  if (!el) return;
  el.textContent = msg || '';
  el.classList.toggle('err', !!isErr);
}

function updateDriveDlg() {
  const connected = driveConnected();
  const email = (S.settings.drive && S.settings.drive.email) || '';
  $('#driveStatus').textContent = connected ? `已连接${email ? ' · ' + email : ''}` : '还没有连接';
  $('#driveStatus').classList.toggle('ok', connected);
  $('#driveConnected').classList.toggle('hidden', !connected);
  $('#driveDisconnected').classList.toggle('hidden', connected);
  $('#driveConnect').textContent = connected ? '重新授权' : '连接 Google Drive';
  if (!connected && remoteKind === 'drive') {
    remoteBooks = [];
    $('#driveList').innerHTML = '';
  }
}

function updateGithubDlg() {
  const cfg = githubBookCfg();
  const el = $('#ghBookStatus');
  if (!el) return;
  el.textContent = cfg ? `仓库 ${cfg.owner}/${cfg.repo}${cfg.branch ? ' · ' + cfg.branch : ''}` : '还没有配置 GitHub 仓库';
  el.classList.toggle('ok', !!cfg);
}

/** 切换书库后端：把选择记到本机设置里，再按新后端刷新列表。 */
function updateCloudDlg(kind) {
  const active = kind || cloudKind();
  for (const b of $('#cloudTabs').querySelectorAll('button')) {
    b.classList.toggle('on', b.dataset.cloud === active);
  }
  $('#ghBookPane').classList.toggle('hidden', active !== 'github');
  $('#drivePane').classList.toggle('hidden', active !== 'drive');
  $('#ghConfigFoot').classList.toggle('hidden', active !== 'github');
  $('#driveConnect').classList.toggle('hidden', active !== 'drive');
  updateDriveDlg();
  updateGithubDlg();
}

function setCloudKind(kind) {
  if (kind !== 'github' && kind !== 'drive') return;
  S.settings.cloud = kind;
  saveSettings();
  remoteBooks = [];
  remoteKind = kind;
  $('#ghBookList').innerHTML = '';
  $('#driveList').innerHTML = '';
  ghBookNote('');
  driveNote('');
  updateCloudDlg(kind);
  if (kind === 'github') {
    if (githubBookCfg()) refreshRemoteList('github');
    else ghBookNote('还没有配置 GitHub 仓库。点下面的「GitHub 设置」填仓库和 Token。');
  } else if (driveConnected()) {
    refreshRemoteList('drive');
  }
}

// 只用于「重新打开弹层、马上要显示错误」的场景：刷新会把刚写的错误提示冲掉
function openDriveDlg({ refresh = true, kind = null } = {}) {
  const d = (S.settings && S.settings.drive) || {};
  $('#driveClientId').value = d.clientId || '';
  $('#driveClientSecret').value = d.clientSecret || '';
  driveNote('');
  ghBookNote('');
  $('#driveDlg').classList.remove('hidden');
  const active = kind || cloudKind();
  updateCloudDlg(active);
  if (!refresh) return;
  if (active === 'github' && githubBookCfg()) refreshRemoteList('github');
  else if (active === 'drive' && driveConnected()) refreshRemoteList('drive');
}

function closeDriveDlg() {
  $('#driveDlg').classList.add('hidden');
  pendingUploadId = null;
}

function readDriveDlg() {
  const clientId = $('#driveClientId').value.trim();
  const clientSecret = $('#driveClientSecret').value.trim();
  if (!clientId) return { error: '还没有填 Client ID。先去 Google Cloud Console 建一个 OAuth 客户端' };
  if (!clientSecret) return { error: '还没有填 Client secret' };
  if (!S.settings.drive) S.settings.drive = { ...DEF.drive };
  S.settings.drive.clientId = clientId;
  S.settings.drive.clientSecret = clientSecret;
  saveSettings();
  return { cfg: driveCfg() };
}

function setCloudProgress(done, total) {
  if (!total) return;
  const pct = Math.min(100, Math.round((done / total) * 100));
  $('#loadingBar').style.width = pct + '%';
  $('#loadingText').textContent = `${formatBytes(done)} / ${formatBytes(total)}`;
}

function showDriveCode(dev) {
  driveCodeUrl = dev.verificationUrl || 'https://www.google.com/device';
  driveCodeText = dev.userCode || '';
  $('#driveUserCode').textContent = driveCodeText || '（没有拿到代码）';
  const a = $('#driveVerifyUrl');
  a.textContent = driveCodeUrl;
  a.href = driveCodeUrl;
  const st = $('#driveCodeStatus');
  st.textContent = '打开下面的地址，输入代码并同意授权。这个窗口会自动关闭。';
  st.classList.remove('err');
  $('#driveCodeDlg').classList.remove('hidden');
}

function closeDriveCodeDlg(abort = true) {
  $('#driveCodeDlg').classList.add('hidden');
  if (abort) {
    driveAuthGen++; // 让还在跑的那次轮询闭嘴
    if (driveAuthCtrl) {
      driveAuthCtrl.abort();
      driveAuthCtrl = null;
    }
  }
}

async function connectDrive() {
  if (cloudBusy) return;
  const r = readDriveDlg();
  if (r.error) return driveNote(r.error, true);
  const ctx = driveCtx();
  cloudBusy = true;
  driveNote('正在向 Google 申请授权代码…');
  try {
    const dev = await driveauth.requestDeviceCode(ctx.cfg);
    showDriveCode(dev);
    driveAuthGen++;
    const gen = driveAuthGen;
    driveAuthCtrl = new AbortController();
    const tok = await driveauth.pollDeviceToken(ctx.cfg, dev, {
      signal: driveAuthCtrl.signal,
      onStatus: (s) => {
        if (gen !== driveAuthGen) return;
        $('#driveCodeStatus').textContent = s === 'slow' ? 'Google 让我们慢一点，继续等…' : '等待你在浏览器里确认…';
      },
    });
    if (gen !== driveAuthGen) return;
    const old = (S.settings.drive && S.settings.drive.refreshToken) || '';
    S.settings.drive = {
      ...(S.settings.drive || DEF.drive),
      refreshToken: tok.refreshToken || old,
      accessToken: tok.accessToken,
      expiresAt: tok.expiresAt,
      email: driveauth.emailFromIdToken(tok.idToken) || (S.settings.drive && S.settings.drive.email) || '',
      folderId: '', // 重新授权后账号可能换了，缓存的文件夹 id 不能再信
      connectedAt: Date.now(),
    };
    S.settings.cloud = 'drive'; // 这次是从 Drive 页签连的，之后云书架默认还显示 Drive
    saveSettings();
    closeDriveCodeDlg(false);
    updateCloudDlg('drive');
    cloudBusy = false; // 下面可能马上要接着上传，别让上传被这个锁挡住
    const pending = pendingUploadId;
    pendingUploadId = null;
    toast('已连接 Google Drive');
    await refreshRemoteList('drive');
    if (pending) uploadLocalBookById(pending);
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    const msg = drive.describeError(e);
    driveNote(msg, true);
    if (!$('#driveCodeDlg').classList.contains('hidden')) {
      $('#driveCodeStatus').textContent = msg;
      $('#driveCodeStatus').classList.add('err');
    }
  } finally {
    cloudBusy = false;
    driveAuthCtrl = null;
  }
}

function disconnectDrive() {
  if (!confirm('断开 Google Drive？云端文件不会删，重新连接后还能看到。')) return;
  if (S.settings.drive) {
    Object.assign(S.settings.drive, { refreshToken: '', accessToken: '', expiresAt: 0, email: '', folderId: '', connectedAt: 0 });
  }
  saveSettings();
  if (remoteKind === 'drive') {
    remoteBooks = [];
    $('#driveList').innerHTML = '';
  }
  updateCloudDlg('drive');
  driveNote('已断开。本机的书和批注都不受影响');
}

async function copyDeviceCode() {
  const text = [driveCodeText, driveCodeUrl].filter(Boolean).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    toast('已复制');
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast('已复制');
    } catch (e2) {
      toast('复制失败，手动记一下代码');
    }
    ta.remove();
  }
}

function openDriveExternal() {
  if (!driveCodeUrl) return;
  if (Android && Android.openUrl) return Android.openUrl(driveCodeUrl);
  window.open(driveCodeUrl, '_blank', 'noopener');
}

async function refreshRemoteList(kind) {
  kind = kind || cloudKind();
  const seq = ++cloudListSeq;
  remoteKind = kind;
  if (kind === 'github') {
    const cfg = githubBookCfg();
    if (!cfg) {
      remoteBooks = [];
      $('#ghBookList').innerHTML = '';
      return ghBookNote('还没有配置 GitHub 仓库。点下面的「GitHub 设置」填仓库和 Token。', true);
    }
    $('#ghBookList').innerHTML = '<div class="cloud-empty">正在读取 GitHub 书库…</div>';
    try {
      const list = await ghbooks.listBooks(cfg);
      if (seq !== cloudListSeq) return;
      remoteBooks = list;
      await renderRemoteList('github', list, seq);
      if (seq !== cloudListSeq) return;
      ghBookNote(list.length ? `云端 ${list.length} 本` : '云端还没有书');
    } catch (e) {
      if (seq !== cloudListSeq) return;
      remoteBooks = [];
      $('#ghBookList').innerHTML = '';
      ghBookNote(ghbooks.describeError(e), true);
    }
    return;
  }

  const ctx = driveCtx();
  if (!ctx || !driveConnected()) return;
  $('#driveList').innerHTML = '<div class="cloud-empty">正在读取云书架…</div>';
  try {
    const list = await drive.listBooks(ctx);
    if (seq !== cloudListSeq) return;
    remoteBooks = list;
    await renderRemoteList('drive', list, seq);
    if (seq !== cloudListSeq) return;
    driveNote(list.length ? `云端 ${list.length} 本` : '云端还没有书');
  } catch (e) {
    if (seq !== cloudListSeq) return;
    remoteBooks = [];
    $('#driveList').innerHTML = '';
    driveNote(drive.describeError(e), true);
  }
}

async function renderRemoteList(kind, list = remoteBooks, seq = cloudListSeq) {
  kind = kind || remoteKind;
  const local = await db.listBooks();
  if (seq !== cloudListSeq) return; // 等 db 的时候用户切了后端：别把旧列表画进新页签
  const byHash = new Map();
  for (const b of local) {
    if (b.sourceHash) byHash.set(b.sourceHash, b);
    if (b.drive && b.drive.fileId) byHash.set('id:' + b.drive.fileId, b);
    if (b.github && b.github.path) byHash.set('id:' + b.github.path, b);
  }
  const box = kind === 'github' ? $('#ghBookList') : $('#driveList');
  box.innerHTML = '';
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'cloud-empty';
    empty.textContent = kind === 'github' ? 'GitHub 书库还没有书。点书架上的 ☁ 上传。' : '云端还没有书。点书架上的 ☁ 上传。';
    box.appendChild(empty);
    return;
  }
  for (const r of list) {
    const row = document.createElement('div');
    row.className = 'cloud-item';
    const main = document.createElement('div');
    main.className = 'cloud-main';
    const name = document.createElement('div');
    name.className = 'cloud-name';
    name.textContent = r.title || r.name || '未命名';
    const sub = document.createElement('div');
    sub.className = 'cloud-sub';
    const when = r.modifiedAt ? new Date(r.modifiedAt).toLocaleDateString() : '';
    sub.textContent = [formatBytes(r.size), when, r.pages ? `${r.pages} 页` : ''].filter(Boolean).join(' · ');
    main.append(name, sub);
    const hit = byHash.get(r.hash) || byHash.get('id:' + r.fileId);
    const act = document.createElement('button');
    act.className = 'txt-btn';
    if (hit) {
      act.textContent = '已在书架';
      act.disabled = true;
    } else {
      act.textContent = '下载';
      act.dataset.download = r.fileId;
    }
    const del = document.createElement('button');
    del.className = 'txt-btn danger';
    del.textContent = '删除';
    del.dataset.del = r.fileId;
    row.append(main, act, del);
    box.appendChild(row);
  }
}

function remoteByFileId(id) {
  return remoteBooks.find((r) => r.fileId === id) || null;
}

async function downloadRemote(item) {
  if (!item || cloudBusy) return;
  const kind = item.backend === 'github' ? 'github' : 'drive';
  const label = cloudKindLabel(kind);
  cloudBusy = true;
  closeDriveDlg();
  showLoading(`正在从 ${label} 下载…`);
  setCloudProgress(0, item.size);
  try {
    let got;
    if (kind === 'github') {
      const cfg = githubBookCfg();
      if (!cfg) throw new gs.GhError('validation', '先配置 GitHub 仓库');
      got = await ghbooks.downloadBook(cfg, item, setCloudProgress);
    } else {
      const ctx = driveCtx();
      if (!ctx || !driveConnected()) throw new Error('先连接 Google Drive');
      got = await drive.downloadBook(ctx, item, setCloudProgress);
    }
    hideLoading();
    const name = item.name || (item.title ? item.title + '.pdf' : 'book.pdf');
    await importPdf({ bytes: got.bytes, name, title: item.title || '', ...(kind === 'github' ? { github: item } : { drive: item }), kind: item.kind || 'auto' });
  } catch (e) {
    hideLoading();
    const msg = kind === 'github' ? ghbooks.describeError(e) : drive.describeError(e);
    toast('下载失败：' + msg, 4500);
    openDriveDlg({ refresh: false, kind });
    if (kind === 'github') ghBookNote(msg, true);
    else driveNote(msg, true);
  } finally {
    cloudBusy = false;
  }
}

async function patchBookMeta(id, fields) {
  if (S.meta && S.meta.id === id) {
    Object.assign(S.meta, fields);
    await db.putBook(S.meta).catch(() => {});
    return S.meta;
  }
  const m = await db.getBook(id);
  if (!m) return null;
  Object.assign(m, fields);
  await db.putBook(m).catch(() => {});
  return m;
}

function onCloudBook(b) {
  const kind = cloudKind();
  if (kind === 'github') {
    if (!githubBookCfg()) {
      pendingUploadId = b.id;
      openDriveDlg({ kind: 'github' });
      ghBookNote('先配置 GitHub 仓库，配好后会自动上传这本', false);
      return;
    }
    uploadLocalBook(b, { kind });
    return;
  }
  if (!driveConnected()) {
    pendingUploadId = b.id;
    openDriveDlg({ kind: 'drive' });
    driveNote('先连接 Google Drive，连好之后会自动上传这本', false);
    return;
  }
  uploadLocalBook(b, { kind });
}

/** 老书没留原 PDF：让用户补选一次，只存文件，不重新解析 */
function pickSourceFor(b) {
  pendingUploadId = b.id;
  if (Android && Android.pickSource) {
    toast('选一下这本书的原 PDF');
    Android.pickSource(b.id);
    return;
  }
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'application/pdf';
  inp.onchange = async () => {
    const f = inp.files && inp.files[0];
    if (!f) return;
    await attachSource(b.id, new Uint8Array(await f.arrayBuffer()), f.name);
  };
  inp.click();
}

async function attachSource(bookId, bytes, name, opts = {}) {
  try {
    const b = await db.getBook(bookId);
    if (!b) return false;
    const hash = await sha256Hex(bytes);
    if (b.sourceHash && b.sourceHash !== hash && !confirm('选中的 PDF 和这本书原来的不是同一份，仍然用它来同步吗？')) {
      pendingUploadId = null;
      return false;
    }
    showLoading('正在保存原 PDF…');
    await db.putFile(bookId, new Blob([bytes], { type: 'application/pdf' }), { name: name || b.title + '.pdf' });
    hideLoading();
    const nb = await patchBookMeta(bookId, {
      sourceHash: hash,
      sourceSize: bytes.length,
      hasSource: true,
      parserVersion: b.parserVersion || PARSER_VERSION,
    });
    renderShelf();
    const wantUpload = pendingUploadId === bookId;
    pendingUploadId = null;
    if (wantUpload) await uploadLocalBook(nb);
    else if (!opts.quiet) toast('已保存原 PDF，现在可以上传了');
    return true;
  } catch (e) {
    hideLoading();
    pendingUploadId = null;
    toast('保存原 PDF 失败：' + (e && e.message ? e.message : e), 4000);
    return false;
  }
}

async function uploadLocalBook(b, opts = {}) {
  if (!b) return false;
  return (opts.kind || cloudKind()) === 'github' ? uploadGithubBook(b, opts) : uploadDriveBook(b, opts);
}

async function uploadDriveBook(b, opts = {}) {
  if (!driveConnected()) {
    if (!opts.bulk) {
      pendingUploadId = b.id;
      openDriveDlg({ kind: 'drive' });
      driveNote('先连接 Google Drive', false);
    }
    return false;
  }
  let rec = null;
  try {
    rec = await db.getFile(b.id);
  } catch (e) {
    rec = null;
  }
  if (!rec) {
    if (opts.bulk) return false;
    pickSourceFor(b);
    return false;
  }
  if (cloudBusy && !opts.bulk) return false;
  const ownBusy = !cloudBusy;
  if (ownBusy) cloudBusy = true;
  try {
    const bytes = new Uint8Array(await rec.blob.arrayBuffer());
    const hash = await sha256Hex(bytes);
    showLoading('正在上传到 Google Drive…');
    setCloudProgress(0, bytes.length);
    const res = await drive.uploadBook(
      driveCtx(),
      {
        bytes,
        hash,
        title: b.title,
        kind: b.kind || 'auto',
        pages: (b.stats && b.stats.pages) || 0,
        stats: b.stats || {},
        parserVersion: b.parserVersion || PARSER_VERSION,
        addedAt: b.addedAt || Date.now(),
      },
      setCloudProgress,
    );
    hideLoading();
    await patchBookMeta(b.id, {
      sourceHash: hash,
      sourceSize: bytes.length,
      hasSource: true,
      parserVersion: b.parserVersion || PARSER_VERSION,
      drive: { fileId: res.fileId, hash, name: res.name || '', uploadedAt: Date.now() },
    });
    if (!opts.quiet) toast(res.existing ? `《${b.title}》已经在云端了` : `已上传《${b.title}》`, 3000);
    renderShelf();
    if (!opts.bulk && remoteKind === 'drive' && !$('#driveDlg').classList.contains('hidden')) refreshRemoteList('drive');
    return true;
  } catch (e) {
    hideLoading();
    const msg = drive.describeError(e);
    if (!opts.quiet) toast('上传失败：' + msg, 4500);
    if (remoteKind === 'drive' && !$('#driveDlg').classList.contains('hidden')) driveNote(msg, true);
    return false;
  } finally {
    if (ownBusy) cloudBusy = false;
  }
}

async function uploadGithubBook(b, opts = {}) {
  const cfg = githubBookCfg();
  if (!cfg) {
    if (!opts.bulk) {
      pendingUploadId = b.id;
      openDriveDlg({ kind: 'github' });
      ghBookNote('先配置 GitHub 仓库', false);
    }
    return false;
  }
  let rec = null;
  try {
    rec = await db.getFile(b.id);
  } catch (e) {
    rec = null;
  }
  if (!rec) {
    if (opts.bulk) return false;
    pickSourceFor(b);
    return false;
  }
  if (cloudBusy && !opts.bulk) return false;
  const ownBusy = !cloudBusy;
  if (ownBusy) cloudBusy = true;
  try {
    const bytes = new Uint8Array(await rec.blob.arrayBuffer());
    const hash = await sha256Hex(bytes);
    showLoading('正在上传到 GitHub…');
    setCloudProgress(0, bytes.length);
    const res = await ghbooks.uploadBook(
      cfg,
      {
        bytes,
        hash,
        title: b.title,
        kind: b.kind || 'auto',
        pages: (b.stats && b.stats.pages) || 0,
        stats: b.stats || {},
        parserVersion: b.parserVersion || PARSER_VERSION,
        addedAt: b.addedAt || Date.now(),
      },
      setCloudProgress,
    );
    hideLoading();
    await patchBookMeta(b.id, {
      sourceHash: hash,
      sourceSize: bytes.length,
      hasSource: true,
      parserVersion: b.parserVersion || PARSER_VERSION,
      github: { path: res.path, hash, name: res.name || '', size: res.size || bytes.length, uploadedAt: Date.now() },
    });
    if (!opts.quiet) toast(res.existing ? `《${b.title}》已经在云端了` : `已上传《${b.title}》`, 3000);
    renderShelf();
    if (!opts.bulk && remoteKind === 'github' && !$('#driveDlg').classList.contains('hidden')) refreshRemoteList('github');
    return true;
  } catch (e) {
    hideLoading();
    const msg = ghbooks.describeError(e);
    if (!opts.quiet) toast('上传失败：' + msg, 4500);
    if (remoteKind === 'github' && !$('#driveDlg').classList.contains('hidden')) ghBookNote(msg, true);
    return false;
  } finally {
    if (ownBusy) cloudBusy = false;
  }
}

async function uploadLocalBookById(id) {
  const b = await db.getBook(id);
  if (b) uploadLocalBook(b);
}

async function uploadAllBooks() {
  if (cloudBusy) return;
  const kind = cloudKind();
  const note = kind === 'github' ? ghBookNote : driveNote;
  if (kind === 'github' && !githubBookCfg()) return ghBookNote('还没有配置 GitHub 仓库', true);
  if (kind === 'drive' && !driveConnected()) return driveNote('先连接 Google Drive', true);
  const books = await db.listBooks();
  const todo = books.filter((b) => b.hasSource);
  const noSource = books.length - todo.length;
  if (!todo.length) {
    return note(noSource ? '本机的书都没有保留原 PDF，重新导入后才能上传' : '书架上还没有书', true);
  }
  cloudBusy = true;
  let done = 0;
  let failed = 0;
  try {
    for (const b of todo) {
      if (await uploadLocalBook(b, { bulk: true, quiet: true, kind })) done++;
      else failed++;
    }
  } finally {
    cloudBusy = false;
  }
  await refreshRemoteList(kind);
  note(`上传完成：${done} 本${failed ? `，${failed} 本失败` : ''}${noSource ? `；${noSource} 本没有原 PDF，跳过` : ''}`, failed > 0);
}

async function deleteRemote(item) {
  if (!item) return;
  const kind = item.backend === 'github' ? 'github' : 'drive';
  const label = cloudKindLabel(kind);
  const note = kind === 'github' ? ghBookNote : driveNote;
  if (!confirm(`从 ${label} 删除《${item.title || item.name}》？本机的书不会跟着删。`)) return;
  note('正在删除…');
  try {
    if (kind === 'github') {
      const cfg = githubBookCfg();
      if (!cfg) throw new gs.GhError('validation', '先配置 GitHub 仓库');
      await ghbooks.deleteBook(cfg, item);
    } else {
      const ctx = driveCtx();
      if (!ctx) return;
      await drive.deleteBook(ctx, item);
    }
    const books = await db.listBooks();
    for (const b of books) {
      const hit = kind === 'github' ? b.github && b.github.path === item.fileId : b.drive && b.drive.fileId === item.fileId;
      if (hit) await patchBookMeta(b.id, { [kind]: null });
    }
    await refreshRemoteList(kind);
    toast('已从云端删除');
    renderShelf();
  } catch (e) {
    note(kind === 'github' ? ghbooks.describeError(e) : drive.describeError(e), true);
  }
}

// ---- 图片懒加载
let io = null;
function observeImages() {
  if (io) io.disconnect();
  io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) loadImg(e.target);
      }
    },
    { root: $('#content'), rootMargin: '900px 0px' }
  );
  document.querySelectorAll('#content img[data-key]').forEach((img) => io.observe(img));
}

async function loadImg(img) {
  if (img.dataset.loaded || img.dataset.loading) return;
  img.dataset.loading = '1';
  const key = img.dataset.key;
  try {
    let url = S.urls.get(key);
    if (!url) {
      const blob = await db.getImage(key);
      if (!blob) throw new Error('missing');
      url = URL.createObjectURL(blob);
      S.urls.set(key, url);
    }
    img.src = url;
    img.dataset.loaded = '1';
  } catch (e) {
    img.replaceWith(Object.assign(document.createElement('div'), { className: 'ph', textContent: '图片丢失' }));
  }
  delete img.dataset.loading;
}

// ---- 目录
function renderToc() {
  const list = $('#tocList');
  list.innerHTML = '';
  S.chapters.forEach((ch, ci) => {
    const btn = document.createElement('button');
    btn.className = 'toc-item';
    btn.dataset.ci = ci;
    const primary = ch.titleZh || ch.title || `第 ${ci + 1} 部分`;
    const t = document.createElement('span');
    t.textContent = primary;
    btn.appendChild(t);
    const second = ch.sub || (ch.title && ch.title !== primary ? ch.title : '');
    if (second) {
      const z = document.createElement('span');
      z.className = 'z';
      z.textContent = second;
      btn.appendChild(z);
    }
    btn.onclick = () => {
      const idx = S.blocks.findIndex((b) => b._ci === ci);
      if (idx >= 0) scrollToBlock(idx, true);
      closePanels();
    };
    list.appendChild(btn);
  });
}

// ---- 翻页模式：把正文排成「一页一栏」的多列，左右滑动翻页
const PG = { page: 0, pages: 1, colW: 0, gap: 0, step: 0, lastW: 0, blockPage: null };

function pagingOn() {
  return S.settings && S.settings.paging === 'page';
}

function applyPaging() {
  const c = $('#content');
  const on = pagingOn();
  c.classList.toggle('paged', on);
  document.body.classList.toggle('paged', on);
  const ind = $('#pageInd');
  if (ind) ind.classList.toggle('hidden', !on);
  if (!on) {
    c.style.columnWidth = '';
    c.style.columnGap = '';
    PG.blockPage = null;
    return;
  }
  layoutPaging();
}

/** 量一遍排版：栏宽、页数、每个块落在第几页。字体加载完、图片加载完都会让它变，所以要能重算。 */
function measurePaging() {
  const c = $('#content');
  const cs = getComputedStyle(c);
  const padL = parseFloat(cs.paddingLeft) || 0;
  const padR = parseFloat(cs.paddingRight) || 0;
  const w = Math.max(120, c.clientWidth - padL - padR);
  // 栏间距 = 左右内边距之和：这样一屏正好是「一页 + 两边留白」，看不到下一页的边
  const gap = padL + padR;
  if (w !== PG.colW || gap !== PG.gap) {
    c.style.columnWidth = w + 'px';
    c.style.columnGap = gap + 'px';
  }
  PG.colW = w;
  PG.gap = gap;
  PG.step = w + gap;
  PG.pages = Math.max(1, Math.ceil((c.scrollWidth - padL - padR + gap) / PG.step - 0.02));
  PG.lastW = c.scrollWidth;
  // 每个块落在第几页
  const cr = c.getBoundingClientRect();
  const present = [];
  c.querySelectorAll('.blk').forEach((el) => {
    const r = el.getBoundingClientRect();
    const x = r.left - cr.left + c.scrollLeft - padL;
    present.push([Number(el.dataset.i), Math.max(0, Math.floor(x / PG.step + 0.001))]);
  });
  present.sort((a, b) => a[0] - b[0]);
  const arr = new Array(S.blocks.length).fill(0);
  let last = 0;
  let p = 0;
  for (let i = 0; i < arr.length; i++) {
    while (p < present.length && present[p][0] <= i) last = present[p++][1];
    arr[i] = last;
  }
  PG.blockPage = arr;
}

function showPageInd() {
  const ind = $('#pageInd');
  if (ind) ind.textContent = `${PG.page + 1} / ${PG.pages}`;
}

function layoutPaging() {
  measurePaging();
  const c = $('#content');
  PG.page = Math.max(0, Math.min(PG.pages - 1, Math.round(c.scrollLeft / (PG.step || 1))));
  showPageInd();
}

function goPage(p, smooth = true) {
  if (!pagingOn()) return;
  const c = $('#content');
  if (c.scrollWidth !== PG.lastW) measurePaging(); // 内容高度变了（字体/图片到位），页数要重算
  PG.page = Math.max(0, Math.min(PG.pages - 1, p));
  const left = PG.page * (PG.step || PG.colW);
  if (smooth) c.scrollTo({ left, behavior: 'smooth' });
  else c.scrollLeft = left;
  updateProgress();
  loadNear();
}

/** 预加载当前页附近（前后各一页多）的图片，翻页时不至于白一下 */
function loadNear() {
  const c = $('#content');
  if (!c) return;
  const cr = c.getBoundingClientRect();
  const span = cr.width * 1.6;
  c.querySelectorAll('img[data-key]').forEach((img) => {
    const r = img.getBoundingClientRect();
    if (r.right < cr.left - span || r.left > cr.right + span) return;
    loadImg(img);
  });
}

/** 字号/行距/翻页方式变了之后：保持当前读到的位置 */
function relayout() {
  S.offsets = null;
  if (!S.meta) return;
  const idx = currentIndex();
  applyPaging();
  scrollToBlock(idx, false);
  updateProgress();
  loadNear();
}

/** 块顶相对「正文滚动区顶部」的位置。不能用 offsetTop：它的参照物是 #reader，会把顶栏高度算进去。 */
function blockTop(el, c) {
  return el.getBoundingClientRect().top - c.getBoundingClientRect().top + c.scrollTop;
}

function scrollToBlock(i, smooth) {
  if (pagingOn()) {
    if (!PG.blockPage) layoutPaging();
    return goPage(PG.blockPage[i] || 0, smooth);
  }
  const c = $('#content');
  const el = c.querySelector(`.blk[data-i="${i}"]`);
  if (!el) return;
  const y = Math.max(0, blockTop(el, c) - 12);
  if (smooth) c.scrollTo({ top: y, behavior: 'smooth' });
  else c.scrollTop = y;
}

// ---- 阅读进度
function offsets() {
  if (S.offsets) return S.offsets;
  const idx = [];
  const top = [];
  const c = $('#content');
  c.querySelectorAll('.blk').forEach((el) => {
    idx.push(Number(el.dataset.i));
    top.push(blockTop(el, c));
  });
  S.offsets = { idx, top };
  return S.offsets;
}

function currentIndex() {
  if (pagingOn()) {
    const bp = PG.blockPage;
    if (!bp || !bp.length) return 0;
    let lo = 0;
    let hi = bp.length - 1;
    let ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (bp[mid] <= PG.page) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }
  const c = $('#content');
  const y = c.scrollTop + 80;
  const { idx, top } = offsets();
  let lo = 0;
  let hi = top.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (top[mid] <= y) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return idx[ans] || 0;
}

let saveTimer = null;
function updateProgress() {
  if (!S.meta) return;
  const c = $('#content');
  const idx = currentIndex();
  let pct;
  if (pagingOn()) {
    if (!PG.blockPage || c.scrollWidth !== PG.lastW) measurePaging();
    PG.page = Math.max(0, Math.min(PG.pages - 1, Math.round(c.scrollLeft / (PG.step || PG.colW || 1))));
    pct = PG.pages > 1 ? PG.page / (PG.pages - 1) : 1;
    showPageInd();
  } else {
    pct = c.scrollHeight - c.clientHeight > 0 ? c.scrollTop / (c.scrollHeight - c.clientHeight) : 0;
  }
  $('#progressBar').firstElementChild.style.width = (pct * 100).toFixed(1) + '%';
  const ch = S.chapters[S.blocks[idx] ? S.blocks[idx]._ci : 0];
  if (ch) $('#chapTitle').textContent = [ch.titleZh || ch.title, ch.sub].filter(Boolean).join(' · ') || '开始';
  document.querySelectorAll('#tocList .toc-item').forEach((el) => el.classList.toggle('on', Number(el.dataset.ci) === (S.blocks[idx] ? S.blocks[idx]._ci : 0)));
  S.meta.progress = { index: idx, pct: Math.round(pct * 100) };
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (S.meta) db.putBook(Object.assign({}, S.meta, { lastRead: Date.now() })).catch(() => {});
  }, 800);
}

// ------------------------------------------------------------------ AI 复检
// 流程：设置接口 → 逐页渲染图片 + 收集这一页的块 → 模型返回 JSON 修改 → 预览勾选 → 写回
// 只改解析结果，不动原 PDF。API Key 和设置只在 LocalStorage，不参与批注同步 / 云同步。
let aiCtl = null;
let aiRun = null; // { pages, results:[{page, note, corrections}], done }
let aiPreview = null; // 拍平的 corrections，id = 全书块序号
let pendingAiSource = ''; // 安卓壳里等用户选完原 PDF，再接着复检

function defaultAiCfg() {
  return { ...DEF.llm, ...(S.settings.llm || {}) };
}

function fillAiDlg() {
  const cfg = defaultAiCfg();
  $('#aiProvider').value = cfg.provider === 'anthropic' ? 'anthropic' : 'openai';
  $('#aiBaseUrl').value = cfg.baseUrl || '';
  $('#aiModel').value = cfg.model || '';
  $('#aiKey').value = cfg.apiKey || '';
  $('#aiScope').value = cfg.scope || 'chapter';
  $('#aiMaxPages').value = cfg.maxPages || 20;
}

function openAiDlg() {
  closePanels();
  const d = $('#aiDlg');
  if (!d) return;
  fillAiDlg();
  const note = $('#aiNote');
  note.classList.remove('err');
  if (!S.meta) note.textContent = '先打开一本书。';
  else if (!S.meta.hasSource) {
    note.textContent = '这本书没有在本机保留原 PDF。AI 复检需要把页面渲染成图片：选一次原文件，会保存到本机，以后不用再选。';
  } else {
    const pages = (S.meta.stats && S.meta.stats.pages) || '?';
    note.textContent = `当前《${S.meta.title}》，共 ${pages} 页。Key 只存在这台设备的本地设置里，不参与批注同步。`;
  }
  const run = d.querySelector('[data-act="run"]');
  if (run) run.textContent = S.meta && !S.meta.hasSource ? '选择原 PDF 并复检' : '开始复检';
  d.classList.remove('hidden');
}

/** 没有原 PDF 时，先让用户选一次；存进 files 表以后就不用再选。 */
function pickAiSource() {
  if (!S.meta) return;
  if (Android) {
    pendingAiSource = S.meta.id;
    closeAiDlg();
    Android.pickSource(S.meta.id);
    return;
  }
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = 'application/pdf';
  inp.onchange = async () => {
    const f = inp.files[0];
    if (!f) return;
    const bookId = S.meta && S.meta.id;
    if (!bookId) return;
    try {
      const ok = await attachSource(bookId, new Uint8Array(await f.arrayBuffer()), f.name, { quiet: true });
      if (ok && S.meta && S.meta.id === bookId) {
        toast('已保存原 PDF，开始复检');
        runAiReview();
      }
    } catch (e) {
      toast('读取原 PDF 失败：' + (e && e.message ? e.message : e), 4000);
    }
  };
  inp.click();
}

function closeAiDlg() {
  const d = $('#aiDlg');
  if (d) d.classList.add('hidden');
}

function aiProviderChanged() {
  const p = $('#aiProvider').value === 'anthropic' ? 'anthropic' : 'openai';
  const def = llm.LLM_DEFAULTS[p];
  const defaults = Object.values(llm.LLM_DEFAULTS);
  const base = $('#aiBaseUrl');
  const model = $('#aiModel');
  const b = base.value.trim();
  const m = model.value.trim();
  // 只在用户没改过默认值的时候跟着接口切换，别把自定义的代理地址冲掉
  if (!b || defaults.some((d) => d.baseUrl === b)) base.value = def.baseUrl;
  if (!m || defaults.some((d) => d.model === m)) model.value = def.model;
}

function readAiCfg() {
  return {
    provider: $('#aiProvider').value === 'anthropic' ? 'anthropic' : 'openai',
    baseUrl: $('#aiBaseUrl').value.trim(),
    model: $('#aiModel').value.trim(),
    apiKey: $('#aiKey').value.trim(),
    scope: $('#aiScope').value,
    maxPages: Math.max(1, Math.min(500, Number($('#aiMaxPages').value) || 20)),
  };
}

function saveAiSettings(quiet) {
  const cfg = readAiCfg();
  const note = $('#aiNote');
  if (!cfg.apiKey) {
    note.textContent = '还需要填 API Key。';
    note.classList.add('err');
    return null;
  }
  S.settings.llm = { ...(S.settings.llm || {}), ...cfg };
  saveSettings();
  if (quiet) toast('AI 设置已保存');
  return cfg;
}

/** 当前范围对应哪些 PDF 页。范围在设置里，按当前阅读位置算。 */
function aiScopeInfo() {
  const total = Math.max(
    1,
    (S.meta && S.meta.stats && S.meta.stats.pages) || (S.book && S.book.stats && S.book.stats.pages) || 1,
  );
  const scope = (S.settings.llm && S.settings.llm.scope) || 'chapter';
  const i = currentIndex();
  const curPage = (S.blocks[i] && S.blocks[i].page) || 1;
  if (scope === 'page') return { scope, pages: [curPage], total };
  if (scope === 'book') return { scope, pages: Array.from({ length: total }, (_, k) => k + 1), total };
  const ci = S.blocks[i] ? S.blocks[i]._ci : 0;
  const set = new Set();
  for (const b of S.blocks) if (b._ci === ci && b.page) set.add(b.page);
  const pages = [...set].sort((a, b) => a - b);
  return { scope, pages: pages.length ? pages : [curPage], total };
}

function aiRunStatus(text, done, total, isErr) {
  $('#aiRunText').textContent = text;
  $('#aiRunText').classList.toggle('err', !!isErr);
  $('#aiRunBar').style.width = total ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) + '%' : '0%';
  $('#aiRunCancel').classList.toggle('hidden', !!isErr);
  $('#aiRunClose').classList.toggle('hidden', !isErr);
}

function closeAiRunDlg() {
  const d = $('#aiRunDlg');
  if (d) d.classList.add('hidden');
}

function cancelAiRun() {
  if (aiCtl) aiCtl.abort(new Error('cancelled'));
  closeAiRunDlg();
  toast('已取消 AI 复检');
}

async function runAiReview() {
  if (!S.meta) return;
  const cfg = saveAiSettings(false);
  if (!cfg) return;
  if (!S.meta.hasSource) {
    // AI 复检要把页面重新渲染成图片，必须拿到原 PDF。选中后 attachSource 会把它
    // 存进本机（以后云同步也能直接用），然后重新进入这个函数。
    pickAiSource();
    return;
  }
  const scopeInfo = aiScopeInfo();
  const pages = scopeInfo.pages.slice(0, cfg.maxPages);
  if (!pages.length) return toast('当前范围里没有可复检的页');
  closeAiDlg();

  const local = { pages, results: [], done: 0 };
  const ctl = new AbortController();
  aiCtl = ctl;
  aiRun = local;
  $('#aiReviewDlg').classList.add('hidden');
  $('#aiRunDlg').classList.remove('hidden');
  aiRunStatus(`准备复检 ${pages.length} 页…`, 0, pages.length);

  let doc = null;
  try {
    const file = await db.getFile(S.meta.id);
    if (!file || !file.blob || !file.blob.size) throw new llm.LLMError('source', '本机没有这本书的原 PDF');
    // openPdf 会把 buffer 转移给 worker，所以每次从 Blob 里新取一份
    doc = await openPdf(new Uint8Array(await file.blob.arrayBuffer()));
    for (let k = 0; k < pages.length; k++) {
      if (ctl.signal.aborted) throw new llm.LLMError('network', '已取消');
      const pageNo = pages[k];
      aiRunStatus(`第 ${pageNo} 页：渲染页面…`, k, pages.length);
      const image = await renderPageJpeg(doc, pageNo, 1200, 0.82);
      const blocks = [];
      S.blocks.forEach((b, i) => {
        if (b.page === pageNo) blocks.push(llm.blockPayload(b, i));
      });
      if (!blocks.length) {
        aiRunStatus(`第 ${pageNo} 页没有文字块，跳过`, k + 1, pages.length);
        continue;
      }
      aiRunStatus(`第 ${pageNo} 页：模型复检中…（${blocks.length} 个块）`, k, pages.length);
      const out = await llm.reviewPage(cfg, { pageNo, blocks, image, signal: ctl.signal });
      local.results.push({ page: pageNo, note: out.note, corrections: out.corrections });
      aiRunStatus(`第 ${pageNo} 页：${out.corrections.length} 处建议`, k + 1, pages.length);
    }
    await closePdf(doc);
    doc = null;
    const total = local.results.reduce((n, r) => n + r.corrections.length, 0);
    if (!total) {
      aiRunStatus(`复检完成：${pages.length} 页没有发现要改的地方`, pages.length, pages.length);
      setTimeout(() => {
        if (aiRun === local && !ctl.signal.aborted) closeAiRunDlg();
      }, 900);
      return;
    }
    const cut = scopeInfo.pages.length > pages.length ? `（范围共 ${scopeInfo.pages.length} 页，只查了前 ${pages.length} 页）` : '';
    aiRunStatus(`复检完成：${pages.length} 页，${total} 处建议${cut}`, pages.length, pages.length);
    setTimeout(() => {
      if (aiRun === local && !ctl.signal.aborted) {
        closeAiRunDlg();
        openAiPreview();
      }
    }, 450);
  } catch (e) {
    if (doc) await closePdf(doc).catch(() => {});
    if (ctl.signal.aborted) {
      closeAiRunDlg();
      return;
    }
    console.warn('AI 复检失败：', e);
    const n = local.results.reduce((x, r) => x + r.corrections.length, 0);
    aiRunStatus(
      '复检中断：' + llm.describeError(e) + (n ? `（已拿到 ${n} 处建议，可以查看）` : ''),
      local.done,
      pages.length,
      true,
    );
  }
}

function openAiPreview() {
  const list = [];
  for (const r of aiRun ? aiRun.results : []) {
    for (const c of r.corrections) list.push({ ...c, page: r.page });
  }
  aiPreview = list;
  renderAiPreview();
  $('#aiReviewDlg').classList.remove('hidden');
}

function closeAiReviewDlg() {
  const d = $('#aiReviewDlg');
  if (d) d.classList.add('hidden');
}

function previewText(b) {
  if (!b) return '';
  if (b.type === 'code') return b.code || b.en || b.zh || '';
  if (b.type === 'formula' && b.latex) return b.latex;
  return [b.zh, b.en].filter(Boolean).join('\n') || (b.caption && (b.caption.zh || b.caption.en)) || '';
}

function applyAiCorrection(b, c) {
  if (!b || !c) return;
  if (c.type) b.type = c.type;
  if (c.level !== undefined) b.level = c.level;
  if (c.en !== undefined) b.en = c.en;
  if (c.zh !== undefined) b.zh = c.zh;
  if (c.lang) b.lang = c.lang;
  if (c.code) {
    b.code = c.code.replace(/\n+$/, '');
    b.type = 'code';
  } else if (c.type === 'code' && !b.code) {
    // 模型只给了 type=code 没给代码：退回到这一块现有的文字
    b.code = String(b.code || b.en || b.zh || '').trim();
  }
  if (c.latex) {
    b.latex = c.latex;
    b.type = 'formula';
  }
  if (c.captionEn !== undefined || c.captionZh !== undefined) {
    const cap = b.caption || {};
    b.caption = {
      en: c.captionEn !== undefined ? c.captionEn : cap.en || '',
      zh: c.captionZh !== undefined ? c.captionZh : cap.zh || '',
    };
    if (!b.caption.en && !b.caption.zh) b.caption = null;
  }
}

function afterText(b, c) {
  if (c.drop) return '';
  const x = { ...b, caption: b.caption ? { ...b.caption } : null };
  applyAiCorrection(x, c);
  return previewText(x);
}

function correctionTitle(c, b) {
  const bits = [`第 ${c.page} 页`, `块 ${c.id}`, b.type || 'p'];
  if (c.type && c.type !== b.type) bits.push('→ ' + c.type);
  if (c.drop) bits.push('删除');
  return bits.join(' · ');
}

function renderAiPreview() {
  const box = $('#aiReviewList');
  box.innerHTML = '';
  const note = $('#aiReviewNote');
  note.classList.remove('err');
  note.textContent = `共 ${aiPreview ? aiPreview.length : 0} 处建议。默认全选，取消勾选就不改那一块；应用后立即写进这本书，并调整批注的位置。`;
  (aiPreview || []).forEach((c, i) => {
    const b = S.blocks[c.id];
    if (!b) return;
    const card = document.createElement('label');
    card.className = 'ai-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = true;
    cb.dataset.ci = i;
    cb.addEventListener('change', updateAiPreviewCount);
    const main = document.createElement('div');
    main.className = 'ai-main';
    const head = document.createElement('div');
    head.className = 'ai-head';
    head.textContent = correctionTitle(c, b);
    const before = document.createElement('div');
    before.className = 'ai-before';
    const bt = previewText(b).replace(/\s+/g, ' ').trim();
    before.textContent = bt ? '原：' + bt.slice(0, 180) : '原：（空）';
    main.append(head, before);
    if (c.drop) {
      const del = document.createElement('div');
      del.className = 'ai-after ai-drop';
      del.textContent = '删掉这个块（通常是页眉、页脚、页码或水印）';
      main.appendChild(del);
      const n = S.notes.filter((x) => Number(x.block) === c.id).length;
      if (n) {
        const warn = document.createElement('div');
        warn.className = 'ai-warn';
        warn.textContent = `这块上有 ${n} 条批注，应用后会一起删掉`;
        main.appendChild(warn);
      }
    } else {
      const after = document.createElement('div');
      after.className = 'ai-after';
      const at = afterText(b, c).replace(/\s+/g, ' ').trim();
      after.textContent = '改：' + (at ? at.slice(0, 180) : '（空）');
      main.appendChild(after);
    }
    if (c.reason) {
      const why = document.createElement('div');
      why.className = 'ai-why';
      why.textContent = c.reason;
      main.appendChild(why);
    }
    card.append(cb, main);
    box.appendChild(card);
  });
  updateAiPreviewCount();
}

function updateAiPreviewCount() {
  const boxes = [...document.querySelectorAll('#aiReviewList input[type=checkbox]')];
  const n = boxes.filter((b) => b.checked).length;
  const apply = document.querySelector('#aiReviewDlg [data-act="apply"]');
  if (apply) apply.textContent = n ? `应用选中（${n}）` : '应用选中';
  const toggle = document.querySelector('#aiReviewDlg [data-act="toggle"]');
  if (toggle) toggle.textContent = boxes.length && n === boxes.length ? '全不选' : '全选';
}

function toggleAiPreview() {
  const boxes = [...document.querySelectorAll('#aiReviewList input[type=checkbox]')];
  const all = boxes.length > 0 && boxes.every((b) => b.checked);
  boxes.forEach((b) => {
    b.checked = !all;
  });
  updateAiPreviewCount();
}

async function applyAiPreview() {
  if (!S.meta || !aiPreview) return;
  const boxes = [...document.querySelectorAll('#aiReviewList input[type=checkbox]')];
  const chosen = boxes.filter((b) => b.checked).map((b) => aiPreview[Number(b.dataset.ci)]).filter(Boolean);
  if (!chosen.length) {
    const note = $('#aiReviewNote');
    note.textContent = '还没有选中任何修改。';
    note.classList.add('err');
    return;
  }
  const oldBlocks = S.blocks;
  const fromIdx = currentIndex();
  const dropped = new Set();
  for (const c of chosen) {
    const b = oldBlocks[c.id];
    if (!b) continue;
    if (c.drop) dropped.add(c.id);
    else applyAiCorrection(b, c);
  }
  // 旧块序号 → 新块序号：删块后批注和阅读进度都要跟着挪
  const map = new Map();
  let ni = 0;
  for (let i = 0; i < oldBlocks.length; i++) if (!dropped.has(i)) map.set(i, ni++);
  let target = map.has(fromIdx) ? map.get(fromIdx) : 0;
  if (!map.has(fromIdx)) {
    for (let i = fromIdx + 1; i < oldBlocks.length; i++) {
      if (map.has(i)) {
        target = map.get(i);
        break;
      }
    }
  }
  const removedObjs = new Set();
  for (const i of dropped) removedObjs.add(oldBlocks[i]);
  S.blocks = oldBlocks.filter((b, i) => !dropped.has(i));
  for (const ch of S.chapters) ch.blocks = ch.blocks.filter((b) => !removedObjs.has(b));

  let noteDropped = 0;
  const jobs = [];
  const kept = [];
  for (const n of S.notes) {
    const old = Number(n.block) || 0;
    if (dropped.has(old)) {
      noteDropped++;
      jobs.push(db.deleteNote(n.id));
      continue;
    }
    let shift = 0;
    for (const d of dropped) if (d < old) shift++;
    if (shift) {
      n.block = old - shift;
      jobs.push(db.putNote(n));
    }
    kept.push(n);
  }
  await Promise.all(jobs).catch((e) => console.warn('批注位置更新失败：', e && e.message));
  S.notes = kept;
  noteIndex();

  S.meta.blockCount = S.blocks.length;
  S.meta.progress = { index: target, pct: (S.meta.progress && S.meta.progress.pct) || 0 };
  S.meta.aiReview = {
    at: Date.now(),
    applied: chosen.filter((c) => !c.drop).length,
    dropped: dropped.size,
    pages: aiRun ? aiRun.pages.length : 0,
    provider: (S.settings.llm && S.settings.llm.provider) || '',
    model: (S.settings.llm && S.settings.llm.model) || '',
  };
  try {
    await db.putContent(S.meta.id, S.book);
    await db.putBook(Object.assign({}, S.meta, { lastRead: Date.now() }));
  } catch (e) {
    console.warn('AI 修改保存失败：', e && e.message);
    toast('修改已经显示，但没能写进本地库：' + (e && e.message ? e.message : e), 4000);
  }
  aiPreview = null;
  aiRun = null;
  closeAiReviewDlg();
  S.offsets = null;
  PG.blockPage = null;
  renderReader();
  applyPaging();
  requestAnimationFrame(() => {
    scrollToBlock(target, false);
    updateProgress();
    loadNear();
  });
  const extra = [];
  if (dropped.size) extra.push(`删掉 ${dropped.size} 块`);
  if (noteDropped) extra.push(`${noteDropped} 条批注随块删除`);
  toast(`已应用 ${chosen.length} 处修改${extra.length ? '（' + extra.join('，') + '）' : ''}`, 3200);
}

// ------------------------------------------------------------------ 面板
function closePanels() {
  $('#toc').classList.add('hidden');
  $('#menu').classList.add('hidden');
  const sc = document.querySelector('.scrim');
  if (sc) sc.remove();
}

function openPanel(id) {
  closePanels();
  const sc = document.createElement('div');
  sc.className = 'scrim';
  sc.onclick = closePanels;
  $('#reader').appendChild(sc);
  $('#' + id).classList.remove('hidden');
}

// ------------------------------------------------------------------ 图片查看器
let vz = { scale: 1, x: 0, y: 0, pts: new Map(), d0: 0, s0: 1, x0: 0, y0: 0, lastTap: 0 };

function openViewer(img) {
  const b = S.blocks[Number(img.dataset.i)];
  $('#viewerImg').src = img.src;
  $('#viewerCap').textContent = (b.caption && (b.caption.zh || b.caption.en)) || '';
  $('#viewer').classList.remove('hidden');
  vz = { scale: 1, x: 0, y: 0, pts: new Map(), d0: 0, s0: 1, x0: 0, y0: 0, lastTap: 0 };
  applyVz();
}

function applyVz() {
  $('#viewerImg').style.transform = `translate(${vz.x}px,${vz.y}px) scale(${vz.scale})`;
}

function initViewer() {
  const stage = $('#viewerStage');
  const img = $('#viewerImg');
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture(e.pointerId);
    vz.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (vz.pts.size === 1) {
      vz.x0 = e.clientX - vz.x;
      vz.y0 = e.clientY - vz.y;
      const now = Date.now();
      if (now - vz.lastTap < 280) {
        vz.scale = vz.scale > 1.2 ? 1 : 2.4;
        vz.x = vz.y = 0;
        applyVz();
      }
      vz.lastTap = now;
    } else if (vz.pts.size === 2) {
      const [a, b] = [...vz.pts.values()];
      vz.d0 = dist(a, b);
      vz.s0 = vz.scale;
    }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!vz.pts.has(e.pointerId)) return;
    vz.pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (vz.pts.size === 1) {
      if (vz.scale > 1.01) {
        vz.x = e.clientX - vz.x0;
        vz.y = e.clientY - vz.y0;
        applyVz();
      }
    } else if (vz.pts.size === 2) {
      const [a, b] = [...vz.pts.values()];
      vz.scale = Math.min(6, Math.max(1, (vz.s0 * dist(a, b)) / (vz.d0 || 1)));
      if (vz.scale <= 1.01) vz.x = vz.y = 0;
      applyVz();
    }
  });
  const up = (e) => {
    vz.pts.delete(e.pointerId);
    vz.d0 = 0;
  };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
  // 电脑上用滚轮缩放
  stage.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      vz.scale = Math.min(6, Math.max(1, vz.scale * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
      if (vz.scale <= 1.01) vz.x = vz.y = 0;
      applyVz();
    },
    { passive: false },
  );
  $('#viewerClose').onclick = () => $('#viewer').classList.add('hidden');
  img.addEventListener('dblclick', (e) => e.preventDefault());
}

// ------------------------------------------------------------------ 事件
function initEvents() {
  $('#btnImport').onclick = openImportDlg;
  const importDlg = $('#importDlg');
  if (importDlg) {
    importDlg.addEventListener('click', (e) => {
      if (e.target === importDlg) return closeImportDlg();
      const opt = e.target.closest && e.target.closest('[data-kind]');
      if (opt) return chooseImportKind(opt.dataset.kind);
      const act = e.target.closest && e.target.closest('[data-act="cancel"]');
      if (act) closeImportDlg();
    });
  }

  const renameDlg = $('#renameDlg');
  renameDlg.addEventListener('click', (e) => {
    if (e.target === renameDlg) return closeRenameDlg();
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act === 'save') saveRenameDlg();
    else closeRenameDlg();
  });
  $('#renameInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      saveRenameDlg();
    }
  });

  document.addEventListener('click', (e) => {
    const x = e.target.closest && e.target.closest('[data-close]');
    if (x) closePanels();
  });
  $('#drawerTabs').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) setTab(b.dataset.tab);
  });
  $('#btnBack').onclick = backToShelf;
  $('#btnToc').onclick = () => openPanel('toc');
  $('#btnMenu').onclick = () => openPanel('menu');
  $('#btnCancel').onclick = () => {
    S.cancel = true;
  };
  $('#btnDelete').onclick = async () => {
    if (!S.meta) return;
    if (!confirm(`删除《${S.meta.title}》？`)) return;
    const id = S.meta.id;
    backToShelf();
    await db.deleteBook(id);
    renderShelf();
  };
  $('#btnExportNotes').onclick = exportNotes;
  $('#btnImportNotes').onclick = importNotes;
  $('#btnSync').onclick = syncAll;
  $('#btnSyncNotes').onclick = syncBook;
  $('#btnDrive').onclick = () => openDriveDlg();
  $('#btnAiReview').onclick = openAiDlg;

  const aiDlg = $('#aiDlg');
  aiDlg.addEventListener('click', (e) => {
    if (e.target === aiDlg) return closeAiDlg();
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act === 'cancel') closeAiDlg();
    else if (b.dataset.act === 'save') saveAiSettings(true);
    else if (b.dataset.act === 'run') runAiReview();
  });
  $('#aiProvider').addEventListener('change', aiProviderChanged);

  $('#aiRunDlg').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act === 'cancel') cancelAiRun();
    else if (b.dataset.act === 'close') {
      closeAiRunDlg();
      if (aiRun && aiRun.results.some((r) => r.corrections.length)) openAiPreview();
    }
  });

  $('#aiReviewDlg').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) return;
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act === 'toggle') toggleAiPreview();
    else if (b.dataset.act === 'cancel') closeAiReviewDlg();
    else if (b.dataset.act === 'apply') applyAiPreview();
  });

  const seg = (id, fn) => {
    document.getElementById(id).addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      fn(b.dataset);
      applySettings();
    });
  };
  seg('segMode', (d) => (S.settings.mode = d.mode));
  seg('segTheme', (d) => (S.settings.theme = d.theme));
  seg('segFontFamily', (d) => (S.settings.family = d.font));
  seg('segLh', (d) => (S.settings.lh = Number(d.lh)));
  seg('segEnSize', (d) => (S.settings.en = Number(d.en)));
  seg('segPaging', (d) => {
    S.settings.paging = d.paging;
    toast(d.paging === 'page' ? '翻页模式：左右滑动，或点屏幕两侧翻页' : '滚动模式');
  });
  seg('segComments', (d) => {
    S.settings.comments = d.comments === 'true';
    toast(S.settings.comments ? '评论已显示' : '评论已隐藏（高亮还在）');
  });
  seg('segFont', (d) => {
    S.settings.size = Math.min(30, Math.max(13, S.settings.size + Number(d.delta)));
  });

  const c = $('#content');
  let ticking = false;
  c.addEventListener('scroll', () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      updateProgress();
    });
  });

  c.addEventListener('click', (e) => {
    // 正在选字（拖选刚松手）不算点击
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().trim()) return;
    hideSelBar();
    const mk = e.target.closest('mark.hl, .anno-item');
    if (mk) return openNotePop(mk);
    if (pagingOn() && (e.clientX || e.clientY)) {
      // 翻页模式：点屏幕两侧一定翻页（哪怕那儿是张图），中间留给看图和「偷看原文」
      const r = c.getBoundingClientRect();
      const x = (e.clientX - r.left) / Math.max(1, r.width);
      if (x < 0.3) return goPage(PG.page - 1);
      if (x > 0.7) return goPage(PG.page + 1);
    }
    const img = e.target.closest('img[data-key]');
    if (img && img.src) return openViewer(img);
    const blk = e.target.closest('.blk');
    if (blk && (S.forceMode || S.settings.mode) !== 'both') blk.classList.toggle('peek');
  });

  // 翻页模式：左右滑动
  let swipe = null;
  c.addEventListener(
    'touchstart',
    (e) => {
      if (!pagingOn()) return;
      const t = e.changedTouches[0];
      swipe = { x: t.clientX, y: t.clientY };
    },
    { passive: true },
  );
  c.addEventListener(
    'touchend',
    (e) => {
      if (!pagingOn() || !swipe) return;
      const t = e.changedTouches[0];
      const dx = t.clientX - swipe.x;
      const dy = t.clientY - swipe.y;
      swipe = null;
      if (Math.abs(dx) > 45 && Math.abs(dx) > 1.5 * Math.abs(dy)) goPage(PG.page + (dx < 0 ? 1 : -1));
    },
    { passive: true },
  );

  // 翻页模式：鼠标滚轮一次翻一页
  let wheelAt = 0;
  c.addEventListener(
    'wheel',
    (e) => {
      if (!pagingOn()) return;
      e.preventDefault();
      const now = Date.now();
      if (now - wheelAt < 220) return;
      const d = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (Math.abs(d) < 4) return;
      wheelAt = now;
      goPage(PG.page + (d > 0 ? 1 : -1));
    },
    { passive: false },
  );

  window.addEventListener('resize', () => {
    relayout();
  });

  // 电脑上：方向键 / 空格 / PageUp / PageDown / Home / End 翻页
  window.addEventListener('keydown', (e) => {
    // 这些弹层书架上也能开，得排在下面两个早退之前（阅读器藏着 / 焦点在输入框里）
    if (e.key === 'Escape' && !$('#renameDlg').classList.contains('hidden')) return closeRenameDlg();
    if (e.key === 'Escape' && !$('#importDlg').classList.contains('hidden')) return closeImportDlg();
    if (e.key === 'Escape' && !$('#aiDlg').classList.contains('hidden')) return closeAiDlg();
    if (e.key === 'Escape' && !$('#aiReviewDlg').classList.contains('hidden')) return closeAiReviewDlg();
    if (e.key === 'Escape' && !$('#aiRunDlg').classList.contains('hidden')) return cancelAiRun();
    if (e.key === 'Escape' && !$('#driveCodeDlg').classList.contains('hidden')) return closeDriveCodeDlg();
    // 同步配置可能叠在云书架上面（「GitHub 设置」），先关上面那层
    if (e.key === 'Escape' && !$('#syncDlg').classList.contains('hidden')) return closeSyncDlg();
    if (e.key === 'Escape' && !$('#driveDlg').classList.contains('hidden')) return closeDriveDlg();
    if ($('#reader').classList.contains('hidden')) return;
    if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Escape') {
      if (!$('#noteDlg').classList.contains('hidden')) return closeNoteDlg();
      if (!$('#notePop').classList.contains('hidden')) return hideNotePop();
      if (!$('#selBar').classList.contains('hidden')) return hideSelBar();
      if (!$('#toc').classList.contains('hidden') || !$('#menu').classList.contains('hidden')) return closePanels();
      return;
    }
    const c = $('#content');
    if (pagingOn()) {
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey)) {
        e.preventDefault();
        return goPage(PG.page + 1);
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'PageUp' || (e.key === ' ' && e.shiftKey)) {
        e.preventDefault();
        return goPage(PG.page - 1);
      }
      if (e.key === 'Home') {
        e.preventDefault();
        return goPage(0);
      }
      if (e.key === 'End') {
        e.preventDefault();
        return goPage(PG.pages - 1);
      }
      return;
    }
    const page = c.clientHeight * 0.88;
    const line = 90;
    let dy;
    if (e.key === 'ArrowDown') dy = line;
    else if (e.key === 'ArrowUp') dy = -line;
    else if (e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey)) dy = page;
    else if (e.key === 'PageUp' || (e.key === ' ' && e.shiftKey)) dy = -page;
    else if (e.key === 'Home') dy = -c.scrollHeight;
    else if (e.key === 'End') dy = c.scrollHeight;
    else return;
    e.preventDefault();
    c.scrollBy({ top: dy, behavior: 'smooth' });
  });

  // 选中文字 → 弹工具条
  document.addEventListener('selectionchange', scheduleSel);
  document.addEventListener('pointerup', () => {
    if (!pagingOn()) updateSel();
  });
  c.addEventListener(
    'touchend',
    () => {
      setTimeout(updateSel, 80);
    },
    { passive: true },
  );
  // 点别处收起工具条和气泡
  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('#selBar, #notePop, #noteDlg')) {
      hideSelBar();
      hideNotePop();
    }
  });

  // 工具条：用 pointerdown，选区不会因此丢掉
  const selBar = $('#selBar');
  const selAct = (e) => {
    const b = e.target.closest('button');
    if (!b || !S.sel) return;
    e.preventDefault();
    const info = S.sel;
    S.sel = null; // pointerdown 之后还会来一次 click，先清掉免得建两条
    if (b.dataset.color) {
      S.selColor = b.dataset.color;
      addNote(info, b.dataset.color, false);
    } else if (b.dataset.act === 'comment') {
      addNote(info, S.selColor, true);
    }
  };
  selBar.addEventListener('pointerdown', selAct);
  selBar.addEventListener('click', selAct);

  // 气泡
  $('#notePop').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !popNote) return;
    const n = popNote;
    if (b.dataset.color) {
      setNoteColor(n, b.dataset.color);
      hideNotePop();
    } else if (b.dataset.act === 'edit') {
      hideNotePop();
      openNoteDlg(n);
    } else if (b.dataset.act === 'del') {
      removeNote(n);
    }
  });

  // 写评论
  const dlg = $('#noteDlg');
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) return closeNoteDlg();
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act === 'save') saveNoteDlg();
    else closeNoteDlg();
  });
  $('#noteDlgText').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      saveNoteDlg();
    }
  });

  // 同步配置
  const sdlg = $('#syncDlg');
  sdlg.addEventListener('click', (e) => {
    if (e.target === sdlg) return closeSyncDlg();
    const b = e.target.closest('button');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'test') testSyncDlg();
    else if (act === 'save') saveSyncDlg(false);
    else if (act === 'sync') saveSyncDlg(true);
    else closeSyncDlg();
  });

  // 云书架：GitHub / Google Drive
  const ddlg = $('#driveDlg');
  ddlg.addEventListener('click', (e) => {
    if (e.target === ddlg) return closeDriveDlg();
    const tab = e.target.closest('button[data-cloud]');
    if (tab) return setCloudKind(tab.dataset.cloud);
    const b = e.target.closest('button');
    if (!b) return;
    const act = b.dataset.act;
    if (act === 'connect') connectDrive();
    else if (act === 'refresh') refreshRemoteList('drive');
    else if (act === 'uploadAll') uploadAllBooks();
    else if (act === 'disconnect') disconnectDrive();
    else if (act === 'ghRefresh') refreshRemoteList('github');
    else if (act === 'ghUploadAll') uploadAllBooks();
    else if (act === 'ghConfig') openSyncDlg('cloud');
    else if (act === 'cancel') closeDriveDlg();
  });
  const bindCloudList = (sel) => {
    $(sel).addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.download) {
        const item = remoteByFileId(b.dataset.download);
        if (item) downloadRemote(item);
      } else if (b.dataset.del) {
        const item = remoteByFileId(b.dataset.del);
        if (item) deleteRemote(item);
      }
    });
  };
  bindCloudList('#driveList');
  bindCloudList('#ghBookList');
  const cdlg = $('#driveCodeDlg');
  cdlg.addEventListener('click', (e) => {
    if (e.target === cdlg) return closeDriveCodeDlg();
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act === 'copy') copyDeviceCode();
    else if (b.dataset.act === 'open') openDriveExternal();
    else if (b.dataset.act === 'cancel') closeDriveCodeDlg();
  });
  $('#driveVerifyUrl').addEventListener('click', (e) => {
    // 安卓 WebView 里 target=_blank 不一定能开；统一交给系统浏览器
    if (Android && Android.openUrl) {
      e.preventDefault();
      openDriveExternal();
    }
  });

  initViewer();
}

async function backToShelf() {
  closePanels();
  closeAiDlg();
  closeAiRunDlg();
  closeAiReviewDlg();
  if (aiCtl) {
    aiCtl.abort(new Error('cancelled'));
    aiCtl = null;
  }
  aiRun = null;
  aiPreview = null;
  pendingAiSource = '';
  $('#reader').classList.add('hidden');
  $('#shelf').classList.remove('hidden');
  if (Android) Android.setInReader(false);
  if (S.meta) {
    S.meta.lastRead = Date.now();
    await db.putBook(S.meta).catch(() => {});
  }
  S.meta = null;
  S.book = null;
  S.blocks = [];
  S.forceMode = null;
  S.notes = [];
  S.noteMap = new Map();
  S.sel = null;
  hideSelBar();
  hideNotePop();
  PG.blockPage = null;
  closeBookUrls();
  renderShelf();
}

// 给安卓壳用：返回键
window.appBack = function () {
  if (!$('#renameDlg').classList.contains('hidden')) {
    closeRenameDlg();
    return true;
  }
  if (!$('#importDlg').classList.contains('hidden')) {
    closeImportDlg();
    return true;
  }
  if (!$('#aiDlg').classList.contains('hidden')) {
    closeAiDlg();
    return true;
  }
  if (!$('#aiReviewDlg').classList.contains('hidden')) {
    closeAiReviewDlg();
    return true;
  }
  if (!$('#aiRunDlg').classList.contains('hidden')) {
    cancelAiRun();
    return true;
  }
  if (!$('#driveCodeDlg').classList.contains('hidden')) {
    closeDriveCodeDlg();
    return true;
  }
  if (!$('#syncDlg').classList.contains('hidden')) {
    closeSyncDlg();
    return true;
  }
  if (!$('#driveDlg').classList.contains('hidden')) {
    closeDriveDlg();
    return true;
  }
  if (!$('#noteDlg').classList.contains('hidden')) {
    closeNoteDlg();
    return true;
  }
  if (!$('#notePop').classList.contains('hidden')) {
    hideNotePop();
    return true;
  }
  if (!$('#selBar').classList.contains('hidden')) {
    hideSelBar();
    window.getSelection().removeAllRanges();
    return true;
  }
  if (!$('#viewer').classList.contains('hidden')) {
    $('#viewer').classList.add('hidden');
    return true;
  }
  if (!$('#toc').classList.contains('hidden') || !$('#menu').classList.contains('hidden')) {
    closePanels();
    return true;
  }
  if (!$('#reader').classList.contains('hidden')) {
    backToShelf();
    return true;
  }
  return false;
};

// 安卓选完文件回调
window.onPdfPicked = function (name) {
  const kind = pendingImportKind;
  pendingImportKind = 'auto';
  importPdf({ url: '__pdf__?t=' + Date.now(), name: name || 'book.pdf', kind });
};
window.onPdfPickFailed = function () {
  toast('没有选中文件');
};

// 安卓补选「原 PDF」：只把文件留下给云同步，不重新导入 / 解析
window.onSourcePicked = async function (bookId, name) {
  try {
    const bytes = new Uint8Array(await (await fetch('__pdf__?t=' + Date.now())).arrayBuffer());
    const ok = await attachSource(bookId, bytes, name || '');
    if (ok && pendingAiSource === bookId) {
      pendingAiSource = '';
      if (S.meta && S.meta.id === bookId) {
        toast('已保存原 PDF，开始复检');
        runAiReview();
      }
    }
  } catch (e) {
    pendingUploadId = null;
    pendingAiSource = '';
    toast('读取选中的 PDF 失败：' + (e && e.message ? e.message : e), 4000);
  }
};
window.onSourcePickFailed = function () {
  pendingUploadId = null;
  pendingAiSource = '';
  toast('没有选中文件');
};

// 安卓选完批注文件 / 存完批注文件回调
window.onNotesPicked = function () {
  // 内容由桥同步交过来：不走 evaluateJavascript，大文件也不用担心转义
  const text = Android && Android.takeNotes ? Android.takeNotes() : '';
  if (!text) return toast('这个文件读不出来');
  applyNotesFile(text);
};
window.onNotesPickFailed = function () {
  toast('没有选中文件');
};
window.onNotesSaved = function (ok, name) {
  toast(ok ? `已导出到 ${name || '文件'}` : '导出失败', ok ? 2800 : 3600);
};

// 调试/测试用：把内部状态挂出来
window.__readin = {
  S,
  PG,
  goPage,
  layoutPaging,
  applyPaging,
  selInfo,
  updateSel,
  addNote,
  setNoteColor,
  removeNote,
  openNoteDlg,
  closeNoteDlg,
  saveNoteDlg,
  setTab,
  hideSelBar,
  hideNotePop,
  openNotePop,
  rerenderBlock,
  rerenderBlocks,
  exportNotes,
  importNotes,
  applyNotesFile,
  openBook,
  backToShelf,
  renderReader,
  openImportDlg,
  closeImportDlg,
  chooseImportKind,
  getImportKind: () => pendingImportKind,
  nio,
  gs,
  sync,
  syncAll,
  syncBook,
  syncCfg,
  openSyncDlg,
  closeSyncDlg,
  saveSyncDlg,
  testSyncDlg,
  // 云书架：GitHub / Google Drive（端到端测试也从这里开）
  drive,
  driveauth,
  ghbooks,
  driveCfg,
  driveConnected,
  cloudKind,
  setCloudKind,
  updateCloudDlg,
  openDriveDlg,
  closeDriveDlg,
  connectDrive,
  disconnectDrive,
  refreshRemoteList,
  onCloudBook,
  uploadLocalBook,
  uploadLocalBookById,
  uploadAllBooks,
  downloadRemote,
  deleteRemote,
  remoteByFileId,
  attachSource,
  sha256Hex,
  renderShelf,
  // 多模态 AI 复检
  llm,
  openAiDlg,
  closeAiDlg,
  runAiReview,
  cancelAiRun,
  applyAiPreview,
  aiScopeInfo,
  getAiRun: () => aiRun,
  getAiPreview: () => aiPreview,
};

// ------------------------------------------------------------------ 启动
(async function main() {
  S.settings = loadSettings();
  applySettings();
  initEvents();
  try {
    await db.openDb();
  } catch (e) {
    toast('本地存储不可用');
  }
  await renderShelf();
  // 测试用：?pdf=xxx 直接导入
  const q = new URLSearchParams(location.search);
  if (q.get('pdf')) importPdf({ url: q.get('pdf'), name: q.get('name') || 'test.pdf', kind: q.get('kind') || 'auto' });
})();
