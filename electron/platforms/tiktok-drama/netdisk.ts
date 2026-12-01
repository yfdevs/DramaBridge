import { registerTransferTaskHandlers } from "../shared/transfer-handlers";
import { transferTiktokDramaNetdiskVideos } from "../baidu-netdisk";

let controller: ReturnType<typeof registerTransferTaskHandlers> | undefined;
export async function stopTiktokNetdiskTransfer() {
  await controller?.close();
}
export function registerTiktokNetdiskHandlers(
  readConfig: () => { netdiskPollSeconds: string },
) {
  controller = registerTransferTaskHandlers({
    platform: "tiktok-drama",
    channel: "tiktok-drama:netdisk",
    readConfig: () => {
      const config = readConfig();
      return { pollSeconds: config.netdiskPollSeconds };
    },
    transfer: ({ title, shareText, episodeCount, onProgress }) =>
      transferTiktokDramaNetdiskVideos({ title, shareText, episodeCount, onProgress }),
  });
}
