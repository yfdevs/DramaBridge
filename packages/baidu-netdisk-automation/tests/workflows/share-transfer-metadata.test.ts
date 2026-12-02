import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { runInNewContext } from "node:vm";
import { WebSocketServer } from "ws";
import { saveShareToOwnNetdisk } from "../../src/workflows/download-baidu-folder.js";

test("real injected transfer script uses fresh share metadata and rejects -9 before any cloud write", async () => {
  for (const rootState of ["valid", "missing", "empty", "normalized", "root-cover", "mixed-root-covers", "mixed-proof-covers", "door-covers", "honghuang-covers", "title-covers", "poster-files-only", "poster-files-only-empty", "poster-files-only-stale-sibling", "poster-files-only-incomplete"]) {
    const posterOnly = rootState.startsWith("poster-files-only");
    const ownEntries: any[] = [];
    const transferredIds: string[] = [];
    const hasTitle = rootState === "title-covers";
    const hasDoor = rootState === "door-covers", hasHonghuang = rootState === "honghuang-covers";
    const hasMixedProofCovers = rootState === "mixed-proof-covers" || rootState === "poster-files-only" || rootState === "poster-files-only-stale-sibling" || hasDoor || hasHonghuang || hasTitle;
    const proofDirectory = hasDoor ? "封面和工程文件截图" : hasHonghuang ? "封面和工程文件" : "工程";
    const coverNames = hasTitle ? ["清水照人心-1.png", "清水照人心.png"] : hasDoor ? ["3：4.png", "4：3.png"] : hasHonghuang ? ["横板封面4：3.png", "竖版封面3：4.png"] : ["封面1.png", "封面2.png"];
    const hasRootImages = rootState === "root-cover" || rootState === "mixed-root-covers" || hasMixedProofCovers;
    const hasOwnRoot = rootState === "normalized" || hasRootImages;
    const rootImages = rootState === "root-cover" ? ["b45d282d3a0b4caa2413ff0af78b97d8.png"]
      : rootState === "mixed-root-covers" ? ["3e1702c00857a6f7302180270d997fce.png", "6eb5e61c6393f75922480b7dc2b35b30.png",
        "7d62a6ad7dab3427f642c77bf13b9ad6.png", "626fa0a02c9b5a1b2abbb89343ce37ab.png", "entity_16.png"]
      : hasMixedProofCovers ? ["何桂英.png", "陆铮.png"] : [];
    const failRoot = rootState === "missing";
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const title = hasTitle ? "清水照人心" : hasDoor ? "我家的门，标价十五万" : hasHonghuang ? "洪荒：文明从六岁开始第2季" : "周丽君-被断销路，我建冷库破局";
    const real = "/原始素材/" + title;
    const virtual = "/sharelink1099807332123-176267936097208/" + title;
    const root = { fs_id: 10, path: real, server_filename: title, isdir: 1, size: 0 };
    const proofFiles = (directory: string) => ["1.jpg", ...coverNames, "第1集工程文件.png", "海报工程截图.png"].map((name, index) => ({
      fs_id: 100 + index, path: directory + "/" + name, server_filename: name, isdir: 0, size: 1400000,
    }));
    const fresh = { shareid: "123", share_uk: "456", bdstoken: "fresh-token", file_list: [root] };
    const calls: string[] = [];
    let writes = 0;
    server.on("connection", (socket) => {
      socket.on("message", async (raw) => {
        const message = JSON.parse(String(raw));
        try {
          const value =
            message.method === "Runtime.evaluate"
              ? await runInNewContext(message.params.expression, {
                  URL,
                  URLSearchParams,
                  AbortController,
                  setTimeout,
                  clearTimeout,
                  location: { href: "https://pan.baidu.com/s/1fresh" },
                  document: { cookie: "", querySelectorAll: () => [] },
                  localStorage: { getItem: () => "", setItem: () => undefined },
                  // Deliberately stale metadata matches the requested title. It must
                  // not take precedence over HTML fetched from the verified link.
                  yunData: {
                    shareid: "old",
                    share_uk: "old",
                    bdstoken: "old",
                    file_list: [{ ...root, path: virtual }],
                  },
                  console: { log: () => undefined },
                  fetch: async (input: string, init: RequestInit) => {
                    const url = new URL(input, "https://pan.baidu.com");
                    calls.push(url.pathname);
                    if (url.pathname === "/share/verify")
                      return { ok: true, json: async () => ({ errno: 0, randsk: "fixture" }) };
                    if (posterOnly && url.pathname === "/api/list") return { ok: true, json: async () => ({errno: 0,
                      list: ownEntries.filter(entry => entry.path.slice(0, entry.path.lastIndexOf("/")) === (url.searchParams.get("dir") === "/" ? "" : url.searchParams.get("dir")))}) };
                    if (posterOnly && url.pathname === "/api/create") {
                      const data = new URLSearchParams(String(init.body));
                      const path = data.get("path")!;
                      const entry = {path, server_filename:path.split("/").pop(), fs_id:1000+ownEntries.length, isdir:1};
                      ownEntries.push(entry); writes++;
                      return {ok:true, json:async()=>({errno:0,...entry})};
                    }
                    if (posterOnly && url.pathname === "/share/transfer") {
                      const data = new URLSearchParams(String(init.body));
                      const ids = JSON.parse(data.get("fsidlist")!);
                      for(const id of ids) {
                        const source = proofFiles(real + "/" + proofDirectory).find(file=>String(file.fs_id)===String(id));
                        assert.ok(source, "only selected cover files may be transferred, never the wrapper, directory, or video");
                        assert.ok(coverNames.includes(source.server_filename));
                        transferredIds.push(String(id));
                        ownEntries.push({...source, fs_id:2000+ownEntries.length, path:data.get("path")+"/"+source.server_filename});
                      }
                      writes++;
                      return {ok:true,json:async()=>({errno:0})};
                    }
                    if (init.method === "POST") {
                      writes++;
                      throw new Error("unexpected cloud write");
                    }
                    if (url.pathname === "/s/1fresh")
                      return {
                        ok: true,
                        text: async () => `locals.mset(${JSON.stringify(fresh)})`,
                      };
                    if (url.pathname === "/share/list") {
                      assert.equal(url.searchParams.get("shareid"), "123");
                      assert.equal(url.searchParams.get("uk"), "456");
                      assert.equal(url.searchParams.get("bdstoken"), "fresh-token");
                      if (url.searchParams.get("root") === "1") {
                        assert.equal(url.searchParams.has("dir"), false);
                        return {
                          ok: true,
                          json: async () =>
                            failRoot
                              ? { errno: -9, request_id: "987" }
                              : { errno: 0, list: rootState === "empty" ? [] : [root] },
                        };
                      }
                      assert.equal(url.searchParams.get("root"), "0");
                      if (url.searchParams.get("dir") === real + "/无字幕成片")
                        return { ok: true, json: async () => ({errno:-9, request_id:"stale"}) };
                      if (hasMixedProofCovers && url.searchParams.get("dir") === real + "/" + proofDirectory)
                        return { ok: true, json: async () => ({ errno: 0, list: proofFiles(real + "/" + proofDirectory) }) };
                      assert.equal(url.searchParams.get("dir"), real);
                      return {
                        ok: true,
                        json: async () => ({
                          errno: 0,
                          list: [
                            {
                              fs_id: 11,
                              path: real + "/第1集.mp4",
                              server_filename: "第1集.mp4",
                              isdir: 0,
                              size: 10,
                              md5: "test-content",
                            },
                            ...rootImages.map((name, index) => ({ fs_id: 12 + index, path: real + "/" + name,
                              server_filename: name, isdir: 0, size: 1400000 })),
                            ...(["poster-files-only-stale-sibling","poster-files-only-incomplete"].includes(rootState)
                              ? [{ fs_id: 89, path: real+"/无字幕成片", server_filename:"无字幕成片", isdir:1, size:0 }] : []),
                            ...(hasMixedProofCovers ? [{ fs_id: 90, path: real + "/" + proofDirectory, server_filename: proofDirectory, isdir: 1, size: 0 }] : []),
                          ],
                        }),
                      };
                    }
                    if (url.pathname === "/api/list") {
                      if (hasMixedProofCovers && url.searchParams.get("dir") === "/" + title + "/" + proofDirectory)
                        return { ok: true, json: async () => ({ errno: 0, list: proofFiles("/" + title + "/" + proofDirectory) }) };
                      if (hasOwnRoot) return { ok: true, json: async () => ({ errno: 0,
                        list: url.searchParams.get("dir") === "/"
                          ? [{ fs_id: 20, isdir: 1, path: "/" + title, server_filename: title }]
                          : [{ fs_id: 21, isdir: 0, path: "/" + title + "/" + (hasRootImages ? "第1集.mp4" : title + "-第1集.mp4"),
                              server_filename: hasRootImages ? "第1集.mp4" : title + "-第1集.mp4", size: 10, md5: "test-content" },
                            ...rootImages.map((name, index) => ({ fs_id: 22 + index, isdir: 0, path: "/" + title + "/" + name,
                              server_filename: name, size: 1400000 })),
                            ...(hasMixedProofCovers ? [{ fs_id: 90, path: "/" + title + "/" + proofDirectory, server_filename: proofDirectory, isdir: 1, size: 0 }] : [])] }) };
                      throw new Error("confirmed correct source before transfer");
                    }
                    throw new Error("unexpected endpoint: " + url.pathname);
                  },
                })
              : undefined;
          socket.send(JSON.stringify({ id: message.id, result: { result: { value } } }));
        } catch (error) {
          socket.send(
            JSON.stringify({
              id: message.id,
              result: { exceptionDetails: { exception: { description: String(error) } } },
            }),
          );
        }
      });
    });
    try {
      const operation = saveShareToOwnNetdisk(
          {
            id: "share",
            type: "page",
            title,
            url: "https://pan.baidu.com/s/1fresh",
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}`,
          },
          { name: title, link: "https://pan.baidu.com/s/1fresh", pwd: "1234" },
          posterOnly ? { posterFilesOnly: true } : rootState === "normalized" ? { normalizedVideoEpisodeCount: 1 } : {},
        );
      if (posterOnly) {
        if (rootState.endsWith("-incomplete")) {
          await assert.rejects(operation, /目录未查全.*-9/);
          assert.equal(writes, 0);
        } else if (rootState.endsWith("-empty")) {
          await assert.rejects(operation, /未发现封面候选/);
          assert.equal(writes, 0, "no empty folder or full-resource fallback may be saved");
        } else {
          const result = await operation;
          assert.equal(result.remoteVideos.files.length, 0);
          assert.deepEqual(result.remotePosters.files.map(file=>file.name), coverNames);
          assert.equal(result.temporaryTransfer?.createdByAutomation, true);
          assert.equal(transferredIds.length, 2);
          assert.ok(ownEntries.every(entry=>entry.isdir || coverNames.includes(entry.server_filename)));
        }
      } else if (hasOwnRoot) {
        const result = await operation;
        assert.equal(result.resourceRootPath, "/" + title);
        assert.equal(result.remoteVideos.files.length, 1);
        if (rootState === "root-cover") {
          assert.equal(result.remotePosters.files.length, 1);
          assert.equal(result.remotePosters.files[0].name, "b45d282d3a0b4caa2413ff0af78b97d8.png");
        }
        if (rootState === "mixed-root-covers") {
          assert.equal(result.remotePosters.selection, "image-content");
          assert.equal(result.remotePosters.files.length, 5);
          assert.ok(result.remotePosters.files.every(file => file.posterFileOnly));
          assert.ok(result.remotePosters.files.some(file => file.name === "entity_16.png"));
        }
        if (hasMixedProofCovers) {
          assert.equal(result.remotePosters.selection, "image-content", "title candidates require local verification and override unrelated root portraits");
          if(hasTitle)assert.ok(result.remotePosters.resourceNames?.includes(title));
          assert.deepEqual(result.remotePosters.files.map(file => file.name), coverNames);
          assert.equal(result.remotePosters.files[0].path, "/" + title + "/" + proofDirectory + "/" + coverNames[0]);
          assert.equal(result.remotePosters.files[0].posterFileOnly, true, "download the finished cover without its proof folder");
        }
      } else await assert.rejects(operation,
        failRoot
          ? /errno=-9.*request_id=987/
          : rootState === "empty"
            ? /没有解析到可转存文件元数据/
            : /confirmed correct source before transfer/,
      );
      if (!posterOnly) assert.equal(writes, 0);
      if (posterOnly) continue;
      assert.equal(
        calls.filter((endpoint) => endpoint === "/share/list").length,
        hasMixedProofCovers ? 3 : ["valid", "normalized", "root-cover", "mixed-root-covers"].includes(rootState) ? 2 : 1,
      );
      assert.equal(calls.includes("/api/list"), ["valid", "normalized", "root-cover", "mixed-root-covers", "mixed-proof-covers", "door-covers", "honghuang-covers", "title-covers"].includes(rootState));
    } finally {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }
});
