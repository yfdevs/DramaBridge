import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StateView } from "../src/components/ui/state-view";

Object.assign(globalThis, { React });

test("state illustrations are decorative and keep actions accessible", () => {
  const html = renderToStaticMarkup(<>
    <StateView variant="search" title="没有匹配的账号" action={<button>清除筛选</button>} />
    <StateView variant="error" title="无法加载账号" action={<button>重试</button>} />
  </>);
  assert.equal(html.match(/data-art="[^"]+" aria-hidden="true"/g)?.length, 2);
  assert.match(html, /db-state-search-lens/);
  assert.match(html, /db-state-server-stack/);
  assert.match(html, /<button>清除筛选<\/button>/);
  assert.match(html, /<button>重试<\/button>/);
});

test("only loading marks the view busy", () => {
  const loading = renderToStaticMarkup(<StateView variant="loading" title="读取中" />);
  const empty = renderToStaticMarkup(<StateView title="暂无记录" />);
  assert.match(loading, /aria-busy="true"/);
  assert.match(empty, /role="status"/);
  assert.doesNotMatch(empty, /aria-busy|empty-description|empty-content/);
});

test("inline states use a single compact library icon", () => {
  const html = renderToStaticMarkup(<StateView variant="account" size="inline" title="暂无账号" />);
  assert.doesNotMatch(html, /data-art=/);
  assert.equal(html.match(/<svg/g)?.length, 1);
  assert.match(html, /width="16" height="16"/);
});
