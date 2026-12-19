# @dramabridge/pinduoduo-drama-automation

Pinduoduo short-play automation package.

## Scope

- Runtime entry: `startPinduoduoDramaRuntime`
- Manage page: `https://mcn.pinduoduo.com/home/shortplayManage`
- Login-expired page: `https://mcn.pinduoduo.com/register`
- Task APIs: `src/api/task.ts`
- Zod schemas and public types: `src/shared/types.ts`
- Runtime logging: `src/shared/logger.ts`

Business configuration is passed through runtime or API options. The package does not read business settings from environment variables.

## 后台导入与上传

米苏后台导入的账号任务可直接执行，不要求先从拼多多抓取申报记录。平台申报 ID 可为空；领取、上传进度、失败重试和发布确认使用后台 `accountTaskId`。任务自带的全集网盘链接优先使用，仅在链接缺失时尝试补齐素材来源。

上传时先查找同名已有短剧，未找到且尚无已发布批次时创建新短剧。创建接口返回的 `topicId` 单独写入结果，不冒充平台申报 ID；已有批次继续遵循断点及发布结果确认规则。

每次同步先分页读取当前账号的完整“已提报短剧”列表，再按完整剧名为后台已导入、缺少申报 ID 的任务补齐 ID（包括平台已创建短剧的记录）。通过现有 Excel 导入接口回写原任务，保留全集链接和集数，并读取后台确认 ID 已保存；资料齐全后由后台转为 READY。用户填写的 ID 不覆盖，同名多条、集数冲突或 ID 已被其他任务使用时提示核对。审核通过且尚未创建短剧的筛选仅用于发现新的上传任务，不再影响导入任务的 ID 补齐。


## 视频分析

`reviewPinduoduoDramaVideo(input, options)` 接收视频 HTTP(S) 链接、`promptTemplate`、`instructions`；由宿主提供 AI 配置、输出目录、取消信号、`onStep` 和可选的 `transcribe(source, output, signal)`。内置模板 `PINDUODUO_REVIEW_TEMPLATES` 包含内容风险初筛、剧情分析与改剧建议。模板支持 `{{video_url}}`、`{{metadata}}`、`{{transcript}}`、`{{observations}}` 占位符，相关上下文也会自动附加。

流程：限量下载（512MB / 20 分钟）→ FFmpeg 均匀取样（默认约 0.5 秒，最多 240 张，长片自动增大间隔）→ 带近似时间位置的拼图 → 可选语音转写 → 分批图片分析 → 综合报告。生成报告时提供内置文件工具、Bash、ViewImage，以及拼多多的 InspectVideo、SampleVideoFrames 和缓存式 AudioTranscribe。视频工具依赖已有 media-assets 的 FFmpeg/ffprobe 和 sharp，不依赖 WorkBuddy 桌面 UI。当前仅分析，不执行视频改写。

桌面入口在拼多多「视频分析」。模型连接配置和提示词通过 electron-store 保存；运行步骤可订阅，支持取消。结果和证据保存在运行数据目录的 `output/script-ai/video-review-<id>/`。报告、取样图、观察记录、转写结果均作为运行产物保存，不是 app 配置。语音识别由桌面侧复用已配置的剪映；未登录或服务不可用会明确返回音频检查缺失，继续分析画面。

这是一套取样初筛，不是逐帧审核或平台通过保证。没有独立 OCR 或声音事件分类器，视觉模型读取可辨识字幕；音频识别失败不视为无风险。文件工具有目录限制，Bash 不是操作系统沙箱。

验证：`pnpm pinduoduo-drama:video-review:test`；`pnpm --filter @dramabridge/drama-script-ai test`。

## 改剧与违规采集

在拼多多「改剧」中打开改剧账号，使用已登录的本机浏览器。MCP 按账号和达人逐部建立任务，记录保存在拼多多运行目录下的 `repairs/<accountKey>/<uid>/<topic>/history.jsonl`。各集按原视频 ID 分目录，保留原片、各版成片和验收副本。任务列表和详情直接读取本机记录。

### 作品查询与集号

- 剧目目录用 `/mms/gaia/topic/list` 确认剧名、剧 ID 和计划集数。短剧详情提供当前绑定的原视频 ID 和拒因，严重违规视频可能缺失。
- 在作品管理用 `/mms/backbone/mcn/video/query` 按剧名分页查「未通过」。使用网页自身的登录态和请求客户端。补查全部作品用于区分当前版本和旧版拒绝记录。只在内存中使用临时视频地址。
- `position` 为作品名中的集号。「剧名-50」「剧名-第50集」「剧名 - 第050集.mp4」都对应第 50 集。按集号和完整字符串视频 ID 核对，禁止依赖列表位置。有问题作品无法唯一确定时，AI 暂停交接，应用阻止整剧上传。
- 缺失的严重违规集保留原 ID，以 `unbound` 标记。替换时须先复审通过并确认协议。普通集按原视频 ID 找到实际位置，缺集只允许在确认相邻集后插入，禁止覆盖相邻集。

### 剧级审核与上传

`pdd_next_repair` 逐部查剧建任务并下载。连续领取时，`paused` 列出本轮跳过的待核对剧目和原因。已知剧名时用 `target.title` 指定一部。AI 用 `pdd_prepare_drama` 剪辑或验收，已核对的任务在本地处理。每个 `pdd_handoff_episode` 只授权该集的验收版本。可在 `pdd_list_repairs` 查看 `batch.waiting`、`batch.hold` 和每集状态。

已有任务可在「改剧」打开剧目，点「核对作品」检查遗漏、重号和旧集号差异。点「补齐任务」登记缺失的问题集，再下载原片并逐集处理。历史回执按原视频 ID 保留，旧文件不会被移动或覆盖。

后台按账号、达人和剧 ID 分组。下载、剪辑、验收或交接有任一未完成或失败，本剧不上传。全部就绪后先核对平台问题清单、原视频 ID 和全部验收文件摘要。每页最多 50 集，同一部剧的所有上传页均通过校验后才按页发布。已确认的页不会重复提交。不同页的提交是独立的平台请求，后续页失败时不能撤销先前已成功的页。

平台确认后立即写入回执。成功页仍须满足提交后至少 10 秒的停留要求。提交结果不明时保持 `sending`，仅按同一达人、作品名和提交时间核对新 ID。无法唯一核对整批时保留待核状态，禁止自动重发。

改剧列表的「删除任务」只将该任务移出列表和本地后台队列。确认后，任务与重建记录会归档到原任务下的 `archived-…/`，所有视频和修改方案保留。此操作不调用拼多多接口。后台正在处理、提交结果不明或已经进入删剧流程且未完成的任务暂不能移除。

### 审核失败剧的重建

审核失败（`auditStatus=2`、`mode=rebuild`）的剧禁用普通补传和单集替换。详情状态为 4 时，还须同时核实目录审核失败、拒因明确为违规占比过高导致全剧不予分发、平台允许删除。状态或身份无法核实时保留原剧。

MCP 交接默认只允许普通补传。只有用户明确授权删除指定的原失败剧并重建后，才能在该剧每集的 `pdd_handoff_episode` 中传 `allowRebuild=true`。仅要求测试、保留原剧或仅授权普通补传时，不交接审核失败剧。新成片需重新确认授权。

1. 全部问题集交接后复用自动传剧的全集来源和网盘下载器。先查本地导入的全集链接，再查飞书进度表和拼多多新剧表。按完整剧名匹配，找不到有效链接或同名记录冲突时暂停。
2. 在原任务内的 `rebuild/full-…/` 生成独立上传目录。优先复用原剧封面，无法使用时再查网盘封面。按集号换入已验收成片，只对需要调整的网盘原片转码。逐集核对音视频、时长、码率、帧率、分辨率和验收版本，缺集或检查失败时保留原剧。
3. 重新核对账号、原剧 ID、剧名、审核状态、删除权限和问题集。确认原失败剧已删除后，复用自动传剧的上传页、内容声明、创建与全部绑定。核对每页发布回执和新剧详情，绑定完整后记为 `rebuilt`。这一步不代表平台审核通过。
4. `rebuild.jsonl` 记录删除、创建、发布意图和已确认的进度。每批最多 50 集。发布接口返回的 ID 可能乱序，需逐集核对新剧中的标题和集号，确认新一批 ID 与回执一致，前面各集的 ID 和顺序未变。重试时跳过已确认的批次，结果不明时停止重复提交。删剧后平台出错无法自动恢复原剧，请保留完整重建目录。
5. 对旧版已经单独补传过审但尚未替换的剧，可在详情「核对作品」。若整剧审核失败且所有原片与成片可一一核实，选择「转入整剧重建」并确认。查看列表或核对作品不会触发重建。

### 修改方案

在 `pdd_prepare_drama` 传 `editPlan` 记录每集具体时间、改动和原因，随验收版本保存。内置剪辑可按保留区间及实际倍速生成记录。外部剪辑需要本版方案才能验收。详情的「修改方案」列可查看、补录或更正。也可通过 `pdd_record_edit_plan` 按原视频 ID、集号和验收 SHA-256 更新，仅追加本地记录，不重新剪辑、交接或上传。可选的 `edit-evidence.jsonl` 保存旧文件比对，按同一视频 ID 和版本显示为 `editEvidence`，与实际方案分开。

兼容采集入口仍可将查询结果交给原有的数据表处理，查询和集号解析与 MCP 共用。详见[作品管理查询验证记录](../../docs/pinduoduo-repair-works-2026-12-19.md)。
