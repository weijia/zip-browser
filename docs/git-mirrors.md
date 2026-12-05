# Git 远端与镜像

本仓库同时在三个地方存在，跨主机开发时按下面的关系理解：

| 远端 | 地址 | 用途 |
| --- | --- | --- |
| `origin` | `https://github.com/weijia/zip-browser.git` | 权威仓库，GitHub 上的一切都在这里 |
| `weijia` | `https://gitee.com/weijia/zip-browser.git` | Gitee 镜像（`weijia` 帐号），配置了镜像同步 |
| `gitee` | `https://gitee.com/weijia432/zip-browser.git` | 另一帐号下的导入仓库，仅作备用拉取源 |

## 本机网络情况

- 2026-12-05 实测：`git ls-remote https://github.com/...` 曾出现 `Recv failure: Connection was reset`，但浏览器能正常打开 github.com，隔一段时间重试又恢复。判断为链路抖动，不要一次失败就认定 GitHub 不可达。
- Gitee 侧两条链路都可用：`weijia`（镜像方向）与 `weijia432`（备用）。

## 推荐的同步顺序

1. 开工前：`git fetch origin && git pull --rebase`；若 GitHub 不通，改 `git fetch weijia && git rebase weijia/main`。
2. 提交后：先 `git push origin main`；GitHub 不通时 `git push weijia main`，由 Gitee 侧镜像同步回 GitHub。
3. 两边都推成功后，用 `git ls-remote --heads origin` 与 `git rev-parse HEAD` 对比确认头一致，不要假设同步成功。

## 注意

- 两个 Gitee 仓库的凭据不同：`weijia` 用 `C:\codes\info.md` 里的口令，`weijia432` 用另一套。已直接写在各自 remote URL 里，正常 push 不需要交互登录。
- 若 Gitee 侧配置了双向镜像，避免同一时间在 GitHub 与 Gitee 各推一次，两次推送间隔尽量大于 30 分钟，否则有互相覆盖的风险。