/// <reference types="node" />
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createBaiduExecutableFinder,
  defaultBaiduInstallRoots,
  findBaiduNetdiskExecutable,
} from "../../src/runtime/executable-discovery.js";
import { parseWindowsLocations, verifyInstalledClient } from "../../src/runtime/install-locations.js";

test("automatic search uses all detected local drives and user AppData installation roots", () => {
  const roots = defaultBaiduInstallRoots({
    appData: "C:\\Users\\operator\\AppData\\Roaming",
    homeDir: "C:\\Users\\operator",
    drives: ["D:\\", "Z:\\", "Z:\\"],
  });
  assert.ok(roots.includes("D:\\BaiduNetdisk"));
  assert.ok(roots.includes("D:\\Program Files\\BaiduNetdisk"));
  assert.ok(roots.includes("Z:\\Program Files (x86)\\BaiduNetdisk"));
  assert.ok(!roots.includes("E:\\BaiduNetdisk"));
  assert.ok(roots.includes("C:\\Users\\operator\\AppData\\Roaming\\baidu\\BaiduNetdisk"));
  assert.equal(new Set(roots).size, roots.length);
});

test("registry commands, shortcut targets and icons are directory hints, not launch commands", () => {
  const result = parseWindowsLocations([
    "C:\\", "Z:\\", "Z:\\", "not a path", "\\\\server\\remote\\BaiduNetdisk.exe",
    '"Z:\\中文 软件\\云端\\uninst.exe" /silent',
    '"Z:\\中文 软件\\云端\\BaiduNetdisk.exe",0',
    "Z:\\软件\\BaiduNetdisk.exe",
    "C:\\Tools\\icon.ico,-1",
    "C:\\Program Files\\Cloud\\uninst.exe /S",
  ].join("\r\n"));
  assert.deepEqual(result, {
    roots: ["C:\\", "Z:\\"],
    hints: ["Z:\\中文 软件\\云端", "Z:\\软件", "C:\\Tools", "C:\\Program Files\\Cloud"],
  });
});

async function fixture(file: string) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "discovery fixture, never execute");
  return file;
}

test("quick status avoids traversal, concurrent starts share one search and remember moved clients", async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), "baidu-automatic-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const root = path.join(homeDir, "another drive");
  const nested = path.join(root, "自定义 安装", "工具", "1", "2", "3", "4", "5", "6", "云端");
  const main = await fixture(path.join(nested, "BaiduNetdisk.exe"));
  const engine = await fixture(path.join(nested, "module", "BrowserEngine", "BaiduNetdiskUnite.exe"));
  await fixture(path.join(path.dirname(engine), "resources", "app.asar"));
  const managed = path.join(root, "cdp-launchers", "hash");
  await fixture(path.join(managed, "BaiduNetdiskUnite.exe"));
  await fixture(path.join(managed, "resources", "app", "main.cjs"));
  const fake = await fixture(path.join(root, "下载", "BaiduNetdisk.exe"));
  let queries = 0;
  const verified: string[] = [];
  const find = createBaiduExecutableFinder({ platform: "win32", homeDir }, async () => {
    queries++;
    return { roots: [path.join(homeDir, "unavailable"), root], hints: [managed] };
  }, async file => {
    verified.push(file);
    return file !== fake;
  });
  await assert.rejects(find(undefined, { quickOnly: true }), /未找到/);
  assert.deepEqual(verified, []);
  assert.deepEqual(await Promise.all([find(), find()]), [engine, engine]);
  assert.equal(await find(undefined, { quickOnly: true }), engine);
  assert.deepEqual(verified, [fake, engine]);
  assert.equal(queries, 1);
  assert.equal(await find(main), main);
  await assert.rejects(find(path.join(root, "missing")), /不存在/);
  await rm(nested, { recursive: true });
  const moved = await fixture(path.join(root, "移动后", "新版", "BaiduNetdisk.exe"));
  assert.equal(await find(undefined, { lastDetectedPath: engine }), moved);
  assert.deepEqual(verified, [fake, engine, moved]);
  assert.equal(queries, 2, "refresh drive letters when the cached installation disappears");
});

test("last successful automatic path is rechecked before consulting system hints", async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), "baidu-last-path-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const previous = await fixture(path.join(homeDir, "安装", "BaiduNetdisk.exe"));
  const current = await fixture(path.join(homeDir, "新位置", "BaiduNetdisk.exe"));
  let queries = 0;
  let changed = false;
  const find = createBaiduExecutableFinder({ platform: "win32", homeDir }, async () => {
    queries++;
    return { hints: [path.dirname(current)], roots: [] };
  }, async file => file === current || (file === previous && !changed));
  const options = { quickOnly: true, lastDetectedPath: previous };
  assert.equal(await find(undefined, options), previous);
  assert.equal(queries, 0);
  changed = true;
  await writeFile(previous, "replaced file");
  assert.equal(await find(undefined, options), current);
  assert.equal(queries, 1);
});

test("local search skips junctions and deleted files, and can stop when a manual path is saved", async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), "baidu-links-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const root = path.join(homeDir, "disk");
  const outside = await fixture(path.join(homeDir, "outside", "BaiduNetdisk.exe"));
  await fixture(path.join(root, "$Recycle.Bin", "BaiduNetdisk.exe"));
  await symlink(path.dirname(outside), path.join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  const find = createBaiduExecutableFinder({ platform: "win32", homeDir },
    async () => ({ roots: [root], hints: [] }), async () => true);
  await assert.rejects(find(), /未找到/);
  const controller = new AbortController();
  controller.abort(new Error("manual override"));
  await assert.rejects(find(undefined, { signal: controller.signal }), /manual override/);
});

test("Mac automatic discovery locates a renamed application under an arbitrary user directory", async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), "baidu-mac-custom-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const contents = path.join(homeDir, "云服务", "客户端", "我的网盘.app", "Contents");
  const client = await fixture(path.join(contents, "MacOS", "BaiduNetdisk"));
  await fixture(path.join(contents, "Resources", "app.asar"));
  const find = createBaiduExecutableFinder({ platform: "darwin", homeDir },
    async () => ({ roots: [homeDir], hints: [] }), async file => file === client);
  assert.equal(await find(), client);
  assert.equal(await find(undefined, { quickOnly: true }), client);
});

test("Windows does not accept an unsigned namesake in an arbitrary directory", {
  skip: process.platform !== "win32",
}, async t => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), "baidu-unsigned-"));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const fake = await fixture(path.join(homeDir, "测试 [1] '新'", "BaiduNetdisk.exe"));
  assert.equal(await verifyInstalledClient(fake), false);
});

test("Mac discovery resolves application packages, Applications directories and executable paths", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "baidu-mac-install-"));
  try {
    const bundle = path.join(root, "BaiduNetdisk.app");
    const executable = path.join(bundle, "Contents", "MacOS", "BaiduNetdisk");
    await mkdir(path.dirname(executable), { recursive: true });
    await writeFile(executable, "Mac fixture");
    assert.equal(await findBaiduNetdiskExecutable(bundle), executable);
    assert.equal(await findBaiduNetdiskExecutable(root), executable);
    assert.equal(await findBaiduNetdiskExecutable(executable), executable);
    assert.deepEqual(defaultBaiduInstallRoots({ platform: "darwin", homeDir: "/Users/test" }), [
      "/Applications/BaiduNetdisk.app", "/Users/test/Applications/BaiduNetdisk.app",
    ]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("installation root resolves nested engine, supports quoted paths and legacy executable selection", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "baidu-install-"));
  try {
    const directory = path.join(root, "百度网盘", "BaiduNetdisk");
    const engineDirectory = path.join(directory, "module", "BrowserEngine");
    await mkdir(engineDirectory, { recursive: true });
    const engine = path.join(engineDirectory, "BaiduNetdiskUnite.exe");
    const main = path.join(directory, "BaiduNetdisk.exe");
    await writeFile(engine, "fixture");
    await writeFile(main, "fixture");
    assert.equal(await findBaiduNetdiskExecutable(directory), engine);
    assert.equal(await findBaiduNetdiskExecutable(` "${directory}" `), engine);
    assert.equal(await findBaiduNetdiskExecutable(engineDirectory), engine);
    assert.equal(await findBaiduNetdiskExecutable(main), main);
    await rm(engine);
    // A folder called .exe must not be treated as a launchable file.
    await mkdir(engine);
    assert.equal(await findBaiduNetdiskExecutable(directory), main);
    await assert.rejects(findBaiduNetdiskExecutable(root), /选择 BaiduNetdisk 安装文件夹/);
    await assert.rejects(findBaiduNetdiskExecutable(path.join(root, "missing")), /不存在/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
