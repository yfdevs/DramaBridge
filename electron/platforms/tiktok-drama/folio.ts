import Store from "electron-store";
import { FolioTable } from "@dramabridge/folio";
import { getFolioServer } from "../../integrations/folio";

import { configureTransferTable, transferHeaders } from "./folio-template";

const title = "TikTok 转存";

let pending: Promise<FolioTable> | undefined;

export function getTiktokTransferTable() {
  pending ??= (async () => {
    const server = await getFolioServer();
    const store = new Store({ name: "tiktok-drama-folio", defaults: { documentId: "" } });
    let id = store.get("documentId");
    if (!id) {
      const page = await server.drive.list({ kind: "sheet", query: title, recursive: true, limit: 1000 });
      const matches = page.items.filter(item => item.name === title);
      if (matches.length > 1) throw new Error("存在多个 TikTok 转存表，请先整理 Folio 目录");
      id = matches[0]?.id ?? (await server.drive.create({ kind: "sheet", name: title })).id;
      store.set("documentId", id);
    }
    const table = await FolioTable.open(server, id, title, transferHeaders);
    await configureTransferTable(table);
    return table;
  })().catch(error => { pending = undefined; throw error; });
  return pending;
}
