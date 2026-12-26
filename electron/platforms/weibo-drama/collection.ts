import { keepWeiboAlive, collectWeibo, weiboCollectionOrigin } from "../../../packages/weibo-drama-automation/src/automation/collection";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { registerCollectionRunner, type CollectionTarget } from "../shared/collection-runner";

export function registerWeiboCollection(list: () => CollectionAccount[], resolve: (id: string) => CollectionTarget) {
  return registerCollectionRunner(list, {
    platform: "weibo-drama",
    label: "微博",
    origin: weiboCollectionOrigin,
    resolve,
    keepAlive: keepWeiboAlive,
    download: (api, _account, _tab, trace) => collectWeibo(api, trace.progress),
    async upload(backend, { accountId, accountName }, { asOfDate, dramas, playbacks }) {
      try {
        await backend.request("/weibo/collection/dramas", { accountId, accountName, dramas }, "合集");
      } catch (error) {
        throw new Error("短剧列表导入失败，播放量未提交：" + (error instanceof Error ? error.message : String(error)));
      }
      try {
        await backend.request("/weibo/collection/playbacks", {
          accountId, accountName, asOfDate, metric: "vv", playbacks,
        });
      } catch (error) {
        throw new Error("短剧列表已导入，播放量导入失败：" + (error instanceof Error ? error.message : String(error)));
      }
      return { asOfDate, seriesCount: dramas.length, playbackCount: playbacks.length };
    },
  });
}
