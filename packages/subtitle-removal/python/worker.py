import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory

import av
import cv2

from accelerator import WINDOW
from engine import DEFAULT_DIR, Engine


def publish(temp, directory, stem):
    # Link only a complete file. A competing worker can never clobber this output.
    index = 1
    while True:
        suffix = "" if index == 1 else f" ({index})"
        path = directory / f"{stem}{suffix}.mp4"
        try:
            if os.name == "nt":
                # Windows rename fails on existing destinations, even on exFAT.
                os.rename(temp, path)
            else:
                os.link(temp, path)
            return path
        except FileExistsError:
            index += 1


class HardwareEncodeError(RuntimeError):
    pass


def transcode(path, temp, engine, progress=None):
    hardware = engine.accelerator.backend == "cuda" and not engine.nvenc_failed
    try:
        return encode_video(path, temp, engine, progress, hardware)
    except HardwareEncodeError as error:
        print(f"NVENC 不可用，改用 CPU 重新编码。{error}", file=sys.stderr)
        engine.nvenc_failed = True
        temp.unlink(missing_ok=True)
        return encode_video(path, temp, engine, progress, False)


def encode_video(path, temp, engine, progress, hardware):
    count = repaired = 0
    frames, masks, times = [], [], []
    previous = None
    with (av.open(str(path)) as source, av.open(str(temp), "w") as target,
          ThreadPoolExecutor(max_workers=1) as pipeline):
        video = source.streams.video[0]
        total = video.frames or (round(video.duration * video.time_base * video.average_rate)
                                 if video.duration and video.average_rate else 0)
        started = time.monotonic()
        last_report = 0
        hardware = hardware and not (video.width % 2 or video.height % 2)
        engine.encoder = "h264_nvenc" if hardware else "libx264"
        options = ({"preset": "p4", "rc": "vbr", "cq": "17", "b": "0"} if hardware else
                   {"crf": "17", "preset": "veryfast", "threads": "3"})
        try:
            output = target.add_stream(engine.encoder, rate=video.average_rate or 25, options=options)
        except (av.FFmpegError, ValueError) as error:
            if hardware:
                raise HardwareEncodeError(str(error)) from error
            raise
        output.width, output.height = video.width, video.height
        output.pix_fmt = "yuv420p" if not (video.width % 2 or video.height % 2) else "yuv444p"
        output.codec_context.time_base = video.time_base
        if video.sample_aspect_ratio:
            output.codec_context.sample_aspect_ratio = video.sample_aspect_ratio
        if hardware:
            try:
                output.codec_context.open()
            except (av.FFmpegError, ValueError) as error:
                raise HardwareEncodeError(str(error)) from error
        audio = {s.index: target.add_stream_from_template(s) for s in source.streams.audio}
        if progress:
            progress(0, total, 0)

        pending = None
        encoded = 0

        def encode(frame=None):
            try:
                return output.encode(frame)
            except (av.FFmpegError, ValueError) as error:
                if hardware:
                    raise HardwareEncodeError(str(error)) from error
                raise

        def advance():
            nonlocal pending, encoded, last_report, frames, masks, times
            previous_job = pending
            if previous_job:
                previous_job[0].result()
            pending = None
            # Start the next repair before encoding the previous pictures.
            # The single worker owns model state. All muxing stays on this thread.
            if frames:
                pending = pipeline.submit(engine.repair, frames, masks), frames, times
                frames, masks, times = [], [], []
            if not previous_job:
                return
            _, pictures, timestamps = previous_job
            for image, pts in zip(pictures, timestamps):
                frame = av.VideoFrame.from_ndarray(image, format="bgr24")
                frame.pts, frame.time_base = pts, video.time_base
                target.mux(encode(frame))
            encoded += len(pictures)
            now = time.monotonic()
            if progress and (now - last_report >= 1 or encoded == total):
                progress(encoded, total, round(encoded / max(now - started, 0.001), 2))
                last_report = now

        def flush():
            if not frames:
                return
            advance()
            if engine.accelerator.backend == "cpu":
                advance()

        for packet in source.demux(video, *source.streams.audio):
            if packet.stream.index in audio:
                if packet.dts is not None:
                    packet.stream = audio[packet.stream.index]
                    target.mux(packet)
                continue
            for frame in packet.decode():
                if frame.pts is None or frame.rotation:
                    raise ValueError("暂不支持缺失时间戳或带旋转标记的视频")
                image = frame.to_ndarray(format="bgr24")
                thumbnail = cv2.resize(image, (32, 18), interpolation=cv2.INTER_AREA)
                if previous is not None and cv2.absdiff(previous, thumbnail).mean() > 35:
                    flush()
                previous = thumbnail
                mask = engine.detect(image)
                frames.append(image)
                masks.append(mask)
                times.append(frame.pts)
                count += 1
                repaired += int(mask.any())
                if len(frames) == WINDOW:
                    flush()
        flush()
        advance()
        target.mux(encode())
        if not count:
            raise ValueError("没有可解码的视频帧")
        soft = bool(source.streams.subtitles)
    with av.open(str(temp)) as check:
        if check.streams.video[0].frames != count or len(check.streams.audio) != len(audio):
            raise ValueError("输出帧数或音轨数不一致")
    return count, repaired, soft


def process(path, engine, output_dir=None, include_clean=False, progress=None):
    engine.accelerator.used.clear()
    engine.accelerator.device = "CPU"
    if not path.is_file():
        raise FileNotFoundError(f"找不到视频 {path}")
    directory = Path(output_dir) if output_dir else path.parent / "erased"
    directory.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=directory) as tmp:
        temp = Path(tmp) / "video.mp4"
        count, repaired, soft = transcode(path, temp, engine, progress)
        if not repaired and not soft and not include_clean:
            return {"status": "skipped", "reason": "未检测到字幕"}
        output = publish(temp, directory, path.stem)
    return {"status": "completed", "output": str(output), "frames": count,
            "repairedFrames": repaired, "devices": sorted(engine.accelerator.used),
            "fallback": engine.accelerator.error}


def batch(videos, engine, output_dir=None, include_clean=False, progress=None):
    for index, item in enumerate(videos):
        try:
            def report(done, total, fps):
                progress({"index": index, "frames": done, "total": total, "fps": fps,
                          "device": engine.device if engine.accelerator.used else "待修复",
                          "detector": engine.ocr_device,
                          "encoder": "NVENC" if engine.encoder == "h264_nvenc" else "CPU"})
            result = process(Path(item).absolute(), engine, output_dir, include_clean,
                             report if progress else None)
        except Exception as exc:
            result = {"status": "failed", "error": str(exc)}
        yield {"input": item, **result}


if __name__ == "__main__":
    request = json.load(sys.stdin) if sys.argv[1:] == ["--stdin"] else {"videos": sys.argv[1:]}
    if not request["videos"]:
        sys.exit("请传入一个或多个视频路径")
    with redirect_stdout(sys.stderr):
        runtime = Engine(request.get("modelDir") or DEFAULT_DIR)
        def send_progress(data):
            print(json.dumps({"progress": data}), file=sys.__stdout__, flush=True)

        failed = False
        for result in batch(request["videos"], runtime, request.get("outputDir"),
                            request.get("includeClean", False),
                            send_progress if request.get("progress") else None):
            print(json.dumps(result, ensure_ascii=False), file=sys.__stdout__, flush=True)
            failed |= result["status"] == "failed"
    if failed and sys.argv[1:] != ["--stdin"]:
        sys.exit(1)
