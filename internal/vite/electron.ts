import path from "node:path";
import { readFileSync } from "node:fs";

import electron from "vite-plugin-electron/simple";

import { developmentWatchIgnored } from "./watch";

export const electronRequireBanner = [
  "import { createRequire as __electronCreateRequire } from 'node:module';",
  "globalThis.require = __electronCreateRequire(import.meta.url);",
].join("\n");

const electronMainExternalPatterns = [
  /^@echogarden\/fvad-wasm$/,
  /^@huggingface\/transformers(?:\/.*)?$/,
  /^@folio\/sdk(?:\/.*)?$/,
  // Electron provides this built-in; ASAR readers need its unpatched file I/O.
  /^original-fs$/,
  /^@modelcontextprotocol\/server-filesystem(?:\/.*)?$/,
  /^better-sqlite3(?:\/.*)?$/,
  /^ffmpeg-static(?:\/.*)?$/,
  /^playwright(?:\/.*)?$/,
  /^playwright-core(?:\/.*)?$/,
  /^chromium-bidi(?:\/.*)?$/,
  /^onnxruntime-node(?:\/.*)?$/,
  /^sharp(?:\/.*)?$/,
  // This CommonJS package reads __filename when creating its temporary files.
  // Keep Node's module wrapper instead of inlining it into the ESM bundle.
  /^write-file-atomic(?:\/.*)?$/,
  /^pdf-to-img(?:\/.*)?$/,
  /^pdfjs-dist(?:\/.*)?$/,
  /^@napi-rs\/canvas(?:\/.*)?$/,
  /^@napi-rs\/canvas-[^/]+(?:\/.*)?$/,
  /^tesseract\.js(?:\/.*)?$/,
  /^tesseract\.js-core(?:\/.*)?$/,
  /^@tesseract\.js-data\/chi_sim(?:\/.*)?$/,
  /^@img(?:\/.*)?$/,
];

export const electronMainExternals = (id: string) =>
  electronMainExternalPatterns.some((pattern) => pattern.test(id)) ||
  /[\\/]node_modules[\\/](?:\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?(?:ffmpeg-static|sharp|pdf-to-img|pdfjs-dist|tesseract\.js|tesseract\.js-core|@tesseract\.js-data[\\/]chi_sim|@napi-rs[\\/]canvas(?:-[^\\/]+)?|@img)(?:[\\/]|$)/.test(id);

export function createElectronOptions(rootDir: string, development = false) {
  const devDir = path.join(rootDir, "dist-electron-dev");
  const startDevelopment = async ({ startup }: { startup: (argv?: string[]) => Promise<void> }) => {
    await startup([devDir, "--no-sandbox"]);
  };
  const devBootstrap = {
    name: "dramabridge-electron-development-entry",
    generateBundle(this: { emitFile: (asset: { type: "asset"; fileName: string; source: string }) => unknown }) {
      const { name, version } = JSON.parse(readFileSync(path.join(rootDir, "package.json"), "utf8"));
      this.emitFile({
        type: "asset",
        fileName: "package.json",
        source: JSON.stringify({ name, version, type: "module", main: "dev-entry.mjs" }),
      });
      this.emitFile({
        type: "asset",
        fileName: "dev-entry.mjs",
        source: `import { app } from 'electron';\napp.setAppPath(${JSON.stringify(rootDir)});\nawait import('./main.js');\n`,
      });
    },
  };
  return {
    main: {
      entry: { main: "electron/bootstrap.ts" },
      ...(development ? { onstart: startDevelopment } : {}),
      vite: {
        plugins: development ? [devBootstrap] : [],
        server: {
          watch: {
            ignored: [...developmentWatchIgnored],
          },
        },
        resolve: {
          alias: [
            { find: /^@dramabridge\/platform-prompts$/, replacement: path.join(rootDir, "packages/platform-prompts/src/index.ts") },
            { find: /^@dramabridge\/folio$/, replacement: path.join(rootDir, "packages/folio/src/index.ts") },
            { find: /^@dramabridge\/drama-script-ai$/, replacement: path.join(rootDir, "packages/drama-script-ai/src/index.ts") },
            { find: /^@dramabridge\/feishu$/, replacement: path.join(rootDir, "packages/feishu/src/index.ts") },
            {
              find: /^@dramabridge\/browser-window$/,
              replacement: path.join(rootDir, "packages/browser-window/src/index.ts"),
            },
            {
              find: /^@dramabridge\/ai$/,
              replacement: path.join(rootDir, "packages/ai/src/index.ts"),
            },
            {
              find: /^@dramabridge\/automation-logging$/,
              replacement: path.join(rootDir, "packages/automation-logging/src/index.ts"),
            },
            {
              find: /^@dramabridge\/baidu-netdisk-automation\/download-baidu-folder$/,
              replacement: path.join(
                rootDir,
                "packages/baidu-netdisk-automation/src/download-baidu-folder.ts",
              ),
            },
            {
              find: /^@dramabridge\/media-assets\/baidu-netdisk$/,
              replacement: path.join(rootDir, "packages/media-assets/src/baidu-netdisk.ts"),
            },
            {
              find: /^@dramabridge\/axios$/,
              replacement: path.join(rootDir, "packages/axios/src/index.ts"),
            },
            {
              find: /^@dramabridge\/baidu-netdisk-automation$/,
              replacement: path.join(rootDir, "packages/baidu-netdisk-automation/src/index.ts"),
            },
            {
              find: /^@dramabridge\/baidu-drama-automation$/,
              replacement: path.join(rootDir, "packages/baidu-drama-automation/src/index.ts"),
            },
            {
              find: /^@dramabridge\/douyin-drama-automation$/,
              replacement: path.join(rootDir, "packages/douyin-drama-automation/src/index.ts"),
            },
            {
              find: /^@dramabridge\/wechat-miniprogram-drama-automation$/,
              replacement: path.join(
                rootDir,
                "packages/wechat-miniprogram-drama-automation/src/index.ts",
              ),
            },
            {
              find: /^@dramabridge\/media-assets$/,
              replacement: path.join(rootDir, "packages/media-assets/src/index.ts"),
            },
            {
              find: /^@dramabridge\/iqiyi-drama-automation$/,
              replacement: path.join(rootDir, "packages/iqiyi-drama-automation/src/index.ts"),
            },
            {
              find: /^@dramabridge\/ai-utils$/,
              replacement: path.join(rootDir, "packages/ai-utils/src/index.ts"),
            },
            {
              find: /^@dramabridge\/file-utils$/,
              replacement: path.join(rootDir, "packages/file-utils/src/index.ts"),
            },
            {
              find: /^@dramabridge\/kuaishou-drama-automation$/,
              replacement: path.join(rootDir, "packages/kuaishou-drama-automation/src/index.ts"),
            },
            {
              find: /^@dramabridge\/meituan-drama-automation$/,
              replacement: path.join(rootDir, "packages/meituan-drama-automation/src/index.ts"),
            },
            {
              find: /^@dramabridge\/pinduoduo-drama-automation$/,
              replacement: path.join(rootDir, "packages/pinduoduo-drama-automation/src/index.ts"),
            },
            {
              find: /^@dramabridge\/qq-drama-automation$/,
              replacement: path.join(rootDir, "packages/qq-drama-automation/src/index.ts"),
            },
            {
              find: /^@dramabridge\/weibo-drama-automation$/,
              replacement: path.join(rootDir, "packages/weibo-drama-automation/src/index.ts"),
            },
            {
              find: /^@dramabridge\/taobao-drama-automation$/,
              replacement: path.join(rootDir, "packages/taobao-drama-automation/src/index.ts"),
            },
            {
              find: /^@dramabridge\/tencent-huolong-drama-automation$/,
              replacement: path.join(
                rootDir,
                "packages/tencent-huolong-drama-automation/src/index.ts",
              ),
            },
            {
              find: /^@dramabridge\/youtube-automation$/,
              replacement: path.join(rootDir, "packages/youtube-automation/src/index.ts"),
            },
            {
              find: /^@dramabridge\/tiktok-drama-automation$/,
              replacement: path.join(rootDir, "packages/tiktok-drama-automation/src/index.ts"),
            },
            {
              find: /^@dramabridge\/wechat-drama-automation$/,
              replacement: path.join(rootDir, "packages/wechat-drama-automation/src/index.ts"),
            },
          ],
        },
        build: {
          // Production cleanup must never remove chunks loaded by the dev app.
          reportCompressedSize: false,
          ...(development ? { outDir: devDir } : {}),
          rollupOptions: {
            external: electronMainExternals,
            output: {
              banner: electronRequireBanner,
            },
          },
        },
      },
    },
    preload: {
      input: path.join(rootDir, "electron/preload.ts"),
      ...(development ? {
        onstart: async (args: Parameters<typeof startDevelopment>[0] & { reload: () => void }) => {
          if ("electronApp" in process && process.electronApp) args.reload();
          else await startDevelopment(args);
        },
      } : {}),
      vite: {
        server: {
          watch: {
            ignored: [...developmentWatchIgnored],
          },
        },
        build: {
          reportCompressedSize: false,
          ...(development ? { outDir: devDir } : {}),
          rollupOptions: {
            output: {
              banner: electronRequireBanner,
            },
          },
        },
      },
    },
    renderer: process.env.NODE_ENV === "test" ? undefined : {},
  };
}

export function createElectronPlugin(rootDir: string, development = false) {
  return electron(createElectronOptions(rootDir, development));
}
