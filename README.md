# DramaBridge

Multi-platform desktop automation app built with Electron, React, TypeScript, and Vite+.

从[项目结构与开发入口](docs/project-structure.md)了解页面、IPC、平台运行时、构建资源和本地缓存的位置。账号、素材、日志和失败截图的位置见[运行目录与升级说明](docs/run-layout.md)。

[快手短剧采集接口](docs/platform-data/kuaishou-collection.md)包含短剧列表和播放量的上报示例、字段说明及上架状态枚举。

macOS 相关说明见 [Apple Silicon 适配审查](docs/mac-apple-silicon-audit.md)和[视频处理优化](docs/mac-apple-silicon-optimization.md)。

内置 AI 提示词按平台和功能整理在 [提示词索引](packages/platform-prompts/README.md)。

## Scripts

### Windows 新版发布

运行 `pnpm release:win`，自动将版本号加一、构建并校验安装包，再复制到
`D:\FileServer\dramabridge`。用户从 `http://183.36.254.108:18080/dramabridge`
检查和下载更新。发布不需要 GitHub token 或代理，默认直接复制文件，也支持通过 HTTP 接口上传。

发布前请启动现有文件服务并保持公网端口映射可用。脚本先检查本地服务和发布目录，
校验安装包 SHA512 与大小，复制安装包和 blockmap，最后原子替换 `latest.yml`。
每次成功发布后按版本号保留最新 5 个版本的安装包和 blockmap，自动删除更旧版本；上传发布后清理本次上传暂存文件。清理仅针对服务器发布文件，不删除本地 `release/` 构建目录或其他文件。失败时不会发布不完整的更新清单。

- `pnpm release:win`：构建并发布下一个版本。
- `pnpm release:win:publish`：仅发布 `release/<当前版本>/` 中已经打包的文件；不会加版本号，请确认安装包对应当前代码。

需要从其他电脑上传时，先在文件服务器电脑执行一次 `pnpm release:server:install`，
为现有 8080 文件服务安装上传接口并重启。安装脚本保留原服务备份和下载访问限制，
上传处理模块从当前仓库加载，因此请保留本机仓库路径。
上传密钥在 `%LOCALAPPDATA%\FileServer\upload-token`，不放进下载目录，也不提交 Git。

```powershell
# 默认复制到 D:\FileServer\dramabridge
pnpm release:win
# 构建后通过上传接口发布（默认上传到 183 公网地址）
pnpm release:win -- --upload
# 仅上传已打包版本；其他电脑需安全配置自己的密钥文件
pnpm release:win:publish -- --upload --token-file C:\private\upload-token
```

上传也支持 `--url http://服务器:端口`。接口使用 `Authorization: Bearer <密钥>`：
`GET /api/releases` 检查状态，`PUT /api/releases/<版本>/<文件名>` 流式上传安装包、
blockmap 和 `latest.yml`，`POST /api/releases/<版本>/publish` 校验并发布。
上传暂存在不可下载的 `.uploads` 目录；校验失败不会替换可见清单，拒绝发布更低版本。

已移除 GitHub Actions 构建和发布工作流。后续在本机打包，通过上述命令复制或上传到文件服务器发布。

- `pnpm dev` starts the Vite+ dev server and Electron.
- `pnpm build:app` builds workspace packages, checks types, verifies the shared Playwright browser, and builds the renderer and Electron with Vite+ task caching.
- `pnpm build` runs `build:app` and packages Electron. Installer packaging and its runtime checks run each time.
- `pnpm build:mac` builds and packages the Apple Silicon version on an M-series Mac using arm64 Node.js.
- `pnpm build:mac --dir` produces the unpacked Mac app for local verification.
- `pnpm package:mac` packages existing `dist` and `dist-electron` outputs for arm64 without rebuilding the application.
- `pnpm lint` runs Vite+ linting through Oxlint.
- `vp check --no-fmt` runs Vite+ linting and type checks without rewriting existing formatting.

## Mac builds

Mac packages support **Apple Silicon (M-series) only**. Intel, Rosetta/x64 Node.js,
universal packages and cross-platform Mac packaging are rejected before staging
native dependencies. Use an arm64 Node.js installation and run `pnpm install`
before `pnpm build:mac`.

The output directory is `release/<version>/`:

- `DramaBridge-Mac-<version>-arm64.dmg`
- `DramaBridge-Mac-<version>-arm64.zip`
- `mac-arm64/DramaBridge.app`

The build bundles the matching Apple Silicon Playwright browser and verifies
SQLite, Sharp, canvas, atomic writes and FFmpeg inside the packaged app.
The Mac build does not enable the Windows-only in-app updater.

Default Mac builds use an ad-hoc signature and do not require Apple secrets.
They are not Developer ID signed or notarized. Public distribution that passes
Gatekeeper verification requires an Apple Developer ID certificate and Apple
notarization configured for the release; see the
[electron-builder 26 signing documentation](https://www.electron.build/v26/docs/mac/).

## Build cache

Use `pnpm build:app` for routine builds. Vite+ stores task results in `node_modules/.vite/task-cache` and restores unchanged packages, `dist`, and `dist-electron` on a cache hit. Direct `pnpm exec vp build` and package `build` scripts bypass the configured task cache.

Package cache inputs include each package's sources, build configuration, and transitive workspace dependencies. Changes under a package's `tests` directory do not invalidate its build task. App inputs also include renderer assets, public files, Electron sources, environment files, and Vite configuration. The build entry still clears app outputs before restoring or building them, so old hashed chunks cannot leak into a packaged app. Playwright installation is checked on every run and skips downloading when the expected browser is already present.

- Build only Taobao and its configured dependencies: `pnpm exec vp run pkg:taobao:build`.
- Inspect the last run's cache hits and misses: `pnpm exec vp run --last-details`.
- Rebuild without task caching: `pnpm exec vp run --no-cache app:build`.

Windows x64 releases also reuse compressed runtime files in `.cache/nsis-payload`.
The packager hashes the current runtime files and checks the cached archive before reuse.
It replaces the application executable and `resources/app.asar` with the current build,
then generates the full installer, block map and update manifest. A changed runtime or
unusable cache triggers a full compression pass. Removing this cache forces a fresh pass.
- Remove all task cache entries: `pnpm exec vp cache clean`.

## 通用任务材料字段约定

任务接口的 `payloadJson` 使用以下字段传递制作、版权、成本和 AI 证明材料。不同平台可能把这些字段直接放在 `payloadJson`，或放在 `payloadJson.playlet` 等平台数据对象中；具体层级以对应平台 README 为准。

| 字段                             | 材料含义                  | 说明                                                                                                              |
| -------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `copyright.productionProofFiles` | 制作合同 / 制作证明材料   | 用于证明剧目制作关系或制作主体，通常上传短剧制作合同。部分平台页面显示为“知识产权声明文件”或“剧目制作证明材料”。  |
| `copyright.licenseProofFiles`    | 版权证明 / 授权材料       | 用于证明版权归属、采购或播出授权，例如版权证明、版权采买合同、授权委托书或播出授权书。                            |
| `productionCost.proofFiles`      | 制作成本证明材料          | 用于证明剧目制作成本，通常上传成本配置比例情况报告、成本明细或其他成本佐证文件；该字段不是“制作成本合同”。        |
| `aiContent`                      | 是否开启 AI 内容声明      | 布尔值。微信小程序平台正在使用该字段；缺失时默认 `true`，只有明确传 `false` 才关闭 AI 声明并跳过 AI 证明上传。    |
| `aiProductionProofFiles`         | AI 制作证明 / AI 声明文件 | 微信小程序平台正在使用的文件数组。`aiContent` 开启时用于上传 AI 制作证明，支持平台允许的本地路径或 HTTP(S) 地址。 |

材料文件字段统一使用文件引用数组；文件引用可以是平台支持的本地路径或 HTTP(S) 下载地址。例如：

```json
{
  "copyright": {
    "productionProofFiles": ["https://example.com/production-contract.pdf"],
    "licenseProofFiles": ["https://example.com/copyright-authorization.pdf"]
  },
  "productionCost": {
    "proofFiles": ["https://example.com/production-cost-report.pdf"]
  },
  "aiContent": true,
  "aiProductionProofFiles": ["https://example.com/ai-production-proof.pdf"]
}
```
