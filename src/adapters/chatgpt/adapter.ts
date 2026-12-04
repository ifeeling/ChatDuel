import type { AIAdapter, AdapterDiagnostics, AdapterSendInternals } from '../base'
import { emitDiagnostic } from '../shared/diagnostics'
import { attachImageToFileInput } from '../shared/file-input'
import { attachFileWithFallback } from '../shared/attachment-evidence'
import { writeEditableValue, waitForSendAccepted } from '../shared/dom-write'
import { hasStopGeneratingButton, isVisibleElement } from '../shared/ds-doubao-shared'
import { closestDeep, querySelectorAllDeep, queryVisibleDeep } from '../shared/deep-query'
import { locateComposerInput } from '../../content-scripts/native-composer-visibility'
import type { ConversationState } from '../../types'
import { mergeSelectorOverrides, type SelectorOverrideMap } from '../../lib/remote-selector-config'
import { cloneWithoutThinking, elementToMarkdownText } from '../../lib/dom-response-text'
import selectorsJson from './selectors.json'

type ChatGPTSelectors = typeof selectorsJson.selectors
const DEFAULT_SELECTORS = selectorsJson.selectors
export const CHATGPT_SELECTOR_VERSION = selectorsJson.version
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// chatgpt.com 的输入框是 contenteditable div(ProseMirror/TipTap 风格),
// 不是 textarea。contenteditable 的内容本来就在 DOM 里,没有 React state
// 包装层(ProseMirror 用 MutationObserver 监听 DOM 变化),所以**不需要**
// 走原生 value setter,直接 .textContent = + dispatch input 事件即可。
//
// 【发送】与 Gemini 不同:ChatGPT 的提交由 React 18 合成 click 驱动,
// btn.click() 即可工作(React 18 通过 document 上的事件委托接收原生
// click 并派发合成事件;对 click 事件 isTrusted 不严格检查)。
// 详见 docs/postmortems/2026-06-09-gemini-send-button.md §4


// 等 ChatGPT 上传流水线跑完(没图时不做事)。
// 标志: send 按钮变 enabled + input 旁边出现缩略图(图片 input dataURL)
async function waitForUploadReady(selectors: ChatGPTSelectors, maxMs = 3000): Promise<void> {
  if (!document.querySelector("input[type='file']")) return
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    // 缩略图出现就视为就绪
    const hasThumb = document.querySelector('img[src^="data:"]')
    const sendBtn = queryVisibleDeep<HTMLButtonElement>(selectors.sendButton)
    if (hasThumb && sendBtn && !sendBtn.disabled) return
    await sleep(100)
  }
}

function isButtonDisabled(btn: HTMLButtonElement): boolean {
  return btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.dataset.disabled === 'true'
}

const ANSWER_STOP_IGNORE = "[data-message-author-role='assistant'], [data-markdown-text-style='assistant-message']"

// 回答区里的「停止朗读」和藏起来的旧停止按钮不算还在生成。
// 生成中的停止按钮在输入区里，而且没有 display:none / hidden。
function hasVisibleComposerStopButton(selectors: { stopButton: string | string[] }): boolean {
  const list = typeof selectors.stopButton === 'string' ? [selectors.stopButton] : selectors.stopButton
  return list.some((sel) => querySelectorAllDeep<HTMLElement>(document, sel).some((el) =>
    isVisibleElement(el) && !closestDeep(el, ANSWER_STOP_IGNORE)))
}

function composerHasPendingContent(selectors: ChatGPTSelectors): boolean {
  const box = locateComposerInput(selectors.inputBox)
  const text = box?.textContent?.replace(/\u200b/g, '').trim() ?? ''
  const hasAttachmentPreview = !!document.querySelector(
    [
      "[data-testid*='attachment' i]",
      "[data-testid*='file' i]",
      "img[src^='data:']",
      "img[alt*='upload' i]",
      "img[alt*='上传' i]",
    ].join(','),
  )
  return text.length > 0 || hasAttachmentPreview
}

async function waitForSendButtonReady(selectors: ChatGPTSelectors, maxMs = 8000): Promise<HTMLButtonElement> {
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    const btn = queryVisibleDeep<HTMLButtonElement>(selectors.sendButton)
    if (btn && !isButtonDisabled(btn)) return btn
    await sleep(100)
  }
  throw new Error('send button is not ready')
}

// 线程里的输入框只认页面自己的编辑器。扩展脚本直接改文字时，按钮不会从语音变成发送。
// 页面脚本看到标记后插入文字；测试环境没有这个脚本，就退回原来的写法。
async function writeComposer(box: HTMLElement, text: string): Promise<void> {
  const pageReady = document.documentElement.getAttribute('data-chatduel-page-world') === 'ready'
  if (pageReady) {
    box.setAttribute('data-chatduel-write', text)
    document.dispatchEvent(new CustomEvent('chatduel-write-composer'))
    const start = Date.now()
    while (Date.now() - start < 500) {
      if ((box.textContent ?? '').includes(text)) return
      await sleep(20)
    }
    box.removeAttribute('data-chatduel-write')
  }
  if (!(box.textContent ?? '').includes(text)) {
    writeEditableValue(box, text, 'input-then-beforeinput')
  }
}

export function createChatGPTAdapter(selectorOverrides?: SelectorOverrideMap): AIAdapter & AdapterSendInternals {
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
      await writeComposer(box, text)
    },

    async triggerSend() {
      const btn = await waitForSendButtonReady(S)
      btn.click()
    },

    async sendMessage(text: string, image?: File, diagnostics?: AdapterDiagnostics) {
      const inputCharacterCount = text.length
      const box = locateComposerInput(S.inputBox)
      if (!box) {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter',
          operation: 'input-locate',
          stage: 'failed',
          eventStatus: 'failed',
          runOutcome: 'failed',
          errorCode: 'input-box-not-found',
          inputCharacterCount,
        })
        throw new Error('input box not found')
      }
      emitDiagnostic(diagnostics, {
        component: 'platform-adapter',
        operation: 'input-locate',
        stage: 'located',
        eventStatus: 'succeeded',
        inputCharacterCount,
      })
      try {
        await writeComposer(box, text)
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter',
          operation: 'input-write',
          stage: 'written',
          eventStatus: 'succeeded',
          inputCharacterCount,
        })
      } catch {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter',
          operation: 'input-write',
          stage: 'failed',
          eventStatus: 'failed',
          runOutcome: 'failed',
          errorCode: 'input-write-failed',
          inputCharacterCount,
        })
        throw new Error('input write failed')
      }
      // 写完文字再附加图片(等 React/Quill 状态稳定)
      await new Promise((r) => setTimeout(r, 50))
      if (image) {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'attachment-prepare', stage: 'preparing', eventStatus: 'observed', hasAttachment: true,
        })
        try {
          await this.attachImage(image)
          // 等上传组件把缩略图渲染进 input,并等 AI 网站自己的图片处理流水线跑完
          await waitForUploadReady(S)
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter', operation: 'attachment-prepare', stage: 'prepared', eventStatus: 'succeeded', hasAttachment: true,
          })
        } catch {
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter',
            operation: 'attachment-prepare',
            stage: 'failed',
            eventStatus: 'failed',
            runOutcome: 'failed',
            errorCode: 'attachment-preparation-timeout',
            hasAttachment: true,
          })
          throw new Error('attachment preparation failed')
        }
      } else {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'attachment-prepare', stage: 'skipped', eventStatus: 'skipped', hasAttachment: false,
        })
      }
      // 给 React/ProseMirror 一个微任务让状态更新,再点发送按钮
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const retryNumber = attempt + 1
        try {
          await this.triggerSend()
        } catch {
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter',
            operation: 'send-click',
            stage: 'timed-out',
            eventStatus: 'timed-out',
            runOutcome: 'timed-out',
            errorCode: 'send-button-not-ready',
            retryNumber,
            timeoutMs: 8_000,
          })
          throw new Error('send button is not ready')
        }
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'send-click', stage: 'clicked', eventStatus: 'succeeded', retryNumber,
        })
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'send-ack', stage: 'waiting', eventStatus: 'observed', retryNumber,
        })
        // 回答里的「停止朗读」也带「停止」。第二条消息若把它当成已发送，
        // 输入框里的字还在，后面就会一直等到回答收集超时。
        if (await waitForSendAccepted(() => !composerHasPendingContent(S) || hasVisibleComposerStopButton(S))) {
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter',
            operation: 'send-ack',
            stage: 'accepted',
            eventStatus: 'succeeded',
            retryNumber,
            retryCount: retryNumber,
          })
          return
        }
        await sleep(250)
      }
      emitDiagnostic(diagnostics, {
        component: 'platform-adapter',
        operation: 'send-ack',
        stage: 'failed',
        eventStatus: 'failed',
        runOutcome: 'failed',
        errorCode: 'message-not-accepted',
        retryCount: 3,
      })
      throw new Error('message was not accepted by ChatGPT composer')
    },

    async attachImage(file: File) {
      // 非图片附件（ATTACH-01 / issue #35）：直塞 input 是 Plan A，paste 是 Plan B 兜底，
      // 用附件证据 + 失败文案双向检测判断是否真的成功，不是简单的"事件派发完就算数"。
      if (!file.type.startsWith('image/')) {
        const composer = locateComposerInput(S.inputBox)
        if (await attachFileWithFallback(file, composer)) return
        throw new Error('chatgpt file upload failed')
      }
      if (await attachImageToFileInput(file)) return
      throw new Error('file input not found for image upload')
    },

    getLastResponse() {
      const el = last<HTMLElement>(S.lastResponse)
      return Promise.resolve(el ? elementToMarkdownText(cloneWithoutThinking(el)) : '')
    },

    getConversationState(): Promise<ConversationState> {
      const el = last<HTMLElement>(S.lastResponse)
      const lastText = el ? elementToMarkdownText(cloneWithoutThinking(el)) : ''
      const assistantCount = document.querySelectorAll(
        "[data-message-author-role='assistant'], [data-markdown-text-style='assistant-message']",
      ).length
      if (hasVisibleComposerStopButton(S)) return Promise.resolve({ status: 'streaming', lastResponse: lastText, stopButtonDetected: true, assistantCount })
      if (q(S.continueButton)) return Promise.resolve({ status: 'paused', lastResponse: lastText, stopButtonDetected: false, assistantCount })
      if (!lastText) return Promise.resolve({ status: 'idle', stopButtonDetected: false, assistantCount })
      return Promise.resolve({ status: 'finished', lastResponse: lastText, stopButtonDetected: false, assistantCount })
    },
  }
}
