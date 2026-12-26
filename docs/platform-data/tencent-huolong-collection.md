# 腾讯火龙专辑与播放量采集

登录与重试规则见[采集服务配置](../../README.md#采集服务配置)。

在腾讯火龙的采集账号页添加账号并登录，支持手动运行和按账号定时运行。每个账号使用独立登录状态。客户端先收齐两份数据，再按顺序调用两个上报接口。成功响应示例为 `{"code":0,"data":true}`。

## 专辑列表

[内容管理](https://mp.v.qq.com/kairos/list) 使用 `GET /trpc.creator_center.cover_cooperation.CoverManagement/GetList`。请求全部专辑，去掉上架筛选，`cover_type=3`，`page` 从 1 开始。50 和 100 条请求失败，20 条可用。读取 `data.list` 并按 `data.pagination.total` 校验数量。实测 35 页、689 条，按 cid 检查无重复。

`POST /api/b/tencent/collection/dramas`

```json
{
  "accountId": "demo",
  "accountName": "示例剧场",
  "collectedOn": "2026-12-22",
  "dramas": [
    {
      "seriesId": "demo001",
      "seriesName": "春风来信",
      "totalEpisodeCount": 36,
      "videoCount": 36,
      "shelfStatus": 4,
      "shelfStatusName": "已上架",
      "isOnline": true,
      "verifyStatus": 101,
      "verifyStatusName": "审核通过"
    }
  ]
}
```

| 平台字段 | 后端字段 | 含义 |
| --- | --- | --- |
| cid / title | seriesId / seriesName | 专辑 ID / 专辑名称 |
| total_episode / video_num | totalEpisodeCount / videoCount | 总集数 / 视频数 |
| shelf_status.status / desc | shelfStatus / shelfStatusName | 原始上架状态码 / 平台文案 |
| verify_status.status / desc | verifyStatus / verifyStatusName | 原始审核状态码 / 平台文案 |

**只有 `shelfStatus=4` 判为已上架。** 审核状态独立，文案变化不影响判断。下表根据全部 689 条响应的数字码和对应 desc 核对，并用已上架筛选请求确认 4。未知码原样保留，未知上架状态的 `isOnline` 传 null。

| 维度 | 实测数字枚举 |
| --- | --- |
| 上架 | 1 待上架，4 已上架，8 已下架，123128830 草稿 |
| 审核 | 100 专辑内容审核中，101 审核通过，102 专辑资料审核未通过，请重新编辑，201 样片待提交，202 资料待完善 |

## 专辑播放量

[专辑数据汇总](https://mp.v.qq.com/kairos/analysis/cid/list) 导出全部专辑数据，按平台原值传递，不按天合并。实测 Excel 有 133 条，与数据页总数一致，其中 1 条播放量为空。

1. 从 `DataCenterV2/QueryKairosCidDataList` 取 `data.pagination.total` 校验报表条数。
2. 调用 `DataCenterV2/Download`，传入模板 `T_ex0164itr5p36008`、空关键词、`is_async=true` 和本次唯一文件名。成功仅表示平台已接收任务。
3. 通过 `MessagePush/GetInboxList` 查找 `data_center_download` 通知。按本次文件名匹配 `data.extData.body`，提取 `data.extData.task_id`。每轮最多查 5 页，间隔 15 秒，最长等待约 10 分钟。超时不使用旧报表。
4. 将任务 ID 传给 `DataCenterV2/QueryAsyncDownloadUrl`，取得 `data.url` 后立即下载。通知标注 3 天有效，文件直链可能很快失效。若收到错误页或过期响应，用同一任务重新取一次链接。文件在内存中解析，不上传站内信或下载链接。

`POST /api/b/tencent/collection/playbacks`

```json
{
  "accountId": "demo",
  "accountName": "示例剧场",
  "collectedOn": "2026-12-22",
  "metric": "专辑播放量",
  "playbacks": [
    { "seriesName": "春风来信", "publishTime": "2026-12-20 09:15", "playCount": 3077515 },
    { "seriesName": "新剧示例", "publishTime": "2026-12-22 10:00", "playCount": null }
  ]
}
```

| Excel 表头 | 后端字段 | 处理规则 |
| --- | --- | --- |
| 专辑名称 | seriesName | 保留同名行 |
| 发布时间 | publishTime | 保留平台时间，缺失传 null |
| 专辑播放量 | playCount | 整数，空白或短横线传 null，真实 0 保留为 0 |

Excel 没有 cid，**由后端处理专辑关联**。客户端不通过名称补 ID。两份请求中的 accountId、accountName 为本地账号 ID 和名称，collectedOn 为北京时间采集日期。

## 改剧任务

2026-12-22 在火龙内容管理同时点选“未通过”和“待上架”，核对 GetList 原始返回和编辑页。筛选 cover_type=3、cover_verify_status=102、shelf_status=1，每页 10 条。逐条校验 verify_status.status 数字 102（未通过）及 shelf_status.status 数字 1（待上架），两者独立。其他值未验证为改剧目标，遇到非预期状态或分页不一致时取消本次替换。

按 cid 请求同一 CoverManagement 服务的 POST GetCoverDetailInfo，正文为 { "cid": "专辑ID" }。校验 data.info.cid 后保留 error_reason 字段映射和 GetList 的 verify_status.desc_datil 原文。抽查 mzc003djyocsyrg 的工程截图报错及 mzc0032tt33wn9t 的简介提示均与编辑页一致。353 条中 276 条有字段错误，77 条仅有审核说明。分类为展示推导，未知字段保留原名，没有明确说明时标为待核实。

启动获取时按账号刷新本地待改任务。整批成功才替换该账号的旧列表，不再符合的专辑移出列表。此流程不修改、提交专辑或上传任务。

## 平台上架失败与审核驳回原因

剧目上报的 `dramas[].failureReason` 是可选字符串。只传平台提供的非空原因，未取得时省略。播放量不传此字段，人工原因由后台单独维护。

2026-12-24 用 ego 核对。`CoverManagement/GetList` 按 `cid` 取 `verify_status.status=102` 的 `verify_status.desc_datil`（原字段拼写）。已核对资料审核未通过的样本。`shelf_status.desc_datil` 是上架条件提示，跳过。
