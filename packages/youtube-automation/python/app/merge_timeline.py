"""Plan per-episode timeline repair while retaining complete audio and video."""
import math
from fractions import Fraction


def _number(value, default=0.0):
    try:
        result = float(Fraction(str(value)))
        return result if math.isfinite(result) else default
    except (ValueError, ZeroDivisionError):
        return default


def analyze_timeline(signature, packet_pts):
    video = next(s for s in signature if s.get('codec_type') == 'video')
    audio = next(s for s in signature if s.get('codec_type') == 'audio')
    rate = _number(video.get('r_frame_rate'))
    if not rate or not packet_pts:
        raise ValueError('无法验证视频帧时间戳，已停止修复')
    points = sorted(packet_pts)
    if not all(math.isfinite(p) for p in points) or any(b <= a for a, b in zip(points, points[1:])):
        raise ValueError('视频帧时间戳重复或无效，无法安全自动修复')
    origin = min(points[0], _number(audio.get('start_time')))
    video_delay = points[0] - origin
    audio_delay = _number(audio.get('start_time')) - origin
    # A final packet can lie beyond the declared stream duration. Preserve it.
    video_span = max(_number(video.get('duration')), points[-1] - points[0] + 1 / rate)
    audio_span = _number(audio.get('duration'))
    if audio_span <= 0:
        raise ValueError('无法确认音轨时长，已停止修复以避免裁掉尾音')
    end = max(video_delay + video_span, audio_delay + audio_span)
    frames = math.ceil(end * rate - 1e-4)
    duration = frames / rate
    irregular = any(abs(point - points[0] - i / rate) > .5 / rate
                    for i, point in enumerate(points))
    reencode = (video_delay > 1e-5 or irregular or
                duration - len(points) / rate > 1e-5)
    needs_repair = (reencode or abs(points[0]) > 1e-5 or audio_delay > 1e-5 or
                    abs(audio_span - duration) > 1 / _number(audio.get('sample_rate'), 44100))
    return dict(needs_repair=needs_repair, reencode_video=reencode,
                source_frames=len(points), irregular_frame_timestamps=irregular,
                video_delay_seconds=video_delay, audio_delay_seconds=audio_delay,
                source_video_seconds=video_span, source_audio_seconds=audio_span,
                duration_seconds=duration, output_frames=frames)


def audio_filter(timeline, rate):
    delay = round(timeline['audio_delay_seconds'] * rate)
    samples = round(timeline['duration_seconds'] * rate)
    return (f'aresample={rate},asetpts=PTS-STARTPTS,adelay={delay}S:all=1,'
            f'apad,atrim=end_sample={samples}')


def video_filter(timeline, frame_rate):
    # Clone opening/closing frames to retain audio that precedes/follows pictures.
    return (f"setpts=PTS-STARTPTS,tpad=start_mode=clone:start_duration={timeline['video_delay_seconds']:.9f}:"
            f"stop_mode=clone:stop_duration={timeline['duration_seconds']:.9f},"
            f"fps={frame_rate}:start_time=0,trim=end_frame={timeline['output_frames']},"
            f"setpts=N/(({frame_rate})*TB)")
