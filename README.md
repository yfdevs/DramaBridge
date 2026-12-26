# DramaBridge

Multi-platform desktop automation app built with Electron, React, TypeScript, and Vite+.

从[项目结构与开发入口](docs/project-structure.md)了解页面、IPC、平台运行时、构建资源和本地缓存的位置。账号、素材、日志和失败截图的位置见[运行目录与升级说明](docs/run-layout.md)。

macOS 相关说明见 [Apple Silicon 适配审查](docs/mac-apple-silicon-audit.md)和[视频处理优化](docs/mac-apple-silicon-optimization.md)。

内置 AI 提示词按平台和功能整理在 [提示词索引](packages/platform-prompts/README.md)。

## 采集服务配置

各平台采集页的「采集状态」列显示当前步骤，任务执行时文字轻微闪烁。系统开启减少动态效果后文字保持静止。任务结束后显示成功、失败或已跳过，悬停可查看结束时间、采集编号和失败原因。暂未接入的平台显示「暂未开放」。

「上次采集」按平台和账号记录最近一次完整上报成功的本机日期和时间，重启后保留。失败、跳过、部分上报成功、登录保活和单独导出 JSON 都不会更新这个时间。升级后尚无成功记录时显示「—」。删除采集账号时同步清除该账号的本地结果。

需要排查时，可在应用数据目录的 `logs/app-YYYY-MM-DD.json` 中搜索采集编号 `runId`，查看各步骤耗时、异常和上报确认。远程查看进度与成功记录见[远程日志诊断](docs/mcp-diagnostics.md#查错误)。

在采集页取消勾选账号后，点击「上报记录」可打开所有平台共用的应用数据目录 `collection-requests`。每次提交剧目列表或播放量前保存原始请求体 `.json` 和同名 `.curl.txt`，失败请求和重试分别保留。文件名包含毫秒时间戳、平台、接口、账号 ID、幂等键和尝试序号。文件存在只说明准备发送，不能证明导入成功。磁盘写入失败会记警告并继续上报。

用 Windows PowerShell 或 macOS/Linux 终端进入该目录，把命令中的 `<TOKEN>` 替换成有效令牌再执行。命令引用旁边的 JSON 并沿用原幂等键，执行会实际提交数据。请勿公开包含账号和业务数据的文件。登录请求、密码和令牌不留档。应用启动时及运行期间每小时清理超过 72 小时的记录，手动导出的 JSON 不在清理范围内。

批量手动和定时采集共用并发限制，每个平台最多同时采集 3 个账号，全部平台合计最多 6 个。同一平台的同一账号不能重复采集，每个账号仍先导入列表再导入播放量。

应用运行期间，已接入采集的 9 个平台按本机时间每 2 小时（偶数小时的第 17 分钟）静默检查登录，包含仅手动采集的账号。检测只读平台列表，不导出报表、不上报数据。没有本地登录记录、正在采集或等待验证的账号会跳过。平台登录过期时，定时任务不会弹窗。

点击「手动采集」会先验证平台登录，必要时用隐藏浏览器恢复账号。需要扫码或安全验证时才显示登录窗口。验证通过后会关闭本次采集打开的登录窗口并自动继续。等待期间关闭窗口或 3 分钟内未完成登录，本次采集停止。用户主动打开的登录窗口和其他任务页面不受影响。

账号的「采集频率 → 自定义」支持五段数字 Cron，按运行 DramaBridge 的电脑本地时间执行，应用须保持运行。仅已接入采集服务的平台自动执行。MCP 的 `collection_account_add` 和 `collection_account_update` 可传 `"cron": "0 0 * * *"`（每天零点）或 `"cron": "30 16 * * 1-5"`（工作日 16:30）。`cron` 和预设 `schedule` 二选一，传 `"cron": null` 恢复仅手动，编辑时两项都省略则保留原计划。

1. 打开「全局配置 → 服务与接口 → 采集服务」，填写管理端账号、密码并保存。默认服务地址为 `http://180.184.103.133:9091`，无需追加 `/api/b`。密码由系统加密后保存在本机。该地址使用 HTTP，请在可信网络中使用。发布任务继续使用原「任务服务」。
2. 进入平台的「采集」页，添加账号，点击「手动采集」并按需扫码。可用相同账号 ID 复用实例登录状态。确认成功后再按需设置采集频率。
3. 后端按[采集上报接口](http://180.184.103.133:9091/swagger-ui/index.html?url=/v3/api-docs#/剧目平台采集上报)接收 JSON。客户端先请求 `POST /api/b/auth/login`，将返回的 `tokenName` 和 `tokenValue` 原样用作请求头，不添加 Bearer 前缀。
4. 每个账号先提交 `POST /api/b/{channel}/collection/dramas`，成功后再提交 `POST /api/b/{channel}/collection/playbacks`。抖音和红果共用 `douyin` 渠道，分两次提交播放量。只有 HTTP 成功且 `code=0`、`data=true` 才算导入成功。

每次上报使用独立的 `Idempotency-Key`。收到明确的 401 时，重新登录并用原键重试一次。超时或响应异常时不自动重发，请先核对后台是否已收到，再决定是否手动重新采集。重新采集会生成新键。

## 播放量采集与接口文档

在平台的「采集」页添加或编辑账号，可分别设置**播放量统计周期**和**采集频率**。例如，选择「每天」和「昨天」，每天运行一次，每次取一天的数据。选择「近 7 天」则每次取连续 7 个完整自然日。新账号和未设置周期的旧账号默认使用近 7 天。手动和定时采集共用账号设置，剧目列表不受周期影响。

| 平台及接口示例 | 播放量指标 | 日期选择 |
| --- | --- | --- |
| [快手](docs/platform-data/kuaishou-collection.md) | 按剧名汇总日报，保留每日明细 | 昨天 / 近 7 天，截至北京时间昨天 |
| [QQ 漫剧](docs/platform-data/qq-collection.md) | 单剧区间有效播放量 | 昨天 / 近 7 天，截至北京时间昨天 |
| [淘宝](docs/platform-data/taobao-collection.md) | 合集内容查看次数 | 昨天 / 近 7 天，截至所选周期的最新数据日 |
| [抖音与红果](docs/platform-data/douyin-collection.md) | 红果新增、抖音新增共用周期，抖音累计取采集时的值 | 昨天 / 近 7 天，截至两端共同最新完整日 |
| [爱奇艺](docs/platform-data/iqiyi-collection.md) | 漫剧累计播放量 | 固定累计 |
| [百度](docs/platform-data/baidu-collection.md) | 免费漫剧累计获利播放量 | 固定累计 |
| [拼多多](docs/platform-data/pinduoduo-collection.md) | 机构下短剧累计有效播放量 | 固定累计 |
| [腾讯火龙](docs/platform-data/tencent-huolong-collection.md) | 专辑播放量 | 按平台完整报表导出 |
| [微博](docs/platform-data/weibo-collection.md) | 全部发布账号的分剧播放量 | 按平台完整报表导出 |

**后端入库**时请使用实际起止日期。淘宝或红果更新较晚时，「昨天」可能对应更早的一天。单日的 `startDate` 和 `endDate` 相同，近 7 天包含首尾两日。账号配置 `playbackDays`（1 或 7）仅在本地保存。重复区间建议覆盖，重叠区间和累计快照不能直接相加。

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
