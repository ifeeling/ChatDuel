// declarativeNetRequest 规则:按已授权平台动态启用,把 AI 平台的
// X-Frame-Options 删掉,把它们 CSP 里的 frame-ancestors 改写为允许
// 被 chrome-extension://* 页面嵌入,这样 chat.html 才能用 iframe 嵌官方页面。
//
// 详见 docs/postmortems/2026-06-09-iframe-no-response.md

import type { AIPlatform } from '../types'
import {
  DNR_CLEANUP_RULE_IDS,
  PLATFORM_PERMISSION_LIST,
} from '../lib/platform-permissions'

type ModifyHeadersRule = chrome.declarativeNetRequest.Rule
const SUB_FRAME = 'sub_frame' as chrome.declarativeNetRequest.ResourceType
const MODIFY_HEADERS = 'modifyHeaders' as chrome.declarativeNetRequest.RuleActionType
const SET_HEADER = 'set' as chrome.declarativeNetRequest.HeaderOperation
const REMOVE_HEADER = 'remove' as chrome.declarativeNetRequest.HeaderOperation

export function getEmbedRuleCleanupIds(): number[] {
  return [...DNR_CLEANUP_RULE_IDS]
}

export function getFrameAncestorsValue(): string {
  return "frame-ancestors 'self' chrome-extension://*"
}

function hostFilter(host: string): string {
  return `||${host}/*`
}

function buildRule(id: number, host: string, frameAncestorsValue: string): ModifyHeadersRule {
  return {
    id,
    priority: 1,
    condition: {
      urlFilter: hostFilter(host),
      resourceTypes: [SUB_FRAME],
    },
    action: {
      type: MODIFY_HEADERS,
      responseHeaders: [
        { header: 'Content-Security-Policy', operation: SET_HEADER, value: frameAncestorsValue },
        { header: 'X-Frame-Options', operation: REMOVE_HEADER },
      ],
    },
  }
}

export function buildEmbedRules(
  frameAncestorsValue: string,
  authorizedPlatforms?: readonly AIPlatform[],
): ModifyHeadersRule[] {
  const allowed = authorizedPlatforms === undefined ? null : new Set(authorizedPlatforms)
  const rules: ModifyHeadersRule[] = []
  for (const spec of PLATFORM_PERMISSION_LIST) {
    if (allowed !== null && !allowed.has(spec.platform)) continue
    for (const dnrRule of spec.dnrRules) {
      rules.push(buildRule(dnrRule.ruleId, dnrRule.host, frameAncestorsValue))
    }
  }
  return rules
}

export async function enableEmbedRules(authorizedPlatforms?: readonly AIPlatform[]): Promise<void> {
  const frameAncestorsValue = getFrameAncestorsValue()
  const addRules = buildEmbedRules(frameAncestorsValue, authorizedPlatforms)
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: getEmbedRuleCleanupIds(),
    addRules,
  })
  const rules = await chrome.declarativeNetRequest.getDynamicRules()
  console.log('[AIChatRoom] embed rules enabled, count =', rules.length)
}

export async function disableEmbedRules(): Promise<void> {
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: getEmbedRuleCleanupIds(),
  })
  console.log('[AIChatRoom] embed rules disabled')
}
