import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { shell } from 'electron'

export function ensureDirectories(directories: Iterable<string>) {
  for (const directory of directories) {
    mkdirSync(directory, { recursive: true })
  }
}

export function findLatestFile(
  directory: string,
  matches: (fileName: string) => boolean = () => true,
) {
  mkdirSync(directory, { recursive: true })

  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && matches(entry.name))
    .map((entry) => path.join(directory, entry.name))
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)[0] ?? directory
}

export async function openExistingPath(targetPath: string) {
  const errorMessage = existsSync(targetPath)
    ? await shell.openPath(targetPath)
    : `路径不存在：${targetPath}`

  if (errorMessage) {
    throw new Error(errorMessage)
  }

  return targetPath
}

export function openPathOrParent(targetPath: string) {
  return openExistingPath(existsSync(targetPath) ? targetPath : path.dirname(targetPath))
}

/** Daily JSON files are shared by all accounts. Keep old per-account logs readable. */
export function latestPlatformLog(logDir: string, accountId?: string) {
  const segment = accountId?.trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
  return findLatestFile(logDir, name =>
    /^app-\d{4}-\d{2}-\d{2}\.(json|jsonl|log)$/i.test(name) ||
    (/^app-.+-\d{4}-\d{2}-\d{2}\.(json|jsonl|log)$/i.test(name) &&
      (!segment || name.includes('-' + segment + '-'))))
}

export function openStoragePath(
  paths: Record<string, string>,
  key: string,
  configFile: string,
) {
  if (key === 'configFilePath') return openPathOrParent(configFile)
  if (key === 'latestLog') return openExistingPath(latestPlatformLog(paths.logDir))
  if (!Object.prototype.hasOwnProperty.call(paths, key)) throw new Error('未知运行数据目录')
  const target = paths[key]
  if (key === 'credentialStatePath' || key === 'logFilePath') {
    ensureDirectories([path.dirname(target)])
    return openPathOrParent(target)
  }
  ensureDirectories([target])
  return openExistingPath(target)
}
