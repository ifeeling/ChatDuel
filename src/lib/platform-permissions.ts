// AI 平台按需权限、动态注入脚本与 DNR 规则的单一真相源。
//
// 约束：
//   - 本模块保持纯数据与可注入 API，顶层禁止 import.meta.env / DOM / chrome 副作用，
//     以便 vite.config.ts 在 Node 构建期直接导入共享。
//   - hasPlatformPermission 必须走 chrome.permissions.contains({ origins })，
//     不能使用 getAll().origins.includes(...) 匹配通配符或子域名。
//   - requestOriginsWithUserGesture / requestPlatformPermissionsSync 必须保持非 async
//     同步调用，零前置 await，保住 MV3 浏览器 user gesture 上下文。

import type { AIPlatform } from '../types'

export const NATIVE_COMPOSER_CSS_SRC = 'src/content-scripts/native-composer.css'
export const NATIVE_COMPOSER_CSS_DIST = 'content-scripts/native-composer.css'

/** 为后续扩展至 10+ 平台预留清理余量的 DNR 动态规则 ID 范围（1..32）。 */
export const DNR_CLEANUP_RULE_IDS: readonly number[] = Array.from({ length: 32 }, (_, i) => i + 1)

export interface PlatformDynamicScriptSpec {
  readonly id: string
  readonly srcEntry: string
  readonly distJs: string
  readonly matches: readonly string[]
  readonly world: 'MAIN' | 'ISOLATED'
  readonly runAt: 'document_start' | 'document_idle'
  readonly css?: readonly string[]
  readonly allFrames: true
  readonly persistAcrossSessions: true
}

export interface PlatformDnrSpec {
  readonly ruleId: number
  readonly host: string
}

export interface PlatformPermissionSpec {
  readonly platform: AIPlatform
  readonly origins: readonly string[]
  readonly officialTabPrefixes: readonly string[]
  readonly scripts: readonly PlatformDynamicScriptSpec[]
  readonly dnrRules: readonly PlatformDnrSpec[]
}

export interface PermissionsApi {
  contains(permissions: chrome.permissions.Permissions): Promise<boolean>
  request(permissions: chrome.permissions.Permissions): Promise<boolean>
}

export const PLATFORM_PERMISSION_SPECS: Record<AIPlatform, PlatformPermissionSpec> = {
  chatgpt: {
    platform: 'chatgpt',
    origins: ['https://chatgpt.com/*'],
    officialTabPrefixes: ['https://chatgpt.com/'],
    scripts: [
      {
        id: 'chatduel-chatgpt-main',
        srcEntry: 'src/content-scripts/chatgpt-page-world.ts',
        distJs: 'content-scripts/chatgpt-page-world.js',
        matches: ['https://chatgpt.com/*'],
        world: 'MAIN',
        runAt: 'document_start',
        allFrames: true,
        persistAcrossSessions: true,
      },
      {
        id: 'chatduel-chatgpt-isolated',
        srcEntry: 'src/content-scripts/chatgpt-content.ts',
        distJs: 'content-scripts/chatgpt-content.js',
        matches: ['https://chatgpt.com/*'],
        world: 'ISOLATED',
        runAt: 'document_idle',
        css: [NATIVE_COMPOSER_CSS_DIST],
        allFrames: true,
        persistAcrossSessions: true,
      },
    ],
    dnrRules: [{ ruleId: 1, host: 'chatgpt.com' }],
  },
  gemini: {
    platform: 'gemini',
    origins: ['https://gemini.google.com/*'],
    officialTabPrefixes: ['https://gemini.google.com/'],
    scripts: [
      {
        id: 'chatduel-gemini-isolated',
        srcEntry: 'src/content-scripts/gemini-content.ts',
        distJs: 'content-scripts/gemini-content.js',
        matches: ['https://gemini.google.com/*'],
        world: 'ISOLATED',
        runAt: 'document_idle',
        css: [NATIVE_COMPOSER_CSS_DIST],
        allFrames: true,
        persistAcrossSessions: true,
      },
    ],
    dnrRules: [{ ruleId: 2, host: 'gemini.google.com' }],
  },
  doubao: {
    platform: 'doubao',
    origins: ['https://doubao.com/*', 'https://www.doubao.com/*'],
    officialTabPrefixes: ['https://www.doubao.com/', 'https://doubao.com/'],
    scripts: [
      {
        id: 'chatduel-doubao-isolated',
        srcEntry: 'src/content-scripts/doubao-content.ts',
        distJs: 'content-scripts/doubao-content.js',
        matches: ['https://doubao.com/*', 'https://www.doubao.com/*'],
        world: 'ISOLATED',
        runAt: 'document_idle',
        css: [NATIVE_COMPOSER_CSS_DIST],
        allFrames: true,
        persistAcrossSessions: true,
      },
    ],
    dnrRules: [{ ruleId: 4, host: 'doubao.com' }],
  },
  deepseek: {
    platform: 'deepseek',
    origins: ['https://chat.deepseek.com/*'],
    officialTabPrefixes: ['https://chat.deepseek.com/'],
    scripts: [
      {
        id: 'chatduel-deepseek-isolated',
        srcEntry: 'src/content-scripts/deepseek-content.ts',
        distJs: 'content-scripts/deepseek-content.js',
        matches: ['https://chat.deepseek.com/*'],
        world: 'ISOLATED',
        runAt: 'document_idle',
        css: [NATIVE_COMPOSER_CSS_DIST],
        allFrames: true,
        persistAcrossSessions: true,
      },
    ],
    dnrRules: [{ ruleId: 5, host: 'chat.deepseek.com' }],
  },
  claude: {
    platform: 'claude',
    origins: ['https://claude.ai/*', 'https://*.claude.ai/*'],
    officialTabPrefixes: ['https://claude.ai/'],
    scripts: [
      {
        id: 'chatduel-claude-isolated',
        srcEntry: 'src/content-scripts/claude-content.ts',
        distJs: 'content-scripts/claude-content.js',
        matches: ['https://claude.ai/*', 'https://*.claude.ai/*'],
        world: 'ISOLATED',
        runAt: 'document_idle',
        css: [NATIVE_COMPOSER_CSS_DIST],
        allFrames: true,
        persistAcrossSessions: true,
      },
    ],
    dnrRules: [{ ruleId: 3, host: 'claude.ai' }],
  },
  kimi: {
    platform: 'kimi',
    origins: ['https://www.kimi.com/*', 'https://kimi.com/*'],
    officialTabPrefixes: ['https://www.kimi.com/', 'https://kimi.com/'],
    scripts: [
      {
        id: 'chatduel-kimi-isolated',
        srcEntry: 'src/content-scripts/kimi-content.ts',
        distJs: 'content-scripts/kimi-content.js',
        matches: ['https://www.kimi.com/*', 'https://kimi.com/*'],
        world: 'ISOLATED',
        runAt: 'document_idle',
        css: [NATIVE_COMPOSER_CSS_DIST],
        allFrames: true,
        persistAcrossSessions: true,
      },
    ],
    dnrRules: [{ ruleId: 6, host: 'kimi.com' }],
  },
  qwen: {
    platform: 'qwen',
    origins: ['https://chat.qwen.ai/*'],
    officialTabPrefixes: ['https://chat.qwen.ai/'],
    scripts: [
      {
        id: 'chatduel-qwen-isolated',
        srcEntry: 'src/content-scripts/qwen-content.ts',
        distJs: 'content-scripts/qwen-content.js',
        matches: ['https://chat.qwen.ai/*'],
        world: 'ISOLATED',
        runAt: 'document_idle',
        css: [NATIVE_COMPOSER_CSS_DIST],
        allFrames: true,
        persistAcrossSessions: true,
      },
    ],
    dnrRules: [{ ruleId: 7, host: 'chat.qwen.ai' }],
  },
}

export const PLATFORM_PERMISSION_LIST: readonly PlatformPermissionSpec[] =
  Object.values(PLATFORM_PERMISSION_SPECS)

function uniqueStrings(items: readonly string[]): string[] {
  return [...new Set(items)]
}

export const ALL_OPTIONAL_HOST_PERMISSIONS: readonly string[] = uniqueStrings(
  PLATFORM_PERMISSION_LIST.flatMap((spec) => spec.origins),
)

export const ALL_DYNAMIC_SCRIPT_SPECS: readonly PlatformDynamicScriptSpec[] =
  PLATFORM_PERMISSION_LIST.flatMap((spec) => spec.scripts)

export const ALL_DYNAMIC_SCRIPT_IDS: readonly string[] =
  ALL_DYNAMIC_SCRIPT_SPECS.map((spec) => spec.id)

export function getPlatformPermissionSpec(platform: AIPlatform): PlatformPermissionSpec {
  return PLATFORM_PERMISSION_SPECS[platform]
}

export function getPlatformOrigins(platform: AIPlatform): string[] {
  return [...PLATFORM_PERMISSION_SPECS[platform].origins]
}

export function getPlatformsOrigins(platforms: readonly AIPlatform[]): string[] {
  return uniqueStrings(platforms.flatMap((platform) => PLATFORM_PERMISSION_SPECS[platform].origins))
}

export function getPlatformOfficialTabPrefixes(platform: AIPlatform): string[] {
  return [...PLATFORM_PERMISSION_SPECS[platform].officialTabPrefixes]
}

export function getPlatformScripts(platform: AIPlatform): PlatformDynamicScriptSpec[] {
  return [...PLATFORM_PERMISSION_SPECS[platform].scripts]
}

export function getAuthorizedDynamicScripts(
  platforms: readonly AIPlatform[],
): PlatformDynamicScriptSpec[] {
  const seen = new Set<string>()
  const result: PlatformDynamicScriptSpec[] = []
  for (const platform of platforms) {
    for (const script of PLATFORM_PERMISSION_SPECS[platform].scripts) {
      if (seen.has(script.id)) continue
      seen.add(script.id)
      result.push(script)
    }
  }
  return result
}

export function toRegisteredContentScript(
  spec: PlatformDynamicScriptSpec,
): chrome.scripting.RegisteredContentScript {
  const registered: chrome.scripting.RegisteredContentScript = {
    id: spec.id,
    matches: [...spec.matches],
    js: [spec.distJs],
    world: spec.world,
    runAt: spec.runAt,
    allFrames: spec.allFrames,
    persistAcrossSessions: spec.persistAcrossSessions,
  }
  if (spec.css && spec.css.length > 0) {
    registered.css = [...spec.css]
  }
  return registered
}

function defaultPermissionsApi(): PermissionsApi | undefined {
  return (globalThis as { chrome?: { permissions?: PermissionsApi } }).chrome?.permissions
}

export async function hasPlatformPermission(
  platform: AIPlatform,
  api?: PermissionsApi,
): Promise<boolean> {
  const permissionsApi = api ?? defaultPermissionsApi()
  if (!permissionsApi?.contains) return false
  try {
    return Boolean(await permissionsApi.contains({ origins: getPlatformOrigins(platform) }))
  } catch {
    return false
  }
}

export async function getAllPlatformPermissions(
  platforms: readonly AIPlatform[] = PLATFORM_PERMISSION_LIST.map((spec) => spec.platform),
  api?: PermissionsApi,
): Promise<Record<AIPlatform, boolean>> {
  const entries = await Promise.all(
    platforms.map(async (platform) => [platform, await hasPlatformPermission(platform, api)] as const),
  )
  return Object.fromEntries(entries) as Record<AIPlatform, boolean>
}

export async function getAuthorizedPlatforms(
  platforms: readonly AIPlatform[] = PLATFORM_PERMISSION_LIST.map((spec) => spec.platform),
  api?: PermissionsApi,
): Promise<AIPlatform[]> {
  const states = await getAllPlatformPermissions(platforms, api)
  return platforms.filter((platform) => states[platform])
}

/**
 * 同步发起 host 权限申请（非 async、零前置 await），确保保留浏览器 user gesture。
 */
export function requestOriginsWithUserGesture(
  origins: readonly string[],
  api?: PermissionsApi,
): Promise<boolean> {
  const uniqueOrigins = uniqueStrings(origins)
  if (uniqueOrigins.length === 0) return Promise.resolve(true)
  const permissionsApi = api ?? defaultPermissionsApi()
  if (!permissionsApi?.request) return Promise.resolve(false)
  try {
    return Promise.resolve(permissionsApi.request({ origins: uniqueOrigins })).then(Boolean, () => false)
  } catch {
    return Promise.resolve(false)
  }
}

/**
 * 同步按平台列表发起 host 权限申请（非 async、零前置 await）。
 */
export function requestPlatformPermissionsSync(
  platforms: readonly AIPlatform[],
  api?: PermissionsApi,
): Promise<boolean> {
  return requestOriginsWithUserGesture(getPlatformsOrigins(platforms), api)
}
