/// <reference types="node" />
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BasicSelect } from "../src/components/ui/basic-select";

Object.assign(globalThis, { React });

test("an empty-string option remains distinct from the loading placeholder", () => {
  const render = (value: string | null) =>
    renderToStaticMarkup(
      <BasicSelect
        aria-label="改剧账号"
        items={[{ value: "", label: "让 AI 帮我选择" }]}
        value={value}
        disabled={value === null}
        placeholder="正在读取账号…"
        onValueChange={() => {}}
      />,
    );
  const loading = render(null);
  assert.match(loading, /正在读取账号…/);
  assert.match(loading, /<button[^>]*disabled/);
  const ready = render("");
  assert.match(ready, /让 AI 帮我选择/);
  assert.doesNotMatch(ready, /正在读取账号…/);
});

test("numeric values resolve to labels and keep option details out of the trigger", () => {
  const html = renderToStaticMarkup(
    <BasicSelect
      id="page-size"
      aria-label="每页显示数量"
      size="xs"
      items={[
        { value: 0, label: "自适应", detail: "菜单提示" },
        { value: 20, label: "20 条" },
      ]}
      value={0}
      onValueChange={() => {}}
    />,
  );
  assert.match(html, /aria-label="每页显示数量"/);
  assert.match(html, /data-size="xs"/);
  assert.match(html, /自适应/);
  assert.doesNotMatch(html, /菜单提示/);
});
