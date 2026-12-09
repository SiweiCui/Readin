#!/bin/bash
# 一键出 APK：打 Web 包 → 同步源码到本地盘 → Gradle 构建 → 把 APK 拷回来
# （仓库在网络盘上，aapt2 读 .flat 会失败，所以构建必须在本地盘做）
set -e
cd "$(dirname "$0")"
ROOT=$(pwd)
WORK=${WORK:-/tmp/readin-android}
GRADLE=${GRADLE:-/opt/gradle-8.11.1/bin/gradle}

./build_web.sh

rm -rf "$WORK"
mkdir -p "$WORK"
tar -C android -cf - --exclude=build --exclude=.gradle . | tar -C "$WORK" -xf -

( cd "$WORK" && "$GRADLE" assembleDebug --console=plain )

cp "$WORK/app/build/outputs/apk/debug/app-debug.apk" "$ROOT/Readin-debug.apk"
ls -l "$ROOT/Readin-debug.apk"
