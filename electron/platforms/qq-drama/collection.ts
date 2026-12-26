import { keepQqAlive, collectQq, qqCollectionOrigin } from "../../../packages/qq-drama-automation/src/automation/collection";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { registerCollectionRunner, type CollectionTarget } from "../shared/collection-runner";

export function registerQqCollection(list: () => CollectionAccount[], resolve: (id: string) => CollectionTarget) {
  return registerCollectionRunner(list, {
    platform: "qq-drama",
    label: "QQ 漫剧",
    origin: qqCollectionOrigin,
    resolve,
    keepAlive: keepQqAlive,
    waitForWorkspace: true,
    download: (api, account, _tab, progress) => collectQq(api, Date.now(), account.playbackDays, progress),
    async upload(backend, { accountId, accountName }, { startDate, endDate, dramas, playbacks }, progress) {
      try {
        progress("上报剧目");
        await backend.request("/qq/collection/dramas", { accountId, accountName, dramas });
      } catch (error) {
        throw new Error("短剧列表导入失败，播放量未提交：" + (error instanceof Error ? error.message : String(error)));
      }
      try {
        progress("上报播放量");
        await backend.request("/qq/collection/playbacks", {
          accountId, accountName, startDate, endDate, metric: "valid_play_count", playbacks,
        });
      } catch (error) {
        throw new Error("短剧列表已导入，播放量导入失败：" + (error instanceof Error ? error.message : String(error)));
      }
      return { platform: "qq-drama", startDate, endDate, dramaCount: dramas.length, playbackCount: playbacks.length };
    },
  });
}
