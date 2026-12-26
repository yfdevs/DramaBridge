type Entry = Record<string, any>;

/** Serialized into the authenticated share page. No module-scope dependencies. */
export async function transferNormalizedEpisodeVideos(o: {
  bundleMode?: boolean;
  bundleCovers?: { directory: string; files: Entry[] };
  versionTitle?: string; recreation?: boolean; parentDirectoryName?: string; title: string; episodeCount: number; roots: Entry[]; sharePassword?: string;
  listShare: (path: string) => Promise<Entry[]>;
  listOwn: (path: string, refresh?: boolean) => Promise<Entry[]>;
  createDirectory: (parent: string, name: string) => Promise<Entry>;
  transferOne: (source: Entry, dest: string, materialKind?: "video" | "cover") => Promise<{ item: Entry; transferred: boolean }>;
  batchTransferUrl?: string;
  request: (url: string, init: unknown) => Promise<Entry>; token: string;
  identical: (a: Entry, b: Entry) => boolean;
  normalizeChecksum: (value: unknown) => string | undefined;
  compare: (a: any, b: any) => number;
  subtitlePreference: (path: string) => number;
  collapseAliases: (files: any[]) => { files: any[] };
  episodeIndex: (name: string) => number | undefined;
}) {
  if (o.bundleMode && (!o.recreation || o.sharePassword)) throw new Error('视频预转存不能创建分享');
  const name = (e: Entry) => String(e.server_filename || e.filename || e.path?.split('/').pop() || '');
  const isDir = (e: Entry) => Number(e.isdir ?? e.is_dir ?? 0) === 1;
  const id = (e: Entry) => String(e.fs_id || e.fsid || e.id || '');
  const coverChecksum = (entry: Entry) => o.normalizeChecksum(entry.md5) || o.normalizeChecksum(entry.server_md5);
  const sameCover = (source: Entry, target: Entry) => !isDir(source) && !isDir(target)
    && Boolean(coverChecksum(source)) && coverChecksum(source) === coverChecksum(target)
    && Number(source.size) > 0 && Number(source.size) === Number(target.size);

  const total = o.recreation ? Math.ceil(o.episodeCount * 0.6) : o.episodeCount;
  const progress = (completed: number, stage: string) => console.log('[baidu-video-progress] ' + JSON.stringify({ completed, total, stage }));
  progress(0, '扫描视频');
  const queue = [{ path: '/', entries: o.roots, depth: 0 }];
  const visited = new Set<string>();
  const candidates: any[] = [];
  const diagnostics: { path: string; count: number; missing: number[]; duplicates: number[]; unknown: string[] }[] = [];
  const covers: Entry[] = [];
  while (queue.length) {
    const current = queue.shift()!;
    if (visited.has(current.path)) continue;
    visited.add(current.path);
    if (visited.size > 300 || current.depth > 10) throw new Error('分享目录过深或过多，已停止转存');
    if (o.recreation) covers.push(...current.entries.filter(e => !isDir(e) && /\.(png|jpg|jpeg|webp)$/i.test(name(e)) && /封面|海报|poster|cover/i.test(current.path + "/" + name(e))));
    const videos = current.entries.filter(e => !isDir(e) && /\.(mp4|mov)$/i.test(name(e)));
    // Recreation needs only the leading 60%; later missing or duplicate episodes
    // must not invalidate the files that will actually be transferred.
    const indexed = videos.map(e => ({ ...e, index: o.episodeIndex(name(e)) ?? 0, name: name(e),
      path: String(e.path), fsId: id(e), contentHash: e.md5 || e.server_md5 }));
    const files = o.collapseAliases(o.recreation
      ? indexed.filter(e => e.index >= 1 && e.index <= total) : indexed).files;
    const ordered = files.sort((a, b) => a.index - b.index);
    const valid = ordered.length === total && ordered.every((e, i) => e.index === i + 1);
    if (videos.length) {
      const counts = new Map<number, number>();
      for (const file of files) counts.set(file.index, (counts.get(file.index) || 0) + 1);
      diagnostics.push({ path: current.path, count: videos.length,
        missing: Array.from({ length: total }, (_, i) => i + 1).filter(index => !counts.has(index)),
        duplicates: [...counts].filter(([index, count]) => index > 0 && count > 1).map(([index]) => index),
        unknown: indexed.filter(file => !file.index).map(file => file.name) });
    }
    if (valid) candidates.push({ path: current.path, files: ordered, validEpisodeSequence: true,
      materialDirectory: /权属|版权|工程|素材|花絮|预告/.test(current.path),
      subtitlePreference: o.subtitlePreference(current.path), preferredEpisodeDirectory: /视频|成片|正片/.test(current.path),
      uniqueEpisodeCount: files.length, recognizedVideoCount: files.length,
      mp4Count: files.filter(e => /\.mp4$/i.test(e.name)).length, depth: current.depth });
    for (const entry of current.entries.filter(isDir)) queue.push({ path: String(entry.path),
      entries: await o.listShare(String(entry.path)), depth: current.depth + 1 });
  }
  // Subtitle choice takes priority among sets covering the required episodes, even if a
  // publisher nests its subtitled version deeper than its clean version.
  candidates.sort((a, b) => b.subtitlePreference - a.subtitlePreference || o.compare(a, b));
  const selected = candidates[0];
  if (!selected) {
    const summarize = (values: (string | number)[]) => values.slice(0, 12).join('、')
      + (values.length > 12 ? `等共${values.length}项` : '') || '无';
    const details = diagnostics.sort((a, b) => a.missing.length - b.missing.length || b.count - a.count)
      .slice(0, 5).map(d => `目录=${d.path}；视频=${d.count}；缺失集号=${summarize(d.missing)}`
        + `；重复集号=${summarize(d.duplicates)}；未识别文件名=${summarize(d.unknown)}`).join('\n');
    throw new Error((o.recreation
      ? `未找到前 ${total} 集完整且集号唯一的视频目录（全剧 ${o.episodeCount} 集，二创仅需前 60%），未转存任何文件`
      : `未找到完整且集号唯一的 ${o.episodeCount} 集视频目录，未转存任何文件`)
      + `；模式=${o.recreation ? '二创60%' : '全集'}；已扫描目录=${visited.size}\n`
      + (details || '未发现 MP4/MOV 视频文件'));
  }
  // Only accept the verified cover cache belonging to this drama. Never copy
  // arbitrary account files into a public share.
  let bundleImages: Entry[] = [];
  if (o.bundleCovers) {
    const cachePrefix = '/快手_二创集合/' + o.title + '/封面缓存-';
    const directory = o.bundleCovers.directory;
    if (!o.recreation || o.parentDirectoryName !== '快手_二创集合'
      || !directory.startsWith(cachePrefix) || !/^[a-f0-9]{16}-60%\/封面$/.test(directory.slice(cachePrefix.length))
      || !o.bundleCovers.files.length) throw new Error('二创封面缓存目录无效');
    bundleImages = await o.listOwn(directory, true);
    const expectedByName = new Map(o.bundleCovers.files.map(file => [name(file), file]));
    const issues: string[] = [];
    if (expectedByName.size !== o.bundleCovers.files.length) issues.push('上传回执存在重复文件名');
    const actualNames = new Set(bundleImages.map(name));
    const missing = [...expectedByName.keys()].filter(value => !actualNames.has(value));
    if (missing.length) issues.push('缺少封面：' + missing.slice(0, 5).join('、'));
    for (const image of bundleImages) {
      const expected = expectedByName.get(name(image));
      if (!expected) { issues.push('多余文件：' + name(image)); continue; }
      if (isDir(image) || !/\.(png|jpg|jpeg|webp|bmp)$/i.test(name(image))
        || /[\\/]/.test(name(image)) || String(image.path) !== directory + '/' + name(image)) {
        issues.push('文件路径或类型不符：' + name(image)); continue;
      }
      if (!id(expected) || id(expected) !== id(image)) issues.push('文件 ID 变化：' + name(image));
      else if (Number(expected.size) !== Number(image.size)) issues.push('文件大小变化：' + name(image));
      else if (!coverChecksum(expected) || !coverChecksum(image)) issues.push('无法读取文件校验值：' + name(image));
      else if (!sameCover(expected, image)) issues.push('文件内容变化：' + name(image));
    }
    if (bundleImages.length !== expectedByName.size && !issues.length) issues.push('目录返回了重复文件');
    if (issues.length) throw new Error('封面核验未通过，未创建分享：' + issues.slice(0, 5).join('；')
      + '。重试将核验并复用已转存视频');
  }
  const videoFolderName = (o.bundleMode || o.bundleCovers) ? '成片' : '成片60%';
  // Cloud renaming cannot transcode containers. Preserve the verified source
  // extension, including MOV, through preparation, sharing and retry matching.
  const videoName = (file: Entry) => {
    const extension = String(file.name).match(/\.(mp4|mov)$/i)?.[0].toLowerCase();
    if (!extension) throw new Error('选中的视频格式不受支持：' + file.name);
    return (o.bundleMode || o.bundleCovers) ? `${file.index}${extension}` : `${o.versionTitle || o.title}-第${file.index}集${extension}`;
  };
  // Baidu's multi-select save accepts one fsidlist. Reconcile even a lost
  // response by content, and never replay an already visible file.
  const saveGroup = async (destination: string, files: Entry[]) => {
    const saved = new Map<string, Entry>();
    if (!o.batchTransferUrl || !files.length) return saved;
    if (new Set(files.map(name)).size !== files.length) throw new Error('同一批素材有重名文件，已停止转存');
    let missing = files;
    const reconcile = async () => {
      const listed = new Map((await o.listOwn(destination, true)).map(item => [name(item), item]));
      missing = files.filter(file => {
        const item = listed.get(name(file));
        if (!item) {
          if (saved.has(name(file))) throw new Error('已核验的网盘文件消失，停止重复转存：' + name(file));
          return true;
        }
        if (!o.identical(file, item)) throw new Error('目标文件内容冲突：' + destination + '/' + name(file));
        saved.set(name(file), item);
        return false;
      });
    };
    await reconcile();
    const maxRetries = 10;
    for (let attempt = 0; missing.length && attempt <= maxRetries; attempt++) {
      if (attempt) console.log(`[baidu-transfer] 第${attempt}/${maxRetries}次重试，仅补转${missing.length}个缺失文件`);
      const ids = missing.map(id);
      if (ids.some(value => !value) || new Set(ids).size !== ids.length) throw new Error('素材文件 ID 缺失或重复，已停止转存');
      let code: number;
      let unavailable = false;
      try {
        const response = await o.request(o.batchTransferUrl, { method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' },
          body: new URLSearchParams({ fsidlist: JSON.stringify(ids), path: destination }) });
        code = Number(response.errno ?? response.error_code ?? -1);
        if (code === -6) throw new Error('百度网盘登录已过期，请在客户端重新登录');
        if (![0, 2, 4, 1504].includes(code)) throw new Error('百度网盘批量转存失败，errno=' + code + '；' + (response.show_msg || response.errmsg || '请检查分享和网盘容量'));
      } catch (error) {
        const detail = String(error);
        if (/BAIDU_NETDISK_(?:RISK|IDENTITY)/.test(detail)
          || !/HTTP (?:404|408|5\d\d)|接口请求超时|网络请求失败|Failed to fetch|NetworkError/i.test(detail)) throw error;
        unavailable = /HTTP 404.*\/share\/transfer/.test(detail);
        code = 4;
      }
      // A successful asynchronous task may still be running. Never resubmit it.
      const polls = code === 0 ? 35 : code === 2 ? 3 : 10;
      for (let i = 0; i < polls && missing.length; i++) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        await reconcile();
      }
      if (!missing.length || code === 2) break; // Existing duplicates use transferOne's verified reuse path.
      if (code === 0 || attempt === maxRetries) {
        const target = destination + '/' + name(missing[0]!);
        if (unavailable) throw new Error('[BAIDU_TRANSFER_UNAVAILABLE] 百度网盘转存接口 /share/transfer 返回 HTTP 404，回查仍缺少：' + target);
        throw new Error('百度网盘批量转存未确认，errno=' + code + '；回查仍缺少：' + target);
      }
      await new Promise(resolve => setTimeout(resolve, 10_000));
      await reconcile();
    }
    return saved;
  };
  const batchSize = 10;
  const coverIds: string[] = [];
  progress(0, '转存视频');
  const parent = o.parentDirectoryName ? await o.createDirectory('/', o.parentDirectoryName) : undefined;
  const parentPath = parent ? String(parent.path || '/' + o.parentDirectoryName) : '/';
  const root = await o.createDirectory(parentPath, o.recreation && !o.versionTitle ? o.title + '60%素材' : o.title);
  let rootPath = String(root.path || parentPath.replace(/\/$/, '') + '/' + o.title);
  let shareRoot = root;
  let shareRootPath = rootPath;
  const shareChildren: Entry[] = [];
  if (o.recreation) {
    if (o.versionTitle) {
      const version = await o.createDirectory(rootPath, o.versionTitle + '-60%');
      rootPath = String(version.path);
      shareRoot = version;
      shareRootPath = rootPath;
    }
    // Older runs may leave full sets, original filenames or unrelated materials.
    // Preserve them and build a separate, clean task folder instead of sharing them.
    const taskEntries = await o.listOwn(rootPath, true);
    const videoDirectory = taskEntries.find(entry => name(entry) === videoFolderName && isDir(entry));
    const previousVideos = videoDirectory ? await o.listOwn(String(videoDirectory.path), true) : [];
    const coverDirectory = o.bundleCovers && taskEntries.find(entry => name(entry) === '封面' && isDir(entry));
    const previousCovers = coverDirectory ? await o.listOwn(String(coverDirectory.path), true) : [];
    const wantedNames = new Set(selected.files.slice(0, total).map((file: Entry) => videoName(file)));
    const dirty = previousCovers.some(entry => !bundleImages.some(image => name(image) === name(entry) && sameCover(image, entry)))
      || taskEntries.some(entry => !isDir(entry) || !['封面', videoFolderName].includes(name(entry)))
      || previousVideos.some(entry => isDir(entry) || !wantedNames.has(name(entry))
        || !o.identical(selected.files.find((file: Entry) => videoName(file) === name(entry))!, entry));
    if (dirty) {
      const clean = await o.createDirectory(rootPath.slice(0, rootPath.lastIndexOf('/')) || '/',
        (name(shareRoot) || o.versionTitle || o.title) + '-重新整理-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
      rootPath = String(clean.path);
      shareRoot = clean;
      shareRootPath = rootPath;
      console.log('[baidu-transfer] 原任务目录存在残留，保留原文件并改用独立目录：' + rootPath);
    }
    const cover = await o.createDirectory(rootPath, '封面');
    shareChildren.push(cover);
    if (o.bundleCovers) {
      progress(0, '整理原版及 AI 改名封面');
      const coverPath = String(cover.path);
      const existingCovers = await o.listOwn(coverPath, true);
      if (existingCovers.some(entry => !bundleImages.some(image => name(image) === name(entry) && sameCover(image, entry))))
        throw new Error('目标封面目录存在其他内容，未创建分享：' + coverPath);
      for (const image of bundleImages) {
        let target = existingCovers.find(entry => name(entry) === name(image));
        if (!target) {
          const params = new URLSearchParams({ opera: 'copy', async: '0', onnest: 'fail',
            channel: 'chunlei', web: '1', app_id: '250528', clienttype: '0', bdstoken: o.token });
          const copied = await o.request('/api/filemanager?' + params, { method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
            body: new URLSearchParams({ filelist: JSON.stringify([{ path: image.path, dest: coverPath, newname: name(image) }]) }) });
          const failed = (entry: Entry) => [entry.errno, entry.error_code, entry.task_errno].some(code => Number(code || 0) !== 0);
          if (Number(copied.errno) !== 0 || copied.status === 'failed'
            || [copied.info, copied.list].flatMap(value => Array.isArray(value) ? value : []).some(failed))
            throw new Error('封面云端复制失败：' + name(image) + '；errno=' + copied.errno + '；重试将核验并复用已完成文件');
          for (let attempt = 0; attempt < 20; attempt++) {
            target = (await o.listOwn(coverPath, true)).find(entry => name(entry) === name(image));
            if (target) break;
            if (attempt < 19) await new Promise(resolve => setTimeout(resolve, 500));
          }
        }
        if (!target || !sameCover(image, target)) throw new Error('封面云端复制未通过内容核验：' + name(image));
        coverIds.push(id(target));
      }
    } else if (!o.bundleMode) {
      for (let offset = 0; offset < covers.length; offset += batchSize) {
        const batch = covers.slice(offset, offset + batchSize);
        const grouped = await saveGroup(String(cover.path), batch);
        for (const image of batch) {
          const item = grouped.get(name(image)) ?? (await o.transferOne(image, String(cover.path), "cover")).item;
          if (!o.identical(image, item)) throw new Error('封面转存文件身份未确认：' + name(image));
          coverIds.push(id(item));
        }
      }
    }
    const videos = await o.createDirectory(rootPath, videoFolderName);
    shareChildren.push(videos);
    rootPath = String(videos.path);
    selected.files = selected.files.slice(0, Math.ceil(o.episodeCount * 0.6));
  }
  if (!o.recreation) {
    const previous = await o.listOwn(rootPath, true);
    const expected = new Map<string, Entry>(selected.files.map((file: Entry) => [videoName(file), file]));
    if (previous.some(entry => isDir(entry) || !expected.has(name(entry)) || !o.identical(expected.get(name(entry))!, entry))) {
      const clean = await o.createDirectory(parentPath,
        o.title + '-重新整理-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
      rootPath = String(clean.path);
      shareRoot = clean;
      shareRootPath = rootPath;
      console.log('[baidu-transfer] 原任务目录存在残留，保留原文件并改用独立目录：' + rootPath);
    }
  }
  let transferredItemCount = 0;
  const results: Entry[] = [];
  // Validate every target before the first write. Never overwrite another drama's file.
  const existing = await o.listOwn(rootPath, true);
  const confirmedTargets = new Map(existing.map(entry => [name(entry), entry]));
  for (const file of selected.files) {
    const targetName = videoName(file);
    const collision = existing.find(e => name(e) === targetName);
    if (collision && !o.identical(file, collision)) throw new Error('目标文件内容冲突：' + rootPath + '/' + targetName);
  }
  for (let offset = 0; offset < selected.files.length; offset += batchSize) {
    const batch: Entry[] = selected.files.slice(offset, offset + batchSize);
    const grouped = await saveGroup(rootPath, batch.filter(file => !confirmedTargets.has(videoName(file))));
    const pending: { file: Entry; item: Entry; targetName: string }[] = [];
    for (const file of batch) {
      const targetName = videoName(file);
      let target = confirmedTargets.get(targetName);
      if (!target) {
        const item = grouped.get(name(file));
        const copied = item ? { item, transferred: true } : await o.transferOne(file, rootPath);
        if (!o.identical(file, copied.item)) throw new Error('转存文件身份未确认：' + file.name);
        if (copied.transferred) transferredItemCount++;
        if (name(copied.item) !== targetName) {
          pending.push({ file, item: copied.item, targetName });
        } else {
          target = copied.item;
        }
      }
      if (target) {
        if (!o.identical(file, target)) throw new Error('目标视频未通过内容核验：' + targetName);
        confirmedTargets.set(targetName, target);
      }
      progress(results.length, `转存视频（本批 ${pending.length} 集待整理）`);
    }
    if (pending.length) {
      const params = new URLSearchParams({ opera: 'rename', async: '0', ondup: 'fail',
        channel: 'chunlei', web: '1', app_id: '250528', clienttype: '0', bdstoken: o.token });
      const response = await o.request('/api/filemanager?' + params, { method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: new URLSearchParams({ filelist: JSON.stringify(pending.map(({ item, targetName }) =>
          ({ path: item.path, newname: targetName }))) }) });
      if (Number(response.errno) !== 0) throw new Error('视频批量改名失败：'
        + pending.map(entry => entry.targetName).join('、') + '；errno=' + response.errno);
      for (let attempt = 0; attempt < 20; attempt++) {
        const snapshot = new Map((await o.listOwn(rootPath, true)).map(entry => [name(entry), entry]));
        let complete = true;
        for (const { file, targetName } of pending) {
          const target = snapshot.get(targetName);
          if (!target) { complete = false; continue; }
          if (!o.identical(file, target)) throw new Error('目标视频未通过内容核验：' + targetName);
          confirmedTargets.set(targetName, target);
        }
        if (complete) break;
        if (attempt < 19) await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    for (const file of batch) {
      const targetName = videoName(file);
      const target = confirmedTargets.get(targetName);
      if (!target || !o.identical(file, target)) throw new Error('目标视频未通过内容核验：' + targetName);
      results.push({ index: file.index, name: targetName, path: target.path, fsId: id(target), size: target.size });
      progress(results.length, '转存视频');
      console.log(`[baidu-transfer] 已确认第${file.index}/${total}集：${targetName}`);
    }
  }
  let shareUrl = '';
  if (o.sharePassword) {
    progress(results.length, '生成分享链接');
    // Sharing individual file IDs flattens covers and videos in the public link.
    // Share the task directory only after verifying its entire contents.
    const assertContents = async (path: string, expected: string[]) => {
      if (expected.some(value => !value)) throw new Error('文件缺少 ID，无法创建分享');
      const wanted = new Set(expected);
      const actual = [...new Map((await o.listOwn(path, true)).map(entry => [id(entry) || String(entry.path), entry])).values()];
      if (actual.length !== wanted.size || actual.some(entry => !wanted.has(id(entry))))
        throw new Error('任务目录含有本次任务以外或缺失的内容，未创建分享：' + path + '；预期=' + wanted.size + '，实际=' + actual.length
          + '；多余=' + (actual.filter(entry => !wanted.has(id(entry))).map(name).join('、') || '无')
          + '；缺少ID=' + ([...wanted].filter(value => !actual.some(entry => id(entry) === value)).join('、') || '无'));
    };
    if (o.recreation) {
      await assertContents(shareRootPath, shareChildren.map(id));
      await assertContents(String(shareChildren[0].path), coverIds);
    }
    await assertContents(rootPath, results.map(file => file.fsId));
    const ids = [id(shareRoot)];
    if (!ids[0]) throw new Error('任务文件夹缺少 ID，无法创建分享');
    const params = new URLSearchParams({ channel: 'chunlei', web: '1', app_id: '250528', clienttype: '0', bdstoken: o.token });
    const shared = await o.request('https://pan.baidu.com/share/set?' + params, { method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: new URLSearchParams({ fid_list: JSON.stringify(ids), schannel: '4', channel_list: '[]', period: '0', pwd: o.sharePassword }) });
    if (Number(shared.errno) !== 0 || typeof shared.link !== 'string' || !shared.link.trim()) {
      const code = String(shared.errno ?? shared.error_code ?? '缺失');
      const message = String(shared.show_msg || shared.errmsg || shared.message || '接口未返回有效分享链接').slice(0, 300);
      const requestId = String(shared.request_id || shared.requestid || '').replace(/[^\w-]/g, '').slice(0, 100);
      throw new Error('视频已转存，生成分享链接失败；errno=' + code + '；原因=' + message
        + (requestId ? '；request_id=' + requestId : '')
        + '；目录=' + shareRootPath + '；重试将核验并复用已转存视频');
    }
    const url = new URL(shared.link);
    if (url.hostname !== 'pan.baidu.com' || !/^https?:$/.test(url.protocol) || !url.pathname.startsWith('/s/')) throw new Error('百度网盘返回的分享链接无效');
    url.protocol = 'https:'; url.searchParams.set('pwd', o.sharePassword); shareUrl = url.toString();
  }
  return { resourceRootPath: shareRootPath, resourceRootName: o.versionTitle || o.title, resourceRootFsId: id(shareRoot),
    savedPath: shareRootPath, fileName: o.versionTitle || o.title, fsId: id(shareRoot), transferredItemCount, shareUrl,
    remoteVideos: { rootPath, files: results } };
}
