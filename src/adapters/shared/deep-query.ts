// 五个 AI 网页都会把输入区塞进开放或封闭的内部封装（shadow root）。
// document.querySelector 看不见里面的节点。这里统一钻进去，藏原生界面和发送共用。

const LAID_OUT_MIN_PX = 8

// 内容脚本里，封闭封装的子节点有时 parentElement 和 getRootNode 都指不回去。
// 查找时记下封装的宿主，往上包住整条输入区时才能跳出去。
const hostOf = new WeakMap<Node, HTMLElement>()

export function shadowRootOf(element: Element): ShadowRoot | null {
  if (element.shadowRoot) return element.shadowRoot
  if (!(element instanceof HTMLElement)) return null
  const opener = globalThis.chrome?.dom?.openOrClosedShadowRoot
  if (typeof opener !== 'function') return null
  try {
    return opener(element) ?? null
  } catch {
    return null
  }
}

export function parentAcross(element: HTMLElement): HTMLElement | null {
  if (element.parentElement) return element.parentElement
  const root = element.getRootNode()
  if (root instanceof ShadowRoot && root.host instanceof HTMLElement) return root.host
  return hostOf.get(element) ?? null
}

export function closestDeep(element: Element, selector: string): HTMLElement | null {
  let current: Node | null = element
  while (current) {
    if (current instanceof HTMLElement && current.matches(selector)) return current
    if (current instanceof ShadowRoot) current = current.host
    else current = current.parentNode
  }
  return null
}

/** 节点所在的内部封装。内容脚本看不到边界时，用查找阶段记下的宿主。 */
export function shadowContaining(node: Node): ShadowRoot | null {
  let current: Node | null = node
  const seen = new Set<Node>()
  while (current && !seen.has(current)) {
    seen.add(current)
    const root = current.getRootNode()
    if (root instanceof ShadowRoot) return root
    if (current instanceof HTMLElement) {
      const host = hostOf.get(current)
      if (host) {
        const shadow = shadowRootOf(host)
        if (shadow) return shadow
      }
      current = current.parentElement ?? hostOf.get(current) ?? null
      continue
    }
    current = current.parentNode
  }
  return null
}

export function containsDeep(ancestor: Node, node: Node): boolean {
  let current: Node | null = node
  while (current) {
    if (current === ancestor) return true
    if (current instanceof ShadowRoot) current = current.host
    else current = current.parentNode
  }
  return false
}

export function querySelectorAllDeep<T extends Element>(root: ParentNode, selector: string): T[] {
  const found: T[] = []
  const visit = (scope: ParentNode) => {
    try {
      found.push(...scope.querySelectorAll<T>(selector))
    } catch {
      // 选择器无效时仍继续钻进内部封装。
    }
    for (const element of scope.querySelectorAll('*')) {
      const shadow = shadowRootOf(element)
      if (!shadow || !(element instanceof HTMLElement)) continue
      for (const child of shadow.children) {
        if (child instanceof HTMLElement) hostOf.set(child, element)
      }
      visit(shadow)
    }
  }
  visit(root)
  return found
}

function isLaidOut(element: Element): boolean {
  const rect = element.getBoundingClientRect()
  return rect.width >= LAID_OUT_MIN_PX && rect.height >= LAID_OUT_MIN_PX
}

function lowest<T extends Element>(items: T[]): T {
  return items.reduce((best, item) => (
    item.getBoundingClientRect().bottom >= best.getBoundingClientRect().bottom ? item : best
  ))
}

/** 选择器没命中普通页面时，再进内部封装。有实际宽高的，取最靠下的那一个。 */
export function queryVisibleDeep<T extends Element>(selector: string, root: ParentNode = document): T | null {
  const matches = querySelectorAllDeep<T>(root, selector)
  const laid = matches.filter(isLaidOut)
  if (laid.length > 0) return lowest(laid)
  return matches[0] ?? null
}
