import { randomUUID } from "node:crypto";
import { keepPinduoduoAlive, collectPinduoduo } from "../../../packages/pinduoduo-drama-automation/src/app/collection";
import { PINDUODUO_MCN_ORIGIN } from "../../../packages/pinduoduo-drama-automation/src/shared/constants";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { registerCollectionRunner, type CollectionTarget } from "../shared/collection-runner";

export function registerPinduoduoCollection(
  list: () => CollectionAccount[], resolve: (id: string) => CollectionTarget, executablePath: () => string,
) {
  return registerCollectionRunner(list, {
    platform: "pinduoduo-drama",
    label: "拼多多",
    origin: PINDUODUO_MCN_ORIGIN,
    resolve,
    keepAlive: api => keepPinduoduoAlive(api, executablePath().trim() || undefined),
    download: (api, _account, _tab, trace) => collectPinduoduo(api, executablePath().trim() || undefined, trace.progress),
    async upload(backend, { accountId, accountName }, { collectedOn, anchorUids, dramas, playbacks }) {
      const batch = { accountId, accountName, batchId: randomUUID(), collectedOn };
      try {
        await backend.request("/pinduoduoDramaRpa/collection/dramas", { ...batch, anchorUids, dramas });
      } catch (error) {
        throw new Error("短剧列表导入失败，播放量未提交：" + (error instanceof Error ? error.message : String(error)));
      }
      try {
        await backend.request("/pinduoduoDramaRpa/collection/playbacks", {
          ...batch, metric: "total_view_count", playbacks,
        });
      } catch (error) {
        throw new Error("短剧列表已导入，播放量导入失败：" + (error instanceof Error ? error.message : String(error)));
      }
      return { collectedOn, creatorCount: anchorUids.length, dramaCount: dramas.length, playbackCount: playbacks.length };
    },
  });
}
