# 转存、拼多多后端接口文档

接口已按 [Swagger](http://180.184.76.232:19090/webjars/swagger-ui/index.html) 核对（2026-11-26），沿用现有上剧接口的 `page → claim → 回报结果` 形式。接口分两组：视频号/快手/TikTok 的百度转存任务，以及拼多多传剧任务。

## 1. 通用约定

- 认证沿用现有后端。
- 除 Excel 上传、下载外，请求使用 POST + JSON。
- 响应统一为 `code / msg / data`，code 为 0 表示成功，非 0 表示失败。
- 分页统一传 page、pageSize，响应为 `data.total`、`data.data`。
- 领取返回 workerId、attemptCount；进度和结果回报携带这两个字段，防止旧任务覆盖新一轮结果。
- 桌面端在全局配置填写任务后端地址和现有账号密码，使用 `/user/login` 登录及返回的 tokenName/tokenValue 认证。
- 转存与拼多多任务均由后端保存；客户端仅保留领取身份和待补报结果，不再读取或回写飞书任务表。
- Swagger 的拼多多 `platformApplyId` 为字符串；当前平台自动化只支持安全整数范围的申报 ID，超出时停止执行。

成功响应：

```json
{"code":0,"msg":"成功","data":true}
```

失败响应：

```json
{"code":-1,"msg":"任务已被领取或状态不允许操作","data":null}
```

## 2. 接口列表

### 2.1 百度转存

统一前缀：`/dramaAiRpa/transfer`，通过 platform 区分平台。

| 方法 | 地址 | 用途 |
| --- | --- | --- |
| GET | `/dramaAiRpa/transfer/task/template?platform=wechat-drama` | 下载 Excel 模板 |
| POST | `/dramaAiRpa/transfer/task/importExcel` | 批量导入 Excel |
| POST | `/dramaAiRpa/transfer/task/page` | 任务分页查询 |
| POST | `/dramaAiRpa/transfer/task/updateStatus` | 批量修改任务状态 |
| POST | `/dramaAiRpa/transfer/rpa/claim` | 领取任务 |
| POST | `/dramaAiRpa/transfer/rpa/report` | 更新进度、回传成功或失败 |

### 2.2 拼多多

沿用已有拼多多前缀 `/pinduoduoDramaRpa`。

| 方法 | 地址 | 用途 |
| --- | --- | --- |
| POST | `/pinduoduoDramaRpa/account/list` | 查询账号 |
| POST | `/pinduoduoDramaRpa/account/save` | 新增、修改或启停账号 |
| GET | `/pinduoduoDramaRpa/accountTask/template` | 下载任务 Excel 模板 |
| POST | `/pinduoduoDramaRpa/accountTask/importExcel` | 批量导入任务及百度素材链接 |
| POST | `/pinduoduoDramaRpa/accountTask/syncApproved` | 同步平台审核通过记录、匹配任务 |
| POST | `/pinduoduoDramaRpa/accountTask/page` | 任务分页查询，沿用现有地址 |
| POST | `/pinduoduoDramaRpa/accountTask/updateStatus` | 批量修改任务状态 |
| POST | `/pinduoduoDramaRpa/rpa/claim` | 领取任务，沿用现有地址 |
| POST | `/pinduoduoDramaRpa/rpa/progress` | 保存上传进度和发布断点 |
| POST | `/pinduoduoDramaRpa/rpa/successCallback` | 成功回调，沿用现有地址 |
| POST | `/pinduoduoDramaRpa/rpa/failCallback` | 失败回调，沿用现有地址 |
| POST | `/pinduoduoDramaRpa/accountTask/confirmPublish` | 人工确认结果不明的发布批次 |

## 3. Excel 批量导入

上传使用 `multipart/form-data`，参数 file 为 `.xlsx` 文件。转存接口额外必填 platform；拼多多不需要此参数。

### 3.1 模板字段

| 类型 | 必填列 | 可选列 |
| --- | --- | --- |
| 转存 | 剧名、集数、原百度链接 | 版本1、版本2…、备注 |
| 拼多多 | 剧名、集数、发布账号、百度网盘链接 | 平台申报ID、备注 |

- 转存 platform：`wechat-drama`、`kuaishou-drama`、`tiktok-drama`。
- 剧名兼容“原剧名”；原百度链接兼容“百度链接”“全集链接(100%)”。
- 集数填写原剧总集数，必须为正整数；分享文本可包含提取码。
- 版本列只用于快手；视频号和 TikTok 不使用版本列。
- 拼多多发布账号必须能匹配到唯一的已配置账号，手机号和平台申报ID按文本读取。
- 拼多多链接必须是完整传剧素材，不能使用平台申报列表中的五集预览 demoUrl。
- 完全相同任务跳过；同平台同剧名内容不同、或拼多多同账号同申报ID内容冲突时，返回错误，不覆盖原任务及其结果。
- 导入允许有效行成功、无效行失败，返回逐行错误。重复上传不重复创建任务。

两个 importExcel 接口使用相同响应结构：

```json
{
  "code":0,
  "msg":"导入完成",
  "data":{
    "total":10,
    "successCount":8,
    "skipCount":1,
    "failCount":1,
    "errors":[{"row":5,"message":"集数必须为正整数"}]
  }
}
```

## 4. 百度转存任务

### 4.1 任务状态与处理规则

| rpaStatus | 含义 |
| --- | --- |
| READY | 待处理 |
| RUNNING | 处理中 |
| SUCCESS | 已完成 |
| FAILED | 失败 |
| PAUSED | 暂停 |

| platform | 处理规则 |
| --- | --- |
| wechat-drama | 前 `ceil(总集数 × 60%)` 集，一个结果链接 |
| kuaishou-drama | 前 60% 集数，原封面及各版本封面共用一个素材集合链接 |
| tiktok-drama | 全部集数，一个单层文件夹结果链接 |

### 4.2 分页查询

`POST /dramaAiRpa/transfer/task/page`

```json
{"page":1,"pageSize":100,"platform":"wechat-drama","rpaStatus":"READY","originalTitle":null}
```

platform 必填；rpaStatus、originalTitle 可为空，分别表示不限制状态、不筛选剧名。

```json
{
  "code":0,
  "msg":"成功",
  "data":{
    "total":1,
    "data":[{
      "id":1001,
      "platform":"wechat-drama",
      "originalTitle":"示例短剧",
      "episodeCount":80,
      "rpaStatus":"READY",
      "payloadJson":{"baiduPanResourceLink":"https://pan.baidu.com/s/1Example?pwd=abcd","versions":[]},
      "resultJson":{},
      "errorMessage":null
    }]
  }
}
```

分页记录包含 payloadJson、resultJson，后台可直接查看原链接、结果链接、进度和失败原因。示例中的百度链接仅用于字段说明。

### 4.3 领取任务

`POST /dramaAiRpa/transfer/rpa/claim`

```json
{"accountTaskId":1001,"workerId":"worker-001"}
```

```json
{
  "code":0,
  "msg":"成功",
  "data":{
    "accountTaskId":1001,
    "platform":"wechat-drama",
    "workerId":"worker-001",
    "attemptCount":1,
    "originalTitle":"示例短剧",
    "payloadJson":{
      "episodeCount":80,
      "baiduPanResourceLink":"https://pan.baidu.com/s/1Example?pwd=abcd",
      "versions":[]
    }
  }
}
```

后端仅允许 READY 领取，并在事务中改为 RUNNING、保存 workerId、递增 attemptCount。已被领取返回失败，不允许两个客户端同时执行。

### 4.4 进度及结果回报

`POST /dramaAiRpa/transfer/rpa/report`

```json
{
  "accountTaskId":1001,
  "workerId":"worker-001",
  "attemptCount":1,
  "rpaStatus":"SUCCESS",
  "resultJson":{
    "shareUrl":"https://pan.baidu.com/s/1Result?pwd=efgh",
    "extractionCode":"efgh",
    "processedEpisodeCount":48
  }
}
```

- 处理中：rpaStatus=RUNNING，resultJson 传 stage、completed、total。
- 成功：rpaStatus=SUCCESS，resultJson 传结果链接、提取码、处理集数。
- 失败：rpaStatus=FAILED，额外传 failStage、errorMessage。
- 成功/失败返回 `{ "code":0, "msg":"成功", "data":true }`。
- 回报校验 workerId、attemptCount；同轮次相同结果重复提交直接返回成功，成功结果不能被迟到进度覆盖。
- 处理完成但回报失败，只补报结果，不重新转存。
- 快手二创成功回报还包含 `resultJson.versionResults`：原名版 `versionNo=0`，别名按任务顺序从 1 编号；每项必须包含 `name`、`coverUrl`、`shareUrl`，并附 `extractionCode`、`processedEpisodeCount`。`coverUrl` 是该名称对应的、已核验封面文件的独立百度分享链接（含提取码）；各版本 `shareUrl` 共用已核验的素材包分享链接。不能用素材包链接代替每版封面地址，也不能省略原名封面。
- 旧快手成功检查点缺少版本列表或封面地址时，先核对后台当前领取身份，再复用本地“封面上传”文件补齐封面链接并持久化回报。不会重新生成 AI 封面或转存视频；本地封面丢失时保留检查点并报错。
- 接口规则核对来源：[Swagger](http://180.184.76.232:19090/webjars/swagger-ui/index.html) 的 `TransferReport`、`TransferVersionResult` 和 `/dramaAiRpa/transfer/rpa/report`（2026-11-30）。新版 `versionSchemaVersion=2` 校验原名及全部别名，版本编号及名称必须与领取清单一致。

## 5. 拼多多账号与任务

### 5.1 账号查询、保存

`POST /pinduoduoDramaRpa/account/list` 请求：`{ "enabled":true }`。enabled 可不传，表示全部账号。

```json
{"code":0,"msg":"成功","data":[{"id":"pdd-001","name":"账号A","creatorName":"主播A","phone":"13800000000","enabled":true}]}
```

`POST /pinduoduoDramaRpa/account/save`：

```json
{"id":"pdd-001","name":"账号A","creatorName":"主播A","phone":"13800000000","enabled":true}
```

不传 id 为新增，传 id 为修改；返回保存后的账号对象。账号名称、手机号不得重复；禁用后不再领取新任务。

### 5.2 同步审核通过记录

`POST /pinduoduoDramaRpa/accountTask/syncApproved`

```json
{
  "pinduoduoAccountId":"pdd-001",
  "items":[{"platformApplyId":"123456","originalTitle":"示例短剧","episodeCount":80}]
}
```

按账号 + 平台申报ID更新或创建任务，返回 createdCount、updatedCount 以及 errors。已导入 Excel 的任务按“账号 + 精确剧名 + 集数”匹配，唯一匹配后绑定申报ID；同名有多个候选则报错。

同步不能覆盖上传状态和断点。申报ID和完整素材链接都齐全才进入 READY；缺少任一项保持 PENDING，不可领取。平台列表的预览链接不能替代 Excel 导入的完整素材链接。

桌面端同步后，会从飞书 `QeuDEm` 工作表的“剧名 / 全集链接”两列精确匹配全集素材，并通过现有 `accountTask/importExcel` 批量补齐 PENDING / READY 任务。该接口支持先同步后补素材，链接保存在任务 `payloadJson.baiduPanResourceLink`。同步和回调 DTO 当前没有链接字段，不能仅给回调添加未知字段来替代素材入库。后续进度、成功及失败回调继续使用领取身份关联同一任务。

全集来源按整表建立索引，多账号共用同一个读取请求；缓存在用户数据目录 `automation.sqlite` 的 `pinduoduo_source_snapshots` / `pinduoduo_source_links` 表中，默认有效期 7 天，重启后在有效期内复用。表格链接、工作表名称、剧名列、全集链接列和缓存天数均可在拼多多“飞书全集素材”中配置；缓存按来源和列设置隔离。App ID / Secret 继续使用全局飞书配置，应用设置继续保存在 electron-store。提供“刷新全集素材缓存”，无需等有效期结束。刷新事务整体成功才替换缓存；过期读取失败不使用过期链接，缓存中缺少剧名不逐剧刷新整表。

“补齐已有任务全集链接”直接查询后台已启用账号的 PENDING / READY 任务，通过现有 importExcel 接口更新匹配的原任务，不要求先重新同步或删除重建。此操作须先停止拼多多服务。当前后台未提供通用素材编辑接口：可以补齐缺失链接，已有不同素材由后台冲突规则拒绝覆盖；RUNNING / SUCCESS / CONFIRM_REQUIRED 等状态不会被批量修改，FAILED 任务重新处理后在领取前核对素材。空链接、同名冲突和无效百度链接不导入，也不使用平台预览链接或其他表的链接替代。已保存相同链接不重复导入。READY 任务领取前再次核对来源，领取后的链接也必须与飞书匹配。

### 5.3 分页查询

`POST /pinduoduoDramaRpa/accountTask/page`

```json
{"page":1,"pageSize":100,"pinduoduoAccountId":"pdd-001","rpaStatus":"READY","originalTitle":null}
```

响应分页格式与转存一致，每条任务至少包含 id、platformApplyId、originalTitle、episodeCount、pinduoduoAccountId、rpaStatus、payloadJson、resultJson、errorMessage。

状态：PENDING=资料待补齐，READY=待领取，RUNNING=执行中，SUCCESS=全部发布完成，FAILED=失败，REJECTED=平台拒绝，CONFIRM_REQUIRED=待人工确认，PAUSED=暂停。具体下载、上传、验证、发布阶段放 resultJson.stage。

### 5.4 领取任务

`POST /pinduoduoDramaRpa/rpa/claim`

```json
{"accountTaskId":2001,"pinduoduoAccountId":"pdd-001","workerId":"worker-001"}
```

```json
{
  "code":0,
  "msg":"成功",
  "data":{
    "accountTaskId":2001,
    "platformApplyId":"123456",
    "pinduoduoAccountId":"pdd-001",
    "originalTitle":"示例短剧",
    "workerId":"worker-001",
    "attemptCount":1,
    "payloadJson":{"episodeCount":80,"baiduPanResourceLink":"https://pan.baidu.com/s/1Example?pwd=abcd"},
    "resultJson":{"totalBatchCount":2,"uploadedBatchCount":0,"pendingPublishBatch":null}
  }
}
```

同转存一样原子领取；额外检查账号启用且与任务一致。同账号已有 RUNNING 任务时不再领取另一条，防止多台客户端同时操作同账号。

### 5.5 保存进度与发布断点

`POST /pinduoduoDramaRpa/rpa/progress`

```json
{
  "accountTaskId":2001,
  "workerId":"worker-001",
  "attemptCount":1,
  "resultJson":{
    "stage":"PUBLISH",
    "manifest":"素材清单或其摘要",
    "totalBatchCount":2,
    "uploadedBatchCount":0,
    "pendingPublishBatch":1
  }
}
```

点击某批最终发布前，先保存 pendingPublishBatch，接口成功后才能发布；确认该批发布成功后，再保存 uploadedBatchCount，并清空 pendingPublishBatch。断点由后端持久保存，重试不清零。

后端校验批次顺序，已确认批次只增不减，重复请求不重复累计；旧进度不能清除较新的待确认批次。有已发布批次后，manifest 或批次划分改变时拒绝继续，要求人工核对。

### 5.6 成功与失败回调

`POST /pinduoduoDramaRpa/rpa/successCallback`

```json
{"accountTaskId":2001,"workerId":"worker-001","attemptCount":1,"rpaStatus":"SUCCESS","resultJson":{"totalBatchCount":2,"uploadedBatchCount":2,"pendingPublishBatch":null}}
```

只有全部批次确认且没有待确认批次，才能置为 SUCCESS。

`POST /pinduoduoDramaRpa/rpa/failCallback`

```json
{"accountTaskId":2001,"workerId":"worker-001","attemptCount":1,"rpaStatus":"FAILED","failStage":"UPLOAD","errorMessage":"视频上传超时"}
```

平台明确拒绝时传 REJECTED。发布结果不明，或后端已有 pendingPublishBatch 时，置为 CONFIRM_REQUIRED，保留已发布批次，不自动重传。所有回调均校验领取身份，重复补报不重复修改结果。

### 5.7 人工确认发布

`POST /pinduoduoDramaRpa/accountTask/confirmPublish`

```json
{"accountTaskId":2001,"batchNo":1,"published":true,"remark":"已在平台后台核实该批次发布成功"}
```

仅允许处理 CONFIRM_REQUIRED 且 batchNo 与待确认批次一致的任务。published=true 则确认本批；false 则保留之前进度，从本批重试。清除待确认标记，剩余批次回 READY，全部完成则 SUCCESS。重复相同确认不重复计数，冲突决定返回失败；原 workerId 失效。

## 6. 批量修改任务状态

两组 updateStatus 接口使用相同请求结构：

```json
{"ids":[1001,1002],"rpaStatus":"READY","remark":"修复链接后重新处理"}
```

支持 READY（重新处理）、PAUSED（暂停），返回逐条结果：

```json
{"code":0,"msg":"处理完成","data":[{"id":1001,"success":true},{"id":1002,"success":false,"message":"任务执行中，不能修改"}]}
```

- 仅修改未执行、失败、暂停任务；执行中的任务先停止并核实结果后处理，不直接改为待执行。
- 不能通过此接口把任务改成 SUCCESS；拼多多 CONFIRM_REQUIRED 必须先人工确认。
- 拼多多资料不完整时不允许改 READY；保留上传断点，不清空已发布批次。
- 修改后使旧领取身份失效，下次 claim 生成新的 workerId 绑定和 attemptCount。
- 正常进度与执行结果只通过客户端回报接口更新，账号和任务均按现有后端权限校验。
