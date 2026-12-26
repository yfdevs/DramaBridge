import { randomUUID } from "node:crypto";
import { keepDouyinAlive, collectDouyin, douyinCollectionOrigin } from "../../../packages/douyin-drama-automation/src/api/collection";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { registerCollectionRunner, type CollectionTarget } from "../shared/collection-runner";

export function registerDouyinCollection(list: () => CollectionAccount[], resolve: (id: string) => CollectionTarget) {
  return registerCollectionRunner(list, {
    platform: "douyin-drama",
    label: "抖音与红果",
    origin: douyinCollectionOrigin,
    resolve,
    keepAlive: keepDouyinAlive,
    download: (api, account, _tab, trace) => collectDouyin(api, account.playbackDays, trace.progress),
    async upload(backend, { accountId, accountName }, { dramas, douyin, hongguo, startDate, endDate, collectedAt }) {
      const batch = { accountId, accountName, batchId: randomUUID() };
      try {
        await backend.request("/douyin/collection/dramas", { ...batch, dramas });
      } catch (error) {
        throw new Error("漫剧列表导入失败，两端播放量未提交：" + (error instanceof Error ? error.message : String(error)));
      }
      const failures: string[] = [];
      for (const report of [
        { source: "douyin", metric: "server_vv_all", collectedAt, playbacks: douyin },
        { source: "hongguo", metric: "server_vv", playbacks: hongguo },
      ]) {
        try {
          await backend.request("/douyin/collection/playbacks", {
            ...batch, startDate, endDate, ...report,
          }, report.source === "douyin" ? "抖音播放量" : "红果播放量");
        } catch (error) {
          const label = report.source === "douyin" ? "抖音" : "红果";
          failures.push(label + "播放量导入失败：" + (error instanceof Error ? error.message : String(error)));
        }
      }
      if (failures.length) throw new Error("漫剧列表已导入，" + failures.join("，"));
      return {
        platform: "douyin-drama", startDate, endDate, dramaCount: dramas.length,
        douyinCount: douyin.length, hongguoCount: hongguo.length,
      };
    },
  });
}
