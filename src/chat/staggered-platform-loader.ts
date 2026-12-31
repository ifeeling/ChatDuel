// 来历：ifeeling/ChatDuel-extension-private#54｜解决：4～6 格冷启动错峰分批加载，防止同时拉起过多 iframe 争抢主线程与内存｜可删条件：#54 错峰加载策略被替代时可删

import type { AIPlatform } from '../types'

export const STAGGER_THRESHOLD = 4
export const STAGGER_BATCH_SIZE = 2
export const STAGGER_BATCH_DELAY_MS = 400

export interface StaggeredPlatformLoaderOptions {
  threshold?: number
  batchSize?: number
  batchDelayMs?: number
  isCold: (platform: AIPlatform) => boolean
  canLoad: (platform: AIPlatform) => boolean
  loadOne: (platform: AIPlatform) => Promise<void>
}

export interface StaggeredPlatformLoader {
  loadAll: (platforms: readonly AIPlatform[]) => Promise<void>
  loadOne: (platform: AIPlatform) => Promise<void>
  cancelPending: () => void
  dispose: () => void
}

function delayWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(!signal.aborted)
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function createStaggeredPlatformLoader(
  options: StaggeredPlatformLoaderOptions,
): StaggeredPlatformLoader {
  const threshold = options.threshold ?? STAGGER_THRESHOLD
  const batchSize = Math.max(1, options.batchSize ?? STAGGER_BATCH_SIZE)
  const batchDelayMs = Math.max(0, options.batchDelayMs ?? STAGGER_BATCH_DELAY_MS)

  let epoch = 0
  let disposed = false
  let currentController: AbortController | null = null
  const inFlight = new Map<AIPlatform, Promise<void>>()

  function cancelPending(): void {
    epoch += 1
    if (currentController) {
      currentController.abort()
      currentController = null
    }
  }

  function runOne(platform: AIPlatform): Promise<void> {
    if (disposed || !options.canLoad(platform)) return Promise.resolve()
    const existing = inFlight.get(platform)
    if (existing) return existing

    let task: Promise<void>
    try {
      task = Promise.resolve(options.loadOne(platform))
    } catch (error) {
      task = Promise.reject(error)
    }

    const tracked = task.finally(() => {
      if (inFlight.get(platform) === tracked) {
        inFlight.delete(platform)
      }
    })
    inFlight.set(platform, tracked)
    return tracked
  }

  function runSafe(platform: AIPlatform): Promise<void> {
    return runOne(platform).catch(() => {})
  }

  async function loadAll(platforms: readonly AIPlatform[]): Promise<void> {
    if (disposed) return
    cancelPending()
    const myEpoch = epoch
    const controller = new AbortController()
    currentController = controller
    const { signal } = controller

    const unique: AIPlatform[] = []
    const seen = new Set<AIPlatform>()
    for (const platform of platforms) {
      if (seen.has(platform)) continue
      seen.add(platform)
      if (options.canLoad(platform)) unique.push(platform)
    }

    const warm: AIPlatform[] = []
    const cold: AIPlatform[] = []
    for (const platform of unique) {
      if (options.isCold(platform)) cold.push(platform)
      else warm.push(platform)
    }

    const tasks: Array<Promise<void>> = warm.map((platform) => runSafe(platform))

    if (cold.length < threshold) {
      for (const platform of cold) {
        tasks.push(runSafe(platform))
      }
      await Promise.all(tasks)
      if (currentController === controller) currentController = null
      return
    }

    for (let start = 0; start < cold.length; start += batchSize) {
      if (start > 0) {
        const proceeded = await delayWithAbort(batchDelayMs, signal)
        if (!proceeded || disposed || signal.aborted || myEpoch !== epoch) {
          if (currentController === controller) currentController = null
          return
        }
      }
      const batch = cold.slice(start, start + batchSize)
      for (const platform of batch) {
        if (disposed || signal.aborted || myEpoch !== epoch) {
          if (currentController === controller) currentController = null
          return
        }
        if (!options.canLoad(platform)) continue
        tasks.push(runSafe(platform))
      }
    }

    if (disposed || signal.aborted || myEpoch !== epoch) {
      if (currentController === controller) currentController = null
      return
    }
    await Promise.all(tasks)
    if (currentController === controller) currentController = null
  }

  function dispose(): void {
    disposed = true
    cancelPending()
    inFlight.clear()
  }

  return {
    loadAll,
    loadOne: runOne,
    cancelPending,
    dispose,
  }
}
