"""Actionable pipeline failures shared by the CLI and queue worker."""
import json
import re

PREFIX = 'DRAMAVOX_FAILURE '
AUTO_RETRY_DELAYS = (10,) * 5
NETWORK_STAGES = {'authorizing', 'downloading', 'waiting_download', 'uploading', 'loading_model'}
TRANSIENT_HTTP = re.compile(r'\bhttp(?:error)?[ :]+(?:408|429|500|502|503|504)\b', re.I)
NETWORK_SIGNALS = (
    'connectionerror', 'connection reset', 'connection refused', 'connection aborted', 'connection timed out',
    'connectionreseterror', 'connectionrefusederror', 'connectionabortederror', 'remotedisconnected',
    'proxyerror', 'sslerror', 'ssleoferror', 'urlerror:', 'getaddrinfo failed', 'temporary failure in name resolution',
    'servernotfounderror', 'network is unreachable', 'econnreset', 'econnrefused', 'etimedout',
    'networkerror', 'network error', 'failed to fetch', 'fetch failed', 'socket hang up', 'connection lost',
    'net::err_connection_', 'net::err_internet_disconnected', 'net::err_name_not_resolved',
    'net::err_network_changed', 'net::err_timed_out', 'net::err_proxy_connection_failed', 'net::err_tunnel_connection_failed',
    '网络连接错误', '网络连接失败', '网络连接中断', '网络异常', '网络中断', '网络错误', '网络不稳定', '网络请求失败', '网络加载失败',
    '连接超时', '无法连接 google', '令牌服务暂时不可用', '授权校验服务暂时不可用', 'connecttimeout', 'readtimeout',
)


def can_retry_task(failure, upload_method):
    """Only replay known transient failures at a recoverable network boundary."""
    code = failure['code']
    stage = failure.get('stage')
    detail = failure.get('detail', '')
    if stage not in NETWORK_STAGES or 'certificate_verify_failed' in detail.lower():
        return False
    if stage == 'uploading' and upload_method == 'browser':
        # The desktop upload host alone knows whether Studio may have received a file.
        return code == 'BROWSER_NETWORK_ERROR'
    if code in {'NETWORK_ERROR', 'UPLOAD_SESSION_UNAVAILABLE', 'SERVICE_UNAVAILABLE'}:
        return True
    if stage in {'downloading', 'waiting_download'}:
        if code in {'NETDISK_BRIDGE_TIMEOUT', 'NETDISK_PAGE_UNCONFIRMED', 'NETDISK_INTERRUPTED', 'OPERATION_TIMEOUT'}:
            return True
        if code == 'NETDISK_CONNECTION_ERROR':
            return not re.search(r'UNSUPPORTED|INVALID|CHECKSUM|CACHE_|不支持|配置错误', detail, re.I)
        if code == 'NETDISK_DOWNLOAD_FAILED':
            return bool(TRANSIENT_HTTP.search(detail)) or any(signal in detail.lower() for signal in NETWORK_SIGNALS)
    if code == 'OPERATION_TIMEOUT':
        return bool(re.search(r'page\.goto:|TimeoutError:|read timed out|connect timed out', detail, re.I))
    return code == 'PROCESS_FAILED' and bool(TRANSIENT_HTTP.search(detail))


def failure_evidence(message):
    """Use the terminal exception, never an earlier warning or recovered attempt."""
    text = str(message).rsplit('开始 / 恢复任务', 1)[-1].strip()
    if 'Traceback (most recent call last):' in text:
        trace = text.rsplit('Traceback (most recent call last):', 1)[-1]
        lines = trace.splitlines()
        for index, line in enumerate(lines):
            if line and not line[0].isspace():
                return '\n'.join(lines[index:]).strip()
    lines = [line for line in text.splitlines() if line.strip()
             and not re.match(r'\s*at\s+.*:\d+:\d+\)?\s*$', line)
             and not line.startswith(('DRAMAVOX_EVENT ', '[开始]', '[完成]', '[失败]', '[进度]', '[媒体工具]'))]
    return lines[-1].strip() if lines else ''


def redact_log(value):
    text = str(value)
    text = re.sub(r'(?i)(Bearer\s+)\S+', r'\1[已隐藏]', text)
    text = re.sub(r'''(?i)(["']?(?:access_token|refresh_token|client_secret|authorization|password|token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}\]]+)''',
                  r'\1[已隐藏]', text)
    text = re.sub(r'(https?://[^\s?]+)\?[^\s]+', r'\1?[已隐藏]', text)
    text = re.sub(r'(https?://)[^\s/@]+:[^\s/@]+@', r'\1[已隐藏]@', text)
    return text


def safe_detail(value):
    return redact_log(value)[-2000:].strip()


def describe_failure(message, stage=None, exit_code=None):
    text = f'{type(message).__name__}: {message}' if isinstance(message, BaseException) else str(message)
    stderr = getattr(message, 'stderr', None)
    if stderr:
        stderr = stderr.decode('utf-8', errors='replace') if isinstance(stderr, bytes) else str(stderr)
        text += '\n' + stderr[-4000:]
    lower = text.lower()
    if stage in {'downloading', 'waiting_download'} and '桌面桥接请求超时' in text:
        lower = '[netdisk_bridge_timeout] ' + lower
    # Older workers emitted raw subprocess timeouts without a media marker.
    if re.search(r"command\s+.*?['\"/\\]ffprobe(?:\.exe)?['\"].*?timed out", lower):
        lower = '[media_probe_timeout] ' + lower
    elif re.search(r"command\s+.*?['\"/\\]ffmpeg(?:\.exe)?['\"].*?timed out", lower):
        lower = '[media_process_timeout] ' + lower
    rules = [
        ('NVIDIA_ACCELERATION_UNAVAILABLE', ('[nvidia_acceleration_unavailable]',),
         'NVIDIA 人声分离加速不可用', '检测到 NVIDIA 显卡，但当前环境无法使用 GPU，已停止人声分离。',
         '检查 NVIDIA 驱动，停止服务后在 YouTube 配置管理中重新安装依赖，检查环境确认显示 GPU 后重试。'),
        ('DEMUCS_FAST_FAIL', ('[demucs_fast_fail]',),
         '人声分离进程异常退出', 'Windows 快速失败（0xC0000409）。具体故障模块尚未确认。',
         '复制任务诊断信息，并按失败时间和进程 PID 核对 Windows 事件查看器中的应用程序错误。'),
        ('TASK_STATE_BUSY', ('[task_state_busy]', '无法确认任务状态，已停止上传：database is locked'),
         '任务数据库持续占用', '多次读取后仍无法确认任务是否已暂停，已停止后续操作。',
         '等待数据库恢复后重试原任务。若已开始上传，请先核对频道中是否已有该视频。'),
        ('MEDIA_PROCESS_TIMEOUT', ('[media_process_timeout]',),
         '本地视频处理超时', '媒体工具长时间未报告进展，具体原因尚未确认。',
         '检查素材盘是否繁忙及系统资源占用，确认原始错误中的处理步骤后重试。'),
        ('MEDIA_PROBE_TIMEOUT', ('[media_probe_timeout]',),
         '本地视频检查超时', '读取本地视频超过等待上限，可能与视频体积或磁盘速度有关。',
         '检查素材盘是否繁忙、视频是否已下载完整，减少同时处理的任务后重试；无需因此重新授权 Google。'),
        ('MEDIA_INPUT_CHANGED', ('[media_input_changed]',),
         '视频文件尚未稳定', '校验期间视频仍在写入、被替换或已删除，无法确认成片完整性。',
         '等待下载或文件复制完成，避免其他程序修改任务视频，然后重试。'),
        ('BROWSER_UPLOAD_UNCONFIRMED', ('网页上传结果待核对', '未能识别新视频编号', '浏览器上传超时'),
         '网页上传结果待核对', '上传页面未返回可确认的保存结果，视频可能已生成草稿或已保存。',
         '到所选频道的 YouTube Studio 核对视频；已识别的视频会阻止重复上传，请保留任务和错误详情。'),
        ('BROWSER_NETWORK_ERROR', ('[browser_network_error]',),
         '上传页面连接中断', '打开 YouTube Studio 时网络请求未完成。', '检查网络和代理设置后重试。'),
        ('NETDISK_CLOUD_FULL', ('baidu_netdisk_cloud_full', '百度网盘云端空间不足', '百度网盘空间不足', '百度网盘已满'),
         '百度网盘云端空间不足', '百度网盘没有足够的云端空间保存或转存素材。', '清理百度网盘空间或扩容后重试；清理本地磁盘无法解决云端空间不足。'),
        ('MATERIAL_DISK_FULL', ('baidu_netdisk_disk_full', '本地素材盘空间不足'),
         '本地素材盘空间不足', '素材目录所在的本地磁盘没有足够空间继续下载。', '释放本地素材盘空间或在全局配置中更换素材目录后重试。'),
        ('NETDISK_VERIFICATION_REQUIRED', ('[baidu_netdisk_risk_control]', '[baidu_netdisk_identity_verification]'),
         '百度网盘要求验证', '网盘要求用户确认身份或操作过于频繁，已停止自动重试。', '请在网盘客户端完成验证后手动重试。'),
        ('NETDISK_ARCHIVE_PASSWORD', ('压缩包需要独立的解压密码',),
         '网盘压缩包需要解压密码', '压缩包有独立密码，分享链接提取码不能代替解压密码。',
         '请使用已解压的素材目录或无密码压缩包。'),
        ('LOCAL_ARCHIVE_FAILED', ('本地解压失败：',),
         '本地压缩包解压失败', '原包已下载，本机解压或视频集数校验未通过。',
         '核对原始错误中的集号、磁盘空间和压缩包完整性。加密或分卷素材请改用已解压目录。'),
        ('NETDISK_ARCHIVE_FAILED', ('网盘解压失败：',),
         '百度网盘云解压失败', '百度网盘未完成压缩包解压，尚未进入本地视频处理。',
         '用同一网盘账号手动解压该文件，查看网盘提示。若仍失败，请改用已解压的素材目录。'),
        ('NETDISK_TRANSFER_EXHAUSTED', ('保存分享到网盘失败：已自动重试5次',),
         '网盘转存重试已用完', '网盘已经重试 5 次，仍未在目标目录找到素材。', '检查网盘转存结果和目录后手动重试。'),
        ('NETDISK_DOWNLOAD_FAILED', ('[download-task-failed]', '[poster-download-stopped]'),
         '百度网盘下载失败', '百度网盘客户端报告下载失败或已停止，具体状态保留在错误详情中。', '在百度网盘客户端核对失败任务的错误原因，处理后重试。'),
        ('NETDISK_TASK_MISSING', ('[download-task-missing]',),
         '网盘未找到活动下载', '客户端没有对应的活动下载，本地素材仍不完整，自动恢复后仍未成功。', '检查百度网盘登录、下载目录和客户端提示后重试原任务。'),
        ('NETDISK_RESULT_MISSING', ('[download-result-missing]',),
         '下载后的素材不完整', '网盘报告已完成，但本地文件缺失或数量不足。', '检查素材保存目录、磁盘容量和清理任务后重试。'),
        ('NETDISK_NO_PROGRESS', ('[netdisk_no_progress]',),
         '网盘下载进度长时间未变化', '连续 5 分钟未收到新进度，已保留原下载编号。', '请核对网盘传输列表、登录状态和下载目录后重试原任务，避免重复下载。'),
        ('NETDISK_STATUS_UNAVAILABLE', ('[download-task-status-unavailable]',),
         '暂时读不到网盘下载进度', '网盘客户端可以独立下载文件。应用已保留原下载，文件可能仍在传输。',
         '先在百度网盘的传输列表核对进度。连接恢复后，重试原任务即可。'),
        ('UPLOAD_DAILY_QUOTA_EXCEEDED', ('video uploads per day',),
         'YouTube 今日上传额度已用完',
         '当前 Google API 项目的每日视频上传额度已耗尽。使用同一项目的多个频道共用这份额度。',
         '请暂停重试，等每日额度恢复后继续。额度按美国太平洋时间午夜重置（北京时间夏令时15:00、冬令时16:00）。可在 Google Cloud 控制台查看 Video Uploads per day 配额；长期不足时申请提高配额。重新登录或换用同一项目下的频道无法恢复额度。'),
        ('NETDISK_PAGE_UNCONFIRMED', ('尚未确认链接失效', '提取接口尚未确认', '没有进入分享文件列表'),
         '百度网盘分享页尚未就绪', '客户端未能完成分享页加载或提取，当前结果不能证明分享已过期。', '检查百度网盘客户端连接和登录状态后重试。'),
        ('NETDISK_SHARE_UNAVAILABLE', ('分享链接不可用：',),
         '百度网盘分享页报告不可用', '重新加载后的分享页仍显示访问错误。', '在百度网盘客户端打开原链接，核对提取码和分享状态后重试。'),
        ('NETDISK_LOGIN_REQUIRED', ('百度网盘账号登录已过期', '百度网盘客户端重新登录'),
         '百度网盘需要重新登录', '客户端当前登录状态不可用。', '在百度网盘客户端重新登录后重试下载。'),
        ('NETDISK_BRIDGE_TIMEOUT', ('[netdisk_bridge_timeout]',),
         '本机网盘响应超时', '网盘可能仍在下载。重试时会先核对已有的下载进度。',
         '确认百度网盘客户端已连接后，重试原任务即可，无需新建任务。'),
        ('NETDISK_INTERRUPTED', ('[download_interrupted]', 'service_stopped', 'task_stopping', '任务正在结束旧操作'),
         '网盘下载服务暂时中断', '原下载任务已保留。', '确认网盘服务已启动后重试。'),
        ('NETDISK_CONNECTION_ERROR', ('百度网盘 cdp', '百度网盘调试端口', 'baidu_cdp_', 'cdp websocket 连接', 'cdp 页面已关闭'),
         '百度网盘客户端连接失败', '无法连接客户端或客户端自动化组件尚未就绪。', '在百度网盘连接管理中重新连接客户端后重试。'),
        ('AUTH_CLIENT_INVALID', ('invalid_client', 'unauthorized_client', '客户端凭据被拒绝'),
         'Google 客户端凭据无效', 'Google 拒绝了当前客户端凭据。', '检查配置中的 Google 客户端凭据，再到账号管理更新授权。'),
        ('AUTH_INVALID', ('invalid_grant', 'token 已失效', '授权缺失或已失效', '授权已失效', '尚未保存授权', '授权文件格式无效', 'google 未接受当前令牌', '令牌已过期或客户端不匹配'),
         '账号授权已失效', '当前账号授权无法刷新，或授权文件缺失、无效。', '到账号管理更新该账号的授权，测试通过后重试。'),
        ('QUOTA_EXCEEDED', ('quotaexceeded', 'dailylimitexceeded', 'uploadlimitexceeded', '配额已用完'),
         'YouTube 上传额度不足', 'Google 拒绝了本次上传，当前项目或频道已达到限额。', '检查 YouTube API 配额及频道上传限制，额度恢复后再重试。'),
        ('PERMISSION_DENIED', ('insufficientpermissions', 'insufficient authentication scopes', '缺少 youtube 上传权限', 'accessnotconfigured'),
         'YouTube 上传权限不足', '当前授权没有上传权限，或项目未启用 YouTube API。', '检查项目是否启用 YouTube Data API，并重新授权上传权限。'),
        ('DISK_FULL', ('no space left', 'disk full', '磁盘空间不足', 'not enough space', 'enospc'),
         '本地磁盘空间不足', '无法继续保存下载素材或处理文件。', '释放素材目录或运行数据目录所在本地磁盘的空间后重试。'),
        ('OUT_OF_MEMORY', ('out of memory', 'memoryerror', 'bad_alloc', '内存不足'),
         '可用内存不足', '视频处理无法分配足够的内存。', '关闭占用内存较多的程序，减少同时运行的任务后重试。'),
        ('BROWSER_FORM_ERROR', ('locator.click:', 'locator.fill:', 'locator.waitfor:', 'page.waitforfunction:', 'youtube 未进入视频详情', '等待 youtube 视频选择入口超时'),
         'YouTube 页面操作未完成', '上传表单中的控件未就绪、被弹窗遮挡或页面结构发生变化。', '查看保留的 Studio 页面并处理提示；若已生成视频草稿，请先核对草稿，避免重复上传。'),
        ('FILE_NOT_FOUND', ('filenotfounderror', 'no such file or directory', '系统找不到指定的文件'),
         '所需文件或程序未找到', '当前步骤引用的文件或程序不存在，具体路径见原始错误。', '核对素材路径和运行环境，恢复缺失文件或程序后重试。'),
        ('FILE_ACCESS_DENIED', ('permissionerror', 'permission denied', '拒绝访问'),
         '文件或目录无法访问', '系统拒绝了当前文件操作，具体路径见原始错误。', '检查目录权限和文件占用情况后重试。'),
        ('DEPENDENCY_MISSING', ('no module named', 'modulenotfounderror', '未找到 ffmpeg', '未找到 ffprobe'),
         '处理环境缺少依赖', '所需的 Python 模块或媒体工具不可用。', '到配置管理检查并准备运行环境，完成后重试。'),
        ('MERGE_TIMESTAMP_CONFLICT', ('拼接时间戳冲突', 'non-monotonic dts', 'non-monotonous dts'),
         '视频拼接时间戳冲突', '相邻片段的解码时间重叠，无法按顺序写入成片。', '保留原素材。请提供任务目录中的 merge_plan.json 和 concat.ffmpeg.log 用于排查。'),
        ('MERGE_FAILED', ('视频拼接失败', '合并成片校验失败', '拼接或成片校验失败'),
         '视频合并未通过', '拼接或成片校验未完成，暂时无法确定原素材是否损坏。', '请查看合并日志与逐集计划，核对失败步骤。'),
        ('MEDIA_INVALID', ('invalid data found', '解码校验失败', '视频缺少画面或音轨', '无法读取该格式', '自动修复素材失败', '自动修复及重新合并后', '最终重混视频自动修复'),
         '视频素材或成片校验失败', '素材无法正常解码，或自动修复后的成片仍未通过校验。', '查看任务工作目录中的修复报告和完整日志；缺失或严重损坏的素材需重新下载后重试。'),
        ('UPLOAD_SESSION_INVALID', ('上传会话已失效', '无法安全恢复上传', '上传会话无法恢复'),
         '上传会话无法恢复', '原上传会话已失效、未完整保存，或待上传文件已变化，无法安全续传。', '先到该账号的 YouTube Studio 核对视频是否已上传，再处理原上传会话，避免重复上传。'),
        ('NETWORK_ERROR', NETWORK_SIGNALS,
         '网络请求未完成', '请求发生连接或传输错误，具体服务及原因以原始错误为准。', '查看原始错误中的服务地址，检查对应服务的网络和代理设置后重试。'),
        ('OPERATION_TIMEOUT', ('timed out', 'timeout', '超时'),
         '操作等待超时', '当前步骤未在等待上限内完成；仅凭超时无法确认是网络、素材还是处理速度问题。',
         '查看失败步骤与原始错误，确认对应程序或服务是否正常，再重试。'),
    ]
    for code, needles, title, reason, action in rules:
        if (code == 'AUTH_INVALID' and 'invalid_grant' not in lower
                and re.search(r'(?:不能证明|无法确认|不能确认|不代表).{0,12}授权已失效', lower)):
            continue
        if any(needle.lower() in lower for needle in needles):
            break
    else:
        code = 'PROCESS_FAILED'
        title = {'authorizing': '账号连接失败', 'uploading': '视频上传失败', 'thumbnail': '封面设置失败',
                 'separating': '人声分离失败', 'loading_model': '模型加载失败', 'merging': '视频合并失败',
                 'validating': '视频校验失败', 'remuxing': '视频合成失败', 'probing': '视频分析未完成',
                 'checking_timestamps': '视频时间轴检查未完成', 'normalizing': '视频片段处理未完成',
                 'checking_segments': '片段复核未完成', 'aligning_audio': '音轨对齐未完成',
                 'validating_output': '最终成片校验未完成',
                 'extracting': '音轨提取未完成', 'compressing': '视频压缩未完成', 'muting': '移除音轨未完成'}.get(stage, '处理程序异常退出')
        reason = '处理程序未正常完成，暂时无法确定具体原因。'
        action = '根据错误详情检查运行环境；若仍失败，请提供任务编号和错误详情。'
        if stage in NETWORK_STAGES and TRANSIENT_HTTP.search(text):
            code, title = 'SERVICE_UNAVAILABLE', '服务暂时不可用'
            reason, action = '服务返回超时、限流或临时错误。', '稍后重试，若持续失败请检查服务状态。'
    if code == 'AUTH_INVALID' and 'invalid_grant' in lower:
        reason = 'Google 已拒绝刷新该账号的授权，授权可能已过期或被撤销。'
    result = dict(code=code, title=title, reason=reason, action=action, detail=safe_detail(text))
    if stage:
        result['stage'] = stage
    if exit_code is not None:
        result['exitCode'] = exit_code
    return result


class PipelineFailure(RuntimeError):
    def __init__(self, failure):
        self.failure = failure
        super().__init__(failure['title'])


def parse_failure(line):
    if not line.startswith(PREFIX):
        return None
    try:
        value = json.loads(line[len(PREFIX):])
        if not isinstance(value, dict) or any(not isinstance(value.get(k), str) or not value[k]
                                              for k in ('code', 'title', 'reason', 'action')):
            return None
        failure = {k: safe_detail(value[k]) for k in ('code', 'title', 'reason', 'action', 'detail') if k in value}
        if type(value.get('exitCode')) is int:
            failure['exitCode'] = value['exitCode']
        return failure
    except (ValueError, TypeError):
        return None


def emit_failure(error):
    failure = error.failure if isinstance(error, PipelineFailure) else describe_failure(error)
    print(PREFIX + json.dumps(failure, ensure_ascii=False), flush=True)
