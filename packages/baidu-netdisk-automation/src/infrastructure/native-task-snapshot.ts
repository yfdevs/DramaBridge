// Keep callback payloads in the client's main process. Returning `items` via
// @electron/remote creates short-lived proxies; a later `.tasks` read can fail
// with "Cannot get property 'tasks' on missing remote object".
const mainSnapshotSource = `
  return new Promise(resolve => {
    let settled = false;
    let timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        resolve(JSON.stringify(error ? { ok: false, error: String(error.message || error) } : { ok: true, value },
          (_key, field) => typeof field === 'bigint' ? field.toString() : field));
      } catch (error) {
        resolve(JSON.stringify({ ok: false, error: '客户端下载任务快照序列化失败：' + String(error.message || error) }));
      }
    };
    timer = setTimeout(() => finish(new Error('客户端下载任务快照读取超时，不能确认任务缺失')), 2500);
    try {
      const app = electron.app;
      let submitted;
      if (kind === 'tasks') {
        // 8.11.2 uses the same callback slot for the root list and folder details.
        // This independent synchronous count can disprove an empty reply. It
        // cannot identify any individual download or prove completion.
        const downloader = app.$downloader;
        let totals;
        try {
          if (typeof downloader.getDownloadTaskCount === 'function')
            totals = downloader.getDownloadTaskCount(0, '0');
        } catch {
          // The auxiliary counter is optional. Still request the real task list.
        }
        const active = Number(totals?.running) > 0 || Number(totals?.waiting) > 0;
        submitted = downloader.getDownloadTasks((errorNo, flag, items, count) => {
          finish(null, { errorNo, items, count, active });
        }, 0, 1000, '0');
      } else {
        if (typeof app.$getHistoryRecord !== 'function') throw new Error('客户端下载历史不可用，不能确认任务缺失');
        submitted = app.$getHistoryRecord('', (errorNo, flag, json, count) => {
          finish(null, { errorNo, json, count });
        }, 2, '0', 0, 200);
      }
      // A nonzero native result means the query was not accepted. Older
      // wrappers can return void and still deliver the callback.
      if ((typeof submitted === 'number' || typeof submitted === 'string') && Number(submitted) !== 0)
        finish(new Error('网盘客户端未接受' + (kind === 'tasks' ? '下载列表' : '历史记录') + '查询，返回码 ' + Number(submitted)));
    } catch (error) { finish(error); }
  });
`;

/** Read-only. Only a JSON string crosses the remote boundary, never a task proxy. */
export function baiduNativeTaskSnapshotExpression(kind: "tasks" | "history") {
  return `(async () => {
    const remote = require('@electron/remote');
    const run = remote.require('vm').compileFunction(${JSON.stringify(mainSnapshotSource)}, ['electron', 'kind']);
    const electron = remote.require('electron');
    const snapshot = JSON.parse(await run(electron, ${JSON.stringify(kind)}));
    if (!snapshot.ok) throw new Error(snapshot.error);
    return snapshot.value;
  })()`;
}

export function isMissingBaiduRemoteObject(error: unknown) {
  return /missing remote object\b|remote object.*(?:released|destroyed)/i.test(String(error));
}
