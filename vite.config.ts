import { defineConfig } from "vite-plus";
import path from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { createElectronPlugin } from "./internal/vite/electron";
import { fmtConfig, lintConfig, stagedConfig } from "./internal/vite/quality";
import { runConfig } from "./internal/vite/run";
import { developmentWatchIgnored } from "./internal/vite/watch";

// https://vitejs.dev/config/
export default defineConfig(({ command }) => ({
  run: runConfig,
  staged: stagedConfig,
  fmt: fmtConfig,
  lint: lintConfig,
  build: {
    reportCompressedSize: false,
    rolldownOptions: {
      input: {
        app: path.resolve(__dirname, "index.html"),
        youtube: path.resolve(__dirname, "src/pages/youtube-drama/youtube-web.html"),
      },
    },
  },
  server: {
    port: 8085,
    strictPort: true,
    watch: {
      ignored: [...developmentWatchIgnored],
    },
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  plugins: [tailwindcss(), react(), createElectronPlugin(__dirname, command === "serve")],
}));
