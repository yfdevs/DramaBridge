# 百度短剧自动化

百度短剧上剧平台的独立 Playwright 运行时。运行时使用独立 Chromium 登录态，并通过
`@dramabridge/media-assets` 校验、准备本地剧集与海报资源。

短剧列表和漫剧累计获利播放量的上报参数见[百度采集接口](../../docs/platform-data/baidu-collection.md)。平台原始字段见[百度采集字段表](../../docs/platform-data/drama-list-playback.csv)。

## 后端接口

运行时使用 `/baidu` 下的真实接口：

- `POST /accountConfig/page`：加载所有启用账号。
- `POST /accountTask/page`：按账号查询 `READY` 任务。
- `POST /rpa/claim`：按任务 ID 领取任务。
- `POST /rpa/report`：回写成功或失败结果。

服务启动时为每个启用账号创建独立浏览器。浏览器登录态优先使用账号配置的
`rpaProfileKey` 隔离；未配置时使用 `accountId`。

启动浏览器前，程序通过桌面网络检查百度登录页在 `pic.rmb.bdstatic.com` 上的两个脚本。
默认访问正常时沿用系统解析。任一脚本异常或超过 2 秒未响应时，并行测试两个备用节点，
本次浏览器仅对该域名使用最先通过两项检查的节点。备用检测最多再等 2 秒，若都失败则记录警告并按默认方式启动。
同时启动的账号共享检测，重启服务后重新检测。程序不修改系统 Hosts 或代理设置。
如果 HTTP 代理负责解析域名，浏览器的映射可能不起作用。可查看浏览器启动日志确认检测结果和所选节点。

领取任务后，程序先在当前账号的内容管理页通过页面脚本查询 `/pcui/article/lists`，使用即将填入表单的剧名 `playlet.title` 搜索。搜索会返回近似结果，程序逐页比对 `data.list[].title`，仅去除两端空白，保留标点、内部空格和大小写。完全同名时立即上报 `BAIDU_DRAMA_ALREADY_EXISTS`，跳过网盘下载、素材处理和创建。查重超时或结果不完整时上报 `BAIDU_DRAMA_LOOKUP_FAILED`，避免在无法确认时重复创建。

启动服务和执行任务时，创建页若在 60 秒内未就绪，会刷新当前页面并重新等待 60 秒；仅刷新重试一次，仍未就绪则报 `BAIDU_DRAMA_CREATE_PAGE_NOT_READY`。

领取响应中的 `payloadJson.baiduPlaylet` 保存百度表单字段，通用信息从 `payloadJson`
读取。四份合同由 `payloadJson.baiduContractFiles` 提供：

- `CONTRACT`：制作合同。
- `AUTHORIZATION`：授权书。
- `COST_REPORT`：成本配置报告。
- `COMMITMENT`：承诺书。

所有远程文件会先下载到任务素材目录，再通过 Playwright `setInputFiles` 上传，不会操作
系统文件选择窗口。

视频上传完成后，提交前会逐集检查横版和竖版封面。先等待百度自动生成（最多 30 秒），
仍缺少的封面通过该集的“更换”弹窗上传本剧对应方向的本地封面；已有封面保留。
剧集数量不符、上传失败或任何封面未回填时停止提交，避免直接触发“请您设置好所有章节的横版和竖版封面”。

# 多电脑执行标识

百度 RPA 领取接口需要 `workerId`，结果回写需要原样携带领取响应的 `workerId`、`attemptCount`。桌面端参照快手生成电脑标识哈希与进程随机标识，回写不能使用新的领取轮次。身份不匹配或轮次无效时禁止上传；接口领取失败会显示错误，不再显示为暂无任务。

