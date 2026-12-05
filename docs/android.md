# 在 Android 手机上运行 zip-browser

更新时间：2026-12-05
适用代码：`C:\codes\nodejs\zip-browser`

## 1. 方案

zip-browser 是一个 Node 服务 + 静态前端。手机上不重新做 App，直接让**同一份代码以 POSIX 模式**在 Termux 里跑起来：

| 层 | Windows（原有） | Android / Termux（本次新增） |
| --- | --- | --- |
| 路径风格 | 盘符 `C:\…` | 绝对路径 `/storage/emulated/0/…` |
| 磁盘枚举 | `A:`–`Z:` 驱动器 | `ZIP_BROWSER_ROOTS` 里的存储根（内部存储、/sdcard、家目录） |
| 前端 | `pathStyle: windows` + `drivesMode: drives` | `pathStyle: posix` + `drivesMode: mounts` |
| 资源管理器 / 回收站 | 支持 | 关闭（服务端 501，界面上不显示） |
| 缩略图 | sharp（原生 libvips） | sharp 改为可选依赖，装不上时显示占位图 |
| 安装到桌面 | — | `manifest.webmanifest`，Chrome「添加到主屏幕」全屏打开 |

前端本来就是宿主无关的（`web/host.js` 用 `window.ZB_HOST` 决定路径风格），这次把服务端补齐到同一套约定。

## 2. 前置条件

- Android 7.0 及以上，安装 [Termux](https://f-droid.org/packages/com.termux/)（用 F-Droid 版，Play 商店版已停更）。
- 手机剩余空间 ≥ 200 MB（依赖体积，不含被浏览的文件）。
- 不需要 root；Android 10+ 的「分区存储」限制下，`/storage/emulated/0` 通常可读，`/Android/data` 不可读。

## 3. 安装

```sh
# 1) 装 Node 并授权共享存储（会弹系统授权框，点允许）
pkg update -y
pkg install -y nodejs-lts git
termux-setup-storage

# 2) 取代码（仓库已在手机上的话跳过）
git clone https://github.com/weijia/zip-browser.git ~/zip-browser
cd ~/zip-browser

# 3) 装依赖（sharp 是可选依赖，装不上会自动跳过）
npm install --omit=dev
```

也可以用仓库里的脚本一次做完：

```sh
sh scripts/android/termux-setup.sh
```

## 4. 启动

```sh
sh scripts/android/start.sh
```

默认 `127.0.0.1:4173`，只会被手机自己访问。然后在手机浏览器打开 `http://127.0.0.1:4173`。

想让同一局域网内的电脑也能用（例如把手机当随身文件服务器）：

```sh
ZIP_BROWSER_HOST=0.0.0.0 ZIP_BROWSER_ACCESS_CODE=你的密码 sh scripts/android/start.sh
```

然后电脑访问 `http://<手机IP>:4173`，用户名随便填、密码填访问码。

## 5. 添加到桌面（PWA）

Chrome 打开 `http://127.0.0.1:4173` → 右上角「⋮」→「添加到主屏幕」。
`http://127.0.0.1` 属于安全上下文，可以直接以 standalone 模式（无地址栏）打开。

> 说明：为了不干扰现有的版本检查逻辑，本次只加 manifest，没有注册 Service Worker，因此是「快捷方式式安装」而不是离线 PWA。

## 6. 可配置项

| 环境变量 | 默认 | 作用 |
| --- | --- | --- |
| `PORT` | `4173` | 监听端口 |
| `ZIP_BROWSER_HOST` | `127.0.0.1` | 监听地址；`0.0.0.0` 才允许局域网访问 |
| `ZIP_BROWSER_ACCESS_CODE` | 空 | HTTP Basic 密码；对外监听时务必设置 |
| `ZIP_BROWSER_ROOTS` | `/storage/emulated/0:/sdcard:/storage:/tmp:$HOME` | 允许浏览的存储根，冒号分隔；不在根内的路径一律 403 |

## 7. 已知限制

- **只能读已授权的目录**：Android 10+ 上 `/Android/data`、`/data` 不可读，属系统限制；需要 root 时才能看到。
- **回收站不可用**：删除按钮在 POSIX 模式下隐藏（`features.remove=false`），需要清理文件请用手机自带文件管理器，或后续单独实现 XDG Trash。
- **缩略图**：未装 sharp 时图片显示占位图，点开原图不受影响。想启用可尝试 `npm i sharp`，装不上就保持可选。
- **7z/rar 引擎**：解压 rar/7z 需要系统里有 `7z` 可执行文件；Termux 里 `pkg install p7zip` 后可用，未装时只有 zip 可浏览。
- **后台被杀**：Android 会冻结 Termux 后台进程，脚本已尝试 `termux-wake-lock`；长期运行建议在 Termux 通知里选「Acquire wakelock」。

## 8. 验证记录

见 `docs/test-reports/android-posix-2026-12-05.md`。