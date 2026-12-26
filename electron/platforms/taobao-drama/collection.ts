import { keepTaobaoAlive, collectTaobao } from "../../../packages/taobao-drama-automation/src/automation/collection-export";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { registerCollectionRunner, type CollectionTarget } from "../shared/collection-runner";

export function registerTaobaoCollection(list: () => CollectionAccount[], resolve: (id: string) => CollectionTarget) {
  return registerCollectionRunner(list, {
    platform: "taobao-drama",
    label: "淘宝",
    origin: "https://h5api.m.taobao.com",
    resolve,
    keepAlive: keepTaobaoAlive,
    download: (api, account, _tab, trace) => collectTaobao(api, account.playbackDays, trace.progress),
    async upload(backend, { accountId, accountName }, { startDate, endDate, dramas, playbacks }) {
      try {
        await backend.request("/taobao/collection/dramas", { accountId, accountName, dramas }, "合集");
      } catch (error) {
        throw new Error("合集列表导入失败，播放量未提交：" + (error instanceof Error ? error.message : String(error)));
      }
      try {
        await backend.request("/taobao/collection/playbacks", {
          accountId, accountName, startDate, endDate, metric: "consumePv", playbacks,
        }, "内容查看次数");
      } catch (error) {
        throw new Error("合集列表已导入，播放量导入失败：" + (error instanceof Error ? error.message : String(error)));
      }
      return {
        startDate, endDate, dramaCount: dramas.length,
        onlineCount: dramas.filter(item => item.isOnline).length, playbackCount: playbacks.length,
      };
    },
  });
}
