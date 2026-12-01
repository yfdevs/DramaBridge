// oxlint-disable typescript/no-floating-promises
import assert from "node:assert/strict";
import test from "node:test";

import type { KuaishouDramaHttpClient } from "../../src/api/http-client.js";
import { claimNextKuaishouDramaTaskApi as claimNextApi } from "../../src/api/task.js";
import { memoryExecutionStore } from "../helpers/execution-store.js";
import { createKuaishouDramaPublishVariants } from "../../src/shared/publish-variants.js";

const claimNextKuaishouDramaTaskApi = (options: Parameters<typeof claimNextApi>[0]) =>
  claimNextApi({
    ...options,
    apiConfig: { baseUrl: "http://backend.test" },
    runtimeOptions: {
      workerId: "worker-test",
      executionStore: memoryExecutionStore(),
      ...options.runtimeOptions,
    },
  });

test("empty READY queue logs the account and task counts", async () => {
  const logs: string[] = [];
  const result = await claimNextKuaishouDramaTaskApi({
    client: {
      async post() {
        return { code: 0, data: { total: 0, data: [] } } as never;
      },
    },
    runtimeOptions: { kuaishouAccountId: "account-1", onLog: (message) => logs.push(message) },
  });
  assert.equal(result, null);
  assert.ok(
    logs.some((message) =>
      /accountId=account-1 requestedStatus=READY returned=0 eligible=0 total=0/.test(message),
    ),
  );
});

test("claim errors remain visible and uncertain claims stop further attempts", async () => {
  const logs: string[] = [];
  const attempted: unknown[] = [];
  await assert.rejects(
    claimNextKuaishouDramaTaskApi({
      client: {
        async post(path, payload) {
          if (path.endsWith("/page"))
            return {
              code: 0,
              data: {
                data: [1, 2].map((id) => ({
                  id,
                  accountId: "account-1",
                  status: "READY",
                })),
              },
            } as never;
          attempted.push(payload);
          throw new Error("backend unavailable");
        },
      },
      runtimeOptions: { kuaishouAccountId: "account-1", onLog: (message) => logs.push(message) },
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /backend unavailable/);
      return true;
    },
  );
  assert.deepEqual(attempted, [{ accountTaskId: 1, workerId: "worker-test" }]);
  assert.ok(logs.some((message) => /accountTaskId=1.*backend unavailable/.test(message)));
});

test("an explicit claim conflict can still return an idle result", async () => {
  const result = await claimNextKuaishouDramaTaskApi({
    client: {
      async post(path) {
        return (
          path.endsWith("/page")
            ? { code: 0, data: { data: [{ id: 1, accountId: "account-1", status: "READY" }] } }
            : { code: -1, msg: "任务已被领取" }
        ) as never;
      },
    },
    runtimeOptions: { kuaishouAccountId: "account-1" },
  });
  assert.equal(result, null);
});

test("keeps exact dynamic ad-version titles when claiming a backend task", async () => {
  const calls: Array<{ path: string; payload: unknown }> = [];
  const getCalls: string[] = [];
  const client: KuaishouDramaHttpClient = {
    async get(path) {
      getCalls.push(path);
      if (path.includes("/images/detailByDramaId")) {
        return { code: 0, data: { imagesJson: [{ version: 2, kind: "drama", url: "https://example.com/user-cover.jpg" }] } } as never;
      }
      return {
        code: 0,
        msg: "操作成功",
        data: {
          dataJson: {
            kuaishouPlaylet: {
              publishType: "全部",
              adVersionCount: 6,
              adVersionTitles: ["雨夜归人", "旧城来信", "长街灯火", "故园春深", "星河入梦"],
            },
          },
        },
      } as never;
    },
    async post(path, payload) {
      calls.push({ path, payload });
      if (path.endsWith("/accountTask/page")) {
        return {
          code: 0,
          msg: "操作成功",
          data: {
            total: 1,
            data: [
              {
                id: 401,
                dramaId: 901,
                accountId: "kuaishou-account-1",
                accountName: "快手一号",
                status: "READY",
                originalTitle: "逆风归途",
              },
            ],
          },
        } as never;
      }
      if (path.endsWith("/rpa/claim")) {
        return {
          code: 0,
          msg: "操作成功",
          data: {
            accountTaskId: 401,
            workerId: "worker-test",
            attemptCount: 1,
            accountId: "kuaishou-account-1",
            originalTitle: "逆风归途",
            rpaProfileKey: null,
            accountConfigJson: null,
            payloadJson: {
              name: "逆风归途",
              summary:
                "女主在事业与家庭的双重低谷中重新出发，凭借坚韧和智慧找回人生方向。她在一次次误解与挑战中守住初心，也逐渐揭开旧事背后的真相。面对亲情、友情和爱情的选择，她不再逃避，而是与伙伴并肩前行，最终完成自我成长并迎来新的生活。",
              episodeCount: 60,
              producerName: "制作方",
              productionCost: { amountWan: 1 },
              baiduPanResourceLink: "https://pan.baidu.com/s/example?pwd=1234",
              kuaishouPlaylet: {
                genderChannel: "不限",
                categories: ["脑洞"],
                plotTags: ["其他"],
                publishType: "全部",
                adVersionCount: 6,
                adVersionTitles: [
                  "逆风归途·二",
                  "逆风归途·三",
                  "逆风归途·四",
                  "逆风归途·五",
                  "逆风归途·六",
                ],
              },
            },
          },
        } as never;
      }
      throw new Error(`unexpected path: ${path}`);
    },
  };

  const claimed = await claimNextKuaishouDramaTaskApi({
    client,
    runtimeOptions: { kuaishouAccountId: "kuaishou-account-1" },
  });

  assert.ok(claimed);
  assert.equal(claimed.task.publishType, "全部");
  assert.equal(claimed.task.adVersionCount, 6);
  assert.deepEqual(claimed.task.uploadedCovers, [{ version: 2, kind: "drama", url: "https://example.com/user-cover.jpg" }]);
  assert.deepEqual(claimed.task.adVersionTitles, [
    "雨夜归人",
    "旧城来信",
    "长街灯火",
    "故园春深",
    "星河入梦",
  ]);
  assert.deepEqual(
    createKuaishouDramaPublishVariants(claimed.task).map(({ kind, title }) => ({ kind, title })),
    [
      { kind: "full-paid", title: "《逆风归途》" },
      { kind: "ad-unlock", title: "逆风归途" },
      { kind: "ad-unlock-2", title: "雨夜归人" },
      { kind: "ad-unlock-3", title: "旧城来信" },
      { kind: "ad-unlock-4", title: "长街灯火" },
      { kind: "ad-unlock-5", title: "故园春深" },
      { kind: "ad-unlock-6", title: "星河入梦" },
    ],
  );
  assert.deepEqual(
    calls.map(({ path }) => path),
    ["/dramaAiRpa/kuaishou/accountTask/page", "/dramaAiRpa/kuaishou/rpa/claim"],
  );
  assert.deepEqual(getCalls, ["/dramaAiRpa/detail/901", "/dramaAiRpa/kuaishou/dramaExtraInfo/images/detailByDramaId?dramaId=901"]);
});

test("fills missing backend ad-version titles with distinct safe titles", async () => {
  const client: KuaishouDramaHttpClient = {
    async post(path) {
      if (path.endsWith("/accountTask/page")) {
        return {
          code: 0,
          msg: "操作成功",
          data: {
            total: 1,
            data: [
              {
                id: 402,
                dramaId: 902,
                accountId: "kuaishou-account-1",
                status: "READY",
                originalTitle: "逆风归途",
              },
            ],
          },
        } as never;
      }
      if (path.endsWith("/rpa/claim")) {
        return {
          code: 0,
          msg: "操作成功",
          data: {
            accountTaskId: 402,
            workerId: "worker-test",
            attemptCount: 1,
            accountId: "kuaishou-account-1",
            originalTitle: "逆风归途",
            payloadJson: {
              name: "逆风归途",
              summary:
                "女主在事业与家庭的双重低谷中重新出发，凭借坚韧和智慧找回人生方向。她在一次次误解与挑战中守住初心，也逐渐揭开旧事背后的真相。面对亲情、友情和爱情的选择，她不再逃避，而是与伙伴并肩前行，最终完成自我成长并迎来新的生活。",
              episodeCount: 60,
              producerName: "制作方",
              kuaishouPlaylet: {
                genderChannel: "不限",
                categories: ["脑洞"],
                plotTags: ["其他"],
                publishType: "六个广告版本",
              },
            },
          },
        } as never;
      }
      throw new Error(`unexpected path: ${path}`);
    },
  };

  const claimed = await claimNextKuaishouDramaTaskApi({
    client,
    runtimeOptions: { kuaishouAccountId: "kuaishou-account-1" },
  });

  assert.ok(claimed);
  assert.deepEqual(
    createKuaishouDramaPublishVariants(claimed.task).map(({ title }) => title),
    ["逆风归途", "逆风归途·二", "逆风归途·三", "逆风归途·四", "逆风归途·五", "逆风归途·六"],
  );
});

test("keeps all versions when the backend uses 广告 plus dynamic version fields", async () => {
  const dynamicTitles = ["剧名二", "剧名三", "剧名四", "剧名五", "剧名六", "剧名七", "剧名八"];
  const client: KuaishouDramaHttpClient = {
    async post(path) {
      if (path.endsWith("/accountTask/page")) {
        return {
          code: 0,
          msg: "操作成功",
          data: {
            total: 1,
            data: [
              {
                id: 403,
                accountId: "kuaishou-account-1",
                status: "READY",
                originalTitle: "逆风归途",
              },
            ],
          },
        } as never;
      }
      if (path.endsWith("/rpa/claim")) {
        return {
          code: 0,
          msg: "操作成功",
          data: {
            accountTaskId: 403,
            workerId: "worker-test",
            attemptCount: 1,
            accountId: "kuaishou-account-1",
            originalTitle: "逆风归途",
            payloadJson: {
              name: "逆风归途",
              summary:
                "女主在事业与家庭的双重低谷中重新出发，凭借坚韧和智慧找回人生方向。她在一次次误解与挑战中守住初心，也逐渐揭开旧事背后的真相。面对亲情、友情和爱情的选择，她不再逃避，而是与伙伴并肩前行，最终完成自我成长并迎来新的生活。",
              episodeCount: 60,
              producerName: "制作方",
              kuaishouPlaylet: {
                genderChannel: "不限",
                categories: ["脑洞"],
                plotTags: ["其他"],
                publishType: "广告",
                adVersionCount: 8,
                adVersionTitles: dynamicTitles,
              },
            },
          },
        } as never;
      }
      throw new Error(`unexpected path: ${path}`);
    },
  };

  const claimed = await claimNextKuaishouDramaTaskApi({
    client,
    runtimeOptions: { kuaishouAccountId: "kuaishou-account-1" },
  });

  assert.ok(claimed);
  assert.equal(claimed.task.publishType, "广告");
  assert.equal(claimed.task.adVersionCount, 8);
  assert.deepEqual(claimed.task.adVersionTitles, dynamicTitles);
  assert.deepEqual(
    createKuaishouDramaPublishVariants(claimed.task).map(({ kind }) => kind),
    [
      "ad-unlock",
      "ad-unlock-2",
      "ad-unlock-3",
      "ad-unlock-4",
      "ad-unlock-5",
      "ad-unlock-6",
      "ad-unlock-7",
      "ad-unlock-8",
    ],
  );
});
