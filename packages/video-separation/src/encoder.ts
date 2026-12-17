import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveFfmpegExecutablePath } from "@dramabridge/media-assets";
import type { Log, VideoInfo } from "./pipeline.js";

export type HardwareEncoder = "h264_nvenc" | "h264_qsv" | "h264_amf" | "h264_videotoolbox";
export type Encoder = HardwareEncoder | "libx264";

export const encoderNames: Record<Encoder, string> = {
  h264_nvenc: "NVIDIA", h264_qsv: "Intel", h264_amf: "AMD", h264_videotoolbox: "Apple", libx264: "CPU",
};

const settings: Record<Encoder, string[]> = {
  h264_nvenc: ["-preset", "p4", "-profile:v", "high", "-rc", "cbr"],
  h264_qsv: ["-preset", "veryfast", "-low_power", "1", "-async_depth", "8"],
  h264_amf: ["-quality", "balanced", "-rc", "cbr", "-filler_data", "1", "-enforce_hrd", "1"],
  h264_videotoolbox: ["-allow_sw", "0"],
  // Filler keeps even a single static frame above the minimum bitrate.
  libx264: ["-preset", "veryfast", "-x264-params", "nal-hrd=vbr:filler=1:vbv-init=1"],
};

export function encoderArgs(encoder: Encoder, targetKbps: number) {
  const rate = `${targetKbps}k`;
  return ["-c:v", encoder, ...settings[encoder], "-b:v", rate, "-minrate", rate, "-maxrate", rate, "-bufsize", rate];
}

async function probeEncoder(encoder: HardwareEncoder, info: VideoInfo) {
  const size = `${Math.ceil(info.width / 2) * 2}x${Math.ceil(info.height / 2) * 2}`;
  await promisify(execFile)(resolveFfmpegExecutablePath(), [
    "-hide_banner", "-nostdin", "-v", "error", "-f", "lavfi", "-i", `color=s=${size}:r=${info.rate}`,
    "-frames:v", "4", "-vf", "format=nv12", ...encoderArgs(encoder, 4500), "-f", "null", "-",
  ], { windowsHide: true, timeout: 10_000 });
}

// An encoder listed by FFmpeg may still be missing a usable device or driver.
// Cache the result only for this job so a failed device isn't retried for every cut.
export function createEncoderSelector(log: Log, probe = probeEncoder) {
  const candidates: HardwareEncoder[] = process.platform === "darwin"
    ? ["h264_videotoolbox"] : ["h264_nvenc", "h264_qsv", "h264_amf"];
  const selected = new Map<string, Encoder>();
  const failedDecoders = new Set<string>();
  const key = (info: VideoInfo) => `${info.width}x${info.height}@${info.rate}`;
  const decoderKey = (info: VideoInfo) => `${info.codec}:${key(info)}`;
  return {
    async choose(info: VideoInfo, duration: number): Promise<Encoder> {
      // Hardware initialization costs more than the encode on tiny clips.
      if (duration < 4 || info.width * info.height < 640 * 360) return "libx264";
      const spec = key(info);
      const cached = selected.get(spec);
      if (cached) return cached;
      for (const encoder of candidates) {
        try {
          await probe(encoder, info);
          selected.set(spec, encoder);
          log("硬件编码试运行通过", { encoder, spec });
          return encoder;
        } catch (error) {
          log("硬件编码不可用", { encoder, spec, error: String(error).slice(-500) });
        }
      }
      selected.set(spec, "libx264");
      return "libx264";
    },
    // NVDEC can pass 8-bit 4:2:0 surfaces straight to NVENC. Padding,
    // rotation and pixel conversions still need the software filter chain.
    canUseNvdec(info: VideoInfo) {
      return (info.codec === "h264" || info.codec === "hevc") && info.pixelFormat === "yuv420p"
        && !info.rotated && info.width % 2 === 0 && info.height % 2 === 0 && !failedDecoders.has(decoderKey(info));
    },
    disableNvdec(info: VideoInfo, error: unknown) {
      failedDecoders.add(decoderKey(info));
      log("NVIDIA 硬件解码失败，改用 CPU 解码并保留 NVENC 编码", { spec: decoderKey(info), error: String(error).slice(-1000) });
    },
    fallback(info: VideoInfo, encoder: HardwareEncoder, error: unknown) {
      selected.set(key(info), "libx264");
      log("硬件编码或成品校验失败，改用 CPU", { encoder, error: String(error).slice(-1000) });
    },
  };
}

export type EncoderSelector = ReturnType<typeof createEncoderSelector>;
