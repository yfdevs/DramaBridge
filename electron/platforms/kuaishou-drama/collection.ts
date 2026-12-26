import { keepKuaishouAlive, collectKuaishou } from "../../../packages/kuaishou-drama-automation/src/automation/collection";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { registerCollectionRunner, type CollectionTarget } from "../shared/collection-runner";

export function registerKuaishouCollection(list: () => CollectionAccount[], resolve: (id: string) => CollectionTarget) {
  return registerCollectionRunner(list, {
    platform: "kuaishou-drama",
    label: "快手",
    origin: "https://kdj.kuaishou.com",
    resolve,
    keepAlive: keepKuaishouAlive,
    download: (api, account, _tab, trace) => collectKuaishou(api, new Date(), account.playbackDays, trace.progress),
    async upload(backend, { accountId, accountName }, { startDate, endDate, dramas, playbacks }) {
      try {
        await backend.request("/kuaishou/collection/dramas", { accountId, accountName, dramas });
      } catch (error) {
        throw new Error("短剧列表导入失败，播放量未提交：" + (error instanceof Error ? error.message : String(error)));
      }
      try {
        await backend.request("/kuaishou/collection/playbacks", {
          accountId, accountName, startDate, endDate, playbacks,
        });
      } catch (error) {
        throw new Error("短剧列表已导入，播放量导入失败：" + (error instanceof Error ? error.message : String(error)));
      }
      return {
        startDate, endDate, dramaCount: dramas.length,
        playCount: playbacks.reduce((sum, item) => sum + item.playCount, 0),
      };
    },
  });
}
