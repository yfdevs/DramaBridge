import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import yaml from "js-yaml";
import { createUploadHandler } from "../../scripts/file-server-upload.mjs";
import { publishFileServer } from "../../scripts/publish-file-server.mjs";

test("authenticated uploads publish only complete verified releases and reject rollback", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dramabridge-publish-"));
  const tokenFile = path.join(root, "token");
  const token = "a".repeat(64);
  await writeFile(tokenFile, token);
  const handler = createUploadHandler({ root, tokenFile });
  const server = http.createServer(async (req, res) => {
    if (!await handler(req, res)) { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(route, method = "GET", body, authorized = true) {
    const response = await fetch(`${base}/api/releases${route}`, {
      method, body, headers: authorized ? { authorization: `Bearer ${token}` } : {},
    });
    await response.text();
    return response.status;
  }
  assert.equal(await request("", "GET", undefined, false), 401);
  assert.equal(await request(""), 200);
  assert.equal(await request("/0.2.200/evil.exe", "PUT", "bad"), 405);
  const version = "0.2.200";
  const name = `DramaBridge-Windows-${version}-Setup.exe`;
  const installer = Buffer.from("fixture-installer");
  const sha512 = createHash("sha512").update(installer).digest("base64");
  const metadata = { version, files: [{ url: name, sha512, size: installer.length }], path: name, sha512 };
  const manifest = yaml.dump(metadata);
  assert.equal(await request(`/${version}/latest.yml`, "PUT", manifest), 201);
  assert.equal(await request(`/${version}/publish`, "POST"), 400);
  await assert.rejects(readFile(path.join(root, "dramabridge/latest.yml")), { code: "ENOENT" });
  assert.equal(await request(`/${version}/${name}`, "PUT", installer), 201);
  assert.equal(await request(`/${version}/${name}.blockmap`, "PUT", "blockmap"), 201);
  assert.equal(await request(`/${version}/publish`, "POST"), 200);
  const visible = path.join(root, "dramabridge/latest.yml");
  assert.equal(await readFile(visible, "utf8"), manifest);
  assert.deepEqual(await readFile(path.join(root, "dramabridge", name)), installer);
  await assert.rejects(readFile(path.join(root, ".uploads", version, name)), { code: "ENOENT" });
  await request(`/${version}/latest.yml`, "PUT", manifest);
  await request(`/${version}/${name}.blockmap`, "PUT", "blockmap");
  // A corrupted upload must never replace the visible manifest.
  await request(`/${version}/${name}`, "PUT", "corrupted");
  assert.equal(await request(`/${version}/publish`, "POST"), 400);
  assert.equal(await readFile(visible, "utf8"), manifest);
  // Simulate a newer release already published by another publisher.
  await request(`/${version}/${name}`, "PUT", installer);
  const newer = yaml.dump({ ...metadata, version: "0.2.201" });
  await writeFile(visible, newer);
  assert.equal(await request(`/${version}/publish`, "POST"), 400);
  assert.equal(await readFile(visible, "utf8"), newer);
});

test("successful publishing keeps five versions by semver and leaves unrelated files intact", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dramabridge-retention-"));
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    await rm(root, { recursive: true, force: true });
  });
  const target = path.join(root, "published");
  const releaseRoot = path.join(root, "release");
  await mkdir(target);
  await writeFile(path.join(target, "unrelated.exe"), "keep");
  await writeFile(path.join(target, "DramaBridge-Mac-0.2.1-arm64.dmg"), "keep");
  for (const patch of [8, 9, 10, 11, 12, 13, 14]) {
    const version = `0.2.${patch}`;
    const directory = path.join(releaseRoot, version);
    await mkdir(directory, { recursive: true });
    const name = `DramaBridge-Windows-${version}-Setup.exe`;
    const body = Buffer.from(version);
    const sha512 = createHash("sha512").update(body).digest("base64");
    await writeFile(path.join(directory, name), body);
    await writeFile(path.join(directory, `${name}.blockmap`), "blockmap");
    await writeFile(path.join(directory, "latest.yml"), yaml.dump({ version, files: [{ url: name, sha512, size: body.length }], path: name, sha512 }));
    // Corrupted publication must not prune any old versions.
    if (patch === 13) {
      await writeFile(path.join(directory, name), "corrupt");
      await assert.rejects(publishFileServer({ version, releaseRoot, target }), /校验失败/);
      assert.ok((await readdir(target)).includes("DramaBridge-Windows-0.2.8-Setup.exe"));
      await writeFile(path.join(directory, name), body);
    }
    await publishFileServer({ version, releaseRoot, target });
  }
  const files = await readdir(target);
  assert.equal(files.filter(name => name.startsWith("DramaBridge-Windows-")).length, 10);
  for (const patch of [10, 11, 12, 13, 14]) {
    assert.ok(files.includes(`DramaBridge-Windows-0.2.${patch}-Setup.exe`));
    assert.ok(files.includes(`DramaBridge-Windows-0.2.${patch}-Setup.exe.blockmap`));
  }
  assert.ok(files.includes("unrelated.exe"));
  assert.ok(files.includes("DramaBridge-Mac-0.2.1-arm64.dmg"));
  assert.equal(yaml.load(await readFile(path.join(target, "latest.yml"), "utf8")).version, "0.2.14");
});
