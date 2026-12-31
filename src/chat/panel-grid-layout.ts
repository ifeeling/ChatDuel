// 来历：ifeeling/ChatDuel-extension-private#54｜解决：2D CSS Grid 多宫格排列、窄窗降列防空白废格与零 DOM 重排应用｜可删条件：#54 方案 B 架构被替代时可删

import type { AIPlatform } from '../types'
import { DEFAULT_LAYOUT_PRESETS, type LayoutPresets } from '../lib/user-settings'

export const MIN_PANEL_SAFE_WIDTH = 320
export const GRID_GAP_PX = 1
export const SCROLLABLE_ROW_HEIGHT_PX = 290

export const ALL_GRID_MODE_CLASSES = [
  'grid-cols-1',
  'grid-cols-2',
  'grid-cols-3',
  'grid-4-auto',
  'grid-4-1row',
  'grid-5-auto',
  'grid-5-2col',
  'grid-6-auto',
  'grid-6-2col',
] as const

export type GridModeClass = (typeof ALL_GRID_MODE_CLASSES)[number]

export interface PanelGridLayoutPlan {
  className: GridModeClass
  scrollable: boolean
  isAutoReflowed: boolean
  effectiveCols: number
  slotGridColumns: string[]
}

export function computeMaxCols(viewportWidth: number): number {
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return Infinity
  return Math.max(1, Math.floor((viewportWidth + GRID_GAP_PX) / (MIN_PANEL_SAFE_WIDTH + GRID_GAP_PX)))
}

function emptySlots(count: number): string[] {
  return count > 0 ? Array.from({ length: count }, () => '') : []
}

export function computePanelGridLayout(
  activeCount: number,
  viewportWidth: number,
  layoutPresets: LayoutPresets = DEFAULT_LAYOUT_PRESETS,
): PanelGridLayoutPlan {
  const maxCols = computeMaxCols(viewportWidth)

  if (activeCount <= 1) {
    return {
      className: 'grid-cols-1',
      scrollable: false,
      isAutoReflowed: false,
      effectiveCols: 1,
      slotGridColumns: emptySlots(activeCount),
    }
  }

  if (activeCount === 2) {
    if (maxCols >= 2) {
      return {
        className: 'grid-cols-2',
        scrollable: false,
        isAutoReflowed: false,
        effectiveCols: 2,
        slotGridColumns: emptySlots(2),
      }
    }
    return {
      className: 'grid-cols-1',
      scrollable: true,
      isAutoReflowed: true,
      effectiveCols: 1,
      slotGridColumns: emptySlots(2),
    }
  }

  if (activeCount === 3) {
    if (maxCols >= 3) {
      return {
        className: 'grid-cols-3',
        scrollable: false,
        isAutoReflowed: false,
        effectiveCols: 3,
        slotGridColumns: emptySlots(3),
      }
    }
    const cols = maxCols === 2 ? 2 : 1
    return {
      className: cols === 2 ? 'grid-cols-2' : 'grid-cols-1',
      scrollable: true,
      isAutoReflowed: true,
      effectiveCols: cols,
      slotGridColumns: emptySlots(3),
    }
  }

  if (activeCount === 4) {
    const preset = layoutPresets[4]
    if (preset === '1row' && maxCols >= 4) {
      return {
        className: 'grid-4-1row',
        scrollable: false,
        isAutoReflowed: false,
        effectiveCols: 4,
        slotGridColumns: emptySlots(4),
      }
    }
    if (maxCols === 1) {
      return {
        className: 'grid-cols-1',
        scrollable: true,
        isAutoReflowed: true,
        effectiveCols: 1,
        slotGridColumns: emptySlots(4),
      }
    }
    // 4 格预设 1row 且 maxCols === 3 时跳过 3 列，直接落 2×2 杜绝 3+1 空白废格
    return {
      className: 'grid-4-auto',
      scrollable: false,
      isAutoReflowed: preset === '1row',
      effectiveCols: 2,
      slotGridColumns: emptySlots(4),
    }
  }

  if (activeCount === 5) {
    const preset = layoutPresets[5]
    if (maxCols === 1) {
      return {
        className: 'grid-cols-1',
        scrollable: true,
        isAutoReflowed: true,
        effectiveCols: 1,
        slotGridColumns: emptySlots(5),
      }
    }
    if (preset === 'auto' && maxCols >= 3) {
      return {
        className: 'grid-5-auto',
        scrollable: false,
        isAutoReflowed: false,
        effectiveCols: 3,
        slotGridColumns: ['span 2', 'span 2', 'span 2', 'span 3', 'span 3'],
      }
    }
    return {
      className: 'grid-5-2col',
      scrollable: true,
      isAutoReflowed: preset === 'auto',
      effectiveCols: 2,
      slotGridColumns: ['', '', '', '', '1 / -1'],
    }
  }

  const preset = layoutPresets[6]
  if (maxCols === 1) {
    return {
      className: 'grid-cols-1',
      scrollable: true,
      isAutoReflowed: true,
      effectiveCols: 1,
      slotGridColumns: emptySlots(activeCount),
    }
  }
  if (preset === 'auto' && maxCols >= 3) {
    return {
      className: 'grid-6-auto',
      scrollable: false,
      isAutoReflowed: false,
      effectiveCols: 3,
      slotGridColumns: emptySlots(activeCount),
    }
  }
  return {
    className: 'grid-6-2col',
    scrollable: true,
    isAutoReflowed: preset === 'auto',
    effectiveCols: 2,
    slotGridColumns: emptySlots(activeCount),
  }
}

/**
 * 将 2D 网格布局与视觉顺序应用到面板容器。
 * 严格不调用 appendChild / insertBefore / replaceChild，避免重载 iframe。
 */
export function applyPanelGridLayout(
  panelsContainer: HTMLElement,
  orderedPlatforms: readonly AIPlatform[],
  viewportWidth: number,
  layoutPresets: LayoutPresets = DEFAULT_LAYOUT_PRESETS,
  composerEl: HTMLElement | null = panelsContainer.ownerDocument?.querySelector<HTMLElement>('.composer') ?? null,
): PanelGridLayoutPlan {
  const orderMap = new Map<string, number>()
  orderedPlatforms.forEach((platform, index) => {
    if (!orderMap.has(platform)) orderMap.set(platform, index)
  })

  const panels = [...panelsContainer.querySelectorAll<HTMLElement>('.panel[data-platform]')]
  const visible: Array<{ panel: HTMLElement; orderIdx: number; domIndex: number }> = []

  panels.forEach((panel, domIndex) => {
    const platform = panel.dataset.platform ?? ''
    const orderIdx = orderMap.get(platform) ?? (orderedPlatforms.length + domIndex)
    panel.style.flex = ''
    panel.style.order = String(orderIdx)
    if (panel.hidden) {
      panel.style.gridColumn = ''
      return
    }
    visible.push({ panel, orderIdx, domIndex })
  })

  visible.sort((a, b) => a.orderIdx - b.orderIdx || a.domIndex - b.domIndex)

  const plan = computePanelGridLayout(visible.length, viewportWidth, layoutPresets)
  panelsContainer.classList.remove(...ALL_GRID_MODE_CLASSES)
  panelsContainer.classList.add(plan.className)
  panelsContainer.classList.toggle('is-scrollable', plan.scrollable)

  visible.forEach(({ panel }, visualIdx) => {
    panel.style.gridColumn = plan.slotGridColumns[visualIdx] ?? ''
  })

  composerEl?.classList.toggle('is-compact-queue', visible.length >= 4)

  return plan
}
