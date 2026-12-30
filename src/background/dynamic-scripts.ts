// 按当前已授权 AI 平台同步 MV3 动态 content scripts 与 DNR modifyHeaders 规则。
//
// 关键不变量：
//   1) 所有 sync 调用通过内部串行队列排队执行，避免并发触发 Duplicate script ID。
//   2) 严格先 unregisterContentScripts，再 registerContentScripts。
//   3) 仅当存在活跃 chat 标签页（或显式 forceSyncDnr）时才挂载 DNR 规则；
//      关闭最后一个 chat 标签页时的清理逻辑仍由 embed-rule-lifecycle.ts 驱动。

import type { AIPlatform } from '../types'
import {
  ALL_DYNAMIC_SCRIPT_IDS,
  getAuthorizedDynamicScripts,
  getAuthorizedPlatforms,
  toRegisteredContentScript,
} from '../lib/platform-permissions'
import { disableEmbedRules, enableEmbedRules } from './dnr-rules'

const MANAGED_SCRIPT_ID_SET = new Set<string>(ALL_DYNAMIC_SCRIPT_IDS)
const MANAGED_SCRIPT_ID_PREFIX = 'chatduel-'

export interface SyncRuntimeOptions {
  forceRefreshScripts?: boolean
  forceSyncDnr?: boolean
  cleanupDnrWhenIdle?: boolean
}

export interface SyncRuntimeResult {
  authorizedPlatforms: AIPlatform[]
  registeredIds: string[]
  unregisteredIds: string[]
  dnrSynced: boolean
}

export interface DynamicScriptsSyncDependencies {
  getAuthorizedPlatforms(): Promise<AIPlatform[]>
  getRegisteredContentScripts(): Promise<chrome.scripting.RegisteredContentScript[]>
  registerContentScripts(scripts: chrome.scripting.RegisteredContentScript[]): Promise<void>
  unregisterContentScripts(filter: chrome.scripting.ContentScriptFilter): Promise<void>
  hasActiveChatTabs(): Promise<boolean>
  enableEmbedRules(authorizedPlatforms: readonly AIPlatform[]): Promise<void>
  disableEmbedRules(): Promise<void>
}

export interface PermissionsRuntimeSyncer {
  sync(options?: SyncRuntimeOptions): Promise<SyncRuntimeResult>
}

function isManagedScriptId(id: string): boolean {
  return MANAGED_SCRIPT_ID_SET.has(id) || id.startsWith(MANAGED_SCRIPT_ID_PREFIX)
}

function sameStringArray(a?: readonly string[], b?: readonly string[]): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function scriptsMatch(
  existing: chrome.scripting.RegisteredContentScript,
  desired: chrome.scripting.RegisteredContentScript,
): boolean {
  return (
    existing.id === desired.id
    && sameStringArray(existing.matches, desired.matches)
    && sameStringArray(existing.js, desired.js)
    && sameStringArray(existing.css, desired.css)
    && (existing.runAt ?? 'document_idle') === (desired.runAt ?? 'document_idle')
    && Boolean(existing.allFrames) === Boolean(desired.allFrames)
    && (existing.persistAcrossSessions ?? true) === (desired.persistAcrossSessions ?? true)
    && (existing.world ?? 'ISOLATED') === (desired.world ?? 'ISOLATED')
  )
}

async function runSyncOnce(
  deps: DynamicScriptsSyncDependencies,
  options: SyncRuntimeOptions = {},
): Promise<SyncRuntimeResult> {
  const authorizedPlatforms = await deps.getAuthorizedPlatforms()
  const desiredScripts = getAuthorizedDynamicScripts(authorizedPlatforms).map(toRegisteredContentScript)
  const desiredById = new Map(desiredScripts.map((script) => [script.id, script]))

  const existingManaged = (await deps.getRegisteredContentScripts()).filter((script) => isManagedScriptId(script.id))
  const existingById = new Map(existingManaged.map((script) => [script.id, script]))

  const toUnregister: string[] = []
  const toRegister: chrome.scripting.RegisteredContentScript[] = []

  if (options.forceRefreshScripts) {
    for (const script of existingManaged) toUnregister.push(script.id)
    for (const script of desiredScripts) toRegister.push(script)
  } else {
    for (const script of existingManaged) {
      const desired = desiredById.get(script.id)
      if (!desired || !scriptsMatch(script, desired)) {
        toUnregister.push(script.id)
      }
    }
    for (const script of desiredScripts) {
      const existing = existingById.get(script.id)
      if (!existing || !scriptsMatch(existing, script)) {
        toRegister.push(script)
      }
    }
  }

  if (toUnregister.length > 0) {
    await deps.unregisterContentScripts({ ids: toUnregister })
  }
  if (toRegister.length > 0) {
    await deps.registerContentScripts(toRegister)
  }

  let dnrSynced = false
  const hasActiveChatTabs = options.forceSyncDnr ? true : await deps.hasActiveChatTabs()
  if (options.forceSyncDnr || hasActiveChatTabs) {
    if (authorizedPlatforms.length > 0) {
      await deps.enableEmbedRules(authorizedPlatforms)
    } else {
      await deps.disableEmbedRules()
    }
    dnrSynced = true
  } else if (options.cleanupDnrWhenIdle) {
    await deps.disableEmbedRules()
    dnrSynced = true
  }

  return {
    authorizedPlatforms,
    registeredIds: toRegister.map((script) => script.id),
    unregisteredIds: toUnregister,
    dnrSynced,
  }
}

export function createPermissionsRuntimeSyncer(
  deps: DynamicScriptsSyncDependencies,
): PermissionsRuntimeSyncer {
  let tail: Promise<void> = Promise.resolve()

  return {
    sync(options: SyncRuntimeOptions = {}): Promise<SyncRuntimeResult> {
      const run = tail.then(() => runSyncOnce(deps, options))
      // 单次同步失败只拒当前调用方，不污染队列尾节点导致后续同步永久卡死。
      tail = run.then(() => undefined, () => undefined)
      return run
    },
  }
}

export function createDefaultDynamicScriptsDependencies(
  hasActiveChatTabs: () => Promise<boolean>,
): DynamicScriptsSyncDependencies {
  return {
    getAuthorizedPlatforms: () => getAuthorizedPlatforms(),
    getRegisteredContentScripts: async () => {
      const scripting = (globalThis as { chrome?: { scripting?: typeof chrome.scripting } }).chrome?.scripting
      if (!scripting?.getRegisteredContentScripts) return []
      return scripting.getRegisteredContentScripts()
    },
    registerContentScripts: async (scripts) => {
      const scripting = (globalThis as { chrome?: { scripting?: typeof chrome.scripting } }).chrome?.scripting
      if (!scripting?.registerContentScripts) return
      await scripting.registerContentScripts(scripts)
    },
    unregisterContentScripts: async (filter) => {
      const scripting = (globalThis as { chrome?: { scripting?: typeof chrome.scripting } }).chrome?.scripting
      if (!scripting?.unregisterContentScripts) return
      await scripting.unregisterContentScripts(filter)
    },
    hasActiveChatTabs,
    enableEmbedRules: (authorizedPlatforms) => enableEmbedRules(authorizedPlatforms),
    disableEmbedRules: () => disableEmbedRules(),
  }
}

export function syncPermissionsAndRuntime(
  options: SyncRuntimeOptions,
  deps: DynamicScriptsSyncDependencies,
): Promise<SyncRuntimeResult> {
  return runSyncOnce(deps, options)
}
