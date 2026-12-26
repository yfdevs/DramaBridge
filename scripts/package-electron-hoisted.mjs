import console from "node:console";
import { createRequire } from "node:module";
import { packagingTarget, packagedApplication } from "./packaging-target.mjs";
import { access, cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { execa } from "execa";

// Allow memory-constrained builders to override the release compression level.
process.env.ELECTRON_BUILDER_COMPRESSION_LEVEL ??= "7";

const rootDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const stagingDir = path.join(rootDir, ".cache", "electron-builder-hoisted-app");
const outputDir = path.join(rootDir, "release", "${version}");
const packageJsonPath = path.join(rootDir, "package.json");
const targetPlatform = packagingTarget(process.argv.slice(2));
const windowsCrtFiles = ["msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll"];
process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(rootDir, ".cache", "playwright-browsers");
// Keep this aligned with Electron externals and dependencies loaded through dynamic require.
const runtimeDependencyNames = [
  "@echogarden/fvad-wasm",
  "@folio/sdk",
  "@huggingface/transformers",
  "@modelcontextprotocol/server-filesystem",
  "@napi-rs/canvas",
  "better-sqlite3",
  "electron-store",
  "electron-updater",
  "ffmpeg-static",
  "ffprobe-static",
  ...(targetPlatform.platform === "darwin" && targetPlatform.arch === "arm64"
    ? ["@ffprobe-installer/darwin-arm64"] : []),
  "onnxruntime-node",
  "p-queue",
  "pdf-to-img",
  "playwright",
  "sharp",
  "write-file-atomic",
];

async function runExecutable(command, args, options = {}) {
  const result = await execa(command, args, {
    all: true,
    cwd: options.cwd ?? rootDir,
    env: { ...process.env, ...options.env },
    reject: false,
    stdin: "ignore",
    timeout: options.timeoutMs ?? 15_000,
    windowsHide: true,
  });
  if (result.failed) {
    throw new Error([result.shortMessage, result.all?.trim()].filter(Boolean).join("\n"), { cause: result });
  }
  return result.all ?? result.stdout;
}

async function run(command, args, options = {}) {
  await execa(command, args, {
    cwd: options.cwd ?? rootDir,
    env: { ...process.env, ...options.env },
    preferLocal: true,
    stdio: "inherit",
    windowsHide: true,
  });
}

function ffmpegExecutableName() {
  return process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
}

function sourceFfmpegPath() {
  return path.join(rootDir, "node_modules", "ffmpeg-static", ffmpegExecutableName());
}

function cachedFfmpegPath() {
  return path.join(rootDir, ".cache", "ffmpeg-static", ffmpegExecutableName());
}

function stagingFfmpegPath() {
  return path.join(stagingDir, "node_modules", "ffmpeg-static", ffmpegExecutableName());
}

async function validateFfmpegExecutable(filePath, label) {
  await access(filePath);
  if (targetPlatform.platform === "darwin") await assertMacArm64(filePath);
  const output = await runExecutable(filePath, ["-version"]);
  if (!/^ffmpeg version\b/im.test(output)) {
    throw new Error(`${label} did not return a valid FFmpeg version: ${filePath}`);
  }
  const { size } = await stat(filePath);
  console.log(`Validated ${label}: ${filePath} (${size} bytes).`);
}

async function assertMacArm64(filePath) {
  // A directory called arm64 does not guarantee the binary inside is native.
  const architectures = (await runExecutable("/usr/bin/lipo", ["-archs", filePath])).trim();
  if (architectures !== "arm64") throw new Error(`Expected native ARM64 binary, got ${architectures}: ${filePath}`);
}

async function stageMacFfprobe() {
  if (targetPlatform.platform !== "darwin") return;
  const load = createRequire(path.join(stagingDir, "package.json"));
  const native = path.join(path.dirname(load.resolve("@ffprobe-installer/darwin-arm64/package.json")), "ffprobe");
  await assertMacArm64(native);
  // Also replace the legacy package's incorrectly labelled Intel probe so any
  // third-party consumers of that package remain native in the installed app.
  const legacy = path.join(stagingDir, "node_modules", "ffprobe-static", "bin", "darwin", "arm64", "ffprobe");
  await mkdir(path.dirname(legacy), { recursive: true });
  await cp(native, legacy);
}

async function previousPackagedFfmpegPaths() {
  const releaseDir = path.join(rootDir, "release");
  const releases = await readdir(releaseDir, { withFileTypes: true }).catch(() => []);
  return releases
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }))
    .map((version) => path.join(
      releaseDir,
      version,
      "win-unpacked",
      "resources",
      "app.asar.unpacked",
      "node_modules",
      "ffmpeg-static",
      ffmpegExecutableName(),
    ));
}

async function resolveValidatedFfmpegSource() {
  const candidates = [
    cachedFfmpegPath(),
    sourceFfmpegPath(),
    ...await previousPackagedFfmpegPaths(),
  ];
  const failures = [];

  for (const candidate of candidates) {
    try {
      await validateFfmpegExecutable(candidate, "FFmpeg candidate");
      return candidate;
    } catch (error) {
      failures.push(`${candidate}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  throw new Error(
    "No valid local FFmpeg executable is available. Reinstall ffmpeg-static once on a " +
      `network that can reach its binary host. Checked:\n${failures.join("\n")}`,
  );
}

async function cacheValidatedFfmpeg(sourceFile) {
  const cacheFile = cachedFfmpegPath();
  if (path.resolve(sourceFile) !== path.resolve(cacheFile)) {
    await mkdir(path.dirname(cacheFile), { recursive: true });
    await cp(sourceFile, cacheFile, { force: true });
  }
  await validateFfmpegExecutable(cacheFile, "cached FFmpeg");
  return cacheFile;
}

async function stageValidatedFfmpeg(sourceFile) {
  const stagingFile = stagingFfmpegPath();
  await cp(sourceFile, stagingFile, { force: true });
  // The CI prefetch includes upstream license files; retain them in the app.
  for (const suffix of [".README", ".LICENSE"]) {
    const sidecar = `${sourceFile}${suffix}`;
    if (await stat(sidecar).then(value => value.isFile()).catch(() => false)) {
      await cp(sidecar, `${stagingFile}${suffix}`, { force: true });
    } else if (process.env.CI) {
      throw new Error(`Missing FFmpeg distribution file: ${sidecar}`);
    }
  }
  await validateFfmpegExecutable(stagingFile, "staged FFmpeg");
}

async function validatePackagedFfmpeg(version) {
  const packaged = packagedApplication(rootDir, version, targetPlatform.platform, targetPlatform.arch);
  if (!packaged) return;
  await validateFfmpegExecutable(path.join(packaged.resources, "app.asar.unpacked", "node_modules", "ffmpeg-static",
    targetPlatform.platform === "win32" ? "ffmpeg.exe" : "ffmpeg"), "packaged FFmpeg");
}

// Both dependencies ship prebuilt binaries for multiple operating systems.
// Trim only the isolated hoisted install, preserving every library and sidecar
// in the target architecture directory as well as package-level metadata.
async function trimStagedNativeBinaries(relativeBinDir, binaryName) {
  const binDir = path.join(stagingDir, "node_modules", relativeBinDir);
  const { platform, arch } = targetPlatform;
  await access(path.join(binDir, platform, arch, binaryName));
  for (const os of await readdir(binDir, { withFileTypes: true })) {
    if (!os.isDirectory()) continue;
    const platformDir = path.join(binDir, os.name);
    if (os.name !== platform) {
      await rm(platformDir, { recursive: true });
      continue;
    }
    for (const cpu of await readdir(platformDir, { withFileTypes: true })) {
      if (cpu.isDirectory() && cpu.name !== arch) {
        await rm(path.join(platformDir, cpu.name), { recursive: true });
      }
    }
  }
}

async function validatePackagedNativeModules(version) {
  const packaged = packagedApplication(rootDir, version, targetPlatform.platform, targetPlatform.arch);
  if (!packaged || targetPlatform.platform !== process.platform) return;
  if (targetPlatform.platform === "win32" && targetPlatform.arch === "x64") {
    const bindingDir = path.join(packaged.resources, "app.asar.unpacked", "node_modules", "onnxruntime-node", "bin", "napi-v3", "win32", "x64");
    for (const name of windowsCrtFiles) {
      await access(path.join(bindingDir, name));
    }
    // A build machine's system CRT can otherwise mask missing app-local dependencies.
    await runExecutable(packaged.executable, ["-e", [
      'const path = require("node:path")',
      'const fs = require("node:fs")',
      'const dir = process.argv[1]',
      'require(path.join(dir, "onnxruntime_binding.node"))',
      'const loaded = new Set(process.report.getReport().sharedObjects.map(p => path.toNamespacedPath(p).toLowerCase()))',
      'for (const name of process.argv.slice(2)) { if (!loaded.has(path.toNamespacedPath(fs.realpathSync(path.join(dir, name))).toLowerCase())) throw Error("Packaged ONNX did not load its local " + name) }',
    ].join(";"), bindingDir, ...windowsCrtFiles], { env: { ELECTRON_RUN_AS_NODE: "1" } });
  }
  const source = [
    '(async () => {',
    'const path = require("node:path")',
    'const load = require("node:module").createRequire(path.join(process.argv[1], "package.json"))',
    'const probe = (process.platform === "darwin" ? path.join(path.dirname(load.resolve("@ffprobe-installer/darwin-arm64/package.json")), "ffprobe") : load("ffprobe-static").path).replace("app.asar", "app.asar.unpacked")',
    'if (process.platform === "darwin") { for (const binary of [probe, load("ffprobe-static").path.replace("app.asar", "app.asar.unpacked"), load("ffmpeg-static").replace("app.asar", "app.asar.unpacked")]) { if (require("node:child_process").execFileSync("/usr/bin/lipo", ["-archs", binary], {encoding:"utf8"}).trim() !== "arm64") throw new Error("Non-ARM64 media binary: " + binary) } }',
    'const probeVersion = require("node:child_process").execFileSync(probe, ["-version"], { encoding: "utf8", windowsHide: true })',
    'if (!probeVersion.startsWith("ffprobe version")) throw new Error("Invalid packaged ffprobe")',
    'const Database = load("better-sqlite3")',
    'const database = new Database(":memory:")',
    'database.prepare("SELECT 1").get()',
    'database.close()',
    'console.log("SQLite check passed")',
    'await load("sharp")({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toBuffer()',
    'console.log("Sharp check passed")',
    'const { CLIPVisionModelWithProjection, Tensor } = load("@huggingface/transformers")',
    'const modelDir = path.join(path.dirname(process.argv[1]), "media-vision")',
    'const vision = await CLIPVisionModelWithProjection.from_pretrained(modelDir, {device:"cpu", dtype:"q8", local_files_only:true})',
    'const out = await vision({pixel_values:new Tensor("float32",new Float32Array(3*224*224),[1,3,224,224])})',
    'if (out.image_embeds.data.length !== 512) throw new Error("Invalid packaged CLIP output")',
    'await vision.dispose()',
    'const ort = load("onnxruntime-node")',
    'for (const name of ["det","rec","detail"]) {',
    '  const session = await ort.InferenceSession.create(path.join(modelDir,"title-ocr",name+".onnx"), {logSeverityLevel:3})',
    '  await session.release()',
    '}',

    'load("@napi-rs/canvas").createCanvas(2, 2).toBuffer("image/png")',
    'console.log("Canvas check passed")',
    'load("write-file-atomic")._getTmpname("runtime-check")',
    'console.log("Atomic write check passed")',
    // Let Node run native addon cleanup hooks. A forced process.exit() after
    // ONNX release aborts on macOS while its native mutexes are being destroyed.
    'if (process.platform === "darwin") process.exitCode = 0; else process.exit(0)',
    '})().catch(error => { console.error(error); if (process.platform === "darwin") process.exitCode = 1; else process.exit(1) })',
  ].join(";\n");
  await runExecutable(packaged.executable, [
    "-e", source, path.join(packaged.resources, "app.asar"),
  ], { env: { ELECTRON_RUN_AS_NODE: "1" }, timeoutMs: 60_000 });
  console.log("Validated packaged ffprobe, CLIP, OCR, SQLite, Sharp, canvas and atomic writes from ASAR.");
}

function toJsonString(value) {
  return JSON.stringify(value);
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

async function writeHoistedPnpmConfig() {
  await writeFile(path.join(stagingDir, ".npmrc"), [
    "node-linker=hoisted",
    "auto-install-peers=true",
    "",
  ].join("\n"));

  await writeFile(path.join(stagingDir, "pnpm-workspace.yaml"), [
    "packages: []",
    "overrides:",
    "  '@huggingface/transformers>sharp': '^0.35.3'",
    "",
    "allowBuilds:",
    "  '@ffprobe-installer/darwin-arm64': true",
    // v13 includes N-API binaries. Avoid pnpm's implicit node-gyp rebuild;
    // verify the shipped binary with the actual Electron runtime below.
    "  better-sqlite3: false",
    "  electron: true",
    "  esbuild: true",
    "  ffmpeg-static: true",
    // CPU binaries are bundled; the app uses CPU inference on all targets.
    "  onnxruntime-node: false",
    "  protobufjs: true",
    "",
  ].join("\n"));
}

async function writePackageJson() {
  const packageJson = await readJson(packageJsonPath);
  const scriptAiPackage = await readJson(path.join(rootDir, "packages", "drama-script-ai", "package.json"));
  const installedPlaywrightPackage = await readJson(
    path.join(rootDir, "node_modules", "playwright", "package.json"),
  );
  packageJson.scripts = {};
  packageJson.devDependencies = {
    electron: packageJson.devDependencies?.electron,
  };
  packageJson.dependencies = Object.fromEntries(runtimeDependencyNames.map((name) => {
    const version =
      name === "playwright"
        ? installedPlaywrightPackage.version
        : packageJson.dependencies?.[name] ?? packageJson.optionalDependencies?.[name] ?? scriptAiPackage.dependencies?.[name];
    if (!version) throw new Error(`Runtime dependency is missing from package.json: ${name}`);
    return [name, name === "@folio/sdk" && version.startsWith("file:") ? `file:${path.resolve(rootDir, version.slice(5)).replaceAll("\\", "/")}` : version];
  }));

  await writeFile(path.join(stagingDir, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`);
}

async function chromiumRevision(playwrightCoreRoot) {
  const browsers = await readJson(path.join(playwrightCoreRoot, "browsers.json"));
  const chromium = browsers.browsers?.find((browser) => browser.name === "chromium");
  if (!chromium?.revision) {
    throw new Error(`Cannot resolve Chromium revision from ${playwrightCoreRoot}`);
  }
  return String(chromium.revision);
}

async function ensurePlaywrightBrowserInstalled() {
  await run("node", ["scripts/install-playwright-browsers.mjs"]);
}

async function validatePackagedPlaywrightInputs() {
  const sourcePlaywrightCoreRoot = path.join(rootDir, "node_modules", "playwright-core");
  const stagingPlaywrightCoreRoot = path.join(stagingDir, "node_modules", "playwright-core");
  const [sourceRevision, stagingRevision] = await Promise.all([
    chromiumRevision(sourcePlaywrightCoreRoot),
    chromiumRevision(stagingPlaywrightCoreRoot),
  ]);
  if (sourceRevision !== stagingRevision) {
    throw new Error(
      `Playwright Chromium revision mismatch: source=${sourceRevision} staging=${stagingRevision}`,
    );
  }

  const browserDir = path.join(
    rootDir,
    ".cache",
    "playwright-browsers",
    `chromium-${stagingRevision}`,
  );
  await access(path.join(browserDir, "INSTALLATION_COMPLETE"));
  const stagedRequire = createRequire(path.join(stagingDir, "package.json"));
  await access(stagedRequire("playwright").chromium.executablePath());
  console.log(
    `Validated packaged Playwright: version/revision aligned, chromium-${stagingRevision} present.`,
  );
}

async function electronTarget() {
  const packageJson = await readJson(packageJsonPath);
  const electronVersion = packageJson.devDependencies?.electron;
  if (!electronVersion) throw new Error("electron devDependency is required for native dependency rebuild.");
  return electronVersion.replace(/^[^\d]*/, "");
}

function isBuildingForHostPlatform() {
  const requestedPlatforms = new Set(
    process.argv.slice(2).filter((argument) => ["--linux", "--mac", "--win", "--windows"].includes(argument)),
  );
  if (requestedPlatforms.size === 0) return true;
  if (process.platform === "win32") return requestedPlatforms.has("--win") || requestedPlatforms.has("--windows");
  if (process.platform === "darwin") return requestedPlatforms.has("--mac");
  return requestedPlatforms.has("--linux");
}

async function resolveInstalledElectronDist(target) {
  if (!isBuildingForHostPlatform()) return undefined;

  const electronRoot = path.join(rootDir, "node_modules", "electron");
  const installedPackage = await readJson(path.join(electronRoot, "package.json")).catch(() => undefined);
  if (installedPackage?.version !== target) return undefined;

  const electronDist = path.join(electronRoot, "dist");
  const executable = process.platform === "win32"
    ? path.join(electronDist, "electron.exe")
    : process.platform === "darwin"
      ? path.join(electronDist, "Electron.app", "Contents", "MacOS", "Electron")
      : path.join(electronDist, "electron");
  try {
    await access(executable);
  } catch {
    return undefined;
  }

  console.log(`Using installed Electron ${target}: ${electronDist}`);
  return electronDist;
}

async function writeBuilderConfig(target, electronDist) {
  const source = await readFile(path.join(rootDir, "electron-builder.json5"), "utf8");
  const localDistributionConfig = electronDist
    ? `\n  electronDist: ${toJsonString(electronDist)},`
    : "";
  const revision = await chromiumRevision(path.join(rootDir, "node_modules", "playwright-core"));
  const config = source
    .replace('from: "packages/subtitle-removal"',
      `from: ${toJsonString(path.join(rootDir, "packages/subtitle-removal"))}`)
    .replace("chromium-*/**/*", `chromium-${revision}/**/*`)
    .replace('from: "packages/media-assets/models/clip-q8"',
      `from: ${toJsonString(path.join(rootDir, "packages/media-assets/models/clip-q8"))}`)
    .replace('from: "packages/jianying/python"',
      `from: ${toJsonString(path.join(rootDir, "packages/jianying/python"))}`)
    .replace(
      /from:\s*"packages\/youtube-automation\/python"/,
      `from: ${toJsonString(path.join(rootDir, "packages", "youtube-automation", "python"))}`,
    )
    .replace(
      "{",
      `{\n  electronVersion: ${toJsonString(target)},${localDistributionConfig}`,
    )
    .replace(
      /output:\s*"release\/\$\{version\}"/,
      `output: ${toJsonString(outputDir)}`,
    )
    .replace(
      /from:\s*"\.cache\/playwright-browsers"/,
      `from: ${toJsonString(path.join(rootDir, ".cache", "playwright-browsers"))}`,
    );
  await writeFile(path.join(stagingDir, "electron-builder.json5"), config);
}

async function prepareRuntimeDependencies(target, electronDist) {
  // ffmpeg-static normally downloads its binary from GitHub during every clean
  // install. Reuse a validated workspace/cache/previous-package binary through its
  // supported FFMPEG_BIN override, then copy that exact file into the new package.
  // This keeps the isolated hoisted install deterministic on restricted networks.
  const sourceFfmpeg = await cacheValidatedFfmpeg(await resolveValidatedFfmpegSource());
  await rm(stagingDir, { recursive: true, force: true });
  await mkdir(stagingDir, { recursive: true });
  await Promise.all([
    writePackageJson(),
    writeBuilderConfig(target, electronDist),
    writeHoistedPnpmConfig(),
  ]);

  await run("pnpm", [
    "install",
    "--prod",
    "--prefer-offline",
    "--no-frozen-lockfile",
    "--config.node-linker=hoisted",
  ], {
    cwd: stagingDir,
    env: {
      npm_config_runtime: "electron",
      npm_config_target: target,
      npm_config_disturl: "https://electronjs.org/headers",
      npm_config_arch: targetPlatform.arch,
      FFMPEG_BIN: sourceFfmpeg,
    },
  });

  await stageMacFfprobe();
  await Promise.all([
    stageValidatedFfmpeg(sourceFfmpeg),
    trimStagedNativeBinaries("ffprobe-static/bin", targetPlatform.platform === "win32" ? "ffprobe.exe" : "ffprobe"),
    trimStagedNativeBinaries("onnxruntime-node/bin/napi-v3", "onnxruntime_binding.node"),
  ]);
  if (targetPlatform.platform === "win32" && targetPlatform.arch === "x64") {
    const bindingDir = path.join(stagingDir, "node_modules", "onnxruntime-node", "bin", "napi-v3", "win32", "x64");
    for (const name of windowsCrtFiles) {
      await cp(path.join(rootDir, "build", "vc-runtime", "x64", name), path.join(bindingDir, name));
    }
  }
  if (electronDist) {
    const executable = process.platform === "win32"
      ? path.join(electronDist, "electron.exe")
      : process.platform === "darwin"
        ? path.join(electronDist, "Electron.app", "Contents", "MacOS", "Electron")
        : path.join(electronDist, "electron");
    await runExecutable(executable, ["-e", [
      'const Database = require("better-sqlite3")',
      'const database = new Database(":memory:")',
      'database.prepare("SELECT 1").get()',
      'database.close()',
    ].join(";")], { cwd: stagingDir, env: { ELECTRON_RUN_AS_NODE: "1" } });
    console.log(`Validated staged SQLite with Electron ${target}.`);
  }
}

async function main() {
  const target = await electronTarget();
  const electronDist = await resolveInstalledElectronDist(target);
  const buildApp = process.argv.includes("--build-app");
  // build:app provisions Chromium. Standalone packaging still checks it.
  const preparation = await Promise.allSettled([
    buildApp ? run("pnpm", ["build:app"]) : ensurePlaywrightBrowserInstalled(),
    prepareRuntimeDependencies(target, electronDist),
  ]);
  for (const step of preparation) {
    if (step.status === "rejected") throw step.reason;
  }
  await Promise.all([
    validatePackagedPlaywrightInputs(),
    ...["dist", "dist-electron", "build"].map(directory =>
      cp(path.join(rootDir, directory), path.join(stagingDir, directory), { recursive: true })),
  ]);
  const builderArguments = process.argv.slice(2).filter(arg => arg !== "--build-app");
  if (!builderArguments.some(
    (argument) => argument === "--publish" || argument.startsWith("--publish="),
  )) {
    builderArguments.push("--publish", "never");
  }
  await run("pnpm", [
    "exec",
    "electron-builder",
    "--projectDir",
    stagingDir,
    "--config",
    path.join(stagingDir, "electron-builder.json5"),
    ...builderArguments,
  ], { env: targetPlatform.platform === "win32" ? {
    DRAMABRIDGE_NSIS_ARCHIVE_MODULE: path.join(rootDir, "scripts", "nsis-archive-cache.cjs"),
  } : {} });
  const packageJson = await readJson(packageJsonPath);
  await validatePackagedFfmpeg(packageJson.version);
  await validatePackagedNativeModules(packageJson.version);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
