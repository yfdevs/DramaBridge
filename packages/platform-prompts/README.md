# DramaBridge 提示词索引

在下表中点击功能，可以直接打开对应的提示词文件。每个平台的专用要求放在 `src/<平台>/`，多个功能共用的部分放在 `src/shared/`。[包入口](src/index.ts) 统一导出模板和构建函数。

## 平台专用

| 平台 | 功能与文件 | 调用位置 |
| --- | --- | --- |
| 百度短剧 | [横竖版封面互转、剧名验收、失败重绘](src/baidu-drama/cover.ts) | `baidu-drama-automation/src/shared/resources.ts` |
| 百度网盘 | [按文件名选集、去重](src/baidu-netdisk/episode-filename.ts) · [缺海报时根据简介、首集画面或横图补图](src/baidu-netdisk/missing-poster.ts) | `electron/platforms/baidu-netdisk` 经 `media-assets` 调用 |
| 抖音 | [简介压缩和扩写](src/douyin-drama/summary.ts) · [网盘资料整理、补角色简介、生成头像](src/douyin-drama/netdisk-metadata.ts) | `douyin-drama-automation/src/shared` |
| 爱奇艺 | [横版封面、题材字效、验图和重绘](src/iqiyi-drama/cover.ts) · [一句话推荐语](src/iqiyi-drama/recommendation.ts) | `iqiyi-drama-automation/src/shared` |
| 快手 | [横竖版封面、广告解锁无字变体](src/kuaishou-drama/cover.ts) · [二创改名海报、批量生成和识别剧名](src/kuaishou-drama/renamed-poster.ts) | `kuaishou-drama-automation/src/shared` 和快手二创流程经 `media-assets` 调用 |
| QQ | [作品简介](src/qq-drama/summary.ts) · [第二版封面、验图和重绘](src/qq-drama/cover.ts) | `qq-drama-automation/src/api/task.ts` 和 `src/shared/poster-materials.ts` |
| 淘宝 | [合集封面](src/taobao-drama/collection-cover.ts) · [题材、主要演员、分集概括](src/taobao-drama/episode-metadata.ts) | `taobao-drama-automation/src/shared` |
| 腾讯火龙 | [横版、竖版、榜单、卡片封面及验图](src/tencent-huolong-drama/cover.ts) · [主角、关键词、年代、古装判断和副标题修复](src/tencent-huolong-drama/metadata.ts) | `tencent-huolong-drama-automation/src/shared` |
| 拼多多 | [视频分析模板和报告](src/pinduoduo-drama/video-review.ts) · [拼图、原帧和切点](src/pinduoduo-drama/frame-analysis.ts) · [通用内容检查](src/pinduoduo-drama/content-safety.ts) | `pinduoduo-drama-automation/src/video-review` |
| 拼多多改剧 | [默认规则与命中规则拼装](src/pinduoduo-drama/repair-rules.ts) · [改剧报告和台词专项检查](src/pinduoduo-drama/repair-report.ts) · [字幕校对](src/pinduoduo-drama/caption-proofreading.ts) | `electron/platforms/pinduoduo-drama/repair-rules.ts` 和 `src/video-review` |
| 拼多多剪辑 | [报告里的处理建议](src/pinduoduo-drama/repair-actions.ts) · [剪辑指令、工具描述和反馈](src/pinduoduo-drama/video-editor.ts) | `pinduoduo-drama-automation/src/repair/video-editor.ts` |

## 共用提示词

| 功能 | 使用范围 |
| --- | --- |
| [海报美术风格](src/shared/poster-art-direction.ts) | 爱奇艺、快手、QQ、淘宝、腾讯火龙，以及百度网盘缺图补图。各平台的文字、构图要求仍在各自的封面文件里。 |
| [封面验收](src/shared/cover-review.ts) | 百度短剧、爱奇艺、QQ 共用 JSON 输出要求。保留 `media-assets` 原有的海报文字规范导出。 |
| [权属工程截图识别与复核](src/shared/ownership-project-proof.ts) | 微信视频号、抖音、爱奇艺、腾讯火龙、微博经 `media-assets` 调用云端识别时使用。 |
| [文本长度、被拒字段修复](src/shared/text.ts) | 抖音和 QQ 的简介经 `ai` 调整长度，腾讯火龙的副标题经 `ai-utils` 修复。 |
| [剧本分析、改写、模型测试、工具说明](src/shared/script.ts) | `drama-script-ai` 的通用能力，目前由拼多多使用。 |
| [图文连接测试](src/shared/connection-test.ts) | 桌面全局 AI 设置。 |

网盘补图按下载任务触发。微信视频号、微信小程序、抖音、快手、百度短剧、爱奇艺、QQ、美团、拼多多、腾讯火龙和微博都可以向网盘提供补图资料。

## 维护

- 只改某个平台时，先找对应功能文件。模型调用、图片附件、输出校验和重试次数保留在调用方。
- 拼多多已保存的自定义模板和 Folio 规则仍由运行时传入。视频模板支持 `{{video_url}}`、`{{metadata}}`、`{{transcript}}`、`{{observations}}`。
- 修改封面要求时检查同文件中的提示词版本。部分平台用版本号判断能否复用旧图。
- 新增提示词后在 [src/index.ts](src/index.ts) 导出，并运行 `pnpm --filter @dramabridge/platform-prompts test`。
