import Store from "electron-store";
import type { FolioTable } from "@dramabridge/folio";
import { getFolioServer } from "../../integrations/folio";

import { openTiktokRecreationTable } from "./folio-template";
import type { TiktokRecreationMode } from "../../../src/platforms/tiktok-drama/recreation-types";

const pending: Partial<Record<TiktokRecreationMode, Promise<FolioTable>>> = {};

export function getTiktokTransferTable(mode: TiktokRecreationMode = "100") {
  pending[mode] ??= (async () => {
    const server = await getFolioServer();
    const store = new Store({
      name: "tiktok-drama-folio",
      defaults: { documentId: "", documentId60: "" },
    });
    const key = mode === "100" ? "documentId" : "documentId60";
    const table = await openTiktokRecreationTable(server, mode, store.get(key));
    store.set(key, table.documentId);
    return table;
  })().catch((error) => {
    delete pending[mode];
    throw error;
  });
  return pending[mode]!;
}
