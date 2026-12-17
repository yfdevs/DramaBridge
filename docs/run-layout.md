# 运行目录

在全局配置里选择一次运行数据根目录。桌面应用在其下按平台 ID 分开保存数据，例如 `D:\.drama-runs\douyin-drama`。已有全局配置优先，素材根目录单独设置。只在使用对应功能时创建目录。

微信视频号、微信小程序、美团、淘宝、快手、微博、QQ、腾讯火龙、爱奇艺、百度短剧、抖音、TikTok 和拼多多使用下面的规则。百度网盘、剪映字幕和视频压缩工具只使用与各自功能有关的目录。

```text
<运行数据根目录>/<平台 ID>/
├── auth/
│   ├── accounts/<账号目录名>/
│   │   ├── chromium-profile/
│   │   └── storage-state.json
│   └── services/<服务名>/chromium-profile/
├── assets/<账号目录名>/
│   ├── covers/
│   ├── generated-covers/<缓存键>/
│   ├── downloads/
│   ├── copyright-proofs/
│   ├── video-transcodes/
│   ├── tasks/<任务 ID>/
│   └── episode-upload-<毫秒时间戳>/
├── cache/
├── data/
├── work/
├── output/
├── logs/app-YYYY-MM-DD.json
└── failures/YYYY-MM-DD/<时间>-<进程 ID>-<任务 ID>/
    ├── error.json
    └── page.png
```

- 账号目录使用实例绑定的浏览器档案名或账号 ID，经过 URL 编码。单账号默认使用 `default`。账号采集和发布使用同一档案。登录凭据仅在平台支持保存时生成，请勿对外分享。
- `assets` 保存上传素材。任务独占的文件可放进 `tasks/<任务 ID>`。固定尺寸封面使用 `cover-宽x高.jpg`，例如 `cover-1920x1080.jpg`。旧的 AI 封面可以沿用原文件名。剧集上传副本保留剧名和集号，原始视频及平台要求的文件名保持不变。
- `data` 存放持久化的运行数据，`work` 存放工作文件，`cache` 存放可重建缓存。应用配置继续通过 electron-store 管理。使用中的浏览器、下载器和上传任务可能持有文件，请勿在运行时清理这些目录。
- `output` 保存生成结果。拼多多使用 `script-ai` 和 `repair-videos`，微信数据同步默认使用 `data-sync`，剪映使用 `subtitles`，视频压缩使用 `balanced` 或 `lossless`。用户手动选择的输出位置优先。
- 日志按本地日期命名，每行是一条 JSON 记录，账号和任务 ID 在记录中。失败诊断默认保留 7 天，只有任务页面可用且截图成功时才有 `page.png`。美团上传诊断还会保存上传区域截图及 HTML。

## 旧目录

新版桌面端首次解析对应平台目录时，按[迁移规则](../electron/platforms/shared/run-migration.ts)在平台目录内重命名已识别的旧路径。已有同名账号不会被覆盖，冲突的旧档案留在原位。升级前退出旧版程序和相关浏览器，避免档案被占用。

| 原位置 | 新位置 |
| --- | --- |
| 微信两个平台的 `auth/channels/<ID>` | `auth/accounts/<ID>` |
| TikTok 的 `auth/chromium-profile` 和 `auth/storage-state.json` | `auth/accounts/default/` 下的同名目录和文件 |
| 美团的 `remote-upload-assets/<ID>` | `assets/<ID>` |
| 微信的 `remote-upload-assets` | `assets/default`，新任务按账号存放 |
| 微信和百度网盘的 `media-cache` | `cache` |
| 拼多多的 `repair-videos` | `output/repair-videos` |

拼多多历史报告包含绝对路径，旧的 `script-ai-output` 仍可读取。微信数据同步已有的独立操作员登录档案继续在原位置使用。以前导出的字幕、压缩视频、历史测试目录和手动放入的其他资料不会被批量重排。

## YouTube

YouTube 保留独立结构。`browser-profiles-v2` 保存浏览器档案，`data` 保存授权和任务数据库，`work/tasks` 保存可恢复的任务，`app`、`python-env`、`python-runtime` 和 `python-tools` 保持原位置。每次安装单独使用 `cache/install-<随机值>`，安装结束、失败或取消时只清理本次的临时文件。

## 开发约定

通过 [run-layout.ts](../packages/file-utils/src/run-layout.ts) 的 `runPaths`、`accountRunPaths`、`assetPaths` 和 `coverPath` 计算路径。自动化运行时从主进程接收这些路径，读写、打开目录和清理使用同一规则。修改已有目录名时一并检查缓存复用、历史文件链接和[迁移测试](../tests/electron/run-layout.test.ts)。
