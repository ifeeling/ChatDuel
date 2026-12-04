// 原生界面：在嵌入的官方网页里，把底部那条输入区移出排版。
// 不用 display:none / visibility:hidden / opacity:0。DeepSeek、豆包和 Claude
// 会用这些信号判断按钮是否还在，藏起来之后统一输入框仍要能往这条输入区里发消息、点停止。
//
// 输入框可能在网页的内部封装里（shadow root）。查找、往上包住按钮、写样式都要穿过这层。

import { containsDeep, parentAcross, querySelectorAllDeep, shadowContaining } from '../adapters/shared/deep-query'

export const NATIVE_COMPOSER_INPUT_SELECTOR = 'textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="textbox"]'
export const NATIVE_COMPOSER_ATTR = 'data-chatduel-native-composer'
export const NATIVE_COMPOSER_STYLE_ID = 'chatduel-native-composer-style'
export const NATIVE_COMPOSER_STYLE = `[${NATIVE_COMPOSER_ATTR}="hidden"]{position:absolute !important;width:1px !important;height:1px !important;overflow:hidden !important;clip:rect(0,0,0,0) !important;clip-path:inset(50%) !important;white-space:nowrap !important;pointer-events:none !important;}`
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
].join(', ')
export const NATIVE_COMPOSER_KNOWN_STYLE = `html[${NATIVE_COMPOSER_MODE_ATTR}="hidden"] :is(${NATIVE_COMPOSER_KNOWN_SELECTOR}){position:absolute !important;width:1px !important;height:1px !important;overflow:hidden !important;clip:rect(0,0,0,0) !important;clip-path:inset(50%) !important;white-space:nowrap !important;pointer-events:none !important;}`

const PAGE_PROSE_LENGTH = 24
const SENTENCE_PUNCTUATION = /[?？。！!]/
const CONTROL_SELECTOR = 'button, a, input, textarea, select, [role="button"], [role="tab"], [contenteditable], [role="textbox"]'
const LAID_OUT_MIN_PX = 8
const PAGE_BLOCK_SELECTOR = 'h1, h2, h3, h4, article, [role="article"]'
const NOT_PAGE_CONTENT = 'script, style, noscript, template, svg, link, meta'

export interface NativeComposerVisibilityOptions {
  document: Document
  embedded: boolean
  inputSelector?: string
  readVisible: () => Promise<boolean>
  subscribe: (onChange: (visible: boolean) => void) => () => void
}

function proseText(element: HTMLElement): string {
  const clone = element.cloneNode(true) as HTMLElement
  clone.querySelectorAll(CONTROL_SELECTOR).forEach((node) => node.remove())
  return (clone.textContent ?? '').replace(/\s+/g, ' ').trim()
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
  const prose = proseText(element)
  return SENTENCE_PUNCTUATION.test(prose) || prose.length >= PAGE_PROSE_LENGTH
}

// 短回复没有句号，气泡也不高。只看高度会继续往上包，把整栏对话藏成一块空白。
// 输入区内部的按钮文字不算对话，按钮会被去掉后再数剩下的字。
function hasConversationText(element: HTMLElement): boolean {
  if (isPageBlock(element)) return true
  const rect = element.getBoundingClientRect()
  const height = Math.max(rect.height, element.scrollHeight)
  // 不到一行高的是输入区里的标签，不是消息。没布局时（测试环境）也不拿字数判断。
  if (height < 64) return false
  return proseText(element).length >= 8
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
  const buttons = querySelectorAllDeep<HTMLElement>(root, 'button, [role="button"]')
  const shells = [...new Set(buttons.map((button) => findNativeComposerShell(button)))]
    .filter((shell) => isLaidOut(shell) && !isPageBlock(shell))
  if (shells.length === 0) return null
  const height = viewHeight(root)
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
  const chrome = findBottomChrome(root)
  const picked = !fromInput
    ? chrome
    : (
      chrome
      && !isLaidOut(fromInput)
      && isLaidOut(chrome)
      && boxBottom(chrome) > boxBottom(fromInput) + LAID_OUT_MIN_PX
    )
      ? chrome
      : fromInput
  if (picked && coversConversation(picked)) return null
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
  if (root instanceof Document) return root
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
  if (!shell) return
  ensureStyle(shell)
  if (shell.getAttribute(NATIVE_COMPOSER_ATTR) !== 'hidden') {
    shell.setAttribute(NATIVE_COMPOSER_ATTR, 'hidden')
  }
  for (const element of markedElements(root)) {
    if (element !== shell) element.removeAttribute(NATIVE_COMPOSER_ATTR)
  }
}

const REAPPLY_INTERVAL_MS = 2000

function hideIsAlreadyHolding(doc: Document): boolean {
  const marked = doc.querySelector<HTMLElement>(`[${NATIVE_COMPOSER_ATTR}="hidden"]`)
  if (!marked || !marked.isConnected) return false
  // 误把整段回答藏进去之后要能改回来，不能一直停在这次错误标记上。
  if (coversConversation(marked)) return false
  // 整栏对话被收进去时，屏幕高度会被收成 1 像素，但内容高度还在。输入条本身不会有这么高。
  if (Math.max(marked.getBoundingClientRect().height, marked.scrollHeight) >= 400) return false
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
  const apply = () => {
    if (disposed) return
    applyNativeComposerVisibility(options.document, ready ? visible : false, selector)
  }
  const armTimer = () => {
    window.clearInterval(timer)
    timer = 0
    if (disposed || visible) return
    timer = window.setInterval(apply, REAPPLY_INTERVAL_MS)
  }
  let scheduled = false
  const schedule = () => {
    if (scheduled || disposed) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      apply()
    })
  }
  const observer = new MutationObserver(() => schedule())
  observer.observe(options.document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [NATIVE_COMPOSER_ATTR],
  })
  const unsubscribe = options.subscribe((next) => {
    ready = true
    visible = next
    apply()
    armTimer()
  })
  void options.readVisible().then((next) => {
    if (disposed) return
    ready = true
    visible = next
    apply()
    armTimer()
  })
  apply()
  armTimer()
  return () => {
    disposed = true
    window.clearInterval(timer)
    observer.disconnect()
    unsubscribe()
    applyNativeComposerVisibility(options.document, true, selector)
  }
}
