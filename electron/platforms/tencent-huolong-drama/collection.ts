import { keepHuolongAlive, collectHuolong, huolongOrigin } from "../../../packages/tencent-huolong-drama-automation/src/automation/collection";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { registerCollectionRunner, type CollectionTarget } from "../shared/collection-runner";

export function registerHuolongCollection(list: () => CollectionAccount[], resolve: (id: string) => CollectionTarget) {
  return registerCollectionRunner(list, {
    platform: "tencent-huolong-drama",
    label: "腾讯火龙",
    origin: huolongOrigin,
    resolve,
    keepAlive: keepHuolongAlive,
    download: (api, _account, _tab, trace) => collectHuolong(api, trace.progress),
    async upload(backend, { accountId, accountName }, { collectedOn, dramas, playbacks }) {
      try {
        await backend.request("/tencent/collection/dramas", { accountId, accountName, collectedOn, dramas }, "专辑");
      } catch (error) {
        throw new Error("专辑列表导入失败，播放量未提交：" + (error instanceof Error ? error.message : String(error)));
      }
      try {
        await backend.request("/tencent/collection/playbacks", {
          accountId, accountName, collectedOn, metric: "专辑播放量", playbacks,
        });
      } catch (error) {
        throw new Error("专辑列表已导入，播放量导入失败：" + (error instanceof Error ? error.message : String(error)));
      }
      return { albumCount: dramas.length, collectedOn, playbackCount: playbacks.length };
    },
  });
}
