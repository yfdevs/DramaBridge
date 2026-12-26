import { normalizeBaiduMd5 } from "../../src/domain/file-checksum.js";
import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { matchBaiduEpisodeIndex } from '../../src/workflows/episode-index.js';
import { transferNormalizedEpisodeVideos } from '../../src/workflows/transfer-normalized-videos.js';
import { areBaiduNetdiskFilesStrictlyIdentical, baiduVideoSubtitleDirectoryPreference,
  collapseIdenticalRemoteEpisodeAliases, compareRemoteVideoDirectoryCandidates,
 } from '../../src/workflows/download-baidu-folder.js';

function fixture() {
  const source = (n: number, prefix = '/剧/有字幕') => ({ server_filename: `${n}.mp4`, path: `${prefix}/${n}.mp4`,
    fs_id: `${prefix}-${n}`, size: 100 + n, md5: `hash-${n}` });
  const own: any[] = []; const transferred: any[] = [];
  const directory = (name: string) => ({ server_filename: name, path: '/剧/' + name, isdir: 1 });
  const options: Parameters<typeof transferNormalizedEpisodeVideos>[0] = {
    title: '测试剧', episodeCount: 2, roots: [directory('有字幕'), directory('无字幕'), { server_filename: '版权.pdf' }],
    listShare: async path => [source(1, path), source(2, path), { server_filename: '海报.jpg', path: path + '/海报.jpg' }],
    listOwn: async () => own,
    createDirectory: async () => ({ path: '/测试剧', fs_id: 'root', isdir: 1 }),
    transferOne: async (entry, dest) => {
      transferred.push(entry); const item = { ...entry, path: dest + '/' + entry.server_filename, fs_id: 'own-' + entry.fs_id };
      own.push(item); return { item, transferred: true };
    },
    request: async (_url, init: any) => {
      for (const file of JSON.parse(init.body.get('filelist'))) {
        const item = own.find(e => e.path === file.path); item.server_filename = file.newname; item.path = '/测试剧/' + file.newname;
      }
      return { errno: 0 };
    }, token: 'test', identical: areBaiduNetdiskFilesStrictlyIdentical, normalizeChecksum: normalizeBaiduMd5,
    compare: compareRemoteVideoDirectoryCandidates, subtitlePreference: baiduVideoSubtitleDirectoryPreference,
    collapseAliases: collapseIdenticalRemoteEpisodeAliases, episodeIndex: matchBaiduEpisodeIndex,
  };
  return { options, own, transferred, source };
}
test('transfers only the preferred complete video set, flattens and renames, and safely resumes', async () => {
  const f = fixture();
  const result = await runInNewContext('(' + transferNormalizedEpisodeVideos.toString() + ')(o)', {
    o: f.options, URLSearchParams, console, setTimeout, __name: (value: unknown) => value,
  });
  assert.equal(result.remoteVideos.files.length, 2);
  assert.deepEqual(f.own.map(e => e.path), ['/测试剧/测试剧-第1集.mp4', '/测试剧/测试剧-第2集.mp4']);
  assert.equal(f.transferred.length, 2);
  assert.ok(f.transferred.every(e => e.path.startsWith('/剧/有字幕/')));
  await transferNormalizedEpisodeVideos(f.options);
  assert.equal(f.transferred.length, 2, 'retry reuses content-verified final filenames');
});
test('reuses verified directory entries on resume instead of rereading for every episode', async () => {
  const f = fixture();
  f.options.episodeCount = 100;
  f.options.listShare = async path => Array.from({ length: 100 }, (_, i) => f.source(i + 1, path));
  let reads = 0;
  let renames = 0;
  const rename = f.options.request;
  f.options.request = async (url, init: any) => {
    renames++;
    assert.equal(JSON.parse(init.body.get('filelist')).length, 10);
    return rename(url, init);
  };
  f.options.listOwn = async () => { reads++; return f.own; };
  await transferNormalizedEpisodeVideos(f.options);
  assert.equal(reads, 12, 'two preflight reads plus one verification per ten-episode rename batch');
  assert.equal(renames, 10);
  reads = 0;
  const result = await transferNormalizedEpisodeVideos(f.options);
  assert.equal(reads, 2, 'resuming a verified complete directory uses only preflight reads');
  assert.equal(result.remoteVideos.files.length, 100);
  assert.equal(f.transferred.length, 100);
  assert.equal(renames, 10, 'resume does not rename verified files');
});

test('batch verification waits for all renamed episodes and handles a final short batch', async () => {
  const f = fixture();
  f.options.episodeCount = 23;
  f.options.listShare = async path => Array.from({ length: 23 }, (_, i) => f.source(i + 1, path));
  const rename = f.options.request;
  const sizes: number[] = [];
  let hideOne = false;
  f.options.request = async (url, init: any) => {
    sizes.push(JSON.parse(init.body.get('filelist')).length);
    await rename(url, init);
    hideOne = true;
    return { errno: 0 };
  };
  f.options.listOwn = async () => {
    if (hideOne) { hideOne = false; return f.own.slice(0, -1); }
    return f.own;
  };
  const result = await transferNormalizedEpisodeVideos(f.options);
  assert.deepEqual(sizes, [10, 10, 3]);
  assert.deepEqual(result.remoteVideos.files.map((file: any) => file.index), Array.from({ length: 23 }, (_, i) => i + 1));
});

test('a partially rejected rename batch stops before sharing and preserves transferred files', async () => {
  const f = fixture();
  f.options.sharePassword = 'a1b2';
  let shares = 0;
  f.options.request = async (url, init: any) => {
    if (url.includes('/share/set')) { shares++; return { errno: 0 }; }
    const file = JSON.parse(init.body.get('filelist'))[0];
    const item = f.own.find(e => e.path === file.path);
    item.server_filename = file.newname;
    item.path = '/测试剧/' + file.newname;
    return { errno: 12 };
  };
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /批量改名失败/);
  assert.equal(shares, 0);
  assert.equal(f.own.length, 2, 'partial batch keeps both transferred files for recovery');
});

test('batch rename success cannot bypass per-episode content verification', async () => {
  const f = fixture();
  const rename = f.options.request;
  f.options.request = async (url, init) => {
    await rename(url, init);
    f.own[1].md5 = 'different-content';
    return { errno: 0 };
  };
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /目标视频未通过内容核验/);
});

test('already normalized source names reuse transfer readback and still verify final shared contents', async () => {
  const f = fixture();
  f.options.listShare = async path => [1, 2].map(n => ({ ...f.source(n, path), server_filename: `测试剧-第${n}集.mp4` }));
  f.options.sharePassword = 'a1b2';
  let reads = 0;
  f.options.listOwn = async () => { reads++; return f.own; };
  f.options.request = async url => {
    assert.match(url, /share\/set/);
    return { errno: 0, link: 'https://pan.baidu.com/s/1result' };
  };
  await transferNormalizedEpisodeVideos(f.options);
  assert.equal(reads, 3, 'two preflight reads plus a mandatory final contents read');
  assert.equal(f.transferred.length, 2);
});

test('final sharing validation catches unrelated files added after preflight', async () => {
  const f = fixture();
  f.options.sharePassword = 'a1b2';
  const transfer = f.options.transferOne;
  f.options.transferOne = async (entry, dest, kind) => {
    const result = await transfer(entry, dest, kind);
    if (f.transferred.length === 2) f.own.push({ server_filename: '其他剧.mp4', fs_id: 'unrelated', path: dest + '/其他剧.mp4' });
    return result;
  };
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /任务目录含有本次任务以外/);
});

test('incomplete episodes and conflicting targets never transfer files', async () => {
  for (const reason of ['missing', 'conflict']) {
    const f = fixture();
    if (reason === 'missing') f.options.episodeCount = 3;
    if (reason === 'conflict') f.own.push({ server_filename: '测试剧-第1集.mp4', size: 101, md5: 'other' });
    await assert.rejects(transferNormalizedEpisodeVideos(f.options), /未找到完整|内容冲突/);
    assert.equal(f.transferred.length, 0);
  }
});

for (const formats of [['.mov', '.MOV'], ['.mp4', '.mov']]) {
  test(`cloud renaming preserves MOV containers and safely resumes a ${formats.join('/')} video set`, async () => {
    const f = fixture();
    f.options.listShare = async path => formats.map((extension, index) => ({
      ...f.source(index + 1, path), server_filename: `${index + 1}${extension}`, path: `${path}/${index + 1}${extension}`,
    }));
    const result = await runInNewContext('(' + transferNormalizedEpisodeVideos.toString() + ')(o)', {
      o: f.options, URLSearchParams, console, setTimeout, __name: (value: unknown) => value,
    });
    const expected = formats.map((extension, index) => `/测试剧/测试剧-第${index + 1}集${extension.toLowerCase()}`);
    assert.deepEqual(f.own.map(file => file.path), expected);
    assert.deepEqual(Array.from(result.remoteVideos.files, (file: any) => file.name), expected.map(file => file.split('/').pop()));
    const repeated = await transferNormalizedEpisodeVideos(f.options);
    assert.equal(repeated.transferredItemCount, 0);
    assert.equal(f.transferred.length, 2, 'verified MOV names must resume without duplicate transfers');
  });
}
test('scan failures report mode, missing episodes, duplicates and unrecognized filenames', async () => {
  const f = fixture();
  f.options.episodeCount = 3;
  f.options.listShare = async path => [f.source(1, path),
    { ...f.source(1, path), server_filename: '第1集.mp4', md5: 'other' },
    { ...f.source(2, path), server_filename: '正片.mp4' }];
  await assert.rejects(transferNormalizedEpisodeVideos(f.options),
    /模式=全集.*已扫描目录=3\n目录=.*视频=3；缺失集号=2、3；重复集号=1；未识别文件名=正片.mp4/);
  assert.equal(f.transferred.length, 0);
});

test('a rename rejection is a failure and a retry reuses the transferred original', async () => {
  const f = fixture(); const rename = f.options.request;
  f.options.request = async () => ({ errno: 12 });
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /改名失败/);
  assert.equal(f.own[0].server_filename, '1.mp4');
  f.options.transferOne = async entry => {
    const existing = f.own.find(e => e.server_filename === entry.server_filename);
    if (existing) return { item: existing, transferred: false };
    const item = { ...entry, fs_id: 'own-' + entry.fs_id, path: '/测试剧/' + entry.server_filename };
    f.own.push(item); return { item, transferred: true };
  };
  f.options.request = rename;
  await transferNormalizedEpisodeVideos(f.options);
  assert.equal(f.own.length, 2);
});

test('秋晴裁梦 has 64 parenthesized episodes in both variants; choose only the subtitled videos', async () => {
  const f = fixture();
  f.options.title = '秋晴裁梦'; f.options.episodeCount = 64;
  f.options.roots = ['无字幕版', '有字幕版'].map(version => ({ isdir: 1,
    server_filename: '秋晴裁梦' + version, path: '/奶酪说漫/秋晴裁梦/秋晴裁梦' + version }));
  f.options.listShare = async path => [
    ...Array.from({ length: 64 }, (_, index) => ({ ...f.source(index + 1, path), server_filename: `秋晴裁梦(${index + 1}).mp4` })),
    { server_filename: '秋晴裁梦封面.png' }, { server_filename: '秋晴裁梦srt.srt' }, { server_filename: '秋晴裁梦txt.txt' },
  ];
  // Stop before any cloud operation; the source selected for transfer is the assertion.
  f.options.transferOne = async source => {
    assert.ok(source.path.includes('有字幕版/'));
    assert.equal(source.index, 1);
    throw new Error('confirmed subtitled selection before cloud transfer');
  };
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /confirmed subtitled selection/);
  for (const name of ['秋晴裁梦(64).mp4', '秋晴裁梦（64）.mp4', '秋晴裁梦 ( 64 ).mp4']) {
    assert.equal(matchBaiduEpisodeIndex(name), 64);
  }
  assert.equal(matchBaiduEpisodeIndex('秋晴裁梦.mp4'), undefined);
});

test('isolates a normal task folder containing unrelated siblings', async () => {
  const f = fixture();
  f.own.push({ isdir: 1, path: '/测试剧/无字幕版', server_filename: '无字幕版', fs_id: 'old-directory' });
  const created: string[] = [];
  f.options.createDirectory = async (parent, name) => {
    const path = parent.replace(/\/$/, '') + '/' + name;
    created.push(path);
    return { path, server_filename: name, fs_id: path, isdir: 1 };
  };
  f.options.listOwn = async path => f.own.filter(entry => entry.path.slice(0, entry.path.lastIndexOf('/')) === path);
  f.options.transferOne = async (_source, destination) => {
    assert.match(destination, /测试剧-重新整理-/);
    assert.equal(f.own[0].fs_id, 'old-directory');
    throw new Error('confirmed clean normal destination');
  };
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /confirmed clean normal destination/);
  assert.equal(created.length, 2);
});

for (const recreation of [false, true]) {
  test(`${recreation ? 'recreation' : 'TikTok'} shares one task folder and preserves its hierarchy`, async () => {
    const f = fixture();
    f.options.recreation = recreation;
    f.options.versionTitle = recreation ? '新版本' : undefined;
    f.options.sharePassword = 'a1b2';
    const directories: any[] = [];
    f.options.createDirectory = async (parent, name) => {
      const path = parent.replace(/\/$/, '') + '/' + name;
      const entry = { path, server_filename: name, fs_id: path, isdir: 1 };
      directories.push(entry);
      return entry;
    };
    f.options.listOwn = async path => [...directories, ...f.own].filter(e => e.path.slice(0, e.path.lastIndexOf('/')) === path);
    f.options.listShare = async path => [...[1, 2].map(n => f.source(n, path)), { server_filename: '海报.jpg', path: path + '/海报.jpg', fs_id: 'cover-' + path, size: 1, md5: 'cover-hash' }];
    let shared: string[] = [];
    f.options.request = async (url, init: any) => {
      if (new URL(url, 'https://pan.baidu.com').pathname === '/share/set') {
        shared = JSON.parse(init.body.get('fid_list'));
        return { errno: 0, shareid: '123', link: 'https://pan.baidu.com/s/1result' };
      }
      for (const file of JSON.parse(init.body.get('filelist'))) {
        const target = f.own.find(e => e.path === file.path);
        target.server_filename = file.newname;
        target.path = target.path.slice(0, target.path.lastIndexOf('/') + 1) + file.newname;
      }
      return { errno: 0 };
    };
    const result = await runInNewContext('(' + transferNormalizedEpisodeVideos.toString() + ')(o)', {
      o: f.options, URL, URLSearchParams, console, setTimeout, __name: (value: unknown) => value,
    });
    const expected = recreation ? '/测试剧/新版本-60%' : '/测试剧';
    assert.deepEqual(shared, [expected]);
    assert.equal(result.resourceRootPath, expected);
    assert.equal(result.shareUrl, 'https://pan.baidu.com/s/1result?pwd=a1b2');
    if (recreation) {
      assert.ok(f.own.some(e => e.path.startsWith(expected + '/封面/')));
      assert.ok(f.own.some(e => e.path.startsWith(expected + '/成片60%/')));
      assert.ok(f.own.every(e => e.path.startsWith(expected + '/封面/') || e.path.startsWith(expected + '/成片60%/')));
    }
  });
}

test('recreation accepts missing or conflicting later episodes and transfers only episodes 1–60', async () => {
  const f = fixture();
  f.options.recreation = true;
  f.options.episodeCount = 100;
  f.options.listShare = async path => [
    ...Array.from({ length: 100 }, (_, i) => i + 1).filter(n => n !== 71).map(n => f.source(n, path)),
    { ...f.source(80, path), server_filename: '第80集.mov', md5: 'different-version' },
  ];
  const result = await transferNormalizedEpisodeVideos(f.options);
  assert.equal(result.remoteVideos.files.length, 60);
  assert.deepEqual(f.transferred.map(e => e.index), Array.from({ length: 60 }, (_, i) => i + 1));
  assert.ok(f.transferred.every(e => e.path.startsWith('/剧/有字幕/')));
});

for (const reason of ['missing', 'duplicate', 'normal'] as const) {
  test(`required episodes remain strict before any cloud writes: ${reason}`, async () => {
    const f = fixture();
    f.options.recreation = reason !== 'normal';
    f.options.episodeCount = 100;
    f.options.listShare = async path => [
      ...Array.from({ length: 100 }, (_, i) => i + 1)
        .filter(n => n !== (reason === 'normal' ? 71 : reason === 'missing' ? 60 : 0))
        .map(n => f.source(n, path)),
      ...(reason === 'duplicate' ? [{ ...f.source(60, path), server_filename: '第60集.mp4', md5: 'different-version' }] : []),
    ];
    f.options.createDirectory = async () => { assert.fail('invalid episodes must not create cloud folders'); };
    await assert.rejects(transferNormalizedEpisodeVideos(f.options), reason === 'normal' ? /未找到完整/ : /前 60 集完整且集号唯一/);
    assert.equal(f.transferred.length, 0);
  });
}

test('cloud recreation keeps only first 60 percent and uses each version title', async () => {
  const f = fixture();
  f.options.recreation = true;
  f.options.versionTitle = '新版本';
  f.options.episodeCount = 5;
  f.options.listShare = async path => Array.from({length: 5}, (_, i) => f.source(i + 1, path));
  const created: string[] = [];
  f.options.createDirectory = async (parent, name) => {
    created.push(name);
    return { path: '/测试剧', fs_id: name, isdir: 1 };
  };
  const result = await transferNormalizedEpisodeVideos(f.options);
  assert.equal(result.remoteVideos.files.length, 3);
  assert.ok(created.includes('新版本-60%'));
  assert.ok(created.includes('封面'));
  assert.ok(created.includes('成片60%'));
  assert.deepEqual(result.remoteVideos.files.map((e: any) => e.name), ['新版本-第1集.mp4', '新版本-第2集.mp4', '新版本-第3集.mp4']);
});

 test('matches episode prefixes without mistaking years or embedded title numbers for episodes', () => {
  for (const filename of ['01-墙根那片薄荷.mp4', '01 墙根那片薄荷.mp4', '01墙根那片薄荷.mp4', 'EP01_墙根那片薄荷.mp4', '第01集-墙根那片薄荷.mp4']) {
    assert.equal(matchBaiduEpisodeIndex(filename), 1, filename);
  }
  for (const filename of ['2026墙根那片薄荷.mp4', '墙根71那片薄荷.mp4', '00 墙根那片薄荷.mp4']) {
    assert.equal(matchBaiduEpisodeIndex(filename), undefined, filename);
  }
});

test('selects a complete 71 episode set named with episode prefixes', async () => {
  const f = fixture();
  f.options.title = '墙根那片薄荷';
  f.options.episodeCount = 71;
  f.options.listShare = async path => Array.from({ length: 71 }, (_, i) => ({
    ...f.source(i + 1, path), server_filename: `${String(i + 1).padStart(2, '0')} 墙根那片薄荷.mp4`,
  }));
  f.options.transferOne = async source => {
    assert.equal(source.index, 1);
    assert.ok(source.path.startsWith('/剧/有字幕/'));
    throw new Error('confirmed prefix selection');
  };
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /confirmed prefix selection/);
});

test('recreation isolates stale extra episodes without deleting the previous task', async () => {
  const f = fixture();
  f.options.recreation = true;
  const directories: any[] = [
    { path: '/测试剧60%素材/成片60%', server_filename: '成片60%', fs_id: 'old-videos', isdir: 1 },
  ];
  f.own.push({ path: '/测试剧60%素材/成片60%/多余.mp4', server_filename: '多余.mp4', fs_id: 'extra' });
  f.options.createDirectory = async (parent, name) => {
    const path = parent.replace(/\/$/, '') + '/' + name;
    const entry = { path, server_filename: name, fs_id: path, isdir: 1 };
    if (!directories.some(item => item.path === path)) directories.push(entry);
    return entry;
  };
  f.options.listOwn = async path => [...directories, ...f.own].filter(item => item.path.slice(0, item.path.lastIndexOf('/')) === path);
  f.options.listShare = async path => [1, 2].map(n => ({ ...f.source(n, path), server_filename: `第${n}集.mp4`, path: `${path}/第${n}集.mp4` }));
  f.options.transferOne = async (_source, dest) => {
    assert.match(dest, /重新整理-.*\/成片60%$/);
    assert.ok(f.own.some(item => item.fs_id === 'extra'));
    throw new Error('confirmed isolated task');
  };
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /confirmed isolated task/);
});

test('share failures preserve the API code and reason for diagnosis', async () => {
  const f = fixture();
  f.options.sharePassword = 'abcd';
  const rename = f.options.request;
  f.options.request = async (url, init) => new URL(url, 'https://pan.baidu.com').pathname === '/share/set'
    ? { errno: 115, show_msg: '分享数量超限', request_id: 'req-123' } : rename(url, init);
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /errno=115.*分享数量超限.*req-123/);
  assert.equal(f.transferred.length, 2);
});
test('a successful share link does not require an unused shareid field', async () => {
  const f = fixture();
  f.options.sharePassword = 'abcd';
  const rename = f.options.request;
  f.options.request = async (url, init) => new URL(url, 'https://pan.baidu.com').pathname === '/share/set'
    ? { errno: 0, link: 'https://pan.baidu.com/s/1test' } : rename(url, init);
  assert.equal((await transferNormalizedEpisodeVideos(f.options)).shareUrl, 'https://pan.baidu.com/s/1test?pwd=abcd');
});

function bundleFixture() {
  const f = fixture();
  const directory = '/快手_二创集合/测试剧/封面缓存-0123456789abcdef-60%/封面';
  const images = ['测试剧.jpg', '新剧.png'].map((server_filename, i) => ({ server_filename,
    path: directory + '/' + server_filename, fs_id: 'uploaded-' + i, size: 200 + i, md5: String(i + 1).repeat(32) }));
  const directories: any[] = [];
  const calls: string[] = [];
  Object.assign(f.options, { recreation: true, parentDirectoryName: '快手_二创集合',
    versionTitle: '素材集合-0123456789abcdef', sharePassword: 'abcd', bundleCovers: { directory, files: images.map(e => ({ ...e })) } });
  f.options.createDirectory = async (parent, name) => {
    const path = parent.replace(/\/$/, '') + '/' + name;
    let entry = directories.find(e => e.path === path);
    if (!entry) { entry = { path, server_filename: name, fs_id: path, isdir: 1 }; directories.push(entry); }
    return entry;
  };
  f.options.listOwn = async path => [...directories, ...f.own, ...images].filter(e => e.path.slice(0, e.path.lastIndexOf('/')) === path);
  f.options.listShare = async path => [1, 2].map(n => ({ ...f.source(n, path), server_filename: `第${n}集.mp4`, path: `${path}/第${n}集.mp4` }));
  f.options.request = async (url, init: any) => {
    const parsed = new URL(url, 'https://pan.baidu.com');
    if (parsed.pathname === '/share/set') {
      calls.push('share');
      assert.deepEqual(JSON.parse(init.body.get('fid_list')), ['/快手_二创集合/测试剧/素材集合-0123456789abcdef-60%']);
      return { errno: 0, link: 'https://pan.baidu.com/s/1bundle' };
    }
    const copy = parsed.searchParams.get('opera') === 'copy';
    calls.push(copy ? 'copy' : 'rename');
    for (const file of JSON.parse(init.body.get('filelist'))) {
      if (copy) {
        const source = images.find(e => e.path === file.path)!;
        f.own.push({ ...source, server_filename: file.newname, path: file.dest + '/' + file.newname, fs_id: 'copied-' + source.fs_id });
      } else {
        const target = f.own.find(e => e.path === file.path);
        target.server_filename = file.newname;
        target.path = target.path.slice(0, target.path.lastIndexOf('/') + 1) + file.newname;
      }
    }
    return { errno: 0 };
  };
  return { ...f, images, calls };
}

test('bundle cloud-transfers one video set with verified original and AI covers, then resumes without copies', async () => {
  const f = bundleFixture();
  const result = await runInNewContext('(' + transferNormalizedEpisodeVideos.toString() + ')(o)', {
    o: f.options, URL, URLSearchParams, console, setTimeout, __name: (value: unknown) => value,
  });
  assert.equal(result.shareUrl, 'https://pan.baidu.com/s/1bundle?pwd=abcd');
  assert.deepEqual(f.own.filter(e => e.path.includes('/成片/')).map(e => e.server_filename), ['1.mp4', '2.mp4']);
  assert.deepEqual(f.own.filter(e => e.path.includes('/封面/')).map(e => e.server_filename), ['测试剧.jpg', '新剧.png']);
  assert.equal(f.transferred.length, 2);
  assert.deepEqual(f.calls, ['copy', 'copy', 'rename', 'share']);
  await transferNormalizedEpisodeVideos(f.options);
  assert.equal(f.transferred.length, 2);
  assert.deepEqual(f.calls, ['copy', 'copy', 'rename', 'share', 'share']);
});

test('bundle refuses changed uploaded covers before any video transfer or sharing', async () => {
  const f = bundleFixture();
  f.images[1].md5 = 'f'.repeat(32);
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /文件内容变化/);
  assert.equal(f.transferred.length, 0);
  assert.deepEqual(f.calls, []);
});

test('bundle copy failure never shares and retry reuses already copied covers', async () => {
  const f = bundleFixture();
  const request = f.options.request;
  let failed = false;
  f.options.request = async (url, init) => {
    if (!failed && f.calls.length === 1) { failed = true; return { errno: 0, info: [{ errno: -8 }] }; }
    return request(url, init);
  };
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /封面云端复制失败/);
  assert.equal(f.transferred.length, 0);
  assert.deepEqual(f.calls, ['copy']);
  await transferNormalizedEpisodeVideos(f.options);
  assert.deepEqual(f.calls, ['copy', 'copy', 'rename', 'share']);
});

test('bundle preparation transfers videos without covers or sharing, then finalization reuses them', async () => {
  const f = bundleFixture();
  const bundleCovers = f.options.bundleCovers;
  f.options.bundleMode = true;
  f.options.bundleCovers = undefined;
  f.options.sharePassword = undefined;
  const prepared = await transferNormalizedEpisodeVideos(f.options);
  assert.equal(prepared.shareUrl, '');
  assert.equal(f.transferred.length, 2);
  assert.deepEqual(f.calls, ['rename']);
  assert.ok(f.own.every(file => file.path.includes('/成片/')));
  f.options.bundleMode = false;
  f.options.bundleCovers = bundleCovers;
  f.options.sharePassword = 'abcd';
  const result = await transferNormalizedEpisodeVideos(f.options);
  assert.equal(result.shareUrl, 'https://pan.baidu.com/s/1bundle?pwd=abcd');
  assert.equal(f.transferred.length, 2, 'finalization does not transfer video files again');
  assert.deepEqual(f.calls, ['rename', 'copy', 'copy', 'share']);
});

test('Kuaishou bundle preparation, final sharing and resume retain mixed MOV/MP4 extensions', async () => {
  const f = bundleFixture();
  f.options.episodeCount = 5;
  f.options.listShare = async path => Array.from({ length: 5 }, (_, i) => {
    const extension = i % 2 === 0 ? '.MOV' : '.mp4';
    return { ...f.source(i + 1, path), server_filename: `第${i + 1}集${extension}`, path: `${path}/第${i + 1}集${extension}` };
  });
  const covers = f.options.bundleCovers;
  f.options.bundleMode = true; f.options.bundleCovers = undefined; f.options.sharePassword = undefined;
  const prepared = await transferNormalizedEpisodeVideos(f.options);
  assert.deepEqual(prepared.remoteVideos.files.map((file: any) => file.name), ['1.mov', '2.mp4', '3.mov']);
  assert.equal(f.transferred.length, 3, 'only the leading 60% is transferred');
  f.options.bundleMode = false; f.options.bundleCovers = covers; f.options.sharePassword = 'abcd';
  const finalized = await transferNormalizedEpisodeVideos(f.options);
  assert.equal(finalized.shareUrl, 'https://pan.baidu.com/s/1bundle?pwd=abcd');
  assert.deepEqual(f.own.filter(file => file.path.includes('/成片/')).map(file => file.server_filename), ['1.mov', '2.mp4', '3.mov']);
  await transferNormalizedEpisodeVideos(f.options);
  assert.equal(f.transferred.length, 3, 'finalization and repeated shares reuse the verified containers');
});

test('video preparation refuses to create a premature share', async () => {
  const f = bundleFixture();
  f.options.bundleMode = true;
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /预转存不能创建分享/);
  assert.equal(f.transferred.length, 0);
  assert.deepEqual(f.calls, []);
});

test('bundle accepts obfuscated, uppercase and server_md5 checksums across upload, copy and retry', async () => {
  const f = bundleFixture();
  const plain = '74675546942e4689d71e474963be3595';
  f.options.bundleCovers!.files[0].md5 = plain;
  f.images[0].md5 = '950d03eeftcc98a9629d70f25eb58aa6';
  f.options.bundleCovers!.files[1].md5 = plain.toUpperCase();
  delete (f.images[1] as any).md5;
  (f.images[1] as any).server_md5 = ' ' + plain.toUpperCase() + ' ';
  const result = await runInNewContext('(' + transferNormalizedEpisodeVideos.toString() + ')({...o, normalizeChecksum: (' + normalizeBaiduMd5.toString() + ')})', {
    o: f.options, URL, URLSearchParams, console, setTimeout, __name: (value: unknown) => value,
  });
  assert.ok(result.shareUrl);
  await transferNormalizedEpisodeVideos(f.options);
  assert.equal(f.transferred.length, 2);
  assert.deepEqual(f.calls, ['copy', 'copy', 'rename', 'share', 'share']);
});

for (const reason of ['missing', 'extra', 'id', 'size', 'hash', 'unknown-hash'] as const) {
  test(`bundle preserves strict cover verification and names the problem: ${reason}`, async () => {
    const f = bundleFixture();
    let expected: RegExp;
    if (reason === 'missing') { f.images.pop(); expected = /缺少封面：新剧.png/; }
    else if (reason === 'extra') { f.images.push({ ...f.images[0], server_filename: '额外.png', path: f.options.bundleCovers!.directory + '/额外.png' }); expected = /多余文件：额外.png/; }
    else if (reason === 'id') { f.images[0].fs_id = 'changed'; expected = /文件 ID 变化：测试剧.jpg/; }
    else if (reason === 'size') { f.images[0].size++; expected = /文件大小变化：测试剧.jpg/; }
    else if (reason === 'hash') { f.images[0].md5 = 'f'.repeat(32); expected = /文件内容变化：测试剧.jpg/; }
    else { f.images[0].md5 = ''; expected = /无法读取文件校验值：测试剧.jpg/; }
    await assert.rejects(transferNormalizedEpisodeVideos(f.options), error => {
      assert.match(String(error), expected);
      assert.match(String(error), /复用已转存视频/);
      assert.doesNotMatch(String(error), /未转存视频/);
      return true;
    });
    assert.deepEqual(f.calls, []);
  });
}

test('bundle rejects different content returned by cover copy even when the file size matches', async () => {
  const f = bundleFixture();
  const request = f.options.request;
  f.options.request = async (url, init) => {
    const result = await request(url, init);
    if (new URL(url, 'https://pan.baidu.com').searchParams.get('opera') === 'copy') f.own.at(-1).md5 = 'f'.repeat(32);
    return result;
  };
  await assert.rejects(transferNormalizedEpisodeVideos(f.options), /封面云端复制未通过内容核验/);
  assert.ok(!f.calls.includes('share'));
});

for (const outcome of ['ok', 'lost', 'partial', 'unavailable', 'risk', 'conflict']) {
  test('wechat multi-select reconciles the first 26 of 43 episodes: ' + outcome, async () => {
    const f = fixture();
    const { options, own } = f;
    const title = '这锅汤，守了三十年';
    const dir = '/' + title + '60%素材/成片60%';
    const files = Array.from({ length: 43 }, (_, i) => ({ ...f.source(i + 1),
      server_filename: title + '-第' + (i + 1) + '集.mp4', fs_id: i + 1 }));
    options.title = title;
    options.roots = files;
    options.episodeCount = 43;
    options.recreation = true;
    options.batchTransferUrl = 'https://pan.baidu.com/share/transfer?shareid=fixture';
    options.createDirectory = async (parent, name) => ({ path: parent.replace(/\/$/, '') + '/' + name, isdir: 1 });
    options.listOwn = async path => path === dir ? own : [];
    const sent: number[][] = [];
    options.request = async (url, init: any) => {
      assert.equal(url, options.batchTransferUrl);
      assert.equal(init.method, 'POST');
      const body = new URLSearchParams(String(init.body));
      assert.equal(body.get('path'), dir);
      const ids = JSON.parse(body.get('fsidlist')!).map(Number);
      sent.push(ids);
      if (outcome === 'risk') throw new Error('[BAIDU_NETDISK_RISK_CONTROL]');
      for (const id of ids) {
        if (outcome === 'unavailable' || (outcome === 'partial' && sent.length <= 10 && id === 6)) continue;
        const file = files[id - 1]!;
        own.push({ ...file, fs_id: 1000 + id, path: dir + '/' + file.server_filename, md5: outcome === 'conflict' ? 'wrong' : file.md5 });
      }
      if (outcome !== 'ok') throw new Error('百度网盘接口 HTTP 404：/share/transfer；method=POST');
      return { errno: 0 };
    };
    const run = () => runInNewContext('(' + transferNormalizedEpisodeVideos.toString() + ')(o)', {
      o: options, URLSearchParams, console, setTimeout: (cb: () => void) => cb(), __name: (value: unknown) => value,
    });
    if (outcome === 'unavailable' || outcome === 'risk' || outcome === 'conflict') {
      await assert.rejects(run(), outcome === 'risk' ? /RISK_CONTROL/ : outcome === 'conflict' ? /内容冲突/ : /BAIDU_TRANSFER_UNAVAILABLE.*HTTP 404/);
      assert.equal(sent.length, outcome === 'unavailable' ? 11 : 1);
    } else {
      const result = await run();
      assert.equal(result.remoteVideos.files.length, 26);
      assert.deepEqual(sent.map(g => g.length), outcome === 'partial' ? [10, ...Array(10).fill(1), 10, 6] : [10, 10, 6]);
      if (outcome === 'partial') for (const retry of sent.slice(1, 11)) assert.deepEqual(retry, [6]);
      const before = sent.length;
      await run();
      assert.equal(sent.length, before);
    }
    assert.equal(f.transferred.length, 0);
  });
}

test('WeChat saves covers separately, verifies a lost response and never mixes video IDs into covers', async () => {
  const { options, source, transferred } = fixture();
  const videos = [1, 2].map(n => ({ ...source(n), fs_id: n, server_filename: '测试剧-第' + n + '集.mp4' }));
  const covers = [3, 4].map(n => ({ ...source(n), fs_id: n, server_filename: '封面' + n + '.jpg' }));
  options.roots = [...videos, ...covers];
  options.recreation = true;
  options.batchTransferUrl = 'https://pan.baidu.com/share/transfer';
  options.createDirectory = async (parent, name) => ({ path: parent.replace(/\/$/, '') + '/' + name, isdir: 1 });
  const dirs = new Map<string, typeof options.roots>();
  options.listOwn = async path => dirs.get(path) ?? [];
  options.request = async (_url, init: any) => {
    const path = init.body.get('path');
    const files = path === '/测试剧60%素材/封面' ? covers : videos;
    assert.deepEqual(JSON.parse(init.body.get('fsidlist')), files.map(f => String(f.fs_id)));
    assert.ok(!dirs.has(path));
    dirs.set(path, files);
    throw new Error('百度网盘接口 HTTP 404：/share/transfer');
  };
  await runInNewContext('(' + transferNormalizedEpisodeVideos.toString() + ')(o)', {
    o: options, URLSearchParams, console, setTimeout: (cb: () => void) => cb(), __name: (value: unknown) => value,
  });
  assert.equal(dirs.size, 2);
  assert.equal(transferred.length, 0);
});
