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

桌面入口为拼多多「改剧」，应用内只显示账号选择、采集步骤、页数进度和新增/更新数量，并使用可减少的状态动效；明细统一在 Folio 中查看编辑。采集复用上传账号的浏览器登录目录，上传服务和采集互斥。选好账号后可“采集近期”或“补查历史”；首次使用需在打开的浏览器中完成登录验证。

`collectPinduoduoRejectedVideos(runtimeOptions, scanOptions)` 保留原调用名，解析创作者身份后通过 `scanPinduoduoReviewedDramaIssues` 读取短剧目录 `/mms/gaia/topic/list`，只为目录状态 1（审核通过）、2（审核失败）的剧请求 `/mms/gaia/topic/query/detail`。其他状态不读详情；不模拟逐剧点击。详情中的问题单集（已失效或有明确拒绝原因）写入改剧表。目录使用末条 `page_context` 游标，剧集序号使用详情列表的实际顺序；请求串行且间隔 1 秒，整页写入成功后才推进历史进度。旧作品列表的历史进度不会误用为短剧目录进度。

采集结果写入 Folio「拼多多改剧」，视频 ID 是唯一主键，保存为完整字符串，不另建主键列。归属主体取正常机构信息响应 `/api/cafe/agency/base_info` 的 `agency_name`。新增“审核是否通过”（整剧）和“视频状态”（单集）两列，总计 18 列；整剧通过不代表所有单集正常。审核列以目录审核分类为准，不能用详情的发布状态 `status` 或最近编辑审核字段 `short_play_audit_status` 代替。重复采集只更新平台信息，不覆盖人工处理列；详情不含媒体地址时保留原链接。表格行数不足时先扩行再追加。

剧名与总集数来自平台短剧目录 `/mms/gaia/topic/list`，按完整剧名和集数标识唯一匹配，绝不按列表行号猜测；模糊或没有目录关联的字段留空。目录按需读取并缓存一天，内部创作者 UID 仅用于身份检查和目录缓存，不作为用户表格列。原因类型为多选彩色标签；每次写入根据已采集原因扩充选项，支持用户补充标签。新类型不会被固定选项拒绝。发布时间、采集时间存储为北京时间的 Excel 日期序列，默认显示 `yyyy-mm-dd hh:mm:ss`，可在 Folio 修改显示格式。

缺少视频 ID 或重复视频 ID 会报错，避免错写其他视频。初始宽表自动合并分析与方案后精简，保留已有记录、处理状态和补传 ID；额外业务列按表头补齐。

定时采集默认关闭，启用后默认每 30 分钟查询近期 5 页，再补查一批历史记录（默认 20 页）。桌面应用需保持运行；上传中顺延，采集报错后暂停定时任务，需要排除问题后手动重新开始。历史进度和定时设置通过 electron-store 保存；可以重置所选账号的历史进度，已有表格记录不删除。发布时间不是审核时间，因此不能只检查近期发布。某视频离开“未通过”列表不自动标记为已通过。

Folio 中的视频链接可用于现有“视频分析”页。平台媒体链接有有效期，过期后重新采集。主进程保留按视频 ID 下载的 IPC（最大 512MB，单次 120 秒），文件保存在运行目录 `repair-videos/<feedId>.mp4`。AI 定位为辅助判断；本功能不自动剪辑、删除视频、申诉或补传，补传列用于追踪后续处理。

验证：`pnpm exec tsx --conditions=development --test tests/electron/pinduoduo-repair-table.test.ts`；采集器测试为 `packages/pinduoduo-drama-automation/tests/repair-collector.test.ts`，通过 `PLAYWRIGHT_BROWSERS_PATH` 指向共享 `.cache/playwright-browsers` 后运行。

改剧采集随拼多多服务自动运行，无需独立选择账号或手动启动。每个服务账号启动后先查近期 5 页、补查历史 20 页，完成后间隔 30 分钟重查；失败 5 分钟后重试。采集在上传任务循环之间复用同一个浏览器，新建独立采集页，关闭采集页不会关闭上传页。服务停止时取消采集，不展示采集进度，结果写入 Folio。

旧作品列表采集函数仍保留供兼容测试，但服务的自动采集入口使用逐剧详情接口。接口失败时保留已写入内容和进度，不把失败当成无问题，也不自动退回逐剧点击。请求复用已登录网页自身的签名客户端，不复制 Cookie 或过期签名至外部 HTTP 客户端。

已实测网页原生请求模块可读取未通过作品分页与短剧目录游标分页。运行时通过 `fetch-plugin-webfp` 特征定位网页请求模块并调用其 POST 导出，不绑定易变化的 webpack 模块编号。签名、浏览器指纹和登录态由网页客户端正常生成；短剧目录后续页使用末条 `page_context` 游标，不再模拟滚动。
