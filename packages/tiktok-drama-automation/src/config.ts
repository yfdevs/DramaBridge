import { accountRunPaths, runPaths } from "@dramabridge/file-utils";
import path from 'node:path';
import {
  createAutomationLogger,
  type AutomationLogEntry,
  type AutomationLogger,
} from '@dramabridge/automation-logging';
import { z } from 'zod';

const defaults = runPaths(path.resolve(".drama-runs", "tiktok-drama"));
const configSchema = z.object({
  logFile: z.string().min(1).default(defaults.logFilePath),
  logLevel: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  loginUrl: z.string().url().default('https://www.tiktokdramacenter.com/login'),
  draftUrl: z.string().url().default('https://www.tiktokdramacenter.com/series/draft'),
  userDataDir: z.string().min(1).default(accountRunPaths(defaults.runDataDir).userDataDir),
  videoDir: z.string().min(1).default(path.resolve('videos')),
  schemeApi: z.string().url().optional(),
  schemeFile: z.string().min(1).default(path.join(defaults.dataDir, "scheme.json")),
  tempDir: z.string().min(1).default(defaults.workDir),
  postTaskWatchMs: z.number().nonnegative().default(5_000),
  submit: z.boolean().default(false),
  keepBrowserOpen: z.boolean().default(true),
  headless: z.boolean().default(false)
});

export type TiktokDramaCenterRuntimeSettings = z.input<typeof configSchema>;
export type TiktokDramaCenterConfig = z.infer<typeof configSchema>;
export let config: TiktokDramaCenterConfig = configSchema.parse({});
export let logger: AutomationLogger = createLogger(config);

export function configureTiktokDramaCenterRuntimeSettings(
  settings: Partial<TiktokDramaCenterRuntimeSettings> = {},
  onEntry?: (entry: AutomationLogEntry) => void,
) {
  config = configSchema.parse(settings);
  logger = createLogger(config, onEntry);
  return config;
}

function createLogger(
  nextConfig: TiktokDramaCenterConfig,
  onEntry?: (entry: AutomationLogEntry) => void,
) {
  return createAutomationLogger({
    platform: 'tiktok-drama',
    scope: 'runtime',
    logFilePath: nextConfig.logFile,
    onEntry,
    console: true,
  });
}
