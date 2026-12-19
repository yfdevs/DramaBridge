import assert from "node:assert/strict"
import test from "node:test"
import { prepareDirectUploadTasks } from "../../electron/platforms/wechat-miniprogram-drama/direct-upload-input"
import { selectDirectUploadBatch } from "../../packages/wechat-miniprogram-drama-automation/src/app/direct-upload-scheduler"

const accounts = [{ id: "a", name: "小程序甲" }, { id: "b", name: "小程序乙" }]
const input = { dramaName: " 同一部剧 ", shareText: " https://pan.baidu.com/s/shared 提取码:1234 " }

test("creates one independent upload per selected account with the same resource identity", () => {
  const tasks = prepareDirectUploadTasks({ ...input, miniProgramIds: ["b", "a", "b"] }, accounts)
  assert.deepEqual(tasks.map(task => [task.miniProgramId, task.miniProgramName]), [["b", "小程序乙"], ["a", "小程序甲"]])
  assert.equal(tasks.length, 2)
  assert.ok(tasks.every(task => task.dramaName === "同一部剧" && task.shareText === input.shareText.trim()))
  assert.equal(tasks[0]!.shareKey, tasks[1]!.shareKey)
  const queued = tasks.map(task => ({ ...task, state: "queued" }))
  assert.deepEqual(selectDirectUploadBatch(queued), [queued[0]], "finish the current account before switching to another account")
})

test("keeps processing choices per account and rejects invalid split durations", () => {
  const batch = { ...input, miniProgramIds: ["a", "b"] }
  assert.equal(prepareDirectUploadTasks(batch, accounts)[0]?.videoProcessing, undefined)
  assert.equal(prepareDirectUploadTasks({ ...batch, videoProcessing: "bitrate", splitSeconds: 45 }, accounts)[0]?.splitSeconds, undefined)
  const tasks = prepareDirectUploadTasks({ ...batch, videoProcessing: "split", splitSeconds: 45 }, accounts)
  assert.ok(tasks.every(task => task.videoProcessing === "split" && task.splitSeconds === 45))
  for (const splitSeconds of [undefined, 0, 1.5, NaN, 3601])
    assert.throws(() => prepareDirectUploadTasks({ ...batch, videoProcessing: "split", splitSeconds }, accounts), /秒数/)
})

test("rejects an expired account in a batch before returning any tasks", () => {
  assert.throws(() => prepareDirectUploadTasks({ ...input, miniProgramIds: ["a", "expired"] }, accounts), /小程序已失效/)
})

test("requires an explicit non-empty account selection and validates IPC array values", () => {
  for (const miniProgramIds of [[], [""], [" "], ["a", 7], "a"]) {
    assert.throws(() => prepareDirectUploadTasks({ ...input, miniProgramIds: miniProgramIds as string[] }, accounts), /至少选择/)
  }
  assert.throws(() => prepareDirectUploadTasks(input, accounts), /至少选择/)
  assert.throws(() => prepareDirectUploadTasks({ ...input, miniProgramId: "a", miniProgramIds: [] }, accounts), /至少选择/)
})

test("preserves single-account callers and validates shared drama inputs", () => {
  const [task] = prepareDirectUploadTasks({ ...input, miniProgramId: "a" }, accounts)
  assert.equal(task!.miniProgramId, "a")
  assert.throws(() => prepareDirectUploadTasks({ ...input, dramaName: " ", miniProgramIds: ["a"] }, accounts), /剧目名称/)
  assert.throws(() => prepareDirectUploadTasks({ ...input, shareText: " ", miniProgramIds: ["a"] }, accounts), /分享内容/)
  assert.throws(() => prepareDirectUploadTasks({ ...input, shareText: "https://example.com", miniProgramIds: ["a"] }, accounts), /百度网盘链接/)
})
