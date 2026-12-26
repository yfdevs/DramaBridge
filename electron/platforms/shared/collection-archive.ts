import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export type ReportAttempt = {
  url: string; body: string; header: string; key: string; attempt: number; accountId: string;
};
const retention = 72 * 60 * 60_000;
const archiveName = /^report-(\d{13})-[\w-]+-(?:dramas|playbacks)-[\w-]+-[a-f0-9-]{36}-\d+\.(?:json|curl\.txt)$/;

export async function archiveReport(directory: string, report: ReportAttempt) {
  const { url, body, header, key, attempt, accountId } = report;
  const [platform, , endpoint] = new URL(url).pathname.split("/").slice(-3);
  const account = accountId.replace(/[^\w-]/g, "_").slice(0, 48) || "unknown";
  const stem = `report-${Date.now()}-${platform}-${endpoint}-${account}-${key}-${attempt}`;
  if (!archiveName.test(stem + ".json")) throw Error("采集请求文件名无效");
  const quote = (value: string) => "'" + value.replace(/'/g, process.platform === "win32" ? "''" : "'\"'\"'") + "'";
  const curl = [
    process.platform === "win32" ? "curl.exe" : "curl", "--request POST", "--url", quote(url),
    "--header 'Content-Type: application/json'", "--header", quote(header + ": <TOKEN>"),
    "--header", quote("Idempotency-Key: " + key), "--data-binary", quote("@" + stem + ".json"),
  ].join(" ");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const save = (suffix: string, data: string) =>
    writeFile(path.join(directory, stem + suffix), data, { flag: "wx", mode: 0o600 });
  await save(".json", body);
  await save(".curl.txt", curl + "\n");
}

export async function pruneReports(directory: string, now = Date.now()) {
  const files = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  let failures = 0;
  for (const file of files) {
    const match = archiveName.exec(file.name);
    if (!file.isFile() || !match || Number(match[1]) >= now - retention) continue;
    await unlink(path.join(directory, file.name)).catch(error => {
      if (error.code !== "ENOENT") failures++;
    });
  }
  if (failures) throw Error(`有 ${failures} 个采集请求文件清理失败`);
}
