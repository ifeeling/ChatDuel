import type { AIPlatform } from '../types'

export interface PanelExpandText {
  expandTitle: string
  restoreTitle: string
  expandedBadge: string
  bannerCopy: (platformLabel: string, activeCount: number) => string
  bannerRestore: string
}

export interface PanelExpandControllerOptions {
  panelsContainer: HTMLElement
  bannerEl: HTMLElement
  bannerCopyEl: HTMLElement
  bannerRestoreBtn: HTMLButtonElement
  getActivePlatforms: () => AIPlatform[]
  getPlatformLabel: (platform: AIPlatform) => string
  getText: () => PanelExpandText
}

export interface PanelExpandSyncOptions {
  followReplacement?: { from: AIPlatform; to: AIPlatform }
}

export interface PanelExpandController {
  getExpandedPlatform: () => AIPlatform | null
  expand: (platform: AIPlatform) => void
  restore: () => void
  toggle: (platform: AIPlatform) => void
  sync: (options?: PanelExpandSyncOptions) => void
  handleEscape: (hasBlockingOverlay: boolean) => boolean
}

/**
 * 单 AI 面板放大 / 还原控制器。
 *
 * 严格约束：
 * - 不修改 DOM 顺序（避免 Chrome 重载 iframe）
 * - 不设置 panel.hidden（避免影响 activePlatforms() / @ 提及 / 群发 / 转发 / 总结 / 体检）
 * - 不修改内联 panel.style.order / panel.style.gridColumn 或使用 display: none（保留网格排列、滚动位置与后台 iframe 非零几何）
 */
export function createPanelExpandController(
  options: PanelExpandControllerOptions,
): PanelExpandController {
  let expandedPlatform: AIPlatform | null = null
  let savedScrollTop = 0

  function sync(syncOptions?: PanelExpandSyncOptions): void {
    const wasExpanded = options.panelsContainer.classList.contains('has-expanded-panel')
    const active = options.getActivePlatforms()
    const replacement = syncOptions?.followReplacement
    if (replacement && expandedPlatform === replacement.from && active.includes(replacement.to)) {
      expandedPlatform = replacement.to
    }
    if (expandedPlatform !== null && (!active.includes(expandedPlatform) || active.length <= 1)) {
      expandedPlatform = null
    }

    const text = options.getText()
    const isAnyExpanded = expandedPlatform !== null
    const canExpand = active.length > 1

    options.panelsContainer.classList.toggle('has-expanded-panel', isAnyExpanded)
    if (wasExpanded && !isAnyExpanded) {
      options.panelsContainer.scrollTop = savedScrollTop
      savedScrollTop = 0
    }

    const panels = options.panelsContainer.querySelectorAll<HTMLElement>('.panel[data-platform]')
    panels.forEach((panel) => {
      const platform = panel.dataset.platform as AIPlatform | undefined
      const isExpanded = isAnyExpanded && platform === expandedPlatform
      panel.classList.toggle('panel-expanded', isExpanded)
      panel.toggleAttribute('inert', isAnyExpanded && !isExpanded)

      const badge = panel.querySelector<HTMLElement>('.panel-expanded-badge')
      if (badge) badge.textContent = text.expandedBadge

      const expandBtn = panel.querySelector<HTMLButtonElement>('.panel-expand')
      if (expandBtn) {
        expandBtn.hidden = !canExpand
        expandBtn.disabled = !canExpand
        expandBtn.setAttribute('aria-pressed', isExpanded ? 'true' : 'false')
        expandBtn.setAttribute('aria-label', isExpanded ? text.restoreTitle : text.expandTitle)
      }
    })

    options.bannerEl.hidden = !isAnyExpanded
    if (isAnyExpanded && expandedPlatform !== null) {
      options.bannerCopyEl.textContent = text.bannerCopy(
        options.getPlatformLabel(expandedPlatform),
        active.length,
      )
      options.bannerRestoreBtn.textContent = text.bannerRestore
    } else {
      options.bannerCopyEl.textContent = ''
    }
  }

  function expand(platform: AIPlatform): void {
    const active = options.getActivePlatforms()
    if (active.length <= 1 || !active.includes(platform)) return
    if (expandedPlatform === null) {
      savedScrollTop = options.panelsContainer.scrollTop
    }
    expandedPlatform = platform
    sync()
    options.panelsContainer.scrollTop = 0
  }

  function restore(): void {
    expandedPlatform = null
    sync()
  }

  function toggle(platform: AIPlatform): void {
    if (expandedPlatform === platform) restore()
    else expand(platform)
  }

  function handleEscape(hasBlockingOverlay: boolean): boolean {
    if (hasBlockingOverlay || expandedPlatform === null) return false
    restore()
    return true
  }

  return {
    getExpandedPlatform: () => expandedPlatform,
    expand,
    restore,
    toggle,
    sync,
    handleEscape,
  }
}
