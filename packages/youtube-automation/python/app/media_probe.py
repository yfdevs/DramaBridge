"""Bounded probe budgets for local media, with one slow-disk retry."""
import math
import subprocess
from pathlib import Path

from pipeline_events import ensure_running
from windows_job import hidden_process_options


def probe_timeout(size_bytes=0, duration=0, frames=0, episode_count=1):
    """Allow 8 MiB/s disk reads, 60x timeline scanning and 5k packets/s.

    These are conservative budgets, not promises of actual completion time.
    The episode allowance applies to an assembled drama, not each source.
    """
    def positive(value):
        try:
            number = float(value or 0)
            return number if math.isfinite(number) and number > 0 else 0
        except (TypeError, ValueError):
            return 0
    return min(900, math.ceil(max(30, positive(size_bytes) / (8 * 1024 * 1024),
                                 positive(duration) / 60, positive(frames) / 5000,
                                 positive(episode_count) * 2)))


def _identity(path):
    try:
        stat = Path(path).stat()
        return stat.st_size, stat.st_mtime_ns
    except FileNotFoundError:
        return None


def run_probe(command, path, *, duration=0, frames=0, episode_count=1, **kwargs):
    before = _identity(path)
    timeout = probe_timeout(before[0] if before else 0, duration, frames, episode_count)
    for attempt in range(2):
        ensure_running()
        print(f'   媒体检查：{Path(path).name}，等待上限 {timeout} 秒'
              f'（第 {attempt + 1}/2 次，按大小、时长、帧数和集数估算）', flush=True)
        try:
            result = subprocess.run(command, timeout=timeout, stdin=subprocess.DEVNULL,
                                    **hidden_process_options(), **kwargs)
        except subprocess.CalledProcessError as error:
            current = _identity(path)
            if current is None:
                raise RuntimeError(f'[MEDIA_INPUT_CHANGED] 找不到视频文件，请检查素材是否已被移走或删除：{path}') from error
            if current != before:
                raise RuntimeError(f'[MEDIA_INPUT_CHANGED] 检查期间视频仍在写入或已变化：{path}') from error
            raise
        except subprocess.TimeoutExpired as error:
            if _identity(path) != before:
                raise RuntimeError(f'[MEDIA_INPUT_CHANGED] 检查期间视频仍在写入或已变化：{path}') from error
            ensure_running()
            if attempt == 0:
                timeout *= 2
                print('   媒体检查超时，延长等待后重试一次；未跳过校验', flush=True)
                continue
            raise RuntimeError(f'[MEDIA_PROBE_TIMEOUT] 本地视频检查两次超时，最后等待上限 {timeout} 秒：{path}；{error}') from error
        if _identity(path) != before:
            raise RuntimeError(f'[MEDIA_INPUT_CHANGED] 检查期间视频仍在写入或已变化：{path}')
        ensure_running()
        return result
