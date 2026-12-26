import { openAccountLogin, renameAccountLogin, type AccountLogin } from "../../../packages/browser-window/src";
import { BAIDU_DRAMA_LOGIN_URL } from "../../../packages/baidu-drama-automation/src/shared/constants";
import { DOUYIN_DRAMA_LOGIN_URL } from "../../../packages/douyin-drama-automation/src/shared/constants";
import { IQIYI_DRAMA_LOGIN_URL } from "../../../packages/iqiyi-drama-automation/src/shared/constants";
import { KUAISHOU_DRAMA_LIST_URL } from "../../../packages/kuaishou-drama-automation/src/shared/constants";
import { MEITUAN_CREATION_LOGIN_URL } from "../../../packages/meituan-drama-automation/src/shared/constants";
import { PINDUODUO_SHORTPLAY_MANAGE_URL } from "../../../packages/pinduoduo-drama-automation/src/shared/constants";
import { QQ_DRAMA_LOGIN_URL } from "../../../packages/qq-drama-automation/src/shared/constants";
import { TAOBAO_DRAMA_HOME_URL } from "../../../packages/taobao-drama-automation/src/shared/constants";
import { TENCENT_HUOLONG_DRAMA_LOGIN_URL } from "../../../packages/tencent-huolong-drama-automation/src/shared/constants";
import { playletUrl as wechatPlayletUrl } from "../../../packages/wechat-drama-automation/src/automation/constants";
import { playletUrl as miniprogramUrl } from "../../../packages/wechat-miniprogram-drama-automation/src/automation/constants";
import { WEIBO_DRAMA_LOGIN_URL } from "../../../packages/weibo-drama-automation/src/shared/constants";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { logMain } from "../../main-logger";
import type { PlatformId } from "../registry";

export const loginPages: Record<PlatformId, string> = {
  "wechat-drama": wechatPlayletUrl,
  "wechat-miniprogram-drama": miniprogramUrl,
  "meituan-drama": MEITUAN_CREATION_LOGIN_URL,
  "taobao-drama": TAOBAO_DRAMA_HOME_URL,
  "kuaishou-drama": KUAISHOU_DRAMA_LIST_URL,
  "weibo-drama": WEIBO_DRAMA_LOGIN_URL,
  "qq-drama": QQ_DRAMA_LOGIN_URL,
  "tencent-huolong-drama": TENCENT_HUOLONG_DRAMA_LOGIN_URL,
  "iqiyi-drama": IQIYI_DRAMA_LOGIN_URL,
  "baidu-drama": BAIDU_DRAMA_LOGIN_URL,
  "douyin-drama": DOUYIN_DRAMA_LOGIN_URL,
  "tiktok-drama": "https://www.tiktokdramacenter.com/login",
  "pinduoduo-drama": PINDUODUO_SHORTPLAY_MANAGE_URL,
  "youtube-drama": "https://studio.youtube.com/",
};

type LoginTarget = Pick<AccountLogin, "userDataDir" | "credentialStatePath" | "browser" | "observeLogin"> & { url?: string };
export type ResolveLogin = (accountId: string, purpose?: "open" | "status") => LoginTarget | Promise<LoginTarget>;

export function configuredChrome(executablePath: string) {
  return executablePath.trim() ? { executablePath: executablePath.trim() } : { channel: "chrome" };
}

export function collectionAccountKey(platform: PlatformId, id: string) {
  return `${platform}:${id}`;
}

function loginTitle(account: CollectionAccount) {
  return `${account.accountId} - ${account.accountName}`;
}

export function renameCollectionLogin(platform: PlatformId, account: CollectionAccount) {
  renameAccountLogin(collectionAccountKey(platform, account.accountId), loginTitle(account));
}

export async function loginToCollectionAccount(platform: PlatformId, account: CollectionAccount, resolveLogin: ResolveLogin, onCheckpoint?: () => void) {
  const target = await resolveLogin(account.accountId);
  try {
    return await openAccountLogin({
      accountKey: collectionAccountKey(platform, account.accountId),
      userDataDir: target.userDataDir,
      credentialStatePath: target.credentialStatePath,
      browser: target.browser,
      observeLogin: target.observeLogin,
      url: target.url ?? loginPages[platform],
      title: loginTitle(account),
      onCheckpoint,
      onWarning: message => logMain("warn", message, { platform }, "collection"),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/^该账号|^该浏览器|^无法读取账号登录文件/.test(message)) throw error;
    if (/ProcessSingleton|profile.*(?:in use|locked)|user data directory is already in use/i.test(message)) {
      throw new Error("账号浏览器正在使用中，请关闭该账号的其他浏览器窗口后重试", { cause: error });
    }
    if (/page\.goto|net::/.test(message)) throw new Error("登录页加载失败，请检查网络后重试", { cause: error });
    if (target.browser?.channel === "msedge" && target.browser.fallbackChannel === "chrome" && /distribution .*not found/i.test(message)) {
      throw new Error("未找到正式版 Chrome 或 Microsoft Edge，请安装其中一个浏览器后重试", { cause: error });
    }
    if (/ENOENT|executable|distribution.*not found/i.test(message)) throw new Error("找不到浏览器，请检查该平台的浏览器配置和安装路径", { cause: error });
    throw new Error("无法打开登录窗口，请检查浏览器和运行数据目录后重试", { cause: error });
  }
}
