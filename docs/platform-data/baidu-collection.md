# 百度短剧采集接口

登录与重试规则见[采集服务配置](../../README.md#采集服务配置)。

按账号发送两个 JSON POST。先上传完整短剧列表，成功后再上传漫剧作品报表。示例数据为虚构值。

## 1. 短剧列表

`POST /api/b/baidu/collection/dramas`

[我的短剧](https://duanju.baidu.com/builder/rc/playletPlat/content) 采集全部分类、全部状态。直接请求 `GET /pcui/article/lists`，从第 1 页开始，每页 20 条。实测请求 21、30、50、100、500、1000 条均只返回 20 条，页数却按请求值计算。使用 20 条完整读取了 26 页，共 507 个不同 ID。总数变化、缺行、页码异常或重复 ID 都会阻止本次上报。

```json
{
  "accountId": "10086",
  "accountName": "星辰影视传媒",
  "dramas": [
    {
      "seriesId": "12345678901234567890",
      "seriesName": "云海来信",
      "status": "publish",
      "statusName": "已发布",
      "unhumanPlaylet": 1,
      "contentType": "漫剧",
      "totalEpisodeCount": 65
    }
  ]
}
```

| 字段 | 来源及说明 |
| --- | --- |
| accountId / accountName | 采集账号 ID 和名称，字符串 |
| seriesId | nid，保留原始字符串 |
| seriesName | title，短剧名称 |
| status | 直接使用 `/pcui/article/lists` 的 `data.list[].status` 字符串，保留未知值 |
| statusName | 中文展示名。平台筛选器有 publish 已发布、rejected 未通过、audit 审核中、draft 草稿。列表和页面另核实 forbidden 已下线。未知值传 null |
| unhumanPlaylet | 平台原始 unhuman_playlet 数字 |
| contentType | unhuman_playlet 为 1 时传漫剧，0 时传真人短剧，缺失传 null |
| totalEpisodeCount | video_num，缺失传 null |

## 2. 漫剧累计获利播放量

`POST /api/b/baidu/collection/playbacks`

[漫剧数据 → 免费短剧 → 作品数据](https://duanju.baidu.com/builder/rc/playletPlat/detail/comic)。分别导出「非付费转免剧」和「付费转免剧」。客户端通过 `/cms-ui/common/download` 创建任务，轮询 `/cms-ui/common/download_task` 并下载完整 Excel。每行保留一条记录，包括同名和零播放行。Excel 没有短剧 ID，交由后端关联。

```json
{
  "accountId": "10086",
  "accountName": "星辰影视传媒",
  "collectedOn": "2026-12-22",
  "metric": "cumulative_profit_play_count",
  "playbacks": [
    {
      "seriesName": "云海来信",
      "playCount": 12345,
      "isPayToFree": false,
      "publishDate": "2026-12-02",
      "freeDate": null
    }
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| collectedOn | 北京时间采集日期 |
| metric | 固定为 cumulative_profit_play_count，仅表示累计获利播放量 |
| seriesName | 短剧名称 |
| playCount | 累计获利播放量，非负整数，跨日快照不能相加 |
| isPayToFree | 是否付费转免 |
| publishDate / freeDate | Excel 的时间列。非付费转免剧填发布时间，付费转免剧填转免时间，另一字段传 null |

## 3. 统一响应

HTTP 2xx 且 `code = 0` 表示成功。列表失败则跳过播放量提交。播放量失败时已导入的列表保留。

```json
{ "code": 0, "msg": "操作成功", "data": true }
```

## 平台上架失败与审核驳回原因

剧目上报的 `dramas[].failureReason` 是可选字符串。只传平台提供的非空原因，未取得时省略。播放量不传此字段，人工原因由后台单独维护。

2026-12-24 用 ego 核对。`/pcui/article/lists` 按 `nid` 读取 `audit_msg`。`forbidden` 已核实有下线原因，`rejected` 使用同一字段，未见该状态的非空样本。`publish` 也可能带单集提示，跳过。`rmb_checkRejectReason` 在下线记录中可能是“通过$$通过”，不采用。

## 登录与采集诊断

百度登录首页 `/builder/theme/playletPlat/product` 在登录后仍可能停留在原网址，页面会显示“切换”和“去工作台”。2026-12-24 同一环境下对比 `GET /pcui/article/lists`，登录时 `errno=0` 并返回列表，未登录时 HTTP 200、`errno=20040001`。权限错误、网络错误或格式变化不作为登录过期的依据。

登录窗口打开时，使用该账号的百度页面读取列表、创建两类报表并查询任务。采集期间请保持窗口打开。关闭后按账号保存的登录数据请求，登录状态检查只读列表，不触发导出。已关闭窗口的检查结果最多缓存 5 分钟，登录文件变化或采集确认登录状态后重新检查。错误包含请求阶段及可用的 HTTP 状态或百度错误码，不展示请求凭据或原始响应。

## 列表错误 10001402

2026-12-24 用 Ego 在同一个已登录账号核对，采集请求每页 20 条，官网“我的短剧”每页 10 条，列表总数均为 540，第一页前 10 个 nid 一致，官网可翻至第二页。该账号未复现 10001402，错误含义尚未确认，不据此判定登录过期。

仅当列表请求返回 10001402 时，使用原账号的临时页面从官网第一页重新读取，通过“下一页”翻页。按响应中的每页条数、当前页、总页数、总数和 nid 查重验证完整性。官网也失败时结束本次采集，不提交部分列表，不重试创建报表。保活遇到同一错误只检查官网第一页。表格轮询不额外打开浏览器。
