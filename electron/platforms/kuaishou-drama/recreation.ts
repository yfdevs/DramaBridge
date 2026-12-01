import { registerTransferTaskHandlers } from "../shared/transfer-handlers";
import { transferKuaishouRecreationBundle, recoverKuaishouRecreationCovers } from "./recreation-bundle";
let controller: ReturnType<typeof registerTransferTaskHandlers> | undefined;
export async function stopKuaishouRecreation() { await controller?.close(); }
export function registerKuaishouRecreationHandlers(readConfig: () => { recreationPollSeconds: string }) {
  controller = registerTransferTaskHandlers({ platform: "kuaishou-drama", channel: "kuaishou-drama:recreation",
    readConfig: () => ({ pollSeconds: readConfig().recreationPollSeconds }), transfer: transferKuaishouRecreationBundle,
    recoverVersionCovers: recoverKuaishouRecreationCovers });
}
