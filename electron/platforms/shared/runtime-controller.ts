class RuntimeStartCancelledError extends Error {
  constructor() {
    super('服务启动已取消')
    this.name = 'RuntimeStartCancelledError'
  }
}

export class RuntimeController<TRuntime extends { stop: () => Promise<void> }> {
  private runtime: TRuntime | null = null
  private runtimeStartedAt: number | null = null
  private starting: Promise<TRuntime> | null = null
  private stopping: Promise<void> | null = null
  private cleanupTarget: TRuntime | null = null

  get startedAt() {
    return this.runtimeStartedAt
  }

  get current() {
    return this.runtime
  }

  get running() {
    return this.runtime !== null
  }

  get startingPromise() {
    return this.starting
  }

  get pendingAction() {
    if (this.starting) return this.stopping ? 'restart' : 'start'
    return this.stopping ? 'stop' : null
  }

  start(factory: () => Promise<TRuntime>): Promise<TRuntime> {
    if (this.runtime) return Promise.resolve(this.runtime)
    if (this.starting) return this.starting

    // A failed cleanup retains its target. Retry it before opening the same profile.
    const cleanup = this.stopping ?? (this.cleanupTarget ? this.stop() : null)
    const startOperation: Promise<TRuntime> = Promise.resolve().then(async () => {
      await cleanup
      if (this.starting !== startOperation) throw new RuntimeStartCancelledError()
      const runtime = await factory()
      if (this.starting !== startOperation) {
        await this.close(runtime)
        throw new RuntimeStartCancelledError()
      }
      this.runtime = runtime
      this.runtimeStartedAt = Date.now()
      return runtime
    }).finally(() => {
      if (this.starting === startOperation) this.starting = null
    })
    this.starting = startOperation
    return startOperation
  }

  async resolveStarting() {
    if (this.starting) await this.starting
    return this.runtime
  }

  replace(factory: () => Promise<TRuntime>) {
    if (this.runtime || (this.starting && !this.stopping)) void this.stop()
    return this.start(factory)
  }

  private async close(runtime: TRuntime) {
    this.cleanupTarget = runtime
    await runtime.stop()
    this.cleanupTarget = null
  }

  stop(): Promise<void> {
    const starting = this.starting
    if (!starting && this.stopping) return this.stopping
    const runtime = this.runtime ?? (this.stopping ? null : this.cleanupTarget)
    if (!starting && !runtime) return Promise.resolve()

    this.starting = null
    this.runtime = null
    this.runtimeStartedAt = null
    const previous = this.stopping
    const operation = (async () => {
      await previous
      if (starting) {
        try { await starting } catch (error) {
          // A factory failure creates no runtime. Failure to close a late
          // runtime does need to reach the caller and remain retryable.
          if (this.cleanupTarget) throw error
        }
      }
      if (runtime) await this.close(runtime)
    })().finally(() => {
      if (this.stopping === operation) this.stopping = null
    })
    this.stopping = operation
    return operation
  }

  stopInBackground() {
    void this.stop().catch(error => console.error('[runtime-controller] background runtime stop failed', error))
  }
}
