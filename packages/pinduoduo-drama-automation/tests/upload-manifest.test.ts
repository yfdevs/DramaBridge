import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, utimes, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BrowserContext } from "playwright";
import { createPinduoduoUploadManifest, reconcilePinduoduoLegacyCheckpoint, verifyPinduoduoPublishedPrefix } from "../src/app/upload-manifest.js";
import { checkPinduoduoUploadCheckpoint, CONTENT_MANIFEST_PREFIX } from "../src/storage/upload-checkpoint.js";

test("content checkpoint survives redownload timestamps but detects same-size changed bytes and batch boundaries",async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'pdd-manifest-'));
 try{
  const file=path.join(root,'剧 - 第1集.mp4');await writeFile(file,'original');await utimes(file,1000,1000);
  const first=await createPinduoduoUploadManifest([file],50);await utimes(file,2000,2000);
  const again=await createPinduoduoUploadManifest([file],50);assert.equal(first.manifest,again.manifest);assert.notEqual(first.legacyManifest,again.legacyManifest);
  await writeFile(file,'changed!');const changed=await createPinduoduoUploadManifest([file],50);assert.notEqual(first.manifest,changed.manifest);
  assert.notEqual(changed.manifest,(await createPinduoduoUploadManifest([file],25)).manifest);
 }finally{await rm(root,{recursive:true,force:true});}
});

test("legacy reconciliation searches every result page by title before accepting one exact match", async t => {
  const title = "春风";
  const exact = { topic_id: "7", title, plan_count: 2, page_context: "next" };
  const similar = { ...exact, topic_id: "8", title: "春风归来" };
  const cases = [
    { name: "fuzzy matches are ignored", first: similar, last: exact, accept: true },
    { name: "same title on a later page prevents resuming", first: exact, last: { ...exact, topic_id: "9" }, accept: false },
    { name: "episode count must match", first: similar, last: { ...exact, plan_count: 3 }, accept: false },
  ];
  for (const scenario of cases) await t.test(scenario.name, async () => {
    const cursors: unknown[] = [];
    let detailReads = 0;
    const page = {
      goto: async () => {},
      getByText: () => ({ waitFor: async () => {} }),
      waitForTimeout: async () => {},
      close: async () => {},
      evaluate: async (_fn: unknown, { endpoint, body }: { endpoint: string; body: Record<string, unknown> }) => {
        assert.equal(body.anchor_uid, "123");
        if (endpoint === "/mms/gaia/topic/list") {
          assert.equal(body.title, title);
          cursors.push(body.page_context);
          const first = cursors.length === 1;
          return { status: 200, body: { success: true, result: {
            has_more: first, topic_list: [first ? scenario.first : scenario.last],
          } } };
        }
        assert.equal(endpoint, "/mms/gaia/topic/query/detail");
        assert.equal(body.topic_id, exact.topic_id);
        detailReads++;
        return { status: 200, body: { success: true, result: {
          topic_id: exact.topic_id, topic_title: title, feeds_count: 1,
          feed_list: [{ feed_id: "11", desc: "第1集" }],
        } } };
      },
    };
    const context = { newPage: async () => page } as unknown as BrowserContext;
    const result = reconcilePinduoduoLegacyCheckpoint(context, "123", title, ["第1集.mp4", "第2集.mp4"], 1, { uploadedBatchCount: 1 });
    if (scenario.accept) assert.deepEqual((await result).videoIds, ["11"]);
    else await assert.rejects(result, /唯一且总集数一致/);
    assert.equal(detailReads, scenario.accept ? 1 : 0);
    assert.deepEqual(cursors, [undefined, "next"]);
  });
});

test("legacy upgrades retain published progress and require platform evidence when metadata changed",async()=>{
 const previous={manifest:'a'.repeat(64),uploadedBatchCount:1,totalBatchCount:2,pendingPublishBatch:null};
 const next=CONTENT_MANIFEST_PREFIX+'b'.repeat(64);
 const options={legacyManifest:'c'.repeat(64),batchSize:50};
 await assert.rejects(checkPinduoduoUploadCheckpoint(previous,2,next,options),/缺少平台/);
 const videoIds=Array.from({length:50},(_,i)=>String(7000000000000000000n+BigInt(i)));
 const proof={topicId:'123',videoIds,checkedAt:new Date().toISOString()};
 assert.equal((await checkPinduoduoUploadCheckpoint(previous,2,next,{...options,verifyLegacy:async()=>proof}))?.method,'platform-prefix');
 assert.equal(previous.uploadedBatchCount,1);assert.equal(previous.manifest,'a'.repeat(64));
 assert.equal((await checkPinduoduoUploadCheckpoint(previous,2,next,{...options,legacyManifest:previous.manifest}))?.method,'legacy-metadata');
 await assert.rejects(checkPinduoduoUploadCheckpoint({...previous,manifest:next},2,CONTENT_MANIFEST_PREFIX+'d'.repeat(64),{...options,verifyLegacy:async()=>{assert.fail('content changes must never be overridden')}}),/已变化/);
 await assert.rejects(checkPinduoduoUploadCheckpoint(previous,3,next,{...options,verifyLegacy:async()=>{assert.fail('different batch boundaries must not be adopted')}}),/划分已变化/);
 await assert.rejects(checkPinduoduoUploadCheckpoint({...previous,pendingPublishBatch:2},2,next,{...options,verifyLegacy:async()=>{assert.fail('pending result must stay blocked')}}),/待确认/);
 await assert.rejects(checkPinduoduoUploadCheckpoint(previous,2,next,{...options,verifyLegacy:async()=>({...proof,videoIds:videoIds.slice(1)})}),/证据不完整/);
});

test("published-prefix proof refuses missing, reordered, duplicate and untitled platform videos",()=>{
 const files=Array.from({length:61},(_,i)=>`剧 - 第${i+1}集.mp4`);
 const feeds=files.slice(0,50).map((f,i)=>({feed_id:String(7000000000000000000n+BigInt(i)),desc:f.replace(/\.mp4$/,'')}));
 const detail={topic_id:123,topic_title:'剧',feeds_count:50,feed_list:feeds};
 assert.equal(verifyPinduoduoPublishedPrefix(detail,'123','剧',files,50).videoIds.length,50);
 assert.throws(()=>verifyPinduoduoPublishedPrefix({...detail,feed_list:feeds.slice(1),feeds_count:49},'123','剧',files,50),/49集/);
 const empty=structuredClone(detail);empty.feed_list[12]!.desc='';assert.throws(()=>verifyPinduoduoPublishedPrefix(empty,'123','剧',files,50),/第13集/);
 const duplicate=structuredClone(detail);duplicate.feed_list[10]!.feed_id=duplicate.feed_list[0]!.feed_id;assert.throws(()=>verifyPinduoduoPublishedPrefix(duplicate,'123','剧',files,50),/重复/);
 const reorder=structuredClone(detail);[reorder.feed_list[0],reorder.feed_list[1]]=[reorder.feed_list[1]!,reorder.feed_list[0]!];assert.throws(()=>verifyPinduoduoPublishedPrefix(reorder,'123','剧',files,50),/第1集/);
});
