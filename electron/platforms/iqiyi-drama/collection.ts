import { writeFile } from "node:fs/promises";
import { dialog } from "electron";
import { keepIqiyiAlive, collectIqiyi, iqiyiExportOrigin } from "../../../packages/iqiyi-drama-automation/src/automation/collection";
import type { CollectionAccount } from "../../../src/platforms/shared/collection-accounts";
import { registerCollectionRunner, type CollectionTarget } from "../shared/collection-runner";

export function registerIqiyiCollection(list: () => CollectionAccount[], resolve: (id: string) => CollectionTarget) {
  return registerCollectionRunner(list, {
    platform: "iqiyi-drama",
    label: "爱奇艺",
    origin: iqiyiExportOrigin,
    resolve,
    keepAlive: keepIqiyiAlive,
    download: (api, _account, _tab, trace) => collectIqiyi(api, new Date(), trace.progress),
    async exportJson({ accountId, accountName }, { asOfDate, dramas, playbacks }) {
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: "导出爱奇艺漫剧采集数据",
        defaultPath: `爱奇艺漫剧-${accountId}-${asOfDate}.json`,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (canceled || !filePath) return null;
      const data = { accountId, accountName, asOfDate, metric: "cumulative", dramas, playbacks };
      await writeFile(filePath, JSON.stringify(data, null, 2), "utf8");
      return { filePath, dramaCount: dramas.length, playbackCount: playbacks.length };
    },
    async upload(backend, { accountId, accountName }, { asOfDate, dramas, playbacks }) {
      try {
        await backend.request("/iqiyi/collection/dramas", { accountId, accountName, dramas }, "项目列表");
      } catch (error) {
        throw new Error("漫剧列表导入失败，播放量未提交：" + (error instanceof Error ? error.message : String(error)));
      }
      try {
        await backend.request("/iqiyi/collection/playbacks", {
          accountId, accountName, asOfDate, metric: "cumulative", playbacks,
        });
      } catch (error) {
        throw new Error("漫剧列表已导入，播放量导入失败：" + (error instanceof Error ? error.message : String(error)));
      }
      return { asOfDate, dramaCount: dramas.length, playbackCount: playbacks.length };
    },
  });
}
