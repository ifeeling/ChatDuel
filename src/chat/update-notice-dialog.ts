import { t, type UserLanguage } from '../lib/i18n'
import {
  acknowledgeExtensionUpdate,
  getPendingExtensionUpdateVersion,
  type ExtensionUpdateNoticeStorage,
} from '../lib/extension-update-notice'

export interface ExtensionUpdateNoticeDialogOptions {
  overlay: HTMLElement
  message: HTMLElement
  acknowledgeButton: HTMLButtonElement
  changelogButton?: HTMLButtonElement
  onViewChangelog?: () => void
  language: UserLanguage
  storage: ExtensionUpdateNoticeStorage
}

export async function showExtensionUpdateNotice(
  options: ExtensionUpdateNoticeDialogOptions,
): Promise<void> {
  const pendingVersion = await getPendingExtensionUpdateVersion(options.storage)
  if (!pendingVersion) return
  options.message.textContent = t(options.language, 'updateNotice.message')
  options.acknowledgeButton.textContent = t(options.language, 'updateNotice.acknowledge')
  if (options.changelogButton) {
    options.changelogButton.textContent = t(options.language, 'updateNotice.viewChangelog')
  }
  const setButtonsDisabled = (disabled: boolean) => {
    options.acknowledgeButton.disabled = disabled
    if (options.changelogButton) options.changelogButton.disabled = disabled
  }
  const handleAcknowledge = (openChangelog: boolean) => {
    setButtonsDisabled(true)
    void acknowledgeExtensionUpdate(pendingVersion, options.storage)
      .then(() => {
        options.overlay.hidden = true
        if (openChangelog) options.onViewChangelog?.()
      })
      .catch((error) => {
        console.error('[ChatDuel] failed to acknowledge extension update notice', error)
        setButtonsDisabled(false)
      })
  }
  options.acknowledgeButton.addEventListener('click', () => handleAcknowledge(false))
  options.changelogButton?.addEventListener('click', () => handleAcknowledge(true))
  options.overlay.hidden = false
  options.acknowledgeButton.focus()
}
