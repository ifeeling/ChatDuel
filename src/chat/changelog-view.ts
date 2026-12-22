import {
  formatChangelogDateParts,
  getChangelogEntries,
  isCurrentChangelogVersion,
} from '../config/changelog'

export interface RenderChangelogListOptions {
  locale: string
  runtimeVersion: string
  currentBadgeLabel: string
}

export interface SettingsTabSelectionOptions {
  saveButton?: HTMLElement | null
  settingsMain?: HTMLElement | null
  onChangelogSelected?: () => void
  onDiagnosticsSelected?: () => void
}

export function renderChangelogList(
  container: HTMLElement,
  options: RenderChangelogListOptions,
): void {
  const entries = getChangelogEntries(options.locale)
  const nodes = entries.map((entry) => {
    const isCurrent = isCurrentChangelogVersion(entry.version, options.runtimeVersion)
    const item = document.createElement('article')
    item.className = isCurrent ? 'changelog-item is-current' : 'changelog-item'

    const dateParts = formatChangelogDateParts(entry.date)
    const dateCol = document.createElement('div')
    dateCol.className = 'changelog-date'
    const md = document.createElement('div')
    md.className = 'changelog-md'
    md.textContent = dateParts.monthDay
    const yr = document.createElement('div')
    yr.className = 'changelog-yr'
    yr.textContent = dateParts.year
    dateCol.append(md, yr)

    const rail = document.createElement('div')
    rail.className = 'changelog-rail'
    rail.setAttribute('aria-hidden', 'true')
    const node = document.createElement('span')
    node.className = 'changelog-node'
    const line = document.createElement('span')
    line.className = 'changelog-line'
    rail.append(node, line)

    const card = document.createElement('div')
    card.className = 'changelog-card'
    const head = document.createElement('div')
    head.className = 'changelog-head'
    const ver = document.createElement('span')
    ver.className = 'changelog-ver'
    ver.textContent = `v${entry.version}`
    head.append(ver)
    if (isCurrent) {
      const badge = document.createElement('span')
      badge.className = 'changelog-badge'
      badge.textContent = options.currentBadgeLabel
      head.append(badge)
    }

    const title = document.createElement('h4')
    title.className = 'changelog-title'
    title.textContent = entry.title

    const bullets = document.createElement('ul')
    bullets.className = 'changelog-bullets'
    for (const text of entry.items) {
      const li = document.createElement('li')
      li.textContent = text
      bullets.append(li)
    }

    card.append(head, title, bullets)
    item.append(dateCol, rail, card)
    return item
  })

  container.replaceChildren(...nodes)
}

export function applySettingsTabSelection(
  root: ParentNode,
  tab: string,
  options?: SettingsTabSelectionOptions,
): void {
  root.querySelectorAll<HTMLButtonElement>('.settings-nav-item[data-settings-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.settingsTab === tab)
  })
  root.querySelectorAll<HTMLElement>('.settings-panel[data-settings-panel]').forEach((panel) => {
    const active = panel.dataset.settingsPanel === tab
    panel.classList.toggle('active', active)
    // chat.css 对 [hidden] 设了 display: none !important，切换时必须同步维护 hidden。
    panel.hidden = !active
  })
  if (options?.saveButton) {
    options.saveButton.hidden = tab === 'help' || tab === 'changelog'
  }
  if (tab === 'changelog') {
    options?.onChangelogSelected?.()
    if (options?.settingsMain) options.settingsMain.scrollTop = 0
  }
  if (tab === 'diagnostics') {
    options?.onDiagnosticsSelected?.()
  }
}
