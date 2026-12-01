import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBashTool, readToolImage, runToolProcess, runScriptAi } from "../src/index.js";

test("Bash runs in the selected task directory and returns its exit status", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-bash-"));
  try {
    const tool = await createBashTool({ cwd: root });
    const result = await tool.execute({ command: "printf 'tool-ready'; exit 3" }, AbortSignal.timeout(5000));
    assert.equal(result.isError, true); assert.match(result.text, /tool-ready/); assert.match(result.text, /Exit code: 3/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("process cancellation interrupts a running executable", async () => {
  const controller = new AbortController();
  const running = runToolProcess(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { cwd: tmpdir(), signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(running, /取消/);
});

test("image reading checks allowed directories and actual image bytes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-image-"));
  try {
    const allowed = path.join(root, "allowed"); await mkdir(allowed);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6HGQAAAAASUVORK5CYII=", "base64");
    await writeFile(path.join(allowed, "frame.png"), png); await writeFile(path.join(root, "private.png"), png); await writeFile(path.join(allowed,"fake.png"),"not an image");
    assert.equal((await readToolImage(path.join(allowed, "frame.png"), [allowed])).mimeType, "image/png");
    await assert.rejects(readToolImage(path.join(root, "private.png"), [allowed]), /允许/);
    await assert.rejects(readToolImage(path.join(allowed,"fake.png"), [allowed]), /只支持/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("custom prompts send real image parts to the model", async () => {
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    assert.equal(body.messages.at(-1).content[0].text, "分析画面");
    assert.match(body.messages.at(-1).content[1].image_url.url, /^data:image\/png;base64,/);
    return new Response(`data: ${JSON.stringify({ id:"test",object:"chat.completion.chunk",model:"test",choices:[{index:0,delta:{role:"assistant",content:"画面观察"},finish_reason:"stop"}] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  };
  const result = await runScriptAi({model:"test",baseUrl:"https://example.test/v1",fetch},{action:"custom",prompt:"分析画面",images:[{mimeType:"image/png",data:"aGVsbG8="}]});
  assert.equal(result.text,"画面观察");
});

test("cancellation completes even when a provider ignores the abort signal", async () => {
  const controller = new AbortController();
  const running = runScriptAi({ model:"test",baseUrl:"https://example.test/v1",fetch:async()=>await new Promise<Response>(resolve=>setTimeout(()=>resolve(new Response(`data: ${JSON.stringify({id:"test",object:"chat.completion.chunk",model:"test",choices:[{index:0,delta:{content:"late"},finish_reason:"stop"}]})}\n\ndata: [DONE]\n\n`,{headers:{"content-type":"text/event-stream"}})),100)) },{action:"test"},controller.signal);
  setTimeout(()=>controller.abort(),30);
  await assert.rejects(running,/取消/);
});
