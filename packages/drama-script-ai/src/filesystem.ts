import { describeScriptFileTool } from "@dramabridge/platform-prompts";
import { mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ScriptAiTool } from "./index.js";

// Generic file capabilities live in this package; callers supply the filesystem scope.
const allowedTools = new Set(["read_text_file", "read_multiple_files", "list_directory", "search_files", "get_file_info", "list_allowed_directories", "write_file", "edit_file", "create_directory"]);

export type ScriptAiFilesystemOptions = {
  readOnlyDirectories?: string[];
  writableDirectories?: string[];
};

export async function openScriptAiFilesystem(options: ScriptAiFilesystemOptions & { signal?: AbortSignal }) {
  const resolveDirectories = async (directories: string[], writable: boolean) => Promise.all(directories.map(async directory => {
    if (!directory.trim() || !path.isAbsolute(directory)) throw new Error("文件工具需要有效的绝对目录路径");
    options.signal?.throwIfAborted();
    if (writable) await mkdir(directory, { recursive: true });
    const resolved = await realpath(directory);
    if (!(await stat(resolved)).isDirectory()) throw new Error("文件工具路径必须是目录");
    return resolved;
  }));
  const readOnlyDirectories = await resolveDirectories(options.readOnlyDirectories ?? [], false);
  const writableDirectories = await resolveDirectories(options.writableDirectories ?? [], true);
  if (!readOnlyDirectories.length && !writableDirectories.length) throw new Error("请至少指定一个允许访问的目录");
  for (const readOnly of readOnlyDirectories) for (const writable of writableDirectories) {
    const relative = path.relative(readOnly, writable);
    if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
      throw new Error("可写目录必须位于只读目录之外");
    }
  }
  const require = createRequire(import.meta.url);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [require.resolve("@modelcontextprotocol/server-filesystem/dist/index.js"), ...readOnlyDirectories, ...writableDirectories, ...readOnlyDirectories.flatMap(directory => ["--read-only-dir", directory])],
    env: { ...getDefaultEnvironment(), ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
    stderr: "ignore",
    cwd: writableDirectories[0] ?? readOnlyDirectories[0],
  });
  const client = new Client({ name: "dramabridge-script-ai", version: "0.1.0" });
  const close = () => client.close();
  const onAbort = () => { void close(); };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    options.signal?.throwIfAborted();
    await client.connect(transport, { signal: options.signal, timeout: 15000 });
    const listed = await client.listTools({}, { signal: options.signal });
    const tools: ScriptAiTool[] = listed.tools.filter(tool => allowedTools.has(tool.name)).map(tool => ({
      name: tool.name,
      description: describeScriptFileTool(tool.description ?? tool.name, readOnlyDirectories, writableDirectories),
      parameters: tool.inputSchema,
      execute: async (args, signal) => {
        const result = await client.callTool({ name: tool.name, arguments: args }, undefined, { signal, timeout: 30000 });
        const content = result.content as Array<{ type: string; text?: string }>;
        return { text: content.filter(block => block.type === "text").map(block => block.text ?? "").join("\n"), isError: !!result.isError };
      },
    }));
    return { tools, close: async () => { options.signal?.removeEventListener("abort", onAbort); await close(); } };
  } catch (error) {
    options.signal?.removeEventListener("abort", onAbort);
    await close().catch(() => {});
    throw error;
  }
}
