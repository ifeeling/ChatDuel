// Qwen 国际版（https://chat.qwen.ai/）适配器。
// 来历：ifeeling/ChatDuel-extension-private#53｜依据：/tmp/chatduel-probe-53/report.md 真机探针实测。
//
// 实测要点：
// - 输入框为 textarea.message-input-textarea，走原生 HTMLTextAreaElement.prototype.value setter + input/change。
// - 发送按钮 button.send-button，停止按钮 button.stop-button。
// - 附件上传（PNG + TXT/PDF）实测 direct-input 对 #filesUpload 无效，必须对 textarea 派发 paste 事件；
//   且 PDF 卡片只渲染 SVG 图标与扩展名/文件名（无新增 <img>），因此依赖升级后的多信号证据检测与 5s 等待。
// - 回答正文锁定 div.qwen-markdown，严格剥离思考块（[class*="think" i] 与“已经完成思考”）。

import type { AIAdapter, AdapterDiagnostics, AdapterSendInternals } from '../base'
import { emitDiagnostic } from '../shared/diagnostics'
import { attachFileWithFallback } from '../shared/attachment-evidence'
import { waitForSendAccepted, writeEditableValue } from '../shared/dom-write'
import {
  activateControl,
  dispatchEnter,
  hasStopGeneratingButton,
  isVisibleElement,
  writeNativeTextareaValue,
} from '../shared/ds-doubao-shared'
import { closestDeep, parentAcross, querySelectorAllDeep, queryVisibleDeep } from '../shared/deep-query'
import { createResponseCursor } from '../shared/response-cursor'
import { locateComposerInput } from '../../content-scripts/native-composer-visibility'
import type { ConversationState } from '../../types'
import { mergeSelectorOverrides, type SelectorOverrideMap } from '../../lib/remote-selector-config'
import { cloneWithoutThinking, elementToMarkdownText, stripThinkingNodes } from '../../lib/dom-response-text'
import selectorsJson from './selectors.json'

type QwenSelectors = typeof selectorsJson.selectors
const DEFAULT_SELECTORS = selectorsJson.selectors
export const QWEN_SELECTOR_VERSION = selectorsJson.version

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const QWEN_THINKING_ANCESTOR_SELECTOR = '[class*="think" i], [class*="thought" i], [class*="reasoning" i], details'
const QWEN_NOISE_SELECTOR = [
  QWEN_THINKING_ANCESTOR_SELECTOR,
  '[role="toolbar"]',
  '[class*="action-bar" i]',
  '[class*="message-footer" i]',
].join(', ')
const QWEN_ACTION_BAR_SELECTOR = [
  '[role="toolbar"]',
  '[class*="action-bar" i]',
  '[class*="message-footer" i]',
  'button[aria-label*="复制"]',
  'button[aria-label*="Copy" i]',
  'button[aria-label*="重新生成"]',
  'button[aria-label*="Regenerate" i]',
].join(', ')
const QWEN_RESPONSE_QUIET_MS = 2000

function splitSelectors(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function isButtonDisabled(btn: HTMLElement): boolean {
  if (btn instanceof HTMLButtonElement && btn.disabled) return true
  return btn.getAttribute('aria-disabled') === 'true' || btn.dataset.disabled === 'true'
}

function readComposerText(el: HTMLElement): string {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) return el.value
  return (el.textContent ?? '').replace(/\u200b/g, '')
}

function writeQwenComposer(el: HTMLElement, text: string): void {
  if (el instanceof HTMLTextAreaElement) {
    writeNativeTextareaValue(el, text)
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return
  }
  writeEditableValue(el, text, 'input-then-beforeinput')
}

function extractQwenResponseText(el: HTMLElement): string {
  const clone = el.cloneNode(true) as HTMLElement
  clone.querySelectorAll(QWEN_NOISE_SELECTOR).forEach((node) => node.remove())
  const probe = clone.cloneNode(true) as HTMLElement
  probe.querySelectorAll('button, svg, img, style, script').forEach((node) => node.remove())
  const remaining = (probe.textContent ?? '').replace(/^(?:已经完成思考|思考已完成|已完成思考|思考中|正在思考)\s*/i, '').trim()
  if (!remaining) return ''
  const cleaned = elementToMarkdownText(cloneWithoutThinking(stripThinkingNodes(clone)))
  return cleaned.replace(/^(?:已经完成思考|思考已完成|已完成思考|思考中|正在思考)\s*\n*/i, '').trim()
}

function queryResponseCandidates(selectors: QwenSelectors): HTMLElement[] {
  const raw = querySelectorAllDeep<HTMLElement>(document, selectors.lastResponse)
    .filter((el) => isVisibleElement(el))
    .filter((el) => !closestDeep(el, QWEN_THINKING_ANCESTOR_SELECTOR))
    .filter((el) => !closestDeep(el, selectors.userMessage))

  return raw.filter((el) => !raw.some((other) => other !== el && el.contains(other)))
}

function hasVisibleStopButton(selectors: QwenSelectors): boolean {
  return hasStopGeneratingButton(selectors, { requireVisible: true, textFallback: false })
}

function hasVisibleContinueButton(selectors: QwenSelectors): boolean {
  return querySelectorAllDeep<HTMLElement>(document, selectors.continueButton).some(isVisibleElement)
}

function hasVisibleCompletionActionBar(el: HTMLElement): boolean {
  const messageRoot = closestDeep(el, '.response-message-content') ?? closestDeep(el, '.chat-message') ?? parentAcross(el)
  if (!messageRoot) return false
  return querySelectorAllDeep<HTMLElement>(messageRoot, QWEN_ACTION_BAR_SELECTOR)
    .some((node) => isVisibleElement(node) && !el.contains(node))
}

function findReadySendButton(selectors: QwenSelectors): HTMLElement | null {
  const btn = queryVisibleDeep<HTMLElement>(selectors.sendButton)
  if (!btn || !isVisibleElement(btn) || isButtonDisabled(btn)) return null
  return btn
}

async function waitForSendButtonReady(selectors: QwenSelectors, maxMs = 8000): Promise<HTMLElement> {
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    const btn = findReadySendButton(selectors)
    if (btn) return btn
    await sleep(100)
  }
  throw new Error('qwen send button is not ready')
}

export function createQwenAdapter(selectorOverrides?: SelectorOverrideMap): AIAdapter & AdapterSendInternals {
  const S = mergeSelectorOverrides(DEFAULT_SELECTORS, selectorOverrides) as QwenSelectors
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
    if (location.href !== hrefBefore && /\/c\/(?:new-chat|[a-f0-9-]+)/i.test(location.href)) return true
    if (!initialBox.isConnected) {
      const liveBox = locateComposerInput(S.inputBox)
      return !liveBox || readComposerText(liveBox).trim().length === 0
    }
    return readComposerText(initialBox).trim().length === 0
  }

  function latestResponseText(): string {
    const candidates = responseCursor.sinceAnchor(queryResponseCandidates(S))
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const text = extractQwenResponseText(candidates[i])
      if (text) return text
    }
    return ''
  }

  function latestResponseElement(): HTMLElement | null {
    const candidates = responseCursor.sinceAnchor(queryResponseCandidates(S))
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      if (extractQwenResponseText(candidates[i])) return candidates[i]
    }
    return candidates[candidates.length - 1] ?? null
  }

  return {
    async writeText(text: string) {
      const box = locateComposerInput(S.inputBox)
      if (!box) throw new Error('qwen input box not found')
      writeQwenComposer(box, text)
    },

    async triggerSend() {
      const btn = await waitForSendButtonReady(S)
      activateControl(btn)
    },

    async sendMessage(text: string, image?: File, diagnostics?: AdapterDiagnostics) {
      responseCursor.remember(
        queryResponseCandidates(S),
        (el) => extractQwenResponseText(el as HTMLElement).length > 0,
      )
      const inputCharacterCount = text.length
      const box = locateComposerInput(S.inputBox)
      if (!box) {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'input-locate', stage: 'failed', eventStatus: 'failed',
          runOutcome: 'failed', errorCode: 'input-box-not-found', inputCharacterCount,
        })
        throw new Error('qwen input box not found')
      }
      emitDiagnostic(diagnostics, {
        component: 'platform-adapter', operation: 'input-locate', stage: 'located', eventStatus: 'succeeded',
        inputCharacterCount,
      })
      try {
        writeQwenComposer(box, text)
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
        let btn: HTMLElement
        try {
          btn = await waitForSendButtonReady(S, 8000)
        } catch {
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter', operation: 'send-click', stage: 'timed-out', eventStatus: 'timed-out',
            runOutcome: 'timed-out', errorCode: 'send-button-not-ready', retryNumber: attempt, timeoutMs: 8_000,
          })
          throw new Error('qwen send button is not ready')
        }
        activateControl(btn)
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

        const liveBox = box.isConnected ? box : locateComposerInput(S.inputBox)
        if (liveBox) {
          dispatchEnter(liveBox, 'keydown-keypress-keyup')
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
      throw new Error('message was not accepted by Qwen composer')
    },

    async attachImage(file: File) {
      const composer = locateComposerInput(S.inputBox)
      // 关键探针实测结论：Qwen #filesUpload 的 direct-input 无效，必须对 textarea 派发 paste 优先。
      if (await attachFileWithFallback(file, composer, {
        strategy: 'paste-then-input',
        evidenceWaitMs: 5000,
        inputOptions: {
          maxMs: 0,
          candidates: splitSelectors(S.fileInput),
          recurseIframes: false,
          dispatchInputEvent: true,
        },
      })) return
      throw new Error('qwen file upload failed')
    },

    async getLastResponse() {
      if (activeSend?.completed) return activeSend.lastObservedResponse
      return latestResponseText()
    },

    async getConversationState(): Promise<ConversationState> {
      const allResponses = queryResponseCandidates(S)
      const assistantCount = allResponses.length
      if (!locateComposerInput(S.inputBox) && assistantCount === 0) {
        return { status: 'error', errorMessage: 'Qwen 输入框未识别', stopButtonDetected: false, assistantCount }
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
          return { status: 'streaming', lastResponse: '', stopButtonDetected: false, assistantCount }
        }
        if (lastResponse !== activeSend.lastObservedResponse) {
          activeSend.lastObservedResponse = lastResponse
          activeSend.lastResponseChangeAt = Date.now()
          return { status: 'streaming', lastResponse, stopButtonDetected: false, assistantCount }
        }
        const actionBarVisible = !!lastEl && hasVisibleCompletionActionBar(lastEl)
        if (actionBarVisible || Date.now() - activeSend.lastResponseChangeAt >= QWEN_RESPONSE_QUIET_MS) {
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
