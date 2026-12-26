# YouTube 传剧 MCP

运行新构建的 DramaBridge，重新连接 MCP 客户端。在桌面端启动 YouTube 服务后可以添加任务、重试和控制队列。服务停止时仍可查本机已保存的任务。MCP 沿用应用现有的局域网访问范围，请仅向可信客户端开放。写操作的 confirmed 是调用参数，不是身份验证。

## 直接告诉 AI

- “把这条百度网盘分享加入《春日来信》，用星光频道，逐集静音，私享。分享链接和提取码如下……”
- “查星光频道失败的剧，重试没有上传记录且结果明确的任务，列出跳过原因。”
- “查刚才那批任务的进度，导出已完成的视频链接。”

## 添加任务

先用 `youtube_list_accounts` 按频道名找到已授权的 accountId。重名时核对频道 ID。调用 `youtube_create_task`，每次一部剧。示例中的账号、链接和提取码需要替换。

```json
{
  "accountId": "default",
  "resourceName": "春日来信",
  "shareText": "https://pan.baidu.com/s/EXAMPLE 提取码 abcd",
  "mode": "episodes_mute",
  "privacy": "private",
  "confirmed": true
}
```

上传方式由账号决定。mode 可选 merge（默认合并人声）、mute（合并静音）、episodes（逐集人声）、episodes_mute（逐集静音）。省略 episodeCount 则自动识别。仅静音模式可启用 compress。默认私享。浏览器未开启版权维护时仅上传，使用剧名和私享，不填写描述和标签。

新建前在最近 500 条中检查同账号、同剧名、同模式的未取消任务。发现重复时返回原任务信息。确认确实需要另建时才传 allowDuplicate。调用超时先查询列表，避免重复添加。

## 重试失败剧

1. 用 `youtube_list_failed_tasks` 查询，可传 keyword、accountId、code。用 `youtube_preview_retry` 传入 taskIds。eligible 仅表示任务状态和本地上传记录通过检查，仍需检查服务、账号和失败原因。
2. 单个用 `youtube_retry_failed` 传 taskId，批量用 `youtube_retry_failed_batch` 传 taskIds。写操作均传 confirmed 为 true。批量最多 20 个 ID，自动去重。已有视频链接或网页上传结果待核对的任务默认跳过，核对频道后单独对这些任务传 uploadReviewed 为 true。没有本地链接也不能保证频道没有视频。
3. 检查 applied、逐项 skipped 和 error。重试复用原 ID，重置自动重试次数，超过 24 小时可能清理临时文件。重新排队后用 `youtube_batch_status` 跟踪。队列暂停时不会自动恢复。

## 30 个工具

以下名称统一加 `youtube_` 前缀。列表、检索及汇总基于最近 500 条未删除任务，按 ID 查询不受此限制。分页从 offset 0 开始，limit 默认 20，最多 100。

| 用途 | 工具 |
| --- | --- |
| 队列与任务 | service_status、queue_summary、list_tasks、task_detail、task_timings、batch_status |
| 排查失败 | list_failed_tasks、failure_summary、diagnose_failure、pending_retries、stale_tasks、preview_retry |
| 账号与频道 | list_accounts、account_workload、authorization_issues |
| 核对上传 | duplicate_tasks、list_episodes、video_links、missing_links、partial_uploads |
| 创建与重试 | create_task、retry_failed、retry_failed_batch、retry_cancelled |
| 暂停、恢复和取消 | pause_task、pause_task_batch、resume_task、resume_task_batch、cancel_task、cancel_task_batch |

暂停适用于排队和活动中的任务，恢复适用于已暂停任务，取消仅适用于排队任务，包含等待自动重试的任务。
