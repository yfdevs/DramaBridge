/// <reference types="node" />
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { AccountSelection } from "../src/pages/shared/account-selection";
import { LoginStatus } from "../src/pages/shared/collection-login-status";
import { YoutubeTaskStatus } from "../src/pages/youtube-drama/task-status";

Object.assign(globalThis, { React });

function tags(element: React.ReactNode) {
  const html = renderToStaticMarkup(<TooltipProvider>{element}</TooltipProvider>);
  return Array.from(html.matchAll(/<span [^>]*data-tone="([^"]+)"[^>]*>([^<]+)<\/span>/g),
    ([, tone, label]) => [label, tone]);
}

test("account availability, running state and login each retain their own status tag", () => {
  const accounts = ["ON", "ON", "OFF"].map((status, i) => ({
    status, accountId: String(i), accountName: "账号" + i,
  }));
  const selection = {
    accounts, fetching: false, selected: [], setSelected: () => {}, error: "", refresh: async () => {},
  };
  assert.deepEqual(tags(<AccountSelection selection={selection} locked={false} runtimes={[
    { accountId: "0", launched: true, loginState: "logged-in" },
    { accountId: "1", launched: true, paused: true, loginState: "login-required" },
  ]} />), [
    ["已启用", "success"], ["运行中", "active"], ["已登录", "success"],
    ["已启用", "success"], ["已暂停领取", "paused"], ["等待登录", "waiting"],
    ["已禁用", "error"], ["未启动", "neutral"],
  ]);
});

test("collection login tags distinguish a confirmed login from a previous session", () => {
  assert.deepEqual(tags(<>
    <LoginStatus state="logged-in" />
    <LoginStatus state="last-logged-in" />
    <LoginStatus state="verification-required" />
    <LoginStatus state="rate-limited" />
    <LoginStatus state="unknown" />
  </>), [
    ["已登录", "success"], ["上次已登录", "neutral"], ["需验证", "waiting"],
    ["验证限频", "error"], ["待确认", "neutral"],
  ]);
});

test("task tags keep labels for unknown states and reflect stopped services", () => {
  assert.deepEqual(tags(<>
    <YoutubeTaskStatus status="processing" running={false} />
    {["queued", "processing", "paused", "failed", "completed", "custom"].map(status =>
      <YoutubeTaskStatus key={status} status={status} />)}
  </>), [
    ["待启动", "neutral"], ["排队中", "waiting"], ["处理中", "active"], ["已暂停", "paused"],
    ["失败", "error"], ["已完成", "success"], ["custom", "neutral"],
  ]);
});
