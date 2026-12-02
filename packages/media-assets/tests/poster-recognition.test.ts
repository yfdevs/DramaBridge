import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { deflateSync } from "node:zlib";
import { inspectImageGeneration, classifyImageGenerationMetadata } from "../src/image-forensics.js";
import { recognizePosterCandidates } from "../src/poster-recognition.js";
import { listLocalPosterImages } from "../src/index.js";

function chunk(type: string, bytes: Buffer) {
  const data = Buffer.concat([Buffer.from(type), bytes]);
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, data, checksum]);
}

test("an unreadable anonymous candidate reports recognition failure instead of guessing from its ratio", async () => {
  await assert.rejects(recognizePosterCandidates([
    { name: "a.png", file: "/missing/a.png", width: 1086, height: 1448 },
  ], { root: "/missing", title: "工地短剧" }), /poster-recognition-failed/);
});

test("AI metadata is generation evidence; generic editing and credentials are not AI probabilities", () => {
  assert.equal(classifyImageGenerationMetadata("Adobe Photoshop; c2pa; Content Credentials").score, 0);
  assert.equal(classifyImageGenerationMetadata("trainedAlgorithmicMedia").score, 90);
  assert.equal(classifyImageGenerationMetadata('ComfyUI {"class_type":"KSampler"}').score, 90);
  assert.equal(classifyImageGenerationMetadata("Snipping Tool; Gemini").screenshot, true);
  assert.equal(classifyImageGenerationMetadata("Snipping Tool; Gemini").score, 0);
});

test("reads compressed PNG generation metadata, ignores unrelated chunks and bounds decompression", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "image-forensics-"));
  try {
    const png = await sharp({create:{width:60,height:40,channels:3,background:"blue"}}).png().toBuffer();
    const cases = [
      {type:"zTXt", data:Buffer.concat([Buffer.from("parameters\0\0"),deflateSync("Steps: 30, Sampler: Euler")]), score:90},
      {type:"iTXt", data:Buffer.concat([Buffer.from("Software\0\x01\0\0\0"),deflateSync("Gemini")]), score:90},
      {type:"tEXt", data:Buffer.from("Software\0Adobe Photoshop"), score:0},
      {type:"caSe", data:Buffer.from("Gemini OpenAI Midjourney"), score:0},
      {type:"zTXt", data:Buffer.concat([Buffer.from("parameters\0\0"),deflateSync("x".repeat(2_000_000)+"Gemini")]), score:0},
    ];
    for (const [index,item] of cases.entries()) {
      const file=path.join(root,`${index}.png`);
      await writeFile(file,Buffer.concat([png.subarray(0,-12),chunk(item.type,item.data),png.subarray(-12)]));
      assert.equal((await inspectImageGeneration(file)).score,item.score);
    }
  } finally {await rm(root,{recursive:true,force:true});}
});

test("mixed engineering folders retain ratio-named and explicit horizontal/portrait covers from both shares",async()=>{
  const root=await mkdtemp(path.join(tmpdir(),"mixed-share-covers-"));
  try{
    for(const sample of [
      {title:"我家的门，标价十五万",directory:"封面和工程文件截图",names:["3：4.png","4：3.png"]},
      {title:"洪荒：文明从六岁开始第2季",directory:"封面和工程文件",names:["竖版封面3：4.png","横板封面4：3.png"]},
      {title:"九块九进门四万九出门",directory:"封面+工程文件",names:["3比4.png","4比3.png","16比9.png"]},
    ]){
      const folder=path.join(root,sample.title,sample.directory);await mkdir(folder,{recursive:true});
      for(const [index,name] of sample.names.entries())await sharp({create:{width:index?80:60,height:index?60:80,channels:3,background:"red"}}).png().toFile(path.join(folder,name));
      for(const name of ["1.png","第1集工程文件.png","海报工程截图.png"])await sharp({create:{width:160,height:90,channels:3,background:"blue"}}).png().toFile(path.join(folder,name));
      const posters=await listLocalPosterImages({root,resourceName:sample.title,includeAllMatches:true});
      assert.deepEqual(posters.map(file=>file.name).sort(),[...sample.names].sort());
    }
  }finally{await rm(root,{recursive:true,force:true});}
});

test("generation metadata alone cannot establish poster identity",async()=>{
  const root=await mkdtemp(path.join(tmpdir(),"generated-cover-"));
  try{
    const png=await sharp({create:{width:80,height:60,channels:3,background:"blue"}}).png().toBuffer();
    const generated=Buffer.concat([png.subarray(0,-12),chunk("tEXt",Buffer.from("Software\0ComfyUI")),png.subarray(-12)]);
    const files=[];
    for(const name of ["a9f.png","海报截图.png","角色头像.png"]){
      const file=path.join(root,name);await writeFile(file,generated);files.push({name,file,width:80,height:60});
    }
    const portrait=path.join(root,"other.png");await sharp({create:{width:60,height:80,channels:3,background:"red"}}).png().toFile(portrait);
    files.push({name:"other.png",file:portrait,width:60,height:80});
    assert.deepEqual(await recognizePosterCandidates(files,{root,title:"本剧"}),[]);
    assert.deepEqual(await recognizePosterCandidates([files[3]],{root,title:"本剧"}),[]);
  }finally{await rm(root,{recursive:true,force:true});}
});


test("generator filenames in mixed folders still require a visible drama title",async()=>{
 const root=await mkdtemp(path.join(tmpdir(),"mixed-generator-covers-"));
 try{
  const images=["ChatGPT 图像 2026年11月17日 05_59_56-1.png","ChatGPT 图像 2026年11月17日 05_59_57-2.png","TT Image 2.5_1795526670249_0.png","TT Image 2.5_1795526731991_0.png"];
  for(const [title,directory,names] of [["我的生意你接不住","工程文件截图和封面",images.slice(0,2)],["雪岭鹿鸣","封面及工程文件",images.slice(2)],["角色素材","工程",images.slice(0,2)]] as const){
   const folder=path.join(root,title,directory);await mkdir(folder,{recursive:true});
   for(const [index,name]of names.entries())await sharp({create:{width:index?800:600,height:index?600:800,channels:3,background:"blue"}}).png().toFile(path.join(folder,name));
   for(const name of ["1.png","ScreenShot_2026.png","第1集工程文件.png"])await sharp({create:{width:800,height:450,channels:3,background:"red"}}).png().toFile(path.join(folder,name));
   const actorDir=path.join(folder,"角色头像");await mkdir(actorDir);
   await sharp({create:{width:600,height:800,channels:3,background:"blue"}}).png().toFile(path.join(actorDir,"TT Image 2.5_1795526670249_9.png"));
   const posters=await listLocalPosterImages({root,resourceName:title,includeAllMatches:true});
   assert.deepEqual(posters.map(file=>file.name).sort(),[]);
  }
 }finally{await rm(root,{recursive:true,force:true});}
});


test("screenshot software metadata overrides generator-filename hints in mixed cover candidates",async()=>{
 const root=await mkdtemp(path.join(tmpdir(),"generator-screenshot-"));
 try{
  const name="TT Image 2.5_1795526670249_0.png",file=path.join(root,name);
  await sharp({create:{width:600,height:800,channels:3,background:"white"}})
   .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:CreatorTool="Snipaste"/></rdf:RDF></x:xmpmeta>')
   .png().toFile(file);
  assert.deepEqual(await recognizePosterCandidates([{name,file,width:600,height:800}],{root,title:"本剧"}),[]);
 }finally{await rm(root,{recursive:true,force:true});}
});


test("titled ratio files in dedicated cover folders remain covers under an ownership ancestor",async()=>{
 const root=await mkdtemp(path.join(tmpdir(),"nested-titled-ratio-"));const resourceName="青岩劫，小女掌荒";
 try{
  const directory=path.join(root,resourceName,"封面正片角色简介权属文件","封面-青岩劫，小女掌荒");await mkdir(directory,{recursive:true});
  const names=["青岩劫，小女掌荒16：9.png","青岩劫，小女掌荒2：3.png"];
  for(const [i,name]of names.entries())await sharp({create:{width:i?600:1600,height:900,channels:3,background:"blue"}}).png().toFile(path.join(directory,name));
  const posters=await listLocalPosterImages({root,resourceName,includeAllMatches:true});assert.deepEqual(posters.map(p=>p.name).sort(),names.sort());
 }finally{await rm(root,{recursive:true,force:true});}
});


test("a dedicated cover folder overrides its ownership ancestor without admitting sibling proof or role folders",async()=>{
 const root=await mkdtemp(path.join(tmpdir(),"ownership-cover-child-"));const resourceName="七夕夜的守护视频号完整版";
 try{
  const parent=path.join(root,resourceName,"七夕夜的守护权属");
  for(const directory of["封面","工程图","角色头像","AI制作证明/封面"]){await mkdir(path.join(parent,directory),{recursive:true});await sharp({create:{width:600,height:800,channels:3,background:"blue"}}).png().toFile(path.join(parent,directory,"130feb2e-7903-4b7f-be53-1e40a3942305.png"));}
  const posters=await listLocalPosterImages({root,resourceName,includeAllMatches:true});assert.equal(posters.length,1);assert.equal(path.basename(path.dirname(posters[0].file)),"封面");
 }finally{await rm(root,{recursive:true,force:true});}
});


test("resource-title posters are found in engineering and highlight folders without accepting role or proof images",async()=>{
 const root=await mkdtemp(path.join(tmpdir(),"resource-title-cover-"));const resourceName="清水照人心";
 try{
  const resource=path.join(root,resourceName);
  for(const directory of["工程","高光","工程/人物信息","AI制作证明","截图"]){await mkdir(path.join(resource,directory),{recursive:true});}
  const real=[["工程","清水照人心.png"],["工程","清水照人心-1.png"],["高光","清水照人心.jpg"]];
  for(const [directory,name]of real)await sharp({create:{width:name.includes('-1')?800:600,height:name.includes('-1')?600:800,channels:3,background:"blue"}}).toFile(path.join(resource,directory,name));
  for(const [directory,name]of [["工程","陈大山.png"],["工程","清水照人心-第1集.png"],["工程/人物信息","清水照人心.png"],["AI制作证明","清水照人心.png"],["截图","清水照人心.png"]])await sharp({create:{width:600,height:800,channels:3,background:"red"}}).png().toFile(path.join(resource,directory,name));
  const posters=await listLocalPosterImages({root,resourceName,includeAllMatches:true});
  assert.deepEqual(posters.map(p=>path.relative(resource,p.file)).sort(),real.map(([directory,name])=>path.join(directory,name)).sort());
 }finally{await rm(root,{recursive:true,force:true});}
});
test("a poster filename cannot override a different printed drama title", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "poster-title-mismatch-"));
  try {
    const poster = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="900"><rect width="640" height="900" fill="white"/><text x="45" y="340" font-size="62" fill="black">ANOTHER DRAMA</text></svg>');
    await sharp(poster).png().toFile(path.join(root, "封面.png"));
    const selected = await listLocalPosterImages({ root, rootIsResourceDir: true, resourceName: "两根野山参" });
    assert.deepEqual(selected, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
