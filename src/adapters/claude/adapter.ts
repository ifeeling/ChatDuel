import type { AIAdapter, AdapterDiagnostics, AdapterSendInternals } from '../base'
import { emitDiagnostic } from '../shared/diagnostics'
import { attachImageToFileInput, findFileInput } from '../shared/file-input'
import { attachFileWithFallback } from '../shared/attachment-evidence'
import { writeEditableValue } from '../shared/dom-write'
import { hasStopGeneratingButton, isVisibleElement } from '../shared/ds-doubao-shared'
import { closestDeep, parentAcross, querySelectorAllDeep, queryVisibleDeep } from '../shared/deep-query'
import { locateComposerInput } from '../../content-scripts/native-composer-visibility'
import type { ConversationState } from '../../types'
import { mergeSelectorOverrides, type SelectorOverrideMap } from '../../lib/remote-selector-config'
import { cloneWithoutThinking, elementToMarkdownText, stripThinkingNodes } from '../../lib/dom-response-text'
import selectorsJson from './selectors.json'

type ClaudeSelectors = typeof selectorsJson.selectors
const DEFAULT_SELECTORS = selectorsJson.selectors
export const CLAUDE_SELECTOR_VERSION = selectorsJson.version
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// ===========================================================================
// 重要：Claude 适配器的 DOM 选择器写在同目录 selectors.json 里，是「最佳猜测」，
// 因为 Claude 官网(Figma/ProseMirror)没有稳定的语义标记。真实页面请以
// 扩展文档里的「Claude 接入验证清单」为准，在浏览器里实测后回填选择器。
//
// 已知历史坑(见 docs/research/2026-06-19-claude-integration-notes.md)：
//   - Claude 在扩展 iframe 里曾经卡在不可用旧模型、模型菜单不生成选项。
//     这是 Claude 官网在 iframe 环境的行为，适配器层无法修复，需实页验证。
//   - 发送按钮可能没有稳定 aria-label，所以 findSendButton 内置 composer 兜底。
//   - 回答区可能没有语义标记，getLatestResponseText 有多种兜底 + 降噪。
// ===========================================================================

// Claude 输入框是 contenteditable（ProseMirror/TipTap 风格），和 ChatGPT 类似：
// 直接改 textContent + 派发 input/beforeinput，框架靠 MutationObserver 感知。
// 写值逻辑已抽进共享原语 writeEditableValue（派发顺序取与 ChatGPT 一致的
// input-then-beforeinput）。

function isButtonDisabled(btn: HTMLButtonElement): boolean {
  return btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.dataset.disabled === 'true'
}

// 等 Claude 上传流水线跑完（没图时不做事）。Claude 不一定用 data: 缩略图，
// 所以只要过了一小段时间或 file input 消失就认为就绪。
async function waitForUploadReady(maxMs = 4000): Promise<void> {
  if (!document.querySelector("input[type='file']")) return
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    const input = findFileInput()
    if (!input) return
    await sleep(150)
  }
}

// 找发送按钮：优先用选择器；找不到或禁用时，在 composer 容器里取最后一个
// 未禁用的 button / [role=button]，并跳过附件(上传)按钮。
function findComposerContainer(): HTMLElement | null {
  const box = locateComposerInput(DEFAULT_SELECTORS.inputBox)
  if (!box) return null
  const parent = parentAcross(box)
  return (
    closestDeep(box, 'form') ??
    closestDeep(box, "[data-testid='composer']") ??
    (parent ? parentAcross(parent) : null)
  )
}

function findSendButton(): HTMLButtonElement | null {
  const primary = queryVisibleDeep<HTMLButtonElement>(DEFAULT_SELECTORS.sendButton)
  if (primary && !isButtonDisabled(primary)) return primary
  const container = findComposerContainer()
  if (!container) return null
  const buttons = querySelectorAllDeep<HTMLElement>(container, 'button, [role="button"]')
  for (let i = buttons.length - 1; i >= 0; i--) {
    const b = buttons[i] as HTMLButtonElement
    if (isButtonDisabled(b)) continue
    const label = (b.getAttribute('aria-label') || '').toLowerCase()
    if (label.includes('attach') || label.includes('upload') || label.includes('附件') || label.includes('上传') || label.includes('paperclip')) continue
    return b
  }
  return null
}

async function waitForSendButtonReady(maxMs = 8000): Promise<HTMLButtonElement> {
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    const btn = findSendButton()
    if (btn && !isButtonDisabled(btn)) return btn
    await sleep(100)
  }
  throw new Error('claude send button not found')
}

// 输入框里是否还残留文字（未真正提交）。
function composerRemainingText(): string {
  const box = locateComposerInput(DEFAULT_SELECTORS.inputBox)
  return (box?.textContent ?? '').replace(/\u200b/g, '').trim()
}

// 点击发送没清掉输入框时，聚焦输入框并发 Enter 作为兜底。
async function pressEnterToSend(): Promise<void> {
  const box = locateComposerInput(DEFAULT_SELECTORS.inputBox)
  if (!box) return
  box.focus()
  box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }))
  box.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }))
}

// "纯图标/符号行"过滤的合法豁免：CAP-21（issue #39）接入 elementToMarkdownText 后，
// 表格分隔行（"| --- | --- |"）、<hr> 生成的 "---"、以及不带语言标签的纯围栏收尾行
// （"```"）全是标点/符号字符（反引号的 Unicode 分类是 Sk，落在下面 \p{S} 里），会被
// 下面这条按行过滤误判成图标残留整行删掉——这三种都是正当的 markdown 结构，不是
// 噪音，必须放行（带语言标签的开头围栏行如"```python"因为带字母不受影响，不需要
// 单独豁免）。
const MARKDOWN_STRUCTURAL_LINE_RE = /^(\|[\s:|-]*\||[-*_]{3,}|`{3,})$/

// 回答区降噪：去掉工具进度文案、纯图标行以及行尾的图标字体残留。
//
// CAP-21（issue #39）之前，这里处理的 raw 是裸 .textContent 拼接，从来不会有空行；
// 空行统一丢弃对当时的输入无损。接入 elementToMarkdownText 之后，raw 会带着真正的
// markdown 块级分隔符（段落/代码围栏/表格之间用 "\n\n" 分隔），如果继续无条件丢弃
// 空行，会把这些块级分隔全部压扁成单个 "\n"——不是内容丢失，但会破坏 markdown 的
// 块级结构（代码围栏、表格前后本该有的空行分隔消失）。改成保留空行、只在过滤完噪音行
// 之后把因为删除噪音行残留的连续 3+ 个换行折叠回标准的单个空行（"\n\n"），跟
// dom-response-text.ts 里 joinBlocks／blockquoteMarkdown 的 `\n{3,}` 折叠是同一个思路。
function cleanClaudeText(raw: string): string {
  const lines = raw.split('\n')
  const cleaned = lines
    .filter((line) => {
      const t = line.trim()
      if (!t) return true
      if (/^Fetching\s+[\w\s-]*\s+data$/i.test(t)) return false
      if (/^Searched the web(, used a tool)?$/i.test(t)) return false
      if (MARKDOWN_STRUCTURAL_LINE_RE.test(t)) return true
      // 纯图标/符号行：没有任何字母数字
      if (/^[\s\p{So}\p{P}\p{S}]+$/u.test(t)) return false
      return true
    })
    .map((line) => {
      // 去掉行尾由图标字体(PUA)或方括号等按钮图标组成的残留尾巴。
      // 保留常见句末标点（。！？.!?…）不受影响；代码中的 arr[0] 也不会被误删，
      // 因为正则只匹配从行尾开始连续都是特殊符号/空白的部分。
      return line.replace(/[\s\[\]\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]+$/gu, '')
    })
  return cleaned.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

// 在 DOM 层面剥离思考折叠区之后，重建成 markdown 文字（保留加粗/链接/围栏代码块/
// 表格等结构，跟 Gemini/DeepSeek/豆包用的是同一条管线——CAP-21/issue #39：Claude
// 适配器此前一直直接读 .textContent，加粗/代码块/表格结构全部丢失）。
function textFromElement(el: HTMLElement): string {
  return elementToMarkdownText(cloneWithoutThinking(el))
}

// Claude 有时把回答标成 "Claude responded:"，后面紧跟回答块。
function findClaudeRespondedBlock(): string | null {
  const all = Array.from(document.querySelectorAll<HTMLElement>('*'))
  for (const el of all) {
    if (el.childNodes.length === 1 && el.textContent?.trim() === 'Claude responded:') {
      const next = el.nextElementSibling
      if (next instanceof HTMLElement) return textFromElement(next)
    }
  }
  return null
}

// ── 选择器无关的 DOM 深度遍历兜底 ───────────────────────────────────
//
// 当 selectors.json 的选择器全部 MISS（当前 Claude 实页就是这种情况），
// 需要走"暴力"路线：在 main / body 里找到最像"AI 回答"的文本块。
//
// 策略（按优先级）：
//   1. 找包含 "Thought for" 或以 "Claude" 开头的消息容器（Claude 特有标记）
//   2. 在 main 中找最后一个 textContent 足够长（>30 字符）的非输入区容器
//   3. 找 role="article" 或含 assistant/ai 关键词的 aria-label 元素
//   4. 兜底：取 main 内倒数第二个有实质内容的子元素

function findResponseByDomWalk(): string | null {
  const root = document.querySelector('main') || document.body
  if (!root) return null

  // 策略 1：找 Claude 特有标记（"Thought for Ns" 前缀、Claude 标签）
  const allElements = Array.from(root.querySelectorAll<HTMLElement>('*'))
  for (let i = allElements.length - 1; i >= 0; i--) {
    const el = allElements[i]
    const text = el.textContent?.trim() ?? ''
    // 跳过太短或太大的（大的是 root 容器本身）
    if (text.length < 30 || text.length > 10000) continue
    // "Thought for Xs" 是 Claude 思考过程折叠区的开头，说明这块 DOM 里混了思考内容，
    // 用它定位到"回答所在的区域"，但读文字前要先把思考折叠区从 DOM 里删掉，
    // 不能把 "Thought for Xs" 后面拼接的全部文字（含思考过程）直接当成回答。
    if (/^Thought for \d+[sm]/.test(text)) {
      const cleaned = cleanClaudeText(textFromElement(el))
      if (cleaned.length > 10) return cleaned
    }
  }

  // 策略 2：找 data-testid 含 assistant / message 的元素
  for (const sel of [
    "[data-testid*='assistant']",
    "[data-testid*='message']",
    "[data-testid*='response']",
    "article[role='article']",
    "[role='presentation'] [class*='message']",
    "[class*='font-claude-message']",
  ]) {
    const nodes = Array.from(root.querySelectorAll<HTMLElement>(sel))
    if (nodes.length > 0) {
      const last = nodes[nodes.length - 1]
      const cleaned = cleanClaudeText(textFromElement(last))
      if (cleaned.length > 10) return cleaned
    }
  }

  // 策略 3：找含 AI 回答特征 aria-label 的容器
  for (const el of allElements) {
    const label = el.getAttribute('aria-label') || ''
    if (/response|answer|assistant|claude|ai/i.test(label)) {
      const cleaned = cleanClaudeText(textFromElement(el))
      if (cleaned.length > 10) return cleaned
    }
  }

  // 策略 4：在 main 的直接/间接子元素中，找最后一个够长的文本块
  // 排除输入框区域（contenteditable / textarea / input）
  const children = Array.from(root.querySelectorAll<HTMLElement>(':scope > *, :scope > * > *'))
  for (let i = children.length - 1; i >= 0; i--) {
    const el = children[i]
    // 跳过输入相关区域
    if (el.querySelector('input, textarea, [contenteditable], [data-testid*="chat-input"], [data-testid*="composer"]')) continue
    if (el.matches('input, textarea, [contenteditable], [role="textbox"]')) continue
    const text = el.textContent?.trim() ?? ''
    if (text.replace(/\s/g, '').length > 20) {
      const cleaned = cleanClaudeText(textFromElement(el))
      if (cleaned.length > 10) return cleaned
    }
  }

  return null
}

// 从 main 里取最后一个看起来像回答的容器，作为最终兜底。
function findLastResponseFromMain(): string | null {
  const main = document.querySelector<HTMLElement>('main')
  if (!main) return null
  const blocks = Array.from(
    main.querySelectorAll<HTMLElement>("[data-testid='assistant-message'], article[role='article'], .font-claude-message"),
  )
  if (blocks.length) return textFromElement(blocks[blocks.length - 1])
  const children = Array.from(main.children) as HTMLElement[]
  for (let i = children.length - 1; i >= 0; i--) {
    const text = children[i].textContent ?? ''
    if (text.replace(/\s/g, '').length > 20) return textFromElement(children[i])
  }
  return null
}

// 判断一个消息 article 是否为 AI 回复：
// Claude 为屏幕阅读器在每条消息 article 的 textContent 前缀注入
// "Claude responded:"（AI 回复）或 "You said:"（用户提问），这是稳定标记。
function isAiResponseArticle(article: HTMLElement | null): boolean {
  if (!article) return false
  const text = (article.textContent ?? '').trim()
  // 中文界面的读屏前缀是「Claude 已回复：」，不是 "Claude responded:"。
  return /^(claude responded:|claude 已回复[:：])/i.test(text)
}

// 去掉 Claude 注入的 accessibility 前缀（"You said:" / "Claude responded:" / 「Claude 已回复：」），
// 让记录里只保留真正的消息正文。
function stripMessagePrefix(text: string): string {
  return text.replace(/^\s*(You said:|Claude responded:|您说[:：]|你说[:：]|Claude 已回复[:：])\s*/i, '').trim()
}

// 用 Claude 官方支持的 data-last-message 标记取「最新一条消息」；
// 若最新消息是用户提问（AI 还没回答），则倒序遍历所有消息，
// 取最新一条 AI 回复。
function findLatestAiResponseArticle(): HTMLElement | null {
  // 路径 1：data-last-message 直接命中「最新一条消息」
  const lastMsg = document.querySelector<HTMLElement>("[data-last-message='true']")
  if (lastMsg) {
    const article = lastMsg.querySelector<HTMLElement>("[role='article']") ?? lastMsg
    if (isAiResponseArticle(article)) return article
  }
  // 路径 2：当前 Claude DOM 已不再提供 main / data-rs-index / data-last-message，
  // 消息直接使用 <div role="article" aria-label="Message N of M">。
  const articles = Array.from(
    document.querySelectorAll<HTMLElement>("[role='article'][aria-label^='Message '], [role='article'][aria-label^='第']"),
  )
  for (let i = articles.length - 1; i >= 0; i -= 1) {
    const article = articles[i]
    if (isAiResponseArticle(article)) return article
  }
  // 路径 3：兼容旧版 data-rs-index DOM，倒序取最新一条 AI 回复。
  const messages = Array.from(document.querySelectorAll<HTMLElement>("[data-rs-index]"))
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const article = messages[i].querySelector<HTMLElement>("[role='article']") ?? messages[i]
    if (isAiResponseArticle(article)) return article
  }
  return null
}

// 返回最新 Claude 回复去除 accessibility 前缀后的干净文本。
// DOM 层清理（工具栏节点、思考折叠区）必须在 elementToMarkdownText 重建成文字之前做——
// 之后 DOM 边界就丢失了，没法再从文本里干净地切开（同样的道理见 stripThinkingNodes
// 的注释）；stripMessagePrefix/cleanClaudeText 这类文本层清理则在重建之后做。
function findLatestAiResponse(): string | null {
  const article = findLatestAiResponseArticle()
  if (!article) return null
  const content = article.cloneNode(true) as HTMLElement
  content.querySelectorAll("[role='toolbar'], [data-testid^='action-bar-']").forEach((node) => node.remove())
  stripThinkingNodes(content)
  const cleaned = cleanClaudeText(stripMessagePrefix(elementToMarkdownText(content)))
  return cleaned.length > 0 ? cleaned : null
}

function getLatestResponseText(): string {
  // 优先级 1：Claude 官方 data-last-message 标记 + AI/用户前缀区分（当前实页最准确）
  const viaLastMessage = findLatestAiResponse()
  if (viaLastMessage) return viaLastMessage
  // 已存在 Claude 的语义消息节点但还没有 AI 回复时，保持为空。
  // 不能再进入宽泛 DOM 兜底，否则会把用户问题或附件全文当成回答。
  if (document.querySelector("[role='article'][aria-label^='Message ']")) return ''
  // 其余路径统一收口降噪（cleanClaudeText 幂等，重复调用无害）
  const marked = findClaudeRespondedBlock()
  if (marked) {
    const cleaned = cleanClaudeText(marked)
    if (cleaned.length > 0) return cleaned
  }
  const fromMain = findLastResponseFromMain()
  if (fromMain) {
    const cleaned = cleanClaudeText(fromMain)
    if (cleaned.length > 0) return cleaned
  }
  const domWalk = findResponseByDomWalk()
  if (domWalk) {
    const cleaned = cleanClaudeText(domWalk)
    if (cleaned.length > 0) return cleaned
  }
  return ''
}

function hasCompletionActionBar(): boolean {
  const latestArticle = findLatestAiResponseArticle()
  if (!latestArticle) return false
  return Array.from(
    latestArticle.querySelectorAll<HTMLElement>(
      "[data-testid='action-bar-retry'], [data-testid='action-bar-read-aloud']",
    ),
  ).some(isVisibleElement)
}

// ── 基于 MutationObserver 的流式状态检测（选择器无关兜底） ─────────
//
// 当 stopButton/continueButton 选择器全部 MISS 时，
// 用「DOM 最后变化时间」判断是否还在流式输出：
//   - 最近 ~2s 内有 DOM 变化 → streaming
//   - 超过 ~2s 无变化且有回答文本 → finished
//   - 无文本 → idle
//
// 观察器在适配器创建时启动，是 getConversationState 的内部实现细节，
// 不再对外暴露事件流（stream-event 信道已拆除，见 ADR-0004）。

export function createClaudeAdapter(selectorOverrides?: SelectorOverrideMap): AIAdapter & AdapterSendInternals {
  const S = mergeSelectorOverrides(DEFAULT_SELECTORS, selectorOverrides)
  let lastMutationTimestamp = 0
  new MutationObserver(() => {
    lastMutationTimestamp = Date.now()
  }).observe(document.body, { childList: true, subtree: true, characterData: true })

  // CAP-05 私有自愈状态：Claude 的 ProseMirror 输入框偶发"点击发送没有真正提交"
  // （docs/research/2026-06-19-claude-integration-notes.md 已确认的历史坑），
  // 回答区读到的内容其实是刚发的问题本身。每次 sendMessage 重置一次重试预算，
  // 故意不放进共享的适配器工具包——这是 Claude 独有的行为，其它平台不需要。
  let lastSentText = ''
  let echoRetryUsed = false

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
      if (!box) throw new Error('claude input box not found')
      writeEditableValue(box, text, 'input-then-beforeinput')
    },

    async triggerSend() {
      const btn = await waitForSendButtonReady()
      btn.click()
    },

    async sendMessage(text: string, image?: File, diagnostics?: AdapterDiagnostics) {
      lastSentText = text.trim()
      echoRetryUsed = false
      const box = locateComposerInput(S.inputBox)
      if (!box) {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'input-locate', stage: 'failed', eventStatus: 'failed',
          runOutcome: 'failed', errorCode: 'input-box-not-found', inputCharacterCount: text.length,
        })
        throw new Error('claude input box not found')
      }
      emitDiagnostic(diagnostics, {
        component: 'platform-adapter', operation: 'input-locate', stage: 'located', eventStatus: 'succeeded', inputCharacterCount: text.length,
      })
      try {
        writeEditableValue(box, text, 'input-then-beforeinput')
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
      await new Promise((r) => setTimeout(r, 50))
      if (image) {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'attachment-prepare', stage: 'preparing', eventStatus: 'observed', hasAttachment: true,
        })
        try {
          await this.attachImage(image)
          await waitForUploadReady()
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
      let submitted = false
      for (let attempt = 0; attempt < 3 && !submitted; attempt += 1) {
        const retryNumber = attempt + 1
        try {
          await this.triggerSend()
        } catch {
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter', operation: 'send-click', stage: 'timed-out', eventStatus: 'timed-out',
            runOutcome: 'timed-out', errorCode: 'send-button-not-ready', retryNumber, timeoutMs: 8_000,
          })
          throw new Error('send button is not ready')
        }
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'send-click', stage: 'clicked', eventStatus: 'succeeded', retryNumber,
        })
        await new Promise((r) => setTimeout(r, 350))
        if (composerRemainingText().length === 0) {
          submitted = true
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter', operation: 'send-ack', stage: 'accepted', eventStatus: 'succeeded',
            retryNumber, retryCount: retryNumber,
          })
          break
        }
        // 兜底：聚焦输入框发 Enter
        await pressEnterToSend()
        await new Promise((r) => setTimeout(r, 350))
        if (composerRemainingText().length === 0) {
          submitted = true
          emitDiagnostic(diagnostics, {
            component: 'platform-adapter', operation: 'send-ack', stage: 'accepted', eventStatus: 'succeeded',
            retryNumber, retryCount: retryNumber,
          })
          break
        }
      }
      if (!submitted) {
        emitDiagnostic(diagnostics, {
          component: 'platform-adapter', operation: 'send-ack', stage: 'failed', eventStatus: 'failed',
          runOutcome: 'failed', errorCode: 'message-not-accepted', retryCount: 3,
        })
        throw new Error('claude message did not submit')
      }
    },

    async attachImage(file: File) {
      // 非图片附件（ATTACH-01 / issue #35）：直塞 input 是 Plan A，paste 是 Plan B 兜底。
      if (!file.type.startsWith('image/')) {
        const composer = locateComposerInput(S.inputBox)
        if (await attachFileWithFallback(file, composer)) return
        throw new Error('claude file upload failed')
      }
      if (await attachImageToFileInput(file)) return
      throw new Error('file input not found for claude image upload')
    },

    getLastResponse() {
      return Promise.resolve(getLatestResponseText())
    },

    async getConversationState(): Promise<ConversationState> {
      const lastText = getLatestResponseText()
      const assistantCount = Array.from(document.querySelectorAll<HTMLElement>("[role='article']"))
        .filter((article) => isAiResponseArticle(article)).length
      // CAP-05：回答区读到的内容跟刚发的问题一字不差，大概率是提交没真正生效、
      // 回声回显。重新点一次发送按钮，最多一次，避免死循环；即使重试点击本身
      // 失败也不能把回声当成"已完成"，让下一轮轮询或最终超时接手。
      if (lastText && lastSentText && lastText.trim() === lastSentText && !echoRetryUsed) {
        echoRetryUsed = true
        try {
          await this.triggerSend()
        } catch {
          // 重试点击失败：什么都不做，交由下一轮或最终超时处理。
        }
        return { status: 'streaming', lastResponse: lastText, stopButtonDetected: false, assistantCount }
      }
      // 优先用选择器检测（最准确）
      if (hasStopGeneratingButton(S, { requireVisible: true, textFallback: false })) return Promise.resolve({ status: 'streaming', lastResponse: lastText, stopButtonDetected: true, assistantCount })
      if (q(S.continueButton)) return Promise.resolve({ status: 'paused', lastResponse: lastText, stopButtonDetected: false, assistantCount })
      // Claude 完成后会在最新回答内部提供可见操作栏；优先于 DOM 变化兜底。
      if (lastText && hasCompletionActionBar()) {
        return Promise.resolve({
          status: 'finished',
          lastResponse: lastText,
          stopButtonDetected: false,
          completionActionBarDetected: hasCompletionActionBar(),
          assistantCount,
        })
      }
      // 选择器无关的兜底：基于 DOM 变化时间戳
      const timeSinceMutation = Date.now() - lastMutationTimestamp
      if (timeSinceMutation < 2000) {
        return Promise.resolve({ status: 'streaming', lastResponse: lastText, stopButtonDetected: false, assistantCount })
      }
      if (!lastText) return Promise.resolve({ status: 'idle', stopButtonDetected: false, assistantCount })
      // 有文本、无停止按钮、最近 2 秒无 DOM 变化 → 判定已完成
      return Promise.resolve({ status: 'finished', lastResponse: lastText, stopButtonDetected: false, assistantCount })
    },
  }
}
