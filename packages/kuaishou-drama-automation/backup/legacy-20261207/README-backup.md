# 快手旧站备份

2026-12-07 在改造前复制的完整 `src/` 和原 README。旧入口为
`/home/content/content-management/edit?step=0`，使用 Vue / ks 控件。

当前生产入口改为 `/page/content/content-management/create/basic-info?seriesContentType=2`。
本目录不参与 TypeScript 检查、打包或运行。需要回退时应整体恢复旧版源码；旧新站的
状态码、接口和 UI 不能混用，尤其旧版状态 5 为发布成功，新版状态 5 为审核失败。
