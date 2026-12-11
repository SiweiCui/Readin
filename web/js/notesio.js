// 批注的导出 / 导入：纯函数，不碰 DOM、不碰 db。
//
// 导出的是一个 JSON 文件（<书名>.readin-notes.json），每条批注带三样东西：
//   · text   摘录（和界面上存的一样，空白折叠过）
//   · block / side / start / end   位置——只当「优先找这一处」的提示，导入时不直接信
//   · pre / post   前后文——在折叠空白后的块文本里，围绕摘录那次出现各取 16 个字
// 导入时按摘录在目标设备的解析结果里重新定位，所以两台设备的解析结果不完全一样
// （解析器版本不同、PDF 不是同一份）也能对回去；对不上的条目只计数，不导入。

export const FORMAT = 'readin-notes';
export const VERSION = 1;

const CTX = 16; // 前后文各取多少个字
const SHORT = 4; // 短于这个长度的摘录必须有硬证据才认（一两个字全书能出现上千次）
const MAX_TEXT = 4000;
const MAX_COMMENT = 20000;
export const MAX_TOMBSTONES = 500; // 一本书最多留这么多条删除记录，超了丢最老的
const COLORS = ['y', 'g', 'b', 'p'];
const WS = /\s/;
const IMG_TYPES = ['fig', 'table', 'formula'];

/** 批注只可能落在文字块上；图 / 表 / 公式块和它们的图注选不中，也就没批注 */
export function isTextBlock(b) {
  return !!b && IMG_TYPES.indexOf(b.type) < 0 && (typeof b.zh === 'string' || typeof b.en === 'string');
}

/** 和 addNote 存摘录用的是同一个折叠规则 */
export function collapse(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

/**
 * 折叠空白，同时记一张「折叠后的下标 → 原始下标」的表。
 * 必须用下标循环：start/end 是 UTF-16 偏移，for...of 按码点走会对不上。
 * 换回原始区间：start = map[k]，end = map[k + len - 1] + 1（开区间）。
 */
export function normOf(raw) {
  const n = raw.length;
  let lead = 0;
  while (lead < n && WS.test(raw[lead])) lead++;
  let trail = n;
  while (trail > lead && WS.test(raw[trail - 1])) trail--;
  let norm = '';
  const map = [];
  for (let i = lead; i < trail; ) {
    if (WS.test(raw[i])) {
      let j = i;
      while (j < trail && WS.test(raw[j])) j++;
      norm += ' ';
      map.push(i); // 一串空白折成一个空格，记第一个
      i = j;
    } else {
      norm += raw[i];
      map.push(i);
      i++;
    }
  }
  return { norm, map };
}

function normEntry(cache, i, side, raw) {
  const key = i + '|' + side;
  let c = cache.get(key);
  if (!c) {
    // 先只留折叠后的字符串，命中了再花内存建映射表（全书都建表太费）
    c = { norm: collapse(raw), raw, map: null };
    cache.set(key, c);
  }
  return c;
}

function mapOf(c) {
  if (!c.map) c.map = normOf(c.raw).map;
  return c.map;
}

function occurrences(norm, text) {
  const out = [];
  if (!text) return out;
  for (let k = norm.indexOf(text); k >= 0; k = norm.indexOf(text, k + 1)) out.push(k);
  return out;
}

/** 这条批注在第 i 块的哪一侧、哪一处最像。only >= 0 时只看那一块，否则全书扫。 */
function bestIn(blocks, note, cache, only) {
  const text = note.text;
  const hint = Number.isInteger(note.start) && Number.isInteger(note.end) && note.end > note.start;
  let best = null;
  const from = only >= 0 ? only : 0;
  const to = only >= 0 ? only + 1 : blocks.length;
  for (let i = from; i < to; i++) {
    const b = blocks[i];
    if (!isTextBlock(b)) continue;
    for (const side of ['zh', 'en']) {
      const raw = b[side];
      if (typeof raw !== 'string' || !raw) continue;
      const c = normEntry(cache, i, side, raw);
      if (!c.norm.includes(text)) continue;
      const map = mapOf(c);
      for (const k of occurrences(c.norm, text)) {
        const s = map[k];
        const e = map[k + text.length - 1] + 1;
        const ov = hint ? Math.min(e, note.end) - Math.max(s, note.start) : 0;
        const pre = c.norm.slice(Math.max(0, k - CTX), k);
        const post = c.norm.slice(k + text.length, k + text.length + CTX);
        const ctxHit = (typeof note.pre === 'string' && pre === note.pre) || (typeof note.post === 'string' && post === note.post);
        let score = 0;
        if (ov > 0) score += 1000; // 和文件里的位置有重叠
        if (i === note.block) score += 200;
        if (ctxHit) score += 500;
        if (side === note.side) score += 20;
        if (hint) score -= Math.abs(s - note.start) / 1e6; // 一样像的时候取离文件里的位置近的
        const cand = { block: i, side, start: s, end: e, score, strong: ctxHit || (ov > 0 && i === note.block) };
        if (!best || cand.score > best.score) best = cand;
      }
    }
  }
  return best;
}

/**
 * 把文件里的一条批注对回目标设备的块上。返回 { block, side, start, end } 或 null。
 * side 用实际找到的那一侧：单语书会把 en 搬进 zh，两台设备版本不同也可能换了边。
 */
export function reanchor(note, blocks, cache = new Map()) {
  const text = note && note.text;
  if (!text || !blocks || !blocks.length) return null;
  const hint = Number.isInteger(note.block) && note.block >= 0 && note.block < blocks.length ? note.block : -1;
  let best = hint >= 0 ? bestIn(blocks, note, cache, hint) : null; // 先只看文件里写的那个块
  if (!best || !best.strong) {
    const all = bestIn(blocks, note, cache, -1); // 块对不上（解析结果不一样）就全书找
    if (all && (!best || all.score > best.score)) best = all;
  }
  if (!best) return null;
  if (text.length < SHORT && !best.strong) return null; // 短摘录没有硬证据，宁可不导也不乱放
  return { block: best.block, side: best.side, start: best.start, end: best.end };
}

/** 两处批注算重复：同一块同一侧、区间重叠，并且重叠够长或起点相同 */
function isDup(e, pos) {
  if (e.block !== pos.block || e.side !== pos.side) return false;
  const ov = Math.min(e.end, pos.end) - Math.max(e.start, pos.start);
  if (ov <= 0) return false; // 同一段话在一块里出现两次、两次都高亮：重叠为 0，不算重复
  return ov >= 0.8 * Math.min(e.end - e.start, pos.end - pos.start) || e.start === pos.start;
}

/**
 * 合并：重复的跳过，不删也不改目标设备上已有的批注。
 * 判重的「已有」必须包含本次刚接受的那几条，否则文件里两条落到同一处的会被同时插进去。
 * 返回 { add, update, skipped, unmatched }：add 是要新增的，update 是被补上评论 / 改色的旧批注
 * （整条给出来，直接 put 进库就行）。
 */
export function planMerge(existing, incoming, blocks) {
  const cache = new Map();
  const seen = (existing || []).map((n) => ({
    block: n.block,
    side: n.side,
    start: n.start,
    end: n.end,
    comment: n.comment || '',
    color: n.color,
    updatedAt: n.updatedAt || 0,
    ref: n,
  }));
  const add = [];
  const update = [];
  let skipped = 0;
  let unmatched = 0;
  for (const src of incoming || []) {
    const pos = reanchor(src, blocks, cache);
    if (!pos) {
      unmatched++;
      continue;
    }
    const hit = seen.find((e) => isDup(e, pos));
    if (!hit) {
      const n = {
        block: pos.block,
        side: pos.side,
        start: pos.start,
        end: pos.end,
        text: src.text,
        color: src.color,
        comment: src.comment || '',
        createdAt: src.createdAt,
        updatedAt: src.updatedAt,
      };
      add.push(n);
      seen.push({ ...n, ref: null });
      continue;
    }
    // 重复的那条别把评论丢了：文件里有而本机没有就补上，文件里更新就以文件为准
    const fill = !!src.comment && !hit.comment;
    const newer = (src.updatedAt || 0) > (hit.updatedAt || 0) && (src.comment || '') !== hit.comment;
    const recolor = (src.updatedAt || 0) > (hit.updatedAt || 0) && src.color !== hit.color;
    if (hit.ref && (fill || newer || recolor)) {
      const patched = { ...hit.ref, comment: src.comment || '', color: src.color, updatedAt: src.updatedAt };
      update.push(patched);
      hit.comment = patched.comment;
      hit.color = patched.color;
      hit.updatedAt = patched.updatedAt;
      hit.ref = patched;
    } else {
      skipped++;
    }
  }
  return { add, update, skipped, unmatched };
}

function cleanNote(n) {
  if (!n || typeof n !== 'object') return null;
  const text = collapse(n.text || '').slice(0, MAX_TEXT);
  if (!text) return null;
  const num = (v) => (Number.isInteger(v) && v >= 0 ? v : -1);
  const now = Date.now();
  return {
    srcId: typeof n.srcId === 'string' ? n.srcId.slice(0, 64) : '',
    block: num(n.block), // 位置只是提示：越界 / 缺失不算错，导入时按摘录全书找
    side: n.side === 'en' ? 'en' : 'zh',
    start: num(n.start),
    end: Number.isInteger(n.end) && n.end > num(n.start) ? n.end : -1,
    text,
    pre: typeof n.pre === 'string' ? n.pre.slice(0, 64) : '',
    post: typeof n.post === 'string' ? n.post.slice(0, 64) : '',
    color: COLORS.indexOf(n.color) >= 0 ? n.color : 'y', // 乱填的颜色 CSS 里没有，高亮会看不见
    comment: typeof n.comment === 'string' ? n.comment.slice(0, MAX_COMMENT) : '',
    createdAt: Number.isFinite(n.createdAt) ? n.createdAt : now,
    updatedAt: Number.isFinite(n.updatedAt) ? n.updatedAt : now,
  };
}

/** 清洗一条删除记录：没摘录的丢掉，位置缺失不算错（和批注一样只当提示） */
function cleanTombstone(t) {
  if (!t || typeof t !== 'object') return null;
  const text = collapse(t.text || '').slice(0, MAX_TEXT);
  if (!text) return null;
  const num = (v) => (Number.isInteger(v) && v >= 0 ? v : -1);
  return {
    block: num(t.block),
    side: t.side === 'en' ? 'en' : 'zh',
    start: num(t.start),
    end: Number.isInteger(t.end) && t.end > num(t.start) ? t.end : -1,
    text,
    pre: typeof t.pre === 'string' ? t.pre.slice(0, 64) : '',
    post: typeof t.post === 'string' ? t.post.slice(0, 64) : '',
    deletedAt: Number.isFinite(t.deletedAt) ? t.deletedAt : Date.now(),
  };
}

/** 解析并校验一个批注文件。返回 { file, bad } 或 { error }（error 是给用户看的话）。 */
export function parseImport(text) {
  let raw;
  try {
    raw = JSON.parse(String(text || '').replace(/^\uFEFF/, ''));
  } catch (e) {
    return { error: '这不是一个 JSON 文件' };
  }
  if (!raw || typeof raw !== 'object' || raw.format !== FORMAT) return { error: '这不是 Readin 的批注文件' };
  if (!(Number(raw.version) <= VERSION)) return { error: '这份批注文件来自更新的 Readin，请先升级应用' };
  const list = Array.isArray(raw.notes) ? raw.notes : [];
  const notes = [];
  let bad = 0;
  for (const n of list) {
    const c = cleanNote(n);
    if (c) notes.push(c);
    else bad++;
  }
  // 同步文件里带的删除记录：导入路径不读它（导入永远只增不删），只有同步才用
  const deleted = [];
  for (const t of Array.isArray(raw.deleted) ? raw.deleted : []) {
    const c = cleanTombstone(t);
    if (c) deleted.push(c);
  }
  const book = raw.book && typeof raw.book === 'object' ? raw.book : {};
  return {
    file: {
      book: {
        title: typeof book.title === 'string' ? book.title.slice(0, 200) : '',
        fingerprint: typeof book.fingerprint === 'string' ? book.fingerprint : '',
        blockCount: Number.isInteger(book.blockCount) ? book.blockCount : 0,
      },
      exportedAt: Number.isFinite(raw.exportedAt) ? raw.exportedAt : 0,
      notes,
      deleted,
    },
    bad,
  };
}

/** 书的指纹：同一个 PDF + 同一版解析器算出来一样。认错了有按摘录重定位兜底，所以不用加密哈希。 */
export function bookFingerprint(blocks) {
  let h = 0x811c9dc5;
  let len = 0;
  let n = 0;
  const mix = (s) => {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  };
  for (const b of blocks || []) {
    if (!isTextBlock(b)) continue;
    mix(b.type || '');
    mix('\u0001');
    mix(typeof b.zh === 'string' ? b.zh : '');
    mix('\u0001');
    mix(typeof b.en === 'string' ? b.en : '');
    mix('\u0002'); // 每块末尾加分隔符，不然「a|b」+「c」和「a」+「b|c」会算出同一个值
    len += (b.zh ? b.zh.length : 0) + (b.en ? b.en.length : 0);
    n++;
  }
  mix(String(n));
  mix(String(len));
  return 'fnv1a32:' + (h >>> 0).toString(16).padStart(8, '0');
}

export function fileNameFor(meta) {
  const t = String((meta && meta.title) || '')
    .replace(/[\/\\:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();
  return (t || 'notes') + '.' + FORMAT + '.json';
}

/** 摘录在第 i 块里的前后文；这条批注对不上（脏数据）就返回 null */
function contextOf(blocks, n, cache) {
  const b = blocks[n.block];
  if (!isTextBlock(b)) return null;
  const order = n.side === 'en' ? ['en', 'zh'] : ['zh', 'en'];
  for (const side of order) {
    const raw = b[side];
    if (typeof raw !== 'string' || !raw) continue;
    const c = normEntry(cache, n.block, side, raw);
    if (!c.norm.includes(n.text)) continue;
    const map = mapOf(c);
    let bestK = -1;
    let bestScore = -Infinity;
    for (const k of occurrences(c.norm, n.text)) {
      const s = map[k];
      const e = map[k + n.text.length - 1] + 1;
      const ov = Math.min(e, n.end) - Math.max(s, n.start);
      const score = (ov > 0 ? 1e6 : 0) - Math.abs(s - n.start); // 先认重叠，再认离得近
      if (score > bestScore) {
        bestScore = score;
        bestK = k;
      }
    }
    if (bestK < 0) continue;
    return {
      pre: c.norm.slice(Math.max(0, bestK - CTX), bestK),
      post: c.norm.slice(bestK + n.text.length, bestK + n.text.length + CTX),
    };
  }
  return null;
}

/**
 * 拼一个导出文件。opts 只给同步用：
 *   fingerprint  用 meta 上存的那个指纹（路由键要稳定，不能跟着解析器版本变）
 *   deleted      带上删除记录；手动导出不传，文件里就没有 deleted
 */
export function buildExport(meta, blocks, notes, opts = {}) {
  const cache = new Map();
  const out = (notes || []).map((n) => {
    const o = {
      srcId: n.id, // 只是给导出方自己看的；导入一律换本机新 id，沿用会静默覆盖本机批注
      block: n.block,
      side: n.side,
      start: n.start,
      end: n.end,
      text: n.text,
      color: n.color,
      comment: n.comment || '',
      createdAt: n.createdAt,
      updatedAt: n.updatedAt,
    };
    const ctx = contextOf(blocks || [], n, cache);
    if (ctx) {
      o.pre = ctx.pre;
      o.post = ctx.post;
    }
    return o;
  });
  const file = {
    format: FORMAT,
    version: VERSION,
    exportedAt: Date.now(),
    book: {
      title: (meta && meta.title) || '',
      fingerprint: opts.fingerprint || bookFingerprint(blocks),
      blockCount: (blocks || []).length,
    },
    notes: out,
  };
  if (opts.deleted && opts.deleted.length) {
    const del = [];
    for (const t of opts.deleted) {
      const c = cleanTombstone(t);
      if (c) del.push(c);
    }
    if (del.length) file.deleted = del;
  }
  return file;
}

/** 变成文件内容。孤立代理项转义掉：老 WebView 往 Java 传字符串时会把它变成 ? */
export function serialize(file) {
  const json = JSON.stringify(file, null, 2);
  return json.replace(/[\uD800-\uDFFF]/g, (m, i, s) => {
    const c = m.charCodeAt(0);
    if (c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) return m + s[i + 1]; // 正常的一对，原样
      return '\\u' + c.toString(16);
    }
    const prev = s.charCodeAt(i - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) return ''; // 已经跟前半一起处理过了
    return '\\u' + c.toString(16);
  });
}

// ------------------------------------------------------------------ 同步用的合并
//
// 同步和手动导入只差两条：
//   · 冲突严格后写赢（updatedAt 大的赢）。手动导入那条路会「文件里有评论而本机没有就补上」，
//     不看时间；同步不能这样，否则一份旧文件能把刚改的评论顶掉。
//   · 删除会传播：删掉的批注留一条删除记录（墓碑），别的设备同步时按它删掉同一条。

/** 一条批注被删掉时留下的记录。别的设备靠摘录 + 前后文把它对回自己的块上，再删掉同一条。 */
export function tombstoneOf(note, blocks, deletedAt = Date.now()) {
  if (!note || !note.text) return null;
  const t = {
    block: Number.isInteger(note.block) ? note.block : -1,
    side: note.side === 'en' ? 'en' : 'zh',
    start: Number.isInteger(note.start) ? note.start : -1,
    end: Number.isInteger(note.end) ? note.end : -1,
    text: collapse(note.text).slice(0, MAX_TEXT),
    deletedAt,
  };
  const ctx = contextOf(blocks || [], note, new Map());
  if (ctx) {
    t.pre = ctx.pre;
    t.post = ctx.post;
  }
  return t;
}

/**
 * 两份内容是不是一样。只比语义：坐标、srcId、前后文、导出时间都不比——
 * 两台设备按摘录重定位出来的坐标天然可能不同，比进去的话每次同步都会互相推一个空提交。
 */
export function sameContent(a, b) {
  const key = (f, list, fields) =>
    ((f && f[list]) || [])
      .map((x) => fields.map((k) => String(x && x[k] == null ? '' : x[k])).join('\u0001'))
      .sort();
  const notes = (f) => key(f, 'notes', ['text', 'color', 'comment', 'createdAt', 'updatedAt']);
  const dels = (f) => key(f, 'deleted', ['text', 'deletedAt']);
  const eq = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);
  return eq(notes(a), notes(b)) && eq(dels(a), dels(b));
}

/**
 * 同步时的合并：本机批注 + 远端批注 + 两边的删除记录 → 最终状态。
 * local = { notes, tombstones }，remote = { notes, deleted }。
 * 返回 { add, update, remove, tombstones, unmatched, dropped }：
 *   add        要新增的批注（没有 id / bookId，调用方补）
 *   update     被改过的旧批注（整条给出，直接 put）
 *   remove     要删掉的本机批注 id
 *   tombstones 合并后的删除记录（调用方存回 meta，并跟着文件推上去）
 *   unmatched  远端有多少条对不上本机（这几条不能推回去，否则会把它们从文件里挤掉）
 *   dropped    墓碑超过上限被丢掉多少条
 */
export function planSync(local, remote, blocks) {
  const cache = new Map();
  const pool = ((local && local.notes) || []).map((n) => ({ n, fresh: false, dirty: false }));
  let unmatched = 0;

  // 1. 远端批注对回本机坐标；和本机已有的（含本次刚接受的）比
  for (const src of (remote && remote.notes) || []) {
    const pos = reanchor(src, blocks, cache);
    if (!pos) {
      unmatched++;
      continue;
    }
    const hit = pool.find((e) => isDup(e.n, pos));
    if (!hit) {
      pool.push({
        n: {
          block: pos.block,
          side: pos.side,
          start: pos.start,
          end: pos.end,
          text: src.text,
          color: src.color,
          comment: src.comment || '',
          createdAt: src.createdAt,
          updatedAt: src.updatedAt,
        },
        fresh: true,
        dirty: false,
      });
      continue;
    }
    const cur = hit.n;
    const newer = (src.updatedAt || 0) > (cur.updatedAt || 0);
    if (newer && ((src.comment || '') !== (cur.comment || '') || src.color !== cur.color)) {
      hit.n = { ...cur, comment: src.comment || '', color: src.color, updatedAt: src.updatedAt };
      hit.dirty = true;
    }
  }

  // 2. 墓碑：本机的原样留着，远端的对回本机坐标；对不上的也原样留着，只负责继续传播
  const tombs = [];
  const addTomb = (t, anchored) => {
    // 只按「摘录 + 删除时间」去重，不按坐标：两台设备的坐标天然不同，按坐标去重的话
    // 一台把两条合成一条、另一台还是两条，sameContent 就会一直判不一样，两边来回推
    const same = tombs.find((x) => x.text === t.text && x.deletedAt === t.deletedAt);
    if (!same) {
      tombs.push({ ...t, anchored });
      return;
    }
    // 认得的那条优先（只有它带着本机坐标，才真的删得掉批注）
    if (anchored && !same.anchored) {
      same.anchored = true;
      same.block = t.block;
      same.side = t.side;
      same.start = t.start;
      same.end = t.end;
    }
  };
  // 本机墓碑带着本机坐标，但位置烂掉的话（老数据、手改过）它删不掉任何东西，只该负责传播
  const placed = (t) =>
    !!t && Number.isInteger(t.block) && t.block >= 0 && t.block < (blocks || []).length && Number.isInteger(t.start) && t.start >= 0 && Number.isInteger(t.end) && t.end > t.start;
  for (const t of (local && local.tombstones) || []) addTomb(t, placed(t));
  for (const t of (remote && remote.deleted) || []) {
    const pos = reanchor(t, blocks, cache);
    if (pos) addTomb({ ...t, block: pos.block, side: pos.side, start: pos.start, end: pos.end }, true);
    else addTomb(t, false);
  }
  tombs.sort((a, b) => (a.deletedAt || 0) - (b.deletedAt || 0));
  let dropped = 0;
  while (tombs.length > MAX_TOMBSTONES) {
    tombs.shift();
    dropped++;
  }

  // 3. 墓碑生效：删除记录不比批注旧就删掉它（删除之后又改过的批注留下）
  const killed = (n) => tombs.some((t) => t.anchored && isDup(n, t) && (t.deletedAt || 0) >= (n.updatedAt || 0));
  const add = [];
  const update = [];
  const remove = [];
  for (const e of pool) {
    if (killed(e.n)) {
      if (!e.fresh && e.n.id) remove.push(e.n.id);
      continue;
    }
    if (e.fresh) add.push(e.n);
    else if (e.dirty) update.push(e.n);
  }
  return {
    add,
    update,
    remove,
    tombstones: tombs.map((t) => {
      const o = { ...t };
      delete o.anchored;
      return o;
    }),
    unmatched,
    dropped,
  };
}
