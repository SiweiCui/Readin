#!/bin/bash
# 出一个版本。
#
#   ./build_apk.sh                          release，版本号取自 android/app/build.gradle
#   PDF=/path/to/book.pdf ./build_apk.sh    端到端换成你自己那本书
#   ./build_apk.sh --debug                  调试包（产物还是根目录的 Readin-debug.apk）
#
# 发新版本：改 android/app/build.gradle 里的 versionCode / versionName，再跑这个脚本。
# 产物按版本号归档在 android/app/build/outputs/apk/release/，旧版本留着，装坏了能回退。
#
# 签名用 android/.signing/debug.keystore（不入库）。换 key 之后手机上已有的 Readin
# 只能卸载重装，书架和批注会跟着没——所以脚本每次都会核对新包和上一版是不是同一个证书。
#
# （仓库在网络盘上，aapt2 读 .flat 会失败，所以构建必须在本地盘做）
set -e
cd "$(dirname "$0")"
ROOT=$(pwd)
WORK=${WORK:-/tmp/readin-android}
GRADLE=${GRADLE:-/opt/gradle-8.11.1/bin/gradle}
SDK=${ANDROID_HOME:-/opt/android-sdk}
APKSIGNER=$(ls "$SDK"/build-tools/*/apksigner 2>/dev/null | tail -1 || true)

VARIANT=release
[ "$1" = "--debug" ] && VARIANT=debug
TASK=assembleRelease
[ "$VARIANT" = debug ] && TASK=assembleDebug

VERSION_NAME=$(sed -n "s/^ *versionName '\(.*\)'.*/\1/p" android/app/build.gradle)
VERSION_CODE=$(sed -n "s/^ *versionCode \([0-9]*\).*/\1/p" android/app/build.gradle)
[ -n "$VERSION_NAME" ] || { echo "读不到 versionName，检查 android/app/build.gradle" >&2; exit 1; }

# ---------------------------------------------------------------- 1. Web 包
./build_web.sh

# ---------------------------------------------------------------- 2. 端到端
# 这些脚本自己不会以非零退出，所以这里看输出：出现 FAIL、页面报错就算不过。
run() {
  local name=$1; shift
  local out
  if ! out=$(node "$@" 2>&1); then
    echo "$out"; echo "✗ $name 运行失败" >&2; return 1
  fi
  echo "$out" | sed 's/^/  /'
  if echo "$out" | grep -q 'FAIL'; then echo "✗ $name 有失败项" >&2; return 1; fi
  if echo "$out" | grep -q 'errors: ' && ! echo "$out" | grep -q 'errors: none'; then
    echo "✗ $name 页面报错" >&2; return 1
  fi
  echo "✓ $name"
}

# 样本 PDF 入库在 tools/fixtures/，构建时不会重新生成（Chromium 每次打印出来的字节都不一样）；
# 端到端默认跑自带的双语样本，想拿真书过一遍就 PDF=/path/to/book.pdf ./build_apk.sh
for f in dual.compare.pdf mono-zh.pdf mono-en.pdf code.pdf; do
  [ -f "tools/fixtures/$f" ] || { echo "✗ 缺 tools/fixtures/$f：跑 node tools/make_fixtures.mjs 生成后一起提交" >&2; exit 1; }
done
[ -f tools/fixtures/scan.ocr.pdf ] || { echo "✗ 缺 tools/fixtures/scan.ocr.pdf：跑 node tools/make_scan_fixture.mjs 生成后一起提交" >&2; exit 1; }
PDF=${PDF:-tools/fixtures/dual.compare.pdf}

echo "== 端到端（PDF=$PDF）=="
run e2e_android  tools/e2e_android.mjs  "$PDF"
run e2e_desktop  tools/e2e_desktop.mjs  "$PDF"
run e2e_features tools/e2e_features.mjs "$PDF"
run e2e_notes    tools/e2e_notes.mjs    "$PDF"
run e2e_notesio  tools/e2e_notesio.mjs  "$PDF"
run test_plansync tools/test_plansync.mjs
run e2e_sync     tools/e2e_sync.mjs     "$PDF"
run e2e_drive    tools/e2e_drive.mjs    "$PDF"
run e2e_github_books tools/e2e_github_books.mjs "$PDF"
run e2e_progress tools/e2e_progress.mjs "$PDF"
run e2e_mono     tools/e2e_mono.mjs
run e2e_scan     tools/e2e_scan.mjs
run e2e_code     tools/e2e_code.mjs
run e2e_ai       tools/e2e_ai.mjs

# 方框检查不打 OK/FAIL，单独看扫描结果里的私用区字符和替换字符数
out=$(node tools/chk_boxes.mjs "$PDF" 2>&1) || { echo "$out"; echo "✗ chk_boxes 运行失败" >&2; exit 1; }
echo "$out" | sed 's/^/  /'
if echo "$out" | grep -qE '"(pua|repl)": *[1-9]'; then
  echo "✗ chk_boxes：渲染结果里有方框字符" >&2; exit 1
fi
echo "✓ chk_boxes"

run e2e_dbupgrade tools/e2e_dbupgrade.mjs

# ---------------------------------------------------------------- 3. 构建
rm -rf "$WORK"
mkdir -p "$WORK"
tar -C android -cf - --exclude=build --exclude=.gradle . | tar -C "$WORK" -xf -
( cd "$WORK" && "$GRADLE" "$TASK" --console=plain )

if [ "$VARIANT" = debug ]; then
  cp "$WORK/app/build/outputs/apk/debug/app-debug.apk" "$ROOT/Readin-debug.apk"
  ls -l "$ROOT/Readin-debug.apk"
  exit 0
fi

# ---------------------------------------------------------------- 4. 归档
OUT=android/app/build/outputs/apk/release
NAME=readin-$VERSION_NAME
mkdir -p "$OUT"
cp "$WORK/app/build/outputs/apk/release/app-release.apk" "$OUT/$NAME.apk"
# R8 开着的话混淆映射也按版本留一份（现在没开，这个目录不会有）
if [ -d "$WORK/app/build/outputs/mapping/release" ]; then
  mkdir -p "$OUT/mapping/$VERSION_NAME"
  cp -r "$WORK/app/build/outputs/mapping/release/." "$OUT/mapping/$VERSION_NAME/"
fi

# 电脑端：同一版打成 zip，解开就是 web/，起个静态服务器就能用
ZIP=readin-web-$VERSION_NAME.zip
rm -f "$ZIP"
zip -qr "$ZIP" web -x 'web/vendor/*.map'

# ---------------------------------------------------------------- 5. 自检
echo "== 自检 =="
LIST=$(unzip -l "$OUT/$NAME.apk")
echo "assets/web 里的文件: $(echo "$LIST" | grep -c 'assets/web/')" \
     "（cmaps $(echo "$LIST" | grep -c 'assets/web/vendor/cmaps/')，" \
     "字体 $(echo "$LIST" | grep -c 'assets/web/vendor/standard_fonts/')）"
unzip -l "$ZIP" | grep -q 'web/vendor/pdf.worker.js' || { echo "✗ $ZIP 里没有 pdf.worker.js" >&2; exit 1; }
unzip -l "$ZIP" | grep -q 'web/vendor/cmaps/GB-H.bcmap' || { echo "✗ $ZIP 里没有 cmaps" >&2; exit 1; }
echo "$ZIP 里的文件: $(unzip -l "$ZIP" | tail -1 | awk '{print $2}') 个"

if [ -n "$APKSIGNER" ]; then
  "$APKSIGNER" verify "$OUT/$NAME.apk" || { echo "✗ 签名校验没过" >&2; exit 1; }
  CERT=$("$APKSIGNER" verify --print-certs "$OUT/$NAME.apk" | sed -n 's/.*SHA-256 digest: //p' | head -1)
  echo "签名证书 SHA-256: $CERT"
  PREV=$(ls -1t "$OUT"/readin-*.apk 2>/dev/null | grep -v "/$NAME.apk" | head -1 || true)
  if [ -n "$PREV" ]; then
    PCERT=$("$APKSIGNER" verify --print-certs "$PREV" | sed -n 's/.*SHA-256 digest: //p' | head -1)
    if [ "$CERT" != "$PCERT" ]; then
      echo "✗ 签名和上一版（$(basename "$PREV")）不一样：手机上得先卸载再装，书架和批注会丢" >&2
      exit 1
    fi
    echo "✓ 和上一版（$(basename "$PREV")）同签名，可以直接覆盖安装"
  fi
fi

echo
echo "== $NAME =="
echo "  版本    $VERSION_NAME（versionCode $VERSION_CODE）"
echo "  安装包  $ROOT/$OUT/$NAME.apk"
echo "  大小    $(ls -lh "$OUT/$NAME.apk" | awk '{print $5}')"
echo "  装法    传到手机后点开；装过旧版的话直接覆盖，不用卸载。"
echo "  电脑端  $ROOT/$ZIP"
echo "          解开后 cd web && python3 -m http.server 8000"
