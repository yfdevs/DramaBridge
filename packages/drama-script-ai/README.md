# @dramabridge/drama-script-ai

独立的 pi AI 调用包，使用 `@earendil-works/pi-ai`。由调用方传入模型、baseURL、协议、密钥和可选传输，不读取业务环境变量或桌面配置。

```ts
import { runScriptAi, createWorkbuddyFetch } from '@dramabridge/drama-script-ai';

const result = await runScriptAi({
  source: 'workbuddy',
  model: 'hy4flash-free', // 从当前账号目录选择，不保证活动长期有效
  fetch: createWorkbuddyFetch({
    discoveryPath: '/absolute/path/to/.workbuddy/wbipc/endpoint.json',
  }),
}, { action: 'test' });
```

WorkBuddy 模式使用 `source: "workbuddy"`，无需传入 `baseUrl` 或协议，地址由适配器内部管理。

普通接口传入 `baseUrl` 和 `apiKey`，不传 `fetch`。`api` 支持 `openai-completions`（默认）、`openai-responses`、`anthropic-messages`。baseURL 可填写 API 根地址或对应完整端点。`timeoutMs` 默认 120000；可传入 AbortSignal 取消调用。

桌面端拼多多入口提供视频链接分析与模型测试。包层提供通用 `analyze` / `rewrite` / `custom` 能力，不绑定平台业务。

WorkBuddy 5.11.3 使用带双向 HMAC 校验的 WBIPC 本地请求通道，由 WorkBuddy 附加当前登录态。无需导出登录 token，不修改 WorkBuddy 文件。其内置代理会缓冲 SSE，限制约 50 秒和 640 KiB 响应，不提供实时逐字显示。WorkBuddy 需保持运行并登录；账号权限、限额和活动仍由服务端执行。该私有协议升级后可能需要适配。

```powershell
pnpm --filter @dramabridge/drama-script-ai check
pnpm --filter @dramabridge/drama-script-ai test
pnpm --filter @dramabridge/drama-script-ai build
```

普通接口也可用 `pnpm --filter @dramabridge/drama-script-ai smoke <调用方配置.json>` 发送一条短测试消息。不要把含密钥的配置文件提交到仓库。


调用方可以通过 `tools: ScriptAiTool[]` 提供工具描述、JSON Schema 和 `execute(args, signal)`。包负责模型→工具→模型循环（最多 8 轮、24 次工具调用），整个循环共享调用时限；`test` 操作不会向模型提供工具。通用文件操作 MCP 内置在包中，由包管理连接和进程生命周期；调用方只提供允许访问的目录。专用业务工具继续通过 `tools` 注入。

包内依赖 `@modelcontextprotocol/server-filesystem`，配置 `filesystem` 后，在分析/改写调用期间按需启动，结束、失败、超时或取消后关闭；不配置时仅使用调用方工具。拼多多素材目录只读，输出写入运行数据目录下的 `script-ai-output`；输出目录必须位于素材目录之外。仅提供文本读取、目录查询、搜索、文件信息以及输出目录内的写入/编辑/建目录工具。配置仍由 `electron-store` 保存。当前页面支持链接视频分析、进度、报告和画面证据。

后续建议：增加 DOCX/PDF 剧本文本提取工具；复用 `@dramabridge/media-assets` 提供素材查询工具。它们可以直接作为调用方工具提供，无需每项能力都单独启动一个 MCP 服务。


```ts
await runScriptAi({
  model: 'your-model',
  baseUrl: 'https://your-provider.example/v1',
  apiKey: 'your-key',
  filesystem: {
    readOnlyDirectories: ['/absolute/path/to/materials'],
    writableDirectories: ['/absolute/path/to/output'],
  },
  tools: [/* 调用方提供的素材查询、平台业务等专用工具 */],
}, { action: 'analyze', script: '请读取素材目录中的 script.txt 并分析。' });
```

文件工具使用绝对目录路径，不读取项目配置；可写目录不能位于只读目录内。文件工具和专用工具会合并，名称重复时拒绝调用。桌面端负责将业务配置转换为这里的目录参数；打包时需包含 MCP 服务端运行依赖。


通用工具还包括 `shell: { cwd, executable?, timeoutMs? }` 启用的 `Bash`，以及 `imageDirectories: string[]` 启用的 `ViewImage`。Windows 默认查找 Git for Windows 的 Bash；其他系统默认 `/bin/bash`，调用方可以指定绝对可执行文件路径。Bash 有取消、超时和输出限制，但工作目录不是安全沙箱，只有受信任的宿主应启用。文件 MCP 和图片工具的目录限制不能约束 Bash。无需复制 WorkBuddy 的工具代码或安装其 MCP 插件。

`action: "custom"` 接收 `prompt`、`systemPrompt` 和 `images: {data: base64, mimeType}[]`；普通文字请求仍沿用原接口。工具结果也可以返回 `images`，图片会作为多模态内容送回模型。模型必须支持图片输入。`onEvent` 提供工具开始、结束和最终文本事件，不输出模型隐藏推理。WorkBuddy 现有通道的请求容量和响应时限仍然适用；应先缩小图片、分批调用。
