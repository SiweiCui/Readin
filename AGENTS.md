# AGENTS.md

给后来接手这个仓库的 AI / 开发者看的：项目是什么、代码在哪、动它之前要知道什么。
README.md 是作者写给用户看的，这里不重复。

## 这是什么

Readin 把 pdf2zh / BabelDOC 生成的「双语对照」PDF（以及普通单语 PDF）在本地转成
手机上的电子书界面：解析段落、章节、插图、表格、公式，支持高亮和评论。默认都在设备
本地；只有用户主动连接 GitHub 私仓或 Google Drive 后，原 PDF 才会同步到他自己那边（见下文）。

- 公开仓库：<https://github.com/SiweiCui/Readin>
- 形态：一套纯静态 Web（`web/`）+ 一个 Android WebView 壳（`android/`）
- 壳里页面从 `https://appassets.androidplatform.net/` 提供——这是 Android 留给本地
  资源的保留域名，永远不联网，但让页面处在安全上下文里，Worker / fetch / IndexedDB
  都能正常工作；PDF 从 `/__pdf__` 流式读进来，不做 base64

## 目录

```
web/                浏览器端源码，也是安卓 assets 的来源
  index.html        书架 / 阅读器 / 抽屉 / 弹层
  css/app.css       全部样式。主题、字号、字体、行距都是 CSS 变量 + body[data-*]
  js/app.js         界面与交互：渲染块、目录、设置、高亮评论、翻页、图片查看器、AI 复检
  js/convert.js     解析器：PDF → blocks（版面、配对、段落、章节、图表公式、代码）
  js/pdfview.js     pdf.js 封装：打开 PDF、整页渲染、局部裁剪、给模型看的 JPEG
  js/db.js          IndexedDB：books / content / images / notes / files
  js/llm.js         多模态复检：OpenAI 兼容 / Anthropic 协议、JSON 解析、修改规范化
  js/notesio.js     批注导出 / 导入：格式、按摘录重定位、合并（纯函数，不碰 DOM / db）
  js/gitsync.js     GitHub Contents API 的 fetch 封装：文本 / 二进制读写、blob 下载
  js/ghbooks.js     GitHub 书库：library/ 下的 PDF + 说明 JSON、列举、上传、下载、删除
  js/drive.js       Google Drive 书库：列举 / 分块上传 / Range 下载 / 删除
  js/driveauth.js   OAuth device flow + refresh token
  js/hash.js        SHA-256 文件指纹、字节数格式化
  vendor/           产物，build_web.sh 生成，不入库
tools/
  make_fixtures.mjs 生成端到端用的样本 PDF（Chromium 打印）
  make_scan_fixture.mjs 生成影印版样本：整页位图 + 不可见 OCR 文字层
  fixtures/         入库的样本：dual.compare.pdf / mono-zh.pdf / mono-en.pdf / scan.ocr.pdf / code.pdf
  e2e_*.mjs         端到端检查，含 e2e_code.mjs（代码/公式）、e2e_ai.mjs（假模型）、
                    e2e_github_books.mjs（假 GitHub 书库）
  chk_boxes.mjs     乱码方框检查（私用区字符、替换字符）
  convert_cli.mjs   在 node 里跑解析器，对着基准数据验证用
  package.json      esbuild / pdfjs-dist / playwright-core / katex
android/            Gradle 壳：MainActivity.java（WebView + 本地资源服务器 + 选文件 + JS 桥）
build_web.sh        打包 web → web/vendor/ 和 android/app/src/main/assets/web/
build_apk.sh        发版：打包 web → 端到端 → 构建签名 APK → 归档 → 自检
```

## 解析器怎么认书（`web/js/convert.js`）

改解析器或者改样本之前先看这一节，阈值都在文件顶部的 `CFG` 里。

- **版面**（`detectLayout`）：页宽高比 ≥ 1.25 才可能是双语；在中间 30%–70% 的范围里找
  文字中心之间最大的空隙，空隙 ≥ 30pt、左右各 ≥ 15 个文字项才算两栏，中缝夹到
  45%–55% 页宽。认不出来就是单语。
- **单语的语言**（`convertPdf`）：数中文字符和拉丁字符，谁多算谁。
- **段落**（`buildParagraphs`）：行距 > 1.35 × 局部行距、且上一行没排满就断段；
  字号跳变超过 1pt、遇到项目符号也断。
- **左右配对**：两栏段落的 y 起点差 < 12pt，宽高差 < 14pt。
- **表格**（`tableRegions`）：横线要够宽（≥ 0.45 栏宽）且细，竖线要够高（≥ 18pt）且细，
  填充块 ≥ 8×8pt；聚成宽 ≥ 0.6 栏宽、高 ≥ 40pt、至少 4 个元素才算一张表。
- **公式**（`formulaRegions`）：数学字符密集、数学字体名、短行、上下留白的带等号 ASCII 行。
- 落在图 / 表 / 公式区域里的行不进正文流，改为按 `cropScale` / `formulaScale` 裁剪成图。
- **页眉页脚**（`detectBands`）：出现在一半以上页面、且落在页面顶 / 底 10% 的行会被丢掉。

## 导入类型（`auto` / `dual` / `mono-zh` / `mono-en` / `scan`）

自动识别认错时，用户可以在导入弹层（`#importDlg`）里指定类型，类型会跟着 `meta.kind` 存下来。
`convertPdf(doc, { kind })` 里的规则：

- `dual`：即使 `detectLayout` 没找到中缝，也强制取 `pageW / 2` 当两栏，`stats.midFallback` 记一笔。
- `mono-zh` / `mono-en`：强制 `mid = null`，语言直接按用户选的那一侧，不再数字符。
- `scan`：放宽扫描页门槛——整页图 ≥ 0.75 页宽也算；一个字都没抽出来的页也当扫描页。
- `auto`：维持原来的版面检测。返回值 `book.kind` 是实际采用的类型，不是用户选项的原文。

## 代码块与公式渲染

- **等宽字体**：`pageLines` 读 `textContent.styles[fontId].fontFamily`（pdf.js 的样式表里
  通常直接写 `monospace`），再用文件顶部的 `MONO_FONT` 兜底（Courier / Consolas /
  JetBrains Mono / Source Code Pro 等）。PDF 内嵌字体名是 `g_d0_f1` 这种时，只有 styles 靠得住。
- **代码判定**：`codeLike` 按关键字、注释/分号/箭头、括号运算符密度打分；`joinItemsRaw`
  保留行内连续空格，`codeTextFor` 用 x 坐标和 0.6×字号 还原缩进。相邻代码段落用
  `mergeCodeParas` 合并（纵向间距 ≤ 3.2×字号、横向重叠 ≥ 50%），避免一个函数被拆成好几块。
- **块形状**：文本块带 `type: 'code'`、`code`（原始缩进文本）和 `lang`（`guessCodeLang`）。
  前端 `codeEl` 用 `<pre>` + 复制按钮渲染，`white-space: pre` + 横向滚动，不参与选字高亮。
- **公式**：解析器仍按区域裁图；如果块上有 `latex`（目前只有 AI 复检会写），前端用 KaTeX
  的 **display 模式**渲染，失败才退回公式截图 / LaTeX 原文。没做行内公式：行内 KaTeX 会和
  `.zh` / `.en` 的高亮偏移重写打架。
- `build_web.sh` 会把 `katex.min.css` 和 `fonts/` 拷进 `web/vendor/katex/`；e2e 的静态
  服务器要认识 `.woff` / `.woff2`，否则公式字体加载失败。
- 样本 `fixtures/code.pdf` 由 `make_fixtures.mjs` 生成，端到端是 `tools/e2e_code.mjs`。

## 影印版（扫描件 + OCR 文字层）

扫描页在 PDF 里就是一整张位图，没有矢量线条可用；但如果有 OCR 文字层，正文、图注和
图内标签仍然带着位置，图区只能从文字层反推。相关代码在 `convert.js` 的「影印版版面」
一节，入口是 `scanRegions`。

- **识别**（`convertPdf` pass 1）：`pageGraphics` 走一遍 operator list；某页有一张
  ≥ 0.9 页宽、≥ 0.85 页高的位图就算 `scan`。这张整页底图**不能**再当普通插图区域，
  否则会把整页文字都吞进裁剪图。
- **OCR 层的噪声**：`ÿ` 是缺字形占位符，`cleanOcrText` 清掉；字号和基线都带抖，
  `pageLines` 用封顶的基线容差、先按 x 排序再量词距、`weightedMedianSize` 取字号；
  表格线/边框常被读成几十到几百 pt 的纯标点行，`size > 48` 且不含字母数字的行丢掉。
- **图注是锚点**（`findScanCaptions`）：`图/表/Figure/Table + 编号`，字号不超过正文
  （正文里「图4-2给出了…」这种引用不算）。图注往上吸收图内标签（`island`）：起点比
  正文左边距右 24pt 以上，或同一基线上有右邻列；碰到横向压过来的整行正文就停
  （`captionRegion`）。图注只有真的框出图区时才可信，否则仍按正文段落渲染
  （`scanSides.captionLines`）。
- **没有图注的图**：`looseRegions` 把被正文隔开的孤立标签簇聚成图区，夹在正常行距里
  的小簇会被当成行内小图丢掉。
- **裁剪**：图 / 表 / 公式区域仍然走 `renderCrop`，从渲染后的扫描页上裁，电路、表格线、
  图里的公式都保留；图内标签被吸收进区域，不会作为正文重复出现。
- **框**：非扫描页的图区如果几乎被文字填满且够宽，会降级成 `box`，文字留在正文流里
  （可选中）；扫描页的图区永远走裁剪，不参与这个降级。
- **整页兜底**：扫描页一个字都没认出来时，把整页裁成一张 `fig`，至少不会凭空少一页。
- 标题/图注分类在 `convertPdf` 里单独做：编号小节标题看 `SEC_HEAD` + 字号，图注必须
  是 `captionLines` 里的行。端到端样本是 `fixtures/scan.ocr.pdf`（第 1 页有正文、图注和
  图内标签，第 2 页只有图没有文字层），由 `make_scan_fixture.mjs` 生成。

## 批注怎么跨设备搬（`web/js/notesio.js`）

批注只存在本机 IndexedDB 里，书 id 是随机生成的，所以换一台设备就看不到。导出 / 导入是为了这个：

- **格式**：`readin-notes` v1 的 JSON，文件名 `<书名>.readin-notes.json`。每条带摘录 `text`、
  位置 `block/side/start/end`（只当提示）和折叠空白后的前后文 `pre/post`。
- **导入不直接信位置**：按摘录在目标设备的 `S.blocks` 里重新找——先找文件里写的那个块，
  找不到再全书扫；`pre/post` 全等、同块、区间重叠都加分。摘录短于 4 个字又没有硬证据的
  宁可不导（两个字的书里能出现上千次）。`side` 写成实际找到的那一侧。
- **合并**：重复的跳过，从不删、也不覆盖本机已有的批注；文件里有评论而本机那条没有就补上。
- **壳里**：`Android.saveFile` → `ACTION_CREATE_DOCUMENT` + `openOutputStream(uri, "wt")`
  （默认的 `"w"` 在不少 provider 上不截断）；`Android.pickNotes` → `ACTION_OPEN_DOCUMENT`，
  内容读进内存后由 `Android.takeNotes()` 同步交给页面（不进 `evaluateJavascript`，大文件不用转义）。
- 端到端：`tools/e2e_notesio.mjs`——A 导出 → 空设备 B 导入 → 位置全错的 C 仍然落回原块。

## 云书架后端（GitHub / Google Drive）

原 PDF 有两个存放处，用户二选一，云书架弹层（`#driveDlg`，标题「云书架」）里是两个页签。
没手动选过时：`S.settings.drive` 里有 clientId 或 refreshToken 就用 Drive（照顾老用户），
否则默认 GitHub；这个判断在 `app.js` 的 `cloudKind()`。`S.settings.cloud` 只在用户点页签、
连上 Drive、或保存 GitHub 设置时写死。批注同步仍然永远走 GitHub，和书库后端无关。

GitHub 和 Drive 的书籍元数据分开记：`meta.github` 和 `meta.drive` 各自有 hash / 路径，
同一本书可以两个后端都传；书架上的 ☁ 按当前后端上传，已经传过的地方 title 里会列出来。

书名在书架上点 ✎ 修改（`#renameDlg`）：只改 `meta.title`，不重新解析、不动原 PDF。已经
传过云端的书会顺手更新 GitHub 说明文件里的 title / Drive 文件的 name 和 description；
云端更新失败只提示，不回滚本机。从云端下载时 `importPdf` 优先用云端的 title，否则改过的
书名会被正文里的大标题覆盖。

## 书怎么跨设备搬（GitHub，`web/js/ghbooks.js`）

GitHub 书库复用批注同步的仓库 / Token / 前缀（`syncCfg()`），默认在
`readin-notes/library/` 下。只在用户明确配置并点上传后才走网络。

- **目录布局**：`<prefix>/library/<sha256>.pdf` 放原 PDF，同名的 `.json` 放说明
  （format / version / hash / title / kind / pages / stats / parserVersion / size / addedAt）。
  文件名只用原 PDF 的 sha256，改名、换书名都不影响认书；也不和 `<prefix>/books/` 的批注
  JSON 混在一起。先传 PDF 再写说明文件，列表只认「两份都在」的书，避免半截上传。
- **读 API**：说明文件走 Contents API。PDF 超过 1 MB 时 Contents API 会回
  `encoding: "none"`（只给 sha），这时 `gitsync.getFileBytes()` 再走
  `GET /git/blobs/<sha>` 取 base64 内容；内联 base64 和换行两种都要能解。
- **写 API**：二进制也用 Contents API 的 base64 JSON（`putFileBytes`），没有分块 / 断点续传，
  进度只有起点和终点。GitHub 单文件上限 100 MB，但 base64 后请求体更大、手机内存也吃紧，
  `ghbooks.MAX_BYTES` 卡在 50 MB；更大的书应该用 Drive。GitHub 自己也会在 50 MB 时警告，
  仓库还会越来越大。
- **去重**：上传前同时查 `.pdf` 和 `.json`；都在且说明里的 hash 对得上就直接返回
  `existing:true`，不产生任何 PUT。`meta.github = {path, hash, name, size, uploadedAt}`。
- **改名**：`ghbooks.renameBook()` 只重写同名 `.json` 里的 title，PDF、路径、sha256
  都不变；云端没有说明文件时返回 null，本机改名照常成功。
- **删除**：先删说明文件再删 PDF，只动远端；本机的书、批注、原 PDF 都不动，
  meta 里的 `github` 清空。
- **分支**：和批注同步一样，空仓库带 branch 写会 404，`withBranch()` 会去掉 branch 重试。
- **端到端**：`tools/e2e_github_books.mjs` 起一个假 GitHub（真 CORS / 预检、真 git blob sha、
  PDF 的 Contents API 一律回 `encoding:"none"` 逼客户端走 blob 接口），两台设备走完
  配置 → 上传 → 列举 → 去重 → 改名 → 下载 → 删除，还检查 GitHub / Drive 页签互不干扰。

## 书怎么跨设备搬（Google Drive，`web/js/drive.js`）

书太大、或者想在 Drive 里直接看到 PDF，就用这个后端。两边都只在用户明确配置后才走网络。

- **权限**：OAuth device flow + `drive.file`（应用只看得到自己创建的文件），OAuth client
  类型选「TVs and Limited Input devices」。client ID/secret 存本机设置；refresh / access
  token 只写 LocalStorage，**绝不写进 GitHub、导出的批注或任何同步文件**。手机和电脑用
  同一套 client，才看得到同一个 `Readin/`。不要用 service account JSON：客户端里放不下
  私钥，也没法替用户访问他自己的 Drive。自建的 OAuth client 如果还在「测试」状态，要把
  自己的 Google 账号加进测试用户；`drive.file` 不敏感，个人使用不需要 Google 审核。
- **目录布局**：Drive 里一个 `Readin/` 文件夹，一本书就是一份 PDF（文件名 = 书名）。标题、
  页数、解析器版本等放在文件的 `description` JSON 里；`appProperties` 只有
  `readinType=book` / `readinHash=<sha256>` / `readinParser=<n>`，用来查询和去重。这样
  用户在 Drive 里看到的是能直接打开的 PDF，不是一堆 sidecar。
- **认书键**：原 PDF 字节的 sha256。上传前先 `findBook(hash)`，云端已有就只把 fileId
  记到本机，不重复占空间；改名、换文件名都不影响。
- **上传 / 下载**：上传走 resumable upload，8 MiB 一块（256 KiB 的倍数）；308 表示还差，
  `Range` 问服务器收到哪儿了再续传。下载走 Range 分块，拼完校验 sha256，不一致报
  `verify` 错，不写进书架。
- **本机留不留原 PDF**：没连 Drive 时只存解析结果，省空间；连了 Drive 的书会把原 PDF
  存进 IndexedDB 的 `files` 表（DB v3）。老书没有原 PDF 时，书架上的 ☁ 会让用户补选一次
  （桌面 `<input type=file>`，安卓 `Android.pickSource`），只存文件，不重新解析。
- **改名**：`drive.renameBook()` 用 PATCH 改文件的 `name` 和 `description`（书名在
  description 里），`appProperties` 的认书指纹不动。
- **删除**：云书架的「删除」只删 Drive 上的文件；本机的书、批注和原 PDF 都不动，meta
  里的 `drive` 清空。
- **授权过期**：access token 过期用 refresh token 自动换，只有 refresh token 被撤销才需要
  重新连接。阅读进度目前仍只在本机，进度同步还没做。
- **端到端**：`tools/e2e_drive.mjs` 起一个假 OAuth + 假 Drive（真 CORS / 预检、真分块、
  真 Range），两个浏览器上下文当两台设备：A 连上 → 导入 → 上传 → 改名；B 连上 → 云书架
  → 下载 → 解析。另有 17 MB 分块、坏字节校验、重复上传、token 刷新、老书补原 PDF。它不碰真
  Google；真机连接要自己在 Cloud Console 里建 OAuth 客户端。

## AI 复检（`web/js/llm.js` + `app.js` 的「AI 复检」）

规则解析不出来的 OCR 错字、段落切分、代码/公式类型，可以让多模态模型对照页面图再修一遍。
用户在阅读器设置里点「AI 复检…」配置接口和范围，只在点「开始复检」后联网。

- **两种协议**：OpenAI 兼容（`/v1/chat/completions` + `Authorization: Bearer`）和 Anthropic
  Messages（`/v1/messages` + `x-api-key` + `anthropic-version`）。地址填到 `/v1` 或完整
  endpoint 都行，`endpoint()` 会补齐。Anthropic 浏览器直连必须带
  `anthropic-dangerous-direct-browser-access: true`，否则 CORS 直接拦掉。
- **Key 只在本机**：`S.settings.llm` 存 LocalStorage，和 `sync` / `drive` 一样不参与任何
  同步文件；`e2e_ai.mjs` 会检查 Key 没写进 IndexedDB 的 books / content。
- **必须先有原 PDF**：复检要把页面重新渲染成图，解析结果不够。没连 Drive 导入的书默认
  不存原 PDF，所以第一次点复检会弹文件选择器；桌面用 `<input type=file>`，安卓走
  `Android.pickSource`。选中的文件交给 `attachSource` 存进 `files` 表，之后就不用再选。
- **逐页流程**：`renderPageJpeg` 把一页渲染成 1200px 宽的 JPEG，`blockPayload` 把这一页
  的块连同全书块序号发给模型；提示词要求只返回有问题的块，输出
  `{"corrections":[...],"pageNote":"..."}`。`extractJson` 兼容 ```json 包裹和前后说明文字。
- **修改字段**：`id`（必须在当页块里）、`drop`、`type`、`level`、`en`、`zh`、`code`、`lang`、
  `latex`、`captionEn`、`captionZh`、`reason`。`normalizeCorrection` 会丢非法 id、归一化
  类型别名（`equation` → `formula`、`paragraph` → `p`）并限制长度。
- **预览 / 应用**：默认全选，可取消某一条。应用时：
  - 删除块会从 `S.blocks` 和所属 chapter 里一起移除；
  - 批注的 `block` 索引按「前面删了几块」重排；被删块上的批注会一起删掉，预览里有警告；
  - 阅读进度索引同样重排，然后 `db.putContent` + `db.putBook`，meta 里写
    `aiReview: { at, applied, dropped, pages, provider, model }`；
  - 重新渲染并回到原来读到的位置。
- **范围与成本**：scope 支持当前页 / 当前章 / 全书，`maxPages` 封顶（默认 20），超出只查
  前 N 页并提示。每次请求只发一页图。
- **端到端**：`tools/e2e_ai.mjs` 起跨域假接口（真 CORS / 预检），先用 OpenAI 协议返回
  「改代码 + 改公式 + 删页眉」，再切 Anthropic 协议；断言请求里有 JPEG、两种协议都能写回、
  批注索引跟着移动、Key 不进书籍数据。

## 开发要领

1. **克隆下来先装依赖**：`cd tools && npm install`，再 `./build_web.sh`。`web/vendor/` 和
   `android/app/src/main/assets/web/` 都是产物，不入库。
2. **仓库在网络盘（FUSE）上**：aapt2 读 `.flat` 会失败，所以 Android 构建必须在本地盘做。
   `build_apk.sh` 用 `WORK=${WORK:-/tmp/readin-android}` 拷过去再构建，别绕开它。
3. **发版先改版本号**：改 `android/app/build.gradle` 的 `versionCode`（+1）和
   `versionName`，再跑 `./build_apk.sh`。产物按版本号归档，旧版本留着可以回退；
   不改版本号直接重跑会把上一版**覆盖**掉。
4. **签名**：`android/.signing/debug.keystore` 不入库，但决定能不能覆盖安装。换 key 之后
   手机上已有的 Readin 只能卸载重装，书架和批注会跟着没。脚本每次都会核对新包和上一版
   是不是同一个证书，不一致就停下。
5. **端到端脚本不会以非零退出**：它们只打 `OK` / `FAIL` 和 `errors: none`，`build_apk.sh`
   的 `run()` 是靠 grep 输出判定的。新加断言要打出 `FAIL` 字样才拦得住发版。
6. **样本 PDF 是入库的，构建时不会重新生成**：Chromium 每次打印都带创建时间，字节不
   一样，每次构建现生成会让工作区永远是脏的。改了 `make_fixtures.mjs` 的内容要手动跑
   `node tools/make_fixtures.mjs`，把新 PDF 一起提交。脚本排版时会量每一页的内容到哪儿，
   超出页面（会被 `overflow:hidden` 悄悄裁掉）或伸进底下 10%（会被解析器当页眉页脚丢掉）
   就报警。影印版样本 `scan.ocr.pdf` 由 `make_scan_fixture.mjs` 生成，代码样本 `code.pdf`
   也在 `make_fixtures.mjs` 里；改了脚本同样要手动跑对应生成脚本并提交新的 PDF。
7. **拿真书过一遍**：`PDF=/path/to/book.pdf ./build_apk.sh`。
8. **提交信息**：`type(scope): description`，type 和 scope 用英文，正文用中文，结尾加
   `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
9. **README.md 的文字是作者自己写的**；除非作者明确要求，不要改。
10. **Chromium 路径写死在 e2e 脚本里**（`/root/.cache/ms-playwright/chromium-1248/...`），
    换机器要改。`playwright-core` 从 `tools/node_modules` 解析，所以这些脚本要放在
    `tools/` 下跑。
11. **真机未验证**：这台机器没有模拟器，Android 侧只能靠 `e2e_android.mjs` 模拟壳的行为。
12. **端到端导入要先选类型**：所有桌面 e2e 都是点 `#btnImport` → 等 `#importDlg` → 点
    `[data-kind="auto"]`，再等 filechooser。安卓脚本点完类型后由 `Android.pickPdf` 模拟
    壳弹出选择器。改了导入流程要一起改这些脚本。

## 已知的坑

- **CMap / 标准字体路径必须传绝对 URL**：`openPdf` 里的 `cMapUrl` / `standardFontDataUrl`
  是交给 pdf.js worker 去 fetch 的，worker 里的相对路径按 worker 脚本
  （`/vendor/pdf.worker.js`）解析——写 `vendor/cmaps/` 实际会请求
  `/vendor/vendor/cmaps/` 并 404。加载不到外部 CMap 时，pdf.js 会把用
  `UniGB-UCS2-H` 这类编码的中文整段丢掉，只剩零星的拉丁字符，看起来像「OCR 层全是
  碎片」。现在用 `new URL('vendor/', document.baseURI).href` 拼绝对路径；改这段后要拿
  带外部 CMap 的中文 PDF 验证，BabelDOC / pdf2zh 的书通常内嵌字体，不会暴露这个问题。
- **选字走的是系统原生选字**（`.content` 上有 `user-select: text`）。Android 框架会在选区
  上方画自己的复制菜单，那是盖在 WebView 之上的浮层，z-index 拦不住。所以高亮工具条
  `#selBar` 钉在屏幕底部，不跟着选区走。想彻底去掉系统菜单得在壳里设
  `setCustomSelectionActionModeCallback`（会连评论输入框里的复制粘贴一起干掉，要单独放行）。
- **正文里没有空格的长串不会断行**，会把整页撑宽、往右滑出一片空白。CSS 里用
  `overflow-wrap: anywhere` 加 `#content { overflow-x: hidden }` 挡住，`e2e_features.mjs`
  有对应断言，样本里也专门放了一段 72 字符的校验值。
- **翻页模式**把正文排成多列：`column-width` = 内容区宽度，栏间距 = 左右内边距之和，
  `scrollLeft = 页码 × 栏宽` 翻页。块被栏边界劈开时会出现一页几乎全空。
- **Google Drive 的 resumable 上传靠响应头 `Location`**：跨域读取必须由服务器在
  `Access-Control-Expose-Headers` 里放出来。用未授权请求探到 Google 的 401 响应没有列
  `Location`；成功响应按文档应该会带，但还没在真机上验证。真机上如果报「Google 没有
  返回上传地址」，先查 CORS 暴露头，别急着改分块逻辑。`e2e_drive.mjs` 的假服务器是按
  成功响应会暴露来实现的。
- **`openPdf(data)` 会把传入的 buffer 转移给 worker**：之后再读 `data.length` 会变成 0。
  要保存或再次使用的字节必须在 `openPdf` 之前复制出来——`importPdf` 里先算 sha256、
  把原 PDF 做成 Blob，再交给 pdf.js。否则会出现指纹正常、但 `files` 表里存的是 0 字节、
  上传时报「原 PDF 是空的」。AI 复检每次从 `db.getFile` 的 Blob 新取一份 `Uint8Array`，
  不要把上一次的 buffer 复用。
- **模型接口的 CORS**：请求直接从 WebView / 浏览器发出。Anthropic 需要
  `anthropic-dangerous-direct-browser-access: true`；OpenAI 和多数兼容网关允许浏览器，
  但有些自建网关不返回 CORS 头，表现为 `network` 错。这不是代码里能绕的，换支持 CORS
  的地址或加反向代理。
- **AI Key 只在本机**：`S.settings.llm.apiKey` 和 GitHub / Drive token 一样只在
  LocalStorage；不要把它写进 `meta`、`files`、导出批注或任何云端文件。页面本身能读
  LocalStorage，所以别在书里渲染 Key，也别在日志里打出来。
- **AI 复检依赖原 PDF**：没连 Drive 时导入不会保留原 PDF，第一次复检会要求用户补选；
  如果用户拒绝，功能就停在提示上，不会去请求模型。别把 `hasSource` 当成一定有。
- `convert_cli.mjs --page` 碰到公式块会崩（公式块的 `b.en` 是 undefined），那个 CLI 只适合
  看文本块，要看公式得直接 dump 整本的 JSON。
