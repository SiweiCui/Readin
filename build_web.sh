#!/bin/bash
# 打包 Web 端并放进安卓 assets。
# web/vendor/ 和 android/app/src/main/assets/web/ 都是产物，不进 git，所以克隆下来要先跑这个脚本。
set -e
cd "$(dirname "$0")"

if [ ! -d tools/node_modules/pdfjs-dist ]; then
  echo "先装依赖：cd tools && npm install" >&2
  exit 1
fi

# 老一点的 WebView 缺这两个 API，pdf.js v4 会用到，先补上
POLY="if(!Promise.withResolvers){Promise.withResolvers=function(){var a,b;var p=new Promise(function(c,d){a=c;b=d});return{promise:p,resolve:a,reject:b}}}if(typeof AbortSignal!=='undefined'&&!AbortSignal.any){AbortSignal.any=function(s){var c=new AbortController(),f=function(){var x=s.find(function(y){return y.aborted});c.abort(x&&x.reason)};s.forEach(function(y){if(y.aborted)f();else y.addEventListener('abort',f,{once:true})});return c.signal}}"

mkdir -p web/vendor
NODE_PATH=tools/node_modules npx --prefix tools esbuild web/js/app.js \
  --bundle --format=iife --minify --target=es2019 --banner:js="$POLY" \
  --outfile=web/vendor/app.js
NODE_PATH=tools/node_modules npx --prefix tools esbuild tools/node_modules/pdfjs-dist/build/pdf.worker.mjs \
  --bundle --format=iife --minify --target=es2019 --banner:js="$POLY" \
  --outfile=web/vendor/pdf.worker.js

# pdf.js 的 CMap 和标准字体：直接从依赖包里拷过来（169 个 bcmap + 16 个字体）
rm -rf web/vendor/cmaps web/vendor/standard_fonts
cp -r tools/node_modules/pdfjs-dist/cmaps web/vendor/cmaps
cp -r tools/node_modules/pdfjs-dist/standard_fonts web/vendor/standard_fonts

# KaTeX 的样式和字体：JS 由 esbuild 打进 vendor/app.js，CSS 和字体单独拷，
# katex.min.css 里的 fonts/... 会相对 vendor/katex/ 解析
rm -rf web/vendor/katex
mkdir -p web/vendor/katex
cp tools/node_modules/katex/dist/katex.min.css web/vendor/katex/katex.min.css
cp -r tools/node_modules/katex/dist/fonts web/vendor/katex/fonts

DEST=android/app/src/main/assets/web
rm -rf "$DEST"
mkdir -p "$DEST"
cp web/index.html "$DEST/"
cp -r web/css "$DEST/"
cp -r web/vendor "$DEST/"
rm -f "$DEST"/vendor/*.map
du -sh --apparent-size "$DEST"
