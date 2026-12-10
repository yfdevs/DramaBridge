import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { publishFileServer, cleanUploadedVersion } from "./publish-file-server.mjs";

// Called before the existing read-only file server handler.
export function createUploadHandler({ root, tokenFile }) {
  return async (req, res) => {
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname !== "/api/releases" && !pathname.startsWith("/api/releases/")) return false;
    const reply = (status, message) => {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ message }));
    };
    try {
      const expected = Buffer.from(`Bearer ${(await readFile(tokenFile, "utf8")).trim()}`);
      const received = Buffer.from(req.headers.authorization ?? "");
      if (expected.length < 40 || expected.length !== received.length || !timingSafeEqual(expected, received)) {
        reply(401, "Unauthorized");
        return true;
      }
      if (pathname === "/api/releases" && req.method === "GET") {
        reply(200, "Ready");
        return true;
      }
      const match = /^\/api\/releases\/(\d+\.\d+\.\d+)\/([^/]+)$/.exec(pathname);
      if (!match) { reply(404, "Unknown upload route"); return true; }
      const [, version, name] = match;
      const staging = path.join(root, ".uploads");
      const target = path.join(root, "dramabridge");
      if (name === "publish" && req.method === "POST") {
        await publishFileServer({ version, releaseRoot: staging, target });
        try { await cleanUploadedVersion(staging, version); }
        catch (error) { console.warn(`发布成功，上传暂存清理未完成：${error.message}`); }
        reply(200, "Published");
        return true;
      }
      const installer = `DramaBridge-Windows-${version}-Setup.exe`;
      const limits = { [installer]: 4 * 1024 ** 3, [`${installer}.blockmap`]: 64 * 1024 ** 2, "latest.yml": 1024 ** 2 };
      if (req.method !== "PUT" || !Object.hasOwn(limits, name)) { reply(405, "Unsupported upload"); return true; }
      const limit = limits[name];
      if (Number(req.headers["content-length"]) > limit) { reply(413, "File too large"); return true; }
      const directory = path.join(staging, version);
      await mkdir(directory, { recursive: true });
      const temporary = path.join(directory, `.${randomUUID()}.tmp`);
      let size = 0;
      try {
        await pipeline(req, new Transform({ transform(chunk, _encoding, callback) {
          size += chunk.length;
          callback(size > limit ? new Error("File too large") : null, chunk);
        } }), createWriteStream(temporary, { flags: "wx" }));
        if (!size) throw new Error("Empty upload");
        await rename(temporary, path.join(directory, name));
      } finally {
        await rm(temporary, { force: true });
      }
      reply(201, "Uploaded");
    } catch (error) {
      if (!res.destroyed) reply(400, error.message);
    }
    return true;
  };
}
