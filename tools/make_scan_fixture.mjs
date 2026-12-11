// 生成影印版样本 tools/fixtures/scan.ocr.pdf：整页是位图，上面盖一层不可见的
// 文字层（模拟 OCR）。第 1 页有正文、图内标签和一条「Figure 1 …」图注，
// 第 2 页只有图片、没有文字层，用来验证整页兜底。
// 样本入库，构建时不会重新生成；改了这里要手动跑一遍并提交新的 PDF。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'scan.ocr.pdf');
const W = 483;
const H = 729;

// ---- 位图：白底 + 灰条（看起来像扫描的正文/图形），坐标都是自上而下
const raw = Buffer.alloc(W * H * 3, 255);
function rect(x0, top, x1, bottom, shade) {
  const y0 = Math.max(0, Math.round(top));
  const y1 = Math.min(H, Math.round(bottom));
  const xa = Math.max(0, Math.round(x0));
  const xb = Math.min(W, Math.round(x1));
  for (let y = y0; y < y1; y++) {
    for (let x = xa; x < xb; x++) {
      const i = (y * W + x) * 3;
      raw[i] = raw[i + 1] = raw[i + 2] = shade;
    }
  }
}
function outline(x0, top, x1, bottom) {
  rect(x0, top, x1, top + 1.5, 40);
  rect(x0, bottom - 1.5, x1, bottom, 40);
  rect(x0, top, x0 + 1.5, bottom, 40);
  rect(x1 - 1.5, top, x1, bottom, 40);
}
// 第 1 页正文的「墨迹」
for (const [top, len] of [[80, 330], [95, 360], [110, 345], [125, 355], [140, 300], [260, 350], [275, 340], [290, 355]]) {
  rect(50, top - 7, 50 + len, top, 70);
}
// 图区：框 + 内部几条线 + 图内标签
outline(50, 155, 410, 212);
rect(60, 170, 200, 172, 90);
rect(60, 185, 150, 187, 90);
rect(250, 165, 268, 172, 60); // 「CLK」
rect(280, 180, 288, 187, 60); // 「D」
rect(310, 195, 318, 202, 60); // 「Q」
const img1 = zlib.deflateSync(raw, { level: 9 });
// 第 2 页：另一张整页位图（照片/扫描页），没有文字层
const raw2 = Buffer.alloc(W * H * 3, 255);
const rect2 = (x0, top, x1, bottom, shade) => {
  for (let y = Math.max(0, Math.round(top)); y < Math.min(H, Math.round(bottom)); y++) {
    for (let x = Math.max(0, Math.round(x0)); x < Math.min(W, Math.round(x1)); x++) {
      const i = (y * W + x) * 3;
      raw2[i] = raw2[i + 1] = raw2[i + 2] = shade;
    }
  }
};
rect2(40, 60, 440, 200, 120);
rect2(40, 230, 440, 600, 220);
rect2(60, 260, 420, 268, 60);
rect2(60, 290, 380, 298, 60);
rect2(60, 320, 410, 328, 60);
const img2 = zlib.deflateSync(raw2, { level: 9 });

// ---- 内容流
const esc = (s) => s.replace(/[\\()]/g, (m) => '\\' + m);
function text(x, top, size, str) {
  // 不可见文字：3 Tr（不填充也不描边），pdf.js 仍会把它当文字层读出来
  return `BT /F1 ${size} Tf 3 Tr 1 0 0 1 ${x} ${(H - top).toFixed(2)} Tm (${esc(str)}) Tj ET\n`;
}
let c1 = `q ${W} 0 0 ${H} 0 0 cm /Im1 Do Q\n`;
c1 += text(50, 80, 10, 'This is the first body line of a scanned page, written in an invisible OCR layer.');
c1 += text(50, 95, 10, 'The OCR layer is slightly jittered and split into short fragments in real books.');
c1 += text(50, 110, 10, 'Here the text is regular ASCII so the fixture stays small and deterministic.');
c1 += text(50, 125, 10, 'A figure sits below this paragraph, followed by its caption.');
c1 += text(50, 140, 10, 'The figure contains a few labels that start to the right of the body margin.');
c1 += text(250, 165, 10, 'CLK');
c1 += text(280, 180, 10, 'D');
c1 += text(310, 195, 10, 'Q');
c1 += text(50, 220, 9.5, 'Figure 1. A sample circuit diagram with three labels.');
c1 += text(50, 260, 10, 'Body text continues below the caption, so the caption is not the end of the page.');
c1 += text(50, 275, 10, 'This line makes sure the caption is not swallowed by the following paragraph.');
c1 += text(50, 290, 10, 'The parser should crop the figure from the scanned image and keep this text.');
const c2 = `q ${W} 0 0 ${H} 0 0 cm /Im2 Do Q\n`;

// ---- 最小 PDF：只用到 Helvetica 和一张 FlateDecode 的 RGB 位图
function stream(dict, data) {
  return Buffer.concat([
    Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`, 'latin1'),
    data,
    Buffer.from('\nendstream', 'latin1'),
  ]);
}
const objs = [];
objs[1] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1');
objs[2] = Buffer.from('<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>', 'latin1');
objs[3] = Buffer.from(
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im1 4 0 R >> /Font << /F1 7 0 R >> >> /Contents 6 0 R >>`,
  'latin1',
);
objs[4] = stream(`/Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`, img1);
objs[5] = Buffer.from(
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /Im2 8 0 R >> >> /Contents 9 0 R >>`,
  'latin1',
);
objs[6] = stream('', Buffer.from(c1, 'latin1'));
objs[7] = Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>', 'latin1');
objs[8] = stream(`/Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`, img2);
objs[9] = stream('', Buffer.from(c2, 'latin1'));

const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
const offsets = [];
let pos = chunks[0].length;
for (let i = 1; i < objs.length; i++) {
  const head = Buffer.from(`${i} 0 obj\n`, 'latin1');
  const tail = Buffer.from('\nendobj\n', 'latin1');
  offsets[i] = pos;
  chunks.push(head, objs[i], tail);
  pos += head.length + objs[i].length + tail.length;
}
const xrefPos = pos;
let xref = `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
for (let i = 1; i < objs.length; i++) xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
xref += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
chunks.push(Buffer.from(xref, 'latin1'));
fs.writeFileSync(OUT, Buffer.concat(chunks));
console.log('wrote', OUT, (fs.statSync(OUT).size / 1024).toFixed(1) + 'KB');