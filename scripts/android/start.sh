#!/data/data/com.termux/files/usr/bin/sh
# Android / Termux 启动脚本。
#   sh scripts/android/start.sh            # 只监听本机，手机浏览器访问 127.0.0.1
#   ZIP_BROWSER_HOST=0.0.0.0 \
#   ZIP_BROWSER_ACCESS_CODE=你的密码 sh scripts/android/start.sh   # 同一局域网内的电脑也能访问
set -e

cd "$(dirname "$0")/../.." || exit 1

# 手机切后台容易被系统冻结，有 wake-lock 就先锁住（没有也不影响启动）。
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true

# 默认只读共享存储的几个根；平台层还会用 ZIP_BROWSER_ROOTS 做前缀校验。
DEFAULT_ROOTS="$HOME/storage/shared:/storage/emulated/0:/sdcard:/storage:$HOME"

export PORT="${PORT:-4173}"
export ZIP_BROWSER_HOST="${ZIP_BROWSER_HOST:-127.0.0.1}"
export ZIP_BROWSER_ROOTS="${ZIP_BROWSER_ROOTS:-$DEFAULT_ROOTS}"

echo "zip-browser 启动中"
echo "  监听：$ZIP_BROWSER_HOST:$PORT"
echo "  存储根：$ZIP_BROWSER_ROOTS"
echo "  手机浏览器打开：http://127.0.0.1:$PORT"
echo

exec node server/index.js