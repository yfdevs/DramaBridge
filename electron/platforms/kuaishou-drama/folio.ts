import Store from "electron-store";
import { FolioTable } from "@dramabridge/folio";
import { getFolioServer } from "../../integrations/folio";
import { configureKuaishouSyncTable } from "./folio-template";

const title = "快手账号同步";
const headers = ["剧名", "同步账号", "同步状态", "来源账号", "备注"];
let store: Store<{ documentId: string }>;
let pending: Promise<FolioTable> | undefined;

export function getKuaishouSyncTable() {
  if (!pending) {
    pending = (async () => {
      const server = await getFolioServer();
      store ??= new Store({ name: "kuaishou-drama-folio", defaults: { documentId: "" } });
      let documentId = store.get("documentId");
      if (!documentId) {
        // Recover a file created before initialization was interrupted.
        const page = await server.drive.list({ kind: "sheet", query: title, recursive: true, limit: 1000 });
        const matches = page.items.filter(item => item.name === title);
        if (matches.length > 1) throw new Error("存在多个快手同步文件，请先整理 Folio 目录");
        documentId = matches[0]?.id ?? (await server.drive.create({ kind: "sheet", name: title })).id;
        store.set("documentId", documentId);
      }
      const table = await FolioTable.open(server, documentId, title, headers);
      await configureKuaishouSyncTable(table);
      return table;
    })().catch(error => { pending = undefined; throw error; });
  }
  return pending;
}

export async function getKuaishouSyncTableInfo() {
  const table = await getKuaishouSyncTable();
  const server = await getFolioServer();
  const path = `/sheets/${table.documentId}`;
  return { url: `${server.baseUrl}${path}`, lanUrls: server.lanUrls.map(url => `${url}${path}`) };
}
