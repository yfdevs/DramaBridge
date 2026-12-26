import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import cron from "node-cron";
import { scheduleCollectionKeepAlive } from "../../electron/platforms/shared/collection-keep-alive";

test("two-hour read-only checks revisit expired sessions, skip challenges and preserve newer logins", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "collection-session-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = (id: string) => path.join(root, id + ".json");
  const origins = [{ origin: "http://127.0.0.1", localStorage: [{ name: "sample", value: "keep" }] }];
  const state = (value: string) => JSON.stringify({ origins, cookies: [{
    name: "example", value, domain: "127.0.0.1", path: "/", expires: -1, secure: false, httpOnly: true, sameSite: "Lax",
  }] });
  const ids = ["busy", "captcha", "expired", "missing", "invalid", "changed", "ok"];
  for (const id of ids) if (id !== "missing") await writeFile(file(id), state(id));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.headers.cookie!);
    res.writeHead(req.headers.cookie === "example=invalid" ? 401 : 200,
      { "set-cookie": "example=refreshed; Path=/; HttpOnly" }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const successes: string[] = [];
  const failures: (string | undefined)[] = [];
  const stop = scheduleCollectionKeepAlive({
    list: () => ids.map(accountId => ({ accountId, accountName: accountId, cron: null })),
    resolve: id => ({ userDataDir: path.join(root, id), credentialStatePath: file(id) }),
    busy: id => id === "busy",
    status: async id => [{ accountId: id, active: false, state: id === "captcha" ? "verification-required"
      : id === "expired" ? "login-required" : "unknown" }],
    probe: async api => {
      const response = await api.get("http://127.0.0.1:" + (server.address() as AddressInfo).port);
      if (!response.ok()) throw Error("invalid");
      if (requests.at(-1) === "example=changed") await writeFile(file("changed"), state("newer"));
    },
    success: id => successes.push(id),
    failure: id => failures.push(id),
  });
  t.after(stop);
  const [task] = cron.getTasks().values();
  assert.equal(task.getNextRun()!.getHours() % 2, 0);
  assert.equal(task.getNextRun()!.getMinutes(), 17);
  const [first, second] = task.getNextRuns(2);
  assert.equal((second.getHours() - first.getHours() + 24) % 24, 2);
  await task.execute();
  assert.deepEqual(requests, ["example=expired", "example=invalid", "example=changed", "example=ok"]);
  assert.deepEqual(successes, ["expired", "ok"]);
  assert.deepEqual(failures, ["invalid"]);
  assert.equal(await readFile(file("invalid"), "utf8"), state("invalid"));
  assert.equal(await readFile(file("changed"), "utf8"), state("newer"));
  const updated = JSON.parse(await readFile(file("ok"), "utf8"));
  assert.deepEqual(updated.origins, origins);
  assert.equal(updated.cookies[0].value, "refreshed");
});
