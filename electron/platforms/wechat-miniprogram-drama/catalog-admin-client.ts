type CatalogAdminCredentials = {
  baseUrl: string
  password: string
  username: string
}

type AdminSession = {
  expiresAt: number
  refreshAt: number
  token: string
  username: string
}

export type CatalogAdminAuthStatus = {
  error?: string
  expiresAt?: string
  state: "idle" | "authenticating" | "authenticated" | "error"
  username?: string
}

type ApiResponse<T> = {
  code: number
  data: T
  message?: string
}

type LoginResult = {
  expiresIn: number
  token: string
  username?: string
}

type RequestOptions = {
  action: string
  body?: BodyInit
  headers?: HeadersInit
  method?: string
  miniAppId?: string
  signal?: AbortSignal
}

type ClientOptions = {
  fetchImpl?: typeof fetch
  getCredentials: () => CatalogAdminCredentials
  now?: () => number
}

const authFailureCode = 40100
const maximumRefreshLeadMs = 5 * 60 * 1000

export class CatalogAdminApiError extends Error {
  constructor(
    readonly action: string,
    readonly status: number,
    readonly code: number | undefined,
    message: string,
  ) {
    super(`${action}：${message}`)
    this.name = "CatalogAdminApiError"
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "")
}

function credentialSignature(credentials: CatalogAdminCredentials): string {
  return [
    normalizeBaseUrl(credentials.baseUrl),
    credentials.username.trim(),
    credentials.password,
  ].join("\u0000")
}

function isAuthFailure(status: number, code: number | undefined): boolean {
  return status === 401 || code === authFailureCode
}

function parsePayload<T>(text: string, status: number, action: string): {
  payload: ApiResponse<T> | undefined
  text: string
} {
  try {
    return { payload: JSON.parse(text) as ApiResponse<T>, text }
  } catch {
    if (status >= 400) return { payload: undefined, text }
    throw new CatalogAdminApiError(action, status, undefined, "接口未返回 JSON")
  }
}

export class WechatMiniProgramCatalogAdminClient {
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private authStatus: CatalogAdminAuthStatus = { state: "idle" }
  private credentialVersion = 0
  private credentialsSignature = ""
  private loginPromise: Promise<AdminSession> | null = null
  private session: AdminSession | null = null

  constructor(private readonly options: ClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? Date.now
  }

  status(): CatalogAdminAuthStatus {
    this.syncCredentials()
    if (this.session && this.canUseSession(this.session)) {
      return {
        state: "authenticated",
        username: this.session.username,
        expiresAt: new Date(this.session.expiresAt).toISOString(),
      }
    }
    if (this.session) {
      this.session = null
      this.authStatus = { state: "idle" }
    }
    return { ...this.authStatus }
  }

  async getJson<T>(pathname: string, action: string, miniAppId?: string, signal?: AbortSignal): Promise<T> {
    return this.request<T>(pathname, {
      action,
      method: "GET",
      miniAppId,
      signal,
    })
  }

  async postForm<T>(
    pathname: string,
    createBody: () => Promise<BodyInit> | BodyInit,
    action: string,
    miniAppId: string,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.request<T>(pathname, {
      action,
      body: await createBody(),
      method: "POST",
      miniAppId,
      signal,
    })
  }

  private async authenticate(force = false): Promise<AdminSession> {
    this.syncCredentials()
    if (!force && this.session && this.canUseSession(this.session)) return this.session
    if (this.loginPromise) return this.loginPromise

    const credentials = this.readCredentials()
    const credentialVersion = this.credentialVersion
    this.authStatus = { state: "authenticating", username: credentials.username.trim() }
    const loginPromise = this.login(credentials, credentialVersion)
    this.loginPromise = loginPromise
    const clearLogin = () => {
      if (this.loginPromise === loginPromise) this.loginPromise = null
    }
    void loginPromise.then(clearLogin, clearLogin)
    return loginPromise
  }

  private async authenticateAfterFailure(failedToken: string): Promise<AdminSession> {
    if (this.session && this.session.token !== failedToken && this.canUseSession(this.session)) {
      return this.session
    }
    this.session = null
    return this.authenticate(true)
  }

  private canUseSession(session: AdminSession): boolean {
    return this.now() < session.refreshAt
  }

  private async login(
    credentials: CatalogAdminCredentials,
    credentialVersion: number,
  ): Promise<AdminSession> {
    const url = new URL("/admin/v1/auth/login", `${normalizeBaseUrl(credentials.baseUrl)}/`)
    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          accept: "application/json, text/plain, */*",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          username: credentials.username.trim(),
          password: credentials.password,
        }),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.authStatus = { state: "error", error: `管理端登录失败：${message}` }
      throw new Error(this.authStatus.error)
    }

    const text = await response.text()
    const { payload } = parsePayload<LoginResult>(text, response.status, "管理端登录失败")
    if (!response.ok || !payload || payload.code !== 0) {
      const message = payload?.message || `HTTP ${response.status}`
      this.authStatus = { state: "error", error: `管理端登录失败：${message}` }
      throw new CatalogAdminApiError("管理端登录失败", response.status, payload?.code, message)
    }
    if (!payload.data?.token || !Number.isFinite(Number(payload.data.expiresIn))) {
      this.authStatus = { state: "error", error: "管理端登录失败：登录响应缺少 token 或有效期" }
      throw new Error(this.authStatus.error)
    }
    if (credentialVersion !== this.credentialVersion) {
      throw new Error("管理端登录配置已变化，请重试")
    }

    const issuedAt = this.now()
    const lifetime = Math.max(0, Number(payload.data.expiresIn)) * 1000
    const refreshLead = Math.min(maximumRefreshLeadMs, lifetime * 0.1)
    const session: AdminSession = {
      token: payload.data.token,
      expiresAt: issuedAt + lifetime,
      refreshAt: issuedAt + Math.max(0, lifetime - refreshLead),
      username: payload.data.username || credentials.username.trim(),
    }
    this.session = session
    this.authStatus = {
      state: "authenticated",
      username: session.username,
      expiresAt: new Date(session.expiresAt).toISOString(),
    }
    return session
  }

  private readCredentials(): CatalogAdminCredentials {
    const credentials = this.options.getCredentials()
    if (!normalizeBaseUrl(credentials.baseUrl)) throw new Error("请先配置剧目素材接口地址")
    if (!credentials.username.trim()) throw new Error("请先配置管理端账号")
    if (!credentials.password) throw new Error("请先配置管理端密码")
    return credentials
  }

  private async request<T>(pathname: string, options: RequestOptions): Promise<T> {
    if (options.miniAppId !== undefined && !options.miniAppId) {
      throw new Error("请先选择要管理的小程序")
    }
    let session = await this.authenticate()
    const url = new URL(pathname, `${normalizeBaseUrl(this.options.getCredentials().baseUrl)}/`)

    for (let attempt = 0; attempt < 2; attempt += 1) {
      options.signal?.throwIfAborted()
      const headers = new Headers(options.headers)
      headers.set("accept", "application/json, text/plain, */*")
      headers.set("authorization", `Bearer ${session.token}`)
      if (options.miniAppId) {
        headers.set("X-Mini-App-Id", options.miniAppId)
        headers.set("X-Operator", session.username)
      }

      let response: Response
      try {
        response = await this.fetchImpl(url, {
          method: options.method,
          headers,
          body: options.body,
          signal: options.signal,
        })
      } catch (error) {
        if (options.signal?.aborted) throw error
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`${options.action}：${message}`)
      }

      const text = await response.text()
      const { payload } = parsePayload<T>(text, response.status, options.action)
      const failed = !response.ok || !payload || payload.code !== 0
      if (
        failed
        && attempt === 0
        && !options.signal?.aborted
        && isAuthFailure(response.status, payload?.code)
      ) {
        session = await this.authenticateAfterFailure(session.token)
        continue
      }
      if (failed) {
        const message = payload?.message || `HTTP ${response.status}`
        throw new CatalogAdminApiError(options.action, response.status, payload?.code, message)
      }
      return payload!.data
    }
    throw new Error(`${options.action}：管理端令牌更新后仍无法访问`)
  }

  private syncCredentials(): void {
    const signature = credentialSignature(this.readCredentialsForSync())
    if (signature === this.credentialsSignature) return
    this.credentialsSignature = signature
    this.credentialVersion += 1
    this.session = null
    this.loginPromise = null
    this.authStatus = { state: "idle" }
  }

  private readCredentialsForSync(): CatalogAdminCredentials {
    return this.options.getCredentials()
  }
}
