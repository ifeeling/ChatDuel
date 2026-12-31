// 原生界面：在嵌入的官方网页里，把底部那条输入区移出排版。
// 不用 display:none / visibility:hidden / opacity:0。DeepSeek、豆包和 Claude
// 会用这些信号判断按钮是否还在，藏起来之后统一输入框仍要能往这条输入区里发消息、点停止。
//
// 输入框可能在网页的内部封装里（shadow root）。查找、往上包住按钮、写样式都要穿过这层。

import { containsDeep, parentAcross, querySelectorAllDeep, shadowContaining } from '../adapters/shared/deep-query'

export const NATIVE_COMPOSER_INPUT_SELECTOR = 'textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"]'
export const NATIVE_COMPOSER_ATTR = 'data-chatduel-native-composer'
export const NATIVE_COMPOSER_STYLE_ID = 'chatduel-native-composer-style'
export const NATIVE_COMPOSER_STYLE = `[${NATIVE_COMPOSER_ATTR}="hidden"]{position:absolute !important;width:1px !important;height:1px !important;overflow:hidden !important;clip:rect(0,0,0,0) !important;clip-path:inset(50%) !important;pointer-events:none !important;}`
export const NATIVE_COMPOSER_MODE_ATTR = 'data-chatduel-native'
export const NATIVE_COMPOSER_KNOWN_STYLE_ID = 'chatduel-native-composer-known-style'
// 这些是各家官网自己的输入区标记，和 ChatBrawl 藏原生界面时用的是同一批。
// 不靠我们事后贴上的属性，页面重画也还在。DeepSeek 的类名每次构建都会变，所以不写在这里。
export const NATIVE_COMPOSER_KNOWN_SELECTOR = [
  'form[data-type="unified-composer"]',
  'form[data-chatgpt-composer]',
  'form[data-thread-find-composer]',
  'form[data-composer-placement]',
  '[data-composer-surface-variant]:has([data-composer-markdown])',
  'form:has([data-testid="chat-input"])',
  'fieldset:has([data-testid="chat-input"])',
  'div[data-testid="chat-input-grid-container"]',
  'div[data-testid="chat-input"]',
  '.input-area-container',
  '#input-engine-container',
  'div[data-testid="chat_input"]',
  'div[data-testid="chat_footer_skill_bar"]',
  '.chat-editor:has(.chat-input-editor)',
  '.chat-input-box:has(.chat-input-editor)',
].join(', ')
export const NATIVE_COMPOSER_KNOWN_STYLE = `html[${NATIVE_COMPOSER_MODE_ATTR}="hidden"] :is(${NATIVE_COMPOSER_KNOWN_SELECTOR}){position:absolute !important;width:1px !important;height:1px !important;overflow:hidden !important;clip:rect(0,0,0,0) !important;clip-path:inset(50%) !important;pointer-events:none !important;}`

const PAGE_PROSE_LENGTH = 24
const SENTENCE_PUNCTUATION = /[?？。！!]/
const CONTROL_SELECTOR = 'button, a, input, textarea, select, [role="button"], [role="tab"], [contenteditable], [role="textbox"]'
const LAID_OUT_MIN_PX = 8
const PAGE_BLOCK_SELECTOR = 'h1, h2, h3, h4, article, [role="article"]'
const NOT_PAGE_CONTENT = 'script, style, noscript, template, svg, link, meta'
const APP_ROOT_SELECTOR = '#root, #app, #__next, main, [role="main"]'

function isKnownComposerShell(el: HTMLElement): boolean {
  try {
    return el.matches(NATIVE_COMPOSER_KNOWN_SELECTOR)
  } catch {
    return false
  }
}

/** 矮格下绝不能把应用根节点、body 唯一可见子节点或占屏大半的大容器当输入区藏掉。 */
function isUnsafeComposerShell(el: HTMLElement, doc: Document): boolean {
  if (el === doc.body || el === doc.documentElement) return true
  if (el.matches(APP_ROOT_SELECTOR)) return true
  if (isKnownComposerShell(el)) return false
  if (el.parentElement === doc.body) {
    const contentChildren = [...doc.body.children].filter(
      (child) => child instanceof HTMLElement && !child.matches(NOT_PAGE_CONTENT),
    )
    if (contentChildren.length === 1 && contentChildren[0] === el) return true
  }
  const vh = viewHeight(doc)
  const rect = el.getBoundingClientRect()
  if (vh > 0 && rect.height > 2) {
    const heightThreshold = Math.max(220, Math.round(vh * 0.65))
    if (Math.max(rect.height, el.scrollHeight) >= heightThreshold) return true
  }
  return false
}

function isHiddenClippedElement(el: HTMLElement): boolean {
  if (el.getAttribute(NATIVE_COMPOSER_ATTR) === 'hidden') return true
  if (el.ownerDocument.documentElement.getAttribute(NATIVE_COMPOSER_MODE_ATTR) === 'hidden' && isKnownComposerShell(el)) {
    return true
  }
  const rect = el.getBoundingClientRect()
  if (rect.width === 1 && rect.height === 1) return true
  try {
    const style = el.ownerDocument.defaultView?.getComputedStyle?.(el)
    if (style && style.width === '1px' && style.height === '1px' && style.overflow === 'hidden') return true
  } catch {
    // 个别环境 getComputedStyle 可能抛错，忽略并继续检查其他特征
  }
  return false
}

/**
 * 隐藏态写入 / paste / 发送的微秒级临时解裁保护（参照 chatgpt-page-world.ts）。
 * 非隐藏态直接返回空函数，零副作用；隐藏态返回恢复原 style 的回调，须在 finally 中调用。
 */
export function temporarilyUnclipComposer(target: HTMLElement): () => void {
  const { body, documentElement } = target.ownerDocument
  const chain: HTMLElement[] = []
  let node: HTMLElement | null = target
  let topClippedIndex = -1
  for (let depth = 0; node && node !== body && node !== documentElement && depth < 10; depth += 1) {
    chain.push(node)
    if (isHiddenClippedElement(node)) topClippedIndex = chain.length - 1
    node = parentAcross(node)
  }
  if (topClippedIndex < 0) return () => {}

  const nodes = chain.slice(0, topClippedIndex + 1)
  const saved = nodes.map((item) => [item, item.getAttribute('style')] as [HTMLElement, string | null])
  for (const item of nodes) {
    item.style.setProperty('position', 'fixed', 'important')
    item.style.setProperty('left', '0', 'important')
    item.style.setProperty('bottom', '0', 'important')
    item.style.setProperty('width', '640px', 'important')
    item.style.setProperty('height', '140px', 'important')
    item.style.setProperty('overflow', 'visible', 'important')
    item.style.setProperty('clip', 'auto', 'important')
    item.style.setProperty('clip-path', 'none', 'important')
    item.style.setProperty('pointer-events', 'auto', 'important')
  }
  return () => {
    for (const [item, style] of saved) {
      if (style == null) item.removeAttribute('style')
      else item.setAttribute('style', style)
    }
  }
}

export interface NativeComposerVisibilityOptions {
  document: Document
  embedded: boolean
  inputSelector?: string
  readVisible: () => Promise<boolean>
  subscribe: (onChange: (visible: boolean) => void) => () => void
}

function appendNormalizedChunk(state: { length: number; endsWithSpace: boolean; hasPunctuation: boolean }, raw: string): void {
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v' || ch === '\u00a0') {
      if (state.length > 0 && !state.endsWithSpace) {
        state.length += 1
        state.endsWithSpace = true
      }
      continue
    }
    state.length += 1
    state.endsWithSpace = false
    if (SENTENCE_PUNCTUATION.test(ch)) state.hasPunctuation = true
  }
}

/** 零拷贝统计可见散文文本是否达到长度或包含句末标点，跳过控件和脚本子树并支持提前终止。 */
function matchesProseThreshold(element: HTMLElement, minLength: number, matchPunctuation: boolean): boolean {
  const state = { length: 0, endsWithSpace: false, hasPunctuation: false }
  const stack: Node[] = [element]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.nodeType === Node.TEXT_NODE) {
      appendNormalizedChunk(state, node.textContent ?? '')
      if ((matchPunctuation && state.hasPunctuation) || state.length >= minLength) {
        return true
      }
      continue
    }
    if (node !== element && node instanceof HTMLElement) {
      if (node.matches(CONTROL_SELECTOR) || node.matches(NOT_PAGE_CONTENT)) continue
    }
    const children = node.childNodes
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push(children[i])
    }
  }
  const effectiveLength = state.endsWithSpace ? state.length - 1 : state.length
  return (matchPunctuation && state.hasPunctuation) || effectiveLength >= minLength
}

function shadowContainsPage(element: HTMLElement): boolean {
  const shadow = element.shadowRoot
  if (!shadow) return false
  if (shadow.querySelector(PAGE_BLOCK_SELECTOR)) return true
  const prose = (shadow.textContent ?? '').replace(/\s+/g, ' ').trim()
  return SENTENCE_PUNCTUATION.test(prose) || prose.length >= PAGE_PROSE_LENGTH
}

function isPageBlock(element: HTMLElement): boolean {
  if (element.matches(NOT_PAGE_CONTENT)) return false
  if (element.matches(PAGE_BLOCK_SELECTOR) || element.querySelector(PAGE_BLOCK_SELECTOR)) return true
  // Gemini 把标题和回答放在内部封装里。只看外面的文字会以为这是空盒子，于是把整栏对话一起藏掉。
  if (shadowContainsPage(element)) return true
  for (const node of element.querySelectorAll('*')) {
    if (node instanceof HTMLElement && shadowContainsPage(node)) return true
  }
  return matchesProseThreshold(element, PAGE_PROSE_LENGTH, true)
}

// 短回复没有句号，气泡也不高。只看高度会继续往上包，把整栏对话藏成一块空白。
// 输入区内部的按钮文字不算对话，按钮会被去掉后再数剩下的字。
function hasConversationText(element: HTMLElement): boolean {
  if (isPageBlock(element)) return true
  const rect = element.getBoundingClientRect()
  const height = Math.max(rect.height, element.scrollHeight)
  // 不到一行高的是输入区里的标签，不是消息。没布局时（测试环境）也不拿字数判断。
  if (height < 64) return false
  return matchesProseThreshold(element, 8, false)
}

/** 回答标题在内部封装里时，querySelector 看不到，但这样的盒子不能当输入区藏。 */
function coversConversation(shell: HTMLElement): boolean {
  const selector = `${PAGE_BLOCK_SELECTOR}, model-response`
  if (shell.querySelector(selector)) return true
  for (const node of shell.querySelectorAll('*')) {
    if (!(node instanceof HTMLElement) || !node.shadowRoot) continue
    if (node.shadowRoot.querySelector(selector)) return true
  }
  const input = shell.querySelector<HTMLElement>(NATIVE_COMPOSER_INPUT_SELECTOR)
  if (!input || !shell.contains(input)) return false
  // 对话经常包在同一层里面，不在最外层的直接子节点上。
  // 被收成 1 像素之后屏幕高度是 0，但文字还在，所以从输入框往上对每一层的兄弟节点看文字。
  let node: HTMLElement | null = input
  while (node && node !== shell) {
    if (siblingsOf(node).some((sibling) => hasConversationText(sibling))) return true
    const parent = parentAcross(node)
    if (!parent || parent === shell) break
    node = parent
  }
  return false
}

function closestKnownComposer(input: HTMLElement): HTMLElement | null {
  let node: HTMLElement | null = input
  const { body, documentElement } = input.ownerDocument
  while (node && node !== body && node !== documentElement) {
    if (node.matches(NATIVE_COMPOSER_KNOWN_SELECTOR)) return node
    node = parentAcross(node)
  }
  return null
}

function boxBottom(el: HTMLElement): number {
  return el.getBoundingClientRect().bottom
}

function isLaidOut(el: HTMLElement): boolean {
  const rect = el.getBoundingClientRect()
  return rect.width >= LAID_OUT_MIN_PX && rect.height >= LAID_OUT_MIN_PX
}

function lowest(inputs: HTMLElement[]): HTMLElement {
  return inputs.reduce((best, input) => boxBottom(input) >= boxBottom(best) ? input : best)
}

export function findNativeComposerInput(root: ParentNode, selector: string): HTMLElement | null {
  const inputs = querySelectorAllDeep<HTMLElement>(root, selector)
  if (inputs.length === 0) return null
  // 已经藏住的那条还在，就继续用它。页面上另有一条更靠下、还占着位置的输入框时才换过去。
  const current = querySelectorAllDeep<HTMLElement>(root, `[${NATIVE_COMPOSER_ATTR}="hidden"]`)
    .find((shell) => inputs.some((input) => containsDeep(shell, input))) ?? null
  const sizedOutside = inputs.filter((input) => isLaidOut(input) && !(current && containsDeep(current, input)))
  if (sizedOutside.length > 0) {
    const challenger = lowest(sizedOutside)
    if (!current || boxBottom(challenger) > boxBottom(current) + LAID_OUT_MIN_PX) return challenger
  }
  if (current) {
    const inside = inputs.filter((input) => containsDeep(current, input))
    if (inside.length > 0) return lowest(inside)
  }
  const sized = inputs.filter(isLaidOut)
  return lowest(sized.length > 0 ? sized : inputs)
}

/** 包住输入框、以及贴在同一条上的按钮；遇到问候、推荐或回答就停。 */
function siblingsOf(node: HTMLElement): HTMLElement[] {
  const parent = node.parentElement ?? (node.parentNode instanceof ShadowRoot ? node.parentNode : null)
  if (!parent) return []
  return [...parent.children].filter((el): el is HTMLElement => el instanceof HTMLElement && el !== node)
}

export function findNativeComposerShell(input: HTMLElement): HTMLElement {
  let shell = input
  let node = input
  const { body, documentElement } = input.ownerDocument
  while (true) {
    const parent = parentAcross(node)
    if (!parent || parent === body || parent === documentElement) break
    if (isUnsafeComposerShell(parent, input.ownerDocument)) break
    if (siblingsOf(node).some(hasConversationText)) break
    shell = parent
    node = parent
  }
  return shell
}

function ensureStyle(node: Node): void {
  const root = shadowContaining(node) ?? node.ownerDocument ?? document
  if (root instanceof Document) {
    if (root.getElementById(NATIVE_COMPOSER_STYLE_ID)) return
    const style = root.createElement('style')
    style.id = NATIVE_COMPOSER_STYLE_ID
    style.textContent = NATIVE_COMPOSER_STYLE
    ;(root.head ?? root.documentElement).appendChild(style)
    return
  }
  if (!(root instanceof ShadowRoot) || root.querySelector(`#${NATIVE_COMPOSER_STYLE_ID}`)) return
  const style = root.ownerDocument.createElement('style')
  style.id = NATIVE_COMPOSER_STYLE_ID
  style.textContent = NATIVE_COMPOSER_STYLE
  root.appendChild(style)
}

/** 远程选择器可能还指着旧输入框；和新出现的输入框一起找，避免发完消息后漏藏。 */
export function composerInputSelector(inputSelector?: string): string {
  const extra = inputSelector?.trim()
  if (!extra || extra === NATIVE_COMPOSER_INPUT_SELECTOR) return NATIVE_COMPOSER_INPUT_SELECTOR
  return `${extra}, ${NATIVE_COMPOSER_INPUT_SELECTOR}`
}

function viewHeight(root: ParentNode): number {
  const view = root instanceof Document ? root.defaultView : root.ownerDocument?.defaultView
  return view?.innerHeight ?? 0
}

/** 标准输入框对不上时，用最靠下、最宽的那条按钮栏。页头和回答旁边的复制按钮不在这条上。 */
function findBottomChrome(root: ParentNode): HTMLElement | null {
  const height = viewHeight(root)
  const allButtons = querySelectorAllDeep<HTMLElement>(root, 'button, [role="button"]')
  const sizedButtons = allButtons.filter(isLaidOut)
  // 当按钮本身在测试里没设尺寸但外层表单设了尺寸时，回退用全量按钮；真实页面里只看有尺寸且在下半屏的按钮。
  const candidateButtons = sizedButtons.length > 0
    ? (height > 0 ? sizedButtons.filter((button) => boxBottom(button) >= height * 0.55) : sizedButtons)
    : allButtons
  const doc = ownerDocumentOf(root)
  const shells = [...new Set(candidateButtons.map((button) => findNativeComposerShell(button)))]
    .filter((shell) => isLaidOut(shell) && !isPageBlock(shell) && (!doc || !isUnsafeComposerShell(shell, doc)))
  if (shells.length === 0) return null
  const low = height > 0 ? shells.filter((shell) => boxBottom(shell) >= height * 0.55) : shells
  if (low.length === 0) return null
  const maxBottom = Math.max(...low.map(boxBottom))
  const near = low.filter((shell) => boxBottom(shell) >= maxBottom - 80)
  return near.reduce((best, shell) => (
    shell.getBoundingClientRect().width >= best.getBoundingClientRect().width ? shell : best
  ))
}

function chooseComposerShell(root: ParentNode, input: HTMLElement | null): HTMLElement | null {
  // 官网自己的输入区标记已经对上时，就用它。样式先把这条收成 1 像素后，
  // 不能改去藏更靠下的按钮栏，否则会把整段回答包进去。
  const known = input ? closestKnownComposer(input) : null
  if (known && !coversConversation(known)) return known
  const fromInput = input ? findNativeComposerShell(input) : null
  // 输入框自身已经定位且有尺寸时，不再全页扫底部按钮栏，避免流式输出期间重复爬树卡死主线程。
  if (fromInput && isLaidOut(fromInput)) {
    return coversConversation(fromInput) ? null : fromInput
  }
  const chrome = findBottomChrome(root)
  const picked = !fromInput
    ? chrome
    : (
      chrome
      && isLaidOut(chrome)
      && boxBottom(chrome) > boxBottom(fromInput) + LAID_OUT_MIN_PX
    )
      ? chrome
      : fromInput
  const doc = ownerDocumentOf(root)
  if (picked && (coversConversation(picked) || (doc && isUnsafeComposerShell(picked, doc)))) return null
  return picked
}

function markedElements(root: ParentNode): HTMLElement[] {
  return querySelectorAllDeep<HTMLElement>(root, `[${NATIVE_COMPOSER_ATTR}]`)
}

/** 各平台选择器对不上新输入框时，改找底部那条真正的输入区。藏和发送用同一个结果。 */
export function locateComposerInput(selector: string | readonly string[]): HTMLElement | null {
  const extra = (Array.isArray(selector) ? selector : [selector])
    .map((item) => item.trim())
    .filter(Boolean)
    .join(', ')
  return findNativeComposerInput(document, composerInputSelector(extra))
}

function ownerDocumentOf(root: ParentNode): Document | null {
  if (typeof Document !== 'undefined' && root instanceof Document) return root
  return root.ownerDocument
}

/** 当前文档是不是嵌在别的页面里。用页面自己的窗口判断，不用脚本隔离出来的那个。 */
export function isEmbeddedDocument(doc: Document = document): boolean {
  const view = doc.defaultView
  return !!view && view.parent !== view
}

/** 先按「关掉」藏起来。设置读出来是打开时再显示。这样选择器配置或登录修复卡住时，输入区也不会一直露着。 */
export function primeNativeComposerHidden(doc: Document = document): void {
  if (!isEmbeddedDocument(doc)) return
  doc.documentElement.setAttribute(NATIVE_COMPOSER_MODE_ATTR, 'hidden')
}

function ensureKnownStyle(doc: Document): void {
  if (doc.getElementById(NATIVE_COMPOSER_KNOWN_STYLE_ID)) return
  const style = doc.createElement('style')
  style.id = NATIVE_COMPOSER_KNOWN_STYLE_ID
  style.textContent = NATIVE_COMPOSER_KNOWN_STYLE
  ;(doc.head ?? doc.documentElement).appendChild(style)
}

export function applyNativeComposerVisibility(
  root: ParentNode,
  visible: boolean,
  selector = NATIVE_COMPOSER_INPUT_SELECTOR,
): void {
  const doc = ownerDocumentOf(root)
  if (visible) {
    doc?.documentElement.removeAttribute(NATIVE_COMPOSER_MODE_ATTR)
    for (const element of markedElements(root)) element.removeAttribute(NATIVE_COMPOSER_ATTR)
    return
  }
  if (doc) {
    doc.documentElement.setAttribute(NATIVE_COMPOSER_MODE_ATTR, 'hidden')
    ensureKnownStyle(doc)
  }
  // 已经藏住就别再把整页扫一遍。回答往外冒字时页面会不停改 DOM，每次都重扫会把网页卡死。
  if (doc && hideIsAlreadyHolding(doc)) return
  // 网页换输入框的空档里先别摘标记，否则整条输入区会闪回来。
  const input = findNativeComposerInput(root, selector)
  const shell = chooseComposerShell(root, input)
  if (!shell) {
    // 网页瞬态换框时保留合法旧壳的隐藏标记，但若旧标记是不安全根节点或覆盖了对话则立即摘标防白屏。
    for (const element of markedElements(root)) {
      if (coversConversation(element) || (doc && isUnsafeComposerShell(element, doc))) {
        element.removeAttribute(NATIVE_COMPOSER_ATTR)
      }
    }
    return
  }
  ensureStyle(shell)
  if (shell.getAttribute(NATIVE_COMPOSER_ATTR) !== 'hidden') {
    shell.setAttribute(NATIVE_COMPOSER_ATTR, 'hidden')
  }
  for (const element of markedElements(root)) {
    if (element !== shell) element.removeAttribute(NATIVE_COMPOSER_ATTR)
  }
}

const REAPPLY_INTERVAL_MS = 2000
const MUTATION_THROTTLE_MS = 250

function hideIsAlreadyHolding(doc: Document): boolean {
  const marked = doc.querySelector<HTMLElement>(`[${NATIVE_COMPOSER_ATTR}="hidden"]`)
  if (!marked || !marked.isConnected) return false
  // 即使已被裁成 1×1px，只要命不安全外壳护栏也立刻打破自锁重选。
  if (isUnsafeComposerShell(marked, doc)) return false
  // 误把整段回答藏进去之后要能改回来，不能一直停在这次错误标记上。
  if (coversConversation(marked)) return false
  // 整栏对话被收进去时，屏幕高度会被收成 1 像素，但内容高度还在；矮格下阈值自适应视口高度。
  const vh = viewHeight(doc)
  const maxShellHeight = vh > 0 ? Math.min(400, Math.max(180, Math.round(vh * 0.65))) : 400
  if (Math.max(marked.getBoundingClientRect().height, marked.scrollHeight) >= maxShellHeight) return false
  const inputSelector = 'textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"]'
  return marked.matches(inputSelector) || !!marked.querySelector(inputSelector)
}

export function installNativeComposerVisibility(options: NativeComposerVisibilityOptions): () => void {
  if (!options.embedded) return () => {}
  const selector = composerInputSelector(options.inputSelector)
  // 设置还没读到之前先保持藏住。ChatGPT 会立刻改页面，如果这时按「打开」去撤标记，标记就没了。
  let visible = false
  let ready = false
  let disposed = false
  let timer = 0
  let markedShellCache: HTMLElement | null = null
  const apply = () => {
    if (disposed) return
    applyNativeComposerVisibility(options.document, ready ? visible : false, selector)
    markedShellCache = options.document.querySelector<HTMLElement>(`[${NATIVE_COMPOSER_ATTR}="hidden"]`)
  }
  const armTimer = () => {
    globalThis.clearInterval(timer)
    timer = 0
    if (disposed || visible) return
    timer = globalThis.setInterval(apply, REAPPLY_INTERVAL_MS) as unknown as number
  }
  let scheduled = false
  let trailingTimer = 0
  let lastMutationRunAt = 0
  const observer = new MutationObserver(() => schedule())
  const runApply = () => {
    apply()
    // 丢弃自己设置隐藏属性产生的变更记录，避免自身写入触发下一轮无意义冷却。
    observer.takeRecords()
  }
  const hasConnectedMarkedShell = () => !!markedShellCache && markedShellCache.isConnected
  function schedule() {
    if (scheduled || disposed) return
    const elapsed = Date.now() - lastMutationRunAt
    // 若页面刚把旧输入区整个拆掉（marked 已不在文档里），立即补藏新输入框；
    // 否则流式输出期间的高频 DOM 变动按 250ms 节流合并。
    if (lastMutationRunAt === 0 || elapsed >= MUTATION_THROTTLE_MS || !hasConnectedMarkedShell()) {
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        if (disposed) return
        if (trailingTimer) {
          globalThis.clearTimeout(trailingTimer)
          trailingTimer = 0
        }
        lastMutationRunAt = Date.now()
        runApply()
      })
      return
    }
    if (trailingTimer) return
    trailingTimer = globalThis.setTimeout(() => {
      trailingTimer = 0
      if (disposed) return
      lastMutationRunAt = Date.now()
      runApply()
    }, MUTATION_THROTTLE_MS - elapsed) as unknown as number
  }
  observer.observe(options.document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [NATIVE_COMPOSER_ATTR],
  })
  const unsubscribe = options.subscribe((next) => {
    ready = true
    visible = next
    runApply()
    armTimer()
  })
  void options.readVisible().then((next) => {
    if (disposed) return
    ready = true
    visible = next
    runApply()
    armTimer()
  })
  runApply()
  armTimer()
  return () => {
    disposed = true
    globalThis.clearInterval(timer)
    globalThis.clearTimeout(trailingTimer)
    observer.disconnect()
    unsubscribe()
    applyNativeComposerVisibility(options.document, true, selector)
  }
}
