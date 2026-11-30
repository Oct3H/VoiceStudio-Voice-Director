#!/bin/zsh
set -eu
project_dir="${0:A:h}"
desktop_dir="$project_dir/VoiceStudio-0.5.8-M1/electron"
electron_bin="$desktop_dir/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
backend_port="${OMNIVOICE_PORT:-3900}"

if [[ ! -x "$electron_bin" || ! -f "$desktop_dir/out/main/index.js" ]]; then
  print -u2 '缺少已构建的 M1 桌面文件。请查看 README.md。'
  exit 1
fi
if ! /usr/bin/curl -fsS --max-time 3 "http://127.0.0.1:$backend_port/health" >/dev/null; then
  print -u2 "请先打开 VoiceStudio 并等待本地后端就绪，再双击此文件（端口 $backend_port）。"
  exit 1
fi

unset ELECTRON_RUN_AS_NODE ELECTRON_RENDERER_URL
export OMNIVOICE_PORT="$backend_port"
export VOICESTUDIO_SKIP_BACKEND=1
export VOICESTUDIO_DISABLE_UPDATER=1
export VOICESTUDIO_ELECTRON_PROXY_PORT=0
exec "$electron_bin" "$desktop_dir/out/main/index.js" --user-data-dir="$project_dir/.m1-desktop-profile"
