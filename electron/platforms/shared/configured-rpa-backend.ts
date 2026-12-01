import { readGlobalAppConfig } from "../../global-app-config";
import { RpaBackend } from "./rpa-backend";

let current: RpaBackend | undefined;
export function configuredRpaBackend() {
  const config = readGlobalAppConfig();
  const connection = { baseUrl: config.backendBaseUrl, username: config.backendUsername, password: config.backendPassword };
  if (!current || Object.entries(connection).some(([key, value]) => current!.config[key as keyof typeof connection] !== value)) current = new RpaBackend(connection);
  return current;
}
