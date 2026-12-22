# 快手短剧采集接口

两个接口均按账号批量提交 JSON。客户端先上报短剧列表，成功后再上报播放量。**只有短剧列表传 `seriesId`，播放量由后端根据账号和剧名关联短剧 ID。**

以下为客户端已采用的接口约定，后端待实现和联调。示例数据为虚构值。

## 1. 短剧列表

`POST /dramaAiRpa/kuaishou/collection/dramas`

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
      "seriesAuditStatusName": "发布成功",
      "contentType": "漫剧",
      "totalEpisodeCount": 80
    },
    {
      "seriesId": "138246867",
      "seriesName": "重生之逆袭人生",
      "seriesStatus": 2,
      "seriesStatusName": "已下架",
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
| `dramas[].seriesAuditStatusName` | String | 审核状态名称，与上架状态分别记录 |
| `dramas[].contentType` | String | 内容类型 |
| `dramas[].totalEpisodeCount` | Integer | 总集数 |

### 上架状态枚举

| seriesStatus | seriesStatusName |
| --- | --- |
| 1 | 已上架 |
| 2 | 已下架 |
| 3 | 上架中 |
| 4 | 下架中 |
| 5 | 预约上架 |
| 6 | 预约下架 |

## 2. 播放量

`POST /dramaAiRpa/kuaishou/collection/playbacks`

按北京时间统计截至昨天的 7 个完整自然日，包含起止日期。客户端在同一账号内按剧名汇总，保留日报明细。即使剧名未出现在短剧列表中，也照常上报。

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
