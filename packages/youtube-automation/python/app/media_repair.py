"""Bounded, verified media recovery shared by all YouTube processing paths.

Sources are immutable. Each attempt and its diagnostics live in the task cache.
"""
import hashlib
import json
import math
from contextlib import nullcontext
from fractions import Fraction
from pathlib import Path

from ffmpeg_progress import run_ffmpeg, run_media_process
from pipeline_events import current_progress, ensure_running, progress_context, timed_stage
from media_probe import run_probe

VERSION = 'media-repair-v1'


def infrastructure_failure(detail):
    return any(word in str(detail).lower() for word in (
        'permission denied', 'no space left', 'disk full', '未找到 ffmpeg',
        'unable to open', 'cannot load', 'out of memory', 'cancelled'))


def media_failure(detail):
    text = str(detail).lower()
    if infrastructure_failure(text):
        return False
    return any(word in text for word in (
        'invalid data', 'error decoding', 'error while decoding', 'error submitting packet', 'error processing packet',
        'invalid nal', 'corrupt decoded frame', 'error reinitializing filters', 'failed to configure output pad',
        'non monoton', 'non-monoton', 'timestamp', 'time base', 'timebase',
        '解码', '帧数或时长不符', '时间戳', '时间轴', '拼接或成片校验失败', '视频拼接失败', '合并成片校验失败',
        '参数集仍不一致', 'moov atom', 'could not find codec parameters'))


def number(value, default=0):
    try:
        result = float(Fraction(str(value)))
        return result if math.isfinite(result) else default
    except (ValueError, ZeroDivisionError, TypeError):
        return default


def probe(path):
    result = run_probe(
        ['ffprobe', '-v', 'error', '-show_streams', '-show_format', '-of', 'json', str(path)],
        path, capture_output=True, text=True, encoding='utf-8')
    if result.returncode:
        raise RuntimeError(f'无法读取素材容器，需重新下载：{path.name}：{result.stderr[-1000:]}')
    data = json.loads(result.stdout)
    video = next((s for s in data.get('streams', []) if s.get('codec_type') == 'video'), {})
    audio = next((s for s in data.get('streams', []) if s.get('codec_type') == 'audio'), {})
    if not video or not audio:
        raise RuntimeError(f'素材缺少画面或音轨，无法凭空恢复，请重新下载：{path.name}')
    return data, video, audio


def identity(path):
    stat = path.stat()
    return [str(path.resolve()), stat.st_size, stat.st_mtime_ns]


def span(data, stream):
    return number(stream.get('duration')) or number(data.get('format', {}).get('duration'))


def validate(path, original, *, target=None):
    """Verify each stream, not just the longer container duration."""
    data, video, audio = probe(path)
    source_data, source_video, source_audio = original
    tolerance = max(.1, 2 / max(1, number(video.get('r_frame_rate'), 30)))
    for actual, source in ((video, source_video), (audio, source_audio)):
        expected = target if target is not None else span(source_data, source)
        if expected <= 0 or abs(span(data, actual) - expected) > tolerance:
            raise RuntimeError(f"修复后{actual['codec_type']}时长不符：{span(data, actual)} / {expected}")
    if abs(number(video.get('start_time')) - number(audio.get('start_time'))) > tolerance:
        raise RuntimeError('修复后音画起点不一致')
    log = path.with_suffix('.decode.log')
    result = run_media_process(
        ['ffmpeg', '-nostdin', '-hide_banner', '-v', 'error', '-nostats', '-stats_period', '1',
         '-progress', 'pipe:1', '-xerror', '-err_detect', 'explode',
         '-i', str(path), '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'],
        duration=max(span(data, video), span(data, audio)), log_path=log)
    if result.returncode or log.stat().st_size:
        raise RuntimeError(f'修复后完整解码校验失败：{result.stderr.decode(errors="replace")[-1000:]}')


def repair_source(source, cache, *, canonical=False, target=None):
    """Try remux, audio rebuild, then software video rebuild; cache only verified files."""
    source, cache = Path(source), Path(cache)
    ensure_running()
    source_id = identity(source)
    recipe = [VERSION, source_id, canonical, target]
    key = hashlib.sha256(json.dumps(recipe, sort_keys=True).encode()).hexdigest()[:24]
    directory = cache / key
    directory.mkdir(parents=True, exist_ok=True)
    report_path = directory / 'repair.json'
    output = directory / 'verified.mp4'
    if report_path.exists() and output.exists():
        try:
            saved = json.loads(report_path.read_text('utf-8'))
            if saved.get('verified_identity') == identity(output) and saved.get('recipe') == recipe:
                print(f'   复用自动修复缓存：{source.name}', flush=True)
                return output
        except (ValueError, OSError):
            pass
    report = dict(recipe=recipe, source=str(source), attempts=[])
    def save():
        partial_report = report_path.with_suffix('.tmp')
        partial_report.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
        partial_report.replace(report_path)
    save()
    try:
        original = probe(source)
    except RuntimeError as error:
        report['probe_error'] = str(error)
        save()
        raise RuntimeError(f'{error}；报告：{report_path}') from error
    data, video, audio = original
    rate = (target or {}).get('r_frame_rate') or video.get('avg_frame_rate') or video.get('r_frame_rate') or '30/1'
    if not 1 <= number(rate) <= 240:
        rate = '30/1'
    duration = max(span(data, video) + max(0, number(video.get('start_time'))),
                   span(data, audio) + max(0, number(audio.get('start_time'))))
    if not 0 < duration < 24 * 3600:
        raise RuntimeError(f'无法可靠确定素材时长：{source.name}')
    frames = math.ceil(duration * number(rate) - 1e-4)
    duration = frames / number(rate)
    width = math.ceil(int((target or {}).get('width', video.get('width'))) / 2) * 2
    height = math.ceil(int((target or {}).get('height', video.get('height'))) / 2) * 2
    sample_rate = int(number(audio.get('sample_rate'), 44100))
    audio_filter = f'aresample={sample_rate}:async=1:min_hard_comp=0.001:first_pts=0'
    common = ['-copyts', '-fflags', '+genpts', '-err_detect', 'ignore_err', '-i', str(source),
              '-map', '0:v:0', '-map', '0:a:0', '-map_metadata', '-1']
    modes = ['software'] if canonical else ['remux', 'audio', 'software']
    batch = current_progress().get('stage') == 'repairing'
    with nullcontext() if batch else timed_stage('repairing', message=f'自动修复素材：{source.name}'):
        for mode in modes:
            ensure_running()
            partial = directory / f'{mode}.partial.mp4'
            log = directory / f'{mode}.log'
            args = list(common)
            expected = None
            if mode == 'remux':
                args += ['-c', 'copy', '-avoid_negative_ts', 'make_zero']
            elif mode == 'audio':
                args += ['-c:v', 'copy', '-af', audio_filter, '-c:a', 'alac', '-ar', str(sample_rate)]
            else:
                expected = duration
                # Keep timestamps through decoding: fps holds frames across damaged
                # packets, and resampling retains gaps instead of shifting speech.
                vf = (f'setpts=PTS-STARTPTS,tpad=start_mode=clone:start_duration={max(0, number(video.get("start_time"))):.9f}:'
                      f'stop_mode=clone:stop_duration={duration:.9f},fps={rate}:start_time=0,trim=end_frame={frames},'
                      f'scale={width}:{height}:force_original_aspect_ratio=decrease,'
                      f'pad={width}:{height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p')
                args += ['-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
                         '-bf', '0', '-threads', '4', '-video_track_timescale', '90000',
                         '-af', audio_filter + f',apad,atrim=end_sample={round(duration * sample_rate)}',
                         '-c:a', 'alac', '-ar', str(sample_rate), '-ac', '2']
            args += [str(partial)]
            print(f'   自动修复 {mode}：{source.name}', flush=True)
            with progress_context(repairStep='encode'):
                result = run_ffmpeg(args, log_path=log)
            attempt = dict(mode=mode, returncode=result.returncode, log=str(log))
            report['attempts'].append(attempt)
            save()
            if result.returncode:
                if infrastructure_failure(result.stderr.decode(errors='replace')):
                    raise RuntimeError(f'修复被系统错误中断：{result.stderr.decode(errors="replace")[-1000:]}；报告：{report_path}')
                continue
            try:
                with progress_context(repairStep='verify'):
                    validate(partial, original, target=expected)
                if identity(source) != source_id:
                    raise RuntimeError('素材仍在下载或被修改，修复结果不再对应原文件')
            except RuntimeError as error:
                attempt['validation_error'] = str(error)
                save()
                continue
            partial.replace(output)
            report['verified_identity'] = identity(output)
            report['mode'] = mode
            save()
            return output
    raise RuntimeError(f'自动修复已尝试全部方案，素材需重新下载。诊断报告：{report_path}')
