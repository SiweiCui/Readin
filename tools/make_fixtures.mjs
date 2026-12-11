// 生成端到端用的样本 PDF。
//
// 用法: node make_fixtures.mjs [输出目录]      默认 tools/fixtures/
//
// 样本是拿 Chromium 打印出来的，字体嵌在文件里、文字层干净；双语样本是「左原文右译文」
// 的两栏版式，和 pdf2zh / BabelDOC 的 compare 版一样。内容是随手写的潮间带笔记，
// 不取自任何真实书籍。
//
// 样本是入库的（tools/fixtures/），构建时不会重新生成：Chromium 每次打印出来的字节都
// 不一样（带创建时间），每次构建现生成会让工作区永远是脏的。改了这里的内容要手动跑
// 一遍，把新生成的 PDF 一起提交。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.resolve(process.argv[2] || path.join(ROOT, 'tools', 'fixtures'));
const CHROME = process.env.CHROME || '/root/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome';
const ARGS = ['--no-sandbox', '--disable-dev-shm-usage'];

// 解析器靠版面认书：正文 10pt，章标题 20pt（≥1.7 倍才算章），图注以 Figure/图 开头，
// 公式行上下留白、里面带等号。样本按这些规则排，解析出来才有图、表、公式、章节。
const BASE = `
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #fff; }
body { font-family: "Latin Modern Roman", "Liberation Serif", serif; font-size: 10pt; line-height: 15pt; color: #111; }
.page { page-break-after: always; overflow: hidden; }
.page:last-child { page-break-after: auto; }
.h1 { font-size: 20pt; line-height: 26pt; font-weight: bold; margin: 0 0 12pt; }
.p { margin: 0 0 11pt; }
.ul { margin: 0 0 11pt; }
.fig { display: block; width: 300pt; height: 170pt; margin: 0 auto; }
.cap { margin: 10pt 0 11pt; }
/* 公式按 LaTeX 排出来的样子做：变量用数学斜体，分式是真的上下两行加一条横线。 */
.formula { margin: 14pt 0; text-align: center; font-family: "Latin Modern Math", "Latin Modern Roman", serif; }
.frac { display: inline-flex; flex-direction: column; vertical-align: middle; margin-left: 2pt; }
.num { padding: 0 1pt 1.5pt; border-bottom: 0.6pt solid #111; }
.den { padding: 1.5pt 4pt 0; }
.formula sup { font-size: 7pt; }
.note { font-size: 8.5pt; margin: 0; }
/* 代码块：等宽字体 + 保留空格。解析器靠字体名和行内标点认代码。 */
.code {
  font-family: "DejaVu Sans Mono", "Liberation Mono", monospace;
  font-size: 8.5pt; line-height: 12pt; white-space: pre;
  background: #f4f4f6; border: 1px solid #ddd; border-radius: 3pt;
  padding: 8pt 10pt; margin: 10pt 0 13pt;
}
/* 表格线要整行整列地画：解析器只认「宽度够、且细」的横线和竖线，
   画在每个单元格里的小短横线攒不成一个表。 */
.tb { border: 1px solid #222; margin: 0 0 11pt; font-size: 9.5pt; }
.tr { display: flex; border-bottom: 1px solid #222; }
.tr:last-child { border-bottom: none; }
.td { flex: 1 1 0; padding: 4pt 6pt; border-right: 1px solid #222; }
.td:last-child { border-right: none; }
`;

// 左栏文字占 46..480，右栏占 744..1178：中间留 264pt 的沟，解析器靠这道沟认左右两栏。
const DUAL = `
@page { size: 1224pt 792pt; margin: 0; }
.page { width: 1224pt; height: 792pt; padding: 92pt 0 0; }
.row { display: flex; align-items: flex-start; }
.cell { width: 612pt; }
.cell.l { padding: 0 132pt 0 46pt; }
.cell.r { padding: 0 46pt 0 132pt; }
`;

const MONO = `
@page { size: 595pt 842pt; margin: 0; }
.page { width: 595pt; height: 842pt; padding: 92pt 70pt 0; }
`;

const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><style>${BASE}</style></head><body>${body}</body></html>`;
const dualPage = (rows) => `<div class="page">${rows.join('')}</div>`;
const row = (en, zh) => `<div class="row"><div class="cell l">${en}</div><div class="cell r">${zh}</div></div>`;
const table = (rows) =>
  `<div class="tb">${rows
    .map((r) => `<div class="tr">${r.map((c) => `<div class="td">${c}</div>`).join('')}</div>`)
    .join('')}</div>`;

// 波的单位面积能量 E = ρ g H² / 2。变量用 Unicode 数学斜体（U+1D400 那一段），
// 这样解析器走的是「数学字符密集」和「数学字体」两条路，而不是只认一行带等号的纯文本。
const FORMULA =
  '<div class="formula">&#x1D438; = <span class="frac">' +
  '<span class="num">&#x1D70C; &#x1D454; &#x1D43B;<sup>2</sup></span>' +
  '<span class="den">2</span></span></div>';

const dual = (png) =>
  page(`<style>${DUAL}</style>` + [
    dualPage([
      row('<div class="h1">Chapter 1  The Edge of the Sea</div>', '<div class="h1">第一章  海的边缘</div>'),
      row(
        '<div class="p">A tide pool is a pocket of seawater left behind when the tide goes out. Twice a day the sea withdraws, and for a few hours the rock shelf keeps its own small world. Anything that cannot stand the air, the sun or the rain has to wait for the water to come back.</div>',
        '<div class="p">潮池是退潮后留在礁石上的一小汪海水。大海每天退两次潮，几个小时里，岩架上就留住了自己的小世界。受不了空气、太阳和雨水的生物，只能等水回来。</div>',
      ),
      row(
        '<div class="p">The animals sort themselves into bands. Highest on the rock sit the lichens and the periwinkles, which can dry out for days at a time. A little lower live the barnacles, which close their plates and wait. Lowest of all, where the water almost never leaves, the anemones and the sea stars stay wet.</div>',
        '<div class="p">这里的动物按高度分成几条带。礁石最高处是地衣和滨螺，它们可以一连干上好几天。稍低一点是藤壶，合上壳板静静等着。最低的地方水几乎不退，海葵和海星一直泡在水里。</div>',
      ),
      row(
        '<div class="ul">• Splash zone: wetted only by spray.<br>• Middle zone: covered twice a day.<br>• Low zone: uncovered only at spring tides.</div>',
        '<div class="ul">• 飞溅带：只有浪花打得到。<br>• 中间带：每天被淹两次。<br>• 低潮带：只有大潮才露出来。</div>',
      ),
      row(
        `<img class="fig" src="${png}"><div class="cap">Figure 1. A tide pool at low water.</div>`,
        `<img class="fig" src="${png}"><div class="cap">图 1  低潮时的潮池。</div>`,
      ),
    ]),
    dualPage([
      row('<div class="h1">Chapter 2  Measuring the Water</div>', '<div class="h1">第二章  测量海水</div>'),
      row(
        '<div class="p">Before you can say anything about a pool, you have to measure it. Three numbers matter: the height of the tide, the temperature of the water and the depth of the pool itself. None of them stays still for long, so write down the time as well.</div>',
        '<div class="p">在谈论一个潮池之前，得先量一量。三个数字最要紧：潮位、水温和池深。它们没有一样是长时间不变的，所以还要把时间一并记下来。</div>',
      ),
      row(FORMULA, FORMULA),
      row(
        '<div class="p">The energy a wave carries grows with the square of its height. If ρ is the density of the water, g the pull of gravity and H the height of the wave, the energy per unit area is given by the line above. Doubling the height therefore quadruples the energy, which is why the biggest waves do so much damage.</div>',
        '<div class="p">波浪携带的能量随波高的平方增长。设 ρ 是水的密度，g 是重力加速度，H 是波高，单位面积上的能量就是上面那一行。波高翻倍，能量就变成四倍，所以最大的浪破坏力最强。</div>',
      ),
      row(
        table([['Zone', 'Depth (cm)', 'Temp (°C)'], ['Splash', '2', '24'], ['Middle', '18', '17'], ['Low', '60', '13']]),
        table([['分带', '水深（厘米）', '水温（℃）'], ['飞溅带', '2', '24'], ['中间带', '18', '17'], ['低潮带', '60', '13']]),
      ),
      row(
        '<div class="p">Depth matters most. A shallow pool warms quickly in the sun and cools quickly at night, so its inhabitants live in a place that changes by ten degrees in a day. A deep pool barely moves, and the animals there never learn what the sun is.</div>',
        '<div class="p">水深最要紧。浅池在太阳下升温快，夜里降温也快，住在里面的生物等于待在一天变化十度的地方。深池几乎不动，那里的动物从来不知道太阳是什么。</div>',
      ),
    ]),
    dualPage([
      row('<div class="h1">Chapter 3  Field Notes</div>', '<div class="h1">第三章  野外笔记</div>'),
      row(
        '<div class="p">Carry a notebook and a thermometer, and write down what you see before you touch anything. A pool that looks empty at noon may be full of life an hour later. The animals open up as the water returns, and a pool that seemed dead becomes crowded.</div>',
        '<div class="p">带上笔记本和温度计，先把看到的记下来，再去碰任何东西。中午看起来空荡荡的潮池，一个钟头之后可能满是生命。水一回来，动物就张开，原本死气沉沉的池子一下子挤满了。</div>',
      ),
      row(
        '<div class="p">Go back to the same pool in different seasons. The bands move a little, the water gets clearer in winter, and the species that were everywhere in July have gone by November. A single visit tells you almost nothing; a year of visits tells you how the place works.</div>',
        '<div class="p">同一个潮池，隔几个季节再来看。几条带会挪动一点，冬天水更清，七月里到处都是的物种到了十一月已经不见。只来一次几乎什么都说明不了；来一年，才知道这地方是怎么运转的。</div>',
      ),
      row(
        '<div class="ul">• Record the time and the tide height.<br>• Measure the temperature in the shade.<br>• Count the species, not the individuals.</div>',
        '<div class="ul">• 记下时间和潮位。<br>• 在背阴处量水温。<br>• 数物种，不要数个体。</div>',
      ),
      row(
        '<div class="note" style="margin-top:210pt">Note: every measurement in this guide was taken at low water.</div>',
        '<div class="note" style="margin-top:210pt">注：本指南里的所有数据都在低潮时测得。</div>',
      ),
      // 一段带长校验值的正文：这种没有空格的长串在 App 里不会断行，会把整页撑宽，
      // 往右滑出一片空白。e2e_features 靠这一段挡住「正文能横向滚动」这个回归。
      row(
        '<div class="p" style="margin-top:12pt">Every number in this guide comes from one archived data set, kept under the checksum sha256:8f3a2c91d4e7b06a5c2f9d8e1b4a7c3095d2e6f1a8c4b7d0e3f6a9c2b5d8e1f4a. A file with a different checksum is not the same data.</div>',
        '<div class="p" style="margin-top:12pt">本指南里的所有数据都出自同一份存档数据集，校验值是 sha256:8f3a2c91d4e7b06a5c2f9d8e1b4a7c3095d2e6f1a8c4b7d0e3f6a9c2b5d8e1f4a。校验值不一样的文件，就不是这份数据。</div>',
      ),
    ]),
  ].join(''));

const monoZh = (png) =>
  page(`<style>${MONO}</style>` + [
    `<div class="page">
      <div class="h1">第一章  海的边缘</div>
      <div class="p">潮池是退潮后留在礁石上的一小汪海水。大海每天退两次潮，几个小时里，岩架上就留住了自己的小世界。受不了空气、太阳和雨水的生物，只能等水回来。</div>
      <div class="p">这里的动物按高度分成几条带。礁石最高处是地衣和滨螺，它们可以一连干上好几天。稍低一点是藤壶，合上壳板静静等着。最低的地方水几乎不退，海葵和海星一直泡在水里。</div>
      <div class="ul">• 飞溅带：只有浪花打得到。<br>• 中间带：每天被淹两次。<br>• 低潮带：只有大潮才露出来。</div>
      <img class="fig" src="${png}">
      <div class="cap">图 1  低潮时的潮池。</div>
      <div class="p">每一条带都是一种折中。爬得高的藤壶光照多、空间大，可是要合壳更久。爬得低的藤壶一直泡在水里，吃得久，却得和别的生物挤在一起。</div>
    </div>`,
    `<div class="page">
      <div class="h1">第二章  测量海水</div>
      <div class="p">在谈论一个潮池之前，得先量一量。三个数字最要紧：潮位、水温和池深。它们没有一样是长时间不变的，所以还要把时间一并记下来。</div>
      ${FORMULA}
      <div class="p">波浪携带的能量随波高的平方增长。设 ρ 是水的密度，g 是重力加速度，H 是波高，单位面积上的能量就是上面那一行。波高翻倍，能量就变成四倍，所以最大的浪破坏力最强。</div>
      <div class="p">水深最要紧。浅池在太阳下升温快，夜里降温也快，住在里面的生物等于待在一天变化十度的地方。深池几乎不动，那里的动物从来不知道太阳是什么。</div>
      <div class="note" style="margin-top:250pt">注：本指南里的所有数据都在低潮时测得。</div>
    </div>`,
  ].join(''));

const monoEn = () =>
  page(`<style>${MONO}</style>` + [
    `<div class="page">
      <div class="h1">Chapter 1  The Edge of the Sea</div>
      <div class="p">A tide pool is a pocket of seawater left behind when the tide goes out. Twice a day the sea withdraws, and for a few hours the rock shelf keeps its own small world. Anything that cannot stand the air, the sun or the rain has to wait for the water to come back.</div>
      <div class="p">The animals sort themselves into bands. Highest on the rock sit the lichens and the periwinkles, which can dry out for days at a time. A little lower live the barnacles, which close their plates and wait. Lowest of all, where the water almost never leaves, the anemones and the sea stars stay wet.</div>
      <div class="ul">• Splash zone: wetted only by spray.<br>• Middle zone: covered twice a day.<br>• Low zone: uncovered only at spring tides.</div>
      <div class="p">Each band is a compromise. A barnacle that settles high on the rock gets more light and more room, but it has to spend more hours shut. One that settles low stays wet and feeds longer, and it has to share the space with everything else.</div>
    </div>`,
    `<div class="page">
      <div class="h1">Chapter 2  Measuring the Water</div>
      <div class="p">Before you can say anything about a pool, you have to measure it. Three numbers matter: the height of the tide, the temperature of the water and the depth of the pool itself. None of them stays still for long, so write down the time as well.</div>
      ${FORMULA}
      <div class="p">The energy a wave carries grows with the square of its height. If ρ is the density of the water, g the pull of gravity and H the height of the wave, the energy per unit area is given by the line above. Doubling the height therefore quadruples the energy, which is why the biggest waves do so much damage.</div>
      ${table([['Zone', 'Depth (cm)', 'Temp (°C)'], ['Splash', '2', '24'], ['Middle', '18', '17'], ['Low', '60', '13']])}
      <div class="p">Depth matters most. A shallow pool warms quickly in the sun and cools quickly at night, so its inhabitants live in a place that changes by ten degrees in a day. A deep pool barely moves, and the animals there never learn what the sun is.</div>
      <div class="note" style="margin-top:120pt">Note: every measurement in this guide was taken at low water.</div>
    </div>`,
  ].join(''));

// 代码块样本：等宽字体 + 缩进 + 典型关键字。e2e_code.mjs 用它检查解析器有没有把
// 代码从正文里分出来，以及前端是不是按 <pre> 渲染、有没有把缩进吃掉。
const codeDoc = () =>
  page(`<style>${MONO}</style>` + [
    `<div class="page">
      <div class="h1">Chapter 3  A Small Parser</div>
      <div class="p">A parser does not need to understand a book. It only has to turn a page into a list of things it can name. The function below keeps every line that is not blank and trims the whitespace at the right edge.</div>
      <div class="code">def parse(lines):
    blocks = []
    for line in lines:
        if not line.strip():
            continue
        blocks.append(line.rstrip())
    return blocks</div>
      <div class="p">The list of blocks is still just text, but now each block has a boundary. Everything after this step works on blocks, not on pages, which is what makes reflow on a phone possible.</div>
    </div>`,
    `<div class="page">
      <div class="h1">Chapter 4  Rendering Code</div>
      <div class="p">Code should keep its indentation when it reaches the screen. A proportional font hides the structure, so the reader has to guess where a loop begins and where it ends.</div>
      <div class="code">function render(blocks) {
  return blocks.map((block) =&gt; {
    if (block.type === "code") {
      return &#96;&lt;pre&gt;\${block.text}&lt;/pre&gt;&#96;;
    }
    return renderParagraph(block);
  });
}</div>
      <div class="p">Once the block type is known, the rest is presentation: a monospace face, a background that separates the block from the prose, and horizontal scrolling for long lines.</div>
    </div>`,
  ].join(''));

const FIXTURES = [
  { name: 'dual.compare.pdf', html: dual },
  { name: 'mono-zh.pdf', html: monoZh },
  { name: 'mono-en.pdf', html: monoEn },
  { name: 'code.pdf', html: codeDoc },
];

// 一张示意插图：礁石、潮池、海星和几只海葵。解析器按图片尺寸（≥60×45pt）认插图。
const drawFigure = () => {
  const c = document.createElement('canvas');
  c.width = 600;
  c.height = 340;
  const g = c.getContext('2d');
  g.fillStyle = '#eef3f6';
  g.fillRect(0, 0, 600, 340);
  g.fillStyle = '#7a736a';
  g.beginPath();
  g.moveTo(0, 340);
  g.lineTo(0, 190);
  g.lineTo(110, 150);
  g.lineTo(250, 185);
  g.lineTo(400, 135);
  g.lineTo(600, 175);
  g.lineTo(600, 340);
  g.closePath();
  g.fill();
  g.fillStyle = '#3f86ad';
  g.beginPath();
  g.ellipse(300, 255, 180, 55, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#5aa3c7';
  g.beginPath();
  g.ellipse(270, 245, 120, 30, 0, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#d9694a';
  g.beginPath();
  for (let i = 0; i < 10; i++) {
    const r = i % 2 ? 12 : 28;
    const a = (Math.PI / 5) * i - Math.PI / 2;
    const x = 380 + r * Math.cos(a);
    const y = 250 + r * Math.sin(a);
    if (i) g.lineTo(x, y);
    else g.moveTo(x, y);
  }
  g.closePath();
  g.fill();
  g.fillStyle = '#3c8f6f';
  for (const [x, y] of [[150, 250], [200, 275], [120, 278]]) {
    g.beginPath();
    g.arc(x, y, 14, 0, Math.PI * 2);
    g.fill();
  }
  return c.toDataURL('image/png');
};

const browser = await chromium.launch(
  fs.existsSync(CHROME) ? { executablePath: CHROME, args: ARGS } : { args: ARGS },
);
const tab = await browser.newPage();
await tab.goto('about:blank');
const png = await tab.evaluate(drawFigure);

fs.mkdirSync(outDir, { recursive: true });
for (const f of FIXTURES) {
  await tab.setContent(f.html(png), { waitUntil: 'load' });
  // 内容超出页面会被 .page 的 overflow:hidden 悄悄裁掉；伸进底下 10% 的行会被解析器
  // 当页眉页脚丢掉。两种都是生成完才发现不了，所以排版时就量一遍。
  const fill = await tab.evaluate(() =>
    [...document.querySelectorAll('.page')].map((p) => {
      const pr = p.getBoundingClientRect();
      const last = p.lastElementChild;
      return { h: Math.round(pr.height), fill: Math.round((last ? last.getBoundingClientRect().bottom : pr.top) - pr.top) };
    }),
  );
  const bad = fill.map((x, i) => ({ ...x, i: i + 1 })).filter((x) => x.fill > x.h * 0.9);
  if (bad.length) {
    console.log(`  ⚠ ${f.name}：${bad.map((b) => `第 ${b.i} 页内容到 ${b.fill}/${b.h}px`).join('，')}，伸进了底下 10%`);
  }
  const out = path.join(outDir, f.name);
  await tab.pdf({
    path: out,
    printBackground: true,
    preferCSSPageSize: true,
    margin: { top: 0, right: 0, bottom: 0, left: 0 },
  });
  console.log('wrote', path.relative(ROOT, out), fs.statSync(out).size, 'bytes', fill.map((x) => `${x.fill}/${x.h}`).join(' '));
}
await browser.close();
