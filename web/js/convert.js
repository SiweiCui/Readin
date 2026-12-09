// 把 pdf2zh / BabelDOC 生成的「双语对照」PDF 转成可重排的双语电子书结构。
//
// 版式假设（已在这类文件上实测）：页面被横向拼成两半，左半原文、右半译文，
// 两边各有独立的文字层；译文的段落起点与原文段落起点 y 坐标只差几个 pt。
// 单栏 PDF（mono 版 / 原版）也能处理，只是没有配对。
//
// 输出的 blocks 顺序即阅读顺序，每个块带 page / bbox，便于「查看原页」兜底。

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

/** 读一页的文字层，按左右半页分组，合并成行。 */
export async function pageLines(page, pageH, mid, fontCache) {
  const tc = await page.getTextContent();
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
    let font = it.fontName || '';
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
      if (Math.abs(a.base - b.base) <= Math.max(1.5, 0.35 * Math.max(a.size, b.size))) {
        const g = b.x0 - a.x1;
        if (g > 0 && g < 60) allGaps.push(g);
      }
    }
    const pageMed = allGaps.length ? median(allGaps) : 0;

    // 先按基线分组
    const groups = [];
    for (const it of arr) {
      const g = groups[groups.length - 1];
      const tol = Math.max(1.5, 0.35 * Math.max(g ? g.size : it.size, it.size));
      if (g && Math.abs(g.base - it.base) <= tol) {
        g.items.push(it);
        g.size = Math.max(g.size, it.size);
      } else groups.push({ base: it.base, size: it.size, items: [it], side });
    }
    // 再在组内找断点：并排两栏之间只有一个异常大的空隙；
    // 而两端对齐的窄栏是「每个词距都很大」，不能拆——所以参照物取本行最小词距。
    const lines = [];
    for (const g of groups) {
      const its = g.items;
      const gaps = [];
      for (let i = 1; i < its.length; i++) gaps.push(its[i].x0 - its[i - 1].x1);
      const ref = gaps.length >= 2 ? Math.min(...gaps) : pageMed;
      const thr = Math.max(12, 0.9 * g.size, 2.2 * ref, 18);
      let cur = { base: g.base, size: g.size, items: [its[0]], side };
      for (let i = 1; i < its.length; i++) {
        if (gaps[i - 1] > thr) {
          lines.push(cur);
          cur = { base: g.base, size: g.size, items: [its[i]], side };
        } else cur.items.push(its[i]);
      }
      lines.push(cur);
    }
    for (const ln of lines) {
      ln.items.sort((a, b) => a.x0 - b.x0);
      ln.x0 = Math.min(...ln.items.map((i) => i.x0));
      ln.x1 = Math.max(...ln.items.map((i) => i.x1));
      ln.size = Math.max(...ln.items.map((i) => i.size));
      ln.bold = ln.items.some((i) => i.bold);
      ln.italic = ln.items.every((i) => i.italic);
      ln.font = ln.items[0].font;
      ln.text = joinItems(ln.items);
      ln.top = pageH - ln.base; // 基线的自上而下坐标
      ln.bbox = [ln.x0, ln.top - 0.8 * ln.size, ln.x1, ln.top + 0.25 * ln.size];
    }
    sides[side] = lines.filter((l) => l.text);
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
    // 上一行没排满才更像段落结束
    const endedShort = !col || !ref || ref.x1 < col[1] - 0.12 * colW;
    const newPara = !cur || sizeJump || bullet || (gap > thr && (endedShort || gap > 1.9 * pitch));
    if (newPara) {
      cur = { lines: [], side: ln.side, base: ln.base, size: ln.size, pitch };
      paras.push(cur);
    }
    cur.lines.push(ln);
    cur.size = Math.max(cur.size, ln.size);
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
  }
  return paras;
}

// ---------------------------------------------------------------- 页眉页脚

/**
 * 找出页眉页脚：必须同时满足 ① 位于页面最上/最下 10% ② 在半数以上页面出现
 * ③ 去掉数字后文字基本一致（页码会变，但running title 不变）。
 * 只看「位置重复」会把每页第一行正文误判成页眉，所以第 ③ 条不能省。
 */
export function detectBands(pagesLines, pageH, minShare = 0.5) {
  const bins = new Map();
  for (const pl of pagesLines) {
    for (const side of ['L', 'R']) {
      for (const ln of pl.lines[side]) {
        const frac = ln.top / pageH;
        if (frac > 0.1 && frac < 0.9) continue;
        if (ln.text.length > 120) continue;
        const key = side + ':' + Math.round(ln.base / 4) * 4;
        if (!bins.has(key)) bins.set(key, { side, base: ln.base, texts: new Map() });
        const b = bins.get(key);
        const norm = ln.text.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').replace(/\d+/g, '#').replace(/\s+/g, '');
        b.texts.set(norm, (b.texts.get(norm) || 0) + 1);
      }
    }
  }
  const total = pagesLines.length || 1;
  const out = [];
  for (const b of bins.values()) {
    const pages = [...b.texts.values()].reduce((s, n) => s + n, 0);
    const top = Math.max(...b.texts.values());
    if (pages >= minShare * total && top >= 0.8 * pages) out.push({ side: b.side, base: b.base });
  }
  return out;
}

export function inBand(ln, bands) {
  return bands.some((b) => b.side === ln.side && Math.abs(b.base - ln.base) <= 6);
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

  const layout = await detectLayout(pdfDoc);
  const mid = env.mid !== undefined ? env.mid : layout.mid;
  const pageH = layout.pageH;

  // ---- pass 1: 文字层 + 图形层
  const pages = [];
  for (let i = 1; i <= n; i++) {
    const page = await pdfDoc.getPage(i);
    const [lines, gfx] = await Promise.all([
      pageLines(page, pageH, mid, fontCache),
      OPS ? pageGraphics(page, pageH, OPS) : Promise.resolve({ imgs: [], paths: [] }),
    ]);
    pages.push({ pageNo: i, page, pageW: layout.pageW, pageH, lines, gfx });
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
  const stats = { pages: n, dual: mid != null, mid, bodySize, paras: 0, paired: 0, missing: 0, figs: 0, tables: 0, boxes: 0 };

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
    const imgs = P.gfx.imgs.filter((r) => width(r) >= CFG.minImgW && height(r) >= CFG.minImgH);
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
      if (r.kind === 'fig' && r.inLines.length >= CFG.boxMinLines && cover >= CFG.boxCover && width(r.bbox) >= 0.85 * (c[1] - c[0])) {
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

    // --- 段落分类
    for (const side of ['L', 'R']) {
      for (const p of paras[side]) {
        if (p.size >= bodySize * 1.18) p.type = 'h';
        else if (CAPTION.test(p.text) && p.nLines <= 3) p.type = 'caption';
        else if (p.size <= bodySize * 0.92 && p.top > P.pageH * 0.62) p.type = 'note';
        else if (p.bullet) p.type = 'li';
        else p.type = 'p';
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
        const dangling = /^[^A-Z\u4e00-\u9fff]/.test(p.text) || !/[.?!:;。？！：；"'”)\]]$/.test(a ? a.text : '');
        if (a && near && dangling && !p.bullet && p.type !== 'h' && p.type !== 'caption' && a.type !== 'h' && p.nLines <= 2) {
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
      pageItems.push({
        type: e.type === 'h' ? 'h' : e.type === 'caption' ? 'caption' : e.type === 'note' ? 'note' : e.type === 'li' ? 'li' : 'p',
        num: !!e.num,
        size: e.size,
        en: enList.map((p) => p.text).join('\n'),
        zh: zhText || null,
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
      let bestD = Infinity;
      for (const o of pageItems) {
        if (o.type !== 'caption' || o.consumed) continue;
        const below = o.bbox[1] >= it.bbox[3] - 6 ? o.bbox[1] - it.bbox[3] : Infinity;
        const above = o.bbox[3] <= it.bbox[1] + 6 ? it.bbox[1] - o.bbox[3] : Infinity;
        const d = Math.min(below, above);
        if (d < bestD && d < 130) {
          bestD = d;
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

  return { title, chapters, stats, pageSize: [layout.pageW, pageH], mid, mono: mid == null, lang };
}
