import Store from "electron-store";
import { FolioTable } from "@dramabridge/folio";
import { getFolioServer } from "../../integrations/folio";
import { configureRepairTable, repairHeaders } from "./repair-table";
import { ruleHeaders } from "./repair-rules";

import { configureRepairRuleTable } from "./repair-rule-table";

const title = "拼多多改剧";
let store: Store<{ documentId: string; seededRules: string; operationsRules: string }>;
let pending: Promise<FolioTable> | undefined;
export function getPinduoduoRepairTable() {
  pending ??= (async () => {
    const server = await getFolioServer();
    store ??= new Store({ name: "pinduoduo-drama-repair-folio", defaults: { documentId: "", seededRules: "", operationsRules: "" } });
    let id = store.get("documentId");
    if (!id) {
      const docs = await server.drive.list({ kind: "sheet", query: title, recursive: true, limit: 1000 });
      const matches = docs.items.filter(item => item.name === title);
      if (matches.length > 1) throw new Error("Folio 中有多个拼多多改剧文件，请先合并或重命名");
      id = matches[0]?.id ?? (await server.drive.create({ kind: "sheet", name: title })).id;
      store.set("documentId", id);
    }
    const table = await FolioTable.open(server, id, "改剧处理记录", repairHeaders);
    await configureRepairTable(table);
    return table;
  })().catch(error => { pending = undefined; throw error; });
  return pending;
}
export async function pinduoduoRepairTableUrl() {
  const table = await getPinduoduoRepairTable();
  await getRepairRuleTable();
  const server = await getFolioServer();
  return `${server.baseUrl}/sheets/${table.documentId}`;
}

let openingRules: Promise<FolioTable> | undefined;
export function getRepairRuleTable() {
  openingRules ??= (async () => {
    const repair = await getPinduoduoRepairTable();
    const rules = await FolioTable.open(await getFolioServer(), repair.documentId, "规则引擎", ruleHeaders);
    const key = `${rules.documentId}/${rules.worksheetId}`;
    await configureRepairRuleTable(rules, store.get("seededRules") !== key, store.get("operationsRules") !== key + "/2026-12-05");
    store.set({ seededRules: key, operationsRules: key + "/2026-12-05" });
    return rules;
  })().catch(error => { openingRules = undefined; throw error; });
  return openingRules;
}
