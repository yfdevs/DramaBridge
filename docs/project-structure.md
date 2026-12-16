# DramaBridge 项目结构与开发入口

桌面应用由 Electron 启动，React 负责页面。根目录和 `packages/*` 由一个 pnpm 工作区管理。开发时在仓库根目录执行 `pnpm dev`。

## 从功能找到文件

| 想改什么 | 从哪里开始 |
| --- | --- |
| 侧边栏、平台菜单和路由 | [导航配置](../src/config/navigation.ts) 和 [页面路由](../src/routes/app-routes.tsx) |
| 桌面布局和主题 | [App.tsx](../src/App.tsx)、[App.css](../src/App.css)、[index.css](../src/index.css) |
| 表格、筛选和状态插画 | [表格](../src/components/ui/table.tsx)、[搜索框](../src/components/filter-controls.tsx)、[筛选菜单](../src/components/list-filter-menu.tsx)、[状态组件](../src/components/ui/state-view.tsx) |
| 图标和字体 | [Solar 图标封装](../src/components/ui/solar-icons.tsx)、[平台图标索引](../src/assets/platform-icons/README.md)、`src/assets/fonts/` |
| 单个平台的页面、调用和自动化 | `src/pages/<平台>/` → `src/platforms/<平台>/` → `electron/platforms/<平台>/` → `packages/<平台>-automation/` |
| 剪映、视频处理 | `src/pages/tools/`、`packages/jianying/`、`packages/video-separation/` |
| 窗口、IPC、配置与本地数据 | [主进程说明](../electron/README.md)、`electron/core/`、`electron/ipc/`、`electron/storage/` |
| 构建、打包、发布 | [Vite 配置](../vite.config.ts)、[构建任务](../internal/vite/run.ts)、[打包清单](../electron-builder.json5)、`scripts/` |

## 应用如何启动

- [桌面入口](../index.html) 加载 [main.tsx](../src/main.tsx)。YouTube 独立网页从 [youtube-web.html](../src/pages/youtube-drama/youtube-web.html) 加载 [youtube-web.tsx](../src/youtube-web.tsx)。
- Electron 先执行 [bootstrap.ts](../electron/bootstrap.ts) 设置浏览器路径，再进入 [main.ts](../electron/main.ts)。[平台注册表](../electron/platforms/registry.ts) 连接各平台适配器。
- 以微信视频号为例，[页面](../src/pages/wechat-drama/) 调用[前端服务](../src/platforms/wechat-drama/service.ts)，通过 [preload](../electron/preload.ts) 和 IPC 到达[主进程适配器](../electron/platforms/wechat-drama/index.ts)，由适配器注入业务配置并启动[自动化包](../packages/wechat-drama-automation/src/index.ts)。共享 UI 只负责展示与交互。

## 工作区与资源

| 目录 | 用途 |
| --- | --- |
| `src/components/ui/`、`src/components/`、`src/pages/shared/` | 基础组件、应用组合控件、跨平台页面 |
| `packages/*-automation/` | 各平台运行时、任务执行、接口和测试。YouTube 使用 `youtube-automation` |
| `packages/ai*`、`drama-script-ai`、`platform-prompts` | AI 调用、文本处理和[平台提示词](../packages/platform-prompts/README.md) |
| `packages/` 下的 `axios`、`automation-logging`、`browser-window`、`file-utils` | 请求、日志、浏览器窗口和文件工具 |
| `packages/` 下的 `media-assets`、`video-separation`、`jianying` | 素材处理、视频处理和桌面自动化 |
| `packages/feishu/`、`packages/folio/` | 表格与协作服务集成 |
| `assets/`、`src/assets/`、`public/`、`build/` | 图标源稿、页面导入资源、原样发布的静态文件、安装包图标与 Windows 运行库 |
| `vendor/`、`patches/` | 本地 SDK 包、依赖补丁和 SDK 修订记录 |
| `tests/`、各包的 `tests/`、源码旁的 `*.test.ts` | 应用集成、平台行为和模块测试 |

## 修改后如何验证

- `pnpm typecheck` 检查应用、构建配置和工作区各包。使用相同编译规则的包继承 [tsconfig.package.json](../tsconfig.package.json)，各包自己指定输入和输出目录。
- `pnpm --filter @dramabridge/wechat-drama-automation check` 和 `pnpm --filter @dramabridge/wechat-drama-automation build` 可单独验证视频号。其他包使用各自 `package.json` 中的名称和脚本。
- `pnpm build:app` 构建运行时、渲染进程和主进程。只验证界面和 Electron 打包入口时可运行 `pnpm exec vp build`。安装包与发布步骤见 [README](../README.md)。

## 清理时注意

根目录 `dist/`、`dist-electron/` 和各包 `dist/` 可重新构建。`dist-electron-dev/` 供开发中的 Electron 使用。先退出应用再清理开发产物。`release/` 可能存有待发布的安装包。

`.cache/playwright-browsers/` 和 `.cache/ffmpeg-static/` 供自动化、测试或打包使用。打包暂存目录 `.cache/electron-builder-hoisted-app/` 可在打包结束后重建。保留 `build/`、模型、Python 入口、字体授权和静态资源。删除旧实现前同时核对包的导出、命令行入口、测试和打包清单。历史版本通过 Git 查询。
