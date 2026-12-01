# WorkBuddy 模型接口分析（2026-11-26）

结论：可以使用当前登录的 WorkBuddy 调用内置模型。已通过独立 pi 包实际验证 `deepseek-v4-flash` 和限时免费模型 `hy4flash-free`。桌面端按最新需求仅提供“模型测试”，不展示剧本编辑功能。

## 证据与范围

- 目标：本机 WorkBuddy 5.11.3，`resources/app.asar` SHA-256：`42e3c7cf05a21e1ab491911fa386583956dab3ddf358ba7004d75dd559eba27f`。
- REA 首批静态分析：`ev_f676fc3e7f871a1935c3d471db621c3b7cde77a24a155ee52a25ebae42df299f`，选择 package.json、authorization、sandbox-proxy、daemon-app-server-entry。
- REA 内置调用通道静态分析：`ev_a31ef9142dab438a96303b205a05a8c34ad464c7324859b690b6f13811d73bee`，选择 `main/server.js`，解析约 386 万字节、904528 个 AST 节点。属于选定文件分析，完整应用与所有模型权限未穷尽。
- REA 记录了 49 个安装包完整性差异；按工具建议使用 record-and-continue，仅将本机观察到的内容作为分析依据。
- 完整 REA Evidence 留在本机忽略目录 `.cache/workbuddy-rea-evidence.json`，未将应用代码或账号信息提交到仓库。
- Windows REA PTY 运行捕获能力不可用。真实请求证据来自本机 Node/pi 运行结果及页面到 Electron 平台处理器的测试，不将其冒充 REA 运行时捕获。

## 内置模型调用路径

`main/server.js` 的 `createWbipcService` 注册 `wb.request`；`startWbipcBroker` 用 WBIPC v1 双向 HMAC 验证客户端与服务端身份。客户端通过本机 `.workbuddy/wbipc/endpoint.json` 发现命名管道，使用 `broker/GetPipe` 获取 `http.fetch`，调用 `/v2/chat/completions`。

`resolveBackendAuthFromHost` 从 WorkBuddy 当前登录会话取得认证信息，`createWbRequestPipe` 在内部附加认证并向账号当前后端转发。客户端不需要读取或解密 access token。前期检查的 `/skills/vlm/chat` 是另一条需要会话上下文的专用代理，不是最终接入路径。

服务端拒绝 `stream:false`；`stream:true` 能正常返回 SSE。pi 通过调用方注入的 fetch 适配器消费 SSE。代理会缓冲响应，约 50 秒上游时限、640 KiB 返回上限，适合当前简短可用性测试。

## 完整模型目录与限时免费

静态随包模型清单与当前账号云端清单不同，不能拿安装包内的旧清单代替当前账号列表。实际读取 WorkBuddy 的 `cloud_product_config_cache`（键名 MD5 对应本机缓存文件），只选择与当前登录账号 uid 匹配的记录。

本次目录包含 58 个模型条目，cli 当前选择列表 17 个；筛出 43 个对话候选。页面区分当前可选与其他候选，并显示同步时间。目录不是逐模型可用性保证。

`modelPromotions` 提供免费与折扣信息。`hy4flash-free` 活动为 11 月 16 日至 11 月 30 日每日赠送额度，使用独立模型 ID，不能与付费 `hy4flash` 混用。实现按活动有效期、时区和跨午夜每日时段判断标签；过期不继续展示限时免费标签。实际额度与扣费以账号服务端为准。

## 已验证与限制

- pi → WorkBuddy 内置 `deepseek-v4-flash`：测试、分析、改写均返回文本。
- pi → WorkBuddy `hy4flash-free`：测试、分析、改写均返回文本；页面只保留测试操作。
- WorkBuddy 自定义配置的 `deepseek-flash`：普通兼容 API 调用成功，属于独立的自定义服务验证，不能替代内置模型验证。
- 没有逐一请求所有付费模型，不保证其他候选适用于当前账号。
- 当前桌面发现路径适配 Windows 本机默认安装/配置位置；自定义数据目录和 macOS 尚未验证。
- 通道属于已安装版本私有协议，未来版本可能变化；失败时会显示可操作的连接/登录错误。
