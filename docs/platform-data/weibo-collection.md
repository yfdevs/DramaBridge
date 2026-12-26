# 微博短剧列表与播放量采集

登录与重试规则见[采集服务配置](../../README.md#采集服务配置)。

在微博采集账号页登录，可手动执行或按账号配置定时任务。每个登录账号独立采集，覆盖当前机构下的全部发布账号。两份数据按 `seriesId`（微博 `cluster_id`）关联，客户端不按剧名匹配。长 ID 一律使用字符串。

先采集并校验两份数据，再提交合集列表，列表成功后提交播放量。成功响应示例为 `{"code":0,"data":true}`。示例中的账号和剧名为虚构值。

## 合集列表

[合集管理](https://duanju.mcn.weibo.com/content/series) 调用 `GET https://api-duanju.weibo.com/creator/album/list`。从 `page=1` 开始，账号、关键词、完结、日期、状态筛选均留空。实测每页 1,000 条可用，采集使用每页 500 条，按 `data.total` 翻页并检查重复 ID。本次共 764 部，两页分别取到 500 部和 264 部。

平台成功时 `status=0`，分页信息在 `data.page`、`data.page_size`、`data.total`，合集数组在 `data.list`。**合集状态取每条记录的 status，与响应最外层的 status 含义不同。**

`POST /api/b/weibo/collection/dramas`

```json
{
  "accountId": "demo",
  "accountName": "示例机构",
  "dramas": [
    {
      "seriesId": "5370000000000001",
      "albumId": "12345",
      "seriesName": "春风来信",
      "authorUid": "8000000001",
      "authorName": "示例剧场",
      "totalEpisodeCount": 36,
      "audienceType": "女频",
      "status": 6,
      "statusName": "已上线",
      "isOnline": true
    }
  ]
}
```

| 后端字段 | 微博字段 | 中文含义 |
| --- | --- | --- |
| accountId / accountName | 本地采集账号 | 登录账号 ID / 账号名称 |
| seriesId / albumId | cluster_id / id | 两份数据共用的合集 ID / 管理列表内部 ID |
| seriesName | name | 合集名称 |
| authorUid / authorName | pub_uid / pub_name | 发布账号 UID / 名称 |
| totalEpisodeCount / audienceType | total_num / audience_type | 总集数 / 受众类型 |
| status / statusName | status / 筛选枚举 | 数字状态码 / 中文展示名 |

根据微博合集管理页 SeriesList 的筛选项和原始列表响应核对，五类数量均与首页 `data.count_info` 一致。上架判断只使用数字码，未知状态保留原码，`statusName` 和 `isOnline` 均传 null。

| status | statusName | isOnline | count_info 字段 | 实测数量 |
| ---: | --- | --- | --- | ---: |
| 0 | 草稿 | false | draft | 43 |
| 2 | 上线中 | false | review | 1 |
| -1 | 审核驳回 | false | reject | 4 |
| 6 | 已上线 | true | online | 706 |
| -2 | 已下架 | false | offline | 10 |

## 分剧播放量

[数据中心](https://duanju.mcn.weibo.com/) 的分剧数据使用平台默认范围，全部发布账号、不限日期。请求一次 `GET https://api-duanju.weibo.com/creator/datacenter/album_list?page=1` 读取 `data.total` 和 `data.end_date`，再用同一路径的 `?export=1` 直接下载 UTF-8 CSV，不逐页取播放量。

本次导出 736 条，与分剧数据总数一致。播放量取导出列“播放量”（列表对应 `vv`），不取昨日新增、管理列表的 play_count 或首页趋势。保留导出的所有记录，不按天累加，不用播放量记录是否存在判断上架。

`POST /api/b/weibo/collection/playbacks`

```json
{
  "accountId": "demo",
  "accountName": "示例机构",
  "asOfDate": "2026-12-21",
  "metric": "vv",
  "playbacks": [
    {
      "seriesId": "5370000000000001",
      "seriesName": "春风来信",
      "authorUid": "8000000001",
      "playCount": 603130,
      "repostCount": 45,
      "commentCount": 78,
      "likeCount": 1518
    }
  ]
}
```

| 后端字段 | 数据来源 | 含义 |
| --- | --- | --- |
| asOfDate | data.end_date | 平台数据截止日 |
| seriesId | 合集ID | 将 `="5370000000000001"` 还原为纯数字字符串，避免精度丢失 |
| seriesName / authorUid | 合集名称 / 作者UID | 合集名 / 发布账号 UID |
| playCount | 播放量 | 平台导出的播放次数，0 保留 |
| repostCount / commentCount / likeCount | 转发数 / 评论数 / 点赞数 | 三项互动次数 |

## 平台上架失败与审核驳回原因

剧目上报的 `dramas[].failureReason` 是可选字符串。只传平台提供的非空原因，未取得时省略。播放量不传此字段，人工原因由后台单独维护。

2026-12-24 用 ego 核对。`/creator/album/list` 的 `status=-1` 时以 `id` 查询 `/creator/album/info`，核对 `detail_info.id`、`cluster_id` 和驳回状态。已见 `video_list[]` 内 `albuminfo_id` 相符、`status=-1` 的 `reject_reason`，附 `index_num`。整剧 `detail_info.reject_reason` 暂未见非空样本。详情请求失败或 ID 不匹配时跳过原因。
