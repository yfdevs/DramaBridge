export function baiduNetdiskErrorMessage(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (/\bENOSPC\b|no space left on device/i.test(message)) {
    // For copyfile failures, the source can be on a different drive.
    const destination = message.match(/->\s*['"]([^'"]+)['"]/)?.[1];
    const drive = destination?.match(/^([a-z]):[\\/]/i)?.[1]?.toUpperCase();
    const location = drive ? `${drive} 盘` : "目标磁盘";
    const copying = /\bcopyfile\b/i.test(message);
    return `${location}空间不足，${copying ? "无法创建百度网盘启动缓存" : "无法写入百度网盘所需文件"}。请释放磁盘空间后重试。`;
  }
  return message
    .replace(/^Error invoking remote method '[^']+':\s*/, "")
    .replace(/^(?:Error:\s*)?(?:\(FiberFailure\)\s*)?(?:CdpConnectionError:\s*)?/, "");
}
