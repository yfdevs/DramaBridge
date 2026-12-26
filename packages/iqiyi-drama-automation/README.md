# @dramabridge/iqiyi-drama-automation

漫剧项目列表和累计播放量的上报参数见[爱奇艺漫剧采集接口](../../docs/platform-data/iqiyi-collection.md)。

爱奇艺创作者平台自动化运行时，按任务类型分别进入：

- 短剧：`https://creator.iqiyi.com/miniPlay/project/create`
- 漫剧：`https://creator.iqiyi.com/comicPlay/project/create`

## 素材策略

- 真人短剧和漫剧都必须上传第 1 集至 `episodeCount` 集正片；任务带百度网盘链接时会先下载素材。缺集、重复集数或集数不连续会直接失败。
- 正片使用页面的多文件控件分批选择（每批最多 50 集），临时文件名统一为 `<title>-第N集.mp4`，并等待页面生成的剧集行数、文件名和上传成功终态全部匹配后才继续。爱奇艺页面建议正片使用不低于 1080p 的 SDR 版本。
- 百度网盘任务负责准备封面/海报和正片视频；出品方证明材料严格来自任务字段，不扫描或混入百度网盘权属目录。
- 版权材料只读取 `copyright.productionProofFiles`，并且只上传到“知识产权声明文件”；会上传数组内的全部文件，不截断为首个文件。支持 JPG、PNG、PDF（BMP/WebP 会先转成 JPEG），最多 20 个、单个不超过 20MB。
- 竖版封面统一为 `1080×1440`，横版为 `1920×1080`，文件均小于 5MB。任务未指定横图时，优先检查同剧已有的宽屏海报，按提交剧名验收最终尺寸的图片。没有合格横图时，AI 根据竖图和题材直接绘制完整片名，不使用程序后期叠字。
- 验图服务异常时先复查同一张图。验收明确不通过才带上原因重画，最后一张拒图单独保存为 `last-rejected.jpg`。通过的横图按原图内容、模型和提示词版本缓存。
- 网盘下载完成后，素材准备限时 15 分钟。超时会显示正在处理的步骤，取消进行中的网络请求，并停止后续重试。

## 任务字段

`payloadJson` 只接受管理端生成的标准结构：通用版权文件位于 `copyright`，爱奇艺字段位于 `iqiyiPlaylet`。不读取根级爱奇艺字段、`playlet`、`iqiyiExtraInfo` 或旧字段别名。

- `dramaType` 只接受 `short-drama` / `comic-drama`。
- `title`（不超过 30 字）、`summary`（100–300 字）、`episodeCount`。
- 一句话推荐无需任务返回：`title` 长度为 4–10 个字符时直接使用；不在该范围时调用全局 AI 文本模型生成严格为 4–10 个汉字的新推荐语，并在填写前校验，输出不合格时最多重试 3 次。
- `productionOrganization`：出品方名称。
- `productionCostYuan`：制作成本，单位为元。
- 定时上线无需任务返回，运行时取执行时间的次日并精确到秒；发行日期取执行当天。
- `baiduPanResourceLink`：用于下载封面和第 1～`episodeCount` 集正片；未提供时必须已经在本地素材根目录准备同名剧目目录及完整剧集。
- `verticalCoverFile`, `horizontalCoverFile`, `copyright.productionProofFiles`；文件值可为本地路径或 HTTP(S) 地址。
- 漫剧字段：`audienceType`（男频/女频/平衡）、`visualType`、`contentSource`、`secondaryCategories`（漫剧大标签）。
- 短剧字段：`audienceType`（仅男频/女频）、`secondaryCategories`（短剧标签）、`paymentStatus`（付费/免费）。付费短剧额外要求 `convertibleToFree` 和 `paidStartEpisode`；免费短剧禁止携带这两个付费专属字段。
- 导演、制片人、编剧、演员等选填页面字段不进入任务契约，自动化不会填写。
- 短剧制作声明选“含AI生成内容”，制作方选“无制作方”，短剧联合出品方选“无联合出品方”。短剧和漫剧的普通项目都把“是否纳逗Pro专区IP”选为“否”，保留页面已有选择。当前任务没有申请编号字段，已获批的专区项目请核对申请信息。
- 填写简介时将“〇”替换为“零”。标题保持原文，遇到同名项目会停止并提示核对。签约意向等候首个可用选项并核对选中值。
- 所有必填页签完成并确认全部正片上传成功后，点击一次“提交项目”。至少保留任务页 10 秒，核对提交接口返回的 `code=0` 或页面跳转至对应项目列表。仅保存草稿或没有报错都不能确认成功。未收到回执时，先在爱奇艺核对项目再决定是否重试。

AI 的 API Key、Base URL、文本理解模型和图片生成模型都由 Electron 主进程从全局 `electron-store` 配置注入，运行时不读取业务环境变量。
