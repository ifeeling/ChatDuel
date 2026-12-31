// Kimi 网页版（https://www.kimi.com/）适配器。
// 来历：ifeeling/ChatDuel-extension-private#53｜依据：/tmp/chatduel-probe-53/report.md 真机探针实测。
//
// 实测要点：
// - 输入框为 div.chat-input-editor[contenteditable="true"][role="textbox"]；
//   只执行单遍 document.execCommand('insertText')，严禁再补发带 data: text 的 InputEvent（否则双写两遍）。
// - 跨源 iframe 严禁无条件主动 focus()（仅在无焦点 fallback 分支里防滚动尝试一次）。
// - 发送优先 Enter，兼容纯图标发送按钮兜底，并结合停止按钮/清空/消息增量/URL 跳转确认。
// - 附件上传（PNG + TXT/PDF）走 input[type="file"].hidden-input 的 direct-input，失败再退回 paste。
// - 正文锁定 div.markdown-container > div.markdown，剥离思考块，且不扫首页全局 [class*="source" i]。

import type { AIAdapter, AdapterDiagnostics, AdapterSendInternals } from '../base'
import { emitDiagnostic } from '../shared/diagnostics'
import { attachFileWithFallback } from '../shared/attachment-evidence'
import { waitForSendAccepted } from '../shared/dom-write'
import {
  activateControl,
  dispatchEnter,
  hasStopGeneratingButton,
  isVisibleElement,
  normalizeText,
  writeNativeTextareaValue,
} from '../shared/ds-doubao-shared'
import { closestDeep, parentAcross, querySelectorAllDeep, queryVisibleDeep } from '../shared/deep-query'
import { createResponseCursor } from '../shared/response-cursor'
import { locateComposerInput, temporarilyUnclipComposer } from '../../content-scripts/native-composer-visibility'
import type { ConversationState } from '../../types'
import { mergeSelectorOverrides, type SelectorOverrideMap } from '../../lib/remote-selector-config'
import { cloneWithoutThinking, elementToMarkdownText, stripThinkingNodes } from '../../lib/dom-response-text'
import selectorsJson from './selectors.json'

type KimiSelectors = typeof selectorsJson.selectors
const DEFAULT_SELECTORS = selectorsJson.selectors
export const KIMI_SELECTOR_VERSION = selectorsJson.version

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const KIMI_THINKING_ANCESTOR_SELECTOR = [
  '.process-flow__header',
  '.process-flow__section',
  '.thinking-container',
  '[class*="thinking-container" i]',
  '[class*="thinking-content" i]',
  '[class*="thinking-box" i]',
  '[class*="thought-container" i]',
  '[class*="thought-content" i]',
  '[class*="thought-box" i]',
  '[class*="think-summary" i]',
  '[class*="reasoning" i]',
  'details',
].join(', ')
const KIMI_NOISE_SELECTOR = [
  KIMI_THINKING_ANCESTOR_SELECTOR,
  '[role="toolbar"]',
  '[class*="action-bar" i]',
  '[class*="segment-assistant-actions" i]',
].join(', ')
const KIMI_ACTION_BAR_SELECTOR = [
  '[role="toolbar"]',
  '[class*="action-bar" i]',
  '[class*="segment-assistant-actions" i]',
  'button.speech-button',
  'button[aria-label*="朗读"]',
  'button[aria-label*="复制"]',
  'button[aria-label*="Copy" i]',
  'button[aria-label*="重新生成"]',
  'button[aria-label*="Regenerate" i]',
  'button[aria-label*="赞"]',
].join(', ')
// 思考/搜索中状态指示器（仅在 activeSend 且尚无正式正文、且无完成动作栏时用于活跃兜底）。
const KIMI_ACTIVE_THINKING_STATUS_SELECTOR = [
  '.process-flow__status',
  '.process-flow__header',
  '[class*="thinking-status" i]',
  '[class*="search-status" i]',
].join(', ')
const KIMI_ACTIVE_THINKING_TEXT_RE = /思考中|正在思考|深度思考中|搜索中|正在搜索|联网搜索|thinking|searching/i
// 一旦文案表明思考或搜索已结束，绝不可再据此误报为活跃生成态。
const KIMI_COMPLETED_THINKING_TEXT_RE = /思考已完成|已完成思考|已思考|已联网搜索|搜索已完成|已完成联网搜索|搜索完成|已完成搜索|thought for|finished thinking|done thinking/i
const KIMI_ATTACHMENT_PREVIEW_SELECTOR = [
  '[class*="file-item" i]',
  '[class*="attachment" i]',
  '[class*="upload" i]',
  'img[src^="blob:"]',
  'img[src^="data:"]',
].join(', ')
const KIMI_UPLOAD_SPINNER_SELECTOR = [
  '[class*="uploading" i]',
  '[class*="upload-loading" i]',
  '[class*="progress" i][aria-busy="true"]',
].join(', ')
const KIMI_EXCLUDE_BUTTON_RE = /attach|upload|file|voice|mic|plus|add|stop|cancel|快速|进阶|附件|上传|文件|语音|麦克风|停止|取消/i
const KIMI_STOP_MARKER_RE = /stop|cancel|停止|取消/i
const KIMI_RESPONSE_QUIET_MS = 2000

function splitSelectors(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function isButtonDisabled(btn: HTMLElement): boolean {
  if (btn instanceof HTMLButtonElement && btn.disabled) return true
  if (btn.getAttribute('aria-disabled') === 'true' || btn.dataset.disabled === 'true') return true
  // 补认 .disabled 类；严禁检查 computedStyle.pointerEvents === 'none'，否则隐藏态 .chat-editor 会误杀全部按钮。
  return btn.classList.contains('disabled') || Boolean(btn.closest('.disabled'))
}

function isStopMarker(el: HTMLElement): boolean {
  const marker = [
    el.getAttribute('aria-label') ?? '',
    el.getAttribute('title') ?? '',
    el.getAttribute('data-testid') ?? '',
  ].join(' ')
  return KIMI_STOP_MARKER_RE.test(marker)
}

function selectAllEditableContents(el: HTMLElement): void {
  const selection = el.ownerDocument.getSelection?.()
  if (!selection) return
  const range = el.ownerDocument.createRange()
  range.selectNodeContents(el)
  selection.removeAllRanges()
  selection.addRange(range)
}

function focusAndPlaceCaretAtEnd(el: HTMLElement): void {
  try {
    el.focus({ preventScroll: true })
  } catch {
    // 跨源 iframe 可能拦截主动 focus
  }
  const selection = el.ownerDocument.getSelection?.()
  if (!selection) return
  try {
    const range = el.ownerDocument.createRange()
    range.selectNodeContents(el)
    range.collapse(false)
    selection.removeAllRanges()
    selection.addRange(range)
  } catch {
    // 选区建立失败时保留后续 Enter / 按钮兜底
  }
}

function readEditableText(el: HTMLElement): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.value
  return (el.textContent ?? '').replace(/\u200b/g, '')
}

function isLexicalEditor(el: HTMLElement): boolean {
  return el.getAttribute('data-lexical-editor') === 'true'
}

function editableTextMatches(current: string, expected: string): boolean {
  if (expected.length === 0) return current.trim() === ''
  if (current.includes(expected)) return true
  const collapse = (raw: string) => raw.replace(/\u200b/g, '').replace(/\s+/g, ' ').trim()
  if (collapse(current).includes(collapse(expected))) return true
  // Lexical 会把多行文本拆成多个 <p> 节点，textContent 拼接后可能不含换行符。
  const compact = (raw: string) => raw.replace(/[\u200b\s]+/g, '')
  const compactExpected = compact(expected)
  return compactExpected.length > 0 && compact(current).includes(compactExpected)
}

async function waitForEditableTextMatch(el: HTMLElement, text: string, maxMs = 400): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    const current = readEditableText(el)
    if (editableTextMatches(current, text)) return true
    await sleep(25)
  }
  return editableTextMatches(readEditableText(el), text)
}

async function tryExecCommandInsert(el: HTMLElement, text: string): Promise<boolean> {
  if (typeof document.execCommand !== 'function') return false
  try {
    selectAllEditableContents(el)
    const ok = document.execCommand('insertText', false, text)
    if (!ok) return false
    const current = readEditableText(el)
    if (editableTextMatches(current, text)) return true
    // 真机实测（#53 M2B）：Kimi 使用 Lexical 编辑器（data-lexical-editor="true"），
    // execCommand('insertText') 会同步返回 true，但 DOM 文本要等异步 reconciler 提交后才出现；
    // 此时绝不能立即重跑第二遍 execCommand，否则会双写两遍。
    if (isLexicalEditor(el)) {
      if (await waitForEditableTextMatch(el, text, 400)) return true
      // 超时仍未精准匹配时，若编辑框实际有内容则视为已接收防双写；完全为空则返 false 让外层重试/降级。
      const finalText = readEditableText(el).trim()
      return text.length === 0 ? finalText === '' : finalText.length > 0
    }
    return false
  } catch {
    return false
  }
}

/**
 * Kimi 专用单遍写入：
 * 1) 优先无 focus 执行单遍 document.execCommand('insertText')，严禁补发带 data: text 的 InputEvent（防双写）；
 * 2) 若未生效且非 Lexical 已接收态，再防滚动 focus 一次后重跑单遍 execCommand；
 * 3) 若 execCommand 不可用（如 jsdom 单测），降级写 textContent 并派发普通 Event('input')（不带 data）。
 */
async function writeKimiComposer(el: HTMLElement, text: string): Promise<void> {
  const restoreClip = temporarilyUnclipComposer(el)
  try {
    if (el instanceof HTMLTextAreaElement) {
      writeNativeTextareaValue(el, text)
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return
    }

    if (await tryExecCommandInsert(el, text)) return

    try {
      el.focus({ preventScroll: true })
    } catch {
      // 跨源 iframe 可能拦截主动 focus
    }
    if (await tryExecCommandInsert(el, text)) return

    el.textContent = text
    el.dispatchEvent(new Event('input', { bubbles: true }))
  } finally {
    restoreClip()
  }
}

function findComposerContainer(box: HTMLElement | null): HTMLElement | null {
  if (!box) return null
  const parent = parentAcross(box)
  return (
    closestDeep(box, '.chat-editor')
    ?? closestDeep(box, '.chat-input-box')
    ?? closestDeep(box, 'form')
    ?? (parent ? parentAcross(parent) : null)
    ?? parent
  )
}

function composerHasPendingContent(selectors: KimiSelectors): boolean {
  const box = locateComposerInput(selectors.inputBox)
  const text = box ? readEditableText(box).trim() : ''
  if (text.length > 0) return true
  const container = findComposerContainer(box)
  return !!container && !!container.querySelector(KIMI_ATTACHMENT_PREVIEW_SELECTOR)
}

function findSendButton(selectors: KimiSelectors): HTMLElement | null {
  const explicit = queryVisibleDeep<HTMLElement>(selectors.sendButton)
  if (explicit && isVisibleElement(explicit) && !isButtonDisabled(explicit)) return explicit

  const box = locateComposerInput(selectors.inputBox)
  const container = findComposerContainer(box)
  if (!container) return null

  // 第 2 阶：兼容首页纯 div.send-button-container 图标按钮（无内层 <button>），含 <button> 时仍优先选 <button>。
  const sendContainers = querySelectorAllDeep<HTMLElement>(container, 'div.send-button-container:not(.stop)')
  for (const wrapper of sendContainers) {
    if (!isVisibleElement(wrapper) || wrapper.classList.contains('stop')) continue
    const innerButtons = querySelectorAllDeep<HTMLElement>(wrapper, 'button, [role="button"]')
    if (innerButtons.length > 0) {
      const enabledInner = innerButtons.find((btn) => isVisibleElement(btn) && !isButtonDisabled(btn) && !isStopMarker(btn))
      if (enabledInner) return enabledInner
      continue
    }
    if (!isButtonDisabled(wrapper) && !isStopMarker(wrapper)) return wrapper
  }

  // 第 3 阶：原有 container 内 button / [role="button"] 倒序排除辅助控件兜底。
  const buttons = querySelectorAllDeep<HTMLElement>(container, 'button, [role="button"]')
  for (let i = buttons.length - 1; i >= 0; i -= 1) {
    const btn = buttons[i]
    if (!isVisibleElement(btn) || isButtonDisabled(btn)) continue
    const marker = [
      btn.getAttribute('aria-label') ?? '',
      btn.getAttribute('title') ?? '',
      btn.getAttribute('data-testid') ?? '',
      btn.className?.toString() ?? '',
      btn.textContent ?? '',
    ].join(' ')
    if (KIMI_EXCLUDE_BUTTON_RE.test(marker)) continue
    return btn
  }
  return null
}

function hasSendButtonCandidate(selectors: KimiSelectors, container: HTMLElement): boolean {
  if (querySelectorAllDeep<HTMLElement>(document, selectors.sendButton).length > 0) return true
  if (querySelectorAllDeep<HTMLElement>(container, 'div.send-button-container').length > 0) return true
  return querySelectorAllDeep<HTMLElement>(container, 'button, [role="button"]').some((btn) => {
    const marker = [
      btn.getAttribute('aria-label') ?? '',
      btn.getAttribute('title') ?? '',
      btn.getAttribute('data-testid') ?? '',
      btn.className?.toString() ?? '',
      btn.textContent ?? '',
    ].join(' ')
    return !KIMI_EXCLUDE_BUTTON_RE.test(marker)
  })
}

function extractKimiResponseText(el: HTMLElement): string {
  const clone = el.cloneNode(true) as HTMLElement
  clone.querySelectorAll(KIMI_NOISE_SELECTOR).forEach((node) => node.remove())
  const probe = clone.cloneNode(true) as HTMLElement
  probe.querySelectorAll('button, svg, img, style, script').forEach((node) => node.remove())
  const remaining = (probe.textContent ?? '').replace(/^(?:思考已完成|已完成思考|思考中|正在思考)\s*/i, '').trim()
  if (!remaining) return ''
  const cleaned = elementToMarkdownText(cloneWithoutThinking(stripThinkingNodes(clone)))
  return cleaned.replace(/^(?:思考已完成|已完成思考|思考中|正在思考)\s*\n*/i, '').trim()
}

function queryResponseCandidates(selectors: KimiSelectors): HTMLElement[] {
  const raw = querySelectorAllDeep<HTMLElement>(document, selectors.lastResponse)
    .filter((el) => isVisibleElement(el))
    .filter((el) => !closestDeep(el, KIMI_THINKING_ANCESTOR_SELECTOR))
    .filter((el) => !closestDeep(el, selectors.userMessage))

  // 若同时匹配到外层 div.markdown-container 与内层 div.markdown，只保留最内层节点防重复计数。
  return raw.filter((el) => !raw.some((other) => other !== el && el.contains(other)))
}

function isSpecificKimiChatUrl(href: string): boolean {
  try {
    const parsed = new URL(href)
    return /^\/chat\/[^/]+/.test(parsed.pathname)
  } catch {
    return false
  }
}

function hasVisibleStopButton(selectors: KimiSelectors): boolean {
  // 双保险：除合并后的 stopButton 选择器外，内置兜底纯 div.send-button-container.stop，
  // 防止浏览器缓存的旧版远端配置（如 2026.12.1）覆写 S.stopButton 导致漏检。
  return hasStopGeneratingButton(selectors, { requireVisible: true, textFallback: false })
    || querySelectorAllDeep<HTMLElement>(document, 'div.send-button-container.stop').some(isVisibleElement)
}

function hasVisibleContinueButton(selectors: KimiSelectors): boolean {
  return querySelectorAllDeep<HTMLElement>(document, selectors.continueButton).some(isVisibleElement)
}

function hasVisibleCompletionActionBarInSegment(
  segment: HTMLElement,
  excludeEl?: HTMLElement | null,
): boolean {
  return querySelectorAllDeep<HTMLElement>(segment, KIMI_ACTION_BAR_SELECTOR)
    .some((node) => isVisibleElement(node) && !excludeEl?.contains(node))
}

function hasVisibleCompletionActionBar(el: HTMLElement): boolean {
  const segment = closestDeep(el, '.segment-assistant') ?? closestDeep(el, '.segment-container') ?? parentAcross(el)
  if (!segment) return false
  return hasVisibleCompletionActionBarInSegment(segment, el)
}

function findLatestAssistantSegment(): HTMLElement | null {
  const segments = querySelectorAllDeep<HTMLElement>(document, '.segment-assistant').filter(isVisibleElement)
  if (segments.length > 0) return segments[segments.length - 1]
  const flows = querySelectorAllDeep<HTMLElement>(document, '.process-flow').filter(isVisibleElement)
  return flows.length > 0 ? flows[flows.length - 1] : null
}

async function waitForUploadReady(selectors: KimiSelectors, maxMs = 8000): Promise<void> {
  const box = locateComposerInput(selectors.inputBox)
  const container = findComposerContainer(box)
  if (!container) return
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    const uploading = container.querySelector(KIMI_UPLOAD_SPINNER_SELECTOR)
    if (!uploading) {
      if (!hasSendButtonCandidate(selectors, container) || Boolean(findSendButton(selectors))) return
    }
    await sleep(100)
  }
}

export function createKimiAdapter(selectorOverrides?: SelectorOverrideMap): AIAdapter & AdapterSendInternals {
  const S = mergeSelectorOverrides(DEFAULT_SELECTORS, selectorOverrides) as KimiSelectors
  const responseCursor = createResponseCursor()
  let activeSend: {
    lastObservedResponse: string
    lastResponseChangeAt: number
    completed: boolean
    completionActionBarDetected: boolean
  } | null = null

  function isSendAccepted(
    initialBox: HTMLElement,
    userCountBefore: number,
    responseCountBefore: number,
    hrefBefore: string,
  ): boolean {
    if (hasVisibleStopButton(S)) return true
    if (document.querySelectorAll(S.userMessage).length > userCountBefore) return true
    if (queryResponseCandidates(S).length > responseCountBefore) return true
    if (location.href !== hrefBefore && isSpecificKimiChatUrl(location.href)) return true
    if (!initialBox.isConnected) {
      const liveBox = locateComposerInput(S.inputBox)
      return !liveBox || readEditableText(liveBox).trim().length === 0
    }
    return readEditableText(initialBox).trim().length === 0 && !composerHasPendingContent(S)
  }

  function latestResponseText(): string {
    const candidates = responseCursor.sinceAnchor(queryResponseCandidates(S))
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const text = extractKimiResponseText(candidates[i])
      if (text) return text
    }
    return ''
  }

  function latestResponseElement(): HTMLElement | null {
    const candidates = responseCursor.sinceAnchor(queryResponseCandidates(S))
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      if (extractKimiResponseText(candidates[i])) return candidates[i]
    }
    return candidates[candidates.length - 1] ?? null
  }

  function hasVisibleActiveThinkingSignal(allResponses: HTMLElement[]): boolean {
    const segment = findLatestAssistantSegment()
    if (!segment) return false
    // 防止在尚无新回答节点时误读上一轮旧回答里的思考折叠块。
    const newResponses = responseCursor.sinceAnchor(allResponses)
    if (allResponses.some((el) => segment.contains(el) && !newResponses.includes(el))) {
      return false
    }
    // 铁律：一旦最新助手块已有可见完成动作栏，绝不可误报为思考/生成中。
    if (hasVisibleCompletionActionBarInSegment(segment)) return false
    const statusNodes = querySelectorAllDeep<HTMLElement>(segment, KIMI_ACTIVE_THINKING_STATUS_SELECTOR)
      .filter(isVisibleElement)
    for (const node of statusNodes) {
      const text = (node.textContent ?? '').trim()
      if (!text || KIMI_COMPLETED_THINKING_TEXT_RE.test(text)) continue
      if (KIMI_ACTIVE_THINKING_TEXT_RE.test(text)) return true
    }
    return querySelectorAllDeep<HTMLElement>(segment, '[aria-busy="true"]').some(isVisibleElement)
  }

  return {
    async writeText(text: string) {
      const box = locateComposerInput(S.inputBox)
      if (!box) throw new Error('kimi input box not found')
      await writeKimiComposer(box, text)
    },

    async triggerSend() {
      const box = locateComposerInput(S.inputBox)
      if (box) {
        const userCountBefore = document.querySelectorAll(S.userMessage).length
        const responseCountBefore = queryResponseCandidates(S).length
        const hrefBefore = location.href
        dispatchEnter(box, 'keydown-keypress-keyup')
        if (await waitForSendAccepted(
          () => isSendAccepted(box, userCountBefore, responseCountBefore, hrefBefore),
          1200,
        )) return
      }
      const btn = findSendButton(S)
      if (!btn) throw new Error('kimi send button not found')
      activateControl(btn)
    },

    async sendMessage(text: string, image?: File, diagnostics?: AdapterDiagnostics) {
      responseCursor.remember(
        queryResponseCandidates(S),
        (el) => extractKimiResponseText(el as HTMLElement).length > 0,
      )
      const inputCharacterCount = text.length
      const box = locateComposerInput(S.inputBox)
      if (!box) {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'input-locate', stage: 'failed', eventStatus: 'failed',
          runOutcome: 'failed', errorCode: 'input-box-not-found', inputCharacterCount,
        })
        throw new Error('kimi input box not found')
      }
      emitDiagnostic(diagnostics, {
        component: 'platform-adapter', operation: 'input-locate', stage: 'located', eventStatus: 'succeeded',
        inputCharacterCount,
      })
      try {
        await writeKimiComposer(box, text)
      } catch {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'input-write', stage: 'failed', eventStatus: 'failed',
          runOutcome: 'failed', errorCode: 'input-write-failed', inputCharacterCount,
        })
        throw new Error('input write failed')
      }
      emitDiagnostic(diagnostics, {
        component: 'platform-adapter', operation: 'input-write', stage: 'written', eventStatus: 'succeeded',
        inputCharacterCount,
      })
      await sleep(50)
      if (image) {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'attachment-prepare', stage: 'preparing', eventStatus: 'observed',
          hasAttachment: true,
        })
        try {
          await this.attachImage(image)
          await waitForUploadReady(S)
        } catch {
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter', operation: 'attachment-prepare', stage: 'failed', eventStatus: 'failed',
            runOutcome: 'failed', errorCode: 'attachment-preparation-timeout', hasAttachment: true,
          })
          throw new Error('attachment preparation failed')
        }
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'attachment-prepare', stage: 'prepared', eventStatus: 'succeeded',
          hasAttachment: true,
        })
      } else {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'attachment-prepare', stage: 'skipped', eventStatus: 'skipped',
          hasAttachment: false,
        })
      }

      const userCountBefore = document.querySelectorAll(S.userMessage).length
      const responseCountBefore = queryResponseCandidates(S).length
      const hrefBefore = location.href

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const activeBox = box.isConnected ? box : locateComposerInput(S.inputBox)
        if (activeBox) {
          const restoreClip = temporarilyUnclipComposer(activeBox)
          try {
            if (image || attempt > 1) focusAndPlaceCaretAtEnd(activeBox)
            dispatchEnter(activeBox, 'keydown-keypress-keyup')
          } finally {
            restoreClip()
          }
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter', operation: 'send-click', stage: 'clicked', eventStatus: 'succeeded',
            retryNumber: attempt,
          })
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter', operation: 'send-ack', stage: 'waiting', eventStatus: 'observed',
            retryNumber: attempt,
          })
          if (await waitForSendAccepted(
            () => isSendAccepted(box, userCountBefore, responseCountBefore, hrefBefore),
            1200,
          )) {
            activeSend = {
              lastObservedResponse: '',
              lastResponseChangeAt: Date.now(),
              completed: false,
              completionActionBarDetected: false,
            }
            emitDiagnostic(diagnostics, {
              component: 'platform-adapter', operation: 'send-ack', stage: 'accepted', eventStatus: 'succeeded',
              retryNumber: attempt, retryCount: attempt,
            })
            return
          }
        }
        const btn = findSendButton(S)
        if (btn) {
          const restoreBtnClip = temporarilyUnclipComposer(btn)
          try {
            activateControl(btn)
          } finally {
            restoreBtnClip()
          }
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter', operation: 'send-click', stage: 'clicked', eventStatus: 'succeeded',
            retryNumber: attempt,
          })
          if (await waitForSendAccepted(
            () => isSendAccepted(box, userCountBefore, responseCountBefore, hrefBefore),
            1200,
          )) {
            activeSend = {
              lastObservedResponse: '',
              lastResponseChangeAt: Date.now(),
              completed: false,
              completionActionBarDetected: false,
            }
            emitDiagnostic(diagnostics, {
              component: 'platform-adapter', operation: 'send-ack', stage: 'accepted', eventStatus: 'succeeded',
              retryNumber: attempt, retryCount: attempt,
            })
            return
          }
        }
        await sleep(250)
      }

      emitDiagnostic(diagnostics, {
        component: 'platform-adapter', operation: 'send-ack', stage: 'failed', eventStatus: 'failed',
        runOutcome: 'failed', errorCode: 'message-not-accepted', retryCount: 3,
      })
      throw new Error('message was not accepted by Kimi composer')
    },

    async attachImage(file: File) {
      const composer = locateComposerInput(S.inputBox)
      if (await attachFileWithFallback(file, composer, {
        strategy: 'input-then-paste',
        evidenceWaitMs: 5000,
        inputOptions: {
          maxMs: 3000,
          candidates: splitSelectors(S.fileInput),
          recurseIframes: true,
          dispatchInputEvent: true,
        },
      })) return
      throw new Error('kimi file upload failed')
    },

    async getLastResponse() {
      if (activeSend?.completed) return activeSend.lastObservedResponse
      return latestResponseText()
    },

    async getConversationState(): Promise<ConversationState> {
      const allResponses = queryResponseCandidates(S)
      const assistantCount = allResponses.length
      if (!locateComposerInput(S.inputBox) && assistantCount === 0) {
        return { status: 'error', errorMessage: 'Kimi 输入框未识别', stopButtonDetected: false, assistantCount }
      }
      if (activeSend?.completed) {
        return {
          status: 'finished',
          lastResponse: activeSend.lastObservedResponse,
          stopButtonDetected: false,
          completionActionBarDetected: activeSend.completionActionBarDetected,
          assistantCount,
        }
      }

      const lastEl = latestResponseElement()
      const lastResponse = latestResponseText()
      if (hasVisibleStopButton(S)) {
        if (activeSend && lastResponse && lastResponse !== activeSend.lastObservedResponse) {
          activeSend.lastObservedResponse = lastResponse
          activeSend.lastResponseChangeAt = Date.now()
        }
        return { status: 'streaming', lastResponse, stopButtonDetected: true, assistantCount }
      }
      if (hasVisibleContinueButton(S)) {
        return { status: 'paused', lastResponse, stopButtonDetected: false, assistantCount }
      }

      if (activeSend) {
        if (!lastResponse) {
          const thinkingActive = hasVisibleActiveThinkingSignal(allResponses)
          return { status: 'streaming', lastResponse: '', stopButtonDetected: thinkingActive, assistantCount }
        }
        if (lastResponse !== activeSend.lastObservedResponse) {
          activeSend.lastObservedResponse = lastResponse
          activeSend.lastResponseChangeAt = Date.now()
          return { status: 'streaming', lastResponse, stopButtonDetected: false, assistantCount }
        }
        const actionBarVisible = !!lastEl && hasVisibleCompletionActionBar(lastEl)
        if (actionBarVisible || Date.now() - activeSend.lastResponseChangeAt >= KIMI_RESPONSE_QUIET_MS) {
          activeSend.completed = true
          activeSend.completionActionBarDetected = actionBarVisible
          return {
            status: 'finished',
            lastResponse,
            stopButtonDetected: false,
            completionActionBarDetected: actionBarVisible,
            assistantCount,
          }
        }
        return { status: 'streaming', lastResponse, stopButtonDetected: false, assistantCount }
      }

      if (!lastResponse) return { status: 'idle', stopButtonDetected: false, assistantCount }
      return { status: 'finished', lastResponse, stopButtonDetected: false, assistantCount }
    },
  }
}

export { normalizeText }
