import { registerTransferTaskHandlers } from "../shared/transfer-handlers";
import { transferWechatRecreationVideos } from "../baidu-netdisk";

let controller: ReturnType<typeof registerTransferTaskHandlers> | undefined;
export async function stopWechatRecreation() {
  await controller?.close();
}
export function registerWechatRecreationHandlers(
  readConfig: () => { recreationPollSeconds: string },
) {
  controller = registerTransferTaskHandlers({
    platform: "wechat-drama",
    channel: "wechat-drama:recreation",
    readConfig: () => {
      const config = readConfig();
      return { pollSeconds: config.recreationPollSeconds };
    },
    transfer: ({ title, shareText, episodeCount, onProgress }) =>
      transferWechatRecreationVideos({ title, shareText, episodeCount, onProgress }),
  });
}
