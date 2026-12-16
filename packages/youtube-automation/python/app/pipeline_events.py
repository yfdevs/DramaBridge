"""Structured CLI progress and durable stop checks shared by the web worker."""
import json
import os
import random
import re
import sqlite3
import sys
import time
from contextlib import contextmanager, closing, nullcontext
from contextvars import ContextVar
from pathlib import Path

PREFIX = "DRAMAVOX_EVENT "
STATE_CHECK = "DRAMAVOX_CHECK "
RUNNING_STATES = {"processing", "uploading", "waiting"}
UPLOAD_STAGES = {"authorizing", "uploading", "thumbnail"}
STAGES = {"preparing", "scanning", "muting", "compressing", "probing", "normalizing", "repairing",
          "checking_segments", "aligning_audio", "merging", "validating", "validating_output",
          "checking_timestamps", "extracting", "loading_model", "separating", "saving_audio",
          "remuxing", "waiting_upload_retry", *UPLOAD_STAGES}
PHASE_NAMES = {"queued": "排队等待", "downloading": "下载及重连", "preparing": "准备处理", "scanning": "扫描素材", "waiting_resources": "等待处理资源",
               "probing": "分析素材", "normalizing": "处理片段", "repairing": "修复片段", "checking_segments": "复核片段", "aligning_audio": "对齐音轨",
               "merging": "合并视频", "validating": "校验合并原片", "validating_output": "校验最终成片", "checking_timestamps": "校验时间轴",
               "extracting": "提取音轨", "loading_model": "加载分离模型", "separating": "人声分离",
               "muting": "移除音轨", "compressing": "压缩视频", "saving_audio": "保存人声", "remuxing": "重混视频", "authorizing": "准备授权", "uploading": "上传视频", "thumbnail": "设置封面"}

_progress_context = ContextVar("pipeline_progress", default={})

def current_progress():
    return dict(_progress_context.get())

@contextmanager
def progress_context(**details):
    token = _progress_context.set({**_progress_context.get(), **details})
    try:
        yield
    finally:
        _progress_context.reset(token)


class PipelineStopped(SystemExit):
    pass


STATE_LOCK_WAIT_SECONDS = 15


def read_task_status(database, task_id):
    # The supervisor reuses its dedicated connection. Legacy callers pass a
    # path instead. Some WAL conflicts bypass SQLite's own busy handler.
    uri = None if isinstance(database, sqlite3.Connection) else Path(database).absolute().as_uri() + '?mode=ro'
    deadline = time.monotonic() + STATE_LOCK_WAIT_SECONDS
    delay = .05
    while True:
        try:
            connection = nullcontext(database) if uri is None else closing(sqlite3.connect(uri, uri=True, timeout=0))
            with connection as db:
                return db.execute("SELECT status FROM tasks WHERE id=?", (task_id,)).fetchone()
        except sqlite3.OperationalError as exc:
            code = getattr(exc, 'sqlite_errorcode', None)
            busy = ((code & 0xff) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED) if code is not None
                    else str(exc).lower() in ('database is locked', 'database table is locked', 'database is busy'))
            if not busy:
                raise
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise sqlite3.OperationalError(
                    f'[TASK_STATE_BUSY] 等待 {STATE_LOCK_WAIT_SECONDS} 秒后任务数据库仍被占用：{exc}'
                ) from exc
            # Stagger workers released from the same queue-wide lock.
            time.sleep(min(random.uniform(delay / 2, delay), remaining))
            delay = min(delay * 2, .5)


def ensure_running():
    database = os.environ.get("DRAMAVOX_TASK_DB")
    task_id = os.environ.get("DRAMAVOX_TASK_ID")
    if os.environ.get("DRAMAVOX_TASK_CONTROL") == "stdio":
        # The queue owns the database. Never fall back to an earlier approval
        # or to a separate SQLite connection if the supervisor goes away.
        if not task_id:
            raise PipelineStopped("缺少任务编号，已停止处理和上传")
        try:
            # Native progress output (e.g. Demucs) may lack a final newline.
            print(f"\n{STATE_CHECK}{task_id}", flush=True)
            reply = sys.stdin.readline().strip()
        except (OSError, ValueError) as exc:
            raise PipelineStopped("任务调度连接中断，已停止处理和上传") from exc
        if reply != f"running {task_id}":
            raise PipelineStopped("任务已停止或无法确认任务状态，已停止处理和上传")
        return
    # Compatibility with workers launched by an older queue service.
    if not database or not task_id:
        return
    # Fail closed: loss of control state must never permit another upload request.
    try:
        row = read_task_status(database, task_id)
    except sqlite3.Error as exc:
        raise PipelineStopped(f"无法确认任务状态，已停止上传：{exc}") from exc
    if not row or row[0] not in RUNNING_STATES:
        raise PipelineStopped("任务已暂停、取消或不再运行，停止后续处理和上传")


def emit(stage, percent=None, **details):
    ensure_running()
    if os.environ.get("DRAMAVOX_EVENTS") == "1":
        print(PREFIX + json.dumps({**current_progress(), "stage": stage, "percent": percent, **details}, ensure_ascii=False), flush=True)


@contextmanager
def timed_stage(stage, **details):
    """Emit exact completed durations; still report failure when a stop check raises."""
    emit(stage, timing="start", **details)
    print(f"[开始] {PHASE_NAMES.get(stage, stage)}" + (f"：{details['message']}" if details.get('message') else ""), flush=True)
    started = time.monotonic()
    outcome = "completed"
    try:
        with progress_context(stage=stage, **details):
            yield
    except (PipelineStopped, KeyboardInterrupt):
        outcome = "interrupted"
        raise
    except BaseException:
        outcome = "failed"
        raise
    finally:
        elapsed = round(time.monotonic() - started, 3)
        label = {'completed': '完成', 'interrupted': '中断', 'failed': '失败'}[outcome]
        print(f"[{label}] {PHASE_NAMES.get(stage, stage)}，耗时 {elapsed:.2f} 秒", flush=True)
        # Do not call ensure_running here: it would mask the original exception on pause.
        if os.environ.get("DRAMAVOX_EVENTS") == "1":
            print(PREFIX + json.dumps({**current_progress(), "stage": stage, "timing": "finish", "elapsedSeconds": elapsed,
                                      "outcome": outcome}, ensure_ascii=False), flush=True)


def parse_line(line, previous=None, *, structured=False):
    """Read structured events; support old CLI logs and Demucs' native progress bar."""
    if PREFIX in line:
        try:
            event = json.loads(line.split(PREFIX, 1)[1])
        except (ValueError, TypeError):
            return None
        if event.get("stage") not in STAGES:
            return None
        percent = event.get("percent")
        if percent is not None:
            if not isinstance(percent, (int, float)) or not 0 <= percent <= 100:
                return None
        return event
    if re.search(r"上传进度\s*[:：]\s*(\d+(?:\.\d+)?)\s*%", line):
        percent = float(re.search(r"[:：]\s*(\d+(?:\.\d+)?)", line)[1])
        return {"stage": "uploading", "percent": min(100, max(0, percent))}
    # Human-readable cache/skip notices must not rewind structured progress.
    if not structured:
        for text, stage in (("上传中", "uploading"), ("重混", "remuxing"),
                            ("分离全集人声", "separating"), ("demucs 人声分离", "separating"),
                            ("提取", "extracting"), ("先合并", "merging")):
            if text in line:
                return {"stage": stage, "percent": None}
    match = re.search(r"(?:^|\s)(\d{1,3}(?:\.\d+)?)%\|", line)
    if match and (previous or {}).get("stage") not in UPLOAD_STAGES:
        progress = {"stage": "separating", "percent": min(100, float(match[1]))}
        eta = re.search(r"\[[^\]]*<([^,\]]+)", line)
        speed = re.search(r"([\d.]+)seconds/s", line)
        if eta:
            progress["etaText"] = eta[1].strip()
        if speed:
            progress["speedText"] = f"{speed[1]} × 实时"
        return progress
    return None
