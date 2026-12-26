# QQ 漫剧采集接口

登录与重试规则见[采集服务配置](../../README.md#采集服务配置)。

在 QQ 漫剧采集账号页登录，可手动运行或按账号配置定时任务。各账号独立采集。先校验完整剧目列表与播放量文件，再依次调用两个上报接口。成功响应示例为 `{"code":0,"data":true}`。

### 排查采集耗时

「采集状态」列显示当前步骤。「剧目 2/37」表示正在读取第 2 页，「查驳回 3」表示正在查询第 3 部有驳回剧集的漫剧。登录检查只更新登录状态。切回采集页时，页面会重新读取仍在进行的任务。「上次采集」显示该账号最近一次完整导入成功的本机时间。

取消勾选账号后，点击「上报记录」，返回上一级并打开 `logs/app-YYYY-MM-DD.json`。按时间和账号尾号找到「QQ 漫剧采集开始」，复制 `runId`，在文件中搜索同一编号。手动和定时采集各有独立编号。单独打开登录窗口和定时保活的消息不属于采集任务。

- `stage` 是当前步骤，`stageMs` 是该步骤已用毫秒数，`elapsedMs` 是从排队起的总耗时。进入下一步时，`previousStage` 和 `previousStageMs` 记录上一步及其耗时。同一步持续 60 秒会记录一次提醒，等待用户登录或验证时记为普通信息。提醒不会中断任务或重新提交。
- 登录阶段记录是否复用窗口、登录状态变化、浏览器断开或登录页解绑、程序是否请求释放登录页。看到「平台登录校验通过」才说明只读接口已通过校验。浏览器断开本身无法证明是谁关闭了窗口。
- 读取阶段可核对剧目页码、行数、驳回详情读取失败数、播放量日期区间、报表大小与解析条数。先查「剧目上报已确认」，再查「播放量上报已确认」。看到「采集导入成功」表示两次上报均已收到成功响应。
- 「上报未收到响应」表示结果待核实。上报记录在请求发出前保存，不能据此确认导入成功。先核对后台再决定是否重试。

跨电脑排查见[远程日志诊断](../mcp-diagnostics.md#查错误)。

账号的「播放量统计周期」按北京时间计算。「昨天」只导出昨天，`startDate` 与 `endDate` 相同。「近 7 天」（默认）截至昨天，包含首尾日期，连续两天采集的区间有 6 天重叠。建议按账号、剧目 ID、起止日期保存，重复采集同一区间时覆盖，不跨区间直接累加。

两份数据均使用平台剧目 ID 作为 `seriesId`，全程保留字符串精度。账号 ID 和名称来自本地采集账号。以下示例数据为虚构值。

## 漫剧列表

[漫剧管理](https://aishortdrama.qq.com/cpplatform#/drama?page_size=16) 调用 `POST /api/cpplatform/drama/list/v1`，请求体为 `{"page":1,"page_size":100}`。响应顶层包含 `dramas[]` 和 `total`。实测请求 500 条时平台返回 100 条，采集按 100 条翻页，核对总数并检查重复 ID。一次完整采集共 37 页、3,603 部。

`POST /api/b/qq/collection/dramas`

```json
{
  "accountId": "demo",
  "accountName": "示例工作室",
  "dramas": [
    {
      "seriesId": "700000000000000001",
      "seriesName": "春风来信",
      "totalEpisodeCount": 60,
      "uploadedEpisodeCount": 60,
      "publishedEpisodeCount": 48,
      "approvalStatus": 2,
      "approvalStatusName": "已通过",
      "hasBeenVisible": true,
      "expectedOnlineTime": "0",
      "displayStatusName": "已上线",
      "isOnline": true,
      "episodeAggStatus": 6,
      "episodeAggStatusName": "剧集部分已上架",
      "updateStatus": 1,
      "updateStatusName": "已完结"
    }
  ]
}
```

| 平台字段 | 后端字段 | 含义 |
| --- | --- | --- |
| drama_id / title | seriesId / seriesName | 剧目 ID / 剧名 |
| episode_count | totalEpisodeCount | 总集数 |
| uploaded_episode_count / published_episode_count | uploadedEpisodeCount / publishedEpisodeCount | 已上传 / 已上架集数 |
| approval_status | approvalStatus / approvalStatusName | 剧目审核与上架状态码 / 名称 |
| has_been_visible | hasBeenVisible | 是否曾对外可见 |
| expected_online_time | expectedOnlineTime | 预约上线时间，秒级时间戳字符串，0 表示未设置，缺失传 null |
| episode_agg_status | episodeAggStatus / episodeAggStatusName | 剧集汇总状态码 / 名称 |
| update_status | updateStatus / updateStatusName | 更新状态码 / 名称 |

### 上架判断与枚举

按工作台的枚举定义、剧目卡片展示逻辑及原始列表响应核对。**仅 `approvalStatus === 2 && hasBeenVisible === true` 为已上线。** `displayStatusName` 为剧目对外展示状态，不使用剧集汇总状态或已上架集数推断上架。实测 3,450 部已上线，还有 57 部曾对外可见、当前已下架。

| approvalStatus | approvalStatusName | displayStatusName | isOnline |
| ---: | --- | --- | --- |
| 0 | 未知 | 未知 | null |
| 1 | 审核中 | 审核中 | false |
| 2 | 已通过 | 曾可见为已上线，否则为发布中 | 取 hasBeenVisible |
| 3 | 已拒绝 | 已拒绝 | false |
| 4 | 已下架 | 已下架 | false |
| 5 | 待上架 | 待上架 | false |
| 6 | 预约待上线 | 预约时间已到为待上线，否则为预约待上线 | false |

- 剧集汇总状态为 0 未指定、1 剧集已全部上架、2 剧集审核未通过、3 剧集审核中、4 暂无剧集、5 剧集待上架、6 剧集部分已上架、7 剧集已下架。当剧目状态为 6 且剧集状态为 1 时，平台显示“剧集已就绪”。
- 更新状态为 0 未知、1 已完结、2 连载中。
- 本次原始列表中出现的剧目码为 1、2、4、5，剧集码为 1、2、3、5，更新码为 1。其余已列值来自平台前端枚举。新增未知码保留原数字，映射名称传 null，未知剧目码的 isOnline 也传 null。

## 区间有效播放量

[数据中心](https://aishortdrama.qq.com/cpplatform#/data-center) 的“单剧区间表现”先请求 `POST /api/cpplatform/playdata/drama_ranking/v1` 第一页，核对响应的 `start_date`、`end_date` 和 `total`。随后调用 `POST /api/cpplatform/playdata/drama_ranking/export/v1`，传入以下参数。

```json
{"start_date":"2026-12-15","end_date":"2026-12-21","sort_field":1,"desc":true}
```

响应中的 `file_name` 标明区间，`file_data` 为 Base64 编码的 UTF-8 CSV。客户端解码后直接转为 JSON，不按天合并、不按剧名匹配。示例区间实测 2,636 条，其中 429 条零播放，合计 3,181,989 次有效播放，与数据中心一致。

`POST /api/b/qq/collection/playbacks`

```json
{
  "accountId": "demo",
  "accountName": "示例工作室",
  "startDate": "2026-12-15",
  "endDate": "2026-12-21",
  "metric": "valid_play_count",
  "playbacks": [
    {
      "seriesId": "700000000000000001",
      "seriesName": "春风来信",
      "rank": 1,
      "playCount": 451914,
      "favoriteCount": 1027,
      "likeCount": 1616
    }
  ]
}
```

| CSV 列 | 后端字段 | 含义 |
| --- | --- | --- |
| 剧目ID / 剧名 | seriesId / seriesName | 对应列表的 drama_id / title |
| 排名 | rank | 区间排名 |
| 有效播放量 | playCount | 区间有效播放次数，保留 0 |
| 收藏量 / 点赞量 | favoriteCount / likeCount | 区间收藏与点赞次数 |

## 平台上架失败与审核驳回原因

剧目上报的 `dramas[].failureReason` 是可选字符串。只传平台提供的非空原因，未取得时省略。播放量不传此字段，人工原因由后台单独维护。

2026-12-24 用 ego 核对。`drama/list/v1` 的 `approval_status=3` 取 `failure_reason`，当前账号未见整剧拒绝样本。`episode_agg_status=2` 或 `rejected_episode_count>0` 时以 `drama_id` 请求 `episode/list/v1`，按页面参数取前 1000 集。已核实 `episodes[].approval_status=3` 时 `strike_reason` 有值，附 `episode_index`。备用 `failure_reason` 暂未见非空样本。详情请求失败仍保留整剧原因。
