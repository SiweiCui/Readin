# Readin

Readin 是一个面向移动端的本地 PDF 阅读器。它可以将 [pdf2zh](https://github.com/Byaidu/PDFMathTranslate) 或 [BabelDOC](https://github.com/funstory-ai/BabelDOC) 生成的双语对照 PDF 转换为适合手机阅读的电子书界面，也支持普通单语 PDF。PDF 解析和阅读数据均在本地完成，文件不会上传到服务器。

## 功能

- 自动解析 PDF 的段落、章节、图片、表格和公式
- 支持带 OCR 文字层的影印版 PDF：正文可选中，插图、表格和公式从原扫描页裁出
- 支持双语、仅中文和仅英文显示
- 支持滚动阅读和分页阅读
- 提供目录跳转、阅读进度、字号、字体、行距和主题设置
- 图片查看器支持放大和拖动
- 支持文本高亮与评论，并提供批注列表
- 支持 Android 应用和桌面浏览器
- 使用 IndexedDB 在设备本地保存书籍、阅读进度和批注

## 安装 Android 应用

从 [Releases](https://github.com/SiweiCui/Readin/releases) 下载 `Readin-debug.apk`，在 Android 手机上安装。首次安装时，系统可能需要允许当前文件管理器安装未知来源的应用。

打开应用后，点击「导入 PDF」选择文件。双语 PDF 建议使用文件名包含 `.compare.pdf` 的转换结果，也可以在文件管理器中选择 Readin 作为打开方式。

## 在浏览器中运行

浏览器版本是纯静态页面。先安装依赖并生成前端资源：

```bash
cd tools
npm install
cd ..
./build_web.sh
```

然后启动本地 HTTP 服务：

```bash
cd web
python3 -m http.server 8000
```

打开 <http://localhost:8000>，点击「导入 PDF」选择文件。浏览器版本需要通过 HTTP 服务访问，直接双击 `index.html` 无法正常加载 PDF worker 和 IndexedDB。

## 阅读功能

分页模式会将正文排版为一栏一页，并显示当前页码。手机端可以点击屏幕左右两侧或左右滑动，桌面端可以使用方向键、空格、PageUp、PageDown、Home 和 End。滚动模式适合连续阅读，图片可以使用滚轮缩放并拖动查看。

长按正文，或在桌面端拖选文字，即可使用颜色高亮或添加评论。点击已有高亮可以修改颜色、编辑评论或删除批注。批注保存在设备本地，重新打开应用后仍然可用。

对于没有双语对照页的普通 PDF，Readin 会根据文字内容判断主要语言，并将全文作为中文或英文显示。

影印版 PDF 只要是「整页扫描图 + OCR 文字层」的形式，也按普通文字书解析：正文仍可选中和高亮，插图和表格会从原扫描页上裁剪显示。没有文字层的扫描页会以整页图片的形式保留，不会被跳过。

## 从源码构建

### 构建 Web 资源

```bash
cd tools
npm install
cd ..
./build_web.sh
```

该命令会生成 `web/vendor/`，并将前端资源同步到 Android 工程的 assets 目录。

### 构建 APK

需要 Android SDK 和 Gradle 8.11：

```bash
./build_apk.sh
```

脚本默认将 Android 工程复制到 `/tmp/readin-android` 后构建。可以通过环境变量指定构建目录和 Gradle 路径：

```bash
WORK=/path/to/work GRADLE=/path/to/gradle ./build_apk.sh
```

构建完成后，APK 位于仓库根目录的 `Readin-debug.apk`。

## 项目结构

```text
web/
  js/convert.js   PDF 解析器
  js/pdfview.js   pdf.js 封装与局部渲染
  js/app.js       书架、阅读器和设置
  js/db.js        IndexedDB 数据存储
android/          Android WebView 外壳和本地资源服务器
tools/            构建依赖、命令行工具和端到端测试
```

`web/vendor/`、`android/app/src/main/assets/web/`、APK 和 `readin-web.zip` 均为构建产物，不纳入 Git。执行 `./build_web.sh` 或 `./build_apk.sh` 会自动生成所需资源。

## 验证

```bash
node tools/convert_cli.mjs <pdf>
node tools/e2e_android.mjs <pdf>
node tools/e2e_desktop.mjs <pdf>
node tools/e2e_features.mjs <pdf>
node tools/e2e_notes.mjs <pdf>
node tools/chk_boxes.mjs <pdf>
node tools/e2e_scan.mjs
node tools/e2e_dbupgrade.mjs
```
