# Readin

把 pdf2zh / BabelDOC 生成的「双语对照」PDF 变成手机上能像电子书一样读的 App。
导入的 PDF 会在手机上本地解析，不上传任何服务器。

## 装

`Readin-debug.apk` 直接装到安卓手机上（需要允许「安装未知来源应用」）。

安装包和 `readin-web.zip` 都不进 git，要么自己 `./build_apk.sh` 打一个，要么从 Releases 下载。

## 在电脑上试

`web/` 是纯静态页面，但 `web/vendor/`（打包好的 app.js、pdf.js 的 worker、CMap、标准字体）是构建产物、
不进 git，所以克隆下来要先装依赖、打包一次（`build_apk.sh` 里会自动跑这一步）：

```bash
cd tools && npm install && cd ..
./build_web.sh

cd web
python3 -m http.server 8000     # 或 npx serve .
```

不能直接双击 `index.html`，Worker 和 IndexedDB 都要 http。

浏览器打开 <http://localhost:8000>，点「导入 PDF」选文件。电脑上会自动收窄成居中的阅读栏，
方向键 / 空格 / PageUp / PageDown 翻页，图片查看器支持滚轮缩放和鼠标拖动。

## 用

1. 打开 App → 「导入 PDF」→ 选一个 `xxx.compare.pdf`（也可以在文件管理器里用「打开方式」选 Readin）
2. 等转换（126 页的书在电脑上约 25 秒，手机上更慢），有进度条，可以取消
3. 之后就像电子书一样读：目录、进度、字号、行距、字体、主题（浅色/深色）、双语/只中文/只英文
4. 点图片可以放大看，双指缩放；中文模式下点一下某段可以临时「偷看」原文

### 翻页模式

设置里「翻页」选 **翻页**，正文会排成「一栏一页」，底部显示页码（`12 / 430`）。

- 手机：点屏幕右侧 30% 翻下一页，左侧 30% 翻上一页，或者左右滑
- 电脑：方向键 / 空格 / PageUp / PageDown / Home / End
- 目录跳转、进度条、偷看原文、图片放大都照常能用；切回「滚动」会回到原来的位置

图片、表格、公式、标题不会被拦腰截断（一页放不下时整块挪到下一页）。

### 单语书（纯中文 / 纯英文）

没有对照页的普通 PDF 也能导入：解析器会按中英字符数判断这本书是中文还是英文，
自动把全文当成对应语言，隐藏「显示」那一行并提示「这本书是单语（中文），没有对照版」。
图注、图片同样按这一门语言走。

### 高亮与评论

长按（或用鼠标拖选）正文里的一段文字，会弹出工具条：四个颜色点直接高亮，「评论」先高亮再写想法。

- 一次只能高亮同一段里的文字（跨段会提示）
- 点高亮 → 弹出气泡：换颜色、写/改评论、删除
- 评论显示在段落下面；设置里「评论」选 **隐藏** 就只留高亮、评论整块不显示
- 右上角 ☰ 抽屉里多了「批注」一栏，列出全部高亮和评论，点一条跳过去并闪一下
- 高亮和评论存在手机本地（IndexedDB），滚动模式和翻页模式都能用，关掉重开还在

### 公式

单独成行、上下留白的公式会被识别成一个「公式块」，按原 PDF 的位置裁剪成 4 倍分辨率的图居中显示，
点一下可以放大（深色模式下自动反色，纸色模式下自动偏黄）。
判定依据是数学符号密度、数学字体名（CM / STIX / Euclid / Symbol 等）以及上下留白。

行内公式（夹在句子里的）仍然是普通文字，不会被拆出来。
纯 ASCII 写成的公式（如 `F = m x a`）只有在独立成行时才识别，靠的是「上下留白 + 含等号」这条规则，
所以排版紧凑的 ASCII 公式会漏掉。字体里没有 ToUnicode 表、抽不出文字的片段会整块当图片显示。

## 目录结构

```
web/            前端（纯静态，浏览器里也能直接跑）
  js/convert.js 解析器：从 PDF 的文字层和操作符流里重建段落、章节、图表
  js/pdfview.js pdf.js 封装 + 局部裁剪渲染
  js/app.js     书架 / 阅读器 / 设置
  js/db.js      IndexedDB（书、正文、图片）
android/        安卓壳：一个 WebView + 本地资源服务器（无第三方依赖）
tools/          转换器的命令行与端到端测试
```

## 重新构建

```bash
cd tools && npm install && cd ..   # 第一次要装依赖（esbuild / pdfjs-dist / playwright-core）
./build_web.sh     # 生成 web/vendor/，并同步到 android/app/src/main/assets/web/
./build_apk.sh     # 打 APK（需要 Android SDK + Gradle 8.11）
```

产物（`web/vendor/`、`android/app/src/main/assets/web/`、`*.apk`、`readin-web.zip`）都在 `.gitignore` 里。

`build_apk.sh` 默认把工程拷到 `/tmp/readin-android` 再构建：仓库在网络盘上时 aapt2 读不了 `.flat`。
需要改路径就设 `WORK=...`；Gradle 不在 `/opt/gradle-8.11.1` 就设 `GRADLE=...`。

## 验证

```bash
node tools/e2e_android.mjs <pdf>   # 模拟安卓壳的完整流程（无头 Chromium）
node tools/e2e_desktop.mjs <pdf>   # 电脑端流程：文件选择器 + 键盘翻页 + 滚轮缩放
node tools/e2e.mjs <pdf>           # 浏览器里的完整流程 + 截图
node tools/e2e_features.mjs <pdf>  # 翻页模式 / 单语书 / 公式块
node tools/e2e_notes.mjs <pdf>     # 高亮 / 评论 / 隐藏评论 / 批注列表 / 重开保持
node tools/chk_boxes.mjs <pdf>     # 扫描渲染后的正文里有没有私用区 / 替换字符（乱码方框）
node tools/e2e_dbupgrade.mjs     # 老版本（v1）数据库升级到 v2，书不丢、批注表补上
node tools/convert_cli.mjs <pdf>   # 只跑解析器，看统计数字
```

## 已知的坑

- 13/581 段英文没配到译文（中文版把它并进相邻段落了），双语模式下只显示英文。
- 转换后的正文只存在手机本地，卸载 App 会丢；重新导入即可。
- 还没做「查看原页」兜底。
- 公式是裁剪出来的图，不能复制、不能改字号；行内公式不处理（见上）。
- 列表项靠文本层里的项目符号或图形层里的小圆点识别；整段缩进但没有符号的列表仍会连成一整段。
- 批注记的是「第几块的第几个字」，删掉这本书批注会一起删；把同一本 PDF 重新导入会得到新的书 ID，
  之前的批注不会跟过来。还没有做导出。
