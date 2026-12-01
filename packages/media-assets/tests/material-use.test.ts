import assert from "node:assert/strict";
import test from "node:test";
import { attachLocalMaterialRelease, releaseLocalMaterial } from "../src/material-use.js";

test("two tasks sharing material each release only their own protection, even after success plus finally", () => {
  let users = 2;
  const first = attachLocalMaterialRelease({ localPath: "shared" }, () => users--);
  const second = attachLocalMaterialRelease({ localPath: "shared" }, () => users--);
  releaseLocalMaterial(first);
  releaseLocalMaterial(first);
  assert.equal(users, 1);
  releaseLocalMaterial(second);
  assert.equal(users, 0);
  assert.equal(JSON.stringify(first), '{"localPath":"shared"}');
});

test("legacy or missing resources do not trigger unrelated releases", () => {
  for (const value of [undefined, null, {}, { localPath: "not-a-lease" }]) {
    assert.doesNotThrow(() => releaseLocalMaterial(value));
  }
});
