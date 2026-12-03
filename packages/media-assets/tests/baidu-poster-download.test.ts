import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { readAiImageSource } from "@dramabridge/ai";
import { ensureBaiduNetdiskEpisodeVideos, type BaiduNetdiskDownloadTaskStatus } from "../src/baidu-netdisk.js";
import { listLocalPosterImages } from "../src/index.js";

test("rejects blank hash-named images beside video and ownership folders and prefers explicit covers", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hashed-poster-"));
  const resourceName = "一元餐盒的代价";
  const resource = path.join(root, resourceName);
  const hash = "b45d282d3a0b4caa2413ff0af78b97d8.png";
  try {
    await mkdir(path.join(resource, "权属"), { recursive: true });
    await mkdir(path.join(resource, "视频"));
    const image = await sharp({ create: { width: 20, height: 30, channels: 3, background: "blue" } }).png().toBuffer();
    await writeFile(path.join(resource, hash), image);
    await writeFile(path.join(resource, "权属", "工程.png"), image);
    await writeFile(path.join(resource, "简介.txt"), "简介");
    assert.equal((await listLocalPosterImages({ root, resourceName }))[0]?.name, undefined);
    assert.equal((await listLocalPosterImages({ root: path.join(resource, "权属"), resourceName, rootIsResourceDir: true })).length, 0);
    await mkdir(path.join(resource, "封面"));
    await writeFile(path.join(resource, "封面", "001.png"), image);
    assert.equal((await listLocalPosterImages({ root, resourceName }))[0]?.name, "001.png", "dedicated cover directory wins over a generic root image");
    await rm(path.join(resource, "封面"), { recursive: true });
    await writeFile(path.join(resource, "avatar.png"), image);
    assert.equal((await listLocalPosterImages({ root, resourceName }))[0]?.name, undefined, "character avatars are not cover candidates");
    await writeFile(path.join(resource, "another.png"), image);
    assert.equal((await listLocalPosterImages({ root, resourceName })).length, 0, "multiple portrait candidates remain ambiguous");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("mixed 工程 materials prefer finished landscape posters over root character portraits and exclude proof screenshots", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "cherry-posters-"));
  const resourceName = "两筐樱桃，赔掉一座市场";
  const resource = path.join(root, resourceName);
  try {
    const proof = path.join(resource, "工程");
    const aiProof = path.join(resource, "AI制作证明");
    await mkdir(proof, { recursive: true });
    await mkdir(aiProof);
    const portrait = await sharp({ create: { width: 90, height: 160, channels: 3, background: "blue" } }).png().toBuffer();
    const landscape = await sharp({ create: { width: 160, height: 90, channels: 3, background: "red" } }).png().toBuffer();
    for (const name of ["何桂英.png", "陆铮.png"]) await writeFile(path.join(resource, name), portrait);
    for (const name of ["1.png", "封面1.png", "封面2.png", "海报工程截图.png", "封面生成记录.png"])
      await writeFile(path.join(proof, name), landscape);
    await writeFile(path.join(aiProof, "封面.png"), portrait);
    const posters = await listLocalPosterImages({ root, resourceName, includeAllMatches: true });
    assert.deepEqual(posters.map(file => file.name), ["封面1.png", "封面2.png"]);
    assert.ok(posters.every(file => file.width === 160 && file.height === 90));
    assert.equal((await listLocalPosterImages({ root, resourceName }))[0]?.name, "封面1.png");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("local abbreviated 漫剧封 filenames are explicit covers, while screenshot-only cover directories are rejected", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "abbreviated-posters-"));
  const resourceName = "抵押宾利换牦牛";
  const resource = path.join(root, resourceName);
  try {
    await mkdir(path.join(resource, "封面"), { recursive: true });
    const image = await sharp({ create: { width: 160, height: 90, channels: 3, background: "blue" } }).png().toBuffer();
    const name = "抵押宾利换牦牛漫剧封-图片-16-9横向高原雪山场景延展.png";
    await writeFile(path.join(resource, name), image);
    await writeFile(path.join(resource, "封面", "海报截图.png"), image);
    assert.deepEqual((await listLocalPosterImages({ root, resourceName, includeAllMatches: true })).map(file => file.name), [name]);
    await rm(path.join(resource, name));
    assert.equal((await listLocalPosterImages({ root, resourceName })).length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("mixed root images wait for every candidate and select 竖版封面.png instead of editor screenshots", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mixed-root-poster-"));
  try {
    const downloaded = path.join(root, "batch", "海报封面");
    await mkdir(downloaded, { recursive: true });
    const landscape = await sharp({ create: { width: 160, height: 90, channels: 3, background: "blue" } }).png().toBuffer();
    const portrait = await sharp({ create: { width: 90, height: 160, channels: 3, background: "red" } }).png().toBuffer();
    const names = ["3e1702c00857a6f7302180270d997fce.png", "6eb5e61c6393f75922480b7dc2b35b30.png",
      "7d62a6ad7dab3427f642c77bf13b9ad6.png", "626fa0a02c9b5a1b2abbb89343ce37ab.png", "竖版封面.png"];
    for (const name of names.slice(0, -1)) await writeFile(path.join(downloaded, name), landscape);
    let checks = 0;
    const logs: string[] = [];
    const result = await ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test", resourceName: "大旱将至：我把祖宅三百块卖了",
      localEpisodeVideoRoot: path.join(root, "output"), downloadEpisodeVideos: false,
      requiredPosterImages: 1, stableCompletePolls: 2, pollIntervalMs: 1, timeoutMs: 15000,
      onLog: message => logs.push(message),
      downloadShare: async () => ({ share: { link: "", pwd: "", name: "剧目" }, completed: false, skippedExisting: false,
        posterDownload: { root: downloaded, selection: "unique-root-portrait", files: names.map(name => ({ name, path: `/短剧/原始素材/${name}`, size: name === "竖版封面.png" ? portrait.length : landscape.length })) } }),
      getDownloadTaskStatus: async request => {
        checks++;
        if (checks === 1) {
          assert.equal(request.targetName, "竖版封面.png");
          await writeFile(path.join(downloaded, "竖版封面.png"), portrait);
        }
        return { found: true, completed: false, status: "2", tasks: [] };
      },
    });
    const posters = await listLocalPosterImages({ root: result.localPath, rootIsResourceDir: true, resourceName: "剧目" });
    assert.equal(posters.length, 1);
    assert.equal(posters[0].width, 90);
    assert.equal(posters[0].height, 160);
    const source = await readAiImageSource(posters[0].file);
    assert.equal(source?.name, "竖版封面.png");
    assert.equal(source?.netdiskPath, "/短剧/原始素材/竖版封面.png");
    assert.ok(logs.some(message => message.includes("选用=竖版封面.png")));
    assert.equal((await readdir(path.join(result.localPath, "海报封面", "原始图片"))).length, 5);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("downloaded mixed candidates with two blank 1086x1448 files require title evidence", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "multiple-ratio-covers-"));
  try {
    const names = ["搬砖工修百亿机组-1.png", "工地搬砖，修百亿设备-3.png", "陈峰.png", "工程1.png"];
    for (const [index, name] of names.entries()) await sharp({ create: {
      width: index < 2 ? 1086 : 1672, height: index < 2 ? 1448 : 941, channels: 3, background: index ? "blue" : "red",
    } }).png().toFile(path.join(root, name));
    await assert.rejects(ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test", resourceName: "工地短剧", localEpisodeVideoRoot: path.join(root, "out"),
      downloadEpisodeVideos: false, requiredPosterImages: 1, stableCompletePolls: 2, pollIntervalMs: 1, timeoutMs: 3000,
      downloadShare: async () => ({ share: { link: "", pwd: "", name: "工地短剧" }, completed: false, skippedExisting: false,
        posterDownload: { root, selection: "unique-root-portrait", files: names.map(name => ({ name })) } }),
    }), /poster-candidates-ambiguous/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const portraitCount of [0, 2]) {
  test(`root candidates with ${portraitCount} portraits ${portraitCount === 0 ? "allow missing-poster AI fallback" : "remain ambiguous"}`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ambiguous-root-poster-"));
    try {
      for (let index = 0; index < 2; index++) await sharp({ create: {
        width: portraitCount === 0 && index === 1 ? 60 : 30, height: index < portraitCount ? 40 : 20, channels: 3, background: "blue",
      } }).png().toFile(path.join(root, `${index}.png`));
      await assert.rejects(ensureBaiduNetdiskEpisodeVideos({
        shareText: "https://pan.baidu.com/s/test", resourceName: "剧目", localEpisodeVideoRoot: path.join(root, "out"),
        downloadEpisodeVideos: false, requiredPosterImages: 1, stableCompletePolls: 2, pollIntervalMs: 1, timeoutMs: 2000,
        downloadShare: async () => ({ share: { link: "", pwd: "", name: "剧目" }, completed: false, skippedExisting: false,
          posterDownload: { root, selection: "unique-root-portrait", files: [{ name: "0.png" }, { name: "1.png" }] } }),
      }), error => {
        if (portraitCount === 0) {
          assert.match(String(error), /poster-landscape-only/);
          assert.equal((error as { _tag?: string })._tag, "RemoteMaterialValidationError");
          assert.equal((error as { material?: string }).material, "poster");
          assert.equal((error as { landscapeReferenceFile?: string }).landscapeReferenceFile, path.join(root, "1.png"));
        } else {
          assert.match(String(error), /poster-candidates-ambiguous/);
          assert.match(String(error), /0.png.*1.png/);
          assert.doesNotMatch(String(error), /AI|数量不足/);
        }
        return true;
      });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

for (const shape of [{ width: 30, height: 20 }, { width: 20, height: 20 }, { width: 20, height: 30 }]) {
  test(`poster-only download accepts a complete ${shape.width}x${shape.height} image without waiting for unrelated files`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "poster-only-"));
    try {
      const downloaded = path.join(root, "batch", "海报封面");
      await mkdir(downloaded, { recursive: true });
      const image = await sharp({ create: { ...shape, channels: 3, background: "red" } }).png().toBuffer();
      let checks = 0;
      const result = await ensureBaiduNetdiskEpisodeVideos({
        shareText: "https://pan.baidu.com/s/test", resourceName: "原剧", localEpisodeVideoRoot: path.join(root, "output"),
        downloadEpisodeVideos: false, requiredPosterImages: 1, stableCompletePolls: 2, pollIntervalMs: 1, timeoutMs: 2000,
        downloadShare: async () => ({ share: { link: "", pwd: "", name: "视频目录" }, completed: false, skippedExisting: false,
          posterDownload: { root: downloaded, files: [{ name: "001.png", size: image.length }] } }),
        getDownloadTaskStatus: async request => {
          assert.equal(request.targetName, "001.png"); assert.equal(request.expectedDownloadRoot, downloaded);
          checks++;
          if (checks === 1) await writeFile(path.join(downloaded, "001.png"), image);
          await writeFile(path.join(root, "batch", "第1集.mp4"), String(checks));
          return { found: true, completed: false, status: "2", tasks: [] };
        },
      });
      assert.equal(result.episodeCount, 0);
      assert.ok(checks < 4);
      assert.deepEqual((await readdir(path.join(result.localPath, "海报封面"))).filter(x => x.endsWith(".png")), ["原剧 - 海报.png"]);
      assert.equal((await listLocalPosterImages({ root: result.localPath, rootIsResourceDir: true, resourceName: "原剧" })).length, 1);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

for (const mode of ["missing", "corrupt", "partial", "paused", "failed", "unavailable"] as const) {
  test(`poster-only download reports ${mode} promptly with the exact file and directory`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), "poster-error-"));
    try {
      await assert.rejects(ensureBaiduNetdiskEpisodeVideos({
        shareText: "https://pan.baidu.com/s/test", resourceName: "原剧", localEpisodeVideoRoot: path.join(root, "out"),
        downloadEpisodeVideos: false, requiredPosterImages: 1, pollIntervalMs: 1, timeoutMs: 2000,
        downloadShare: async () => ({ share: { link: "", pwd: "", name: "视频目录" }, completed: false, skippedExisting: false,
          posterDownload: { root, files: [{ name: "001.png", size: 10 }] } }),
        getDownloadTaskStatus: async (): Promise<BaiduNetdiskDownloadTaskStatus> => {
          if (mode === "unavailable") throw new Error("客户端不可用");
          if (mode === "corrupt" || mode === "partial") await writeFile(path.join(root, "001.png"), mode === "corrupt" ? "1234567890" : "123");
          return { found: mode !== "missing", completed: mode === "corrupt" || mode === "partial", status: mode === "paused" ? "3" : mode === "failed" ? "5" : "2", tasks: [] };
        },
      }), error => {
        const text = String(error);
        assert.match(text, /poster-download-(missing|invalid|stopped|status)/);
        assert.doesNotMatch(text, /超时/);
        if (mode !== "unavailable") { assert.ok(text.includes(root)); assert.match(text, /001.png/); }
        return true;
      });
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}


test("content-selected mixed downloads reject a blank landscape with AI metadata",async()=>{
 const root=await mkdtemp(path.join(tmpdir(),"ai-mixed-download-"));
 try{
  const downloaded=path.join(root,"batch");await mkdir(downloaded);
  await sharp({create:{width:80,height:60,channels:3,background:"red"}})
   .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:CreatorTool="ComfyUI"/></rdf:RDF></x:xmpmeta>')
   .png().toFile(path.join(downloaded,"a9f.png"));
  await sharp({create:{width:60,height:80,channels:3,background:"blue"}}).png().toFile(path.join(downloaded,"1.png"));
  await assert.rejects(ensureBaiduNetdiskEpisodeVideos({
   shareText:"https://pan.baidu.com/s/test",resourceName:"元数据封面",localEpisodeVideoRoot:path.join(root,"out"),
   downloadEpisodeVideos:false,requiredPosterImages:1,stableCompletePolls:2,pollIntervalMs:1,timeoutMs:3000,
   downloadShare:async()=>({share:{link:"",pwd:"",name:"元数据封面"},completed:false,skippedExisting:false,
    posterDownload:{root:downloaded,selection:"image-content",files:[{name:"a9f.png"},{name:"1.png"}]}}),
  }), /poster-candidates-ambiguous/);
 }finally{await rm(root,{recursive:true,force:true});}
});
test("same basename from two remote directories preserves both source images and directions", async () => {
  const root = await mkdtemp(path.join(tmpdir(),"poster-collision-"));
  try {
    const files = [];
    for (const [index,width,height] of [[1,80,120],[2,120,80]]) {
      const localSubdir = "source-" + String(index).padStart(20,"0");
      await mkdir(path.join(root,localSubdir));
      const image = await sharp({create:{width,height,channels:3,background:"red"}}).png().toBuffer();
      await writeFile(path.join(root,localSubdir,"封面.png"),image);
      files.push({name:"封面.png",size:image.length,path:"/来源"+index+"/封面.png",localSubdir});
    }
    const result=await ensureBaiduNetdiskEpisodeVideos({shareText:"https://pan.baidu.com/s/test",resourceName:"原剧",
      localEpisodeVideoRoot:path.join(root,"output"),downloadEpisodeVideos:false,requiredPosterImages:2,
      stableCompletePolls:1,pollIntervalMs:1,timeoutMs:3000,
      downloadShare:async()=>({share:{link:"",pwd:"",name:"原剧"},completed:false,skippedExisting:false,posterDownload:{root,files}})});
    const images=await listLocalPosterImages({root:result.localPath,rootIsResourceDir:true,resourceName:"原剧",includeAllMatches:true});
    assert.deepEqual(images.map(x=>[x.width,x.height]),[[80,120],[120,80]]);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test("chooses a higher resolution cover when two labelled posters have unreadable titles", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "duplicate-labelled-covers-"));
  try {
    for (const width of [320, 640]) {
      const dir = path.join(root, String(width));
      await mkdir(dir);
      const image = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width*1.5}"><rect width="100%" height="100%" fill="white"/><text x="20" y="120" font-size="36">ANY TITLE</text></svg>`);
      await sharp(image).jpeg().toFile(path.join(dir, "封面图.jpg"));
    }
    const [cover] = await listLocalPosterImages({ root, rootIsResourceDir: true, resourceName: "归途" });
    assert.equal(cover?.file, path.join(root, "640", "封面图.jpg"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
