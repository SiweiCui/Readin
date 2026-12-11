// PDF 打开 / 局部裁剪渲染。
// pdf.js v4 只发 ESM，WebView 里 classic worker 更省事，所以自己 new Worker 再塞给 workerPort。
import * as pdfjsLib from 'pdfjs-dist/build/pdf.mjs';
import { CFG } from './convert.js';

export { pdfjsLib };

const MAX_CROP_W = 1500; // 手机上再高分辨率只是浪费内存

/**
 * 整张图几乎是一个非白非黑的纯色块 → 多半是 DRM 水印底图之类的装饰，不是插图。
 */
function isFlat(canvas) {
  const W = 48;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = Math.max(1, Math.round((W * canvas.height) / canvas.width));
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(canvas, 0, 0, c.width, c.height);
  const d = x.getImageData(0, 0, c.width, c.height).data;
  const hist = new Array(16).fill(0);
  for (let i = 0; i < d.length; i += 4) {
    hist[Math.min(15, Math.round((d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11) / 17))]++;
  }
  const n = d.length / 4;
  let best = 0;
  let bi = 0;
  for (let i = 0; i < 16; i++) {
    if (hist[i] > best) {
      best = hist[i];
      bi = i;
    }
  }
  const level = bi * 17 + 8;
  return best / n > 0.9 && level > 20 && level < 235;
}

export async function openPdf(data) {
  const worker = new Worker('vendor/pdf.worker.js');
  pdfjsLib.GlobalWorkerOptions.workerPort = worker;
  // CMap / 标准字体是 worker 自己去 fetch 的，worker 里的相对路径按 worker
  // 脚本的位置（/vendor/pdf.worker.js）解析：写成 'vendor/cmaps/' 会变成
  // /vendor/vendor/cmaps/ 而 404。外部 CMap（UniGB-UCS2-H 之类）加载不到时，
  // pdf.js 会把用这类编码的中文整段丢掉，只剩零星的拉丁字符。
  const vendor = new URL('vendor/', document.baseURI).href;
  const task = pdfjsLib.getDocument({
    data,
    cMapUrl: vendor + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: vendor + 'standard_fonts/',
    verbosity: 0,
  });
  const doc = await task.promise;
  doc.__worker = worker;
  return doc;
}

export async function closePdf(doc) {
  if (!doc) return;
  try {
    await doc.destroy();
  } catch (e) {
    /* ignore */
  }
  try {
    if (doc.__worker) doc.__worker.terminate();
  } catch (e) {
    /* ignore */
  }
}

/**
 * 把页面上的一个矩形（自上而下坐标）裁出来渲染成图片。
 * 图里的矢量线条、被翻译过的图内文字都在这一刀里。
 */
export async function renderCrop(pdfDoc, pageIndex, bbox, scale) {
  const page = await pdfDoc.getPage(pageIndex + 1);
  const pad = CFG.cropPad;
  const x0 = bbox[0] - pad;
  const y0 = bbox[1] - pad;
  const w = Math.max(1, bbox[2] - bbox[0] + 2 * pad);
  const h = Math.max(1, bbox[3] - bbox[1] + 2 * pad);
  const s = Math.min(scale, MAX_CROP_W / w);
  const vw = Math.max(1, Math.ceil(w * s));
  const vh = Math.max(1, Math.ceil(h * s));

  const canvas = document.createElement('canvas');
  canvas.width = vw;
  canvas.height = vh;
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, vw, vh);

  const viewport = page.getViewport({ scale: 1 });
  await page.render({
    canvasContext: ctx,
    transform: [s, 0, 0, s, -x0 * s, -y0 * s],
    viewport,
  }).promise;

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.86));
  const flat = isFlat(canvas);
  canvas.width = canvas.height = 1; // 尽早让 GC 回收
  try {
    page.cleanup();
  } catch (e) {
    /* ignore */
  }
  if (!blob) return null;
  return { blob, w: vw, h: vh, flat };
}

/** 渲染整页（用来做「查看原页」的兜底）。 */
export async function renderPage(pdfDoc, pageNo, maxW) {
  const page = await pdfDoc.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const s = Math.min(3, maxW / base.width);
  const viewport = page.getViewport({ scale: s });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', 0.86));
  try {
    page.cleanup();
  } catch (e) {
    /* ignore */
  }
  return blob;
}

/**
 * 渲染一整页成 JPEG，给多模态模型看图用。
 * 体积控制到 100–400 KB：再大模型也会自己缩，白花带宽和 tokens。
 * 返回 { mediaType, data(base64), width, height }。
 */
export async function renderPageJpeg(pdfDoc, pageNo, maxW = 1200, quality = 0.82) {
  const page = await pdfDoc.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const s = Math.min(2.5, maxW / base.width);
  const viewport = page.getViewport({ scale: s });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  try {
    page.cleanup();
  } catch (e) {
    /* ignore */
  }
  const comma = dataUrl.indexOf(',');
  const out = {
    mediaType: 'image/jpeg',
    data: comma >= 0 ? dataUrl.slice(comma + 1) : '',
    width: canvas.width,
    height: canvas.height,
  };
  canvas.width = canvas.height = 1;
  return out;
}
