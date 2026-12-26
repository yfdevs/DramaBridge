# 抖音与红果漫剧采集

登录与重试规则见[采集服务配置](../../README.md#采集服务配置)。

在抖音平台的采集账号页登录，可手动运行或按账号定时运行。同一机构采集一份漫剧列表、两份独立的播放量。每次采集生成一个 `batchId`，先校验三份数据，再提交列表，最后分别提交抖音和红果播放量。

| 来源 | playCount 含义 | 其他字段 |
| --- | --- | --- |
| douyin | 抖音平台当前累计播放量 `server_vv_all` | `collectedAt` 为读取完成时间，`periodPlayCount` 为同一查询区间内的新增播放量 |
| hongguo | 红果短剧所选区间新增播放量 `server_vv` | `startDate` 至 `endDate`，包含首尾两日 |

**两端对齐的是查询区间。** 取北京时间昨天和两端可用数据更新日中的最早一天为截止日，账号选择「近 7 天」（默认）时往前推 6 天作为起始日，选择「昨天」时起止日相同。实测抖音概览没有返回更新日期，红果概览返回 `date`。例如 2026-12-22 采集时，红果更新至 12 月 20 日，选择「昨天」时两端都只查 12 月 20 日，选择「近 7 天」时都查 12 月 14 日至 20 日。

抖音的累计字段随采集时间变化。实测切换同一作品的历史查询日期，新增值变化而累计值相同。**不要把抖音累计值当成 endDate 当日的历史快照。** 如需比较两端新增，使用抖音 `periodPlayCount` 和红果 `playCount`。同一区间重复采集建议覆盖，滚动 7 天区间不可直接相加。

## 后端调用

成功响应示例为 `{"code":0,"data":true}`。示例为虚构数据。

### 第一次请求，导入漫剧列表

`POST /api/b/douyin/collection/dramas`

```json
{
  "accountId": "demo",
  "accountName": "示例机构",
  "batchId": "d7d97560-e19e-4eeb-aed2-54c820b81607",
  "dramas": [
    {
      "seriesId": "7700000000000000001",
      "seriesName": "春风来信",
      "totalEpisodeCount": 60,
      "verifyStatus": 2,
      "verifyStatusName": "审核通过",
      "onShelfAuditStatus": 3,
      "onShelfAuditStatusName": "审核通过",
      "douyinPublishStatus": 2,
      "douyinPublishStatusName": "已发布",
      "douyinOnline": true,
      "hongguoPublishStatus": 2,
      "hongguoPublishStatusName": "已发布",
      "hongguoOnline": true
    }
  ]
}
```

### 第二次请求，导入抖音播放量

`POST /api/b/douyin/collection/playbacks`

```json
{
  "accountId": "demo",
  "accountName": "示例机构",
  "batchId": "d7d97560-e19e-4eeb-aed2-54c820b81607",
  "source": "douyin",
  "metric": "server_vv_all",
  "startDate": "2026-12-14",
  "endDate": "2026-12-20",
  "collectedAt": "2026-12-22T06:30:00.000Z",
  "playbacks": [
    {
      "seriesId": "7700000000000000001",
      "seriesName": "春风来信",
      "douyinAlbumId": "7710000000000000002",
      "playCount": 528000,
      "periodPlayCount": 23870
    }
  ]
}
```

### 第三次请求，导入红果播放量

`POST /api/b/douyin/collection/playbacks`

```json
{
  "accountId": "demo",
  "accountName": "示例机构",
  "batchId": "d7d97560-e19e-4eeb-aed2-54c820b81607",
  "source": "hongguo",
  "metric": "server_vv",
  "startDate": "2026-12-14",
  "endDate": "2026-12-20",
  "playbacks": [
    {
      "seriesId": "7700000000000000001",
      "seriesName": "春风来信",
      "playCount": 37912
    }
  ]
}
```

后端按 `accountId + batchId + source` 区分两份报表，按 `seriesId` 关联剧目。两份报表应分别保存，同一部剧可同时出现在两端。列表失败则停止提交。列表成功后，即使抖音播放量提交失败，仍会尝试提交红果，并报告失败来源。

## 列表与状态

[正片管理的漫剧页](https://www.shortdramas.com/page/copyright/book-manage?tab=motion_comic) 的导出操作由页面分批请求 `GET /api/playlet/book/list/v1`，`genre=15`，`page_index` 从 0 开始，`page_size=50`。读取 `data.list[]` 并校验 `data.total`。实测 27 页共 1,329 部。

| 后端字段 | 平台字段 | 中文含义 |
| --- | --- | --- |
| accountId / accountName | 本地采集账号 | 账号 ID / 名称 |
| seriesId | 列表 id、播放量 playlet_id | 两端共用的漫剧 ID，字符串 |
| seriesName | content.book_name、playlet_name | 漫剧名称 |
| totalEpisodeCount | content.final_chapter_number | 承诺总集数 |
| douyinAlbumId | 抖音播放量 series_id | 抖音作品专辑 ID，字符串，区别于漫剧 ID |
| verifyStatus | content.verify_status | 剧壳审核状态 |
| onShelfAuditStatus | content.on_shelf_audit_status | 正片审核状态 |
| douyinPublishStatus | content.douyin_publish_status | 抖音发布状态 |
| hongguoPublishStatus | content.fanqie_publish_status | 红果发布状态 |

### 独立判断上架

根据平台 BookManage 页面渲染、导出枚举与列表原始码核对。两端各自使用发布状态。剧壳、正片审核通过均不能单独证明已上架。原始码按数字传递，中文字段单独加 Name，未知码保留原值，映射名和对应上架结论传 null。

| 数字码 | 剧壳审核 | 正片审核 | 两端各自的发布状态 | douyinOnline 或 hongguoOnline |
| ---: | --- | --- | --- | --- |
| 0 | 未核实 | 未核实 | 页面显示 `-` | null |
| 1 | 审核中 | 审核中 | 未发布 | false |
| 2 | 审核通过 | 审核不通过 | 已发布 | true |
| 3 | 审核不通过 | 审核通过 | 已下架 | false |

本次列表中抖音已发布 852 部，红果已发布 868 部。播放量报表包含历史作品，两份报表的行数无需等于当前上架数。

## 导出流程与校验

[抖音数据](https://www.shortdramas.com/page/copyright/data-center) 使用正片数据，[红果数据](https://www.shortdramas.com/page/copyright/data-center-fanqie) 使用红果短剧。平台通过多次 JSON 请求组装导出明细，采集脚本直接读取这些接口。两端分别查询，均限定漫剧和成品剧。

1. `POST /api/playlet/data_analysis/selected_playlet/list/v1` 读取 `data.playlet_brief_infos[].playlet_id`。传 `genre=15`、`playlet_type=1`，仅红果加 `playlet_source=1`。
2. `POST /api/playlet/metric/overview/v1` 使用 `data_source=2` 和日粒度，取 `data.metrics[]` 中的更新日期及区间新增播放量。指标按 `meta.key` 定位，读取 `data.value`。
3. `POST /api/playlet/rank/list/v1` 使用平台字段 `date_source=2`，按发布时间倒序，读取 `data.playlet_ranks[]`。一次最多传 100 个作品 ID，每批从 `offset=0` 读取，`limit=100`，核对本批 `data.total`。实测红果直接跨页查询出现重复，按 ID 分批后得到 1,007 个不同作品。
4. 抖音从每条明细的 `metrics` 取累计和新增。红果导出只有点击率、完播率等指标，没有分剧播放量。因此对导出中的每个作品单独调用概览接口，`playlet_ids` 只传一个 ID，取 `server_vv`。每批最多并发 3 个请求，千部作品可能需要数分钟。
5. 保留零播放记录。两端分别核对作品 ID 和区间新增之和。缺失播放量、ID 重复、数量不全或新增合计与概览不符时停止上传，避免把缺失数据记成 0。

### 实测核对

2026-12-14 至 2026-12-20 的抖音明细共 1,012 条，区间新增 17,623,304 次。红果共 1,007 条，含 359 条零播放，逐部查询合计 38,873,710 次。两端新增分别与各自的概览一致。抖音累计为读取时的快照，不参与区间新增校验。

## 平台上架失败与审核驳回原因

剧目上报的 `dramas[].failureReason` 是可选字符串。只传平台提供的非空原因，未取得时省略。播放量不传此字段，人工原因由后台单独维护。

2026-12-24 用 ego 核对。`book/list/v1` 按 `id` 读取 `content`。壳审核 `verify_status=3` 取 `book_rejection_reason`，正片 `on_shelf_audit_status=2` 取 `on_shelf_rejection_reason`，两者去重合并。驳回且两项均空时取 `verify_detail.detail`。已见壳拒因和正片失败时的详情，未见非空的正片专用字段。两端发布状态不用于推断原因。
