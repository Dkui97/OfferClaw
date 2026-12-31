# OfferClaw 构建与发布流程

本文档说明 OfferClaw 桌面端从本地开发、构建打包，到通过 GitHub Actions 自动发布 Release 的完整流程，以及版本号与 tag 的约定。

- 应用名（打包产物）：`OfferClaw`
- 应用包名：`offerclaw-desktop`
- 应用 ID：`com.offerclaw.desktop`
- 版本号来源：`desktop-app/package.json` 的 `version`
- CI 配置文件：`.github/workflows/build.yml`

---

## 1. 环境要求

| 项目 | 要求 |
|---|---|
| Node.js | >= 20（CI 使用 Node 22） |
| npm | >= 10 |
| 操作系统 | Windows 10/11 用于本地打 Windows 包；macOS/Linux 包由 CI 构建 |

安装依赖（首次或依赖变更后）：

```bash
cd desktop-app
npm ci
# 国内网络 npm install 慢时可用：
# npm ci --registry=https://registry.npmmirror.com
```

---

## 2. 常用本地命令

以下命令均在 `desktop-app` 目录执行：

| 命令 | 说明 |
|---|---|
| `npm run dev` | 启动 Vite 开发服务器（前端热更新） |
| `npm run dev:electron` | 构建前端后以开发模式启动桌面应用 |
| `npm run build` | `tsc -b && vite build`，产物输出到 `dist/` |
| `npm run typecheck` | TypeScript 类型检查 |
| `npm run lint` | ESLint 检查 `src` / `electron` / `scripts` |
| `npm run verify` | `typecheck` + `lint` + `build`（日常提交前必跑） |
| `npm run verify:all` | `typecheck` + `lint` + 全量回归测试 + `build`（发版前建议） |
| `npm run test:all` | 运行全部 Node 回归脚本 |
| `npm run package` | 构建并打 Windows 包（NSIS 安装包 + 便携版），输出到 `release/` |
| `npm run package:portable` | 仅打 Windows 便携版 |
| `npm run package:dir` | 仅生成未封装目录（`release/win-unpacked/`，调试用） |
| `npm run package:mac` | 在 macOS 上打 dmg + zip |
| `npm run package:linux` | 在 Linux 上打 AppImage + deb |

Windows 产物命名（由 `productName` 模板生成，位于 `desktop-app/release/`）：

- `OfferClaw-<version>-x64.exe`（NSIS 安装版）
- `OfferClaw-<version>-x64.exe.blockmap`
- `OfferClaw-<version>-portable.exe`（便携版）

macOS 产物：`OfferClaw-<version>-arm64.dmg` / `-x64.dmg` 及对应 `.zip`。
Linux 产物：`OfferClaw-<version>-x86_64.AppImage`、`OfferClaw-<version>-amd64.deb`。

---

## 3. 图标与打包元数据

| 文件 | 用途 |
|---|---|
| `desktop-app/resources/icon.ico` | Windows exe / 窗口 / 托盘图标（ICO 内含 16–256 多尺寸），打包时由 `build/after-pack-win-icon.js` 经 rcedit 注入 |
| `desktop-app/resources/icon.png` | 512×512，macOS / Linux 打包图标 |
| `desktop-app/src/assets/offerclaw-icon.png` | 128×128，标题栏图标（`TitleBar.tsx` 引用） |

说明：

- Windows 在 `package.json` 中设置了 `win.signAndEditExecutable: false`，改由 `afterPack` 钩子 `build/after-pack-win-icon.js` 用 `rcedit` 写图标和版本信息（`ProductName` / `FileDescription` / 版权等）。
- `rcedit` 找不到时默认降级跳过（不影响打包，但 exe 会回退 Electron 默认图标）；需要强制严格模式可设置环境变量 `BOSSCLAW_REQUIRE_ICON=1`，或通过 `RCEDIT_EXE` 指定路径。
- `resources/` 会整体随应用打进安装包（`build.files` 包含 `resources/**/*`），不要往里面放无关的大文件。

macOS 无签名构建说明：CI 使用 ad-hoc 签名并关闭 hardened runtime；产物未公证，首次打开需右键「打开」或执行 `xattr -dr com.apple.quarantine`。macOS 也可在解压 `OfferClaw-<version>-mac.tar.gz` 后执行 `desktop-app/build-mac.sh` 自行构建。

---

## 4. 版本号与 tag 约定

- 版本号只改 `desktop-app/package.json` 的 `version`（`npm version` 会同步更新 `package-lock.json`）。
- GitHub Release 只在推送 **tag** 时生成，tag 规则：
  - 必须以 `v` 或 `release-` 开头（工作流触发条件 `tags: ['v*', 'release-*']`）；
  - 去掉前缀后的版本必须与 `desktop-app/package.json` 的 `version` 一致，例如 `v2.6.5` ↔ `2.6.5`；
  - 已发布的 tag 不要移动或复用；发新版本请升版本号并打新 tag。
- 升版本参考：修 bug 用 `patch`（2.6.4 → 2.6.5），新增功能用 `minor`（2.6.5 → 2.7.0），不兼容变更用 `major`（2.7.0 → 3.0.0）。
- 普通日常提交只推 `main` 即可，不必动 tag；此时只产 Artifacts，不生成 Release。

---

## 5. 完整发版流程（改代码 → 构建 → Release）

### 5.1 同步与确认工作区

```bash
git checkout main
git pull origin main
git status
```

> 只 `git add` 本次改动的具体文件，避免把本地调试脚本（如 `desktop-app/scripts/_logprobe*.cjs`）或未跟踪文件带入提交。

### 5.2 本地校验 / 预构建

```bash
cd desktop-app
npm run verify        # typecheck + lint + build
npm run test:all      # 发版前全量回归（或直接 npm run verify:all）
npm run package       # 可选：本地先打 Windows 包确认能出 OfferClaw-<version>-x64.exe
cd ..
```

### 5.3 提交代码

```bash
git add <本次改动的文件...>
git commit -m "feat/fix: 本次改动说明"
git push origin main
```

推送 `main` 会触发一次 `Build`：只构建并上传 GitHub Actions Artifacts（保留 14 天），不会更新 Releases。

### 5.4 升版本号并提交

```bash
npm --prefix desktop-app version patch --no-git-tag-version    # 2.6.4 → 2.6.5；minor / major 按需替换 patch
VERSION=$(node -p "require('./desktop-app/package.json').version")   # 自动读取刚升好的版本号，后续命令统一复用
git diff --stat    # 确认仅 package.json 与 package-lock.json 的 version 变更
git commit -am "chore: release v$VERSION"
```

`--no-git-tag-version` 表示只改版本号，不自动提交、不自动打 tag，由后续手动完成；`git commit -am` 只暂存已跟踪文件，需确保 5.3 已提交、工作区无其他改动。

### 5.5 打 tag 并推送（触发 Release）

```bash
git tag -a "v$VERSION" -m "Release v$VERSION"
git push origin main "v$VERSION"     # 同时推送 release 提交与 tag；推送前可用 git log -1 --oneline "v$VERSION" 核对
```

> 5.4 与 5.5 需在同一终端连续执行，`VERSION` 变量会被 5.5 复用；若中途换了终端，先重新执行一次 `VERSION=$(node -p "require('./desktop-app/package.json').version")` 即可，无需手填版本号。

### 5.6 等待 CI 并验收

1. 打开 `https://github.com/Dkui97/OfferClaw/actions`，进入由 `v2.6.5` 触发的 `Build` 运行。
2. 等待以下 job 全部完成：`Windows package`、`Linux package`、`macOS package (arm64)`、`macOS package (x64)`、`macOS source archive`、`Publish GitHub Release`。
3. 打开 `https://github.com/Dkui97/OfferClaw/releases`，确认：
   - 标题为 `OfferClaw v2.6.5`；
   - 附件包含各平台 `OfferClaw-2.6.5-*` 安装包与 `OfferClaw-2.6.5-mac.tar.gz`（平台构建产物 + GitHub 自动附加的 Source code zip/tar.gz）。
4. 抽检 Windows 安装包：开始菜单快捷方式、任务栏名称及 exe 属性中的产品名应为 `OfferClaw`，图标为新版 OfferClaw 图标。

---

## 6. GitHub Actions 工作流说明

配置文件：`.github/workflows/build.yml`

### 6.1 触发条件

| 触发方式 | 行为 |
|---|---|
| `push` 到 `main` / `master` | 运行全部构建 job，仅产出 Artifacts |
| `push` tag `v*` 或 `release-*` | 运行全部构建 job，并额外运行 `Publish GitHub Release` |
| Actions 页面手动 `Run workflow`（`workflow_dispatch`） | 仅运行构建，不发布 Release（`release` job 依赖 tag ref） |

其他机制：

- `concurrency: group: build-${{ github.ref }}, cancel-in-progress: true`：同一 ref 的新推送会取消尚未完成的旧运行。
- 构建 job 默认只读权限 `contents: read`；只有 `release` job 额外申请 `contents: write`。
- 每个 artifact 保留 14 天（`retention-days: 14`）。

### 6.2 Job 列表

| Job | Runner | 作用 |
|---|---|---|
| `windows`（Windows package） | `windows-latest` | `npm ci` → 准备 rcedit（best effort）→ `npm run package` → 上传 `OfferClaw-Windows-<sha>`（`.exe`、`.blockmap`） |
| `linux`（Linux package） | `ubuntu-22.04` | 安装 `libarchive-tools`/`fakeroot` → `npm run package:linux` → 上传 `OfferClaw-Linux-<sha>`（`.AppImage`、`.deb`） |
| `mac`（macOS package，矩阵） | `macos-latest`（arm64）/ `macos-15-intel`（x64） | `npm run build && electron-builder --mac --<arch>`（ad-hoc 签名）→ 上传 `OfferClaw-macOS-<arch>-<sha>`（`.dmg`、`.zip`） |
| `mac-source`（macOS source archive） | `ubuntu-latest` | 打包 `desktop-app` 源码为 `OfferClaw-<version>-mac.tar.gz` → 上传 `OfferClaw-macOS-source-<sha>` |
| `release`（Publish GitHub Release） | `ubuntu-latest` | 仅 `refs/tags/*` 时运行；`needs` 前四个构建 job 全部成功；下载合并全部 artifacts 后通过 `softprops/action-gh-release` 发布到同名 tag 的 Release |

---

## 7. 常见问题

### 7.1 推了 `main` 为什么 Releases 没有新版本？

Release 只在推送 tag 时生成。只推 `main` 的产物在 Actions 运行页的 **Artifacts** 区域下载（保留 14 天）。发版必须执行「升版本号 → 打 tag → 推 tag」。

### 7.2 Release 里的产物还是 `BossClaw` 旧名称 / 内容不对

通常是 tag 打在了旧提交上（tag 指向的提交里 `productName` 仍为 `BossClaw`）。GitHub Actions 在 tag 触发时检出的是 tag 所指提交的代码。处理：

1. 删除旧的 GitHub Release 与远程/本地 tag：

   ```bash
   git push origin :refs/tags/v2.6.4
   git tag -d v2.6.4
   ```

2. 重新在正确的提交上打 tag 并推送：

   ```bash
   git tag -a v2.6.5 -m "Release v2.6.5"
   git push origin v2.6.5
   ```

若旧 Release 未删，直接用相同 tag 重跑会残留旧名称的附件，因此务必先删 Release。

### 7.3 Linux / macOS 任务一直 queued 或失败，导致 Release 被跳过

- Linux 包偶尔因 CI 机器排队延迟；macOS runner 队列较长，历史上出现过 `macOS package (arm64)` 排队 15 分钟未分到机器被 cancelled，从而拖垮整次运行、release job 被跳过。
- 解决：在 Actions 打开该次运行 → **Re-run failed jobs** 重试，无需重新打 tag。
- 查看 job 日志可确认具体失败步骤；GitHub 状态页（`githubstatus.com`）可确认是否平台侧问题。
- 建议：只在发版时依赖 CI 的 macOS 构建；如频繁遇到排队，可将 macOS 两个架构合并为单个 `macos-latest` job（`electron-builder --mac --arm64 --x64`），或仅在 tag 推送时运行 macOS job。

### 7.4 发布后如何只重跑构建、不发新版

在 Actions 页面选择 `Build` → **Run workflow**（`workflow_dispatch`），仅重新生成 Artifacts，不更新 Releases。

### 7.5 本地打包缺图标 / exe 显示 Electron 默认图标

确认 `desktop-app/resources/icon.ico` 存在；`after-pack-win-icon.js` 需要本机可用的 `rcedit-x64.exe`：

1. 设置环境变量 `RCEDIT_EXE` 指向已有 `rcedit-x64.exe`；
2. 或让 electron-builder 正常下载 winCodeSign 缓存；
3. 找不到时打包不会失败，但 exe 会回退默认图标；设置 `BOSSCLAW_REQUIRE_ICON=1` 可让缺少 rcedit 时直接失败。

---

## 8. 附：纯本地快速构建（不走 CI）

```bash
cd desktop-app
npm run build       # 类型检查 + 前端构建到 dist/
npm run package     # 打 Windows 安装包 + 便携版到 release/
# 或 npm run package:dir 只生成 release/win-unpacked/OfferClaw.exe 便于调试
```

本地打包产物不经过 GitHub，不会生成 Release；正式分发请走第 5 节的 tag 流程。
