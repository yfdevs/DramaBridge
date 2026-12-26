# 拼多多改剧 MCP

这些工具仅在本机提供。更新后，已有 AI 会话可能需要重新连接 DramaBridge 才能发现新工具。后台调用返回 jobId，每隔 5 秒用 `pdd_job` 核对，未结束时不要重复提交。

## 只查询改过的剧

调用 `pdd_audit_report({})`，可选 accountKey。先从本机任务按达人和重建后的剧 ID 去重，再通过账号浏览器翻页匹配已完成的剧。找齐后即停止。无关剧不会出现在统计或结果中。没有已完成改剧的账号不会打开浏览器。整剧审核状态采用[平台状态码](platform-data/pinduoduo-collection.md)。

- completedCount 为完成替换或重建的剧数。inProgress 单列未完成的剧。旧剧和重建后的新剧有同一条记录链时，只计当前版本。
- summary.decidedPassPercent 的分母仅含审核通过和失败。summary.allPassPercent 的分母为已查到的完成剧。无分母时返回 null。看 complete、errors 和 missing 确认是否查全。无法查询的剧不会按失败处理。
- auditStatus 可筛选明细，0 待完结，1 通过，2 失败，3 审核中。offset 和 limit 控制明细分页，最多 200 条。rejectionReasons 按完整平台提示分组。

## 处理待确认

先核对用户授权的操作和任务范围。查询无需启动服务。以下工具都不会直接点击发布。确认后，正在运行的服务可能接着查审、替换或上传下一批。

1. 改剧补传丢失回执时，调用 `pdd_inspect_repair_receipts`，传 accountKey、uid、原 topic。核对返回的成员和新视频 ID。唯一匹配时，用 `pdd_confirm_repair_receipts` 传原参数、time、revision 和 confirmed 为 true。它会重查作品管理，核对后写回整批已提交记录。已提交仍需等待审核。重建中的任务使用恢复工具。
2. 用 `pdd_inspect_bound_videos` 按当前平台 topic、accountKey 和 uid 查看完整绑定顺序、单集 ID、状态码和拒因。重建后使用新 topic。
3. 普通上传用 `pdd_list_upload_issues` 传 accountKey。遇到 CONFIRM_REQUIRED，用 `pdd_inspect_publish_batch` 传 accountKey 和 accountTaskId。只有 canConfirm 为真并核实目标批次后，才能调用 `pdd_confirm_publish_batch`，增加 batchNo、proof 和 confirmed 为 true。再次核对浏览器与任务版本后仅确认已发布。若证据不足，保留待确认，禁止据此判为未发布。
4. 普通上传失败且 retryable 为真时，`pdd_retry_failed_upload` 接受 accountKey、accountTaskId、revision 和 confirmed 为 true。只恢复指定任务到就绪，后续由上传服务处理。请求超时先重查任务状态。

## 诊断与恢复

- 先用 `pdd_repair_service_status` 和 `pdd_repair_diagnosis({})` 查询。诊断基于本机记录，默认显示未完成任务。reason 解释当前状态，nextTool 提供下一步建议，automatic 表示这一环节可由后台处理。是否运行以服务状态为准。
- 已完成任务用 `pdd_review_drama` 传 accountKey、uid 和原 topic，按新剧 ID 复查整剧并更新本机记录。平台审核失败和单集未过审要分开处理。
- 本机经用户授权后，用 `pdd_start_repair_service` 或 `pdd_stop_repair_service` 传 `{"confirmed":true}`。影响所有账号的队列。启动后应用重启会在同一运行目录恢复，手动停止会取消恢复。停止时当前任务收尾，不撤销平台已经收到的请求。
- `pdd_repair_service_status` 返回 running（服务已开启）、busy（正在处理队列）、retrying（上次队列检查失败，改为每 10 秒重试检查，恢复后每 30 秒检查）和 blockedAccounts（需检查登录的账号数）。账号登录或验证完成后需点击「检查账号」。无需反复启动服务或重新提交任务。
- 用 `pdd_get_drama` 核对作品及集序。用 `pdd_next_repair` 领取任务、下载原片。剪辑完成后复看、验收，按实际版本记录修改方案。全部问题集验收完成后用 `pdd_handoff_episode` 交接。交接表示进入队列，最终结果以平台回执为准。版本变化应重新验收。
- 回执未知时先查 `pdd_list_repairs`、`pdd_review_episode` 或 `pdd_review_bindings`。有历史任务先用 `pdd_recover_repair_task` 核对恢复条件，避免重复提交或创建。
- 整剧审核失败且确需重建时，必须取得针对该剧的删除和重建授权。用 `pdd_queue_rebuild` 提交 accountKey、uid、原 topic、confirmed 为 true 和按集号升序的完整 batch。每项包含 position、feedId、sha、declaration。须使用验收版本和真实内容声明。由后台核齐全集后执行。删除原剧不可撤销。已经开始重建的任务走恢复流程。
