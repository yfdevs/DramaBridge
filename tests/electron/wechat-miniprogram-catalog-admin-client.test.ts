import assert from "node:assert/strict"
import test from "node:test"

import { WechatMiniProgramCatalogAdminClient } from "../../electron/platforms/wechat-miniprogram-drama/catalog-admin-client.js"

function apiResponse(data: unknown, code = 0, message = "ok") {
  return new Response(JSON.stringify({ code, message, data }), {
    status: code === 40100 ? 401 : 200,
    headers: { "content-type": "application/json" },
  })
}

test("catalog admin client logs in and authenticates global and scoped requests", async () => {
  const requests: Array<{ headers: Headers; url: string }> = []
  const client = new WechatMiniProgramCatalogAdminClient({
    getCredentials: () => ({
      baseUrl: "https://catalog.test:8006",
      username: "admin",
      password: "secret",
    }),
    fetchImpl: async (input, init) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      requests.push({ headers, url })
      if (url.endsWith("/admin/v1/auth/login")) {
        assert.equal(init?.method, "POST")
        assert.deepEqual(JSON.parse(String(init?.body)), {
          username: "admin",
          password: "secret",
        })
        return apiResponse({
          username: "admin",
          expiresIn: 28_800,
          token: "token-one",
        })
      }
      assert.equal(url, "https://catalog.test:8006/admin/v1/apps")
      assert.equal(headers.get("authorization"), "Bearer token-one")
      assert.equal(headers.get("x-mini-app-id"), null)
      return apiResponse([{ appId: "wx-test", hosts: [] }])
    },
  })

  const apps = await client.getJson<Array<{ appId: string }>>(
    "/admin/v1/apps",
    "读取小程序",
  )

  assert.deepEqual(apps, [{ appId: "wx-test", hosts: [] }])
  assert.equal(requests.length, 2)
  assert.equal(client.status().state, "authenticated")
  assert.equal(client.status().username, "admin")
})

test("catalog admin client refreshes before expiry and retries one authentication failure", async () => {
  let now = 0
  let loginCount = 0
  let scopedRequestCount = 0
  const client = new WechatMiniProgramCatalogAdminClient({
    getCredentials: () => ({
      baseUrl: "https://catalog.test:8006",
      username: "admin",
      password: "secret",
    }),
    now: () => now,
    fetchImpl: async (input, init) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      if (url.endsWith("/admin/v1/auth/login")) {
        loginCount += 1
        return apiResponse({
          username: "admin",
          expiresIn: 3600,
          token: `token-${loginCount}`,
        })
      }
      assert.equal(headers.get("authorization"), `Bearer token-${loginCount}`)
      assert.equal(headers.get("x-mini-app-id"), "wx-selected")
      assert.equal(headers.get("x-operator"), "admin")
      scopedRequestCount += 1
      if (scopedRequestCount === 1) {
        return apiResponse(null, 40100, "登录已过期，请重新登录")
      }
      return apiResponse({ ok: true })
    },
  })

  assert.deepEqual(
    await client.getJson("/admin/v1/dramas?page=0", "读取剧目", "wx-selected"),
    { ok: true },
  )
  assert.equal(loginCount, 2)
  assert.equal(scopedRequestCount, 2)

  now = 55 * 60 * 1000
  await client.getJson("/admin/v1/dramas?page=0", "读取剧目", "wx-selected")
  assert.equal(loginCount, 3)
})
