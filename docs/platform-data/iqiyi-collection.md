# 爱奇艺漫剧采集接口

登录与重试规则见[采集服务配置](../../README.md#采集服务配置)。

客户端只采集漫剧，按账号先提交项目列表，成功后再提交累计播放量。两个接口均为 JSON POST。示例数据为虚构值。

在采集账号行点击「导出 JSON」会重新从爱奇艺读取数据，弹出保存窗口，取消后不写文件。导出无需配置或登录采集后台，也不会提交数据。一个文件包含账号 `accountId`、`accountName`、统计截止日 `asOfDate`、指标 `metric`（`cumulative`）和下文两个接口对应的 `dramas`、`playbacks` 数组。

## 1. 漫剧项目列表

`POST /api/b/iqiyi/collection/dramas`

[内容管理 → 漫剧 → 导出项目](https://creator.iqiyi.com/manage/comicPlay/album?pageNo=1)。每个项目一条，包括未上线和同名项目。

```json
{
  "accountId": "10086",
  "accountName": "星辰影视传媒",
  "dramas": [
    {
      "projectId": "100000001",
      "seriesName": "云海来信",
      "seriesId": "1234567890123456",
      "contentType": "漫剧",
      "projectStatus": 9,
      "projectStatusName": "已上线",
      "bossStatus": 0,
      "onlineType": 1,
      "canChargeFree": 0,
      "tags": "AI剧,原创",
      "chargeType": null,
      "paymentStatus": "免费",
      "releaseType": "全集",
      "canSwitchToFree": "否",
      "earliestFreeTime": null,
      "submitTime": "2026-12-01 10:00:00",
      "firstOnlineTime": "2026-12-02 12:00:00"
    }
  ]
}
```

| 字段 | Excel 列或取值 |
| --- | --- |
| projectId | 项目id，字符串 |
| seriesName | 项目标题 |
| seriesId | ID，字符串，空白传 null，和项目id 分开保存 |
| contentType | 固定为漫剧 |
| projectStatus / projectStatusName | 列表返回的项目状态整数 / Excel 项目状态原文 |
| bossStatus | 付费状态码，0 免费，1 付费 |
| onlineType | 上线类型码，1 全集，2 连载 |
| canChargeFree | 是否可转免，0 否，1 是，-1 表示 -- |
| tags | 标签 |
| chargeType / paymentStatus | chargeType / 付费状态 |
| releaseType / canSwitchToFree | 上线类型 / 是否可以转免 |
| earliestFreeTime | 最早可转免时间 |
| submitTime / firstOnlineTime | 提交时间 / 首次上线时间 |

### 项目状态枚举

每次采集通过 `GET /mp/comic-play/api/1.0/project/listNew` 读取 `data.list[].projectStatus`，按 `id` 对应 Excel 的项目id。以平台整数为准，中文仅供展示。新编码原样保留。项目 ID 或总数不一致时停止本次上报。

2026-12-22 核对页面的 `projectStatusOptions` 和 2,374 行导出数据。下表的「仅筛选器」表示本次账号没有对应项目。

| projectStatus | projectStatusName | 核对结果 |
| --- | --- | --- |
| 0 | 待提交 | 65 条 |
| 1 | 审核中 | 387 条 |
| 3 | 审核不上线 | 827 条 |
| 4 | 审核不通过 | 116 条 |
| 5 | 修改内容待提交 | 仅筛选器 |
| 6 | 修改内容审核中 | 仅筛选器 |
| 7 | 待备案 | 仅筛选器 |
| 8 | 待上线 | 56 条 |
| 9 | 已上线 | 734 条 |
| 10 | 已下线 | 189 条 |
| 13 | 待成片 | 仅筛选器 |

付费状态、上线类型、是否可转免的选项来自平台筛选器，样本只出现免费、全集、否。可选 Excel 列为空时传 null。

## 2. 漫剧累计播放量

`POST /api/b/iqiyi/collection/playbacks`

[作品数据 → 漫剧 → 数据明细 → 累计 → 导出数据](https://creator.iqiyi.com/stat?tab=manju)。请求使用平台的 `pgcType=manju` 和 `dateType=8`。按平台累计选项传入北京时间当天往前 3650 天至昨天的日期。每行直接转成一条记录，保留零值和同名行，客户端不匹配 ID、不合并、不计算每日增量。

```json
{
  "accountId": "10086",
  "accountName": "星辰影视传媒",
  "asOfDate": "2026-12-21",
  "metric": "cumulative",
  "playbacks": [
    {
      "seriesName": "云海来信",
      "playCount": 12345,
      "impressionCount": 98765,
      "commentCount": 12,
      "likeCount": 256
    }
  ]
}
```

| 字段 | 含义 |
| --- | --- |
| accountId / accountName | 采集账号 ID 和名称，两端均传字符串 |
| asOfDate | 平台累计查询截止日，北京时间昨天，YYYY-MM-DD |
| metric | 固定为 cumulative，表示累计值 |
| seriesName | 合集名称，报表未提供 ID |
| playCount | 累计播放量 |
| impressionCount | 累计展现量 |
| commentCount / likeCount | 累计评论量 / 点赞量 |

后端建议按统计截止日保存快照，同一合集不同日期的累计值不能相加。平台提示每日约 10 点更新昨日数据，可能延时。应用的定时任务默认在本机 09:00 执行，截止日不保证数据已更新完毕。

## 3. 统一响应

HTTP 2xx 且 `code = 0` 表示成功。业务失败时通过 `msg` 返回原因。

```json
{ "code": 0, "msg": "操作成功", "data": true }
```

## 平台上架失败与审核驳回原因

剧目上报的 `dramas[].failureReason` 是可选字符串。只传平台提供的非空原因，未取得时省略。播放量不传此字段，人工原因由后台单独维护。

2026-12-24 用 ego 核对。`project/listNew` 按 `id` 与导出 `项目id` 对齐。`projectStatus` 为 3（审核不上线）、4（审核不通过）、10（已下线）时取 `offlineReason`。三种均已见非空样本。待上线和已上线也可能有旧原因，跳过。
