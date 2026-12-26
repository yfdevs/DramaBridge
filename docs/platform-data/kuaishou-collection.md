# 快手短剧采集接口

登录与重试规则见[采集服务配置](../../README.md#采集服务配置)。

两个接口均按账号批量提交 JSON。客户端先上报短剧列表，成功后再上报播放量。**只有短剧列表传 `seriesId`，播放量由后端根据账号和剧名关联短剧 ID。**

示例数据为虚构值。

## 1. 短剧列表

`POST /api/b/kuaishou/collection/dramas`

每次提交该账号的全部短剧，每部剧一条。上架状态反映采集时刻。

```json
{
  "accountId": "10086",
  "accountName": "星辰影视传媒",
  "dramas": [
    {
      "seriesId": "138246866",
      "seriesName": "开局继承亿万家产",
      "seriesStatus": 1,
      "seriesStatusName": "已上架",
      "seriesAuditStatus": 4,
      "seriesAuditStatusName": "发布成功",
      "contentType": "漫剧",
      "totalEpisodeCount": 80
    },
    {
      "seriesId": "138246867",
      "seriesName": "重生之逆袭人生",
      "seriesStatus": 2,
      "seriesStatusName": "已下架",
      "seriesAuditStatus": 4,
      "seriesAuditStatusName": "发布成功",
      "contentType": "短剧",
      "totalEpisodeCount": 60
    }
  ]
}
```

### 请求字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `accountId` | String | 采集账号 ID |
| `accountName` | String | 采集账号名称 |
| `dramas` | Array | 短剧列表 |
| `dramas[].seriesId` | String | 快手短剧 ID，保留前导零 |
| `dramas[].seriesName` | String | 短剧名称 |
| `dramas[].seriesStatus` | Integer | 上架状态编码 |
| `dramas[].seriesStatusName` | String | 上架状态名称 |
| `dramas[].seriesAuditStatus` | Integer | 审核状态编码 |
| `dramas[].seriesAuditStatusName` | String | 审核状态名称，与上架状态分别记录 |
| `dramas[].contentType` | String | 内容类型 |
| `dramas[].totalEpisodeCount` | Integer | 总集数 |

### 上架状态枚举

每次采集请求 `POST /rest/ad/native/series/enum/suggest`，分别使用 `data.enumMap.seriesStatus` 和 `data.enumMap.seriesAuditStatus` 将 Excel 文案转换为数字编码。0 仅用于「全部」筛选。若名称缺失或对应多个编码，停止本次上报。以下是 2026-12-22 核对的平台字典。

| seriesStatus | seriesStatusName |
| --- | --- |
| 1 | 已上架 |
| 2 | 已下架 |
| 3 | 上架中 |
| 4 | 下架中 |
| 5 | 预约上架 |
| 6 | 预约下架 |

### 审核状态枚举

| seriesAuditStatus | seriesAuditStatusName |
| --- | --- |
| 1 | 待提交 |
| 2 | 审核中 |
| 3 | 发布中 |
| 4 | 发布成功 |
| 5 | 审核未通过 |

## 2. 播放量

`POST /api/b/kuaishou/collection/playbacks`

账号的「播放量统计周期」按北京时间计算。以 12 月 22 日采集为例，「昨天」仅取 12 月 21 日，「近 7 天」（默认）取 12 月 15 日至 21 日，包含首尾两日。单日上报的 `startDate` 与 `endDate` 相同。

客户端在同一账号内按剧名汇总，保留日报明细。即使剧名未出现在短剧列表中，也照常上报。

```json
{
  "accountId": "10086",
  "accountName": "星辰影视传媒",
  "startDate": "2026-12-14",
  "endDate": "2026-12-20",
  "playbacks": [
    {
      "seriesName": "开局继承亿万家产",
      "playCount": 28000,
      "daily": [
        { "date": "2026-12-14", "playCount": 1000 },
        { "date": "2026-12-15", "playCount": 2000 },
        { "date": "2026-12-16", "playCount": 3000 },
        { "date": "2026-12-17", "playCount": 4000 },
        { "date": "2026-12-18", "playCount": 5000 },
        { "date": "2026-12-19", "playCount": 6000 },
        { "date": "2026-12-20", "playCount": 7000 }
      ]
    },
    {
      "seriesName": "重生之逆袭人生",
      "playCount": 800,
      "daily": [
        { "date": "2026-12-19", "playCount": 300 },
        { "date": "2026-12-20", "playCount": 500 }
      ]
    }
  ]
}
```

### 请求字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `accountId` | String | 采集账号 ID |
| `accountName` | String | 采集账号名称 |
| `startDate` | String | 统计开始日期，YYYY-MM-DD |
| `endDate` | String | 统计结束日期，YYYY-MM-DD |
| `playbacks` | Array | 播放量列表，账号没有日报时传空数组 |
| `playbacks[].seriesName` | String | 快手报表中的短剧名称 |
| `playbacks[].playCount` | Long | 该剧名在统计区间内的播放量合计 |
| `playbacks[].daily` | Array | 报表中实际存在的明细，缺失日期不补零 |
| `playbacks[].daily[].date` | String | 播放日期，YYYY-MM-DD |
| `playbacks[].daily[].playCount` | Long | 该行播放量，保留明确的 0 |

### 后端关联与去重建议

- 用 `accountId + seriesName` 查找短剧。同名同日的多行明细都会保留并计入合计。遇到重名或找不到对应短剧时，保留待核对数据，避免误归属。
- 确认短剧 ID 后，按账号、短剧 ID 和日期覆盖更新每日播放量，避免重复累加相邻采集窗口中的数据。

## 3. 统一响应

两个接口均以 HTTP 2xx 且 `code = 0` 表示成功。业务失败时通过 `msg` 返回原因。

```json
{
  "code": 0,
  "msg": "操作成功",
  "data": true
}
```

列表提交失败时，客户端跳过播放量提交。播放量提交失败时，已导入的列表保留。

## 平台上架失败与审核驳回原因

剧目上报的 `dramas[].failureReason` 是可选字符串。只传平台提供的非空原因，未取得时省略。播放量不传此字段，人工原因由后台单独维护。

2026-12-24 用 ego 核对。导出审核状态按当前 `seriesAuditStatus` 字典匹配。仅对审核码 5（审核未通过）逐条请求 `POST /rest/ad/native/series/content/manage/info/auditFailReason`，请求体用导出 `seriesId`。已核对同 ID 审核页的 `data.seriesFailReason.failReason` 和 `episodeFailReasonList[]` 中的 `title`、`failReason`。详情请求失败时跳过该条原因。上架状态码 5 表示预约上架，不触发查询。
