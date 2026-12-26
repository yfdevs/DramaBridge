"""DramaVox local web service with bounded download/processing overlap."""
import argparse
import json
import os
import re
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from collections import deque
from contextlib import nullcontext, contextmanager
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, parse_qs
from urllib.request import ProxyHandler, Request, build_opener
from windows_job import ProcessJob, hidden_process_options
from pipeline_events import parse_line, UPLOAD_STAGES, PREFIX, PHASE_NAMES, STATE_CHECK, RUNNING_STATES, read_task_status
from oauth_service import Authorization, save_token, test_authorization
from task_timings import transition, update_timings
from task_workspaces import TaskWorkspaces
from merge_plan import MERGE_PIPELINE_VERSION
from project_paths import ROOT, credential_path, prepare_layout
from pipeline_failure import (AUTO_RETRY_DELAYS, PipelineFailure, can_retry_task,
                              describe_failure, parse_failure, failure_evidence, redact_log)

if sys.stdout and hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

EPISODE_MODES = {"episodes", "episodes_mute"}
MUTE_MODES = {"mute", "episodes_mute"}
PROCESSING_MODES = {"merge"} | EPISODE_MODES | MUTE_MODES

ACTIVE = {"downloading", "processing", "uploading", "waiting"}
DOWNLOAD_NO_PROGRESS_SECONDS = 300
DEFAULTS = {"netdiskUrl": "http://127.0.0.1:18439/api", "proxy": "http://127.0.0.1:7897", "paused": False}


def save_authorization(kind, content, target=None):
    if kind != "token":
        raise ValueError("授权信息格式无效")
    save_token(target if target is not None else credential_path(ROOT, "token.json"), content)


def now():
    return datetime.now(timezone.utc).isoformat()


def task_event(task_id, message, level="INFO"):
    # The desktop bridge forwards stderr to the platform logger. Keep raw
    # subprocess output and user data out of the shared log.
    try:
        print(f"[YouTube:{level}] 任务={task_id} {message}", file=sys.stderr, flush=True)
    except (OSError, ValueError):
        pass


def validate_url(value, local=False):
    url = urlsplit(value)
    if url.scheme not in {"http", "https"} or not url.hostname or url.username or url.password or url.fragment:
        raise ValueError("请输入有效的 HTTP(S) 地址，不支持用户名、密码或片段")
    if local and (url.hostname not in {"127.0.0.1", "localhost", "::1"} or url.query):
        raise ValueError("百度接口必须是本机地址，且不能包含查询参数")
    return value.rstrip("/")


def validate_task(body):
    name = str(body.get("resourceName", "")).strip()
    if not name or len(name) > 100 or re.search(r'[<>:"/\\|?*\x00-\x1f]', name) or name.endswith((".", " ")):
        raise ValueError("剧名需为 1–100 个字符，不能包含 Windows 文件名非法字符")
    if re.fullmatch(r"(?i:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?", name):
        raise ValueError("剧名不能是 Windows 保留文件名")
    share = str(body.get("shareText", "")).strip()
    if len(share) > 4096 or not re.search(r"https?://pan\.baidu\.com/s/[^\s]+", share):
        raise ValueError("请粘贴百度网盘 /s/ 分享链接，可包含提取码")
    count = body.get("episodeCount")
    if count in (None, ""):
        count = None
    elif isinstance(count, bool) or not isinstance(count, int) or not 1 <= count <= 10000:
        raise ValueError("集数必须为 1–10000 的整数，留空则自动识别")
    timeout = body.get("timeoutSeconds", 86400)
    if isinstance(timeout, bool) or not isinstance(timeout, int) or not 1 <= timeout <= 86400:
        raise ValueError("下载时限必须为 1–86400 秒")
    privacy = body.get("privacy", "private")
    if privacy not in {"private", "unlisted", "public"}:
        raise ValueError("无效的视频可见性")
    mode = body.get("mode", "merge")
    if mode not in PROCESSING_MODES:
        raise ValueError("仅支持合并人声版、合并静音版、逐集人声版或逐集静音版")
    tags = body.get("tags", [])
    if not isinstance(tags, list) or any(not isinstance(x, str) for x in tags) or len(",".join(tags)) > 500:
        raise ValueError("标签总长度不得超过 500 个字符")
    title = str(body.get("title", "")).strip() or name
    description = str(body.get("description", ""))
    if len(title) > 100 or len(description) > 5000:
        raise ValueError("标题最多 100 字，描述最多 5000 字")
    for key in ("fast", "noUpload", "compress", "rightsManagement", "contentIdMatching"):
        if key in body and not isinstance(body[key], bool):
            raise ValueError("无效的开关参数")
    if body.get("compress") and mode not in MUTE_MODES:
        raise ValueError("仅静音模式支持压缩")
    account_id = 'default' if body.get('noUpload') else body.get("accountId", "default")
    upload_method = body.get('uploadMethod', 'api')
    if upload_method not in {'api', 'browser'}:
        raise ValueError('请选择有效的上传方式')
    if body.get("rightsManagement") and (upload_method != "browser" or body.get("noUpload")):
        raise ValueError("版权维护仅适用于浏览器自动化上传")
    if not isinstance(account_id, str) or not re.fullmatch(r"default|[a-f0-9]{32}", account_id):
        raise ValueError("请选择有效的上传账号")
    return dict(resourceName=name, shareText=share, episodeCount=count, timeoutSeconds=timeout,
                title=title, description=description, tags=tags, privacy=privacy,
                mode=mode, compress=body.get("compress", False), fast=body.get("fast", False), noUpload=body.get("noUpload", False), accountId=account_id,
                rightsManagement=body.get("rightsManagement", False), contentIdMatching=body.get("contentIdMatching", False) and body.get("rightsManagement", False), uploadMethod=upload_method,
                channelId=body.get('channelId') if upload_method == 'browser' else None,
                **({'browserChannelKey': body['browserChannelKey']} if upload_method == 'browser' and body.get('browserChannelKey') else {}))


class Store:
    def __init__(self, directory):
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.path = self.directory / "queue.sqlite3"
        self._writer = threading.Lock()
        with self.connect() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS tasks (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
                    status TEXT NOT NULL, payload TEXT NOT NULL, created TEXT NOT NULL,
                    updated TEXT NOT NULL, remote_id TEXT, remote_base TEXT, local_path TEXT,
                    progress TEXT, error TEXT, logs TEXT NOT NULL DEFAULT '', result TEXT);
                CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS worker_clock (id INTEGER PRIMARY KEY, heartbeat TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS youtube_accounts (
                    id TEXT PRIMARY KEY, name TEXT NOT NULL, created TEXT NOT NULL);
            """)
            account_columns = {row[1] for row in db.execute("PRAGMA table_info(youtube_accounts)")}
            if 'deleted' not in account_columns:
                db.execute("ALTER TABLE youtube_accounts ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0")
            if 'upload_method' not in account_columns:
                db.execute("ALTER TABLE youtube_accounts ADD COLUMN upload_method TEXT NOT NULL DEFAULT 'api'")
            db.execute("INSERT OR IGNORE INTO youtube_accounts(id,name,created) VALUES (?, ?, ?)",
                       ("default", "默认账号（原授权）", now()))
            columns = {row[1] for row in db.execute("PRAGMA table_info(tasks)")}
            if "remote_paused" not in columns:
                db.execute("ALTER TABLE tasks ADD COLUMN remote_paused INTEGER NOT NULL DEFAULT 0")
            if "download_generation" not in columns:
                db.execute("ALTER TABLE tasks ADD COLUMN download_generation TEXT")
            if "timings" not in columns:
                db.execute("ALTER TABLE tasks ADD COLUMN timings TEXT NOT NULL DEFAULT '{}'")
            if "auto_retry_count" not in columns:
                db.execute("ALTER TABLE tasks ADD COLUMN auto_retry_count INTEGER NOT NULL DEFAULT 0")
            if "retry_at" not in columns:
                db.execute("ALTER TABLE tasks ADD COLUMN retry_at TEXT")

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=15)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    @contextmanager
    def write(self):
        # Queue local writers before opening SQLite. Readers remain independent.
        # Retry only lock acquisition, never replay a transaction's side effects.
        with self._writer, self.connect() as db:
            try:
                db.execute("BEGIN IMMEDIATE")
            except sqlite3.OperationalError as exc:
                if getattr(exc, "sqlite_errorcode", None) != sqlite3.SQLITE_BUSY:
                    raise
                db.execute("BEGIN IMMEDIATE")
            yield db

    def settings(self):
        with self.connect() as db:
            row = db.execute("SELECT value FROM settings WHERE id=1").fetchone()
        return {**DEFAULTS, **(json.loads(row[0]) if row else {})}

    def save_settings(self, values):
        with self.write() as db:
            row = db.execute("SELECT value FROM settings WHERE id=1").fetchone()
            current = {**DEFAULTS, **(json.loads(row[0]) if row else {}), **values}
            db.execute("INSERT OR REPLACE INTO settings VALUES(1, ?)", (json.dumps(current),))
        return current

    def account(self, account_id):
        if not isinstance(account_id, str):
            raise ValueError("请选择有效的上传账号")
        with self.connect() as db:
            row = db.execute("SELECT id,name,created,upload_method AS uploadMethod FROM youtube_accounts WHERE id=? AND deleted=0", (account_id,)).fetchone()
        if not row:
            raise ValueError("上传账号不存在，请重新选择")
        return dict(row)

    def account_token_path(self, account_id):
        account = self.account(account_id)
        return (credential_path(self.directory.parent, "token.json") if account_id == "default" else
                self.directory / "youtube-accounts" / account['id'] / "token.json")

    def account_log_path(self, account_id):
        if account_id == 'default':
            self.account(account_id)
            return credential_path(self.directory.parent, 'uploaded.json')
        return self.account_token_path(account_id).with_name("uploaded.json")

    def accounts(self):
        with self.connect() as db:
            rows = db.execute("SELECT id,name,created,upload_method AS uploadMethod FROM youtube_accounts WHERE deleted=0 ORDER BY created,id").fetchall()
        return [{**dict(row), "authorized": (credential_path(self.directory.parent, 'token.json') if row['id'] == 'default' else
                self.directory / 'youtube-accounts' / row['id'] / 'token.json').is_file()} for row in rows]

    def save_account(self, name, account_id=None, upload_method='api'):
        if upload_method not in {'api', 'browser'}:
            raise ValueError('无效的账号类型')
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 60 or any(ord(c) < 32 for c in name):
            raise ValueError("账号名称需为 1–60 个字符，不能包含控制字符")
        if account_id is not None:
            self.account(account_id)
        with self.write() as db:
            if db.execute("SELECT 1 FROM youtube_accounts WHERE name=? AND id!=? AND deleted=0",
                          (name.strip(), account_id or '')).fetchone():
                raise ValueError("账号名称已存在，请换一个名称")
            if account_id is None:
                account_id = uuid.uuid4().hex
                db.execute("INSERT INTO youtube_accounts(id,name,created,upload_method) VALUES (?, ?, ?, ?)", (account_id, name.strip(), now(), upload_method))
            else:
                db.execute("UPDATE youtube_accounts SET name=? WHERE id=?", (name.strip(), account_id))
        return {**self.account(account_id), "authorized": self.account_token_path(account_id).is_file()}

    def delete_account(self, account_id):
        token_path = self.account_token_path(account_id)
        with self.write() as db:
            if not db.execute("SELECT 1 FROM youtube_accounts WHERE id=? AND deleted=0", (account_id,)).fetchone():
                raise ValueError("账号已删除，请刷新列表")
            for task in db.execute("SELECT payload FROM tasks WHERE status NOT IN ('completed','deleted')"):
                payload = json.loads(task['payload'])
                if not payload.get('noUpload') and payload.get('accountId', 'default') == account_id:
                    raise ValueError("仍有未完成任务使用此账号，请先完成或删除这些任务")
            token_path.unlink(missing_ok=True)
            db.execute("UPDATE youtube_accounts SET deleted=1 WHERE id=?", (account_id,))
        return {'deleted': True, 'accountId': account_id}

    def create(self, payload):
        payload = validate_task(payload)
        task_id = str(uuid.uuid4())
        with self.write() as db:
            if payload['noUpload']:
                payload['accountName'] = ''
            else:
                account = self.account(payload["accountId"])
                if account['uploadMethod'] != payload['uploadMethod']:
                    raise ValueError('上传方式与所选频道的账号类型不一致')
                if payload['uploadMethod'] == 'api' and account['id'] != 'default' and not self.account_token_path(account['id']).is_file():
                    raise ValueError("所选上传账号尚未授权，请先在服务设置中完成授权")
                payload['accountName'] = account['name']
            created = now()
            db.execute("INSERT INTO tasks(id,status,payload,created,updated,timings) VALUES(?,?,?,?,?,?)",
                       (task_id, "queued", json.dumps(payload), created, created,
                        json.dumps(transition({}, "queued", created))))
        return self.get(task_id)

    @staticmethod
    def decode(row, detail=True):
        if not row:
            return None
        item = dict(row)
        for key in ("payload", "progress", "result", "timings"):
            item[key] = json.loads(item[key]) if item[key] else None
        legacy_exit = re.search(r'程序退出[，,]?\s*代码\s*(-?\d+)', item.get('error') or '')
        session_failure = '上传会话无法恢复' in (item.get('error') or '')
        previous_failure = (item['progress'] or {}).get('failure') or {}
        legacy_bridge_timeout = (previous_failure.get('code') == 'OPERATION_TIMEOUT'
                                 and '桌面桥接请求超时' in (previous_failure.get('detail') or ''))
        if item['status'] == 'failed' and (legacy_bridge_timeout or previous_failure.get('code') in (
                'PROCESS_FAILED', 'QUOTA_EXCEEDED', 'NETWORK_ERROR')):
            latest = (item.get('logs') or '').rsplit('开始 / 恢复任务', 1)[-1]
            progress = item['progress'] or {}
            evidence = previous_failure.get('detail') or failure_evidence(latest)
            missing_network_evidence = (not evidence and previous_failure.get('code') == 'NETWORK_ERROR'
                                        and 'Google' in previous_failure.get('title', ''))
            classified = describe_failure(evidence,
                                          previous_failure.get('stage') or progress.get('stage'),
                                          previous_failure.get('exitCode'))
            if missing_network_evidence or classified['code'] in ('NETDISK_ARCHIVE_FAILED', 'NETDISK_ARCHIVE_PASSWORD', 'NETDISK_BRIDGE_TIMEOUT', 'UPLOAD_DAILY_QUOTA_EXCEEDED', 'MEDIA_PROBE_TIMEOUT', 'MEDIA_PROCESS_TIMEOUT', 'MEDIA_INPUT_CHANGED',
                                      'BROWSER_FORM_ERROR', 'OPERATION_TIMEOUT', 'FILE_NOT_FOUND', 'FILE_ACCESS_DENIED') or (
                    previous_failure.get('code') == 'NETWORK_ERROR' and evidence and classified['code'] in (
                        'PROCESS_FAILED', 'NETWORK_ERROR', 'MEDIA_INVALID', 'DISK_FULL', 'DEPENDENCY_MISSING')):
                item['error'] = classified['title']
                item['progress'] = {**progress, 'failure': classified}
        if item['status'] == 'failed' and (legacy_exit or session_failure) and not (item['progress'] or {}).get('failure'):
            latest = (item.get('logs') or '').rsplit('开始 / 恢复任务', 1)[-1]
            progress = item['progress'] or {}
            failure = describe_failure(item['error'] if session_failure else failure_evidence(latest),
                                       'uploading' if session_failure else progress.get('stage'),
                                       int(legacy_exit[1]) if legacy_exit else None)
            item['error'] = failure['title']
            item['progress'] = {**progress, 'failure': failure}
        if not detail:
            item.pop("logs", None)
            item["payload"].pop("shareText", None)
            if item['result']:
                item['result'].pop('episodes', None)
        return item

    def get(self, task_id):
        with self.connect() as db:
            return self.decode(db.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone())

    def list(self):
        with self.connect() as db:
            rows = db.execute("SELECT * FROM tasks WHERE status != 'deleted' ORDER BY seq DESC LIMIT 500").fetchall()
        return [self.decode(row, False) for row in rows]

    def update(self, task_id, **values):
        values["updated"] = now()
        progress_values = dict(values)
        for key in ("progress", "result"):
            if key in values and values[key] is not None:
                values[key] = json.dumps(values[key], ensure_ascii=False)
        with self.write() as db:
            row = db.execute("SELECT status,timings FROM tasks WHERE id=?", (task_id,)).fetchone()
            if not row or (('status' in values or 'progress' in values) and row['status'] in {'paused', 'deleted', 'cancelled'}):
                return
            values['timings'] = json.dumps(update_timings(json.loads(row['timings']), progress_values, values['updated']))
            guard = " AND status NOT IN ('paused','deleted','cancelled')" if "status" in values else ""
            db.execute("UPDATE tasks SET " + ",".join(f"{k}=?" for k in values) + " WHERE id=?" + guard,
                       (*values.values(), task_id))

    def log(self, task_id, text):
        text = redact_log(text)
        if text.startswith(("[Demucs]", "AI 运行时：", "分离配置：")):
            task_event(task_id, text.splitlines()[0][:1000])
            text = f"[{now()}] {text}"
        # Bounded per-task log prevents progress output from growing the DB forever.
        with self.write() as db:
            db.execute("UPDATE tasks SET logs=substr(logs || ?, -32000), updated=? WHERE id=?",
                       (text[-4000:], now(), task_id))

    def recover(self):
        with self.write() as db:
            clock = db.execute("SELECT heartbeat FROM worker_clock WHERE id=1").fetchone()
            for row in db.execute("SELECT id,updated,timings FROM tasks WHERE status IN ('queued','downloading','processing','uploading','waiting')").fetchall():
                last_seen = min(now(), max(row['updated'], clock[0] if clock else row['updated']))
                timings = transition(json.loads(row['timings']), None, last_seen, 'interrupted')
                at = now()
                transition(timings, 'queued', at)
                db.execute("UPDATE tasks SET status='queued',updated=?,timings=? WHERE id=?", (at, json.dumps(timings), row['id']))

    def pulse(self, task_id=None):
        # Last heartbeat bounds an interrupted run; service downtime is never charged.
        with self.write() as db:
            at = now()
            db.execute("INSERT OR REPLACE INTO worker_clock(id,heartbeat) VALUES(1,?)", (at,))
            if task_id:
                db.execute("UPDATE tasks SET updated=? WHERE id=? AND status IN ('downloading','processing','uploading','waiting')", (at, task_id))

    def finish_timing(self, task_id):
        with self.write() as db:
            row = db.execute("SELECT timings FROM tasks WHERE id=?", (task_id,)).fetchone()
            if row:
                timings = transition(json.loads(row['timings']), None, now(), 'interrupted')
                db.execute("UPDATE tasks SET timings=? WHERE id=?", (json.dumps(timings), task_id))

    def claim(self, finishing=()):
        with self.write() as db:
            at = now()
            exclude = ' AND id NOT IN (' + ','.join('?' for _ in finishing) + ')' if finishing else ''
            row = db.execute("""SELECT * FROM tasks AS candidate WHERE status='queued'
                AND (retry_at IS NULL OR retry_at <= ?)
                AND NOT EXISTS (SELECT 1 FROM tasks AS active
                    WHERE active.status IN ('downloading','waiting','processing','uploading')
                    AND json_extract(active.payload, '$.resourceName') = json_extract(candidate.payload, '$.resourceName'))
                """ + exclude + " ORDER BY seq LIMIT 1", (at, *finishing)).fetchone()
            if row:
                timings = transition(json.loads(row['timings']), 'queued', at)
                db.execute("UPDATE tasks SET status='waiting', retry_at=NULL, progress=?, updated=?,timings=? WHERE id=?",
                           (json.dumps({"stage": "preparing", "message": "检查本地素材并恢复任务"}), at, json.dumps(timings), row["id"]))
        return self.get(row["id"]) if row else None

    def action(self, task_id, action):
        if action == 'retry':
            task = self.get(task_id)
            if task and task['status'] in ('failed', 'cancelled') and time.time() - datetime.fromisoformat(task['updated']).timestamp() > 86400:
                from task_workspaces import TaskWorkspaces
                result = TaskWorkspaces(self, self.directory.parent).clean_task(task_id)
                if result['errors']:
                    raise ValueError('旧任务临时文件未能安全清理，请检查目录后重试')
        with self.write() as db:
            row = db.execute("SELECT status,timings,updated FROM tasks WHERE id=?", (task_id,)).fetchone()
            if not row or row[0] == "deleted":
                raise KeyError("任务不存在")
            expected = {"retry": {"failed", "cancelled"}, "cancel": {"queued"},
                        "pause": {"queued", *ACTIVE}, "resume": {"paused"},
                        "delete": {"queued", "paused", "completed", "failed", "cancelled", *ACTIVE}}.get(action)
            if expected is None or row[0] not in expected:
                raise ValueError("当前状态不支持此操作，请刷新任务状态后重试")
            if action == 'retry':
                db.execute('UPDATE tasks SET auto_retry_count=0,retry_at=NULL,progress=NULL WHERE id=?', (task_id,))
            elif action in ('cancel', 'delete'):
                db.execute('UPDATE tasks SET retry_at=NULL WHERE id=?', (task_id,))
            if action == 'retry' and row['status'] == 'cancelled' and time.time() - datetime.fromisoformat(row['updated']).timestamp() > 86400:
                db.execute('UPDATE tasks SET local_path=NULL,remote_id=NULL,remote_base=NULL,remote_paused=0,'
                           'progress=NULL,download_generation=? WHERE id=?', (uuid.uuid4().hex, task_id))
            state = {"retry": "queued", "resume": "queued", "cancel": "cancelled", "pause": "paused", "delete": "deleted"}[action]
            at = now()
            timings = transition(json.loads(row['timings']), 'queued' if state == 'queued' else None, at, 'interrupted')
            db.execute("UPDATE tasks SET status=?, error=NULL, updated=?,timings=? WHERE id=?",
                       (state, at, json.dumps(timings), task_id))
        return self.get(task_id)


class Netdisk:
    def __init__(self, base):
        self.base = base.rstrip("/")
        self.opener = build_opener(ProxyHandler({}))

    def call(self, path, payload=None):
        request = Request(self.base + path, data=json.dumps(payload).encode() if payload is not None else None,
                          headers={"Content-Type": "application/json"})
        try:
            with self.opener.open(request, timeout=15) as response:
                result = json.load(response)
        except HTTPError as exc:
            try:
                result = json.loads(exc.read())
            except (ValueError, OSError):
                raise RuntimeError(f"百度接口 HTTP {exc.code}") from exc
            error = result.get("error", {})
            raise RuntimeError(f"百度接口 HTTP {exc.code} {error.get('code', '')}: {error.get('message', '百度接口请求失败')}") from exc
        if not result.get("success"):
            raise RuntimeError(result.get("error", {}).get("message", "百度接口返回失败"))
        return result.get("data", {})


def local_download_available(source, expected_count=None):
    if source is None:
        return False
    source = Path(source)
    extensions = {'.mp4', '.wmv', '.mov', '.avi', '.m4v', '.mkv'}
    try:
        if source.is_file():
            return source.suffix.lower() in extensions and source.stat().st_size > 0 and (expected_count or 1) <= 1
        if not source.is_dir():
            return False
        required = expected_count or 1
        count = 0
        for file in source.rglob('*'):
            if any(part.startswith('.') for part in file.relative_to(source).parts):
                continue
            if file.is_file() and file.suffix.lower() in extensions and file.stat().st_size > 0:
                count += 1
                if count >= required:
                    return True
        return False
    except OSError:
        return False


class StageSlots:
    """FIFO stage permits. Cancelled waiters never consume a permit."""
    def __init__(self, capacity):
        self.capacity = capacity
        self.available = capacity
        self.condition = threading.Condition()
        self.waiters = deque()

    def acquire(self, blocking=False):
        with self.condition:
            if self.available and not self.waiters:
                self.available -= 1
                return True
            return False

    def wait_until(self, halted):
        ticket = object()
        with self.condition:
            self.waiters.append(ticket)
            try:
                while not halted():
                    if self.available and self.waiters[0] is ticket:
                        self.available -= 1
                        return True
                    self.condition.wait(.2)
                return False
            finally:
                self.waiters.remove(ticket)
                self.condition.notify_all()

    def release(self):
        with self.condition:
            if self.available >= self.capacity:
                raise ValueError('Stage permit released twice')
            self.available += 1
            self.condition.notify_all()


class Worker:
    def __init__(self, store, client_factory=Netdisk, poll_seconds=3):
        self.store = store
        self.client_factory = client_factory
        self.poll_seconds = poll_seconds
        self.stop = threading.Event()
        self.process = None
        self.job = None
        self.process_lock = threading.RLock()
        self.current_id = None
        self.current_abort = threading.Event()
        self.children = {}
        limits = store.settings().get('concurrency', {})

        def slots(stage, default, maximum=5):
            count = limits.get(stage, default)
            if type(count) is not int or not 1 <= count <= maximum:
                raise ValueError(f'Invalid {stage} concurrency: {count}')
            return StageSlots(count)

        self.download_gate = slots('download', 5)
        self.pipeline_gate = slots('media', 5)
        self.upload_gate = slots('upload', 3)
        self.separation_gate = slots('separation', 2, 3)
        self.held_gate = None
        self.remote_control_locks = {}

    def remote_control_lock(self, task_id):
        with self.process_lock:
            return self.remote_control_locks.setdefault(task_id, threading.RLock())

    def acquire_stage(self, task, gate, waiting_stage, message, resume_stage=None):
        if self.held_gate is gate:
            return True
        self.release_stage()
        if not gate.acquire(blocking=False):
            previous = (self.store.get(task['id']) or {}).get('progress') or {}
            context = {k: previous[k] for k in ('episodeIndex', 'episodeCount', 'episodeTitle') if k in previous}
            if resume_stage:
                context['resumeStage'] = resume_stage
            self.store.update(task['id'], status='waiting', progress={**context, 'stage': waiting_stage, 'message': message})
            if not gate.wait_until(lambda: self.halted(task)):
                return False
        self.held_gate = gate
        return not self.halted(task)

    def release_stage(self):
        if self.held_gate is not None:
            self.held_gate.release()
            self.held_gate = None

    def busy(self):
        with self.process_lock:
            return self.process is not None or any(child.process is not None for child, _ in self.children.values())

    def active_ids(self):
        with self.process_lock:
            return ([self.current_id] if self.current_id else []) + list(self.children)

    def halted(self, task):
        current = self.store.get(task["id"])
        return (self.stop.is_set() or not current or current["status"] in {"paused", "deleted", "cancelled"}
                or (self.current_id == task["id"] and self.current_abort.is_set()))

    def _terminate_locked(self):
        if self.job:
            self.job.close()
            self.job = None
        process = self.process
        if process and process.poll() is None:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], capture_output=True, timeout=8, **hidden_process_options())
            else:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
        if process:
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired as exc:
                raise RuntimeError('暂停请求已登记，但处理进程未能退出，请停止服务后重试') from exc

    def pause_remote(self, task):
        if not task:
            return
        with self.remote_control_lock(task['id']):
            # A finalizer may hold a snapshot taken before the user resumed.
            task = self.store.get(task['id'])
            if (not task or task['status'] not in {'paused', 'deleted', 'cancelled'}
                    or not task['remote_id'] or local_download_available(task['local_path'], task['payload'].get('episodeCount'))):
                return
            # A timeout can mean the native pause succeeded but its response was lost.
            # Persist the intent before sending, so the next run must reconcile it.
            self.store.update(task["id"], remote_paused=1)
            try:
                self.client_factory(task["remote_base"] or self.store.settings()["netdiskUrl"]).call(
                    "/baidu-netdisk/downloads/" + task["remote_id"] + "/pause", {})
            except Exception as exc:
                # Keep resume intent even when a queued/expired API task cannot be paused.
                if "TASK_NOT_RUNNING" not in str(exc):
                    self.store.log(task["id"], f"本地已停止后续处理，网盘暂停请求未成功：{exc}\n")

    def control(self, task_id, action):
        with self.process_lock:
            delegate = self.children.get(task_id)
        if delegate:
            return delegate[0].control(task_id, action)
        if action == 'delete':
            return self.delete_task(task_id)
        with self.remote_control_lock(task_id):
            with self.process_lock:
                task = self.store.action(task_id, action)
                if action in {"pause", "delete", "cancel"}:
                    if self.current_id == task_id:
                        self.current_abort.set()
                        self._terminate_locked()
            if action in {"pause", "delete", "cancel"}:
                self.pause_remote(task)
        return task

    def delete_task(self, task_id):
        from storage_cleanup import StorageCleanup
        with self.process_lock:
            task = self.store.get(task_id)
            if not task or task['status'] == 'deleted':
                raise KeyError('任务不存在')
            if task['status'] in {'queued', *ACTIVE}:
                task = self.store.action(task_id, 'pause')
            if self.current_id == task_id:
                self.current_abort.set()
                self._terminate_locked()
        self.pause_remote(task)
        deadline = time.monotonic() + 35
        while True:
            with self.process_lock:
                active = self.current_id == task_id
            if not active:
                break
            if time.monotonic() >= deadline:
                raise ValueError('任务仍在停止中，资源尚未删除，请稍后重试')
            time.sleep(.1)
        previous = self.store.get(task_id)['status']
        task = self.store.action(task_id, 'delete')
        try:
            workspace = TaskWorkspaces(self.store, ROOT).clean_task(task_id)
            if workspace['errors']:
                raise ValueError('；'.join(workspace['errors']))
            resources = StorageCleanup(self.store, ROOT).clean_task(task_id)
            if resources['errors']:
                raise ValueError('；'.join(resources['errors']))
        except Exception as error:
            # Keep the record available for another cleanup attempt; never hide a failure.
            with self.store.write() as db:
                db.execute("UPDATE tasks SET status=?,error=? WHERE id=? AND status='deleted'",
                           (previous, '资源清理未完成：' + str(error), task_id))
            raise ValueError('资源清理未完成，请重试删除：' + str(error)) from error
        return task

    def loop(self):
        # Keep WAL initialized between short transactions, including while the
        # queue is idle. Finish the SELECT immediately so it pins no snapshot.
        with self.store.connect() as db:
            db.execute("SELECT id FROM tasks LIMIT 1").fetchall()
            self._schedule()

    def _schedule(self):
        self.store.recover()
        next_pulse = 0
        while not self.stop.is_set():
            try:
                if time.monotonic() >= next_pulse:
                    self.store.pulse()
                    next_pulse = time.monotonic() + 5
                authorization = getattr(self, "authorization", None)
                with self.process_lock:
                    self.children = {key: value for key, value in self.children.items() if value[1].is_alive()}
                    # Stage gates bound actual work; waiting tasks must not block downloads.
                    finishing = tuple(self.children)
                task = None if self.store.settings()["paused"] or (authorization and authorization.pending()) else self.store.claim(finishing)
                if task:
                    child = type(self)(self.store, self.client_factory, self.poll_seconds)
                    child.authorization = authorization
                    child.stop = self.stop
                    # Honor instance-specific download and pipeline hooks.
                    for name in ('download', 'run_pipeline'):
                        if name in self.__dict__:
                            setattr(child, name, self.__dict__[name])
                    thread = threading.Thread(target=child.execute, args=(task,), daemon=True)
                    child.download_gate = self.download_gate
                    child.pipeline_gate = self.pipeline_gate
                    child.upload_gate = self.upload_gate
                    child.separation_gate = self.separation_gate
                    child.process_lock = self.process_lock
                    child.remote_control_locks = self.remote_control_locks
                    with self.process_lock:
                        self.children[task['id']] = (child, thread)
                        thread.start()
                else:
                    self.stop.wait(.2)
            except Exception as exc:
                print(f"Queue error: {exc}", flush=True)
                self.stop.wait(3)

    def download(self, task):
        payload = task["payload"]
        # Save endpoint before submitting: an interrupted POST can be recovered idempotently.
        base = task["remote_base"] or self.store.settings()["netdiskUrl"]
        self.store.update(task["id"], remote_base=base)
        client = self.client_factory(base)
        resume_rechecked = False
        stopping_polls = 0
        missing_material_retries = 0
        missing_task_retries = 0
        restored_request = False
        last_observation = None
        last_local_activity = None
        last_advance = time.monotonic()
        # Reconcile legacy pauses, but a lost status reply alone does not mean the transfer was paused.
        resume_pending = bool(task.get('remote_id')) and not task.get('auto_retry_count')

        def retry_remote():
            restarted = client.call('/baidu-netdisk/downloads/' + task['remote_id'] + '/retry', {})
            task['_retry_remote'] = False
            # The desktop manager starts the replacement itself, including native reuse.
            # Older servers may acknowledge without returning the new state.
            return (bool(task.get('remote_paused')) or not isinstance(restarted, dict)
                    or restarted.get('status') not in {'queued', 'running', 'completed'})

        deadline = time.monotonic() + payload["timeoutSeconds"] + 300
        while not self.halted(task):
            if time.monotonic() > deadline:
                raise TimeoutError("等待百度接口超过下载时限，请检查客户端后重试；原下载编号已保留")
            try:
                if task["remote_id"]:
                    try:
                        remote = client.call("/baidu-netdisk/downloads/" + task["remote_id"])
                    except RuntimeError as exc:
                        # A missing desktop record after an upgrade is different from
                        # a lost reply. Reuse the original idempotency key exactly once.
                        if restored_request or not re.search(r'\bTASK_NOT_FOUND\b', str(exc)):
                            raise
                        restored_request = True
                        self.store.log(task['id'], '原下载编号不存在，按原请求编号恢复网盘下载\n')
                        self.store.update(task['id'], remote_id=None, remote_paused=0, progress={
                            'stage': 'downloading', 'message': '原下载记录不存在，正在重新提交'})
                        task.update(remote_id=None, remote_paused=0, _retry_remote=False)
                        resume_pending = False
                        continue
                else:
                    request_id = task['id'] + (':' + task['download_generation'] if task.get('download_generation') else '')
                    params = dict(requestId=request_id, shareText=payload["shareText"],
                                  resourceName=payload["resourceName"], downloadEpisodeVideos=True,
                                  downloadAssetMaterials=False, timeoutSeconds=payload["timeoutSeconds"])
                    if payload["episodeCount"]:
                        params["episodeCount"] = payload["episodeCount"]
                    else:
                        params["inferEpisodeCount"] = True
                    remote = client.call("/baidu-netdisk/downloads", params)
                    task["remote_id"] = remote["taskId"]
                    self.store.update(task["id"], remote_id=remote["taskId"])
                if remote.get('status') not in {'queued', 'running', 'completed', 'failed', 'timed_out', 'interrupted'}:
                    raise RuntimeError(f"[download-task-status-unavailable] 无法识别下载状态 {remote.get('status')!r}")
                current = self.store.get(task['id'])
                resume_pending = resume_pending or bool(current and current.get('remote_paused'))
                if remote['status'] in {'queued', 'running'}:
                    task['_retry_remote'] = False
                if (remote.get('attempt') or 1) > 1 and not (current and current.get('remote_paused')):
                    # A cleaned result may have auto-requeued on GET. A new
                    # attempt starts itself and has no client row to resume yet.
                    resume_pending = False
                if remote['status'] == 'running' and resume_pending:
                    with self.remote_control_lock(task['id']):
                        if self.halted(task):
                            return None
                        try:
                            client.call('/baidu-netdisk/downloads/' + task['remote_id'] + '/resume', {})
                        except (URLError, TimeoutError, ConnectionError):
                            # A lost resume reply is ambiguous. Poll the same ID once before retrying.
                            if resume_rechecked:
                                raise
                            resume_rechecked = True
                        except RuntimeError as exc:
                            # Queue state can change between GET and POST. Keep intent
                            # until the restarted API attempt is actually running.
                            if 'TASK_NOT_RUNNING' not in str(exc):
                                raise
                        else:
                            self.store.update(task['id'], remote_paused=0)
                            task['remote_paused'] = 0
                            resume_pending = False
                            self.store.log(task['id'], '已请求百度网盘继续原下载任务\n')
                with self.process_lock:
                    if self.halted(task):
                        return None
                    if remote['status'] == 'queued':
                        last_observation = None
                        self.store.update(task['id'], status='waiting', error=None,
                                          progress={'stage': 'waiting_download', 'message': '已提交网盘任务，等待开始下载'})
                    elif remote['status'] == 'running':
                        progress = dict(remote.get('progress') or {})
                        attempt = max(remote.get('attempt') or 1, missing_material_retries + 1)
                        observed = (task['remote_id'], attempt, progress.get('transferredBytes'),
                                    progress.get('totalBytes'), progress.get('percent'))
                        stamp = time.monotonic()
                        activity = progress.get('localActivityAt')
                        if observed != last_observation or (activity and activity != last_local_activity):
                            last_observation, last_advance = observed, stamp
                            last_local_activity = activity or last_local_activity
                        idle = int(stamp - last_advance)
                        if idle >= DOWNLOAD_NO_PROGRESS_SECONDS:
                            raise RuntimeError(f'[NETDISK_NO_PROGRESS] 网盘连续 {idle} 秒没有下载进度，已保留原下载编号。'
                                               + (progress.get('message') or '请检查客户端传输列表和下载目录。'))
                        if not progress.get('message') and not progress.get('transferredBytes') and not progress.get('percent'):
                            progress['message'] = '正在等待网盘返回下载进度'
                        if idle >= 30:
                            progress['message'] = f"{progress.get('message') or '正在核对网盘进度'}，{idle} 秒未推进"
                        self.store.update(task['id'], status='downloading', error=None, progress={
                            **progress, 'stage': 'downloading', 'downloadAttempt': attempt, 'lastAdvanceSeconds': idle})
                status = remote["status"]
                if status == 'failed':
                    message = (remote.get('error') or {}).get('message', '')
                    episode_problem = any(word in message for word in
                        ('剧集不完整', '集数不匹配', '缺少剧集', '缺集', '未找到剧集', '没有找到剧集', '没有可下载的剧集'))
                    if episode_problem and not any(word in message.lower() for word in
                            ('网络', '超时', '连接', 'timeout', 'network', '登录')):
                        partial_path = (remote.get('result') or {}).get('localPath')
                        if partial_path:
                            self.store.update(task['id'], local_path=str(partial_path))
                        task['_episode_problem'] = True
                        raise RuntimeError(message)
                if status == "completed":
                    result = remote.get('result') or {}
                    path = Path(result['localPath']) if result.get('localPath') else None
                    if not local_download_available(path, payload.get('episodeCount') or result.get('episodeCount')):
                        if missing_material_retries >= 3:
                            raise RuntimeError(f"已自动重新下载3次，但本地素材仍不可用：{path}；请检查素材目录配置和清理任务")
                        missing_material_retries += 1
                        self.store.log(task['id'], f'本地素材已被清理或不完整，自动重新下载（{missing_material_retries}/3）：{path}\n')
                        generation = uuid.uuid4().hex
                        self.store.update(task['id'], remote_id=None, local_path=None, remote_paused=0, download_generation=generation,
                                          status='downloading', error=None,
                                          progress={'stage': 'downloading', 'message': '素材已被清理，正在重新下载',
                                                    'downloadAttempt': missing_material_retries + 1})
                        task.update(remote_id=None, local_path=None, remote_paused=0, download_generation=generation, _retry_remote=False)
                        resume_pending = False
                        continue
                    self.store.update(task["id"], local_path=str(path), remote_paused=0, status='processing', error=None,
                                      progress={'stage': 'waiting_resources', 'message': '素材已就绪，等待处理'})
                    return path
                if status in {"failed", "timed_out", "interrupted"}:
                    message = (remote.get('error') or {}).get('message', '')
                    if '[download-result-missing]' in message or '[download-task-missing]' in message:
                        reason = '下载后本地素材仍不完整' if '[download-result-missing]' in message else '网盘未找到活动下载'
                        if missing_task_retries >= 2:
                            raise RuntimeError(f'自动恢复2次后仍未成功。{message}')
                        self.store.update(task['id'], status='downloading', progress={
                            'stage': 'downloading', 'message': f'{reason}，正在恢复（{missing_task_retries + 1}/2）'})
                        resume_pending = retry_remote()
                        missing_task_retries += 1
                        self.store.log(task['id'], f'{reason}，正在恢复原网盘任务（{missing_task_retries}/2）\n')
                        continue
                    if status == 'interrupted':
                        message = '[DOWNLOAD_INTERRUPTED] ' + message
                    elif status == 'timed_out':
                        message = '下载任务已超时 ' + message
                    message = message or f'下载失败：{status}'
                    # Network loss while polling can hide a new permanent failure.
                    if task.get('_retry_remote') and (
                            not task.get('auto_retry_count') or can_retry_task(describe_failure(message, 'downloading'), None)):
                        resume_pending = retry_remote()
                        self.store.log(task["id"], "网盘已接受重试请求，正在查询原任务进度\n")
                    else:
                        raise RuntimeError(message)
            except RuntimeError as exc:
                # Give a previous native operation time to release its slot.
                if not any(tag in str(exc) for tag in ('TASK_STOPPING', '任务正在结束旧操作')) or stopping_polls >= 2:
                    raise
                stopping_polls += 1
                self.store.update(task['id'], status='waiting', progress={
                    'stage': 'waiting_download', 'message': '等待网盘释放上次下载位置'})
            self.stop.wait(self.poll_seconds)
        return None

    def cleanup_finished_task(self, task):
        try:
            result = TaskWorkspaces(self.store, ROOT).clean_task(task['id'])
            self.store.log(task['id'], f"自动清理释放 {result['removedBytes'] / 1024**2:.1f} MB\n")
            for error in result['errors']:
                self.store.log(task['id'], f"自动清理异常：{error}\n")
        except Exception as exc:
            self.store.log(task['id'], f"自动清理异常：{exc}\n")

    def execute(self, task):
        heartbeat_stop = threading.Event()
        def heartbeat():
            while not heartbeat_stop.wait(5):
                try:
                    self.store.pulse(task['id'])
                except sqlite3.Error:
                    pass
        heartbeat_thread = threading.Thread(target=heartbeat, daemon=True)
        with self.process_lock:
            self.current_id = task["id"]
            self.current_abort = threading.Event()
        try:
            if self.halted(task):
                return
            if task["payload"].get("mode", "merge") not in PROCESSING_MODES:
                raise ValueError("无效的处理方式，请重新创建任务")
            if self.store.settings()["paused"]:
                self.store.update(task["id"], status="queued")
                return
            heartbeat_thread.start()
            task_event(task["id"], f"开始 / 恢复任务，模式={task['payload'].get('mode', 'merge')}，自动重试次数={task.get('auto_retry_count', 0)}")
            self.store.log(task["id"], f"\n[{now()}] 开始 / 恢复任务\n")
            if not task['payload'].get('noUpload') and task['payload'].get('uploadMethod', 'api') == 'browser':
                self.store.update(task['id'], status='processing', progress={'stage': 'authorizing', 'message': '检查 Google 登录及上传频道'})
                self.check_browser_credentials(task)
            elif not task['payload'].get('noUpload'):
                self.store.update(task['id'], status='processing', progress={'stage': 'authorizing', 'message': '检查上传账号授权'})
                check = test_authorization(self.store.account_token_path(task['payload'].get('accountId', 'default')),
                                           self.store.settings()['proxy'])
                if self.halted(task):
                    return
                if check['status'] != 'valid':
                    failure = describe_failure(check['message'], stage='authorizing')
                    if check['status'] == 'error' and failure['code'] == 'PROCESS_FAILED':
                        failure['title'] = '账号授权检查未完成'
                        failure['action'] = '检查网络、代理和授权文件后重试；本次未开始视频处理。'
                    raise PipelineFailure(failure)
            # Each queue attempt can restart an existing failed download only once.
            task["_retry_remote"] = bool(task["remote_id"])
            local = Path(task["local_path"]) if task["local_path"] else None
            # A pause can land after native completion but before local_path is saved.
            # Inspect the existing remote result without occupying a download slot.
            expected = task['payload'].get('episodeCount')
            # A surviving file in a partially cleaned folder cannot establish an inferred episode count.
            needs_count = not expected and local and local.is_dir()
            if task.get('remote_id') and (needs_count or not local_download_available(local, expected)):
                self.store.update(task['id'], status='processing', progress={
                    'stage': 'preparing', 'message': '检查已有网盘任务和本地素材'})
                try:
                    remote = self.client_factory(task['remote_base'] or self.store.settings()['netdiskUrl']).call(
                        '/baidu-netdisk/downloads/' + task['remote_id'])
                    saved_path = (remote.get('result') or {}).get('localPath')
                    expected = task['payload'].get('episodeCount') or (remote.get('result') or {}).get('episodeCount')
                    if remote.get('status') != 'completed':
                        local = None
                    if remote.get('status') == 'completed' and local_download_available(saved_path, expected):
                        local = Path(saved_path)
                        task['local_path'] = str(local)
                        self.store.update(task['id'], local_path=str(local), remote_paused=0)
                except Exception:
                    # The normal download path owns retry/reconnect and error reporting.
                    pass
                if self.halted(task):
                    return
            if not local_download_available(local, expected):
                if not self.acquire_stage(task, self.download_gate, 'waiting_download', '等待网盘下载位置'):
                    return
                self.store.update(task['id'], status='downloading', progress={'stage': 'downloading'})
                local = self.download(task)
                self.release_stage()
            if self.halted(task):
                return
            if task['local_path']:
                self.store.log(task['id'], '复用已下载素材，检查缓存后继续处理\n')
            self.store.update(task['id'], status='processing', progress={'stage': 'waiting_resources', 'message': '素材已就绪，等待视频处理位置'})
            if not self.acquire_stage(task, self.pipeline_gate, 'waiting_resources', '等待视频处理资源'):
                return
            self.run_pipeline(task, local)
            # Browser uploads configure rights inside each upload wizard. Do not
            # reopen every saved video for a second rights-management pass.
            if not self.halted(task):
                self.store.update(task["id"], status="completed", error=None, progress={"stage": "completed", "percent": 100})
                task_event(task["id"], "任务完成")
        except Exception as exc:
            with self.process_lock:
                if not self.halted(task):
                    self.fail_attempt(task, exc)
        finally:
            self.release_stage()
            finished = self.store.get(task['id'])
            if finished and (finished['status'] == 'completed' or
                             finished['status'] == 'failed' and task.get('_episode_problem')):
                self.cleanup_finished_task(finished)
            heartbeat_stop.set()
            if heartbeat_thread.is_alive():
                heartbeat_thread.join(timeout=1)
            saved = self.store.get(task['id'])
            if saved and saved['status'] != 'queued':
                self.store.finish_timing(task['id'])
            saved = self.store.get(task["id"])
            if saved and saved["status"] in {"paused", "deleted"}:
                self.pause_remote(saved)
            with self.process_lock:
                if self.current_id == task["id"]:
                    self.current_id = None

    def fail_attempt(self, task, exc):
        from episode_progress import update_episode_result
        current = self.store.get(task['id'])
        progress = current.get('progress') or {}
        failure = dict(exc.failure) if isinstance(exc, PipelineFailure) else describe_failure(exc, progress.get('stage'))
        failure.setdefault('stage', progress.get('stage'))
        count = current['auto_retry_count']
        retryable = not task.get('_episode_problem') and can_retry_task(failure, task['payload'].get('uploadMethod'))
        summary = (f"阶段={failure['stage']}，错误={failure['code']}，"
                   f"退出码={failure.get('exitCode', '无')}，自动重试次数={count}")
        if retryable and count < len(AUTO_RETRY_DELAYS):
            task_event(task['id'], f"等待自动重试，{summary}", "WARN")
            delay = AUTO_RETRY_DELAYS[count]
            retry_at = (datetime.fromisoformat(now()) + timedelta(seconds=delay)).isoformat()
            # Persist the deadline with the queue transition. No sleeping thread or stage permit.
            waiting = {key: progress[key] for key in ('episodeIndex', 'episodeCount', 'episodeTitle', 'percent',
                                                       'transferredBytes', 'totalBytes') if key in progress}
            waiting.update(stage='waiting_retry', retryStage=failure['stage'], message=failure['title'],
                           retryLimit=len(AUTO_RETRY_DELAYS))
            result = update_episode_result(current.get('result'), {**waiting, 'episodeStatus': 'queued'})
            self.store.update(task['id'], status='queued', auto_retry_count=count + 1, retry_at=retry_at,
                              error=None, progress=waiting, result=result)
            self.store.log(task['id'], f"[{now()}] {failure['title']}（{failure['code']}），"
                           f"{delay} 秒后自动重试（{count + 1}/{len(AUTO_RETRY_DELAYS)}）\n")
            return
        suffix = f'，已自动重试 {count} 次' if count else ''
        if failure['code'] in {'NETDISK_ARCHIVE_FAILED', 'NETDISK_ARCHIVE_PASSWORD', 'NVIDIA_ACCELERATION_UNAVAILABLE'}:
            detail = next((line.strip() for line in failure.get('detail', '').splitlines()
                           if any(key in line for key in ('网盘解压失败：', '压缩包需要独立的解压密码', '[NVIDIA_ACCELERATION_UNAVAILABLE]'))), '')
            if detail:
                summary += '，' + redact_log(detail)[:1000]
        task_event(task['id'], f"任务失败，{summary}", "ERROR")
        self.store.log(task['id'], f"[{now()}] 任务失败：{failure['title']}{suffix}，{summary}\n")
        result = update_episode_result(current.get('result'), {**progress, 'episodeStatus': 'failed'})
        self.store.update(task['id'], status='failed', error=failure['title'],
                          progress={**progress, 'failure': failure}, result=result)

    def check_browser_credentials(self, task):
        raise ValueError('版权勾选需要部署端浏览器服务，请启动 DramaBridge 服务并在账号管理完成浏览器登录')

    def upload_browser(self, task, request):
        raise ValueError('浏览器上传需要 DramaBridge 桌面服务')

    def apply_browser_rights(self, task, video_id):
        raise ValueError('浏览器版权自动化仅支持 DramaBridge 桌面服务')

    def finish_browser_rights(self, task):
        current = self.store.get(task['id'])
        result = dict(current.get('result') or {})
        videos = list(dict.fromkeys(result.get('videoUrls', [])))
        if not videos:
            raise ValueError('未找到已上传视频链接，无法执行版权勾选；请核对上传结果后重试')
        completed = set(result.get('browserRightsVideoIds', []))
        for url in videos:
            match = re.fullmatch(r'https://youtu\.be/([A-Za-z0-9_-]{11})', url)
            if not match:
                raise ValueError('上传视频链接格式无效，停止浏览器操作')
            video_id = match[1]
            if video_id in completed:
                continue
            if self.halted(task):
                return
            self.store.update(task['id'], status='uploading', progress={
                'stage': 'uploading', 'message': '视频已上传，正在浏览器中勾选并保存版权设置'})
            try:
                self.apply_browser_rights(task, video_id)
            except Exception as exc:
                raise PipelineFailure(dict(code='BROWSER_RIGHTS_FAILED', title='浏览器版权设置未完成',
                    reason='视频已上传，网页版权选项尚未确认保存。',
                    action='检查账号的浏览器登录状态和视频的权利管理选项后重试，已上传视频会复用。',
                    detail=str(exc), stage='uploading')) from exc
            if self.halted(task):
                return
            completed.add(video_id)
            result['browserRightsVideoIds'] = sorted(completed)
            self.store.update(task['id'], result=result)

    def run_pipeline(self, task, local):
        payload = task["payload"]
        if payload.get("mode", "merge") not in PROCESSING_MODES:
            raise ValueError("无效的处理方式，请重新创建任务")
        self.store.update(task["id"], status="processing",
                          progress={'stage': 'preparing', 'message': '准备工作目录并启动视频处理进程'}, error=None)
        self.store.log(task['id'], '准备工作目录，启动视频处理进程\n')
        from task_workspaces import TaskWorkspaces
        workspace = TaskWorkspaces(self.store, ROOT).prepare(task['id'])
        args = [sys.executable, "-u", str(ROOT / "app" / "upload_to_youtube.py"), str(local),
                "--work-dir", str(workspace), "--task-id", task['id'], "--coordinate-stages",
                "--title", payload["resourceName"] if payload["mode"] in EPISODE_MODES else payload["title"], "--description", payload["description"],
                "--privacy", payload["privacy"]]
        if not payload['noUpload']:
            account_id = payload.get('accountId', 'default')
            upload_log = self.store.account_log_path(account_id)
            # A transferred draft must not suppress a later rights-managed submission.
            if payload.get('uploadMethod') == 'browser' and not payload.get('rightsManagement'):
                upload_log = upload_log.with_name('transferred.json')
            args += ['--token-file', str(self.store.account_token_path(account_id)),
                     '--upload-log', str(upload_log), '--no-browser-auth']
            if payload.get('uploadMethod', 'api') == 'browser':
                args.append('--browser-upload')
        if local.is_dir():
            args.append("--recursive")
        for enabled, flag in ((payload["mode"] in EPISODE_MODES, "--episodes"),
                              (payload["mode"] == "merge" and local.is_dir(), "--merge"),
                              (payload["mode"] in MUTE_MODES, "--mute"),
                              (payload.get("compress", False), "--compress"),
                              (payload["mode"] not in MUTE_MODES and payload["fast"], "--fast"), (payload["noUpload"], "--no-upload")):
            if enabled:
                args.append(flag)
        proxy = self.store.settings()["proxy"]
        # Pass empty explicitly so clearing the setting really selects direct
        # mode instead of inheriting the service's environment/system proxy.
        args += ["--proxy", proxy]
        if payload["tags"]:
            args += ["--tags", *payload["tags"]]
        env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1",
               "DRAMAVOX_EVENTS": "1", "DRAMAVOX_TASK_CONTROL": "stdio", "DRAMAVOX_TASK_ID": task["id"]}
        env.pop("DRAMAVOX_TASK_DB", None)
        flags = subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0
        flags |= hidden_process_options().get('creationflags', 0)
        while True:
            with self.process_lock:
                guard = getattr(self, 'check_pipeline_space', None)
                if guard:
                    guard()
                if self.halted(task):
                    return
                authorization = getattr(self, "authorization", None)
                if not authorization or not authorization.pending():
                    self.job = ProcessJob()
                    # The desktop bridge consumes stdin on another thread. Inheriting that
                    # Windows pipe can block CPython initialization before the first log.
                    process = subprocess.Popen(args, cwd=ROOT, env=env, stdin=subprocess.PIPE,
                                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                               text=True, encoding="utf-8", errors="replace", creationflags=flags,
                                               start_new_session=os.name != "nt")
                    self.process = process
                    self.job.assign(process)
                    break
                self.store.update(task['id'], progress={'stage': 'waiting_resources', 'message': '等待账号授权完成后启动处理进程'})
            self.stop.wait(0.5)
        progress = None
        structured = False
        failure = None
        failure_stage = None
        output_tail = deque(maxlen=30)
        next_progress_log = 0
        try:
          with process, self.store.connect() as state:
            # One connection per supervisor thread. Each completed SELECT sees
            # fresh commits, without holding a transaction across pipe reads.
            state.execute("PRAGMA query_only=ON")
            state.execute("PRAGMA busy_timeout=0")  # read_task_status owns the retry deadline.
            # Demucs emits carriage-return progress, so read bounded chunks of lines.
            while True:
                line = process.stdout.readline(65536)
                if not line:
                    break
                if not line.strip():
                    continue
                row = read_task_status(state, task["id"])
                if (not row or row[0] not in RUNNING_STATES or self.stop.is_set()
                        or (self.current_id == task["id"] and self.current_abort.is_set())):
                    break
                if line.startswith(STATE_CHECK):
                    if line.strip() != STATE_CHECK + task["id"]:
                        raise RuntimeError("任务状态请求的编号不匹配，已停止处理和上传")
                    process.stdin.write(f"running {task['id']}\n")
                    process.stdin.flush()
                    continue
                if line.strip() in ('DRAMAVOX_STAGE upload', 'DRAMAVOX_STAGE media', 'DRAMAVOX_STAGE separation'):
                    stage = line.strip().split()[-1]
                    uploading = stage == 'upload'
                    gate = {'upload': self.upload_gate, 'media': self.pipeline_gate, 'separation': self.separation_gate}[stage]
                    wait_stage = 'waiting_upload' if uploading else 'waiting_resources'
                    label = {'upload': '上传位置', 'media': '视频处理资源', 'separation': '背景音分离位置'}[stage]
                    message = f'等待{label}（最多同时 {gate.capacity} 个）'
                    next_stage = 'uploading' if uploading else 'preparing'
                    if stage == 'separation':
                        next_stage = 'loading_model'
                    elif stage == 'media' and (progress or {}).get('stage') in ('saving_audio', 'separating'):
                        next_stage = 'remuxing'
                    if not self.acquire_stage(task, gate, wait_stage, message, next_stage):
                        break
                    self.store.update(task['id'], status='uploading' if uploading else 'processing',
                                      progress={'stage': next_stage})
                    process.stdin.write('ready\n')
                    process.stdin.flush()
                    continue
                if line.startswith('DRAMAVOX_BROWSER_UPLOAD '):
                    try:
                        request = json.loads(line[len('DRAMAVOX_BROWSER_UPLOAD '):])
                        response = {'value': self.upload_browser(task, request)}
                    except Exception as exc:
                        response = {'error': str(exc)}
                    if not self.halted(task):
                        process.stdin.write(json.dumps(response) + '\n')
                        process.stdin.flush()
                    continue
                reported_failure = parse_failure(line)
                if reported_failure:
                    failure = reported_failure
                    continue
                event = None if line.lstrip().startswith('[') else parse_line(line, progress, structured=structured)
                if event and PREFIX in line:
                    structured = True
                if not event:
                    if line.strip():
                        output_tail.append(line.rstrip())
                    self.store.log(task["id"], line)
                elif PREFIX not in line and time.monotonic() >= next_progress_log:
                    parts = [PHASE_NAMES.get(event['stage'], event['stage'])]
                    if event.get('percent') is not None:
                        parts.append(f"{event['percent']:.1f}%")
                    if event.get('speedText'):
                        parts.append(event['speedText'])
                    if event.get('etaText'):
                        parts.append(f"预计剩余 {event['etaText']}")
                    self.store.log(task['id'], '[进度] ' + '，'.join(parts) + '\n')
                    next_progress_log = time.monotonic() + 15
                if event:
                    if event.get('timing') == 'start':
                        task_event(task["id"], f"开始{PHASE_NAMES.get(event['stage'], event['stage'])}")
                        failure_stage = None
                    elif event.get('timing') == 'finish':
                        outcome = event.get('outcome')
                        label = {'completed': '完成', 'interrupted': '中断', 'failed': '失败'}.get(outcome, '结束')
                        task_event(task["id"], f"{PHASE_NAMES.get(event['stage'], event['stage'])}{label}，"
                                   f"耗时={event.get('elapsedSeconds', '未知')} 秒", "WARN" if outcome == 'failed' else "INFO")
                        if outcome == 'failed' and not failure_stage:
                            failure_stage = event['stage']
                    with self.process_lock:
                        if self.halted(task):
                            break
                        if event.get('timing') == 'finish' and progress and progress.get('stage') != event['stage']:
                            continue
                        # Legacy/native progress lines lack episode context.
                        if progress and payload['mode'] in EPISODE_MODES and not event.get('episodeIndex'):
                            event = {**{key: value for key, value in progress.items()
                                        if key in {'episodeIndex', 'episodeCount', 'episodeTitle', 'episodeSource', 'etaScope'}}, **event}
                        same_stage = progress and progress.get('stage') == event['stage'] and event.get('timing') != 'start'
                        progress = {**progress, **event} if same_stage else event
                        if event.get('timing') == 'finish' and event.get('outcome') == 'completed':
                            progress['percent'] = 100
                        from episode_progress import update_episode_result
                        result = self.store.get(task['id']).get('result')
                        if payload['mode'] in EPISODE_MODES:
                            result = update_episode_result(result, event)
                        status = 'waiting' if event['stage'] == 'waiting_upload_retry' else (
                            'uploading' if event['stage'] in UPLOAD_STAGES else 'processing')
                        self.store.update(task["id"], status=status,
                                          progress=progress, result=result)
                urls = re.findall(r"https://youtu\.be/[A-Za-z0-9_-]+", line)
                if urls:
                    current = self.store.get(task["id"])["result"] or {"videoUrls": []}
                    current["videoUrls"] = list(dict.fromkeys(current.get("videoUrls", []) + urls))
                    self.store.update(task["id"], result=current)
          # Popen closes stdin before waiting, including when a child is
          # blocked on a state check and no longer allowed to proceed.
          code = process.returncode
        finally:
            with self.process_lock:
                if self.process is process:
                    self.process = None
                    if self.job:
                        self.job.close()
                        self.job = None
        if code and not self.halted(task):
            stage = failure_stage or (progress or {}).get('stage', 'preparing')
            exit_code = (failure or {}).get('exitCode', code)
            if not failure or failure['code'] == 'PROCESS_FAILED':
                evidence = failure.get('detail') if failure and 'exitCode' in failure else None
                failure = describe_failure(evidence or failure_evidence('\n'.join(output_tail)), stage, exit_code)
            failure = {**failure, 'stage': failure.get('stage') or stage, 'exitCode': exit_code}
            raise PipelineFailure(failure)

    def shutdown(self):
        self.stop.set()
        with self.process_lock:
            for child, _ in self.children.values():
                child.shutdown()
            self.current_abort.set()
            self._terminate_locked()
        for _, thread in list(self.children.values()):
            thread.join(timeout=2)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    @property
    def store(self):
        return self.server.store

    def send_json(self, value, status=200):
        raw = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(raw)

    def trusted_request(self):
        host = self.headers.get("Host", "")
        addresses = {"127.0.0.1", "localhost", self.server.server_address[0]}
        try:
            addresses.update(socket.gethostbyname_ex(socket.gethostname())[2])
        except OSError:
            pass
        addresses.discard("0.0.0.0")
        allowed = {f"{address}:{self.server.server_port}" for address in addresses}
        if host not in allowed:
            return False
        origin = self.headers.get("Origin")
        return not origin or origin == f"http://{host}"

    def do_GET(self):
        if not self.trusted_request():
            self.send_json({"error": "仅允许本服务同源访问"}, 403)
            return
        path = urlsplit(self.path).path
        if path == "/api/oauth/callback":
            try:
                if self.client_address[0] != "127.0.0.1":
                    raise ValueError("请在服务电脑完成 Google 授权")
                values = parse_qs(urlsplit(self.path).query)
                self.server.authorization.finish(values.get("state", [""])[0], values.get("code", [None])[0], values.get("error", [None])[0])
                message, status = "授权已完成，可关闭此页面并返回 DramaBridge", 200
            except (ValueError, AttributeError):
                message, status = "授权失败，请返回 DramaBridge & YouTube 查看状态并重新授权", 400
            raw = ("<!doctype html><html lang=zh-CN><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
                   "<title>DramaBridge 授权</title><body style='font:16px system-ui;margin:64px auto;padding:24px;max-width:540px'>"
                   "<h1 style='font-size:24px'>DramaBridge</h1><p>" + message + "</p>请返回 DramaBridge</body></html>").encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
            self.end_headers()
            self.wfile.write(raw)
        elif path == "/api/oauth/status":
            self.send_json(self.server.authorization.status())
        elif path == "/api/health":
            self.send_json({"app": "DramaVox", "status": "ok", "taskControls": True, "oauthLogin": True,
                            "serviceControl": True, "accountDeletion": True, "stageTimings": True,
                            "mergePipeline": MERGE_PIPELINE_VERSION,
                            "background": os.environ.get('DRAMAVOX_BACKGROUND') == '1',
                            "backgroundSupervisor": os.environ.get('DRAMAVOX_SUPERVISOR_PID')})
        elif path == "/api/storage":
            self.send_json(self.server.cleanup.scan())
        elif path == "/api/tasks":
            self.send_json({"tasks": self.store.list(), "settings": self.store.settings()})
        elif path == "/api/accounts":
            self.send_json({"accounts": self.store.accounts()})
        elif path.startswith("/api/tasks/"):
            task = self.store.get(path.split("/")[-1])
            if task and task["status"] == "deleted":
                task = None
            self.send_json(task or {"error": "任务不存在"}, 200 if task else 404)
        elif path == "/api/status":
            settings = self.store.settings()
            try:
                remote = Netdisk(settings["netdiskUrl"]).call("/baidu-netdisk/status")
                netdisk = {"connected": True, "detail": remote}
            except Exception as exc:
                netdisk = {"connected": False, "error": str(exc)}
            self.send_json({"netdisk": netdisk, "credentials": credential_path(ROOT, "client_secret.json").exists(),
                            "authorized": any(account['authorized'] for account in self.store.accounts()), "paused": settings["paused"]})
        elif path.startswith("/api/"):
            self.send_json({"error": "接口不存在"}, 404)
        else:
            root = (ROOT / "web" / "dist").resolve()
            from urllib.parse import unquote
            target = (root / unquote(path).lstrip("/")).resolve()
            if not target.is_relative_to(root):
                self.send_json({"error": "无效路径"}, 403)
                return
            if not target.is_file():
                target = root / "index.html"
            if not target.exists():
                self.send_json({"error": "页面尚未构建，请重新解压完整分发包"}, 503)
                return
            import mimetypes
            raw = target.read_bytes()
            self.send_response(200)
            mime = "application/javascript" if target.suffix == ".js" else mimetypes.guess_type(target)[0] or "application/octet-stream"
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-cache" if target.name == "index.html" else "public, max-age=86400")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(raw)

    def do_POST(self):
        if not self.trusted_request():
            self.close_connection = True
            self.send_json({"error": "仅允许本服务同源访问"}, 403)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 65536 or self.headers.get_content_type() != "application/json":
                self.close_connection = True
                raise ValueError("请求必须为 JSON，且大小不能超过 64 KiB")
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError("请求必须为 JSON 对象")
            path = urlsplit(self.path).path
            if path == "/api/storage/cleanup":
                self.send_json(self.server.cleanup.scan(clean=True))
            elif path == "/api/service/stop":
                if self.client_address[0] != "127.0.0.1":
                    self.send_json({"error": "请在服务电脑运行停止脚本"}, 403)
                    return
                controller = getattr(self.server, "worker", None)
                if controller:
                    controller.stop.set()
                    controller.current_abort.set()
                authorization = getattr(self.server, "authorization", None)
                if authorization:
                    authorization.cancel()
                self.send_json({"stopping": True})
                threading.Thread(target=self.server.shutdown, daemon=True).start()
            elif path in {"/api/oauth/start", "/api/oauth/cancel"}:
                controller = getattr(self.server, "worker", None)
                authorization = self.server.authorization
                with controller.process_lock if controller else nullcontext():
                    if path.endswith("cancel"):
                        authorization.cancel()
                        self.send_json(authorization.status())
                        return
                    if controller and controller.busy():
                        self.send_json({"error": "请先暂停正在分离或上传的任务，再更新授权信息"}, 409)
                        return
                    local = self.client_address[0] == "127.0.0.1" and urlsplit("http://" + self.headers.get("Host", "")).hostname in {"127.0.0.1", "localhost"}
                    account_id = body.get('accountId', 'default')
                    self.store.account(account_id)
                    url = authorization.start(manual=not local, account_id=account_id)
                self.send_json({"url": url, "onServer": False, "manual": not local})
            elif path == "/api/oauth/complete":
                self.server.authorization.finish_redirect(body.get("callbackUrl"))
                self.send_json(self.server.authorization.status())
            elif path == "/api/oauth/test":
                if self.server.authorization.pending():
                    self.send_json({"error": "请先完成或取消正在进行的授权，再测试已保存的授权"}, 409)
                    return
                self.send_json(test_authorization(self.store.account_token_path(body.get('accountId', 'default')), self.store.settings()["proxy"]))
            elif path == "/api/accounts":
                self.send_json(self.store.save_account(body.get('name'), upload_method=body.get('uploadMethod', 'api')), 201)
            elif re.fullmatch(r"/api/accounts/(default|[a-f0-9]{32})/delete", path):
                controller = getattr(self.server, 'worker', None)
                authorization = getattr(self.server, 'authorization', None)
                with controller.process_lock if controller else nullcontext():
                    with authorization.lock if authorization else nullcontext():
                        if authorization and authorization.pending():
                            self.send_json({'error': '请先完成或取消正在进行的授权，再删除账号'}, 409)
                            return
                        self.send_json(self.store.delete_account(path.split('/')[-2]))
            elif re.fullmatch(r"/api/accounts/(default|[a-f0-9]{32})", path):
                self.send_json(self.store.save_account(body.get('name'), path.split('/')[-1]))
            elif path == "/api/tasks":
                self.send_json(self.store.create(body), 201)
            elif re.fullmatch(r"/api/tasks/[^/]+/(retry|cancel|pause|resume|delete)", path):
                _, _, _, task_id, action = path.split("/")
                controller = getattr(self.server, "worker", None)
                self.send_json((controller or Worker(self.store)).control(task_id, action))
            elif path == "/api/settings":
                values = {}
                if "netdiskUrl" in body:
                    values["netdiskUrl"] = validate_url(str(body["netdiskUrl"]), local=True)
                if "proxy" in body:
                    proxy = str(body["proxy"]).strip()
                    values["proxy"] = validate_url(proxy) if proxy else ""
                if "paused" in body:
                    if not isinstance(body["paused"], bool):
                        raise ValueError("无效的暂停状态")
                    values["paused"] = body["paused"]
                saved = self.store.save_settings(values)
                controller = getattr(self.server, "worker", None)
                if controller and "paused" in values:
                    if values["paused"]:
                        paused_ids = list(saved.get('queuePausedTasks', []))
                        for task_id in controller.active_ids():
                            try:
                                controller.control(task_id, 'pause')
                                paused_ids.append(task_id)
                            except (ValueError, KeyError):
                                pass
                        saved = self.store.save_settings({'queuePausedTasks': paused_ids})
                    else:
                        for task_id in saved.get('queuePausedTasks', []) + ([saved['queuePausedTask']] if saved.get('queuePausedTask') else []):
                            try:
                                controller.control(task_id, 'resume')
                            except (ValueError, KeyError):
                                pass
                        saved = self.store.save_settings({'queuePausedTask': None, 'queuePausedTasks': []})
                self.send_json(saved)
            elif path == "/api/netdisk/start":
                self.send_json(Netdisk(self.store.settings()["netdiskUrl"]).call("/baidu-netdisk/start", {}))
            else:
                self.send_json({"error": "接口不存在"}, 404)
        except KeyError as exc:
            self.send_json({"error": str(exc)}, 404)
        except (ValueError, TypeError) as exc:
            self.send_json({"error": str(exc)}, 400)
        except sqlite3.OperationalError as exc:
            print(f'本机任务数据库操作失败：{urlsplit(self.path).path}：{exc}', file=sys.stderr, flush=True)
            self.send_json({"error": f'本机任务数据库暂时不可用：{exc}。请查看实时日志，等待当前数据库操作结束后重试。'}, 503)
        except Exception as exc:
            self.send_json({"error": str(exc)}, 502)


class InstanceLock:
    """OS releases this lock after a crash; alternate ports cannot run a second worker."""
    def __init__(self, path):
        self.file = open(path, "a+b")
        if self.file.tell() == 0:
            self.file.write(b"0")
            self.file.flush()
        self.file.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(self.file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            self.file.close()
            print("DramaVox Web 已在运行，请打开现有服务", flush=True)
            raise SystemExit(2)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8008)
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    store = Store(ROOT / "data")
    lock = InstanceLock(store.directory / "worker.lock")
    prepare_layout(ROOT)
    try:
        server = ThreadingHTTPServer((args.host, args.port), Handler)
    except OSError as exc:
        print(f"端口 {args.port} 无法使用：{exc}", flush=True)
        raise SystemExit(2)
    server.daemon_threads = True
    server.store = store
    worker = Worker(store)
    server.worker = worker
    server.cleanup = TaskWorkspaces(store, ROOT)
    cleanup_thread = threading.Thread(target=server.cleanup.loop, daemon=True)
    cleanup_thread.start()
    server.authorization = Authorization(ROOT, args.port, save_authorization, lambda: store.settings()["proxy"],
                                         account_saver=lambda account_id, content: save_authorization(
                                             'token', content, store.account_token_path(account_id)))
    worker.authorization = server.authorization
    thread = threading.Thread(target=worker.loop, daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{args.port}"
    mode_hint = ('后台运行中；使用 start.bat stop 停止服务' if os.environ.get('DRAMAVOX_BACKGROUND') == '1'
                 else '保持窗口开启；Ctrl+C 停止服务')
    print(f"DramaVox Web: {url}\n{mode_hint}", flush=True)
    if not args.no_browser:
        import webbrowser
        webbrowser.open(url)
    try:
        server.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        print("正在停止服务，队列将在下次启动时恢复…", flush=True)
    finally:
        server.cleanup.stop.set()
        cleanup_thread.join(timeout=20)
        worker.shutdown()
        thread.join(timeout=20)
        server.server_close()
        lock.file.close()


if __name__ == "__main__":
    main()
