import { accountSegment } from "@dramabridge/file-utils";
import { existsSync } from "node:fs";
import path from "node:path";
import type Store from "electron-store";
import { createValidatedStore } from "../../core/config-store";

export function validAccountProfileId(id: string) {
  if (!id || id.trim() !== id) return false;
  try { accountSegment(id); return true; }
  catch { return false; }
}

// Windows compares the encoded profile directory names case-insensitively.
// Non-ASCII characters are escaped before being used as file names.
export function sameAccountProfileId(first: string, second: string) {
  if (first === second) return true;
  if (process.platform !== "win32") return false;
  const fold = (id: string) => id.replace(/[A-Z]/g, char => char.toLowerCase());
  return fold(first) === fold(second);
}

type Binding = { accountId: string; rpaProfileKey?: string | null };
type Aliases = { aliases: [string, string][] };

// Only these two platforms can assign a profile name different from the ID.
// Remember that name when the instance fetches its own accounts. A collection
// login never fetches a backend list, selects an instance, or imports names.
export function accountProfileAliases(platform: "taobao-drama" | "baidu-drama") {
  let store: Store<Aliases> | undefined;
  const profiles = () => store ??= createValidatedStore<Aliases>({
    name: `${platform}-account-profiles`, defaults: { aliases: [] },
  });
  const read = () => new Map(profiles().get("aliases"));
  return {
    remember(accounts: Binding[]) {
      const aliases = read();
      let changed = false;
      for (const { accountId, rpaProfileKey } of accounts) {
        const key = rpaProfileKey?.trim() || accountId;
        if ((aliases.get(accountId) ?? accountId) === key) continue;
        if (key === accountId) aliases.delete(accountId);
        else aliases.set(accountId, key);
        changed = true;
      }
      if (changed) profiles().set("aliases", [...aliases]);
    },
    resolve(id: string, userDataDir: (key: string) => string) {
      const aliases = read();
      const key = aliases.get(id) ?? id;
      if (!validAccountProfileId(id) || !validAccountProfileId(key)) throw new Error("账号的浏览器目录名称无效");
      // A self-added account may have signed in before it existed on the server.
      // Keep that profile unless the server's named profile already has a login.
      const useOriginal = key !== id && existsSync(path.join(userDataDir(id), "Default")) &&
        !existsSync(path.join(userDataDir(key), "Default"));
      const resolved = useOriginal ? id : key;
      if ([...aliases].some(([owner, alias]) => owner !== id && sameAccountProfileId(alias, resolved))) {
        throw new Error("此浏览器目录已绑定其他账号，请检查实例的账号 ID 和登录目录");
      }
      return resolved;
    },
  };
}
