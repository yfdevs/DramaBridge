import { access, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execa } from "execa";

if (process.platform !== "win32" || !process.env.LOCALAPPDATA) throw new Error("请在文件服务器所在 Windows 电脑运行");
const state = path.join(process.env.LOCALAPPDATA, "FileServer");
const server = path.join(state, "file-server.mjs");
const tokenFile = path.join(state, "upload-token");
const original = await readFile(server, "utf8");
let updated = original;
const marker = "// DramaBridge release upload API";
try { await access(tokenFile); }
catch (error) {
  if (error.code !== "ENOENT") throw error;
  await writeFile(tokenFile, `${randomBytes(32).toString("hex")}\n`, { flag: "wx" });
}
if (!original.includes(marker)) {
  if (!original.includes("http.createServer(async (req, res) => {")) throw new Error("现有文件服务结构不匹配，请检查后安装");
  await writeFile(path.join(state, "file-server.before-upload.mjs"), original, { flag: "wx" });
  const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, "file-server-upload.mjs")).href;
  updated = updated.replace("http.createServer(async (req, res) => {", `${marker}
const { createUploadHandler } = await import(${JSON.stringify(moduleUrl)});
const handleUpload = createUploadHandler({ root, tokenFile: ${JSON.stringify(tokenFile)} });
const server = http.createServer(async (req, res) => {
  if (await handleUpload(req, res)) return;`)
    + "\nserver.requestTimeout = 60 * 60_000;\n";
}
// Close the manifest file before writing to a potentially slow or stalled
// client. Keeping a streaming Windows handle open blocks atomic feed updates.
const manifestMarker = "// Buffer update manifests before sending them to clients.";
if (!updated.includes(manifestMarker)) {
  const rangeStart = "let start = 0, end = stat.size - 1, status = 200;";
  const streamStart = "const stream = createReadStream(target, {start,end});";
  if (!updated.includes(rangeStart) || !updated.includes(streamStart)) {
    throw new Error("现有文件服务下载结构不匹配，无法安装更新清单占用修复");
  }
  updated = updated.replace(rangeStart, `${manifestMarker}
    const manifestBody = path.basename(target) === 'latest.yml' ? await readFile(target) : null;
    if (manifestBody) stat.size = manifestBody.length;
    ${rangeStart}`)
    .replace(streamStart, `if (manifestBody) return res.end(manifestBody.subarray(start, end + 1));
    ${streamStart}`);
}
if (updated !== original) await writeFile(server, updated);
for (const action of ["Stop", "Start"]) {
  await execa("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "D:/FileServer/file-server.ps1", "-Action", action], {
    windowsHide: true,
    stdio: "ignore",
  });
}
console.log(`上传接口已安装。密钥保存在 ${tokenFile}（未写入仓库）。`);
