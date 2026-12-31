// 来历：ifeeling/ChatDuel-extension-private#54｜解决：全页面统一 150ms 延迟深色悬浮气泡，支持视口边界钳位与右对齐｜可删条件：#54 悬浮提示机制被替代时可删

export const FLOATING_TOOLTIP_DELAY_MS = 150
export const FLOATING_TOOLTIP_VIEWPORT_MARGIN_PX = 8
export const FLOATING_TOOLTIP_OFFSET_PX = 7

export interface FloatingTooltipOptions {
  root?: Document
  container?: HTMLElement
  delayMs?: number
  viewportMarginPx?: number
  resolveKey?: (key: string) => string
}

export interface FloatingTooltipController {
  element: HTMLDivElement
  hide: () => void
  dispose: () => void
}

function findTooltipAnchor(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null
  return target.closest<HTMLElement>('[data-tooltip], [data-tooltip-key]')
}

export function createFloatingTooltip(options: FloatingTooltipOptions = {}): FloatingTooltipController {
  const doc = options.root ?? document
  const win = doc.defaultView ?? window
  const delayMs = options.delayMs ?? FLOATING_TOOLTIP_DELAY_MS
  const margin = options.viewportMarginPx ?? FLOATING_TOOLTIP_VIEWPORT_MARGIN_PX
  const resolveKey = options.resolveKey

  const existing = doc.getElementById('floating-tooltip') as HTMLDivElement | null
  const created = !existing
  const element = existing ?? doc.createElement('div')
  if (created) {
    element.id = 'floating-tooltip'
    element.className = 'floating-tooltip'
    element.setAttribute('role', 'tooltip')
    element.hidden = true
    const mountParent = options.container ?? doc.body
    mountParent.appendChild(element)
  }

  let showTimer: ReturnType<typeof setTimeout> | null = null
  let activeAnchor: HTMLElement | null = null
  let isVisible = false

  function clearTimer(): void {
    if (showTimer !== null) {
      clearTimeout(showTimer)
      showTimer = null
    }
  }

  function hide(): void {
    clearTimer()
    activeAnchor = null
    isVisible = false
    element.classList.remove('is-visible')
    element.hidden = true
  }

  function resolveText(anchor: HTMLElement): string {
    const direct = anchor.dataset.tooltip?.trim()
    if (direct) return direct
    const key = anchor.dataset.tooltipKey?.trim()
    if (!key) return ''
    return (resolveKey ? resolveKey(key) : key).trim()
  }

  function positionAndShow(anchor: HTMLElement, text: string): void {
    if (!anchor.isConnected) {
      hide()
      return
    }
    element.textContent = text
    element.hidden = false
    element.classList.add('is-visible')
    isVisible = true

    const anchorRect = anchor.getBoundingClientRect()
    const tipRect = element.getBoundingClientRect()
    const tipW = tipRect.width || element.offsetWidth || 180
    const tipH = tipRect.height || element.offsetHeight || 28
    const vw = win.innerWidth || doc.documentElement.clientWidth || 1024
    const vh = win.innerHeight || doc.documentElement.clientHeight || 768

    const placement = anchor.dataset.tooltipPlacement === 'bottom' ? 'bottom' : 'top'
    const align = anchor.dataset.tooltipAlign === 'right'
      ? 'right'
      : anchor.dataset.tooltipAlign === 'left'
        ? 'left'
        : 'center'

    let top = placement === 'bottom'
      ? anchorRect.bottom + FLOATING_TOOLTIP_OFFSET_PX
      : anchorRect.top - tipH - FLOATING_TOOLTIP_OFFSET_PX
    if (placement === 'top' && top < margin) {
      top = anchorRect.bottom + FLOATING_TOOLTIP_OFFSET_PX
    } else if (placement === 'bottom' && top + tipH > vh - margin) {
      top = anchorRect.top - tipH - FLOATING_TOOLTIP_OFFSET_PX
    }
    top = Math.max(margin, Math.min(top, Math.max(margin, vh - tipH - margin)))

    let left = align === 'right'
      ? anchorRect.right - tipW
      : align === 'left'
        ? anchorRect.left
        : anchorRect.left + anchorRect.width / 2 - tipW / 2
    left = Math.max(margin, Math.min(left, Math.max(margin, vw - tipW - margin)))

    element.style.top = `${Math.round(top)}px`
    element.style.left = `${Math.round(left)}px`
  }

  function handleEnter(event: Event): void {
    const anchor = findTooltipAnchor(event.target)
    if (!anchor) return
    if (anchor === activeAnchor && (showTimer !== null || isVisible)) return
    hide()
    const text = resolveText(anchor)
    if (!text) return
    activeAnchor = anchor
    showTimer = setTimeout(() => {
      showTimer = null
      if (activeAnchor !== anchor) return
      const latestText = resolveText(anchor)
      if (!latestText) {
        hide()
        return
      }
      positionAndShow(anchor, latestText)
    }, delayMs)
  }

  function handleLeave(event: Event): void {
    if (!activeAnchor) return
    const related = (event as MouseEvent | FocusEvent).relatedTarget
    if (related instanceof Node && activeAnchor.contains(related)) return
    hide()
  }

  function handlePointerDown(): void {
    hide()
  }

  function handleScroll(): void {
    hide()
  }

  function handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      hide()
    }
  }

  doc.addEventListener('pointerover', handleEnter, true)
  doc.addEventListener('mouseover', handleEnter, true)
  doc.addEventListener('focusin', handleEnter, true)
  doc.addEventListener('pointerout', handleLeave, true)
  doc.addEventListener('mouseout', handleLeave, true)
  doc.addEventListener('focusout', handleLeave, true)
  doc.addEventListener('pointerdown', handlePointerDown, true)
  doc.addEventListener('mousedown', handlePointerDown, true)
  doc.addEventListener('scroll', handleScroll, { capture: true, passive: true })
  doc.addEventListener('keydown', handleKeyDown, true)

  function dispose(): void {
    hide()
    doc.removeEventListener('pointerover', handleEnter, true)
    doc.removeEventListener('mouseover', handleEnter, true)
    doc.removeEventListener('focusin', handleEnter, true)
    doc.removeEventListener('pointerout', handleLeave, true)
    doc.removeEventListener('mouseout', handleLeave, true)
    doc.removeEventListener('focusout', handleLeave, true)
    doc.removeEventListener('pointerdown', handlePointerDown, true)
    doc.removeEventListener('mousedown', handlePointerDown, true)
    doc.removeEventListener('scroll', handleScroll, true)
    doc.removeEventListener('keydown', handleKeyDown, true)
    if (created && element.parentNode) {
      element.remove()
    }
  }

  return {
    element,
    hide,
    dispose,
  }
}
