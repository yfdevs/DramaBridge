import assert from "node:assert/strict";
import test from "node:test";
import { preferredUpdateSource } from "../../electron/core/update-source-policy";

const result = (id: string) => ({source:{id}});
test("direct file server wins over legacy mirrors", () => {
  const direct = result('file-server');
  assert.equal(preferredUpdateSource([result('github'), result('gh-proxy-v4'), direct]), direct);
});
test("legacy sources are never used when the file server is unavailable", () => {
  assert.equal(preferredUpdateSource([result('github'), result('gh-proxy-v4'), result('gh-proxy-v6')]), undefined);
  assert.equal(preferredUpdateSource([]), undefined);
});
