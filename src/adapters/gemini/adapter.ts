import type { AIAdapter, AdapterDiagnostics, AdapterSendInternals } from '../base'
import { emitDiagnostic } from '../shared/diagnostics'
import { attachImageToFileInput } from '../shared/file-input'
import { attachFileWithFallback } from '../shared/attachment-evidence'
import { waitForSendAccepted } from '../shared/dom-write'
import { activateControl, hasStopGeneratingButton, isVisibleElement } from '../shared/ds-doubao-shared'
import { closestDeep, parentAcross, querySelectorAllDeep, queryVisibleDeep } from '../shared/deep-query'
import { locateComposerInput, temporarilyUnclipComposer } from '../../content-scripts/native-composer-visibility'
import { buildDataTransferFromFile, dispatchPaste } from '../../lib/image-handler'
import type { ConversationState } from '../../types'
import { mergeSelectorOverrides, type SelectorOverrideMap } from '../../lib/remote-selector-config'
import { cloneWithoutThinking, elementToMarkdownText } from '../../lib/dom-response-text'
import selectorsJson from './selectors.json'

type GeminiSelectors = typeof selectorsJson.selectors
const DEFAULT_SELECTORS = selectorsJson.selectors
export const GEMINI_SELECTOR_VERSION = selectorsJson.version
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// gemini.google.com 的输入框是 div.ql-editor(Quill 富文本)。
//
// 【写值】Quill 内部 state 在 JS 内存中,直接 textContent = + dispatch
//  input 事件 Quill 不会同步内部 state。可靠方案:innerHTML 设成 Quill
//  期望的 <p>...</p> 格式 + 派发 inputType: insertFromPaste 的 InputEvent。
//
// 【发送】Gemini 内部 send 监听在 ql-editor 上的 keydown Enter(Quill
//  内部 keydown 驱动),不走 React 18 合成 click 路径。所以:
//  - btn.click() ✗ (React 18 收到 click 但 Quill 内部 state 没同步)
//  - 派发 PointerEvent 序列 ✗
//  - 找 React onClick 直接调 ✗ (onClick 真的只是个 UI 反馈,不是真提交)
//  - 派发 keydown Enter 到 ql-editor ✓ (Quill 立即处理并提交)
// 关键参数:keyCode:13 + which:13 + bubbles:true + composed:true
//
// 详细复盘见 docs/postmortems/2026-06-09-gemini-send-button.md

function writeQuillValue(el: HTMLElement, text: string): void {
  const html = text
    .split('\n')
    .map((line) => (line.length === 0 ? '<p><br></p>' : `<p>${escapeHtml(line)}</p>`))
    .join('')
  el.innerHTML = html
  el.dispatchEvent(
    new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertFromPaste', data: text }),
  )
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// 派发 keydown Enter 触发 Gemini 的 send 监听
function dispatchEnterKey(el: HTMLElement): void {
  // Gemini 是 contenteditable,keydown 派发到它(用户实测有效)
  const init: KeyboardEventInit = {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
    composed: true,
  }
  el.dispatchEvent(new KeyboardEvent('keydown', init))
}





const GEMINI_UPLOAD_PREVIEW_SELECTOR = [
  'img',
  'uploader-file-preview',
  '[class*="file-preview" i]',
  '[class*="image-preview" i]',
  '[class*="thumbnail" i]',
  '[data-testid*="preview" i]',
  '[data-testid*="attachment" i]',
].join(', ')

const GEMINI_STOP_MARKER_RE = /停止|stop/i

function isGeminiButtonDisabled(btn: HTMLElement): boolean {
  if (btn instanceof HTMLButtonElement && btn.disabled) return true
  if (btn.getAttribute('aria-disabled') === 'true' || btn.dataset.disabled === 'true') return true
  return btn.classList.contains('disabled')
}

function isGeminiStopControl(btn: HTMLElement, selectors: GeminiSelectors): boolean {
  if (btn.classList.contains('stop')) return true
  try {
    if (selectors.stopButton && btn.matches(selectors.stopButton)) return true
  } catch {
    // 远程覆盖选择器无效时继续走文案判定
  }
  const marker = `${btn.getAttribute('aria-label') ?? ''} ${btn.textContent ?? ''}`
  return GEMINI_STOP_MARKER_RE.test(marker)
}

function queryGeminiSubmitButtons(selectors: GeminiSelectors, scope: ParentNode = document): HTMLElement[] {
  const candidates = [
    ...querySelectorAllDeep<HTMLElement>(scope, selectors.sendButton),
    ...querySelectorAllDeep<HTMLElement>(scope, 'button.submit'),
  ]
  return [...new Set(candidates)].filter((btn) => isElementAvailable(btn) && !isGeminiStopControl(btn, selectors))
}

function findEnabledGeminiSubmitButton(selectors: GeminiSelectors, scope: ParentNode = document): HTMLElement | null {
  return queryGeminiSubmitButtons(selectors, scope).find(
    (btn) => isVisibleElement(btn) && !isGeminiButtonDisabled(btn),
  ) ?? null
}

function findGeminiPreviewScopes(editor: HTMLElement): ParentNode[] {
  const scopes = new Set<ParentNode>([editor])
  const inputArea = closestDeep(editor, '.input-area-container')
    ?? closestDeep(editor, '#input-engine-container')
    ?? closestDeep(editor, 'input-container')
    ?? closestDeep(editor, 'form')
  if (inputArea) {
    scopes.add(inputArea)
    const parent = parentAcross(inputArea)
    if (
      parent
      && parent !== editor.ownerDocument.body
      && parent !== editor.ownerDocument.documentElement
      && !parent.matches('main')
      && !parent.querySelector('model-response, user-query')
    ) {
      scopes.add(parent)
    }
  }
  return [...scopes]
}

// 把图片以 paste 事件 + clipboardData 方式注入 ql-editor(Quill 接管)
// Gemini 用的是 Quill 富文本,paste 事件会触发 Quill 的内部 paste handler
// (modules/clipboard),handler 会读取 clipboardData 里的 image/* item,
// 转 base64 嵌入 Delta。文档明确支持这条路。
async function pasteImageIntoEditor(file: File, selectors: GeminiSelectors): Promise<boolean> {
  const editor = locateComposerInput(selectors.inputBox)
  if (!editor) return false
  const restoreClip = temporarilyUnclipComposer(editor)
  try {
    // 必须 focus,Quill 的 paste 监听依赖光标位置
    try {
      editor.focus({ preventScroll: true })
    } catch {
      try {
        editor.focus()
      } catch {
        // 跨源 iframe 可能拦截主动 focus
      }
    }
    // 等一个 tick
    await sleep(50)
    dispatchPaste(editor, buildDataTransferFromFile(file))
    return true
  } finally {
    restoreClip()
  }
}

// 等 Gemini 上传流水线跑完。
// 标志: ql-editor 或输入区/兄弟预览容器里出现缩略图，且（无按钮候选或提交按钮变为可用非禁用态）。
async function waitForUploadReady(selectors: GeminiSelectors, maxMs = 8000): Promise<void> {
  const editor = locateComposerInput(selectors.inputBox)
  if (!editor) return
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    const scopes = findGeminiPreviewScopes(editor)
    const hasPreview = scopes.some((scope) => querySelectorAllDeep(scope, GEMINI_UPLOAD_PREVIEW_SELECTOR).length > 0)
    if (hasPreview) {
      const hasSubmitCandidate = queryGeminiSubmitButtons(selectors).length > 0
      if (!hasSubmitCandidate || Boolean(findEnabledGeminiSubmitButton(selectors))) return
    }
    await sleep(100)
  }
}

function editorHasPendingContent(editor: HTMLElement): boolean {
  const text = editor.textContent?.replace(/\u200b/g, '').trim() ?? ''
  return text.length > 0 || !!editor.querySelector('img')
}

const GEMINI_GENERIC_THINKING_SELECTOR = [
  'details',
  '[data-testid*="thinking" i]',
  '[data-testid*="reasoning" i]',
  '[class*="thinking" i]',
  '[class*="reasoning" i]',
  '[aria-label*="thinking" i]',
  '[aria-label*="reasoning" i]',
  '[aria-label*="思考" i]',
  '[aria-label*="推理" i]',
  '.sr-only',
].join(', ')

const GEMINI_THOUGHT_CONTAINER_SELECTOR = [
  'model-thoughts',
  '[data-test-id*="thought" i]',
  '.cdk-visually-hidden',
  '.visually-hidden',
].join(', ')

const GEMINI_ANSWER_NOW_BUTTON_RE = /^(立即回答|跳过思考|Answer now|Skip thinking)$/i
const GEMINI_SPEAKER_ONLY_RE = /^(?:#{1,6}\s+)?Gemini(?:\s*(?:说|said))?$/i
const GEMINI_SPEAKER_PREFIX_RE = /^(?:#{1,6}\s+)?Gemini(?:\s*\n+\s*|\s+)(?:说|said)(?:\s*\n+|$)/i

function isElementAvailable(el: HTMLElement): boolean {
  return !el.hidden && el.getAttribute('aria-hidden') !== 'true'
}

/** 剥除 Gemini 无障碍说话人标题（如 `###### Gemini\n\n说`），避免思考阶段被当成正式回答落盘。 */
function stripGeminiSpeakerPlaceholder(text: string): string {
  const trimmed = text.trim()
  if (!trimmed) return ''
  if (GEMINI_SPEAKER_ONLY_RE.test(trimmed)) return ''
  return trimmed.replace(GEMINI_SPEAKER_PREFIX_RE, '').trim()
}

function hasRemainingNonThinkingText(clone: HTMLElement): boolean {
  const probe = clone.cloneNode(true) as HTMLElement
  probe.querySelectorAll('button, svg, img, style, script').forEach((n) => n.remove())
  return stripGeminiSpeakerPlaceholder(probe.textContent ?? '').length > 0
}

/**
 * 提取 Gemini 正式回答文本：
 * - 优先读取内嵌 <message-content>（现代 Gemini 思考期间它为空，避免误抓说话人标题或思考文案）；
 * - 无内嵌 <message-content> 时，先移除思考容器并校验剩余文本非空，防止 stripThinkingNodes 兜底还原思考内容。
 */
function extractGeminiResponseText(responseEl: HTMLElement): string {
  const nestedContent = responseEl.querySelector<HTMLElement>('message-content')
  if (nestedContent) {
    return stripGeminiSpeakerPlaceholder(elementToMarkdownText(cloneWithoutThinking(nestedContent)))
  }

  const clone = responseEl.cloneNode(true) as HTMLElement
  clone.querySelectorAll(GEMINI_THOUGHT_CONTAINER_SELECTOR).forEach((n) => n.remove())
  if (!hasRemainingNonThinkingText(clone)) return ''

  const afterGenericThinking = clone.cloneNode(true) as HTMLElement
  afterGenericThinking.querySelectorAll(GEMINI_GENERIC_THINKING_SELECTOR).forEach((n) => n.remove())
  if (!hasRemainingNonThinkingText(afterGenericThinking)) return ''

  return stripGeminiSpeakerPlaceholder(elementToMarkdownText(cloneWithoutThinking(clone)))
}

function hasActiveAnswerNowButton(scope: ParentNode | null | undefined): boolean {
  if (!scope) return false
  for (const btn of scope.querySelectorAll<HTMLElement>('button, [role="button"]')) {
    if (!isElementAvailable(btn)) continue
    const label = `${btn.textContent ?? ''} ${btn.getAttribute('aria-label') ?? ''}`.replace(/\s+/g, ' ').trim()
    const text = (btn.textContent ?? '').replace(/\s+/g, ' ').trim()
    const aria = (btn.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim()
    if (GEMINI_ANSWER_NOW_BUTTON_RE.test(text) || GEMINI_ANSWER_NOW_BUTTON_RE.test(aria) || GEMINI_ANSWER_NOW_BUTTON_RE.test(label)) {
      return true
    }
  }
  return false
}

/** 判断 Gemini 是否仍在思考或生成（覆盖常规停止按钮、Neon「立即回答」按钮及加载指示器）。 */
function isGeminiGenerating(responseEl: HTMLElement | null, selectors: GeminiSelectors): boolean {
  if (hasStopGeneratingButton(selectors, { requireVisible: false, textFallback: false })) return true
  if (hasActiveAnswerNowButton(responseEl)) return true
  const thoughts = document.querySelectorAll<HTMLElement>('model-thoughts')
  const latestThought = thoughts.length > 0 ? thoughts[thoughts.length - 1] : null
  if (hasActiveAnswerNowButton(latestThought)) return true
  if (responseEl) {
    for (const indicator of responseEl.querySelectorAll<HTMLElement>(
      '[aria-busy="true"], mat-progress-spinner, [class*="thinking-indicator" i], [class*="loading-spinner" i]',
    )) {
      if (isElementAvailable(indicator)) return true
    }
  }
  return false
}

// 「发送已被接受」判定：出现生成态、对话轮次增加、原输入框已被页面销毁重建且新框非堵塞，或原框已清空。
function isSendAccepted(
  initialBox: HTMLElement,
  selectors: GeminiSelectors,
  userCountBefore: number,
  responseCountBefore: number,
  responseEl: HTMLElement | null,
): boolean {
  if (isGeminiGenerating(responseEl, selectors)) return true
  if (document.querySelectorAll(selectors.userMessage).length > userCountBefore) return true
  if (document.querySelectorAll(selectors.lastResponse).length > responseCountBefore) return true
  if (!initialBox.isConnected) {
    const liveBox = locateComposerInput(selectors.inputBox)
    return !liveBox || !editorHasPendingContent(liveBox)
  }
  return !editorHasPendingContent(initialBox)
}

export function createGeminiAdapter(selectorOverrides?: SelectorOverrideMap): AIAdapter & AdapterSendInternals {
  const S = mergeSelectorOverrides(DEFAULT_SELECTORS, selectorOverrides)

  function q<T extends Element = Element>(sel: string): T | null {
    return document.querySelector<T>(sel)
  }

  function last<T extends Element = Element>(sel: string): T | null {
    const nodes = document.querySelectorAll<T>(sel)
    return nodes.length > 0 ? nodes[nodes.length - 1] : null
  }

  return {
    async writeText(text: string) {
      const box = locateComposerInput(S.inputBox)
      if (!box) throw new Error('input box not found')
      writeQuillValue(box, text)
    },

    async triggerSend() {
      // Gemini send = keydown Enter(用户实测有效)
      const initialBox = locateComposerInput(S.inputBox)
      if (initialBox) {
        const userCountBefore = document.querySelectorAll(S.userMessage).length
        const responseCountBefore = document.querySelectorAll(S.lastResponse).length
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (attempt > 0 && isSendAccepted(initialBox, S, userCountBefore, responseCountBefore, last<HTMLElement>(S.lastResponse))) {
            return
          }
          const activeBox = initialBox.isConnected ? initialBox : locateComposerInput(S.inputBox)
          if (!activeBox) {
            if (isSendAccepted(initialBox, S, userCountBefore, responseCountBefore, last<HTMLElement>(S.lastResponse))) {
              return
            }
            break
          }
          dispatchEnterKey(activeBox)
          if (await waitForSendAccepted(
            () => isSendAccepted(initialBox, S, userCountBefore, responseCountBefore, last<HTMLElement>(S.lastResponse)),
            1200,
          )) return
          await sleep(250)
        }
        throw new Error('message was not accepted by Gemini editor')
      }
      // 退路:button.click
      const btn = queryVisibleDeep<HTMLButtonElement>('button.submit') ?? queryVisibleDeep<HTMLButtonElement>(S.sendButton)
      if (!btn) throw new Error('send button not found')
      btn.click()
    },

    async sendMessage(text: string, image?: File, diagnostics?: AdapterDiagnostics) {
      const box = locateComposerInput(S.inputBox)
      if (!box) {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'input-locate', stage: 'failed', eventStatus: 'failed',
          runOutcome: 'failed', errorCode: 'input-box-not-found', inputCharacterCount: text.length,
        })
        throw new Error('input box not found')
      }
      emitDiagnostic(diagnostics, {
        component: 'platform-adapter', operation: 'input-locate', stage: 'located', eventStatus: 'succeeded', inputCharacterCount: text.length,
      })
      try {
        writeQuillValue(box, text)
      } catch {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'input-write', stage: 'failed', eventStatus: 'failed',
          runOutcome: 'failed', errorCode: 'input-write-failed', inputCharacterCount: text.length,
        })
        throw new Error('input write failed')
      }
      emitDiagnostic(diagnostics, {
        component: 'platform-adapter', operation: 'input-write', stage: 'written', eventStatus: 'succeeded', inputCharacterCount: text.length,
      })
      // 写完文字再附加图片(等 React/Quill 状态稳定)
      await sleep(50)
      if (image) {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'attachment-prepare', stage: 'preparing', eventStatus: 'observed', hasAttachment: true,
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
          component: 'platform-adapter', operation: 'attachment-prepare', stage: 'prepared', eventStatus: 'succeeded', hasAttachment: true,
        })
      } else {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'attachment-prepare', stage: 'skipped', eventStatus: 'skipped', hasAttachment: false,
        })
      }
      // Quill 同步需要时间
      await sleep(200)
      const userCountBefore = document.querySelectorAll(S.userMessage).length
      const responseCountBefore = document.querySelectorAll(S.lastResponse).length
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        if (attempt > 1 && isSendAccepted(box, S, userCountBefore, responseCountBefore, last<HTMLElement>(S.lastResponse))) {
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter', operation: 'send-ack', stage: 'accepted', eventStatus: 'succeeded',
            retryNumber: attempt - 1, retryCount: attempt - 1,
          })
          return
        }
        const activeBox = box.isConnected ? box : locateComposerInput(S.inputBox)
        if (!activeBox) {
          if (isSendAccepted(box, S, userCountBefore, responseCountBefore, last<HTMLElement>(S.lastResponse))) {
            emitDiagnostic(diagnostics, {
              component: 'platform-adapter', operation: 'send-ack', stage: 'accepted', eventStatus: 'succeeded',
              retryNumber: attempt, retryCount: attempt,
            })
            return
          }
          break
        }
        const restoreClip = temporarilyUnclipComposer(activeBox)
        try {
          if (image || attempt > 1) {
            try {
              activeBox.focus({ preventScroll: true })
            } catch {
              // 跨源 iframe 可能拦截主动 focus
            }
          }
          dispatchEnterKey(activeBox)
        } finally {
          restoreClip()
        }
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'send-click', stage: 'clicked', eventStatus: 'succeeded', retryNumber: attempt,
        })
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'send-ack', stage: 'waiting', eventStatus: 'observed', retryNumber: attempt,
        })
        if (await waitForSendAccepted(
          () => isSendAccepted(box, S, userCountBefore, responseCountBefore, last<HTMLElement>(S.lastResponse)),
          1200,
        )) {
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter', operation: 'send-ack', stage: 'accepted', eventStatus: 'succeeded',
            retryNumber: attempt, retryCount: attempt,
          })
          return
        }
        const submitBtn = findEnabledGeminiSubmitButton(S)
        if (submitBtn) {
          const restoreBtnClip = temporarilyUnclipComposer(submitBtn)
          try {
            activateControl(submitBtn)
          } finally {
            restoreBtnClip()
          }
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter', operation: 'send-click', stage: 'clicked', eventStatus: 'succeeded', retryNumber: attempt,
          })
          if (await waitForSendAccepted(
            () => isSendAccepted(box, S, userCountBefore, responseCountBefore, last<HTMLElement>(S.lastResponse)),
            1200,
          )) {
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
      throw new Error('message was not accepted by Gemini editor')
    },

    async attachImage(file: File) {
      // 非图片附件（ATTACH-01 / issue #35）：直塞 input 是 Plan A，paste 是 Plan B 兜底。
      if (!file.type.startsWith('image/')) {
        const composer = locateComposerInput(S.inputBox)
        if (await attachFileWithFallback(file, composer)) return
        throw new Error('gemini file upload failed')
      }
      // 路径 1: 若原生 file input 已在 DOM 则直接注入；不存在时 0ms 立刻切 paste（避免死等 5000ms）
      if (await attachImageToFileInput(file, { maxMs: 0 })) return
      // 路径 2: Gemini 2026+ 把上传按钮封在 Angular xapfileselectortrigger 组件里,DOM 不暴露 file input。
      //   退而求其次:派发 paste 事件到 ql-editor,Quill 的 paste handler 会把图片作为 base64 嵌入。
      if (await pasteImageIntoEditor(file, S)) return
      throw new Error('file input not found and paste fallback failed for image upload')
    },

    getLastResponse() {
      const responseEl = last<HTMLElement>(S.lastResponse)
      return Promise.resolve(responseEl ? extractGeminiResponseText(responseEl) : '')
    },

    getConversationState(): Promise<ConversationState> {
      const responseEl = last<HTMLElement>(S.lastResponse)
      const lastText = responseEl ? extractGeminiResponseText(responseEl) : ''
      const assistantCount = document.querySelectorAll('model-response').length
      if (isGeminiGenerating(responseEl, S)) return Promise.resolve({ status: 'streaming', lastResponse: lastText, stopButtonDetected: true, assistantCount })
      if (q(S.continueButton)) return Promise.resolve({ status: 'paused', lastResponse: lastText, stopButtonDetected: false, assistantCount })
      if (!lastText) return Promise.resolve({ status: 'idle', stopButtonDetected: false, assistantCount })
      return Promise.resolve({ status: 'finished', lastResponse: lastText, stopButtonDetected: false, assistantCount })
    },
  }
}
