import { BaiduLoginRequired, keepBaiduAlive, collectBaidu, baiduCollectionOrigin } from "../../../packages/baidu-drama-automation/src/automation/collection";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { registerCollectionRunner, type CollectionTarget } from "../shared/collection-runner";

export function registerBaiduCollection(list: () => CollectionAccount[], resolve: (id: string) => CollectionTarget) {
  return registerCollectionRunner(list, {
    platform: "baidu-drama",
    label: "百度",
    origin: baiduCollectionOrigin,
    resolve,
    keepAlive: keepBaiduAlive,
    loginExpired: error => error instanceof BaiduLoginRequired,
    download: (api, _account, tab, trace) => collectBaidu(api, tab, trace.progress),
    async upload(backend, { accountId, accountName }, { collectedOn, dramas, playbacks }) {
      try {
        await backend.request("/baidu/collection/dramas", { accountId, accountName, dramas });
      } catch (error) {
        throw new Error("短剧列表导入失败，播放量未提交：" + (error instanceof Error ? error.message : String(error)));
      }
      try {
        await backend.request("/baidu/collection/playbacks", {
          accountId, accountName, collectedOn, metric: "cumulative_profit_play_count", playbacks,
        });
      } catch (error) {
        throw new Error("短剧列表已导入，播放量导入失败：" + (error instanceof Error ? error.message : String(error)));
      }
      return { collectedOn, dramaCount: dramas.length, playbackCount: playbacks.length };
    },
  });
}
