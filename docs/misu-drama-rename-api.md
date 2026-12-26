# MISU 剧目改名记录接口需求（待开发）

平台拒审后，运营或自动化程序修改剧名。每次保存成功后上报一次，MISU 按次保留历史。比如《归途》改成《一路有你》，再改成《一路同行》，应有两条记录。搜索《一路有你》能找到两次修改。

## 一、接口范围

| 方法与路径 | 调用方 | 用途 |
| --- | --- | --- |
| POST /dramaAiRpa/renameRecord/create | DramaBridge、MISU | 新增一次改名，由后端尝试关联原上传任务 |
| POST /dramaAiRpa/renameRecord/page | MISU | 分页查询历史，支持查看未关联记录 |

沿用 MISU 登录态、Sa-Token 请求头、JSON 和已有数据权限。以下为待开发契约，示例数据为虚构。

## 二、新增改名记录

POST `/dramaAiRpa/renameRecord/create`

请求体只需三个字段，均为必填字符串。

```json
{
  "platform": "TENCENT",
  "oldTitle": "归途",
  "newTitle": "一路有你"
}
```

| 字段 | 含义 | 校验 |
| --- | --- | --- |
| platform | 发布平台 | 使用下表枚举值 |
| oldTitle | 本次修改前的平台剧名 | 去首尾空白后 1–255 字 |
| newTitle | 本次修改后的平台剧名 | 去首尾空白后 1–255 字，不能与旧名相同 |

以平台确认保存成功为上报时机，无需等审核通过。仅生成候选名、保存失败或结果未知时不上报。再次改名时，oldTitle 填上一次生效的名称。接口只追加历史，不修改原剧目、任务或审核状态。

### 平台枚举

新增和列表共用以下枚举。范围按现有 MISU 短剧上传任务模块确定，微信视频号、拼多多在本接口统一使用 WECHAT、PINDUODUO。

| 枚举值 | 平台 |
| --- | --- |
| WECHAT | 微信视频号 |
| TENCENT | 腾讯火龙 |
| DOUYIN | 抖音 |
| KUAISHOU | 快手 |
| PINDUODUO | 拼多多 |
| BAIDU | 百度 |
| IQIYI | 爱奇艺 |
| MEITUAN | 美团 |
| WEIBO | 微博 |
| QQ | QQ |
| TAOBAO | 淘宝 |

### 后端自动关联原上传任务

客户端无需查任务。操作人取登录身份，记录时间取服务端入库时间。补录时记录时间代表补录时间。

1. 在当前用户可见的数据范围内，按 platform 和 oldTitle 精确匹配原上传任务的发布名，同时查同平台历史记录中 newTitle 等于 oldTitle 的已关联任务。只去首尾空白，不做模糊匹配。
2. 合并候选，按原上传账号任务 ID 去重。历史关联需核实原任务仍可见。只有一个候选且无同名歧义时，填入 accountTaskId，能取得的 dramaId、originalTitle、accountId、accountName 一并保存为快照。
3. 匹配不到、同名涉及多个账号或版本、历史与任务指向不同任务时，仍保存改名记录。关联字段留 null，不按时间挑最新任务。未关联记录按写入者所属数据权限展示。
4. 保存并返回 matchStatus。MATCHED 表示唯一匹配，UNMATCHED 表示未找到，AMBIGUOUS 表示存在歧义。后两种均为新增成功。

**现有数据来源** 已核对 [MISU Swagger](http://180.184.76.232:19090/webjars/swagger-ui/index.html) 和 MISU 的 `src/api/drama-ai-rpa*.ts`。以下路径供后端定位现有任务数据，可直接复用服务查询。

| 平台 | 现有任务分页路径 | 匹配字段 |
| --- | --- | --- |
| WECHAT | /dramaAiRpa/accountTask/page | selectedTitle，账号取 videoAccountId、videoAccountName |
| PINDUODUO | /pinduoduoDramaRpa/accountTask/page | 账号取 pinduoduoAccountId。仅在确认 originalTitle 就是实际发布名时用它匹配，否则只查可靠历史 |
| 其余平台 | /dramaAiRpa/{平台枚举小写}/accountTask/page | publishTitle，账号取 accountId、accountName |

任务行 id 对应 accountTaskId，dramaId 对应素材剧目。同一素材可有多个上传任务。仅凭名称无法保证准确识别所有同名剧，匹配结果只用于追溯，不能据此修改任务。

成功响应示例

```json
{
  "code": 0,
  "msg": "成功",
  "data": {
    "id": 9001,
    "accountTaskId": 8201,
    "dramaId": 356,
    "matchStatus": "MATCHED"
  }
}
```

三个字段无法区分重复请求与不同账号的同名改名，不对三字段组合建唯一约束。请求超时先核实记录，避免盲目重报或再次执行平台改名。

## 三、MISU 改名记录列表

POST `/dramaAiRpa/renameRecord/page`

```json
{
  "page": 1,
  "pageSize": 20,
  "platform": "TENCENT",
  "keyword": "归途",
  "createTimeStart": "2026-12-01 00:00:00",
  "createTimeEnd": "2027-01-01 00:00:00"
}
```

- page 从 1 开始，pageSize 为 1–100。其他条件可省略，组合时取交集。
- keyword 包含匹配 originalTitle、oldTitle、newTitle 中任一字段。支持 accountName 模糊查询。
- platform、accountId、accountTaskId、dramaId、matchStatus 精确过滤。按任务 ID 查询时同时指定平台。linked 为可选布尔值，false 查所有未关联任务的记录。
- 按北京时间筛选入库时间，左闭右开，可只传一端。按 createTime DESC、id DESC 排序。total 为符合条件的总数，空页的记录数组为 []。

```json
{
  "code": 0,
  "msg": "成功",
  "data": {
    "total": 1,
    "data": [
      {
        "id": 9001,
        "platform": "TENCENT",
        "oldTitle": "归途",
        "newTitle": "一路有你",
        "accountTaskId": 8201,
        "dramaId": 356,
        "originalTitle": "归途",
        "accountId": "00128",
        "accountName": "示例剧场",
        "matchStatus": "MATCHED",
        "operatorName": "自动化服务账号",
        "createTime": "2026-12-25 14:05:03"
      }
    ]
  }
}
```

MISU 建议优先展示记录时间、平台、旧名 → 新名、原任务 ID、操作人。关联成功可点击任务 ID 定位原任务。未关联显示“未找到”或“同名待确认”，保留记录供查询。

## 四、联调验收

| 场景 | 预期 |
| --- | --- |
| 同平台 A → B → C，首次唯一命中，第二次只命中第一条历史 | 保留两行，关联同一原任务，搜索 B 可找到两行 |
| 其他平台也有同名剧 | 只查请求指定的平台 |
| 同平台多个账号或版本命中不同任务 | AMBIGUOUS，任务 ID 为空 |
| 没有匹配的任务和历史 | UNMATCHED，两个后台 ID 均为 null，linked=false 可查 |
| A → B → A → B | 保留三次真实修改 |
| 未知平台、缺字段、新旧名相同或无写入权限 | 返回现有非零业务码及明确 msg，不写记录 |
