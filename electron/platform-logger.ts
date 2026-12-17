import { dailyLogFile } from "@dramabridge/file-utils";
import {
  createAutomationLogger,
  type AutomationLogFields,
} from "@dramabridge/automation-logging";

export function createElectronPlatformLogger(options: {
  platform: string;
  logDir: string;
  scope?: string;
  context?: AutomationLogFields;
  retentionDays?: number;
}) {
  return createAutomationLogger({
    platform: options.platform,
    scope: options.scope ?? "runtime",
    context: options.context,
    logFilePath: dailyLogFile(options.logDir),
    retentionDays: options.retentionDays ?? 3,
  });
}
