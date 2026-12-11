// 把 pdf2zh / BabelDOC 生成的「双语对照」PDF 转成可重排的双语电子书结构。
//
// 版式假设（已在这类文件上实测）：页面被横向拼成两半，左半原文、右半译文，
// 两边各有独立的文字层；译文的段落起点与原文段落起点 y 坐标只差几个 pt。
// 单栏 PDF（mono 版 / 原版）也能处理，只是没有配对。
//
// 输出的 blocks 顺序即阅读顺序，每个块带 page / bbox，便于「查看原页」兜底。

// 解析结果的格式版本：云端元数据里带着它，将来换了算法可以判断哪些书值得重新解析。
// 只要块的种类、字段或排版规则有不兼容的变化，就把它 +1。
export const PARSER_VERSION = 1;

export const CFG = {
  paraGap: 1.35, // 段落间距 / 行距 的阈值
  pairTol: 12, // 配对时允许的 y 偏差 (pt)
  minImgW: 60,
  minImgH: 45,
  boxCover: 0.1, // 图区被文字覆盖的比例超过它 → 认为是「文字压在底图上」的提示框
  boxMinLines: 1,
  cropScale: 3, // 裁剪渲染倍数 (≈216dpi)
  cropPad: 2,
  formulaScale: 4, // 公式裁剪倍数：小字多，渲染得比插图清楚一点
};

const CJK = /[㐀-鿿豈-﫿　-〿＀-￯]/;
const CJK_SPACE = /([㐀-鿿豈-﫿　-〿＀-￯])\s+(?=[㐀-鿿豈-﫿　-〿＀-￯])/g;

// 等宽字体名。pdf.js 有时只给内部 id（g_d0_f1），拿不到字体名时靠行内特征兜底。
const MONO_FONT =
  /(mono|courier|consol|menlo|monaco|source ?code|fira ?code|jetbrains|inconsolata|iosevka|lucida console|andale mono|dejavu sans mono|liberation mono|noto sans mono|roboto mono|sf ?mono|ubuntu mono|cascadia|hack|anonymous pro|cmtt|typewriter)/i;

// 字体 ToUnicode 偶尔会漏出控制字符（页脚、图注里都见过），直接删掉
const CTRL = /[\u0000-\u0008\u000B-\u001F\u007F]/g;

// 私用区：Symbol / Wingdings 这类符号字体的项目符号常被映射到 U+F0B7 之类，
// 系统字体里没有这些码位 → 渲染成方框。常见的换成真字符，其余的直接丢掉。
const PUA = /[\uE000-\uF8FF]/g;
const PUA_MAP = {
  '\uF0B7': '\u2022', // •
  '\uF0A7': '\u25AA', // ▪
  '\uF0A8': '\u25C6', // ◆
  '\uF0A4': '\u25C7', // ◇
  '\uF0A1': '\u25A1', // □
  '\uF06E': '\u25A0', // ■
  '\uF0D8': '\u27A2', // ➢
  '\uF0D9': '\u2794', // ➔
  '\uF0E0': '\u2192', // →
  '\uF0FC': '\u2713', // ✓
  '\uF0FE': '\u2611', // ☑
  '\uF021': '\u2713', // ✓
};
// CJK 兼容表意文字（U+F900–U+FAFF、U+2F800–U+2FA1F）同样没有字形，规范化成统一汉字
const COMPAT = /[\uF900-\uFAFF\u{2F800}-\u{2FA1F}]/gu;

// 扫描件的 OCR 文字层里，字体缺字形的位置常被写成 'ÿ'（U+00FF）；中文书里
// 它几乎总是标点/间隔的占位符，换成空格最不碍读。
function cleanOcrText(t) {
  return t
    .replace(/ÿ+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

// OCR 层会把「4.1.1  标题」「图4-1  标题…」拆成两段：编号/图号和后面的文字
// 同基线、只隔一个空格。断行时不能按普通词距把它们分开。
const SEC_NO = /^\d+(?:\.\d+)+$/;
const SEC_HEAD = /^(\d+(?:\.\d+){1,3})(?![\d.])(.*)$/;
const CAP_LABEL = /^(?:图|表|figure|fig\.?|table)\s*[\d一二三四五六七八九十]+(?:[-－—.．]\d+)?[.．]?$/i;
const CAP_HEAD = /^(?:图|表|figure|fig\.?|table)\s*[\d一二三四五六七八九十]/i;

export function squeeze(text) {
  return text
    .replace(CTRL, '')
    .replace(COMPAT, (c) => c.normalize('NFKC'))
    .replace(PUA, (c) => PUA_MAP[c] || '')
    .replace(/[ \t]*\u2022[ \t]*/g, '\n\u2022 ') // 行内项目符号 → 每项一行
    .replace(CJK_SPACE, '$1')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .replace(/^\n+|\n+$/g, '')
    .trim();
}

const mul = (m1, m2) => [
  m1[0] * m2[0] + m1[1] * m2[2],
  m1[0] * m2[1] + m1[1] * m2[3],
  m1[2] * m2[0] + m1[3] * m2[2],
  m1[2] * m2[1] + m1[3] * m2[3],
  m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
  m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

const median = (arr) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// 一行里 OCR 偶尔会把某个标点/下划线的字号算成几十 pt。按文字长度加权取中位数，
// 别让一个 0.5pt 宽的「__」把整行的字号和行距带跑。
function weightedMedianSize(items) {
  const a = [];
  for (const it of items) {
    if (!it.str || !it.str.trim() || it.x1 - it.x0 < 0.5) continue;
    a.push([it.size, it.str.trim().length]);
  }
  if (!a.length) return 0;
  a.sort((p, q) => p[0] - q[0]);
  const total = a.reduce((s, p) => s + p[1], 0);
  let acc = 0;
  for (const [size, w] of a) {
    acc += w;
    if (acc * 2 >= total) return size;
  }
  return a[a.length - 1][0];
}
const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
const inside = (a, b, pad = 2) => a[0] >= b[0] - pad && a[1] >= b[1] - pad && a[2] <= b[2] + pad && a[3] <= b[3] + pad;
const overlaps = (a, b, pad = 0) => a[0] < b[2] + pad && a[2] > b[0] - pad && a[1] < b[3] + pad && a[3] > b[1] - pad;
const width = (r) => r[2] - r[0];
const height = (r) => r[3] - r[1];

// ---------------------------------------------------------------- 版式探测

/** 判断是不是「左右对照」版式，并找出中缝 x 坐标。 */
export async function detectLayout(pdfDoc, sample = 8) {
  const n = pdfDoc.numPages;
  const centers = [];
  let pageW = 0;
  let pageH = 0;
  for (let i = 1; i <= Math.min(sample, n); i++) {
    const page = await pdfDoc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    pageW = vp.width;
    pageH = vp.height;
    const tc = await page.getTextContent();
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      const m = it.transform;
      const w = it.width || 0;
      centers.push(m[4] + w / 2);
    }
  }
  if (!pageW) return { dual: false, mid: null, pageW: 0, pageH: 0 };
  if (pageW / pageH < 1.25) return { dual: false, mid: null, pageW, pageH };

  centers.sort((a, b) => a - b);
  let bestGap = 0;
  let bestMid = null;
  for (let i = 1; i < centers.length; i++) {
    const a = centers[i - 1];
    const b = centers[i];
    if (b < 0.3 * pageW || a > 0.7 * pageW) continue;
    const gap = b - a;
    if (gap > bestGap) {
      bestGap = gap;
      bestMid = (a + b) / 2;
    }
  }
  const left = centers.filter((c) => c < (bestMid ?? pageW / 2)).length;
  const right = centers.length - left;
  if (bestMid == null || bestGap < 30 || left < 15 || right < 15) return { dual: false, mid: null, pageW, pageH };
  const mid = Math.min(Math.max(bestMid, pageW * 0.45), pageW * 0.55);
  return { dual: true, mid, pageW, pageH };
}

// ---------------------------------------------------------------- 文字层

function joinItems(items) {
  let out = '';
  let prev = null;
  for (const it of items) {
    if (!it.str) continue;
    if (prev) {
      const gap = it.x0 - prev.x1;
      const last = out[out.length - 1] || '';
      const first = it.str[0];
      if (gap > 0.18 * Math.min(prev.size, it.size) && last !== ' ' && first !== ' ' && !CJK.test(last) && !CJK.test(first)) {
        out += ' ';
      }
    }
    out += it.str;
    prev = it;
  }
  return out.replace(/\s+/g, ' ').trim();
}

// 代码要保留缩进和连续空格，不能走 joinItems 的「空白压成一个空格」。
// 按字符宽度把水平空隙折成空格数，最多 12 个，避免把并排两栏的间隙也搬进来。
function joinItemsRaw(items) {
  let out = '';
  let prev = null;
  for (const it of items) {
    if (!it.str) continue;
    if (prev) {
      const gap = it.x0 - prev.x1;
      const em = Math.min(prev.size, it.size) || 10;
      if (gap > 0.12 * em && !/\s$/.test(out) && !/^\s/.test(it.str)) {
        out += ' '.repeat(Math.max(1, Math.min(12, Math.round(gap / (0.5 * em)))));
      }
    }
    out += it.str;
    prev = it;
  }
  return out
    .replace(/\t/g, '    ')
    .replace(/ /g, ' ')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .replace(/\s+$/, '');
}

/** 读一页的文字层，按左右半页分组，合并成行。 */
export async function pageLines(page, pageH, mid, fontCache) {
  const tc = await page.getTextContent();
  const styles = tc.styles || {};
  const items = [];
  const ghosts = []; // 有宽度但抽不出字的片段（字体没有 ToUnicode），只能当图看
  for (const it of tc.items) {
    const m = it.transform;
    if (!it.str || !it.str.trim()) {
      const w = it.width || 0;
      if (w > 1 && m) {
        const size = Math.hypot(m[1], m[3]) || it.height || 10;
        const top = pageH - m[5];
        ghosts.push({
          x0: m[4],
          x1: m[4] + w,
          top,
          size,
          side: mid == null ? 'L' : m[4] + w / 2 < mid ? 'L' : 'R',
          bbox: [m[4], top - 0.8 * size, m[4] + w, top + 0.25 * size],
        });
      }
      continue;
    }
    const size = Math.hypot(m[1], m[3]) || it.height || 10;
    const x0 = m[4];
    const w = it.width || 0;
    const fontId = it.fontName || '';
    // textContent.styles 在文字层一返回就已经有 fontFamily（monospace / sans-serif），
    // 不用等 commonObjs 里的字体对象解析完，是认代码字体最稳的一条路。
    const monoFamily = !!(styles[fontId] && /mono/i.test(styles[fontId].fontFamily || ''));
    let font = fontId;
    if (fontCache && font) {
      if (!fontCache.has(font)) {
        let name = font;
        try {
          const o = page.commonObjs && page.commonObjs.has(font) ? page.commonObjs.get(font) : null;
          if (o && (o.name || o.loadedName)) name = o.name || o.loadedName;
        } catch (e) {
          /* 字体对象还没解析出来，用内部 id 也不影响排版 */
        }
        fontCache.set(font, name);
      }
      font = fontCache.get(font);
    }
    items.push({
      x0,
      x1: x0 + w,
      base: m[5],
      size,
      str: it.str,
      font,
      bold: /bold|black|heavy|semibold|demi/i.test(font),
      italic: /italic|oblique/i.test(font),
      mono: monoFamily || MONO_FONT.test(font),
    });
  }

  const sides = { L: [], R: [] };
  for (const it of items) it.side = mid == null ? 'L' : (it.x0 + it.x1) / 2 < mid ? 'L' : 'R';

  for (const side of ['L', 'R']) {
    const arr = items.filter((i) => i.side === side).sort((a, b) => b.base - a.base || a.x0 - b.x0);
    // 全页词距的中位数：单空隙的行用它当参照
    const allGaps = [];
    for (let i = 1; i < arr.length; i++) {
      const a = arr[i - 1];
      const b = arr[i];
      if (Math.abs(a.base - b.base) <= 2) {
        const g = b.x0 - a.x1;
        if (g > 0 && g < 60) allGaps.push(g);
      }
    }
    const pageMed = allGaps.length ? median(allGaps) : 0;

    // 先按基线分组。容差跟字号走但要封顶：扫描件的 OCR 层偶尔把标点/下划线
    // 的字号算成几十 pt，按 0.35×字号算出来的容差会把相邻两三行并成一行。
    const groups = [];
    for (const it of arr) {
      const g = groups[groups.length - 1];
      const tol = Math.max(1.5, Math.min(3, 0.35 * Math.max(g ? g.size : it.size, it.size)));
      if (g && Math.abs(g.base - it.base) <= tol) {
        g.items.push(it);
        g.size = Math.max(g.size, it.size);
      } else groups.push({ base: it.base, size: it.size, items: [it], side });
    }
    // 再在组内找断点：并排两栏之间只有一个异常大的空隙；
    // 而两端对齐的窄栏是「每个词距都很大」，不能拆——所以参照物取本行最小词距。
    // 扫描件的 OCR 层还要求两件事：① 组内先按 x 排序再量空隙（基线抖动会把顺序打乱）；
    // ② 阈值不能有 18pt 那么高——图注/图内标签离正文常常只有 10~15pt。
    const lines = [];
    for (const g of groups) {
      const its = g.items.slice().sort((a, b) => a.x0 - b.x0);
      const gaps = [];
      for (let i = 1; i < its.length; i++) gaps.push(its[i].x0 - its[i - 1].x1);
      const ref = gaps.length >= 2 ? Math.min(...gaps) : pageMed;
      const lineSize = weightedMedianSize(its) || g.size;
      const thr = Math.max(10, 0.9 * lineSize, 2.2 * ref);
      let cur = { base: g.base, items: [its[0]], side };
      let capJoin = false; // 正在把同一基线上的图注后半句并回来
      for (let i = 1; i < its.length; i++) {
        const n = its[i];
        const text = cur.items.map((x) => x.str).join('').trim();
        if (gaps[i - 1] > thr) {
          const nt = n.str.trim();
          const secJoin = SEC_NO.test(text) && /^[\p{L}\p{N}]/u.test(nt);
          const capStart = CAP_LABEL.test(text) && !CAP_HEAD.test(nt);
          if (secJoin || (capJoin && !CAP_HEAD.test(nt)) || capStart) {
            cur.items.push(n);
            if (capStart) capJoin = true;
            continue;
          }
          lines.push(cur);
          cur = { base: g.base, items: [n], side };
          capJoin = false;
        } else cur.items.push(n);
      }
      lines.push(cur);
    }
    for (const ln of lines) {
      ln.items.sort((a, b) => a.x0 - b.x0);
      ln.x0 = Math.min(...ln.items.map((i) => i.x0));
      ln.x1 = Math.max(...ln.items.map((i) => i.x1));
      ln.size = weightedMedianSize(ln.items) || Math.max(...ln.items.map((i) => i.size));
      ln.bold = ln.items.some((i) => i.bold);
      ln.italic = ln.items.every((i) => i.italic);
      ln.font = ln.items[0].font;
      ln.text = joinItems(ln.items);
      ln.raw = joinItemsRaw(ln.items);
      ln.mono = ln.items.filter((i) => i.mono).length * 2 >= ln.items.length;
      ln.top = pageH - ln.base; // 基线的自上而下坐标
      ln.bbox = [ln.x0, ln.top - 0.8 * ln.size, ln.x1, ln.top + 0.25 * ln.size];
    }
    // OCR 层会把表格竖线/边框读成字号几百 pt 的「_」「—」，它们会变成假标题
    sides[side] = lines.filter((l) => l.text && !(l.size > 48 && !/[\p{L}\p{N}]/u.test(l.text)));
  }
  sides.ghosts = ghosts;
  return sides;
}

// ---------------------------------------------------------------- 图形层

/** 走一遍 operator list，收集图片与矢量路径的包围盒（自上而下坐标）。 */
export async function pageGraphics(page, pageH, OPS) {
  const imgs = [];
  const paths = [];
  let ops;
  try {
    ops = await page.getOperatorList();
  } catch (e) {
    return { imgs, paths };
  }
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const pushRect = (list, m, x0, y0, x1, y1) => {
    const pts = [apply(m, x0, y0), apply(m, x1, y0), apply(m, x0, y1), apply(m, x1, y1)];
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    list.push([Math.min(...xs), pageH - Math.max(...ys), Math.max(...xs), pageH - Math.min(...ys)]);
  };

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i];
    switch (fn) {
      case OPS.save:
        stack.push(ctm.slice());
        break;
      case OPS.restore:
        ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
        break;
      case OPS.transform:
        ctm = mul(args, ctm); // cm 是 M × CTM_old，新矩阵先作用于坐标
        break;
      case OPS.paintFormXObjectBegin:
        stack.push(ctm.slice());
        if (args && args[0]) ctm = mul(args[0], ctm);
        break;
      case OPS.paintFormXObjectEnd:
        ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
        break;
      case OPS.paintImageXObject:
      case OPS.paintInlineImageXObject:
      case OPS.paintImageXObjectRepeat:
        pushRect(imgs, ctm, 0, 0, 1, 1);
        break;
      case OPS.constructPath: {
        const sub = args[0];
        const c = args[1];
        let k = 0;
        const pts = [];
        for (const op of sub) {
          if (op === OPS.moveTo || op === OPS.lineTo) {
            pts.push([c[k], c[k + 1]]);
            k += 2;
          } else if (op === OPS.curveTo) {
            pts.push([c[k], c[k + 1]], [c[k + 2], c[k + 3]], [c[k + 4], c[k + 5]]);
            k += 6;
          } else if (op === OPS.curveTo2 || op === OPS.curveTo3) {
            pts.push([c[k], c[k + 1]], [c[k + 2], c[k + 3]]);
            k += 4;
          } else if (op === OPS.rectangle) {
            pts.push([c[k], c[k + 1]], [c[k] + c[k + 2], c[k + 1] + c[k + 3]]);
            k += 4;
          } else if (op === OPS.closePath) {
            /* 无坐标 */
          } else {
            k = c.length; // 不认识的路径算子，放弃这条路径
          }
        }
        if (pts.length) {
          const xs = [];
          const ys = [];
          for (const p of pts) {
            const q = apply(ctm, p[0], p[1]);
            xs.push(q[0]);
            ys.push(q[1]);
          }
          paths.push([Math.min(...xs), pageH - Math.max(...ys), Math.max(...xs), pageH - Math.min(...ys)]);
        }
        break;
      }
      default:
        break;
    }
  }
  return { imgs, paths };
}

/** 竖直相邻的图片拼成一张图（BabelDOC 常把一张图切成上下两块）。 */
export function groupRects(rects, gap = 6) {
  const out = [];
  for (const r of [...rects].sort((a, b) => a[1] - b[1])) {
    const hit = out.find((o) => r[1] - o[3] < gap && r[0] < o[2] + 4 && r[2] > o[0] - 4);
    if (hit) {
      const u = union(hit, r);
      hit[0] = u[0];
      hit[1] = u[1];
      hit[2] = u[2];
      hit[3] = u[3];
    } else out.push([...r]);
  }
  return out;
}

/** 用矢量线 / 填充矩形找表格区域。 */
export function tableRegions(paths, colX0, colX1) {
  const colW = colX1 - colX0;
  const h = [];
  const v = [];
  const fills = [];
  for (const r of paths) {
    const w = width(r);
    const hh = height(r);
    if (w >= 0.45 * colW && hh <= 5) h.push(r);
    else if (hh >= 18 && w <= 5) v.push(r);
    else if (w >= 8 && hh >= 8) fills.push(r);
  }
  const clusters = [];
  for (const r of [...h, ...v]) {
    const hit = clusters.find((c) => overlaps(c.box, r, 14));
    if (hit) {
      hit.box = union(hit.box, r);
      hit.n++;
    } else clusters.push({ box: [...r], n: 1 });
  }
  // 横线簇和竖线簇可能各自成簇，再把它们并一次
  let again = true;
  while (again) {
    again = false;
    for (let i = 0; i < clusters.length && !again; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        if (overlaps(clusters[i].box, clusters[j].box, 4)) {
          clusters[i].box = union(clusters[i].box, clusters[j].box);
          clusters[i].n += clusters[j].n;
          clusters.splice(j, 1);
          again = true;
          break;
        }
      }
    }
  }
  return clusters
    .filter((c) => width(c.box) >= 0.6 * colW && height(c.box) >= 40 && c.n >= 4)
    .map((c) => {
      let box = c.box; // 把落在表格范围内的填充矩形并进来，得到完整外框
      for (const f of fills) if (inside(f, box, 6)) box = union(box, f);
      return box;
    });
}

// ---------------------------------------------------------------- 段落

function isBullet(t) {
  if (/^[\uE000-\uF8FF]/.test(t)) return true; // 私用区符号（Symbol 字体里的圆点）
  if (/^[•●▪‣◦]\s*\S/.test(t)) return true;
  return /^([·–—\-*]|\(?\d{1,2}[.)、]|\(?[a-z][.)])\s/.test(t);
}

// ---------------------------------------------------------------- 公式
//
// 公式在文字层里是「二维」的：分式、上下标、根号靠字形位置拼出来，
// 抽成一行文字必然散架；数学字体还经常没有 ToUnicode，抽出来是方框或空白。
// 所以公式不重排，整块裁剪成图片（和插图走同一条路），点一下可以放大看。

const MATH_RE =
  /[\u{00B1}-\u{00B1}\u{00D7}-\u{00D7}\u{00F7}-\u{00F7}\u{0370}-\u{03FF}\u{2070}-\u{209F}\u{2100}-\u{214F}\u{2190}-\u{21FF}\u{2200}-\u{22FF}\u{27C0}-\u{27EF}\u{2900}-\u{297F}\u{2A00}-\u{2AFF}\u{1D400}-\u{1D7FF}]/gu;
const MATH_FONT = /(cmsy|cmmi|cmex|msam|msbm|mtmi|mt-extra|stix|asana|euclid|symbol|wingding|esint|math)/i;

function mathCount(t) {
  const m = t.match(MATH_RE);
  return m ? m.length : 0;
}

/** 把相邻的包围盒并成块（贪心，够用）。 */
export function groupBoxes(boxes, pad = 6) {
  const out = [];
  for (const b of boxes) {
    const hit = out.find((g) => overlaps(g, b, pad));
    if (hit) hit.bbox = union(hit.bbox, b);
    else out.push({ bbox: [...b] });
  }
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < out.length && !merged; i++) {
      for (let j = i + 1; j < out.length; j++) {
        if (overlaps(out[i].bbox, out[j].bbox, pad)) {
          out[i].bbox = union(out[i].bbox, out[j].bbox);
          out.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
  }
  return out;
}

/**
 * 找出公式块。
 * 公式在文字层里是散的：分式的分子、分母、根号各自落在不同基线上，
 * 所以先按「数学符号密度」挑出可疑的行，再按包围盒的邻近度拼回一块，
 * 最后整块校验（符号够多、别把一整页吞进去）。
 * 纯 ASCII 的公式（E = mc² 那种）没有数学符号，只能靠「上下都留白 + 有等号」认。
 */
export function formulaRegions(lines, colW = 0, bodySize = 0) {
  if (!lines.length) return [];
  const sorted = [...lines].sort((a, b) => a.top - b.top);
  const eqOf = (t) => (t.match(/[=<>≈≤≥]/g) || []).length;
  const iso = new Map(); // 行 → { above, below }
  for (let i = 0; i < sorted.length; i++) {
    const ln = sorted[i];
    const up = i > 0 ? ln.bbox[1] - sorted[i - 1].bbox[3] : Infinity;
    const dn = i + 1 < sorted.length ? sorted[i + 1].bbox[1] - ln.bbox[3] : Infinity;
    iso.set(ln, { above: up > 0.45 * ln.size, below: dn > 0.45 * ln.size });
  }

  const cand = [];
  for (const ln of lines) {
    const t = ln.text || '';
    const len = t.replace(/\s/g, '').length;
    if (!len) continue;
    if (bodySize && ln.size > bodySize * 1.15) continue; // 大字号是标题，不是公式
    const m = mathCount(t);
    const dense = m >= 1 && m / len >= 0.25;
    const tiny = len <= 12 && m >= 1; // 公式碎片：单独一个 𝑣、一个 2
    const byFont = MATH_FONT.test(ln.font || '') && len <= 80 && m >= 1;
    const sp = iso.get(ln);
    const ascii = sp && sp.above && sp.below && len <= 60 && eqOf(t) >= 1 && !/^(figure|fig\.|table|图|表)\b/i.test(t);
    if (dense || tiny || byFont || ascii) cand.push(ln);
  }
  if (!cand.length) return [];
  const groups = [];
  for (const ln of cand) {
    const hit = groups.find((g) => overlaps(g.bbox, ln.bbox, 6));
    if (hit) {
      hit.lines.push(ln);
      hit.bbox = union(hit.bbox, ln.bbox);
    } else groups.push({ lines: [ln], bbox: [...ln.bbox] });
  }
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < groups.length && !merged; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        if (overlaps(groups[i].bbox, groups[j].bbox, 6)) {
          groups[i].bbox = union(groups[i].bbox, groups[j].bbox);
          groups[i].lines.push(...groups[j].lines);
          groups.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
  }
  // 同一个公式的左右两半可能被拆成两块（x = … 的左端和右端），再放宽一点并一次
  let merged2 = true;
  while (merged2) {
    merged2 = false;
    for (let i = 0; i < groups.length && !merged2; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        if (overlaps(groups[i].bbox, groups[j].bbox, 16)) {
          groups[i].bbox = union(groups[i].bbox, groups[j].bbox);
          groups[i].lines.push(...groups[j].lines);
          groups.splice(j, 1);
          merged2 = true;
          break;
        }
      }
    }
  }
  // 公式里的纯数字（分式的分子/分母、根号指数）本身不含数学符号，
  // 但它们就落在公式块里，必须一起带走，否则会变成散落的文字碎片
  for (const g of groups) {
    const box = [g.bbox[0] - 12, g.bbox[1] - 18, g.bbox[2] + 12, g.bbox[3] + 18];
    for (const ln of lines) {
      if (g.lines.includes(ln)) continue;
      if (bodySize && ln.size > bodySize * 1.15) continue;
      if (inside(ln.bbox, box, 0) && ln.x0 >= g.bbox[0] - 12 && ln.x1 <= g.bbox[2] + 12) {
        g.lines.push(ln);
        g.bbox = union(g.bbox, ln.bbox);
      }
    }
  }
  return groups.filter((g) => {
    const txt = g.lines.map((l) => l.text).join(' ');
    const len = txt.replace(/\s/g, '').length;
    const m = mathCount(txt);
    const first = iso.get(g.lines[0]);
    const last = iso.get(g.lines[g.lines.length - 1]);
    const isolated = first && last && first.above && last.below;
    const mathy = m >= 4 && m / len >= 0.2;
    const ascii = isolated && eqOf(txt) >= 1 && len <= 90;
    if (!mathy && !ascii) return false; // 零星几个符号 → 还是当普通文字
    if (txt.length > 600) return false;
    if (width(g.bbox) < 20 || height(g.bbox) < 6) return false;
    if (colW && width(g.bbox) > 1.15 * colW) return false; // 跨栏了，多半是表格
    return true;
  });
}

/** 行首左侧的小图形 = 项目符号（圆点常被画成路径，文字层里没有）。 */
export function markBullets(lines, marks) {
  if (!marks || !marks.length) return;
  for (const ln of lines) {
    const hit = marks.find(
      (m) =>
        m[2] <= ln.x0 + 1.5 &&
        ln.x0 - m[2] <= 32 &&
        (m[1] + m[3]) / 2 >= ln.top - 0.95 * ln.size &&
        (m[1] + m[3]) / 2 <= ln.top + 0.2 * ln.size,
    );
    if (hit) ln.mark = true;
  }
}

const CODE_KEYWORD =
  /\b(?:function|def|class|import|from|return|if|else|elif|for|while|switch|case|break|continue|const|let|var|public|private|protected|static|void|int|float|double|char|struct|enum|namespace|using|template|typename|package|func|fn|impl|match|async|await|yield|try|catch|throw|new|this|self|nil|null|true|false|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|JOIN|#include|#define|console\.log|print\(|System\.out)\b/i;
const CODE_MARK = /(?:\/\/|\/\*|\*\/|#\s|--\s|;\s*$|=>|->|::|<\/?[a-z][\w-]*>|[{}][\s;]*$)/i;
const CODE_PUNCT = /[{}[\]();=<>+\-*/%&|^~!]/g;

/** 一段是不是代码。等宽字体是最强信号；没有字体信息时看关键字、标点和行尾特征。 */
function codeLike(p) {
  if (!p.lines.length) return false;
  const mono = p.lines.filter((l) => l.mono).length / p.lines.length;
  const text = p.lines.map((l) => l.text).join('\n');
  const nonSpace = text.replace(/\s/g, '');
  if (!nonSpace) return false;
  const punct = (nonSpace.match(CODE_PUNCT) || []).length / nonSpace.length;
  let score = 0;
  if (mono >= 0.6) score += 3;
  else if (mono >= 0.3) score += 1;
  if (CODE_MARK.test(text)) score += 1;
  if (CODE_KEYWORD.test(text)) score += 2;
  if (punct >= 0.12) score += 1;
  // 中文正文里的括号/分号很多，句读也密；代码注释里出现中文则不重罚
  if (/[，。；：？！]/.test(text)) score -= 2;
  if (CJK.test(text)) score -= 1;
  if (p.lines.length === 1 && text.length < 24) score -= 1;
  return score >= 3;
}

/** 按行首 x 坐标还原代码缩进：同一段里最靠左的行当基准，其余按字符宽度折算空格。 */
function codeTextFor(p) {
  const lines = p.lines;
  const base = Math.min(...lines.map((l) => l.x0));
  // 等宽字体常见的前进宽度是 0.6 em（Courier / DejaVu / Menlo），用 0.6 量缩进
  // 比 0.55 更接近纸面；0.55 会把 8 个空格算成 9 个。
  const charW = median(lines.map((l) => l.size * 0.6)) || 6;
  return lines
    .map((l) => {
      const ind = Math.max(0, Math.min(24, Math.round((l.x0 - base) / charW)));
      const raw = (l.raw != null ? l.raw : l.text).replace(/^\s+/, '');
      return ' '.repeat(ind) + raw;
    })
    .join('\n');
}

function guessCodeLang(text) {
  if (/#include|std::|int\s+main\s*\(|cout\s*<</.test(text)) return 'cpp';
  if (/^\s*(?:def|class)\s+\w+|^\s*(?:from|import)\s+\w+|print\s*\(/m.test(text)) return 'python';
  if (/\b(?:public|private)\s+(?:static\s+)?(?:class|void|int|String)\b|System\.out/.test(text)) return 'java';
  if (/^\s*(?:SELECT|INSERT|UPDATE|DELETE|CREATE)\b/im.test(text)) return 'sql';
  if (/^\s*(?:package|func)\s+\w+|:=\s*/.test(text)) return 'go';
  if (/\bfn\s+\w+|let\s+mut\b|println!/.test(text)) return 'rust';
  if (/\bfunction\b|=>|console\.log|\bconst\s+\w+\s*=/.test(text)) return 'javascript';
  if (/^\s*(?:#!|\$ |sudo |npm |git )/m.test(text)) return 'bash';
  return '';
}

/** 缩进不同的代码行会被左边界规则拆成几段；行距还连着就并回一个代码块。 */
function mergeCodeParas(paras) {
  const out = [];
  for (const p of paras) {
    const a = out[out.length - 1];
    if (a && a.code && p.code) {
      const gap = p.top - a.bottom;
      const ox = Math.max(0, Math.min(a.bbox[2], p.bbox[2]) - Math.max(a.bbox[0], p.bbox[0]));
      const minW = Math.max(1, Math.min(width(a.bbox), width(p.bbox)));
      if (gap >= -2 && gap <= 3.2 * Math.max(a.size, p.size) && ox >= 0.5 * minW) {
        a.lines.push(...p.lines);
        a.text = squeeze(a.lines.map((l) => l.text).join(' '));
        a.bbox = union(a.bbox, p.bbox);
        a.bottom = p.bottom;
        a.nLines = a.lines.length;
        a.size = Math.max(a.size, p.size);
        a.codeText = codeTextFor(a);
        a.lang = guessCodeLang(a.codeText);
        continue;
      }
    }
    out.push(p);
  }
  return out;
}

/**
 * 把行拼成段落。
 * 关键点：按「左边界」分流。一页上可能同时存在通栏正文、图旁窄栏文字、图注，
 * 它们的行距各不相同，混在一个序列里会互相干扰；同一左边界才是一条流。
 */
export function buildParagraphs(lines, col) {
  if (!lines.length) return [];
  const sorted = [...lines].sort((a, b) => b.base - a.base); // base 自下而上，所以降序 = 自上而下
  const all = [];
  for (let i = 1; i < sorted.length; i++) {
    const d = sorted[i - 1].base - sorted[i].base;
    if (d > 2 && d < 40) all.push(d);
  }
  const pitch = median(all) || 14;
  const colW = col ? col[1] - col[0] : 0;
  const paras = [];
  const lastByX = new Map(); // 左边界 → 该流上一行
  const recentByX = new Map(); // 左边界 → 最近的行距
  let cur = null;
  let prev = null;
  for (const ln of sorted) {
    const key = Math.round(ln.x0 / 6);
    let ref = lastByX.get(key);
    if (!ref && prev && Math.abs(prev.x0 - ln.x0) <= 25 && prev.base - ln.base <= 2.2 * ln.size) {
      ref = prev; // 悬挂缩进：首行和续行左边界不同，但仍是同一段
    }
    const gap = ref ? ref.base - ln.base : Infinity;
    const recent = recentByX.get(key) || [];
    const local = recent.length >= 2 ? median(recent) : pitch;
    const thr = CFG.paraGap * local;
    const sizeJump = ref ? Math.abs(ref.size - ln.size) > 1 : false;
    const bullet = isBullet(ln.text) || ln.mark;
    // 等宽字体和比例字体交替出现时一定是不同的内容（代码和正文），不能并成一段
    const monoJump = !!(ref && ref.mono !== ln.mono && (ref.mono || ln.mono));
    // 上一行没排满才更像段落结束
    const endedShort = !col || !ref || ref.x1 < col[1] - 0.12 * colW;
    const newPara = !cur || sizeJump || bullet || monoJump || (gap > thr && (endedShort || gap > 1.9 * pitch));
    if (newPara) {
      cur = { lines: [], side: ln.side, base: ln.base, size: ln.size, pitch };
      paras.push(cur);
    }
    cur.lines.push(ln);
    if (gap > 2 && gap < 40) {
      recent.push(gap);
      if (recent.length > 5) recent.shift();
      recentByX.set(key, recent);
    }
    lastByX.set(key, ln);
    prev = ln;
  }
  for (const p of paras) {
    const raw = p.lines.map((l) => l.text).join(' ');
    // 段内各行的字号取中位数：OCR 会给个别行估出离谱的字号，取最大值会把整段抬成标题
    p.size = median(p.lines.map((l) => l.size));
    p.text = squeeze(raw);
    p.bbox = p.lines.map((l) => l.bbox).reduce(union);
    p.top = p.lines[0].top;
    p.bottom = p.lines[p.lines.length - 1].bbox[3];
    p.bold = p.lines.every((l) => l.bold);
    p.italic = p.lines.every((l) => l.italic);
    p.bullet = isBullet(raw) || p.lines.some((l) => l.mark);
    // 项目符号交给 CSS 画，文本里的去掉；「1.」「a)」这种编号要留着
    p.num = /^\(?\d{1,2}[.)、]|^\(?[a-z][.)]\s/.test(p.text);
    if (p.bullet && !p.num) p.text = p.text.replace(/^[•●▪‣◦]\s*/, '').trim();
    p.nLines = p.lines.length;
    p.code = codeLike(p);
    if (p.code) {
      p.codeText = codeTextFor(p);
      p.lang = guessCodeLang(p.codeText);
    }
  }
  return mergeCodeParas(paras);
}

/** 用一组行重建段落对象（拆分被 OCR 并进正文的编号标题时用）。 */
function reflowPara(p, lines) {
  const raw = lines.map((l) => l.text).join(' ');
  const q = { ...p, lines };
  q.size = median(lines.map((l) => l.size));
  q.text = squeeze(raw);
  q.bbox = lines.map((l) => l.bbox).reduce(union);
  q.top = lines[0].top;
  q.bottom = lines[lines.length - 1].bbox[3];
  q.bold = lines.every((l) => l.bold);
  q.italic = lines.every((l) => l.italic);
  q.bullet = isBullet(raw) || lines.some((l) => l.mark);
  q.num = /^\(?\d{1,2}[.)、]|^\(?[a-z][.)]\s/.test(q.text);
  q.nLines = lines.length;
  return q;
}

// ---------------------------------------------------------------- 页眉页脚

/**
 * 找出页眉页脚：必须同时满足 ① 位于页面最上/最下 10% ② 在半数以上页面出现
 * ③ 去掉数字后文字基本一致（页码会变，但running title 不变）。
 * 只看「位置重复」会把每页第一行正文误判成页眉，所以第 ③ 条不能省。
 */
export function detectBands(pagesLines, pageH, minShare = 0.5) {
  // 先按「去掉数字后的文字」分组，再要求位置稳定。
  // 不能先按基线分桶：扫描件的 OCR 基线有 ±4pt 抖动，同一行页眉会被拆进几个桶里，
  // 每桶都不够半数，页眉就漏掉了。
  const groups = new Map();
  for (const pl of pagesLines) {
    for (const side of ['L', 'R']) {
      for (const ln of pl.lines[side]) {
        const frac = ln.top / pageH;
        if (frac > 0.1 && frac < 0.9) continue;
        if (ln.text.length > 120) continue;
        const norm = ln.text.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').replace(/\d+/g, '#').replace(/\s+/g, '');
        if (!norm) continue;
        const key = side + ':' + norm;
        let g = groups.get(key);
        if (!g) groups.set(key, (g = { side, bases: [], pages: new Set() }));
        g.bases.push(ln.base);
        g.pages.add(pl);
      }
    }
  }
  const total = pagesLines.length || 1;
  const out = [];
  for (const g of groups.values()) {
    if (g.pages.size < minShare * total) continue;
    const base = median(g.bases);
    const near = g.bases.filter((b) => Math.abs(b - base) <= 8).length;
    if (near < 0.8 * g.bases.length) continue; // 同一句话在页顶/页底到处跑 → 不是页眉
    out.push({ side: g.side, base });
  }
  return out;
}

export function inBand(ln, bands) {
  return bands.some((b) => b.side === ln.side && Math.abs(b.base - ln.base) <= 6);
}

// ---------------------------------------------------------------- 影印版版面
//
// 扫描页整页就是一张图，PDF 里的图片 / 矢量包围盒帮不上忙。图区只能从 OCR 文字层反推：
//   ① 图注（「图 4-1 …」）是可靠的锚点，图一般在它上方；
//   ② 图里的标签起点通常偏右，或者和多栏表格 / 代码清单的其他列同基线；
//   ③ 正文行的特征是：从左边界起排，并且不会和右侧标签同基线。
// 找到图区后仍然走 renderCrop：从扫描页上裁，图里的线条、电路、表格都在。

const overlapX = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
// 图注块只有 bbox，没有 x0/x1；两种对象都要能算中心
const centerX = (o) => ((o.x0 != null ? o.x0 : o.bbox[0]) + (o.x1 != null ? o.x1 : o.bbox[2])) / 2;
const lineCenterInside = (l, r, pad = 2) => {
  const cx = centerX(l);
  const cy = (l.bbox[1] + l.bbox[3]) / 2;
  return cx >= r[0] - pad && cx <= r[2] + pad && cy >= r[1] - pad && cy <= r[3] + pad;
};

function findScanCaptions(lines, bodySize, pitch, islandSeed, colX0, colX1) {
  const byTop = [...lines].sort((a, b) => a.top - b.top || a.x0 - b.x0);
  const capLines = new Set();
  const caps = [];
  const medianSize = (block) => {
    const a = block.lines.map((x) => x.size).sort((m, n) => m - n);
    return a[Math.floor(a.length / 2)];
  };
  for (const l of byTop) {
    if (capLines.has(l) || !CAPTION.test(l.text)) continue;
    if (l.size > bodySize * 0.99) continue; // 正文里「图 4-2 给出了…」这种引用不是图注
    // 图注通常贴着图内的标签，下面才是正文；如果紧挨着的上下两行都是正文，
    // 且横向也压着这一行，那它多半只是正文里提到图号，不能当图注。
    const prev = byTop.filter((n) => n !== l && n.bbox[3] <= l.bbox[1] + 1).pop();
    const next = byTop.find((n) => n !== l && n.bbox[1] >= l.bbox[3] - 1);
    const w = Math.max(1, l.x1 - l.x0);
    const ovPrev = prev ? overlapX(prev.x0, prev.x1, l.x0, l.x1) : 0;
    const ovNext = next ? overlapX(next.x0, next.x1, l.x0, l.x1) : 0;
    if (
      prev &&
      next &&
      !islandSeed.has(prev) &&
      !islandSeed.has(next) &&
      ovPrev > 0.2 * w &&
      ovNext > 0.2 * w
    ) {
      continue;
    }
    const block = { lines: [l], bbox: [...l.bbox], size: l.size, text: l.text };
    capLines.add(l);
    // OCR 常把一行图注按空隙拆成几段（「图4-1」+ 标题 + 后半句），先并回同一行
    for (const n of byTop) {
      if (n === l || capLines.has(n)) continue;
      if (Math.abs(n.base - l.base) > 2 || n.x0 < l.x0 - 2) continue;
      if (n.x0 > block.bbox[2] + 40) continue;
      if (n.size > l.size + 2.5) continue;
      if (CAPTION.test(n.text)) continue; // 旁边另一张图的图注
      block.lines.push(n);
      capLines.add(n);
      block.bbox = union(block.bbox, n.bbox);
      block.text += ' ' + n.text;
    }
    const sameBaseCount = block.lines.length; // 同一基线上并回来的分段，不算续行
    let last = l;
    let extra = 0;
    for (const n of byTop) {
      if (n === l || capLines.has(n) || extra >= 6) continue;
      if (n.top <= l.top + 2) continue;
      if (n.top - last.bbox[3] > 1.5 * pitch) continue;
      // 图注字号一般比正文小一截；个别行 OCR 会估大，只要它还是窄行、
      // 且左缘是缩进的（正文会从左边距起排），也按续行处理。
      const narrow = n.x1 - n.x0 <= 0.9 * Math.max(1, colX1 - colX0) && n.x0 >= colX0 + 10;
      if (n.size > medianSize(block) + 0.8 && !(n.size <= bodySize * 1.15 && narrow)) continue;
      if (CAPTION.test(n.text)) continue; // 下一条图注，不是续行
      // 续行从图注首行标题的右缘继续往右排（「图118 标题」的下一行可能更长），
      // 所以只要求左缘落在图注块附近，右缘不设限——吸收后块会自己变宽。
      // 正文行会从左边距重新起排，左缘检查能把它挡在外面。
      if (n.x0 < block.bbox[0] - 15 || n.x0 > block.bbox[2] + 30) continue;
      block.lines.push(n);
      capLines.add(n);
      block.bbox = union(block.bbox, n.bbox);
      block.text += ' ' + n.text;
      last = n;
      extra++;
    }
    // 图注的正下方如果紧贴着从正文左边距起排的行，那这行是上一段的续行
    // （中文段首缩进、续行回到左边距），刚并进来的「续行」其实是下面的正文。
    // 图注首行本身也可能是段落的第一行，所以只有退掉这些正文大小的行之后
    // 仍然贴着左边距，才判定整行不是图注。
    const nextBelow = () => byTop.find((n) => !block.lines.includes(n) && n.bbox[1] >= block.bbox[3] - 1);
    const bodyEdge = (n) =>
      n &&
      n.bbox[1] - block.bbox[3] <= 1.2 * pitch &&
      n.x0 <= colX0 + 5 &&
      !islandSeed.has(n) &&
      // 候选行本身要像正文段落的段首：比左边距缩进几个字（图注通常从正文
      // 左边距起排），而且在同一栏里、被下面那行横向压着。
      l.x0 >= colX0 + 8 &&
      l.x0 <= colX0 + 30 &&
      overlapX(n.x0, n.x1, l.x0, l.x1) > 0.3 * (l.x1 - l.x0);
    let below = nextBelow();
    if (bodyEdge(below)) {
      const cont = block.lines.slice(sameBaseCount);
      const keep = cont.filter((n) => n.size <= l.size + 1.0);
      if (keep.length < cont.length) {
        const kept = new Set([...block.lines.slice(0, sameBaseCount), ...keep]);
        for (const n of block.lines) if (!kept.has(n)) capLines.delete(n);
        block.lines = block.lines.filter((n) => kept.has(n));
        block.bbox = block.lines.map((n) => n.bbox).reduce(union);
        block.text = block.lines.map((n) => n.text).join(' ');
        below = nextBelow();
      }
      if (bodyEdge(below)) {
        for (const n of block.lines) capLines.delete(n);
        continue;
      }
    }
    caps.push(block);
  }
  return { caps, capLines };
}

/** 图注上方：一路向上吸收图内标签，碰到横向压过来的正文行就停。 */
function captionRegion(cap, caps, ctx) {
  const { lines, capLines, island, colX0, colX1, pitch, topLimit, pageW, pageH } = ctx;
  let x0 = cap.bbox[0];
  let x1 = cap.bbox[2];
  let topEdge = null;
  const absorbed = [];
  for (const l of [...lines].sort((a, b) => b.top - a.top)) {
    if (capLines.has(l)) continue;
    if (l.bbox[3] >= cap.bbox[1] - 1) continue; // 图注本身及以下
    // 图内的标签允许一点横向误差；正文行必须真的压进当前图区，
    // 否则左边距旁边的整栏正文会被误判成「压过来」（图在正文右侧时很常见）。
    const hit = l.x1 >= x0 && l.x0 <= x1;
    const hitLoose = l.x1 >= x0 - 6 && l.x0 <= x1 + 6;
    if (island.has(l)) {
      if (!hitLoose) continue;
      absorbed.push(l);
      x0 = Math.min(x0, l.x0);
      x1 = Math.max(x1, l.x1);
      continue;
    }
    if (hit) {
      // 表格第一列常常只比正文左边距右几 pt，没被标成 island。它很短，
      // 而且同一基线上有图内的右邻列，或者紧贴着上方一行图内文字（图内行距
      // 很密）——仍是图的一部分。真正的正文行是整行宽，不会满足这些条件。
      const lw = l.x1 - l.x0;
      const rowMate = lines.some(
        (a) =>
          island.has(a) &&
          Math.abs(a.base - l.base) <= 2 &&
          (l.x1 <= a.x0 + 2 || a.x1 <= l.x0 + 2) &&
          a.x0 >= x0 - 6 &&
          a.x1 <= x1 + 6,
      );
      const tightAbove =
        absorbed.length > 0 &&
        lines.some(
          (a) =>
            island.has(a) &&
            a.bbox[3] <= l.bbox[1] + 1 &&
            l.bbox[1] - a.bbox[3] <= 0.35 * pitch &&
            a.x0 >= x0 - 6 &&
            a.x1 <= x1 + 6,
        );
      if (lw <= 0.35 * Math.max(1, colX1 - colX0) && l.x0 <= colX0 + 30 && (rowMate || tightAbove)) {
        absorbed.push(l);
        x0 = Math.min(x0, l.x0);
        x1 = Math.max(x1, l.x1);
        continue;
      }
      topEdge = l.bbox[3] + 2; // 正文行：图区到此为止
      break;
    }
  }
  const minTop = absorbed.length ? Math.min(...absorbed.map((l) => l.bbox[1])) : cap.bbox[1];
  const top = topEdge != null ? topEdge : Math.max(topLimit, minTop - 3 * pitch);
  const bottom = cap.bbox[1] - 1;
  if (bottom - top < 20) return null;

  let rx0 = x0 - 5;
  let rx1 = x1 + 5;
  // 同一竖直带里有没有正文行在图区左右两侧 → 这是「图在正文右侧」的窄图
  const sideBody = lines.some(
    (l) =>
      !island.has(l) &&
      !capLines.has(l) &&
      l.bbox[3] > top &&
      l.bbox[1] < bottom &&
      (l.x1 <= rx0 + 3 || l.x0 >= rx1 - 3),
  );
  let bbox;
  if (sideBody) {
    bbox = [rx0, top, rx1, bottom];
  } else {
    // 独立图区：占满正文栏。并排的图注按中心线分栏，避免两个图区互相重叠。
    let left = colX0;
    let right = colX1;
    const peers = caps.filter((c) => c !== cap && c.bbox[1] < cap.bbox[3] && c.bbox[3] > cap.bbox[1]);
    if (peers.length) {
      const all = [...new Set([cap, ...peers])].sort((a, b) => centerX(a) - centerX(b));
      const i = all.indexOf(cap);
      left = i === 0 ? colX0 : (centerX(all[i - 1]) + centerX(cap)) / 2;
      right = i === all.length - 1 ? colX1 : (centerX(cap) + centerX(all[i + 1])) / 2;
    }
    bbox = [left, top, right, bottom];
  }
  bbox = [Math.max(0, bbox[0]), Math.max(0, bbox[1]), Math.min(pageW, bbox[2]), Math.min(pageH, bbox[3])];
  if (bbox[2] - bbox[0] < 40 || bbox[3] - bbox[1] < 25) return null;
  const capText = cap.text.replace(/\s+/g, '');
  return { bbox, kind: /^(表|table)/i.test(capText) ? 'table' : 'fig', scan: true };
}

/** 没有图注的图：被正文隔开的、孤立的一组图内文字。 */
function looseRegions(ctx, taken) {
  const { lines, island, capLines, colX0, colX1, pitch, topLimit, bottomLimit, pageW, pageH } = ctx;
  const loose = lines.filter(
    (l) => island.has(l) && !capLines.has(l) && !taken.some((r) => lineCenterInside(l, r.bbox)),
  );
  if (!loose.length) return [];

  const clusters = [];
  for (const l of [...loose].sort((a, b) => a.bbox[1] - b.bbox[1])) {
    let hit = null;
    for (const c of clusters) {
      // 扫描页的图/表格行距可能很松（示意图的行间隔能到 40pt），阈值放宽；
      // 真正的两张图之间通常还隔着正文或大段空白。
      if (l.bbox[1] - c.bottom <= 48 && l.x0 - c.right <= 36 && c.left - l.x1 <= 36) {
        hit = c;
        break;
      }
    }
    if (hit) {
      hit.lines.push(l);
      hit.left = Math.min(hit.left, l.x0);
      hit.right = Math.max(hit.right, l.x1);
      hit.bottom = Math.max(hit.bottom, l.bbox[3]);
    } else {
      clusters.push({ lines: [l], left: l.x0, right: l.x1, top: l.bbox[1], bottom: l.bbox[3] });
    }
  }
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < clusters.length && !merged; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const a = clusters[i];
        const b = clusters[j];
        if (b.top - a.bottom <= 48 && b.left - a.right <= 36 && a.left - b.right <= 36) {
          a.left = Math.min(a.left, b.left);
          a.right = Math.max(a.right, b.right);
          a.top = Math.min(a.top, b.top);
          a.bottom = Math.max(a.bottom, b.bottom);
          a.lines.push(...b.lines);
          clusters.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
  }

  const body = lines.filter((l) => !island.has(l) && !capLines.has(l));
  const out = [];
  for (const c of clusters) {
    if (c.right - c.left < 50 && c.bottom - c.top < 30) continue;
    const abovePool = body.filter((l) => l.bbox[3] <= c.top + 1);
    const belowPool = body.filter((l) => l.bbox[1] >= c.bottom - 1);
    const nearestAbove =
      abovePool.filter((l) => l.x1 > c.left && l.x0 < c.right).sort((a, b) => b.bbox[3] - a.bbox[3])[0] ||
      abovePool.sort((a, b) => b.bbox[3] - a.bbox[3])[0];
    const nearestBelow =
      belowPool.filter((l) => l.x1 > c.left && l.x0 < c.right).sort((a, b) => a.bbox[1] - b.bbox[1])[0] ||
      belowPool.sort((a, b) => a.bbox[1] - b.bbox[1])[0];
    const gapAbove = nearestAbove ? c.top - nearestAbove.bbox[3] : Infinity;
    const gapBelow = nearestBelow ? nearestBelow.bbox[1] - c.bottom : Infinity;
    if (Math.min(gapAbove, gapBelow) < 0.6 * pitch) continue; // 夹在正常行距里 → 是公式/行内小图
    const top = nearestAbove ? nearestAbove.bbox[3] + 2 : topLimit;
    const bottom = nearestBelow ? nearestBelow.bbox[1] - 2 : bottomLimit;
    if (bottom - top < 25) continue;

    let rx0 = c.left - 6;
    let rx1 = c.right + 6;
    const sideBody = body.some(
      (l) => l.bbox[3] > top && l.bbox[1] < bottom && (l.x1 <= rx0 + 3 || l.x0 >= rx1 - 3),
    );
    if (!sideBody) {
      let left = colX0;
      let right = colX1;
      const peers = clusters.filter((o) => o !== c && o.top < c.bottom && o.bottom > c.top);
      if (peers.length) {
        const all = [c, ...peers].sort((a, b) => (a.left + a.right) / 2 - (b.left + b.right) / 2);
        const i = all.indexOf(c);
        left = i === 0 ? colX0 : (all[i - 1].right + c.left) / 2;
        right = i === all.length - 1 ? colX1 : (c.right + all[i + 1].left) / 2;
      }
      rx0 = left;
      rx1 = right;
    }
    const bbox = [Math.max(0, rx0), Math.max(0, top), Math.min(pageW, rx1), Math.min(pageH, bottom)];
    if (bbox[2] - bbox[0] < 40 || bbox[3] - bbox[1] < 25) continue;
    out.push({ bbox, kind: 'fig', scan: true });
  }
  return out;
}

/**
 * 影印页的图区识别。lines 是同一侧、已去掉页眉页脚的 OCR 行。
 * 返回 { regions: [{bbox, kind, scan}], captionLines: Set, captions: [...] }。
 */
export function scanRegions(lines, o = {}) {
  const pageW = o.pageW || 0;
  const pageH = o.pageH || 0;
  const bodySize = o.bodySize || 10;
  const topLimit = o.topLimit != null ? o.topLimit : pageH * 0.07;
  const bottomLimit = o.bottomLimit != null ? o.bottomLimit : pageH * 0.93;
  if (!lines || !lines.length) return { regions: [], captionLines: new Set(), captions: [] };

  // 正文栏：长行的左右边界。取分位数而不是中位数：段首缩进的行也够长，
  // 但它们起点比左边距靠右，会把中位数抬起来。
  const long = lines.filter((l) => l.x1 - l.x0 >= 0.5 * pageW);
  const pick = (arr, q) => {
    const a = [...arr].sort((m, n) => m - n);
    return a.length ? a[Math.min(a.length - 1, Math.floor(a.length * q))] : 0;
  };
  let colX0 = long.length ? pick(long.map((l) => l.x0), 0.1) : 0.06 * pageW;
  let colX1 = long.length ? pick(long.map((l) => l.x1), 0.9) : 0.94 * pageW;
  if (colX1 - colX0 < 0.35 * pageW) {
    colX0 = Math.min(...lines.map((l) => l.x0));
    colX1 = Math.max(...lines.map((l) => l.x1));
  }
  colX0 = Math.max(0, colX0);
  colX1 = Math.min(pageW, colX1);

  const byTop = [...lines].sort((a, b) => a.top - b.top);
  const d = [];
  for (let i = 1; i < byTop.length; i++) {
    const g = byTop[i].top - byTop[i - 1].top;
    if (g > 3 && g < 40) d.push(g);
  }
  const pitch = median(d) || 14;

  // 图内文字：起点明显偏右的行
  const rightOf = colX0 + 24;
  const seeds = lines.filter((l) => l.x0 > rightOf);
  const seedSet = new Set(seeds);

  // 图注可以借上面的标签来确认，所以先算种子、再找图注
  const { caps, capLines } = findScanCaptions(lines, bodySize, pitch, seedSet, colX0, colX1);

  // 同基线的左邻列（表格第一列、代码行号列）也算图内文字
  const island = new Set(seeds.filter((l) => !capLines.has(l)));
  const islandSeeds = [...island];
  for (const l of lines) {
    if (capLines.has(l) || island.has(l)) continue;
    // 从正文左边距起排的行不属于任何表格列
    if (l.x0 <= colX0 + 8) continue;
    for (const r of islandSeeds) {
      if (Math.abs(r.base - l.base) <= 2 && (l.x1 <= r.x0 + 2 || r.x1 <= l.x0 + 2)) {
        island.add(l);
        break;
      }
    }
  }

  const ctx = { lines, capLines, island, colX0, colX1, pitch, topLimit, bottomLimit, pageW, pageH };
  const regions = [];
  for (const cap of caps) {
    const r = captionRegion(cap, caps, ctx);
    if (!r) continue;
    r._cap = cap;
    const ra = width(r.bbox) * height(r.bbox);
    const hit = regions.find((x) => {
      const ix = overlapX(x.bbox[0], x.bbox[2], r.bbox[0], r.bbox[2]);
      const iy = Math.max(0, Math.min(x.bbox[3], r.bbox[3]) - Math.max(x.bbox[1], r.bbox[1]));
      return ix * iy > 0.5 * Math.min(ra, width(x.bbox) * height(x.bbox));
    });
    if (!hit) {
      regions.push(r);
      continue;
    }
    // 同一个图区被两个「图注」认领：正文里「图4-2还给出了…」这种引用也会
    // 被当成图注，它认出来的图区会把真正的图注挤掉。图注落在图区里、
    // 或者离图区更远的那个多半是正文引用，丢掉它的图区。
    const score = (x) => (x._cap.bbox[1] < x.bbox[3] - 2 ? 1e6 : Math.max(0, x._cap.bbox[1] - x.bbox[3]));
    if (score(r) < score(hit) - 2) Object.assign(hit, r);
  }
  for (const r of looseRegions(ctx, regions)) {
    const dup = regions.some((x) => {
      const ix = overlapX(x.bbox[0], x.bbox[2], r.bbox[0], r.bbox[2]);
      const iy = Math.max(0, Math.min(x.bbox[3], r.bbox[3]) - Math.max(x.bbox[1], r.bbox[1]));
      return ix * iy > 0.15 * (r.bbox[2] - r.bbox[0]) * (r.bbox[3] - r.bbox[1]);
    });
    if (!dup) regions.push(r);
  }
  // 只有真正框出图区的图注才算数：正文里的「图4-2给出了…」没有对应图区，
  // 不能当成 caption 块渲染。
  const trusted = new Set();
  for (const r of regions) if (r._cap) for (const l of r._cap.lines) trusted.add(l);
  return { regions, captionLines: trusted, captions: caps };
}

// ---------------------------------------------------------------- 主流程

const CAPTION = /^\s*(figure|fig\.?|table|chart|图|表)\s*[\d一二三四五六七八九十]/i;

/**
 * @param pdfDoc  pdf.js 的 PDFDocumentProxy
 * @param env     { OPS, renderCrop(pageIndex, bbox, scale) -> {blob,w,h}|null, onProgress(done,total,stage) }
 */
export async function convertPdf(pdfDoc, env = {}) {
  const OPS = env.OPS;
  const n = pdfDoc.numPages;
  const prog = env.onProgress || (() => {});
  const fontCache = new Map();
  // 用户导入时选的类型。自动识别在大多数书上够用；认错时用它可以强行按
  // 双语 / 单语 / 影印版解析，省得整本书导入完才发现排版是错的。
  const kind = env.kind || 'auto';
  const forcedDual = kind === 'dual';
  const forcedMono = kind === 'mono' || kind === 'mono-zh' || kind === 'mono-en';
  const forcedScan = kind === 'scan';

  const layout = await detectLayout(pdfDoc);
  let mid = env.mid !== undefined ? env.mid : layout.mid;
  // 强行双语：自动找中缝失败时退回页宽一半。BabelDOC 的双语版通常就是从中间拼的。
  if (forcedDual && mid == null) mid = layout.pageW / 2;
  if (forcedMono) mid = null;
  const pageH = layout.pageH;

  // ---- pass 1: 文字层 + 图形层
  const pages = [];
  for (let i = 1; i <= n; i++) {
    const page = await pdfDoc.getPage(i);
    const [lines, gfx] = await Promise.all([
      pageLines(page, pageH, mid, fontCache),
      OPS ? pageGraphics(page, pageH, OPS) : Promise.resolve({ imgs: [], paths: [] }),
    ]);
    // 整页就是一张扫描图 → 影印版。它的文字层（如果有）是 OCR 出来的，
    // 字体、字号、基线都带抖，后面要走专用版面逻辑。
    // 用户手动选了「影印版」时把门槛放宽一点：有些扫描件整页底图被切成了几块，
    // 或者四周留了白边，自动检测会差几个百分点。
    const bigImgs = groupRects(gfx.imgs);
    const fullPage = (share) =>
      bigImgs.some((r) => width(r) >= share * layout.pageW && height(r) >= (share - 0.05) * pageH);
    const scan =
      fullPage(0.9) ||
      (forcedScan && (fullPage(0.75) || (!lines.L.length && !lines.R.length && bigImgs.length > 0)));
    if (scan) {
      for (const side of ['L', 'R']) {
        for (const ln of lines[side]) ln.text = cleanOcrText(ln.text);
        // 只剩标点的短行是 OCR 把表格竖线/边框读成了文字（「—」「___」「|」），
        // 留在正文里会变成莫名其妙的段落，还会把假图区喂给 looseRegions
        lines[side] = lines[side].filter(
          (ln) => ln.text && (ln.text.length > 6 || /[\p{L}\p{N}]/u.test(ln.text)),
        );
      }
    }
    pages.push({ pageNo: i, page, pageW: layout.pageW, pageH, lines, gfx, scan });
    prog(i, n * 2, 'text');
  }

  // ---- 页眉页脚
  const bands = detectBands(pages, pageH);

  // ---- 左右两栏的横向偏移（用来给中英两版配图）
  const shifts = [];
  for (const p of pages.slice(0, Math.min(20, pages.length))) {
    const l = p.lines.L.map((x) => x.x0);
    const r = p.lines.R.map((x) => x.x0);
    if (l.length && r.length) shifts.push(Math.min(...r) - Math.min(...l));
  }
  const shift = shifts.length ? median(shifts) : 0;

  // ---- 正文基准字号
  const sizeWeight = new Map();
  for (const p of pages) {
    for (const side of ['L', 'R']) {
      for (const ln of p.lines[side]) {
        const k = Math.round(ln.size * 2) / 2;
        sizeWeight.set(k, (sizeWeight.get(k) || 0) + ln.text.length);
      }
    }
  }
  let bodySize = 10;
  let best = -1;
  for (const [k, w] of sizeWeight) if (w > best) (best = w), (bodySize = k);

  // ---- pass 2: 逐页生成块
  const blocks = [];
  const stats = { pages: n, kind, dual: mid != null, mid, bodySize, scan: pages.filter((p) => p.scan).length, paras: 0, paired: 0, missing: 0, figs: 0, tables: 0, boxes: 0 };
  if (forcedDual && layout.mid == null) stats.midFallback = true;

  for (let pi = 0; pi < pages.length; pi++) {
    const P = pages[pi];
    const body = { L: P.lines.L.filter((l) => !inBand(l, bands)), R: P.lines.R.filter((l) => !inBand(l, bands)) };

    const col = {};
    for (const side of ['L', 'R']) {
      const xs0 = body[side].map((l) => l.x0);
      const xs1 = body[side].map((l) => l.x1);
      col[side] = xs0.length ? [Math.min(...xs0), Math.max(...xs1)] : null;
    }
    const colL = col.L || [0, P.pageW];

    // --- 图区 / 表区
    // 扫描页的整页底图不是插图，别把它当一个覆盖全页的图区（那会把整页文字都吞掉）；
    // 扫描页的插图稍后由 OCR 文字层的版面分析重新框出来。
    const imgs = P.gfx.imgs.filter(
      (r) =>
        width(r) >= CFG.minImgW &&
        height(r) >= CFG.minImgH &&
        !(P.scan && width(r) >= 0.8 * P.pageW && height(r) >= 0.8 * P.pageH),
    );
    const figs = groupRects(imgs);
    const tbls = OPS ? tableRegions(P.gfx.paths, colL[0], colL[1]) : [];

    const regions = [];
    for (const t of tbls) if (!figs.some((f) => overlaps(f, t, 4))) regions.push({ bbox: t, kind: 'table' });
    for (const f of figs) if (!regions.some((r) => overlaps(r.bbox, f, 4))) regions.push({ bbox: f, kind: 'fig' });

    // --- 公式：整块裁剪成图片（分式、上下标、根号重排必散架）
    for (const side of ['L', 'R']) {
      const colW = col[side] ? col[side][1] - col[side][0] : 0;
      for (const g of formulaRegions(body[side], colW, bodySize)) {
        if (regions.some((r) => overlaps(r.bbox, g.bbox, 2))) continue;
        regions.push({ bbox: g.bbox, kind: 'formula' });
      }
      // 文字层里抽不出字（字体没有 ToUnicode）的行：同样只能看图
      const ghosts = (P.lines.ghosts || []).filter((g) => g.side === side);
      for (const g of groupBoxes(ghosts.map((x) => x.bbox), 4)) {
        if (width(g.bbox) < 40 || height(g.bbox) < 8) continue;
        if (body[side].some((l) => overlaps(l.bbox, g.bbox, 1))) continue; // 和真文字叠在一起 → 是隐藏层残留
        if (regions.some((r) => overlaps(r.bbox, g.bbox, 2))) continue;
        regions.push({ bbox: g.bbox, kind: 'formula', ghost: true });
      }
    }

    // --- 影印版：整页扫描图里没有矢量图形，图区只能从 OCR 文字层反推
    const scanSides = {};
    if (P.scan) {
      const topLimit = Math.max(0, P.pageH * 0.07);
      for (const side of ['L', 'R']) {
        if (!body[side].length) continue;
        const sr = (scanSides[side] = scanRegions(body[side], { pageW: P.pageW, pageH: P.pageH, bodySize, topLimit }));
        for (const g of sr.regions) {
          // 只按面积判重：图注上方的公式区/前一张图可能和这个图区只差几 pt，
          // 带 4pt 容差的包围盒相交会把整张图误判成重复而丢掉。
          const ga = width(g.bbox) * height(g.bbox);
          const dup = regions.some((r) => {
            const ix = overlapX(r.bbox[0], r.bbox[2], g.bbox[0], g.bbox[2]);
            const iy = Math.max(0, Math.min(r.bbox[3], g.bbox[3]) - Math.max(r.bbox[1], g.bbox[1]));
            return ix * iy > 0.3 * Math.min(ga, width(r.bbox) * height(r.bbox));
          });
          if (!dup) regions.push(g);
        }
      }
      // 整页没有文字层（纯影印、或者 OCR 一个字都没认出来）：至少把整页
      // 裁成一张图，否则这一页在书里会凭空消失。
      if (!body.L.length && !body.R.length && !regions.length) regions.push({ bbox: [0, 0, P.pageW, P.pageH], kind: 'fig' });
    }

    // 同类区域高度重叠的只留一个
    regions.sort((a, b) => height(b.bbox) * width(b.bbox) - height(a.bbox) * width(a.bbox));
    for (let i = regions.length - 1; i >= 0; i--) {
      const a = regions[i];
      for (let j = 0; j < i; j++) {
        const b = regions[j];
        if (a.kind !== b.kind) continue;
        const ix = Math.max(0, Math.min(a.bbox[2], b.bbox[2]) - Math.max(a.bbox[0], b.bbox[0]));
        const iy = Math.max(0, Math.min(a.bbox[3], b.bbox[3]) - Math.max(a.bbox[1], b.bbox[1]));
        const inter = ix * iy;
        if (inter > 0.6 * Math.min(width(a.bbox) * height(a.bbox), width(b.bbox) * height(b.bbox))) {
          regions.splice(i, 1);
          break;
        }
      }
    }

    for (const r of regions) {
      r.side = mid != null && (r.bbox[0] + r.bbox[2]) / 2 >= mid ? 'R' : 'L';
      r.inLines = body[r.side].filter((l) => inside(l.bbox, r.bbox, 3));
      const inB = r.inLines.map((l) => l.bbox);
      const cover = inB.length ? (width(inB.reduce(union)) * height(inB.reduce(union))) / (width(r.bbox) * height(r.bbox)) : 0;
      const c = col[r.side] || colL;
      // 影印页的图区是按图注反推出来的，里面的文字本来就要走裁剪，不能当「提示框」转回正文
      if (!r.scan && r.kind === 'fig' && r.inLines.length >= CFG.boxMinLines && cover >= CFG.boxCover && width(r.bbox) >= 0.85 * (c[1] - c[0])) {
        r.kind = 'box';
        stats.boxList = stats.boxList || [];
        stats.boxList.push({ page: P.pageNo, bbox: r.bbox.map((v) => Math.round(v)), cover: +cover.toFixed(2), lines: r.inLines.length, text: r.inLines.map((l) => l.text).join(' ').slice(0, 60) });
      }
    }
    // 中英两版配对
    if (mid != null) {
      for (const r of regions) {
        const other = r.side === 'L' ? 'R' : 'L';
        const s = r.side === 'L' ? shift : -shift;
        r.twin =
          regions.find(
            (o) =>
              o !== r &&
              o.side === other &&
              Math.abs(o.bbox[1] - r.bbox[1]) < 10 &&
              Math.abs(width(o.bbox) - width(r.bbox)) < 14 &&
              Math.abs(height(o.bbox) - height(r.bbox)) < 14 &&
              Math.abs(o.bbox[0] - r.bbox[0] - s) < 20
          ) || null;
      }
    }

    // --- 项目符号：很多 PDF 把圆点画成小方块路径，文字层里根本没有
    const bulletMarks = [...P.gfx.paths, ...P.gfx.imgs].filter((r) => {
      const w = width(r);
      const h = height(r);
      return w >= 1 && h >= 1 && w <= 9 && h <= 9 && w / h > 0.4 && w / h < 2.5;
    });

    // --- 文字流里剔除落在图/表里的行（它们会被渲染进截图）；提示框的文字要留
    const drop = { L: new Set(), R: new Set() };
    for (const r of regions) {
      if (r.kind === 'box') continue;
      for (const l of r.inLines) drop[r.side].add(l);
    }
    const textLines = {
      L: body.L.filter((l) => !drop.L.has(l)),
      R: body.R.filter((l) => !drop.R.has(l)),
    };
    markBullets(textLines.L, bulletMarks);
    markBullets(textLines.R, bulletMarks);
    const paras = {
      L: buildParagraphs(textLines.L, col.L),
      R: buildParagraphs(textLines.R, col.R),
    };

    // 影印页的编号标题有时会被 OCR 的基线/字号抖动并进相邻段落：
    // 把段落里每条像编号标题的行单独拆出来。
    if (P.scan) {
      const isHeadLine = (l) => {
        const t = squeeze(l.text);
        const m = SEC_HEAD.exec(t);
        return !!(m && m[2].trim().length >= 2 && l.size >= bodySize * 1.02 && t.length <= 60 && !/[，。；：]/.test(t));
      };
      for (const side of ['L', 'R']) {
        const out = [];
        for (const p of paras[side]) {
          if (!p.lines.some(isHeadLine)) {
            out.push(p);
            continue;
          }
          let buf = [];
          for (const l of p.lines) {
            if (isHeadLine(l)) {
              if (buf.length) out.push(reflowPara(p, buf));
              out.push(reflowPara(p, [l]));
              buf = [];
            } else buf.push(l);
          }
          if (buf.length) out.push(reflowPara(p, buf));
        }
        paras[side] = out;
      }
    }

    // --- 段落分类
    for (const side of ['L', 'R']) {
      for (const p of paras[side]) {
        if (P.scan) {
          // OCR 的字号估计跟着字框抖，不能照搬按字号认标题那套。
          // 编号小节名最稳：比正文略大、短、不带句读；正文里的「4.5.5节中提到…」
          // 虽然也以编号开头，但字号是正文大小，还带逗号/冒号。
          const sec = SEC_HEAD.exec(p.text);
          if (
            sec &&
            sec[2].trim().length >= 2 &&
            p.size >= bodySize * 1.02 &&
            p.nLines <= 2 &&
            p.text.length <= 80 &&
            !/[，。；：]/.test(p.text)
          )
            p.type = 'h';
          else if (
            p.size >= bodySize * 2.2 &&
            p.nLines <= 2 &&
            p.text.length >= 4 &&
            p.text.length <= 60 &&
            /[\p{L}\p{N}]/u.test(p.text)
          )
            p.type = 'h';
          else if (
            CAPTION.test(p.text) &&
            p.size <= bodySize * 1.02 &&
            p.nLines <= 8 &&
            scanSides[side] &&
            scanSides[side].captionLines.has(p.lines[0])
          )
            p.type = 'caption';
          else if (p.bullet) p.type = 'li';
          else p.type = 'p';
        } else {
          if (p.size >= bodySize * 1.18) p.type = 'h';
          else if (CAPTION.test(p.text) && p.nLines <= 3) p.type = 'caption';
          else if (p.size <= bodySize * 0.92 && p.top > P.pageH * 0.62) p.type = 'note';
          else if (p.bullet) p.type = 'li';
          else p.type = 'p';
        }
        // 代码优先于标题/正文分类：等宽字体的短行很容易被字号规则误判成标题
        if (p.code) p.type = 'code';
      }
    }

    // --- 影印页图注续行：scanRegions 已经把图注的各行认出来了，
    // 用行对象把「整段都落在图注块里」的续行段落并回图注。
    // 比按字号/间距猜更准，也不会把图注下面的正文吸进来。
    if (P.scan) {
      for (const side of ['L', 'R']) {
        const sr = scanSides[side];
        if (!sr) continue;
        for (const cap of sr.captions) {
          const set = new Set(cap.lines);
          const host = paras[side].find((p) => p.type === 'caption' && p.lines.some((l) => set.has(l)));
          if (!host) continue;
          for (const p of paras[side]) {
            if (p === host || p.absorbed) continue;
            if (!p.lines.length || !p.lines.every((l) => set.has(l))) continue;
            host.lines.push(...p.lines);
            host.bbox = union(host.bbox, p.bbox);
            host.bottom = Math.max(host.bottom, p.bottom);
            host.text = squeeze(host.lines.map((l) => l.text).join(' '));
            host.nLines = host.lines.length;
            p.absorbed = true;
          }
        }
        paras[side] = paras[side].filter((p) => !p.absorbed);
      }
    }

    // --- 图旁的短标签（图内文字常落在图片包围盒之外）并入图区，一起裁剪渲染
    for (const r of regions) {
      if (r.kind !== 'fig') continue;
      for (const side of ['L', 'R']) {
        if (side !== r.side && !(r.twin && r.twin.side === side)) continue;
        const rr = side === r.side ? r : r.twin;
        const keep = [];
        for (const p of paras[side]) {
          const inY = p.bbox[1] >= rr.bbox[1] - 6 && p.bbox[3] <= rr.bbox[3] + 6;
          const beside = p.bbox[0] >= rr.bbox[0] - 12;
          const small = p.nLines <= 3 && p.text.length <= 90 && p.type !== 'caption';
          if (inY && beside && small && p.type !== 'h') {
            rr.bbox = union(rr.bbox, p.bbox);
            rr.absorbed = (rr.absorbed || 0) + 1;
            p.absorbed = true;
          } else keep.push(p);
        }
        paras[side] = keep;
      }
    }

    // --- 碎片并回上一段：中间几行被图区吸收后，剩下的半句要接回去，否则会变成孤零零的一行
    for (const side of ['L', 'R']) {
      const out = [];
      for (const p of paras[side]) {
        const a = out[out.length - 1];
        const near = a && p.top - a.bottom <= 3 * (a.pitch || 14);
        // 只有「紧接着的前一段、而且横向对得上」的碎片才接回去。
        // 否则图侧边的短标签会被拼进左边正文，或者上一行会被并到下一段图注里。
        const ox = a ? overlapX(a.bbox[0], a.bbox[2], p.bbox[0], p.bbox[2]) : 0;
        const minW = a ? Math.max(1, Math.min(width(a.bbox), width(p.bbox))) : 1;
        const dangling = /^[^A-Z\u4e00-\u9fff]/.test(p.text) || !/[.?!:;。？！：；"'”)\]]$/.test(a ? a.text : '');
        if (
          a &&
          near &&
          p.top >= a.bottom - 2 &&
          ox >= 0.3 * minW &&
          dangling &&
          // 图注/旁注的字号明显比正文小，不能因为上下相邻就把它们的续行并进正文
          a.size >= bodySize * 0.9 &&
          p.size >= bodySize * 0.9 &&
          !p.bullet &&
          p.type !== 'h' &&
          p.type !== 'caption' &&
          a.type !== 'h' &&
          a.type !== 'caption' &&
          p.nLines <= 2
        ) {
          a.lines.push(...p.lines);
          a.text = squeeze(a.lines.map((l) => l.text).join(' '));
          a.bbox = union(a.bbox, p.bbox);
          a.bottom = p.bottom;
          a.nLines = a.lines.length;
          a.size = Math.max(a.size, p.size);
          continue;
        }
        out.push(p);
      }
      paras[side] = out;
    }

    // --- 配对
    const pairs = [];
    const absorbed = new Set(); // 被并进别的块、不再单独输出的英文段
    if (mid == null) {
      for (const p of paras.L) pairs.push({ en: p, zh: null, zhExtra: [], enExtra: [] });
    } else {
      const used = new Set();
      const en = paras.L;
      const zh = paras.R;
      for (let i = 0; i < en.length; i++) {
        const y0 = en[i].top;
        const y1 = i + 1 < en.length ? en[i + 1].top : P.pageH * 0.95;
        const cands = zh.filter((z) => !used.has(z) && z.top >= y0 - CFG.pairTol && z.top < y1 - CFG.pairTol);
        const main = cands.find((z) => Math.abs(z.top - y0) <= CFG.pairTol) || cands[0] || null;
        if (main) used.add(main);
        const extra = cands.filter((z) => !used.has(z));
        extra.forEach((z) => used.add(z));
        pairs.push({ en: en[i], zh: main, zhExtra: extra, enExtra: [] });
      }
      // 没被认领的译文并回上一对，避免丢内容
      for (const z of zh) {
        if (used.has(z)) continue;
        let target = null;
        for (const pr of pairs) if (pr.en.top <= z.top + CFG.pairTol) target = pr;
        if (!target) target = pairs[0];
        if (target) target.zhExtra.push(z);
      }
      // 译文把几个英文条目合并成一段时（常见于项目符号列表），把多出来的英文条目并进同一块。
      // 只并「自己没有译文」的英文段：否则会把下一段的原文重复塞进来。
      const zhLen = (pr) => [pr.zh, ...pr.zhExtra].filter(Boolean).reduce((s, z) => s + z.text.length, 0);
      const enLen = (pr) => [pr.en, ...pr.enExtra].reduce((s, e) => s + e.text.length, 0);
      const ownOf = new Map(pairs.map((x) => [x.en, x]));
      for (const pr of pairs) {
        const zs = [pr.zh, ...pr.zhExtra].filter(Boolean);
        if (!zs.length) continue;
        const zTop = Math.min(...zs.map((z) => z.top));
        const zBot = Math.max(...zs.map((z) => z.bottom));
        // 译文明显比对应的原文长 → 多半是把后面几个条目也译进去了
        const overLong = zhLen(pr) > 0.42 * enLen(pr);
        for (const e of en) {
          if (e === pr.en || absorbed.has(e)) continue;
          if (e.type !== 'p' && e.type !== 'li') continue;
          const own = ownOf.get(e);
          if (own && (own.zh || own.zhExtra.length)) continue; // 它自己有译文，不抢
          const inRange = e.top >= zTop - CFG.pairTol && e.top <= zBot;
          const justBelow = e.top > zBot && e.top <= zBot + 90 && e.type === 'li'; // 列表项：中文常把多条并成一段
          if (inRange || justBelow) {
            pr.enExtra.push(e);
            absorbed.add(e);
          }
        }
      }
      for (const pr of pairs) {
        pr.enExtra.sort((a, b) => a.top - b.top);
        pr.zhExtra.sort((a, b) => a.top - b.top);
      }
    }

    // --- 目录页：pdf2zh 会把译文目录压成一坨，直接丢掉，App 自己生成目录
    const tocLike = paras.L.filter((p) => /^(table of )?contents$/i.test(p.text.trim()) || /^目录$/.test(p.text.trim()));
    if (tocLike.length) {
      stats.tocPages = (stats.tocPages || 0) + 1;
      continue;
    }

    // --- 组装本页的块
    const pageItems = [];
    for (const pr of pairs) {
      if (absorbed.has(pr.en)) continue;
      const e = pr.en;
      const enList = [e, ...pr.enExtra];
      const zhList = [pr.zh, ...pr.zhExtra].filter(Boolean);
      const zhText = zhList.map((p) => p.text).join('\n');
      stats.paras++;
      if (zhText) stats.paired++;
      else if (mid != null) stats.missing++;
      // DRM 水印（「Sold to xxx@yyy」）不是正文，丢掉
      if (/^sold to\b/i.test(e.text.trim()) || (e.text.length < 60 && /[\w.+-]+@[\w-]+\.[\w.]+/.test(e.text))) continue;
      const codePara = enList.find((p) => p.code) || null;
      pageItems.push({
        type: codePara
          ? 'code'
          : e.type === 'h'
            ? 'h'
            : e.type === 'caption'
              ? 'caption'
              : e.type === 'note'
                ? 'note'
                : e.type === 'li'
                  ? 'li'
                  : 'p',
        num: !!e.num,
        size: e.size,
        en: enList.map((p) => p.text).join('\n'),
        zh: zhText || null,
        code: codePara ? codePara.codeText || enList.map((p) => p.text).join('\n') : null,
        lang: codePara ? codePara.lang || '' : null,
        page: P.pageNo,
        bbox: enList.map((p) => p.bbox).reduce(union),
        zhBbox: zhList.length ? zhList.map((p) => p.bbox).reduce(union) : null,
        side: 'L',
      });
    }

    for (const r of regions) {
      if (r.kind === 'box') {
        stats.boxes++;
        continue; // 文字已在段落流里，底图丢掉
      }
      const isTable = r.kind === 'table';
      const isFormula = r.kind === 'formula';
      const paired = r.twin && r.twin.kind === r.kind;
      if (paired && r.side === 'R') continue; // 中英成对的图只出一块，由左侧那块负责
      if (isTable) stats.tables++;
      else if (isFormula) stats.formulas = (stats.formulas || 0) + 1;
      else stats.figs++;
      if (paired) stats.figPairs = (stats.figPairs || 0) + 1;
      const item = {
        type: isTable ? 'table' : isFormula ? 'formula' : 'fig',
        page: P.pageNo,
        bbox: r.bbox,
        imgs: {},
        caption: null,
        latex: null,
        side: r.side,
      };
      for (const rr of paired ? [r, r.twin] : [r]) {
        const key = rr.side === 'L' ? 'en' : 'zh';
        if (env.renderCrop) {
          try {
            const out = await env.renderCrop(pi, rr.bbox, isFormula ? CFG.formulaScale : CFG.cropScale);
            if (out) item.imgs[key] = out;
          } catch (e) {
            console.warn('crop failed', P.pageNo, e);
          }
        } else {
          item.imgs[key] = { bbox: rr.bbox, page: P.pageNo };
        }
      }
      pageItems.push(item);
    }

    // 图注：紧贴图区下方（或上方）的 caption 行
    for (const it of pageItems) {
      if (it.type !== 'fig' && it.type !== 'table') continue;
      let cap = null;
      let best = Infinity;
      for (const o of pageItems) {
        if (o.type !== 'caption' || o.consumed) continue;
        const below = o.bbox[1] >= it.bbox[3] - 6 ? o.bbox[1] - it.bbox[3] : Infinity;
        const above = o.bbox[3] <= it.bbox[1] + 6 ? it.bbox[1] - o.bbox[3] : Infinity;
        const d = Math.min(below, above);
        if (d >= 130) continue;
        // 必须横向压得住：并排的两张图，距离近不代表是它的图注
        const ov = Math.max(0, Math.min(o.bbox[2], it.bbox[2]) - Math.max(o.bbox[0], it.bbox[0]));
        const ratio = ov / Math.max(1, Math.min(o.bbox[2] - o.bbox[0], it.bbox[2] - it.bbox[0]));
        if (ratio < 0.12) continue;
        const score = d + (1 - ratio) * 60;
        if (score < best) {
          best = score;
          cap = o;
        }
      }
      if (cap) {
        it.caption = { en: cap.en, zh: cap.zh };
        cap.consumed = true;
      }
    }

    pageItems.sort((a, b) => a.bbox[1] - b.bbox[1]);
    for (const it of pageItems) if (!it.consumed) blocks.push(it);
    prog(pages.length + pi + 1, n * 2, 'layout');
  }

  // ---- 单语书（没有左右对照）：把文字统一放进一种语言，App 里就不用特殊处理了
  let lang = 'en';
  if (mid == null) {
    let cjk = 0;
    let latin = 0;
    for (const b of blocks) {
      for (const ch of b.en || '') {
        if (CJK.test(ch)) cjk++;
        else if (/[A-Za-z]/.test(ch)) latin++;
      }
    }
    lang = cjk >= latin ? 'zh' : 'en';
    // 用户选了「单语中文 / 单语英文」就按他说的来；自动模式仍按字符数判断。
    if (kind === 'mono-zh') lang = 'zh';
    else if (kind === 'mono-en') lang = 'en';
    if (lang === 'zh') {
      for (const b of blocks) {
        if (b.en != null && b.zh == null) {
          b.zh = b.en;
          b.en = null;
          b.zhBbox = b.bbox;
        }
        if (b.imgs && b.imgs.en && !b.imgs.zh) {
          b.imgs.zh = b.imgs.en;
          delete b.imgs.en;
        }
        if (b.caption && b.caption.en && !b.caption.zh) {
          b.caption.zh = b.caption.en;
          b.caption.en = null;
        }
      }
    }
    stats.mono = true;
    stats.lang = lang;
  }

  // ---- 标题层级：按相对正文字号分，章标题一般 ≥1.7 倍
  const big = bodySize * 1.7;
  for (const b of blocks) {
    if (b.type !== 'h') continue;
    b.level = b.size >= big ? 1 : b.size >= bodySize * 1.18 ? 2 : 3;
  }
  if (!blocks.some((b) => b.type === 'h' && b.level === 1)) {
    // 全书没有明显更大的章标题：把最大的一档提为章，避免整本书变成一章
    const hs = blocks.filter((b) => b.type === 'h');
    if (hs.length >= 2) {
      const max = Math.max(...hs.map((b) => b.size));
      for (const b of hs) if (b.size >= max - 0.6) b.level = 1;
    }
  }
  // 影印件的字号抖动太大，按字号分出来的「章」会把大半小节都提成章。
  // 用编号深度兜底：最浅的一级（如 4.1）当章，4.1.1 当节。
  const scanBook = pages.filter((p) => p.scan).length * 2 >= pages.length;
  if (scanBook) {
    const depthOf = (b) => {
      const t = squeeze((b.en || b.zh || '').trim());
      if (/^(第\s*\d+\s*章|chapter\s+[ivxlcdm\d]+)/i.test(t)) return 0;
      const m = /^(\d+(?:\.\d+)*)(?![\d.])/.exec(t);
      return m ? m[1].split('.').length : 0;
    };
    const hs = blocks.filter((b) => b.type === 'h');
    const isChapter = (b) => /^(第\s*\d+\s*章|chapter\s+[ivxlcdm\d]+)/i.test(squeeze((b.en || b.zh || '').trim()));
    const hasChapter = hs.some(isChapter);
    const ds = hs.map(depthOf).filter((d) => d > 0);
    const minD = ds.length ? Math.min(...ds) : 0;
    if (minD > 0) {
      const base = hasChapter ? 1 : minD;
      for (const b of hs) {
        if (isChapter(b)) b.level = 1;
        else {
          const d = depthOf(b);
          if (d > 0) b.level = Math.min(3, 1 + d - base);
          else b.level = Math.max(2, Math.min(3, b.level || 2));
        }
      }
    }
  }

  // ---- 章节
  const chapters = [];
  let cur = { title: '', titleZh: '', blocks: [] };
  for (const b of blocks) {
    if (b.type === 'h' && b.level === 1) {
      if (cur.blocks.length) chapters.push(cur);
      cur = { title: b.en || b.zh || '', titleZh: b.zh || '', blocks: [b] };
    } else cur.blocks.push(b);
  }
  if (cur.blocks.length) chapters.push(cur);
  if (!chapters.length) chapters.push({ title: '', titleZh: '', blocks });

  // 「第一章」这种光杆标题后面通常紧跟着真正的章节名，把它提出来
  for (const ch of chapters) {
    if (!/^(chapter|part|section)\s+[ivxlcdm\d]+\.?$/i.test((ch.title || '').trim())) continue;
    for (let i = 1; i < Math.min(4, ch.blocks.length); i++) {
      const b = ch.blocks[i];
      if (!b || b.type !== 'p' || !b.en || b.en.length > 90 || b.en.length < 4) continue;
      ch.sub = b.zh || b.en;
      ch.subEn = b.en;
      b.type = 'h';
      b.level = 2;
      break;
    }
  }

  // 书名：优先用调用方给的文件名（PDF 元数据常常是「Sold to」「Untitled」这类垃圾）
  let title = (env.title || '').trim();
  const cover = blocks
    .filter((b) => b.page <= 3 && (b.en || b.zh) && (b.en || b.zh).length >= 4 && (b.en || b.zh).length < 80)
    .sort((a, b) => (b.size || 0) - (a.size || 0))[0];
  if (!title && cover) title = cover.en || cover.zh;
  if (!title) {
    try {
      const meta = await pdfDoc.getMetadata();
      title = (meta && meta.info && (meta.info.Title || '').trim()) || '';
    } catch (e) {
      /* 元数据读不到就用文件名 */
    }
  }

  return { title, chapters, stats, pageSize: [layout.pageW, pageH], mid, mono: mid == null, lang, kind };
}
