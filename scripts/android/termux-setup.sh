#!/data/data/com.termux/files/usr/bin/sh
# Android / Termux 一次性准备：装 Node，授权共享存储。
# 用法（在 Termux 里）：
#   sh scripts/android/termux-setup.sh
set -e

echo "== 1/3 安装 Node.js 与 git =="
pkg update -y
pkg install -y nodejs-lts git

echo "== 2/3 授权共享存储（会弹系统对话框，请点允许） =="
termux-setup-storage || true

echo "== 3/3 安装依赖（sharp 为可选依赖，装不上不影响主流程） =="
cd "$(dirname "$0")/../.." || exit 1
npm install --omit=dev || npm install

echo
echo "准备完成："
echo "  node -v   → $(node -v)"
echo "  启动：sh scripts/android/start.sh"
echo "  然后用手机浏览器打开 http://127.0.0.1:4173"