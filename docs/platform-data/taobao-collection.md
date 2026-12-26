# 淘宝光合合集采集接口

登录与重试规则见[采集服务配置](../../README.md#采集服务配置)。

客户端按账号依次提交两个 JSON POST。示例为虚构数据。

## 1. 合集列表

`POST /api/b/taobao/collection/dramas`

[合集管理](https://creator.guanghe.taobao.com/page/unify/collection)按页面默认类型 `[1, 3]` 查询全部状态。每页 10 条，从第 1 页读到最后一页，检查总数、页码和合集 ID 唯一性。保留已上架和未上架的合集。

**只有 `status === 2 && recordStatus === 2 && auditStatus === 2` 时，`isOnline` 才为 true。** 缺值或未知编码均不算上架。原始编码保留，无法识别的展示名为 null。

```json
{
  "accountId": "10086",
  "accountName": "星辰影视传媒",
  "dramas": [
    {
      "seriesId": "1234567890123456",
      "seriesName": "云海来信",
      "collectionType": 3,
      "contentCount": 65,
      "totalEpisodeCount": 65,
      "status": 2,
      "statusName": "生效中",
      "recordStatus": 2,
      "recordStatusName": "已备案",
      "auditStatus": 2,
      "auditStatusName": "公域审核通过",
      "isOnline": true
    }
  ]
}
```

### 字段与枚举

取自 `mtop.taobao.gcm.collection.list.query` 的 `data.model.data[].collectionInfo`。状态使用原始数字，名称依据管理页筛选器和同一合集 ID 的列表行核对。保底审核状态不参与判断。

| 上报字段 | 来源与含义 |
| --- | --- |
| accountId / accountName | 采集账号 ID 和名称，均为字符串 |
| seriesId / seriesName | collectionId 转字符串 / title 合集名称 |
| collectionType | type 原始数字，实测 3 为短剧合集 |
| contentCount / totalEpisodeCount | contentCount 作品数 / episodeCount 总集数，未提供总集数时传 null |
| status / statusName | 1 未生效、2 生效中 |
| recordStatus / recordStatusName | -1 备案拒绝（筛选器称备案未通过）、0 未备案、1 备案中、2 已备案 |
| auditStatus / auditStatusName | -2 公域审核不通过、-1 合集违规、0 安全审核中、1 待公域审核、2 公域审核通过、3 公域审核中 |
| isOnline | 是否符合三项上架条件，布尔值 |

2026-12-22 核对 41 页、407 个不同合集，216 个满足上架条件。样本中有 1 个合集的三个值为 1、2、2，判为未上架。审核状态 -1、0、3 仅在筛选器中确认。

## 2. 合集详情播放量

`POST /api/b/taobao/collection/playbacks`

[合集分析 → 合集详情](https://creator.guanghe.taobao.com/page/unify/daren-overview?tab=collectionAnalysis) 按账号的「播放量统计周期」读取 `collectionDetail.timeRanges` 中对应的 `timeRangeEnd`，作为导出参数 `ds` 和上报截止日。若昨天尚未更新，取该周期最新可用日。

| 选项 | `timeRangeType` / `timeRangeTypeStr` | `cycle_code` | 上报日期 |
| --- | --- | --- | --- |
| 近 7 天（默认） | `7` | `7d` | 截止日前 6 天至截止日 |
| 昨天 | `1` | `1d` | `startDate` 和 `endDate` 均为截止日 |

用 `collection_detail` 创建导出任务，从第 1 页导出全部后续页，下载 Excel 后每行上报一条。无须按名称关联，保留零值及历史合集。

```json
{
  "accountId": "10086",
  "accountName": "星辰影视传媒",
  "startDate": "2026-12-14",
  "endDate": "2026-12-20",
  "metric": "consumePv",
  "playbacks": [
    {
      "seriesId": "1234567890123456",
      "playCount": 12500,
      "collectionConsumePv": 1300
    }
  ]
}
```

| 字段 | 含义 |
| --- | --- |
| startDate / endDate | 平台统计起止日，包含首尾两天，YYYY-MM-DD |
| metric | 固定为 consumePv |
| seriesId | Excel 的合集ID，字符串 |
| playCount | 合集内容查看次数，合集下所有内容查看次数之和 |
| collectionConsumePv | 合集流查看次数，仅统计通过合集入口进入的查看次数 |

两个查看指标分别保存，不相加。建议按账号、合集 ID、起止日期覆盖同一区间的数据，避免重复累加。报表与当前管理列表覆盖范围不同，行数不要求相同。

## 3. 统一响应

HTTP 2xx 且 `code = 0` 表示成功。列表上报失败时跳过播放量提交。播放量上报失败时保留已经导入的列表。

```json
{ "code": 0, "msg": "操作成功", "data": true }
```

## 平台上架失败与审核驳回原因

剧目上报的 `dramas[].failureReason` 是可选字符串。只传平台提供的非空原因，未取得时省略。播放量不传此字段，人工原因由后台单独维护。

2026-12-24 用 ego 核对。`mtop.taobao.gcm.collection.list.query` 按 `collectionId` 取 `collectionInfo`。已核对“备案未通过”筛选下 `recordStatus=-1` 的 `recordRejectReason`。备案中也会返回“审核中”，跳过。公域审核 `auditStatus=-2` 样本的 `contentAuditReasonDetail` 为空，不把备案原因当作独立的公域原因。
