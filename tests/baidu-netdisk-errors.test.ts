import assert from "node:assert/strict";
import test from "node:test";
import { baiduNetdiskErrorMessage } from "../src/platforms/baidu-netdisk/errors";

test("disk-full messages identify the destination drive rather than the installed client drive", () => {
  const message = baiduNetdiskErrorMessage(new Error("ENOSPC: no space left on device, copyfile 'C:\\client\\host.exe' -> 'D:\\.drama-runs\\cdp-launchers\\host.exe'"));
  assert.equal(message, "D 盘空间不足，无法创建百度网盘启动缓存。请释放磁盘空间后重试。");
  assert.ok(!message.includes("C 盘"));
});

test("unknown disk and unrelated errors retain accurate information", () => {
  assert.match(baiduNetdiskErrorMessage("ENOSPC: no space left on device, write"), /目标磁盘空间不足.*无法写入/);
  assert.equal(baiduNetdiskErrorMessage(new Error("未找到百度网盘安装目录")), "未找到百度网盘安装目录");
  assert.equal(baiduNetdiskErrorMessage(new Error("Error invoking remote method 'start': Error: (FiberFailure) CdpConnectionError: 客户端缺少启动适配接口")), "客户端缺少启动适配接口");
  assert.equal(baiduNetdiskErrorMessage(new Error("EACCES: permission denied, open 'D:\\cache'")), "EACCES: permission denied, open 'D:\\cache'");
});
