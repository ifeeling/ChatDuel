// 跑在 ChatGPT 页面自己的环境里。线程输入框只认页面里的编辑器，
// 扩展脚本直接改文字时，发送按钮不会出现。
const WRITE_ATTR = 'data-chatduel-write'

type EditorView = {
  focus?: () => void
  state: {
    doc: { content: { size: number } }
    tr: { insertText: (text: string, from?: number, to?: number) => unknown }
  }
  dispatch: (transaction: unknown) => void
}

type EditorBox = HTMLElement & {
  pmViewDesc?: { view?: EditorView }
}

document.documentElement.setAttribute('data-chatduel-page-world', 'ready')

function hasSendButton(): boolean {
  return !!document.querySelector(
    "button[data-testid='send-button'], form button[type='submit'][aria-label*='发送'], form button[type='submit'][aria-label*='send' i]",
  )
}

function markWrite(kind: string): void {
  document.documentElement.setAttribute(
    'data-chatduel-page-write',
    `${kind}${hasSendButton() ? '-send' : '-nosend'}`,
  )
}

function writeDomValue(box: HTMLElement, text: string): void {
  box.textContent = text
  const build = (type: 'input' | 'beforeinput') => new InputEvent(type, {
    bubbles: true,
    cancelable: true,
    inputType: 'insertText',
    data: text,
  })
  box.dispatchEvent(build('input'))
  box.dispatchEvent(build('beforeinput'))
}

function insertComposerText(box: EditorBox, text: string): void {
  const view = box.pmViewDesc?.view
  if (view) {
    try {
      view.focus?.()
      const size = view.state.doc.content.size
      view.dispatch(view.state.tr.insertText(text, 0, size))
      if ((box.textContent ?? '').includes(text)) {
        markWrite('pm')
        return
      }
    } catch {
      // 编辑器接口对不上时，改用页面上验证过的写法。
    }
  }
  writeDomValue(box, text)
  if ((box.textContent ?? '').includes(text) && hasSendButton()) {
    markWrite('dom')
    return
  }
  const saved = unclip(box)
  try {
    writeDomValue(box, text)
    try {
      box.focus()
      if (typeof document.execCommand === 'function') {
        document.execCommand('selectAll', false)
        document.execCommand('insertText', false, text)
      }
    } catch {
      // 焦点被页面拦住时，上面的赋值仍然留着。
    }
  } finally {
    restoreClip(saved)
  }
  if ((box.textContent ?? '').includes(text)) markWrite(hasSendButton() ? 'open' : 'dom')
  else markWrite('miss')
}

function unclip(box: HTMLElement): Array<[HTMLElement, string | null]> {
  const nodes: HTMLElement[] = []
  let node: HTMLElement | null = box
  while (node) {
    nodes.push(node)
    if (node.tagName === 'FORM') break
    node = node.parentElement
  }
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
  return saved
}

function restoreClip(saved: Array<[HTMLElement, string | null]>): void {
  for (const [item, style] of saved) {
    if (style == null) item.removeAttribute('style')
    else item.setAttribute('style', style)
  }
}

function consumeWriteRequest(): void {
  const box = document.querySelector<EditorBox>(`[${WRITE_ATTR}]`)
  if (!box) return
  const text = box.getAttribute(WRITE_ATTR) ?? ''
  box.removeAttribute(WRITE_ATTR)
  insertComposerText(box, text)
}

document.addEventListener('chatduel-write-composer', consumeWriteRequest)
new MutationObserver(consumeWriteRequest).observe(document.documentElement, {
  attributes: true,
  attributeFilter: [WRITE_ATTR],
  subtree: true,
})
