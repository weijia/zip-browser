# Git 远端与镜像

本仓库同时在三个地方存在，跨主机开发时按下面的关系理解：

| 远端 | 地址 | 用途 |
| --- | --- | --- |
| `origin` | `https://github.com/weijia/zip-browser.git` | 权威仓库，GitHub 上的一切都在这里 |
| `weijia` | `https://gitee.com/weijia/zip-browser.git` | Gitee 镜像（`weijia` 帐号），配置了镜像同步 |
| `gitee` | `https://gitee.com/weijia432/zip-browser.git` | 另一帐号下的导入仓库，仅作备用拉取源 |

## 本机网络情况

- 2026-12-05 实测：`git ls-remote https://github.com/...` 曾出现 `Recv failure: Connection was reset`，但浏览器能正常打开 github.com，隔一段时间重试又恢复。判断为链路抖动，不要一次失败就认定 GitHub 不可达。
- 2026-12-06 实测（当天两次推不上）：先是 `Connection timed out after 300009 ms`，复测变成 `Failed to connect to github.com port 443`，第三次 `Recv failure: Connection was reset`。
  当时 `weijia432` 备用仓已落后 42 个提交（`main = 9ac3624`），直接 `git push https://gitee.com/weijia432/zip-browser.git HEAD:main`
  成功（`9ac3624..9db60d7`）；约 3 分钟后再推 `origin` 就通了（`b3ae4b0..9db60d7`），两个远端头一致。
  结论：**GitHub 断的时候不必等**，先落到备用仓，再回头补推 origin 并用 `ls-remote` 校验；别只用一次失败就宣布封网。
- 2026-12-07 实测：GitHub 又是全程不通（`fetch` → `Recv failure`，`push` → `Failed to connect to github.com port 443`，21 s 超时，两个提交间隔 45 s 复测仍不通）。
  当天两个提交（`0feef9b` 副本对账、`0ccab57` 目录不存在/权限分开判）都先落到 `weijia432`（`9db60d7..0ccab57`），
  GitHub 侧等链路恢复后补推（实测几分钟后再试就通了，`ca2ae6f..6ec2bc5` 一推即过，两端头一致）。
  备用仓不是「临时凑合」——它是当天唯一能对外发布的那一份，推完记得回头补 origin。
- 同日稍晚（`6eb40cb`、`ba37775`、`37be0c5` 三个提交）：GitHub 仍不通，`fetch` / `ls-remote` 都是 `Recv failure: Connection was reset`，
  三次提交全部落 `weijia432`（`0ccab57..6eb40cb..ba37775..37be0c5`），本地头 = 备用仓头，GitHub 停在 `6eb40cb`。
  这一轮断得更久（>1 小时，多次复测不变），说明「先落备用仓」是常态路径而不是应急。
- 同日更晚（archive 合并 `01f4537`）：`git push origin` 连续两次 `Recv failure: Connection was reset`，
  `ls-remote origin` 报 443 二十秒连不上；合并提交改推 `weijia` 镜像（`9f9011f..01f4537`）成功，GitHub 侧等镜像同步或链路恢复后补验。
- Gitee 侧两条链路都可用：`weijia`（镜像方向）与 `weijia432`（备用）。

## 推荐的同步顺序

1. 开工前：`git fetch origin && git pull --rebase`；若 GitHub 不通，改 `git fetch weijia && git rebase weijia/main`。
2. 提交后：先 `git push origin main`；GitHub 不通时 `git push weijia main`，由 Gitee 侧镜像同步回 GitHub。
3. 两边都推成功后，用 `git ls-remote --heads origin` 与 `git rev-parse HEAD` 对比确认头一致，不要假设同步成功。

## 注意

- 两个 Gitee 仓库的凭据不同：`weijia` 用 `C:\codes\info.md` 里的口令，`weijia432` 用另一套。已直接写在各自 remote URL 里，正常 push 不需要交互登录。
- 若 Gitee 侧配置了双向镜像，避免同一时间在 GitHub 与 Gitee 各推一次，两次推送间隔尽量大于 30 分钟，否则有互相覆盖的风险。