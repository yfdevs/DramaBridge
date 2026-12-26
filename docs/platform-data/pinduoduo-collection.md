# 拼多多短剧采集接口

登录与重试规则见[采集服务配置](../../README.md#采集服务配置)。

**上架情况由后端自行判断。** 短剧管理列表没有上架字段。后端收齐同一 `accountId`、同一 `batchId` 的两份数据后，按 `seriesId`（平台 `topic_id`）关联。**只要播放量列表中存在这部剧，就证明已上架，即使 `playCount` 为 0。** 审核通过不能证明已上架。未出现的剧不直接判为下架。客户端不按剧名匹配，不生成上架字段。

## 采集范围

在拼多多的采集账号页登录，可手动执行或按账号配置定时任务。账号 ID 可填写实例手机号以复用登录状态。每个账号独立执行，主播 UID 从平台读取，无需手填。

| 步骤 | 平台 POST 接口 | 请求与响应 |
| --- | --- | --- |
| [签约主播](https://mcn.pinduoduo.com/home/management) | `/api/cafe/anchor/list_signed_anchors` | 按 `page`、`page_size` 翻页，从 `result.model[]` 取 `anchor_uid`，跳过 `shortPlayAuthorOrIng=false`。直接请求返回 1050001 时，读取同账号管理页面的响应。 |
| [全部短剧](https://mcn.pinduoduo.com/home/creator/shortplayManage) | `/mms/gaia/topic/list` | 逐主播请求，页面参数 `uid` 对应请求体 `anchor_uid`。首屏 `page_context=null`，之后取 `result.topic_list[]` 末条的 `page_context`，直到 `result.has_more=false`，核对 `result.total_count`。 |
| [短剧数据](https://mcn.pinduoduo.com/home/shortplayData) | `/mms/gaia/topic/statistic/list` | 机构范围，每个账号只采一次。从 `page=1` 开始，每页 `page_size=100`，读取 `result.list[]` 直到收齐 `result.total`。保留累计有效播放量，无需按天合并。 |

短剧请求使用平台“全部短剧”的参数 `include_status=[0,3,1,2]`、`tab_type=1`、`need_show_offline=false`、`wait_online=false`。实测指定 100 条仍每页返回 10 条。一次完整核对中，短剧 102 页共 1,013 条，播放量 6 页共 574 条，其中 41 条为零播放。数量随账号和时间变化。

## 后端请求示例

两份数据完整后依次提交，成功响应示例为 `{"code":0,"data":true}`。第一份失败不发第二份，第二份失败时后端应保留批次未完成状态。重新采集生成新的 `batchId`。示例数据为虚构值。

### 短剧列表

`POST /api/b/pinduoduoDramaRpa/collection/dramas`

```json
{
  "accountId": "demo",
  "accountName": "示例机构",
  "batchId": "75583db7-3ded-44b2-b76a-8a3be764d193",
  "collectedOn": "2026-12-21",
  "anchorUids": ["90001"],
  "dramas": [
    {
      "anchorUid": "90001",
      "seriesId": "70001",
      "seriesName": "春风来信",
      "status": 1,
      "statusName": "审核通过",
      "totalEpisodeCount": 30,
      "updatedEpisodeCount": 30
    }
  ]
}
```

### 播放量列表

`POST /api/b/pinduoduoDramaRpa/collection/playbacks`

```json
{
  "accountId": "demo",
  "accountName": "示例机构",
  "batchId": "75583db7-3ded-44b2-b76a-8a3be764d193",
  "collectedOn": "2026-12-21",
  "metric": "total_view_count",
  "playbacks": [
    {
      "seriesId": "70001",
      "seriesName": "春风来信",
      "playCount": 0,
      "publishDate": "2026-12-20",
      "shortPlayAuditStatus": 1
    }
  ]
}
```

本例中后端应将 `70001` 判为已上架。

## 字段与枚举

| 后端字段 | 平台字段或来源 | 中文含义 |
| --- | --- | --- |
| accountId / accountName | 本地采集账号 | 账号 ID / 账号名称 |
| batchId / collectedOn | 客户端生成 | 本次批次 ID / 北京时间采集日期 |
| anchorUids / anchorUid | anchor_uid | 本次主播 UID 列表 / 单部剧所属主播 UID，均用字符串表示 |
| seriesId / seriesName | topic_id / title | 短剧 ID（字符串）/ 剧名 |
| status / statusName | status / 管理页筛选项 | 数字审核状态 / 展示名 |
| totalEpisodeCount / updatedEpisodeCount | plan_count / feeds_count | 计划集数 / 已更新集数，后者缺失传 null |
| playCount | total_view_count | 累计有效播放量，取自短剧数据页，不使用管理列表的 topic_view_count |
| publishDate | publish_date | 发布日期，缺失传 null |
| shortPlayAuditStatus | short_play_audit_status | 播放量接口的审核状态，缺失传 null。实测仅见数字 1，含义未独立核实，原样传递 |

逐项切换短剧管理页筛选条件，按实际请求的 `include_status` 与列表响应的 `status` 核对。未知值保留原数字，`statusName` 传 null。播放量接口的审核字段不套用此表。

| status | statusName |
| --- | --- |
| 0 | 待完结 |
| 1 | 审核通过 |
| 2 | 审核失败 |
| 3 | 审核中 |

## 平台上架失败与审核驳回原因

剧目上报的 `dramas[].failureReason` 是可选字符串。只传平台提供的非空原因，未取得时省略。播放量不传此字段，人工原因由后台单独维护。

2026-12-24 用 ego 核对。`/mms/gaia/topic/list` 按 `anchor_uid` 和 `topic_id` 定位，`status=2` 时取 `reject_tips`。已核实审核失败样本。播放量的 `short_play_audit_status` 和是否上架不参与判断。
