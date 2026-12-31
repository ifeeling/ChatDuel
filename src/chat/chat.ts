// chat.ts:全屏 chat 页面主逻辑
//
// 通信架构:
//   - 父页 (chat.html) ↔ Service Worker:enable-embed-rules / disable-embed-rules
//   - 父页 (chat.html) ↔ iframe 子 frame:window.postMessage 直连(不走 SW)
//   - iframe 子 frame ↔ 官方页面:content script(由 chrome.scripting 按授权动态注入)
//
// 关键约定:所有跨窗口消息都带 `source` 字段,父页消息用 'aichatroom-parent',
// 子 frame 消息用 'aichatroom-content',防止被官方页面自身的 postMessage 干扰。
//
// @ 提及功能 (v0.4+):
//   - 输入 @ 弹候选(从 activePlatforms() 派生 = HTML 里实际打开的 panel)
//   - 已选目标显示成 chip 在文本框上方;@ 字符不进文本框
//   - 1-9/0 数字键 / ↑↓ / Enter / Esc / 鼠标
//   - 文本路径 "@chatgpt" 仍兼容(parseAtMentions)
//
// 图片功能 (v0.3):
//   - 文件 → dataURL → postMessage 到 iframe → adapter 接管
//   - ChatGPT 走原生 <input type=file>,Gemini 走 paste 事件 fallback
//   - onSend 收集各平台结果,合并 toast;全部/部分失败时复制剪贴板兜底
//
// 历史与会话:
//   - "历史"按每次用户提交保存问题、实际发送内容、附件和 AI 回复,用于回看、总结、转发。
//   - "会话"只保存官方网页的具体会话 URL,用于回到旧对话继续聊,不保存 AI 回复正文。

import type { AIPlatform, ConversationEntry, ConversationState, Session, SessionAttachment, SessionResponse, SessionSummary, SummaryMode, SummaryRecovery } from '../types'
import {
  FileTooLargeError,
  UnsupportedFileTypeError,
  getUnsupportedFileMessage,
  prepareAttachment,
  type PreparedAttachment,
} from '../lib/file-handler'
import {
  MAX_ACTIVE_PLATFORMS,
  MIN_ACTIVE_PLATFORMS,
  SUPPORTED_PLATFORMS,
  activePlatforms,
  getPlatformCapabilities,
  getPlatformMeta,
  platformsWithCapability,
  shortcutKey,
  type AIPlatformMeta,
} from '../lib/ai-platforms'
import { detectAtInput, filterCandidates, parseAtMentions } from '../lib/at-parser'
import { getDefaultTemplatesForLanguage, renderTemplate } from '../lib/prompt-template'
import {
  DEFAULT_USER_SETTINGS,
  getDefaultUserPromptTemplates,
  loadUserSettings,
  saveUserSettings,
  swapPlatformOrder,
  type LayoutPreset4,
  type LayoutPreset5,
  type LayoutPreset6,
  type UserPromptTemplateCustomizations,
  type UserPromptTemplateKey,
  type UserPromptTemplates,
  type UserSettings,
} from '../lib/user-settings'
import { getPlatformDisplayName, t, type UserLanguage } from '../lib/i18n'
import {
  getAllPlatformPermissions,
  hasPlatformPermission,
  requestPlatformPermissionsSync,
} from '../lib/platform-permissions'
import { getSendButtonState } from '../lib/send-button-state'
import {
  PendingQuestionQueue,
  type PendingQuestion,
} from '../lib/pending-question-queue'
import { addSession, deleteSession, getSession, loadSessions, updateSession } from '../lib/session-store'
import {
  normalizeCapturedResponse,
} from '../lib/session-record'
import {
  buildSummaryRetryInput,
  createSummaryTaskRunner,
  recheckSummary,
  resaveSummaryHistory,
  type SummaryTaskResult,
} from '../lib/summary-task'
import {
  createSendLock,
  markSendLockSubmitted,
  markSendLockPlatformDone,
  type SendLockState,
} from '../lib/send-lock'
import { buildSessionHtmlExport, buildSessionMarkdownExport, formatBytes, formatCapturedMarkdownText, formatSessionMarkdown } from '../lib/history-format'
import {
  SUMMARY_OVERLONG_CHAR_THRESHOLD,
  buildSummaryPrompt,
  estimateSummaryPromptLength,
} from '../lib/summary-builder'
import { buildTransferContent, buildTransferSourceOptions, type TransferSourceOption } from '../lib/transfer-source'
import { isSourceBusy, isTargetBusy, truncateTransferContent } from '../lib/transfer-plan'
import { bindComposerFocusRestorer } from '../lib/focus-restore'
import { filterSessionsByTitle } from '../lib/history-search'
import { deleteConversation, loadConversations, renameConversation, upsertConversation } from '../lib/conversation-store'
import { logCaptureDebug, textPreview } from '../lib/capture-debug'
import { prepareDiagnosticExport, type PreparedDiagnosticExport } from '../lib/diagnostic-export'
import {
  deriveDiagnosticExport,
  type DiagnosticEnvelope,
  type DiagnosticExportPayload,
} from '../lib/diagnostic-retention'
import {
  bindPendingQuestionPageLifecycle,
  dispatchPendingQuestion,
  enqueuePendingQuestionFromComposer,
  updatePendingQuestionFromView,
} from './pending-question-composer'
import { renderPendingQuestionQueue } from './pending-question-queue-view'
import type { SendRiskFindingType } from '../lib/pre-send-risk-scan'
import {
  createAnswerCollectionBaseDependencies,
  createQuestionSendCoordinator,
  mapSendResultsToPanelStatuses,
  mapSettledResultToPanelStatus,
  responseStartedPanelStatus,
  type AnswerCollectionBaseDependenciesOptions,
  type CoordinatorToast,
} from './question-send-coordinator'
import {
  createPlatformCommunication,
  type PlatformSendResult,
} from './platform-communication'
import {
  checkAllPlatformsHealth,
  isAutoFixable,
  type HealthCheckStatus,
  type PlatformHealthCheckResult,
} from './platform-health-check'
import { showExtensionUpdateNotice } from './update-notice-dialog'
import { applySettingsTabSelection, renderChangelogList } from './changelog-view'
import { formatDisplayVersion } from '../lib/build-version'
import { fetchLatestRelease, REPO, type VersionCheckResult } from '../lib/version-check'
import {
  getStoredPromptOptimizationConfig,
  REMOTE_SELECTOR_CONFIG_STORAGE_KEY,
  type PromptOptimizationClientConfig,
} from '../lib/remote-selector-config'
import { getAnonymousDeviceId } from '../lib/anonymous-device-id'
import { requestPromptOptimization } from '../lib/prompt-optimization-client'
import { isPromptOptimizationAvailable } from '../lib/prompt-optimization-availability'
import { isKnownExtensionBuild } from '../lib/known-extension-builds'
import {
  createPromptOptimizationCoordinator,
  PROMPT_OPTIMIZATION_QUOTA_STORAGE_KEY,
} from './prompt-optimization-coordinator'
import { resizeComposerTextarea } from './composer-resize'
import { createPanelExpandController } from './panel-expand'
import { applyPanelGridLayout, type PanelGridLayoutPlan } from './panel-grid-layout'
import { createStaggeredPlatformLoader } from './staggered-platform-loader'
import { createFloatingTooltip } from './floating-tooltip'

// ---------- 版本检查 ----------
const GITHUB_RELEASES_URL = `https://github.com/${REPO}/releases`
const STORE_URL = 'https://chromewebstore.google.com/detail/chatduel/ggddfpmgeppjejfanaloopfpiiakljjl'

// ---------- DOM 引用 ----------
const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => document.querySelector<T>(sel)!
const statusText = (p: AIPlatform): HTMLSpanElement =>
  document.querySelector<HTMLSpanElement>(`.status-item[data-platform="${p}"] .status-text`)!
const statusDot = (p: AIPlatform): HTMLSpanElement =>
  document.querySelector<HTMLSpanElement>(`.status-item[data-platform="${p}"] .dot`)!
const panelIframe = (p: AIPlatform): HTMLIFrameElement =>
  document.querySelector<HTMLIFrameElement>(`.panel-iframe[data-platform="${p}"]`)!

const inputEl = $<HTMLTextAreaElement>('#input')
const sendBtn = $<HTMLButtonElement>('#btn-send')
const sendButtonLabel = $<HTMLSpanElement>('#send-button-label')
const pendingQuestionQueueEl = $<HTMLElement>('#pending-question-queue')
const btnStopWaiting = $<HTMLButtonElement>('#btn-stop-waiting')
const panelsContainer = $<HTMLElement>('.panels')
const permissionBanner = document.querySelector<HTMLElement>('#permission-banner')
const permissionBannerCopy = document.querySelector<HTMLSpanElement>('#permission-banner-copy')
const btnGrantMissingPermissions = document.querySelector<HTMLButtonElement>('#btn-grant-missing-permissions')
const memoryHintBanner = document.querySelector<HTMLElement>('#memory-hint-banner')
const memoryHintBody = document.querySelector<HTMLSpanElement>('#memory-hint-body')
const btnMemoryHintDismissForever = document.querySelector<HTMLButtonElement>('#btn-memory-hint-dismiss-forever')
const btnMemoryHintClose = document.querySelector<HTMLButtonElement>('#btn-memory-hint-close')
const panelExpandBanner = $<HTMLDivElement>('#panel-expand-banner')
const panelExpandBannerCopy = $<HTMLSpanElement>('#panel-expand-banner-copy')
const btnPanelExpandRestore = $<HTMLButtonElement>('#btn-panel-expand-restore')
const composer = $<HTMLElement>('.composer')
const composerTextbox = $<HTMLDivElement>('#composer-textbox')
const composerTextboxSlot = $<HTMLDivElement>('#composer-textbox-slot')
const composerToolbar = $<HTMLDivElement>('.composer-toolbar')
const btnLayoutPreset = document.querySelector<HTMLButtonElement>('#btn-layout-preset')
const layoutPresetMenu = document.querySelector<HTMLDivElement>('#layout-preset-menu')
const btnSummary = $<HTMLButtonElement>('#btn-summary')
const btnHistory = $<HTMLButtonElement>('#btn-history')
const btnConversations = $<HTMLButtonElement>('#btn-conversations')
const btnAddPanel = $<HTMLButtonElement>('#btn-add-panel')
const btnNativeComposer = $<HTMLButtonElement>('#btn-native-composer')
const btnSettings = $<HTMLButtonElement>('#btn-settings')
const btnExpandInput = $<HTMLButtonElement>('#btn-expand-input')
const btnImage = $<HTMLButtonElement>('#btn-image')
const btnOptimizePrompt = $<HTMLButtonElement>('#btn-optimize-prompt')
const fileInput = $<HTMLInputElement>('#file-input')
const imagePreview = $<HTMLDivElement>('#image-preview')
const previewImg = $<HTMLImageElement>('#preview-img')
const imageMeta = $<HTMLSpanElement>('#image-meta')
const attachmentWarning = $<HTMLSpanElement>('#attachment-warning')
const btnImageRemove = $<HTMLButtonElement>('#btn-image-remove')
const btnRefresh = $<HTMLButtonElement>('#btn-refresh')
const toastContainer = $<HTMLDivElement>('#toast-container')
const updateNoticeOverlay = $<HTMLDivElement>('#update-notice-overlay')
const updateNoticeMessage = $<HTMLParagraphElement>('#update-notice-message')
const btnUpdateNoticeChangelog = $<HTMLButtonElement>('#btn-update-notice-changelog')
const btnUpdateNoticeAcknowledge = $<HTMLButtonElement>('#btn-update-notice-acknowledge')
const settingsOverlay = $<HTMLDivElement>('#settings-overlay')
const settingsMain = $<HTMLElement>('.settings-main')
const settingsChangelogList = $<HTMLDivElement>('#settings-changelog-list')
const btnSettingsClose = $<HTMLButtonElement>('#btn-settings-close')
const btnSettingsSave = $<HTMLButtonElement>('#btn-settings-save')
const settingsVersion = $<HTMLButtonElement>('#settings-version')
const btnCheckUpdate = $<HTMLButtonElement>('#btn-check-update')
const settingsUpdateResult = $<HTMLSpanElement>('#settings-update-result')
const versionCheckOverlay = $<HTMLDivElement>('#version-check-overlay')
const btnVersionCheckClose = $<HTMLButtonElement>('#btn-version-check-close')
const versionCheckSummary = $<HTMLParagraphElement>('#version-check-summary')
const versionCheckChangelog = $<HTMLDivElement>('#version-check-changelog')
const btnVersionCheckGithub = $<HTMLButtonElement>('#btn-version-check-github')
const btnVersionCheckStore = $<HTMLButtonElement>('#btn-version-check-store')
const versionCheckStoreHint = $<HTMLSpanElement>('#version-check-store-hint')
const settingLanguage = $<HTMLSelectElement>('#setting-language')
const settingNativeComposerVisible = document.querySelector<HTMLInputElement>('#setting-native-composer-visible')
const settingPromptKind = $<HTMLSelectElement>('#setting-prompt-kind')
const settingPromptLabel = $<HTMLSpanElement>('#setting-prompt-label')
const settingPromptTemplate = $<HTMLTextAreaElement>('#setting-prompt-template')
const settingPromptHelp = $<HTMLParagraphElement>('#setting-prompt-help')
const settingPromptOptimizationEnabled = $<HTMLInputElement>('#setting-prompt-optimization-enabled')
const settingCaptureDebug = $<HTMLInputElement>('#setting-capture-debug')
const settingDiagnosticEnabled = $<HTMLInputElement>('#setting-diagnostic-enabled')
const diagnosticSummary = $<HTMLDivElement>('#diagnostic-summary')
const diagnosticList = $<HTMLDivElement>('#diagnostic-list')
const diagnosticPreviewWrap = $<HTMLLabelElement>('#diagnostic-preview-wrap')
const diagnosticExportPreview = $<HTMLTextAreaElement>('#diagnostic-export-preview')
const btnDiagnosticView = $<HTMLButtonElement>('#btn-diagnostic-view')
const btnDiagnosticCopyFailure = $<HTMLButtonElement>('#btn-diagnostic-copy-failure')
const btnDiagnosticDownload = $<HTMLButtonElement>('#btn-diagnostic-download')
const btnDiagnosticClear = $<HTMLButtonElement>('#btn-diagnostic-clear')
const btnHealthCheckRun = $<HTMLButtonElement>('#btn-health-check-run')
const btnHealthCheckFixAll = $<HTMLButtonElement>('#btn-health-check-fix-all')
const healthCheckList = $<HTMLDivElement>('#health-check-list')
const healthCheckEmpty = $<HTMLParagraphElement>('#health-check-empty')
const btnResetPromptTemplate = $<HTMLButtonElement>('#btn-reset-prompt-template')
const historyOverlay = $<HTMLDivElement>('#history-overlay')
const btnHistoryClose = $<HTMLButtonElement>('#btn-history-close')
const historySearchInput = $<HTMLInputElement>('#history-search')
const historyList = $<HTMLDivElement>('#history-list')
const historyDetail = $<HTMLDivElement>('#history-detail')
const panelSwitchMenu = $<HTMLDivElement>('#panel-switch-menu')
const conversationOverlay = $<HTMLDivElement>('#conversation-overlay')
const btnConversationClose = $<HTMLButtonElement>('#btn-conversation-close')
const conversationList = $<HTMLDivElement>('#conversation-list')
const conversationNote = $<HTMLDivElement>('#conversation-note')
const summaryOverlay = $<HTMLDivElement>('#summary-overlay')
const btnSummaryClose = $<HTMLButtonElement>('#btn-summary-close')
const btnSummaryCancel = $<HTMLButtonElement>('#btn-summary-cancel')
const btnSummaryGenerate = $<HTMLButtonElement>('#btn-summary-generate')
const summaryList = $<HTMLDivElement>('#summary-list')
const summaryLead = $<HTMLParagraphElement>('#summary-lead')
const summaryTargetLabel = $<HTMLSpanElement>('#summary-sentence-prefix')
const summaryModeLabel = $<HTMLSpanElement>('#summary-sentence-mid')
const summaryTargetSelect = $<HTMLSelectElement>('#summary-target')
const summaryModeSelect = $<HTMLSelectElement>('#summary-mode')
const summarySourceLabel = $<HTMLSpanElement>('#summary-sentence-suffix')
const summarySourceList = $<HTMLDivElement>('#summary-source-list')
const summaryLengthRow = document.querySelector<HTMLDivElement>('#summary-length-row')
const summaryLengthValue = document.querySelector<HTMLElement>('#summary-length-value')
const summaryOverlongWarning = document.querySelector<HTMLDivElement>('#summary-overlong-warning')
const summarySelected = $<HTMLDivElement>('#summary-selected')
const summaryPreviewTitle = $<HTMLHeadingElement>('#summary-preview-title')
const summaryPreview = $<HTMLDivElement>('#summary-preview')
const transferOverlay = $<HTMLDivElement>('#transfer-overlay')
const transferTitle = $<HTMLHeadingElement>('#transfer-title')
const transferLead = $<HTMLParagraphElement>('#transfer-lead')
const transferTargetLabel = $<HTMLSpanElement>('#transfer-target-label')
const transferPreviewTitle = $<HTMLHeadingElement>('#transfer-preview-title')
const btnTransferClose = $<HTMLButtonElement>('#btn-transfer-close')
const btnTransferCancel = $<HTMLButtonElement>('#btn-transfer-cancel')
const btnTransferSend = $<HTMLButtonElement>('#btn-transfer-send')
const transferList = $<HTMLDivElement>('#transfer-list')
const transferTargetList = $<HTMLDivElement>('#transfer-target-list')
const transferSelected = $<HTMLDivElement>('#transfer-selected')
const transferPreview = $<HTMLDivElement>('#transfer-preview')

// ---------- 站点按需授权状态 ----------
let platformPermissions: Record<AIPlatform, boolean> = Object.fromEntries(
  SUPPORTED_PLATFORMS.map((platform) => [platform, false]),
) as Record<AIPlatform, boolean>
const inPagePermissionGrantsInFlight = new Set<AIPlatform>()

function isPlatformAuthorized(platform: AIPlatform): boolean {
  return platformPermissions[platform] === true
}

function getUnauthorizedActivePlatforms(): AIPlatform[] {
  return activePlatforms().filter((platform) => !isPlatformAuthorized(platform))
}

function platformLabel(platform: AIPlatform, language: UserLanguage = userSettings.language): string {
  return getPlatformDisplayName(language, platform, getPlatformMeta(platform)?.label ?? platform)
}

function formatPlatformLabels(platforms: readonly AIPlatform[]): string {
  const sep = userSettings.language === 'zh-CN' ? '、' : ', '
  return platforms.map((platform) => platformLabel(platform)).join(sep)
}

function renderPermissionBanner() {
  if (!permissionBanner || !permissionBannerCopy || !btnGrantMissingPermissions) return
  const missing = getUnauthorizedActivePlatforms()
  if (missing.length === 0) {
    permissionBanner.hidden = true
    return
  }
  const labels = formatPlatformLabels(missing)
  permissionBannerCopy.textContent = missing.length === 1
    ? uiText('permission.banner.single', { labels })
    : uiText('permission.banner.multiple', { labels, count: missing.length })
  btnGrantMissingPermissions.textContent = t(userSettings.language, 'permission.banner.grantAll')
  permissionBanner.hidden = false
}

function renderPanelAuthOverlay(platform: AIPlatform) {
  const overlay = document.querySelector<HTMLElement>(`.panel-auth-overlay[data-platform="${platform}"]`)
  if (!overlay) return
  const label = platformLabel(platform)
  const titleEl = overlay.querySelector<HTMLElement>('.panel-auth-title')
  const descEl = overlay.querySelector<HTMLElement>('.panel-auth-desc')
  const btnEl = overlay.querySelector<HTMLButtonElement>('.panel-auth-grant-btn')
  if (titleEl) titleEl.textContent = uiText('permission.overlay.title', { label })
  if (descEl) descEl.textContent = uiText('permission.overlay.desc', { label })
  if (btnEl) btnEl.textContent = t(userSettings.language, 'permission.overlay.grantButton')
  const shouldShow = !!userSettings.enabledPlatforms[platform] && !isPlatformAuthorized(platform)
  overlay.hidden = !shouldShow
}

function renderSitePermissionBadges() {
  document.querySelectorAll<HTMLElement>('.site-perm-badge[data-site-perm]').forEach((badge) => {
    const platform = badge.dataset.sitePerm as AIPlatform | undefined
    if (!platform) return
    const granted = isPlatformAuthorized(platform)
    badge.dataset.granted = granted ? 'true' : 'false'
    badge.textContent = t(userSettings.language, granted ? 'permission.badge.granted' : 'permission.badge.ungranted')
    const badgeTitle = t(userSettings.language, granted ? 'permission.badge.grantedTitle' : 'permission.badge.ungrantedTitle')
    badge.removeAttribute('title')
    badge.dataset.tooltip = badgeTitle
    badge.dataset.tooltipPlacement = 'bottom'
    badge.setAttribute('aria-label', badgeTitle)
  })
}

function renderAllPermissionUi() {
  renderPermissionBanner()
  for (const platform of SUPPORTED_PLATFORMS) renderPanelAuthOverlay(platform)
  renderSitePermissionBadges()
}

async function syncPlatformPermissionsCache(): Promise<Record<AIPlatform, boolean>> {
  platformPermissions = await getAllPlatformPermissions(SUPPORTED_PLATFORMS)
  renderAllPermissionUi()
  return platformPermissions
}

/**
 * 同步发起权限申请（零前置 await 保住 MV3 user gesture），
 * 返回后再异步同步后台动态脚本/DNR 并加载对应面板。
 */
function requestPlatformsAndApply(
  platforms: readonly AIPlatform[],
  options: {
    onGranted?: () => void | Promise<void>
    onDenied?: () => void | Promise<void>
    deniedMessageKey?: string
    refreshPanels?: boolean
    silentGrantedToast?: boolean
  } = {},
): Promise<boolean> {
  const missing = [...new Set(platforms)].filter((platform) => !isPlatformAuthorized(platform))
  if (missing.length === 0) {
    return Promise.resolve()
      .then(() => options.onGranted?.())
      .then(() => true)
  }

  for (const platform of missing) inPagePermissionGrantsInFlight.add(platform)
  const requestPromise = requestPlatformPermissionsSync(missing)

  return requestPromise.then(async (granted) => {
    try {
      if (!granted) {
        if (options.deniedMessageKey !== '') {
          showToast(
            uiText(options.deniedMessageKey ?? 'permission.toast.denied', {
              labels: formatPlatformLabels(missing),
            }),
            'warn',
            3500,
          )
        }
        await options.onDenied?.()
        return false
      }
      await syncPlatformPermissionsCache()
      try {
        await ensureEmbedRulesEnabled()
      } catch (e) {
        console.error('[AIChatRoom chat] ensureEmbedRulesEnabled after grant failed', e)
      }
      if (!options.silentGrantedToast) {
        showToast(
          uiText('permission.toast.granted', { labels: formatPlatformLabels(missing) }),
          'success',
          2200,
        )
      }
      await options.onGranted?.()
      if (options.refreshPanels !== false) {
        await Promise.all(
          missing
            .filter((platform) => userSettings.enabledPlatforms[platform])
            .map((platform) => refreshSinglePlatformStatus(platform)),
        )
      }
      return true
    } finally {
      for (const platform of missing) inPagePermissionGrantsInFlight.delete(platform)
    }
  })
}

// ---------- 状态 ----------
let userSettings: UserSettings = DEFAULT_USER_SETTINGS
let memoryHintClosedThisSession = false
let lastGridLayoutPlan: PanelGridLayoutPlan | null = null
const lastRefreshResult = new Map<AIPlatform, boolean>()
let promptOptimizationConfig: PromptOptimizationClientConfig | undefined

const floatingTooltip = createFloatingTooltip({
  resolveKey: (key) => t(userSettings.language, key),
})

function renderMemoryHintBanner() {
  if (!memoryHintBanner) return
  if (memoryHintBody) memoryHintBody.textContent = t(userSettings.language, 'memoryHint.body')
  if (btnMemoryHintDismissForever) {
    btnMemoryHintDismissForever.textContent = t(userSettings.language, 'memoryHint.dismissForever')
  }
  if (btnMemoryHintClose) {
    btnMemoryHintClose.setAttribute('aria-label', t(userSettings.language, 'common.close'))
  }
  const shouldShow = activePlatforms().length >= 5
    && !userSettings.multiGridMemoryHintDismissed
    && !memoryHintClosedThisSession
  memoryHintBanner.hidden = !shouldShow
}

function buildLayoutThumbSvg(count: 4 | 5 | 6, preset: string, className: string): string {
  const fill = 'fill="currentColor" opacity="0.88"'
  if (count === 4 && preset === '1row') {
    return `<svg class="${className}" viewBox="0 0 26 20" aria-hidden="true"><rect x="1" y="2" width="5" height="16" rx="1" ${fill}/><rect x="7.3" y="2" width="5" height="16" rx="1" ${fill}/><rect x="13.6" y="2" width="5" height="16" rx="1" ${fill}/><rect x="19.9" y="2" width="5" height="16" rx="1" ${fill}/></svg>`
  }
  if (count === 4) {
    return `<svg class="${className}" viewBox="0 0 26 20" aria-hidden="true"><rect x="1" y="2" width="11.2" height="7.2" rx="1" ${fill}/><rect x="13.8" y="2" width="11.2" height="7.2" rx="1" ${fill}/><rect x="1" y="10.8" width="11.2" height="7.2" rx="1" ${fill}/><rect x="13.8" y="10.8" width="11.2" height="7.2" rx="1" ${fill}/></svg>`
  }
  if (count === 5 && preset === '2col') {
    return `<svg class="${className}" viewBox="0 0 26 20" aria-hidden="true"><rect x="1" y="1.5" width="11.2" height="4.8" rx="1" ${fill}/><rect x="13.8" y="1.5" width="11.2" height="4.8" rx="1" ${fill}/><rect x="1" y="7.6" width="11.2" height="4.8" rx="1" ${fill}/><rect x="13.8" y="7.6" width="11.2" height="4.8" rx="1" ${fill}/><rect x="1" y="13.7" width="24" height="4.8" rx="1" ${fill}/></svg>`
  }
  if (count === 5) {
    return `<svg class="${className}" viewBox="0 0 26 20" aria-hidden="true"><rect x="1" y="2" width="7" height="7.2" rx="1" ${fill}/><rect x="9.5" y="2" width="7" height="7.2" rx="1" ${fill}/><rect x="18" y="2" width="7" height="7.2" rx="1" ${fill}/><rect x="1" y="10.8" width="11.2" height="7.2" rx="1" ${fill}/><rect x="13.8" y="10.8" width="11.2" height="7.2" rx="1" ${fill}/></svg>`
  }
  if (count === 6 && preset === '2col') {
    return `<svg class="${className}" viewBox="0 0 26 20" aria-hidden="true"><rect x="1" y="1.5" width="11.2" height="4.8" rx="1" ${fill}/><rect x="13.8" y="1.5" width="11.2" height="4.8" rx="1" ${fill}/><rect x="1" y="7.6" width="11.2" height="4.8" rx="1" ${fill}/><rect x="13.8" y="7.6" width="11.2" height="4.8" rx="1" ${fill}/><rect x="1" y="13.7" width="11.2" height="4.8" rx="1" ${fill}/><rect x="13.8" y="13.7" width="11.2" height="4.8" rx="1" ${fill}/></svg>`
  }
  return `<svg class="${className}" viewBox="0 0 26 20" aria-hidden="true"><rect x="1" y="2" width="7" height="7.2" rx="1" ${fill}/><rect x="9.5" y="2" width="7" height="7.2" rx="1" ${fill}/><rect x="18" y="2" width="7" height="7.2" rx="1" ${fill}/><rect x="1" y="10.8" width="7" height="7.2" rx="1" ${fill}/><rect x="9.5" y="10.8" width="7" height="7.2" rx="1" ${fill}/><rect x="18" y="10.8" width="7" height="7.2" rx="1" ${fill}/></svg>`
}

function layoutOptionsForCount(count: 4 | 5 | 6): Array<{ id: string; title: string; desc: string }> {
  const language = userSettings.language
  if (count === 4) {
    return [
      { id: 'auto', title: t(language, 'layout.opt.4.auto.title'), desc: t(language, 'layout.opt.4.auto.desc') },
      { id: '1row', title: t(language, 'layout.opt.4.1row.title'), desc: t(language, 'layout.opt.4.1row.desc') },
    ]
  }
  if (count === 5) {
    return [
      { id: 'auto', title: t(language, 'layout.opt.5.auto.title'), desc: t(language, 'layout.opt.5.auto.desc') },
      { id: '2col', title: t(language, 'layout.opt.5.2col.title'), desc: t(language, 'layout.opt.5.2col.desc') },
    ]
  }
  return [
    { id: 'auto', title: t(language, 'layout.opt.6.auto.title'), desc: t(language, 'layout.opt.6.auto.desc') },
    { id: '2col', title: t(language, 'layout.opt.6.2col.title'), desc: t(language, 'layout.opt.6.2col.desc') },
  ]
}

function closeLayoutPresetMenu() {
  if (layoutPresetMenu) layoutPresetMenu.hidden = true
  if (btnLayoutPreset) btnLayoutPreset.setAttribute('aria-expanded', 'false')
}

function positionLayoutPresetMenu(anchor: HTMLElement) {
  if (!layoutPresetMenu) return
  const wasHidden = layoutPresetMenu.hidden
  if (wasHidden) {
    layoutPresetMenu.hidden = false
    layoutPresetMenu.style.visibility = 'hidden'
  }
  const rect = anchor.getBoundingClientRect()
  const menuWidth = layoutPresetMenu.offsetWidth || 260
  const menuHeight = layoutPresetMenu.offsetHeight || 140
  const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8))
  const top = Math.max(8, rect.top - menuHeight - 8)
  layoutPresetMenu.style.left = `${Math.round(left)}px`
  layoutPresetMenu.style.top = `${Math.round(top)}px`
  if (wasHidden) {
    layoutPresetMenu.style.visibility = ''
    layoutPresetMenu.hidden = true
  }
}

function renderLayoutPresetMenu(count: 4 | 5 | 6) {
  if (!layoutPresetMenu) return
  layoutPresetMenu.replaceChildren()
  const title = document.createElement('div')
  title.className = 'layout-preset-title'
  title.textContent = t(userSettings.language, 'layout.menuTitle')
  layoutPresetMenu.appendChild(title)

  if (lastGridLayoutPlan?.isAutoReflowed) {
    const warn = document.createElement('div')
    warn.className = 'layout-preset-warn'
    warn.textContent = t(userSettings.language, 'layout.autoReflowWarn')
    layoutPresetMenu.appendChild(warn)
  }

  const currentPreset = userSettings.layoutPresets[count]
  for (const opt of layoutOptionsForCount(count)) {
    const isSelected = currentPreset === opt.id
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.role = 'menuitemradio'
    btn.setAttribute('aria-checked', isSelected ? 'true' : 'false')
    btn.className = `layout-preset-option${isSelected ? ' is-selected' : ''}`
    btn.innerHTML = buildLayoutThumbSvg(count, opt.id, 'layout-preset-thumb')

    const textWrap = document.createElement('span')
    textWrap.className = 'layout-preset-opt-text'
    const titleEl = document.createElement('span')
    titleEl.className = 'layout-preset-opt-title'
    titleEl.textContent = opt.title
    const descEl = document.createElement('span')
    descEl.className = 'layout-preset-opt-desc'
    descEl.textContent = opt.desc
    textWrap.append(titleEl, descEl)
    btn.appendChild(textWrap)

    if (isSelected) {
      const check = document.createElement('span')
      check.className = 'layout-preset-check'
      check.textContent = '✓'
      btn.appendChild(check)
    }

    btn.addEventListener('click', () => {
      closeLayoutPresetMenu()
      const nextLayoutPresets = count === 4
        ? { ...userSettings.layoutPresets, 4: opt.id as LayoutPreset4 }
        : count === 5
          ? { ...userSettings.layoutPresets, 5: opt.id as LayoutPreset5 }
          : { ...userSettings.layoutPresets, 6: opt.id as LayoutPreset6 }
      userSettings = { ...userSettings, layoutPresets: nextLayoutPresets }
      applyPanelOrder(userSettings.platformOrder)
      const patch = count === 4
        ? { 4: opt.id as LayoutPreset4 }
        : count === 5
          ? { 5: opt.id as LayoutPreset5 }
          : { 6: opt.id as LayoutPreset6 }
      void saveUserSettings({ layoutPresets: patch }).catch((error) => {
        console.error('[AIChatRoom chat] save layout preset failed', error)
      })
    })
    layoutPresetMenu.appendChild(btn)
  }
}

function syncLayoutPresetUi() {
  if (!btnLayoutPreset) return
  const count = activePlatforms().length
  const supported = count === 4 || count === 5 || count === 6
  btnLayoutPreset.hidden = !supported
  if (!supported) {
    btnLayoutPreset.classList.remove('is-layout-active')
    closeLayoutPresetMenu()
    return
  }
  const currentPreset = userSettings.layoutPresets[count]
  btnLayoutPreset.classList.toggle('is-layout-active', currentPreset !== 'auto')
  btnLayoutPreset.innerHTML = buildLayoutThumbSvg(count, currentPreset, 'layout-preset-icon')
  if (layoutPresetMenu && !layoutPresetMenu.hidden) {
    renderLayoutPresetMenu(count)
    positionLayoutPresetMenu(btnLayoutPreset)
  }
}

function openLayoutPresetMenu() {
  if (!btnLayoutPreset || !layoutPresetMenu) return
  const count = activePlatforms().length
  if (count !== 4 && count !== 5 && count !== 6) return
  floatingTooltip.hide()
  closePanelSwitchMenu()
  if (atPopupOpen) closeAtPopup()
  renderLayoutPresetMenu(count)
  positionLayoutPresetMenu(btnLayoutPreset)
  layoutPresetMenu.hidden = false
  btnLayoutPreset.setAttribute('aria-expanded', 'true')
}

const promptOptimizationCoordinator = createPromptOptimizationCoordinator({
  requestOptimize: async (prompt) => {
    const deviceId = await getAnonymousDeviceId()
    return requestPromptOptimization({
      prompt,
      deviceId,
      extensionVersion: chrome.runtime.getManifest().version,
    })
  },
  loadQuotaState: async () => {
    const result = await chrome.storage.local.get(PROMPT_OPTIMIZATION_QUOTA_STORAGE_KEY)
    return result[PROMPT_OPTIMIZATION_QUOTA_STORAGE_KEY]
  },
  saveQuotaState: async (state) => {
    await chrome.storage.local.set({ [PROMPT_OPTIMIZATION_QUOTA_STORAGE_KEY]: state })
  },
  onStateChange: () => renderPromptOptimizationState(),
})

let diagnosticEventCount = 0
let preparedDiagnosticExport: PreparedDiagnosticExport | null = null
let preparedDiagnosticExportScope: 'all' | 'latest-failure' | null = null
let clearDiagnosticsWhenDisabled = false
const DIAGNOSTIC_NOTICE_VERSION = 1
let selectedPromptTemplateKey: UserPromptTemplateKey = 'transfer'
let promptTemplateDrafts: UserPromptTemplates = { ...DEFAULT_USER_SETTINGS.promptTemplates }
let promptTemplateCustomizationDrafts: UserPromptTemplateCustomizations = { ...DEFAULT_USER_SETTINGS.promptTemplateCustomizations }
let historySessions: Session[] = []
let conversationEntries: ConversationEntry[] = []
let selectedHistoryId: string | null = null
let summarySessions: Session[] = []
const selectedSummaryIds: Set<string> = new Set()
const selectedSummaryPlatforms: Set<AIPlatform> = new Set()
let transferSourcePlatform: AIPlatform | null = null
let transferSourceOptions: TransferSourceOption[] = []
let currentSendLock: SendLockState | null = null
// 总结任务唯一任务位：同一时间只允许一个总结任务运行（Issue #18）。
// 占用/释放时同步锁定或恢复输入区控件，并同步恢复入口的可用状态（Issue #19）。
const summaryTaskRunner = createSummaryTaskRunner({
  onRunningChanged: (running) => {
    applySummaryTaskLockUi(running)
    updateSummaryRecoveryControlsDisabled()
  },
})
const pendingQuestionQueue = new PendingQuestionQueue()
// 历史保存失败后暂存未保存的会话，供「重试保存」复用；用户选择「继续(不保存)」后清空。
let pendingHistoryUnsavedSession: Session | null = null
// 当前在历史详情面板中展示的会话 id，用于重试后刷新详情里的恢复入口。
let currentHistorySessionId: string | null = null
let originalInputPlaceholder = inputEl.placeholder

// 待发送的附件(仅支持 1 个,后续 attach 会替换)
let pendingAttachment: PreparedAttachment | null = null
let pendingImageObjectUrl: string | null = null

type AttachmentPreparationResult =
  | { ok: true; attachment: PreparedAttachment }
  | { ok: false; message: string; toastDuration?: number }

async function prepareAttachmentForUi(file: File): Promise<AttachmentPreparationResult> {
  try {
    return { ok: true, attachment: await prepareAttachment(file) }
  } catch (error) {
    if (error instanceof UnsupportedFileTypeError) {
      return {
        ok: false,
        message: getUnsupportedFileMessage(file),
        toastDuration: 7000,
      }
    }
    if (error instanceof FileTooLargeError) {
      return {
        ok: false,
        message: uiText('attachment.tooLarge', {
          size: (file.size / 1024 / 1024).toFixed(1),
        }),
      }
    }
    console.error('[AIChatRoom chat] failed to prepare attachment', error)
    return {
      ok: false,
      message: t(userSettings.language, 'attachment.readTextFailed'),
    }
  }
}

const panelExpandController = createPanelExpandController({
  panelsContainer,
  bannerEl: panelExpandBanner,
  bannerCopyEl: panelExpandBannerCopy,
  bannerRestoreBtn: btnPanelExpandRestore,
  getActivePlatforms: activePlatforms,
  getPlatformLabel: (platform) => platformLabel(platform),
  getText: () => ({
    expandTitle: t(userSettings.language, 'panel.expandTitle'),
    restoreTitle: t(userSettings.language, 'panel.restoreTitle'),
    expandedBadge: t(userSettings.language, 'panel.expandedBadge'),
    bannerCopy: (label, count) => uiText('panel.expandBanner', { label, count }),
    bannerRestore: t(userSettings.language, 'panel.expandRestore'),
  }),
})

function setElementText(selector: string, text: string) {
  const el = document.querySelector<HTMLElement>(selector)
  if (el) el.textContent = text
}

function setElementTitle(selector: string, title: string) {
  const el = document.querySelector<HTMLElement>(selector)
  if (el) {
    el.title = title
    if (el.hasAttribute('aria-label')) el.setAttribute('aria-label', title)
  }
}

// 输入框工具栏的图标按钮不用原生 title(太慢、跟自定义提示条重影),
// 提示文字只放 aria-label——CSS 的快提示条读的就是这个属性。
function setElementAriaLabel(selector: string, label: string) {
  const el = document.querySelector<HTMLElement>(selector)
  if (el) el.setAttribute('aria-label', label)
}

function formatUiText(language: UserLanguage, key: string, values: Record<string, string | number>): string {
  let text = t(language, key)
  for (const [name, value] of Object.entries(values)) {
    text = text.replaceAll(`{${name}}`, String(value))
  }
  return text
}

function uiText(key: string, values: Record<string, string | number> = {}): string {
  return formatUiText(userSettings.language, key, values)
}

function applyStaticUiLanguage(language: UserLanguage) {
  document.documentElement.lang = language
  setElementAriaLabel('#btn-settings', t(language, 'app.settings'))
  setElementAriaLabel('#btn-image', t(language, 'toolbar.attachTitle'))
  setElementAriaLabel('#btn-summary', t(language, 'toolbar.summaryTitle'))
  setElementAriaLabel('#btn-history', t(language, 'toolbar.recordsTitle'))
  setElementAriaLabel('#btn-conversations', t(language, 'toolbar.officialChatsTitle'))
  setElementAriaLabel('#btn-add-panel', t(language, 'toolbar.addAiTitle'))
  setElementAriaLabel('#btn-native-composer', t(language, 'toolbar.nativeComposer'))
  setElementAriaLabel('#btn-layout-preset', t(language, 'toolbar.layoutPresetLabel'))
  if (layoutPresetMenu) layoutPresetMenu.setAttribute('aria-label', t(language, 'toolbar.layoutPresetLabel'))
  setElementAriaLabel('#btn-expand-input', t(language, composer.classList.contains('expanded') ? 'toolbar.collapseInput' : 'toolbar.expandInput'))
  setElementAriaLabel('#btn-send', t(language, 'toolbar.send'))
  inputEl.placeholder = t(language, 'input.placeholder')
  originalInputPlaceholder = inputEl.placeholder
  enforceSummaryTaskLockUi()
  renderQueue()
  setElementText('#settings-title', t(language, 'app.settings'))
  setElementText('[data-settings-tab="sites"]', t(language, 'settings.sitesTab'))
  setElementText('[data-settings-tab="prompts"]', t(language, 'settings.promptsTab'))
  setElementText('[data-settings-tab="diagnostics"]', t(language, 'settings.diagnosticsTab'))
  setElementText('[data-settings-tab="health-check"]', t(language, 'settings.healthCheckTab'))
  setElementText('#settings-shortcuts-label', t(language, 'settings.shortcutsTab'))
  setElementText('#settings-shortcuts-soon', t(language, 'settings.shortcutsSoonBadge'))
  setElementText('[data-settings-tab="changelog"]', t(language, 'settings.changelogTab'))
  setElementText('[data-settings-tab="help"]', t(language, 'settings.helpTab'))
  setElementText('#settings-changelog-title', t(language, 'changelog.title'))
  setElementText('#settings-changelog-lead', t(language, 'changelog.lead'))
  setElementText('#btn-update-notice-changelog', t(language, 'updateNotice.viewChangelog'))
  setElementText('[data-settings-panel="sites"] .settings-lead', t(language, 'settings.sitesLead'))
  setElementText('[data-settings-panel="prompts"] .settings-lead', t(language, 'settings.promptLead'))
  setElementText('#prompt-optimization-title', t(language, 'settings.promptOptimizationTitle'))
  setElementText('#prompt-optimization-help', t(language, 'settings.promptOptimizationHelp'))
  setElementText('.prompt-kind-field span', t(language, 'settings.promptKind'))
  setElementText('#btn-reset-prompt-template', t(language, 'settings.resetPrompt'))
  setElementText('#diagnostics-lead', t(language, 'settings.diagnosticsLead'))
  setElementText('#diagnostic-local-title', t(language, 'diagnostic.title'))
  setElementText('#diagnostic-local-disclosure', t(language, 'diagnostic.disclosure'))
  setElementText('#btn-diagnostic-view', t(language, 'diagnostic.view'))
  setElementText('#btn-diagnostic-copy-failure', t(language, 'diagnostic.copyFailure'))
  setElementText('#btn-diagnostic-download', t(language, 'diagnostic.download'))
  setElementText('#btn-diagnostic-clear', t(language, 'diagnostic.clear'))
  setElementText('#diagnostic-preview-title', t(language, 'diagnostic.preview'))
  setElementText('#diagnostics-capture-title', t(language, 'settings.captureDebugTitle'))
  setElementText('#diagnostics-capture-help', t(language, 'settings.captureDebugHelp'))
  setElementText('#health-check-lead', t(language, 'settings.healthCheckLead'))
  setElementText('#btn-health-check-run', t(language, 'settings.healthCheckRun'))
  setElementText('#btn-health-check-fix-all', t(language, 'settings.healthCheckFixAll'))
  setElementText('#health-check-empty', t(language, 'settings.healthCheckEmpty'))
  renderHealthCheckResults(lastHealthCheckResults)
  setElementText('#setting-language-label', t(language, 'settings.language'))
  setElementText('#setting-native-composer-label', t(language, 'settings.nativeComposerLabel'))
  setElementText('#settings-order-hint', t(language, 'settings.orderHint'))
  setElementText('#btn-refresh', t(language, 'settings.refreshStatus'))
  document.querySelector('#btn-refresh')?.removeAttribute('title')
  setElementText('#settings-note-prefix', t(language, 'settings.notePrefix'))
  setElementText('#settings-note-body', t(language, 'settings.noteBody'))
  document.querySelector('#btn-check-update')?.removeAttribute('title')
  setElementAriaLabel('#btn-check-update', t(language, 'versionCheck.check'))
  document.querySelector('#settings-version')?.removeAttribute('title')
  setElementAriaLabel('#settings-version', t(language, 'settings.versionChangelogHint'))
  document.querySelectorAll<HTMLButtonElement>('.info-tip-icon').forEach((btn) => {
    btn.setAttribute('aria-label', t(language, 'common.helpAria'))
  })
  setElementText('#settings-link-website .settings-link-text', t(language, 'settings.website'))
  setElementTitle('#settings-link-website', t(language, 'settings.website'))
  setElementText('#settings-link-github .settings-link-text', t(language, 'settings.github'))
  setElementTitle('#settings-link-github', t(language, 'settings.github'))
  setElementText('#version-check-title', t(language, 'versionCheck.title'))
  setElementText('#btn-version-check-github', t(language, 'versionCheck.goGitHub'))
  setElementText('#btn-version-check-store', t(language, 'versionCheck.goStore'))
  setElementText('#version-check-store-hint', t(language, 'versionCheck.storeReviewHint'))
  setElementTitle('#btn-version-check-close', t(language, 'common.close'))
  setElementAriaLabel('#btn-optimize-prompt', t(language, 'promptOptimization.button'))
  document.querySelectorAll<HTMLElement>('[data-site-owner]').forEach((owner) => {
    const platform = owner.dataset.siteOwner
    if (platform) owner.textContent = t(language, `site.owner.${platform}`)
  })
  document.querySelectorAll<HTMLElement>('[data-site-name]').forEach((nameEl) => {
    const platform = nameEl.dataset.siteName as AIPlatform | undefined
    if (platform) nameEl.textContent = platformLabel(platform, language)
  })
  document.querySelectorAll<HTMLElement>('.panel[data-platform]').forEach((panel) => {
    const platform = panel.dataset.platform as AIPlatform | undefined
    const titleEl = panel.querySelector<HTMLElement>('.panel-title')
    if (platform && titleEl) titleEl.textContent = platformLabel(platform, language)
    if (platform && userSettings.enabledPlatforms[platform] && !isPlatformAuthorized(platform)) {
      setStatus(platform, 'warn', t(language, 'panel.status.unauthorized'))
    }
  })
  document.querySelectorAll<HTMLElement>('[data-site-note]').forEach((note) => {
    const key = note.dataset.siteNote
    if (key) note.textContent = t(language, `site.note.${key}`)
  })
  document.querySelectorAll<HTMLElement>('[data-site-short-note]').forEach((note) => {
    const key = note.dataset.siteShortNote
    if (key) note.textContent = t(language, `site.shortNote.${key}`)
  })
  document.querySelectorAll<HTMLAnchorElement>('.site-open').forEach((link) => {
    const row = link.closest<HTMLElement>('.site-row')
    const platform = row?.querySelector<HTMLInputElement>('input[data-platform]')?.dataset.platform
    if (platform) link.title = t(language, `site.open.${platform}`)
  })
  setElementText('#history-title', t(language, 'toolbar.records'))
  historySearchInput.placeholder = t(language, 'history.search')
  setElementText('#conversation-title', t(language, 'toolbar.officialChats'))
  conversationNote.textContent = t(language, 'conversation.note')
  setElementText('#summary-title', t(language, 'toolbar.summaryTitle'))
  summaryLead.textContent = t(language, 'summary.lead')
  summaryTargetLabel.textContent = t(language, 'summary.sentencePrefix')
  summaryModeLabel.textContent = t(language, 'summary.sentenceMid')
  summarySourceLabel.textContent = t(language, 'summary.sentenceSuffix')
  summarySourceList.setAttribute('aria-label', t(language, 'summary.sourceAriaLabel'))
  summarySelected.textContent = formatUiText(language, 'summary.selectedCount', { count: selectedSummaryIds.size })
  setElementText('#summary-length-label', t(language, 'summary.lengthLabel'))
  setElementText('#summary-overlong-warning-text', t(language, 'summary.overlongWarning'))
  updateSummaryLengthIndicator()
  btnSummaryCancel.textContent = t(language, 'common.cancel')
  btnSummaryGenerate.textContent = t(language, 'summary.generate')
  summaryPreviewTitle.textContent = t(language, 'summary.previewTitle')
  syncSummaryModeOptions(language)
  setElementText('#transfer-title', t(language, 'transfer.title'))
  transferLead.textContent = t(language, 'transfer.lead')
  transferTargetLabel.textContent = t(language, 'transfer.targetLabel')
  transferTargetList.setAttribute('aria-label', t(language, 'transfer.targetLabel'))
  transferPreviewTitle.textContent = t(language, 'transfer.previewTitle')
  btnTransferCancel.textContent = t(language, 'common.cancel')
  btnTransferSend.textContent = t(language, 'panel.transfer').replace(/\s*[-➔>]+$/, '')
  setElementTitle('#btn-settings-close', t(language, 'common.close'))
  setElementTitle('#btn-history-close', t(language, 'common.close'))
  setElementTitle('#btn-conversation-close', t(language, 'common.close'))
  setElementTitle('#btn-summary-close', t(language, 'common.close'))
  setElementTitle('#btn-transfer-close', t(language, 'common.close'))
  setElementText('#btn-settings-save', t(language, 'common.save'))
  syncPromptKindOptions()
  renderPromptTemplateEditor()
  document.querySelectorAll<HTMLButtonElement>('.panel-transfer').forEach((btn) => {
    btn.setAttribute('aria-label', t(language, 'panel.transferTitle'))
    btn.removeAttribute('title')
  })
  document.querySelectorAll<HTMLButtonElement>('.panel-switch').forEach((btn) => {
    btn.setAttribute('aria-label', t(language, 'panel.switchTitle'))
    btn.removeAttribute('title')
  })
  document.querySelectorAll<HTMLButtonElement>('.panel-open').forEach((btn) => {
    btn.setAttribute('aria-label', t(language, 'panel.openTitle'))
    btn.removeAttribute('title')
  })
  document.querySelectorAll<HTMLButtonElement>('.panel-close').forEach((btn) => {
    btn.setAttribute('aria-label', t(language, 'panel.closeTitle'))
    btn.removeAttribute('title')
  })
  panelExpandController.sync()
  renderAllPermissionUi()
  renderMemoryHintBanner()
  syncLayoutPresetUi()
  renderChangelog(language)
  renderHelpContent(language)
}

function renderChangelog(language: UserLanguage = userSettings.language) {
  renderChangelogList(settingsChangelogList, {
    locale: language,
    runtimeVersion: chrome.runtime.getManifest().version,
    currentBadgeLabel: t(language, 'changelog.currentBadge'),
  })
}

function summaryModeLabelText(mode: SummaryMode, language: UserLanguage = userSettings.language): string {
  return t(language, `summary.mode.${mode}`)
}

function syncSummaryModeOptions(language: UserLanguage = userSettings.language) {
  for (const option of summaryModeSelect.options) {
    option.textContent = summaryModeLabelText(option.value as SummaryMode, language)
  }
}

const HELP_KEYS = ['send', 'queue', 'attach', 'forward', 'panels', 'summary', 'records', 'officialChats', 'shortcuts', 'settings', 'healthCheck']

function renderHelpContent(language: UserLanguage) {
  setElementText('[data-settings-panel="help"] .settings-lead', t(language, 'help.lead'))
  const cards = [...document.querySelectorAll<HTMLElement>('.help-card')]
  for (const [index, key] of HELP_KEYS.entries()) {
    const card = cards[index]
    if (!card) continue
    const title = card.querySelector('h3')
    const body = card.querySelector('p')
    if (title) title.textContent = t(language, `help.${key}.title`)
    if (body) body.textContent = t(language, `help.${key}.body`)
  }
}

// ---------- @ 状态 ----------
// atSelected:UI 选中的目标(空集合 = 发给所有 panel)
const atSelected: Set<AIPlatform> = new Set()
// atPopupOpen + atPopupIndex:键盘高亮
let atPopupOpen = false
let atPopupIndex = 0
let atPopupCandidates: AIPlatformMeta[] = []
// atPopupAnchor:输入时记下 @ 的位置,选中后把 @ + 后续输入片段删掉
let atPopupAnchor: { start: number; length: number } | null = null

const atChipsEl = $<HTMLDivElement>('#at-chips')
const atPopupEl = $<HTMLDivElement>('#at-popup')

function updateComposerToolbarVisibility() {
  composerToolbar.classList.toggle('has-content', !imagePreview.hidden)
}

function setStatus(p: AIPlatform, state: 'ok' | 'err' | 'warn', text: string, retryable = false) {
  const dot = statusDot(p)
  dot.classList.remove('ok', 'err', 'warn')
  if (state !== ('idle' as never)) dot.classList.add(state)
  statusText(p).textContent = text
  const item = platformStatusItem(p)
  if (item) {
    item.title = ''
    if (retryable) {
      item.dataset.retryable = 'true'
      item.style.cursor = 'pointer'
      item.dataset.tooltip = `${text} — ${t(userSettings.language, 'healthCheck.action.reload')}`
      item.dataset.tooltipPlacement = 'bottom'
    } else {
      delete item.dataset.retryable
      item.style.cursor = ''
      if (text !== t(userSettings.language, 'panel.status.opened') || text.length > 6) {
        item.dataset.tooltip = text
        item.dataset.tooltipPlacement = 'bottom'
      } else {
        delete item.dataset.tooltip
        delete item.dataset.tooltipPlacement
      }
    }
  }
}

function sendButtonTitle(kind: ReturnType<typeof getSendButtonState>['kind']): string {
  if (kind === 'empty') return t(userSettings.language, 'send.emptyTitle')
  if (kind === 'queue') {
    const reason = pendingQuestionQueue.snapshot().pauseReason
    return reason
      ? t(userSettings.language, `queue.paused.${reason}`)
      : t(userSettings.language, 'queue.enqueue')
  }
  if (kind === 'submitting') return t(userSettings.language, 'send.lockStillSubmitting')
  return t(userSettings.language, 'toolbar.send')
}

function updateSendButtonState() {
  const queueSnapshot = pendingQuestionQueue.snapshot()
  let lockPhase = currentSendLock?.status === 'waiting' ? currentSendLock.phase : null
  if (!lockPhase && (queueSnapshot.activeTaskId || queueSnapshot.status === 'paused')) {
    lockPhase = 'waiting-response'
  }
  const state = getSendButtonState({
    hasContent: inputEl.value.trim().length > 0 || !!pendingAttachment,
    lockPhase,
  })
  sendBtn.dataset.icon = state.icon
  sendBtn.dataset.kind = state.kind
  // 总结任务运行期间发送按钮一律禁用，避免新请求混入正在收集的回答。
  sendBtn.disabled = state.disabled || summaryTaskRunner.isRunning()
  sendBtn.classList.toggle('waiting-response', state.kind === 'queue')
  sendBtn.classList.toggle('empty', state.kind === 'empty')
  sendButtonLabel.textContent = state.kind === 'queue'
    ? t(userSettings.language, 'queue.enqueue')
    : ''
  const title = sendButtonTitle(state.kind)
  sendBtn.setAttribute('aria-label', title)
}

function updatePromptOptimizationButtonState() {
  btnOptimizePrompt.hidden = !userSettings.promptOptimizationEnabled
  if (btnOptimizePrompt.hidden) return

  if (!isKnownExtensionBuild(chrome.runtime.id)) {
    btnOptimizePrompt.disabled = true
    btnOptimizePrompt.classList.remove('optimizing')
    btnOptimizePrompt.dataset.state = 'optimize'
    btnOptimizePrompt.setAttribute('aria-label', t(userSettings.language, 'promptOptimization.unsupportedBuild'))
    return
  }

  const { phase, remainingToday } = promptOptimizationCoordinator.getState()

  // 预览态下按钮变成"恢复原文",不受草稿长度/额度限制门禁——恢复动作本身不消耗额度。
  if (phase.kind === 'previewing') {
    btnOptimizePrompt.dataset.state = 'revert'
    btnOptimizePrompt.disabled = false
    btnOptimizePrompt.classList.remove('optimizing')
    btnOptimizePrompt.setAttribute('aria-label', t(userSettings.language, 'promptOptimization.revert'))
    return
  }

  btnOptimizePrompt.dataset.state = 'optimize'

  const maxPromptLength = promptOptimizationConfig?.maxPromptLength
  const draftLength = inputEl.value.trim().length
  const available = maxPromptLength !== undefined && isPromptOptimizationAvailable({
    draftLength,
    maxPromptLength,
    remainingToday,
  })

  // 按钮被禁用的具体原因不一样,提示语跟着换,而不是不管什么原因都显示同一句"优化提示词"。
  if (remainingToday !== null && remainingToday <= 0) {
    btnOptimizePrompt.setAttribute('aria-label', t(userSettings.language, 'promptOptimization.quotaExceeded'))
  } else if (maxPromptLength !== undefined && draftLength > maxPromptLength) {
    btnOptimizePrompt.setAttribute('aria-label', t(userSettings.language, 'promptOptimization.tooLong'))
  } else {
    btnOptimizePrompt.setAttribute('aria-label', t(userSettings.language, 'promptOptimization.button'))
  }

  btnOptimizePrompt.disabled = !available || phase.kind === 'optimizing'
  btnOptimizePrompt.classList.toggle('optimizing', phase.kind === 'optimizing')
}

function renderPromptOptimizationState() {
  const { phase } = promptOptimizationCoordinator.getState()
  updatePromptOptimizationButtonState()

  // 没有弹窗预览了:改写结果直接落到输入框里,按钮本身切换成"恢复原文"当退路。
  if (phase.kind === 'previewing') {
    inputEl.value = phase.suggestion
    updateSendButtonState()
    resizeComposerInput()
  }

  if (phase.kind === 'error') {
    showToast(t(userSettings.language, 'promptOptimization.error'), 'err', 4000)
  }
}

function revertPromptOptimization() {
  const { phase } = promptOptimizationCoordinator.getState()
  if (phase.kind !== 'previewing') return
  inputEl.value = phase.original
  promptOptimizationCoordinator.revert()
  updateSendButtonState()
  resizeComposerInput()
  inputEl.focus()
}

async function onOptimizePromptClick() {
  const { phase } = promptOptimizationCoordinator.getState()

  if (phase.kind === 'previewing') {
    revertPromptOptimization()
    return
  }

  const draft = inputEl.value.trim()
  if (!draft) return
  await promptOptimizationCoordinator.optimize(draft)
}

function renderQueue() {
  const queueSnapshot = pendingQuestionQueue.snapshot()
  const canResume = questionSendCoordinator.canResumeFromPause()
  renderPendingQuestionQueue(pendingQuestionQueueEl, queueSnapshot, {
    text: {
      title: (count, max) => uiText('queue.title', { count, max }),
      position: (index) => uiText('queue.position', { index }),
      lifecycleNote: t(userSettings.language, 'queue.lifecycleNote'),
      waitingFor: (labels) => uiText('queue.waitingFor', { labels }),
      paused: (reason) => {
        const base = t(userSettings.language, `queue.paused.${reason}`)
        return questionSendCoordinator.isBackgroundPatrolActive()
          ? `${base}${t(userSettings.language, 'queue.pausedAutoPatrolSuffix')}`
          : base
      },
      stopWaiting: t(userSettings.language, 'queue.stopWaiting'),
      recheck: t(userSettings.language, 'queue.recheck'),
      observe: t(userSettings.language, 'queue.observe'),
      resume: t(userSettings.language, 'queue.resume'),
      historyUnsavedNote: t(userSettings.language, 'queue.historyUnsavedNote'),
      retrySave: t(userSettings.language, 'queue.retrySave'),
      continueWithoutSave: t(userSettings.language, 'queue.continueWithoutSave'),
      edit: t(userSettings.language, 'queue.edit'),
      delete: t(userSettings.language, 'queue.delete'),
      moveUp: t(userSettings.language, 'queue.moveUp'),
      moveDown: t(userSettings.language, 'queue.moveDown'),
      drag: t(userSettings.language, 'queue.drag'),
      questionLabel: t(userSettings.language, 'queue.questionLabel'),
      targetsLabel: t(userSettings.language, 'queue.targetsLabel'),
      save: t(userSettings.language, 'queue.save'),
      cancel: t(userSettings.language, 'queue.cancel'),
      emptyText: t(userSettings.language, 'queue.emptyText'),
      noTargets: t(userSettings.language, 'queue.noTargets'),
      editUnavailable: t(userSettings.language, 'queue.editUnavailable'),
      attachmentLabel: t(userSettings.language, 'queue.attachmentLabel'),
      replaceAttachment: t(userSettings.language, 'queue.replaceAttachment'),
      removeAttachment: t(userSettings.language, 'queue.removeAttachment'),
      emptyContent: t(userSettings.language, 'queue.emptyContent'),
      attachmentsTooLarge: t(userSettings.language, 'queue.attachmentsTooLarge'),
      formatTargetSummary: (labels) => uiText('queue.targetsFolded', {
        firstTwo: labels.slice(0, 2).join(userSettings.language === 'zh-CN' ? '、' : ', '),
        rest: labels.length - 2,
        count: labels.length,
      }),
      formatFullTargets: (labels) => labels.join(userSettings.language === 'zh-CN' ? '、' : ', '),
    },
    platformLabel: (platform) => platformLabel(platform),
    editablePlatforms: platformsWithCapability('supportsText').map((platform) => ({
      key: platform,
      label: platformLabel(platform),
    })),
    canStop: currentSendLock?.status === 'waiting'
      && currentSendLock.phase === 'waiting-response',
    canResume,
    formatAttachment: (attachment) =>
      `${attachment.file.name || 'file'} · ${formatBytes(attachment.file.size)}`,
    prepareAttachment: prepareAttachmentForUi,
    onSave: (id, update) => {
      return updatePendingQuestionFromView(
        pendingQuestionQueue,
        id,
        update,
        renderQueue,
      )
    },
    onDelete: (id) => {
      pendingQuestionQueue.remove(id)
      renderQueue()
    },
    onMove: (id, direction) => {
      pendingQuestionQueue.move(id, direction)
      renderQueue()
    },
    onMoveTo: (id, targetId) => {
      pendingQuestionQueue.moveTo(id, targetId)
      renderQueue()
    },
    onRecheck: () => {
      void questionSendCoordinator.recheckPausedPlatforms()
    },
    onObserve: () => {
      questionSendCoordinator.requestObservation()
    },
    onResume: () => {
      questionSendCoordinator.resumeFromPause()
    },
    onRetryHistorySave: retryHistorySave,
    onContinueWithoutSave: continueWithoutSave,
  })
  updateSendButtonState()
}

function setSubmittingLockUi() {
  inputEl.disabled = true
  btnImage.disabled = true
  inputEl.placeholder = t(userSettings.language, 'send.lockedPlaceholder')
  updateSendButtonState()
}

function setWaitingResponseLockUi() {
  inputEl.disabled = false
  btnImage.disabled = false
  inputEl.placeholder = originalInputPlaceholder
  enforceSummaryTaskLockUi()
  updateSendButtonState()
}

function hideSendLockUi() {
  inputEl.disabled = false
  btnImage.disabled = false
  inputEl.placeholder = originalInputPlaceholder
  enforceSummaryTaskLockUi()
  updateSendButtonState()
}

// ---------- 总结任务输入锁 ----------
// 总结任务运行期间锁定会制造新内容的控件（输入框、附件、发送、总结），
// 并说明「正在生成总结」；记录、官网会话、设置和 AI 面板操作保持可用（Issue #18）。
function applySummaryTaskLockUi(running: boolean) {
  if (running) {
    inputEl.disabled = true
    btnImage.disabled = true
    btnSummary.disabled = true
    inputEl.placeholder = t(userSettings.language, 'summary.lockedPlaceholder')
  } else {
    inputEl.disabled = false
    btnImage.disabled = false
    btnSummary.disabled = platformsWithCapability('supportsText').length < 2
    inputEl.placeholder = originalInputPlaceholder
    // 若普通提问的发送锁仍处于提交阶段，恢复它自己的锁定状态。
    if (currentSendLock?.status === 'waiting' && currentSendLock.phase === 'submitting') {
      setSubmittingLockUi()
      return
    }
  }
  updateSendButtonState()
}

// 普通发送锁解锁或语言切换重设占位符时，若总结任务仍在运行，保持总结锁不被覆盖。
function enforceSummaryTaskLockUi() {
  if (!summaryTaskRunner.isRunning()) return
  inputEl.disabled = true
  btnImage.disabled = true
  btnSummary.disabled = true
  inputEl.placeholder = t(userSettings.language, 'summary.lockedPlaceholder')
}

function beginSendLock(targets: AIPlatform[]) {
  currentSendLock = createSendLock(targets)
  setSubmittingLockUi()
}

function markCurrentSendSubmitted() {
  if (!currentSendLock || currentSendLock.status !== 'waiting') return
  currentSendLock = markSendLockSubmitted(currentSendLock)
  setWaitingResponseLockUi()
}

function finishSendLockPlatform(platform: AIPlatform) {
  if (!currentSendLock || currentSendLock.status !== 'waiting') return
  currentSendLock = markSendLockPlatformDone(currentSendLock, platform)
  if (currentSendLock.status !== 'done') return
  hideSendLockUi()
}

function resetSendLockUi() {
  currentSendLock = null
  hideSendLockUi()
}

function sendToSw<T = unknown>(msg: unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message))
      else resolve(resp as T)
    })
  })
}

// ---------- Toast 通知 ----------
type ToastKind = 'info' | 'success' | 'warn' | 'err'
function showToast(text: string, kind: ToastKind = 'info', durationMs = 4000) {
  const div = document.createElement('div')
  div.className = `toast ${kind}`
  div.textContent = text
  toastContainer.appendChild(div)
  setTimeout(() => {
    div.style.transition = 'opacity 0.3s, transform 0.3s'
    div.style.opacity = '0'
    div.style.transform = 'translateX(20px)'
    setTimeout(() => div.remove(), 300)
  }, durationMs)
}

// ---------- 设置 ----------
function allPlatforms(): AIPlatform[] {
  return [...SUPPORTED_PLATFORMS]
}

function platformPanel(p: AIPlatform): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.panel[data-platform="${p}"]`)
}

function platformUrl(p: AIPlatform): string {
  return getPlatformMeta(p)?.url ?? 'about:blank'
}

function platformOrigin(p: AIPlatform): string {
  const url = platformUrl(p)
  if (url === 'about:blank') return '*'
  try {
    return new URL(url).origin
  } catch {
    return '*'
  }
}

const platformCommunication = createPlatformCommunication({
  platforms: SUPPORTED_PLATFORMS,
  messageHost: window,
  getFrame: panelIframe,
  getPlatformOrigin: platformOrigin,
  supportsEmbed: (platform) => getPlatformCapabilities(platform).supportsEmbed,
  ensureEmbedRules: ensureEmbedRulesEnabled,
  reload: (platform) => {
    if (!isPlatformAuthorized(platform)) {
      panelIframe(platform).src = 'about:blank'
      renderPanelAuthOverlay(platform)
      setStatus(platform, 'warn', t(userSettings.language, 'panel.status.unauthorized'))
      return
    }
    panelIframe(platform).src = platformUrl(platform)
  },
  sendRuntimeMessage: (message) => chrome.runtime.sendMessage(message),
  onTimeout: ({ platform, operation, timeoutMs }) => {
    logCaptureDebug({
      platform,
      event: `${operation}-timeout`,
      timeoutMs,
    })
  },
  onBridgeReady: (platform) => {
    if (!getPlatformCapabilities(platform).supportsEmbed) return
    const item = platformStatusItem(platform)
    const currentText = statusText(platform).textContent
    const isRecoverableStatus = item?.dataset.retryable === 'true'
      || currentText === t(userSettings.language, 'panel.status.timeout')
      || currentText === t(userSettings.language, 'panel.status.checking')
    if (isRecoverableStatus && getPlatformCapabilities(platform).supportsText) {
      setStatus(platform, 'ok', t(userSettings.language, 'panel.status.opened'))
    }
  },
})

// 提问发送 / 总结 / 总结重试共用的回答收集基础装配注入参数（装配本体在问题发送协调器模块）。
const answerCollectionBaseOptions: AnswerCollectionBaseDependenciesOptions = {
  communication: platformCommunication,
  history: { add: addSession, get: getSession, update: updateSession },
}

// 发送前风险扫描（Issue #12）命中类型 -> 文案键，供 riskDetected 提示拼 labels。
const RISK_FINDING_LABEL_KEYS: Record<SendRiskFindingType, string> = {
  'api-key': 'riskScan.apiKey',
  'private-key': 'riskScan.privateKey',
  'id-card': 'riskScan.idCard',
  'bank-card': 'riskScan.bankCard',
  'phone-number': 'riskScan.phoneNumber',
  'keyword-secret': 'riskScan.keywordSecret',
}

// 问题发送协调器（Issue #30）：页面提交入口与队列自动补发都走它的两个公开入口。
// 协调器不触碰 DOM、不查文案：页面把语义事件绑到渲染与文案翻译，
// 把现有发送锁包装函数以端口形式绑给协调器。
const questionSendCoordinator = createQuestionSendCoordinator({
  communication: platformCommunication,
  history: answerCollectionBaseOptions.history,
  queue: pendingQuestionQueue,
  sendLock: {
    begin: beginSendLock,
    markSubmitted: markCurrentSendSubmitted,
    finishPlatform: finishSendLockPlatform,
    resetUi: resetSendLockUi,
  },
  isSummaryRunning: () => summaryTaskRunner.isRunning(),
  isDiagnosticEnabled: () => userSettings.diagnosticEnabled,
  isPlatformEnabled: (platform) => !!userSettings.enabledPlatforms[platform],
  supportsEmbed: (platform) => getPlatformCapabilities(platform).supportsEmbed,
  getPlatformLabel: (platform) => platformLabel(platform),
  getRiskFindingLabel: (type) => t(userSettings.language, RISK_FINDING_LABEL_KEYS[type]),
  getPlatformOrder: () => userSettings.platformOrder,
  compactConversationTitle: (title) => compactText(title, 90),
  saveConversationEntry: upsertConversation,
  enqueueFromComposer: (draft) => {
    const result = enqueuePendingQuestionFromComposer(pendingQuestionQueue, inputEl, draft)
    if (result.ok) {
      clearAttachment()
      resizeComposerInput()
    }
    return result
  },
  onPanelStatus: (update) => {
    setStatus(update.platform, update.level, t(userSettings.language, update.messageKey))
  },
  onToast: (toast: CoordinatorToast) => {
    const message = toast.text
      ?? (toast.params
        ? uiText(toast.messageKey ?? '', toast.params)
        : t(userSettings.language, toast.messageKey ?? ''))
    showToast(message, toast.level, toast.durationMs)
  },
  onComposerConsumed: () => {
    inputEl.value = ''
    clearAttachment()
    resizeComposerInput()
  },
  onQueueChanged: () => renderQueue(),
  onHistoryUnsaved: ({ taskId, session }) => {
    pendingHistoryUnsavedSession = session
    console.error('[AIChatRoom chat] answer collection completed but history save failed', {
      taskId,
      sessionId: session.id,
    })
  },
  onHistoryBackfilled: ({ sessionId }) => {
    if (historyOverlay.hidden) return
    void loadSessions().then((sessions) => {
      if (historyOverlay.hidden) return
      historySessions = sessions.sort((a, b) => b.createdAt - a.createdAt)
      renderHistoryList()
      if (currentHistorySessionId === sessionId) {
        const refreshed = historySessions.find((s) => s.id === sessionId)
        if (refreshed) renderHistoryDetail(refreshed)
      }
    }).catch(() => {
      // 历史弹窗异步刷新失败不影响补存落盘。
    })
  },
})

function platformStatusItem(p: AIPlatform): HTMLElement | null {
  return document.querySelector<HTMLElement>(`.status-item[data-platform="${p}"]`)
}

function settingPlatformInputs(): HTMLInputElement[] {
  return [...document.querySelectorAll<HTMLInputElement>('.site-row input[data-platform]')]
    .filter((input) => allPlatforms().includes(input.dataset.platform as AIPlatform))
}

function selectedSettingsPlatforms(): AIPlatform[] {
  return settingPlatformInputs()
    .filter((input) => input.checked)
    .map((input) => input.dataset.platform as AIPlatform)
}

function enabledPlatformKeys(settings: UserSettings = userSettings): AIPlatform[] {
  return allPlatforms().filter((platform) => settings.enabledPlatforms[platform])
}

let panelGridResizeObserver: ResizeObserver | null = null
let panelGridResizeRaf: number | null = null
let panelGridWindowResizeHandler: (() => void) | null = null

function applyPanelOrder(order: AIPlatform[]) {
  const viewportWidth = panelsContainer.getBoundingClientRect().width
  lastGridLayoutPlan = applyPanelGridLayout(
    panelsContainer,
    order,
    viewportWidth,
    userSettings.layoutPresets,
    composer,
  )
  syncLayoutPresetUi()
  renderMemoryHintBanner()
}

function schedulePanelGridRelayout() {
  if (panelGridResizeRaf !== null) return
  const run = () => {
    panelGridResizeRaf = null
    applyPanelOrder(userSettings.platformOrder)
  }
  if (typeof window.requestAnimationFrame === 'function') {
    panelGridResizeRaf = window.requestAnimationFrame(run)
  } else {
    run()
  }
}

function setupPanelGridResizeObserver() {
  disposePanelGridResizeObserver()
  if (typeof ResizeObserver === 'function') {
    panelGridResizeObserver = new ResizeObserver(() => {
      schedulePanelGridRelayout()
    })
    panelGridResizeObserver.observe(panelsContainer)
    return
  }
  panelGridWindowResizeHandler = () => {
    schedulePanelGridRelayout()
  }
  window.addEventListener('resize', panelGridWindowResizeHandler)
}

function disposePanelGridResizeObserver() {
  if (panelGridResizeObserver) {
    panelGridResizeObserver.disconnect()
    panelGridResizeObserver = null
  }
  if (panelGridWindowResizeHandler) {
    window.removeEventListener('resize', panelGridWindowResizeHandler)
    panelGridWindowResizeHandler = null
  }
  if (panelGridResizeRaf !== null && typeof window.cancelAnimationFrame === 'function') {
    window.cancelAnimationFrame(panelGridResizeRaf)
    panelGridResizeRaf = null
  }
}

function applyUserSettings(
  settings: UserSettings,
  options?: { keepExpandedTarget?: { from: AIPlatform; to: AIPlatform } },
) {
  userSettings = settings
  applyStaticUiLanguage(settings.language)
  for (const p of allPlatforms()) {
    const enabled = settings.enabledPlatforms[p]
    const panel = platformPanel(p)
    const status = platformStatusItem(p)
    const iframe = document.querySelector<HTMLIFrameElement>(`.panel-iframe[data-platform="${p}"]`)

    if (panel) panel.hidden = !enabled
    if (status) status.hidden = !enabled
    if (!enabled && iframe) {
      iframe.src = 'about:blank'
      lastRefreshResult.delete(p)
      platformCommunication.markNotReady(p)
    }
    if (!enabled) {
      questionSendCoordinator.handlePlatformDisabled(p)
    }
    if (!enabled || !getPlatformCapabilities(p).supportsText) atSelected.delete(p)
  }

  applyPanelOrder(settings.platformOrder)
  if (options?.keepExpandedTarget) {
    panelExpandController.sync({ followReplacement: options.keepExpandedTarget })
  } else {
    panelExpandController.restore()
  }
  btnAddPanel.hidden = false
  btnNativeComposer.setAttribute('aria-pressed', settings.nativeComposerVisible ? 'true' : 'false')
  if (settingNativeComposerVisible) {
    settingNativeComposerVisible.checked = settings.nativeComposerVisible
  }
  const canTransfer = platformsWithCapability('supportsLastResponse').length >= 1 && platformsWithCapability('supportsText').length >= 2
  document.querySelectorAll<HTMLButtonElement>('.panel-transfer').forEach((btn) => {
    const platform = btn.dataset.platform as AIPlatform | undefined
    btn.disabled = !canTransfer || !platform || !getPlatformCapabilities(platform).supportsLastResponse
  })
  btnSummary.disabled = platformsWithCapability('supportsText').length < 2
    || summaryTaskRunner.isRunning()
  renderChips()
  renderAllPermissionUi()
  updatePromptOptimizationButtonState()
}

function syncCurrentPromptDraft() {
  promptTemplateDrafts[selectedPromptTemplateKey] = settingPromptTemplate.value
}

function promptTemplateLabel(key: UserPromptTemplateKey): string {
  return t(userSettings.language, `settings.prompt.${key}`)
}

function promptTemplateHelp(key: UserPromptTemplateKey): string {
  return key === 'transfer'
    ? t(userSettings.language, 'settings.promptHelp.transfer')
    : t(userSettings.language, 'settings.promptHelp.summary')
}

function syncPromptKindOptions() {
  for (const option of settingPromptKind.options) {
    option.textContent = promptTemplateLabel(option.value as UserPromptTemplateKey)
  }
}

function refreshDefaultPromptDrafts(language: UserLanguage) {
  const defaults = getDefaultUserPromptTemplates(language)
  for (const key of Object.keys(defaults) as UserPromptTemplateKey[]) {
    if (!promptTemplateCustomizationDrafts[key]) {
      promptTemplateDrafts[key] = defaults[key]
    }
  }
}

function renderPromptTemplateEditor() {
  settingPromptKind.value = selectedPromptTemplateKey
  syncPromptKindOptions()
  settingPromptLabel.textContent = promptTemplateLabel(selectedPromptTemplateKey)
  settingPromptTemplate.value = promptTemplateDrafts[selectedPromptTemplateKey]
  settingPromptHelp.textContent = promptTemplateHelp(selectedPromptTemplateKey)
}

function renderSettingsForm() {
  settingLanguage.value = userSettings.language
  if (settingNativeComposerVisible) {
    settingNativeComposerVisible.checked = userSettings.nativeComposerVisible
  }
  for (const input of settingPlatformInputs()) {
    const platform = input.dataset.platform as AIPlatform
    input.checked = !!userSettings.enabledPlatforms[platform]
  }
  promptTemplateDrafts = { ...userSettings.promptTemplates }
  promptTemplateCustomizationDrafts = { ...userSettings.promptTemplateCustomizations }
  settingPromptOptimizationEnabled.checked = userSettings.promptOptimizationEnabled
  settingCaptureDebug.checked = userSettings.captureDebug
  settingDiagnosticEnabled.checked = userSettings.diagnosticEnabled
  selectedPromptTemplateKey = settingPromptKind.value as UserPromptTemplateKey || 'transfer'
  renderPromptTemplateEditor()
}

interface DiagnosticSummaryResponse {
  ok?: boolean
  summary?: {
    eventCount: number
    batchCount: number
    runCount: number
    earliestTimestamp?: number
    hasFinalFailure: boolean
  }
  internalStatus?: { schemaError: boolean; storageError: boolean }
}

function clearPreparedDiagnosticExport() {
  preparedDiagnosticExport = null
  preparedDiagnosticExportScope = null
  diagnosticExportPreview.value = ''
  diagnosticPreviewWrap.hidden = true
}

async function loadDiagnosticSummary() {
  try {
    const response = await sendToSw<DiagnosticSummaryResponse>({ type: 'diagnostic:summary' })
    const summary = response?.summary
    if (!response?.ok || !summary) throw new Error('diagnostic summary unavailable')
    diagnosticEventCount = summary.eventCount
    const earliest = summary.earliestTimestamp
      ? new Date(summary.earliestTimestamp).toLocaleString(userSettings.language)
      : t(userSettings.language, 'diagnostic.none')
    const writerFailed = response.internalStatus?.schemaError || response.internalStatus?.storageError
    diagnosticSummary.textContent = formatUiText(userSettings.language, 'diagnostic.summary', {
      batches: summary.batchCount,
      runs: summary.runCount,
      events: summary.eventCount,
      earliest,
      status: writerFailed
        ? t(userSettings.language, 'diagnostic.writerFailed')
        : t(userSettings.language, 'diagnostic.writerOk'),
    })
    btnDiagnosticCopyFailure.disabled = false
  } catch {
    diagnosticSummary.textContent = t(userSettings.language, 'diagnostic.summaryFailed')
    btnDiagnosticCopyFailure.disabled = false
  }
}

async function loadDiagnosticPayload(latestFailureOnly = false): Promise<DiagnosticExportPayload> {
  const response = await sendToSw<{ ok?: boolean; envelope?: DiagnosticEnvelope }>({ type: 'diagnostic:snapshot' })
  if (!response?.ok || !response.envelope) throw new Error('diagnostic snapshot unavailable')
  return deriveDiagnosticExport(response.envelope, {
    now: Date.now(),
    activePlatformRunIds: new Set(),
    latestFailureOnly,
  })
}

function showDiagnosticPreview(
  payload: DiagnosticExportPayload,
  scope: 'all' | 'latest-failure',
): PreparedDiagnosticExport {
  preparedDiagnosticExport = prepareDiagnosticExport(payload)
  preparedDiagnosticExportScope = scope
  diagnosticExportPreview.value = preparedDiagnosticExport.previewText
  diagnosticPreviewWrap.hidden = false
  return preparedDiagnosticExport
}

function renderDiagnosticBatches(payload: DiagnosticExportPayload) {
  diagnosticList.replaceChildren()
  if (payload.batches.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'settings-help'
    empty.textContent = t(userSettings.language, 'diagnostic.none')
    diagnosticList.appendChild(empty)
  }
  for (const batch of payload.batches) {
    const details = document.createElement('details')
    const summary = document.createElement('summary')
    summary.textContent = formatUiText(userSettings.language, 'diagnostic.batch', {
      id: batch.batchId,
      runs: batch.runs.length,
    })
    details.appendChild(summary)
    for (const run of batch.runs) {
      const row = document.createElement('div')
      row.className = 'diagnostic-run'
      const platform = run.events[0]?.platform ?? '-'
      const outcome = run.finalOutcome ?? run.derivedOutcome ?? t(userSettings.language, 'diagnostic.noTerminal')
      row.textContent = formatUiText(userSettings.language, 'diagnostic.run', {
        platform,
        outcome,
        events: run.events.length,
      })
      details.appendChild(row)
    }
    diagnosticList.appendChild(details)
  }
  diagnosticList.hidden = false
}

async function viewDiagnostics() {
  clearPreparedDiagnosticExport()
  const payload = await loadDiagnosticPayload()
  renderDiagnosticBatches(payload)
  showDiagnosticPreview(payload, 'all')
}

async function copyLatestFailedDiagnostics() {
  clearPreparedDiagnosticExport()
  const payload = await loadDiagnosticPayload(true)
  if (payload.batches.length === 0) {
    showToast(t(userSettings.language, 'diagnostic.noFailure'), 'info')
    return
  }
  const prepared = showDiagnosticPreview(payload, 'latest-failure')
  await navigator.clipboard.writeText(prepared.clipboardText)
  showToast(t(userSettings.language, 'diagnostic.copiedFailure'), 'success', 1800)
}

async function downloadDiagnostics() {
  const prepared = preparedDiagnosticExport && preparedDiagnosticExportScope === 'all'
    ? preparedDiagnosticExport
    : showDiagnosticPreview(await loadDiagnosticPayload(), 'all')
  const url = URL.createObjectURL(prepared.blob)
  try {
    const link = document.createElement('a')
    link.href = url
    link.download = `chatduel-diagnostics-${new Date().toISOString().slice(0, 10)}.json`
    document.body.appendChild(link)
    link.click()
    link.remove()
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function clearDiagnostics() {
  if (!confirm(t(userSettings.language, 'diagnostic.clearConfirm'))) return
  const response = await sendToSw<{ ok?: boolean }>({ type: 'diagnostic:clear' })
  if (!response?.ok) throw new Error('diagnostic clear failed')
  diagnosticEventCount = 0
  diagnosticList.replaceChildren()
  diagnosticList.hidden = true
  clearPreparedDiagnosticExport()
  await loadDiagnosticSummary()
  showToast(t(userSettings.language, 'diagnostic.cleared'), 'success', 1800)
}

function reportDiagnosticUiFailure(error: unknown) {
  console.error('[AIChatRoom chat] diagnostic action failed', error)
  showToast(t(userSettings.language, 'diagnostic.actionFailed'), 'err')
}

// ---------- 平台体检（issue #13）----------
let lastHealthCheckResults: PlatformHealthCheckResult[] = []
let healthCheckRunning = false
let healthCheckFixing = false

function healthCheckDetailMessage(result: PlatformHealthCheckResult): string | null {
  if (result.permission.status === 'fail') return t(userSettings.language, 'healthCheck.permission.fail')
  if (result.frame.status === 'fail') return t(userSettings.language, 'healthCheck.frame.fail')
  if (result.ping.status === 'fail') return t(userSettings.language, 'healthCheck.ping.fail')
  if (result.login.status === 'fail') return result.login.errorMessage || t(userSettings.language, 'healthCheck.login.fail')
  if (result.login.status === 'unknown') return t(userSettings.language, 'healthCheck.login.unknown')
  return null
}

function buildHealthCheckDot(
  check: 'permission' | 'frame' | 'ping' | 'login',
  status: HealthCheckStatus,
): HTMLElement {
  const dot = document.createElement('span')
  dot.className = 'health-check-dot'
  dot.dataset.status = status
  dot.title = `${t(userSettings.language, `healthCheck.check.${check}`)}：${t(userSettings.language, `healthCheck.status.${status}`)}`
  return dot
}

function buildHealthCheckRow(result: PlatformHealthCheckResult): HTMLElement {
  const meta = getPlatformMeta(result.platform)
  const row = document.createElement('div')
  row.className = 'health-check-row'
  row.dataset.platform = result.platform

  const head = document.createElement('div')
  head.className = 'health-check-row-head'
  const icon = document.createElement('span')
  icon.className = 'site-icon'
  icon.textContent = meta?.icon ?? ''
  const name = document.createElement('span')
  name.className = 'site-name'
  name.textContent = platformLabel(result.platform)
  head.append(icon, name)
  row.appendChild(head)

  const checks = document.createElement('div')
  checks.className = 'health-check-checks'
  checks.append(
    buildHealthCheckDot('permission', result.permission.status),
    buildHealthCheckDot('frame', result.frame.status),
    buildHealthCheckDot('ping', result.ping.status),
    buildHealthCheckDot('login', result.login.status),
  )
  row.appendChild(checks)

  const detail = healthCheckDetailMessage(result)
  if (detail) {
    const detailEl = document.createElement('p')
    detailEl.className = 'health-check-detail'
    detailEl.textContent = detail
    row.appendChild(detailEl)
  }

  const actions = document.createElement('div')
  actions.className = 'health-check-row-actions'
  if (result.permission.status === 'fail') {
    const grantBtn = document.createElement('button')
    grantBtn.type = 'button'
    grantBtn.className = 'settings-secondary'
    grantBtn.textContent = t(userSettings.language, 'healthCheck.action.grant')
    grantBtn.addEventListener('click', () => {
      void requestPlatformsAndApply([result.platform], {
        onGranted: () => runHealthCheck(),
      })
    })
    actions.appendChild(grantBtn)
  }
  if (isAutoFixable(result)) {
    const reloadBtn = document.createElement('button')
    reloadBtn.type = 'button'
    reloadBtn.className = 'settings-secondary'
    reloadBtn.textContent = t(userSettings.language, 'healthCheck.action.reload')
    reloadBtn.addEventListener('click', () => void fixPlatformFrame(result.platform))
    actions.appendChild(reloadBtn)
  }
  if (result.login.status === 'fail') {
    const loginBtn = document.createElement('button')
    loginBtn.type = 'button'
    loginBtn.className = 'settings-secondary'
    loginBtn.textContent = t(userSettings.language, 'healthCheck.action.login')
    loginBtn.addEventListener('click', () => window.open(platformUrl(result.platform), '_blank', 'noopener'))
    actions.appendChild(loginBtn)
  }
  if (actions.childElementCount > 0) row.appendChild(actions)

  return row
}

function renderHealthCheckResults(results: PlatformHealthCheckResult[]) {
  healthCheckList.replaceChildren()
  for (const result of results) healthCheckList.appendChild(buildHealthCheckRow(result))
  healthCheckEmpty.hidden = results.length > 0 || activePlatforms().length > 0
  btnHealthCheckFixAll.hidden = !results.some(isAutoFixable)
}

async function fixPlatformFrame(platform: AIPlatform) {
  if (!isPlatformAuthorized(platform)) return
  platformCommunication.reloadFrame(platform)
  await platformCommunication.prepare(platform)
  await runHealthCheck()
}

async function runHealthCheck() {
  if (healthCheckRunning) return
  const platforms = activePlatforms()
  if (platforms.length === 0) {
    lastHealthCheckResults = []
    renderHealthCheckResults(lastHealthCheckResults)
    return
  }
  healthCheckRunning = true
  btnHealthCheckRun.disabled = true
  btnHealthCheckRun.textContent = t(userSettings.language, 'settings.healthCheckRunning')
  try {
    await syncPlatformPermissionsCache()
    lastHealthCheckResults = await checkAllPlatformsHealth(platforms, {
      communication: platformCommunication,
      hasPermission: (platform) => hasPlatformPermission(platform),
    })
    renderHealthCheckResults(lastHealthCheckResults)
  } finally {
    healthCheckRunning = false
    btnHealthCheckRun.disabled = false
    btnHealthCheckRun.textContent = t(userSettings.language, 'settings.healthCheckRun')
  }
}

async function fixAllAutoFixable() {
  if (healthCheckFixing) return
  const fixable = lastHealthCheckResults.filter(
    (result) => isAutoFixable(result) && isPlatformAuthorized(result.platform),
  )
  if (fixable.length === 0) {
    showToast(t(userSettings.language, 'healthCheck.noneFixable'), 'info')
    return
  }
  healthCheckFixing = true
  btnHealthCheckFixAll.disabled = true
  btnHealthCheckFixAll.textContent = t(userSettings.language, 'settings.healthCheckFixing')
  try {
    for (const result of fixable) platformCommunication.reloadFrame(result.platform)
    await Promise.all(fixable.map((result) => platformCommunication.prepare(result.platform)))
    showToast(uiText('healthCheck.fixedCount', { count: fixable.length }), 'success', 2400)
    await runHealthCheck()
  } finally {
    healthCheckFixing = false
    btnHealthCheckFixAll.disabled = false
    btnHealthCheckFixAll.textContent = t(userSettings.language, 'settings.healthCheckFixAll')
  }
}

function reportHealthCheckFailure(error: unknown) {
  console.error('[AIChatRoom chat] health check action failed', error)
  showToast(t(userSettings.language, 'healthCheck.actionFailed'), 'err')
}

function openSettings(initialTab?: string) {
  if (settingsOverlay.hidden) {
    renderSettingsForm()
    renderSitePermissionBadges()
    settingsOverlay.hidden = false
    void syncPlatformPermissionsCache()
    void loadDiagnosticSummary()
  }
  if (initialTab) selectSettingsTab(initialTab)
}

function closeSettings() {
  settingsOverlay.hidden = true
  clearDiagnosticsWhenDisabled = false
  clearPreparedDiagnosticExport()
}

function selectSettingsTab(tab: string) {
  applySettingsTabSelection(document, tab, {
    saveButton: btnSettingsSave,
    settingsMain,
    onChangelogSelected: () => renderChangelog(),
    onDiagnosticsSelected: () => {
      void loadDiagnosticSummary()
    },
  })
}

let checkingUpdate = false

function showVersionCheckDialog(result: Extract<VersionCheckResult, { status: 'update-available' }>) {
  versionCheckSummary.textContent = formatUiText(userSettings.language, 'versionCheck.newVersion', { version: result.latestVersion })
  versionCheckChangelog.innerHTML = result.changelog
  versionCheckOverlay.hidden = false
  btnVersionCheckGithub.focus()
}

function closeVersionCheckDialog() {
  versionCheckOverlay.hidden = true
  versionCheckChangelog.innerHTML = ''
}

async function checkForUpdate() {
  if (checkingUpdate) return
  checkingUpdate = true
  btnCheckUpdate.disabled = true
  btnCheckUpdate.classList.add('spinning')
  settingsUpdateResult.hidden = false
  settingsUpdateResult.className = 'settings-update-result'
  settingsUpdateResult.textContent = t(userSettings.language, 'versionCheck.checking')
  try {
    const result = await fetchLatestRelease(chrome.runtime.getManifest().version, fetch)
    if (result.status === 'update-available') {
      showVersionCheckDialog(result)
      settingsUpdateResult.textContent = ''
      settingsUpdateResult.hidden = true
    } else if (result.status === 'up-to-date') {
      settingsUpdateResult.classList.add('ok')
      settingsUpdateResult.textContent = t(userSettings.language, 'versionCheck.upToDate')
    } else {
      settingsUpdateResult.classList.add('fail')
      settingsUpdateResult.textContent = t(userSettings.language, 'versionCheck.failed')
    }
  } finally {
    checkingUpdate = false
    btnCheckUpdate.disabled = false
    btnCheckUpdate.classList.remove('spinning')
  }
}

function toggleInputExpanded() {
  const expanded = composer.classList.toggle('expanded')
  btnExpandInput.dataset.state = expanded ? 'expanded' : 'collapsed'
  btnExpandInput.setAttribute('aria-label', t(userSettings.language, expanded ? 'toolbar.collapseInput' : 'toolbar.expandInput'))
  if (expanded) {
    // 展开模式的高度完全交给 CSS(.composer.expanded #input)决定,清掉自动增高留下的内联高度;
    // 展开态自己在 CSS 里就有阴影,不需要 grown 这个类了。
    inputEl.style.height = ''
    composerTextboxSlot.classList.remove('grown')
  } else {
    resizeComposerInput()
  }
  inputEl.focus()
}

// 内容变多时输入框自动长高(封顶到 CSS max-height,超出后走原生滚动)；
// 手动展开模式(composer.expanded)有自己的固定高度,不需要这条自动增高逻辑。
// #composer-textbox-slot 的固定占位高度必须跟 #composer-textbox 单行态的真实高度一致
// (文字行 + 图标行 + 间距 + padding),这几个数字分散在好几条 CSS 规则里,与其在这里
// 手抄一遍容易抄错,不如量一次浏览器实际渲染出来的高度直接使用。
function syncComposerTextboxSlotHeight() {
  const previousHeight = inputEl.style.height
  inputEl.style.height = ''
  composerTextboxSlot.style.height = `${composerTextbox.offsetHeight}px`
  inputEl.style.height = previousHeight
}

function resizeComposerInput() {
  resizeComposerTextarea(inputEl, composerTextboxSlot, composer.classList.contains('expanded'))
}

async function initializeSettings() {
  try {
    applyUserSettings(await loadUserSettings())
  } catch (e) {
    console.error('[AIChatRoom chat] load settings failed', e)
    applyUserSettings(DEFAULT_USER_SETTINGS)
  }
  if (userSettings.diagnosticNoticeVersionSeen < DIAGNOSTIC_NOTICE_VERSION) {
    showToast(t(userSettings.language, 'diagnostic.firstNotice'), 'info', 7000)
    try {
      userSettings = await saveUserSettings({ diagnosticNoticeVersionSeen: DIAGNOSTIC_NOTICE_VERSION })
    } catch (error) {
      console.error('[AIChatRoom chat] save diagnostic notice failed', error)
    }
  }
}

function onSaveSettings() {
  const enabledPlatforms = Object.fromEntries(
    allPlatforms().map((platform) => [platform, false]),
  ) as Record<AIPlatform, boolean>
  for (const input of settingPlatformInputs()) {
    enabledPlatforms[input.dataset.platform as AIPlatform] = input.checked
  }

  const selectedPlatforms = selectedSettingsPlatforms()
  if (selectedPlatforms.length < MIN_ACTIVE_PLATFORMS) {
    showToast(uiText('panelMenu.minActive', { count: MIN_ACTIVE_PLATFORMS }), 'warn')
    renderSettingsForm()
    return
  }
  if (selectedPlatforms.length > MAX_ACTIVE_PLATFORMS) {
    showToast(uiText('panelMenu.maxActive', { count: MAX_ACTIVE_PLATFORMS }), 'warn')
    renderSettingsForm()
    return
  }

  const unauthorizedSelected = selectedPlatforms.filter((platform) => !isPlatformAuthorized(platform))
  if (unauthorizedSelected.length > 0) {
    // 必须在点击同步栈内直接触发权限申请，避免前置 await 丢失 user gesture。
    void requestPlatformsAndApply(unauthorizedSelected, {
      refreshPanels: false,
      onGranted: () => commitSaveSettings(enabledPlatforms),
    })
    return
  }
  void commitSaveSettings(enabledPlatforms)
}

async function commitSaveSettings(enabledPlatforms: Record<AIPlatform, boolean>) {
  syncCurrentPromptDraft()
  const next: UserSettings = {
    enabledPlatforms,
    platformOrder: userSettings.platformOrder,
    language: settingLanguage.value as UserLanguage,
    captureDebug: settingCaptureDebug.checked,
    diagnosticEnabled: settingDiagnosticEnabled.checked,
    diagnosticNoticeVersionSeen: userSettings.diagnosticNoticeVersionSeen,
    promptOptimizationEnabled: settingPromptOptimizationEnabled.checked,
    nativeComposerVisible: settingNativeComposerVisible?.checked ?? userSettings.nativeComposerVisible,
    layoutPresets: userSettings.layoutPresets,
    multiGridMemoryHintDismissed: userSettings.multiGridMemoryHintDismissed,
    promptTemplates: promptTemplateDrafts,
    promptTemplateCustomizations: promptTemplateCustomizationDrafts,
  }

  btnSettingsSave.disabled = true
  try {
    const saved = await saveUserSettings(next)
    applyUserSettings(saved)
    if (!saved.diagnosticEnabled && clearDiagnosticsWhenDisabled) {
      try {
        const cleared = await sendToSw<{ ok?: boolean }>({ type: 'diagnostic:clear' })
        if (!cleared?.ok) throw new Error('diagnostic clear failed')
      } catch (error) {
        reportDiagnosticUiFailure(error)
      }
      clearDiagnosticsWhenDisabled = false
    }
    closeSettings()
    await refreshAllStatuses()
    showToast(t(userSettings.language, 'settings.saveSuccess'), 'success', 1600)
  } catch (e) {
    console.error('[AIChatRoom chat] save settings failed', e)
    showToast(t(userSettings.language, 'settings.saveFailed'), 'err')
  } finally {
    btnSettingsSave.disabled = false
  }
}

// ---------- 附件处理 ----------
async function acceptFile(file: File) {
  // 清理旧的 object URL
  if (pendingImageObjectUrl) {
    URL.revokeObjectURL(pendingImageObjectUrl)
    pendingImageObjectUrl = null
  }

  const result = await prepareAttachmentForUi(file)
  if (!result.ok) {
    showToast(result.message, 'err', result.toastDuration)
    return
  }

  pendingAttachment = result.attachment

  if (result.attachment.classification.kind === 'image') {
    pendingImageObjectUrl = URL.createObjectURL(file)
    previewImg.src = pendingImageObjectUrl
    previewImg.hidden = false
  } else {
    previewImg.src = ''
    previewImg.hidden = true
  }

  imageMeta.textContent = `${file.name || 'file'} · ${(file.size / 1024).toFixed(0)}KB`
  imagePreview.hidden = false
  updateComposerToolbarVisibility()
  updateSendButtonState()
  btnImage.classList.add('has-image')
  btnImage.setAttribute('aria-label', uiText('attachment.attachedTitle', { name: file.name || 'file' }))
  showToast(
    result.attachment.classification.handling === 'inline-text'
      ? t(userSettings.language, 'attachment.textAttached')
      : t(userSettings.language, 'attachment.fileAttached'),
    'success',
    1500,
  )
}

function clearAttachment() {
  if (pendingImageObjectUrl) {
    URL.revokeObjectURL(pendingImageObjectUrl)
    pendingImageObjectUrl = null
  }
  pendingAttachment = null
  previewImg.src = ''
  previewImg.hidden = false
  imageMeta.textContent = ''
  attachmentWarning.textContent = ''
  attachmentWarning.hidden = true
  imagePreview.hidden = true
  updateComposerToolbarVisibility()
  updateSendButtonState()
  btnImage.classList.remove('has-image')
  btnImage.setAttribute('aria-label', t(userSettings.language, 'toolbar.attachTitle'))
  if (fileInput) fileInput.value = ''
}


// ---------- 启动 ----------
async function ensureEmbedRulesEnabled(): Promise<void> {
  const result = await sendToSw<{ ok?: boolean; error?: string }>({ type: 'enable-embed-rules' })
  if (!result?.ok) throw new Error(result?.error ?? '启用 iframe 嵌入规则失败')
}

async function bootstrap() {
  await syncPlatformPermissionsCache()
  try {
    await ensureEmbedRulesEnabled()
    console.log('[AIChatRoom chat] embed rules enabled')
  } catch (e) {
    console.error('[AIChatRoom chat] enable-embed-rules failed', e)
  }
  await refreshAllStatuses()
}

async function runSinglePlatformRefresh(p: AIPlatform): Promise<boolean> {
  if (!getPlatformCapabilities(p).supportsEmbed) {
    platformCommunication.markNotReady(p)
    setStatus(p, 'warn', t(userSettings.language, 'panel.status.pending'))
    const iframe = panelIframe(p)
    iframe.src = 'about:blank'
    return false
  }
  if (!isPlatformAuthorized(p)) {
    platformCommunication.markNotReady(p)
    const iframe = panelIframe(p)
    iframe.src = 'about:blank'
    renderPanelAuthOverlay(p)
    setStatus(p, 'warn', t(userSettings.language, 'panel.status.unauthorized'))
    return false
  }
  renderPanelAuthOverlay(p)
  setStatus(p, 'warn', t(userSettings.language, 'panel.status.checking'))
  const iframe = panelIframe(p)
  if (iframe.src === 'about:blank' || !iframe.src) {
    iframe.src = platformUrl(p)
  }
  let prepared = false
  try {
    prepared = await platformCommunication.prepare(p)
  } catch (e) {
    console.error(`[AIChatRoom chat] failed to recover ${p} iframe`, e)
  }
  if (prepared) {
    const capabilities = getPlatformCapabilities(p)
    if (capabilities.supportsText) {
      setStatus(p, 'ok', t(userSettings.language, 'panel.status.opened'))
      return true
    }
    const state = await platformCommunication.readConversationState(p, 1000)
    if (state.status === 'error') {
      setStatus(p, 'warn', state.errorMessage ?? t(userSettings.language, 'panel.status.needCheck'))
      return false
    }
    setStatus(p, 'ok', t(userSettings.language, 'panel.status.opened'))
    return true
  }
  if (platformCommunication.routeFor(p) === 'official-tab') {
    const state = await platformCommunication.readConversationState(p, 1200)
    if (state.status === 'error') {
      setStatus(p, 'warn', state.errorMessage ?? t(userSettings.language, 'panel.status.needCheck'))
      return false
    }
    setStatus(p, 'ok', t(userSettings.language, 'panel.status.opened'))
    return true
  }
  setStatus(p, 'err', t(userSettings.language, 'panel.status.timeout'), true)
  return false
}

const staggeredPlatformLoader = createStaggeredPlatformLoader({
  isCold: (platform) => {
    if (!getPlatformCapabilities(platform).supportsEmbed) return false
    if (!isPlatformAuthorized(platform)) return false
    const src = panelIframe(platform).src
    return !src || src === 'about:blank'
  },
  canLoad: (platform) => !!userSettings.enabledPlatforms[platform],
  loadOne: async (platform) => {
    const ok = await runSinglePlatformRefresh(platform)
    lastRefreshResult.set(platform, ok)
  },
})

async function refreshSinglePlatformStatus(p: AIPlatform): Promise<boolean> {
  await staggeredPlatformLoader.loadOne(p)
  return lastRefreshResult.get(p) === true
}

async function reconnectSinglePlatform(p: AIPlatform): Promise<void> {
  if (!getPlatformCapabilities(p).supportsEmbed) return
  if (!isPlatformAuthorized(p)) {
    platformCommunication.markNotReady(p)
    panelIframe(p).src = 'about:blank'
    lastRefreshResult.set(p, false)
    renderPanelAuthOverlay(p)
    setStatus(p, 'warn', t(userSettings.language, 'panel.status.unauthorized'))
    return
  }
  setStatus(p, 'warn', t(userSettings.language, 'panel.status.checking'))
  platformCommunication.reloadFrame(p)
  await refreshSinglePlatformStatus(p)
}

async function refreshAllStatuses(): Promise<{ ok: number; total: number }> {
  const platforms = activePlatforms()
  await staggeredPlatformLoader.loadAll(platforms)
  const okCount = platforms.filter((platform) => lastRefreshResult.get(platform) === true).length
  return {
    ok: okCount,
    total: platforms.length,
  }
}

let reconnectingAllStatuses = false

/**
 * "重新连接"按钮的入口：refreshAllStatuses 本身只更新面板头部的状态点，
 * 但那块区域这时被设置弹窗挡住看不见——点了按钮却像没反应。
 * 这里补一层禁用态 + toast，给用户一个看得见的结果。
 */
async function runReconnectAllStatuses() {
  if (reconnectingAllStatuses) return
  reconnectingAllStatuses = true
  btnRefresh.disabled = true
  try {
    const { ok, total } = await refreshAllStatuses()
    if (total === 0) {
      showToast(t(userSettings.language, 'settings.reconnectNone'), 'info')
    } else if (ok === total) {
      showToast(uiText('settings.reconnectDone', { total }), 'success', 2400)
    } else {
      showToast(uiText('settings.reconnectPartial', { ok, total }), 'warn', 3200)
    }
  } finally {
    reconnectingAllStatuses = false
    btnRefresh.disabled = false
  }
}

// ---------- 发送 ----------
function resolveComposerTargets(text: string): AIPlatform[] {
  if (atSelected.size > 0) {
    return platformsWithCapability('supportsText', [...atSelected])
  }
  const textPlatforms = platformsWithCapability('supportsText')
  const validKeys = new Set(textPlatforms)
  const mentioned = parseAtMentions(text, validKeys)
  return mentioned.length > 0 ? mentioned : textPlatforms
}

async function onSend() {
  // 发出去这一刻等于隐式确认了改写结果：把优化协调器收回 idle，
  // 按钮恢复成"优化"图标，不然发完之后还会一直停在"恢复原文"态。
  if (promptOptimizationCoordinator.getState().phase.kind === 'previewing') {
    promptOptimizationCoordinator.confirm(inputEl.value)
  }
  // @ 目标解析是页面纯界面动作；门禁、空内容拦截的顺序与分支
  // 全部由协调器按原页面顺序判断，页面只把拒绝原因翻译成既有提示。
  const rawTargets = resolveComposerTargets(inputEl.value.trim())
  const hasComposerContent = inputEl.value.trim().length > 0 || !!pendingAttachment
  const authorizedTargets = rawTargets.filter((platform) => isPlatformAuthorized(platform))
  const unauthorizedTargets = rawTargets.filter((platform) => !isPlatformAuthorized(platform))
  if (hasComposerContent && rawTargets.length > 0 && authorizedTargets.length === 0) {
    showToast(
      uiText('permission.toast.sendBlockedAll', { labels: formatPlatformLabels(unauthorizedTargets) }),
      'warn',
      5000,
    )
    return
  }
  if (hasComposerContent && unauthorizedTargets.length > 0) {
    showToast(
      uiText('permission.toast.sendSkippedPartial', { labels: formatPlatformLabels(unauthorizedTargets) }),
      'warn',
      4000,
    )
  }
  const outcome = await questionSendCoordinator.submitFromComposer({
    // 传入输入框原值：入队路径逐字保存，立即发送路径由协调器内部 trim 后投递。
    text: inputEl.value,
    targets: authorizedTargets,
    attachment: pendingAttachment,
  })
  if (outcome.kind !== 'rejected') return
  if (outcome.reason === 'summary-running') {
    showToast(t(userSettings.language, 'summary.running'), 'warn', 4000)
  } else if (outcome.reason && outcome.reason.startsWith('queue-paused:')) {
    showToast(
      t(userSettings.language, `queue.paused.${outcome.reason.slice('queue-paused:'.length)}`),
      'warn',
      5000,
    )
  } else if (outcome.reason === 'empty-composer') {
    showToast(t(userSettings.language, 'send.needTextOrAttachment'), 'warn')
  } else if (outcome.reason === 'no-text-targets') {
    showToast(t(userSettings.language, 'send.noTextTarget'), 'warn')
  }
}

bindPendingQuestionPageLifecycle(pendingQuestionQueue, window)
window.addEventListener('beforeunload', () => {
  disposePanelGridResizeObserver()
  staggeredPlatformLoader.dispose()
  floatingTooltip.dispose()
  questionSendCoordinator.dispose()
})

function stopWaiting() {
  if (!questionSendCoordinator.stopWaiting()) return
  renderQueue()
  showToast(t(userSettings.language, 'queue.paused.user-stopped'), 'warn', 5000)
}

// 历史保存失败后，用户主动「重试保存」：再写一次本机会话；成功则恢复列表，失败保留暂停并提示。
async function retryHistorySave() {
  const session = pendingHistoryUnsavedSession
  if (!session) return
  try {
    await updateSession(session)
    pendingHistoryUnsavedSession = null
    const transition = pendingQuestionQueue.resume(Date.now())
    renderQueue()
    if (transition.kind === 'dispatch') {
      void dispatchPendingQuestion(pendingQuestionQueue, transition.next, () =>
        questionSendCoordinator.dispatchQueued(transition.next),
      ).catch((error) => {
        resetSendLockUi()
        renderQueue()
        console.error('[AIChatRoom chat] queued question failed to start on history retry', error)
      })
    }
    showToast(t(userSettings.language, 'queue.historySaved'), 'success', 3000)
  } catch (error) {
    console.error('[AIChatRoom chat] retry history save failed', error)
    showToast(t(userSettings.language, 'queue.historySaveRetryFailed'), 'err', 4000)
  }
}

// 历史保存失败后，用户主动「继续(不保存)」：明确丢弃本机历史的保存，恢复列表继续发送下一条。
function continueWithoutSave() {
  pendingHistoryUnsavedSession = null
  const transition = pendingQuestionQueue.resume(Date.now())
  renderQueue()
  if (transition.kind === 'dispatch') {
    void dispatchPendingQuestion(pendingQuestionQueue, transition.next, () =>
      questionSendCoordinator.dispatchQueued(transition.next),
    ).catch((error) => {
      resetSendLockUi()
      renderQueue()
      console.error('[AIChatRoom chat] queued question failed to start on continue without save', error)
    })
  }
}

// ---------- @ 弹层 / Chips ----------
function getAllPanelMetas(): AIPlatformMeta[] {
  return platformsWithCapability('supportsText')
    .map((k) => getPlatformMeta(k))
    .filter((m): m is AIPlatformMeta => !!m)
}

function renderChips() {
  if (atSelected.size === 0) {
    atChipsEl.hidden = true
    atChipsEl.innerHTML = ''
    updateComposerToolbarVisibility()
    return
  }
  atChipsEl.hidden = false
  updateComposerToolbarVisibility()
  atChipsEl.innerHTML = ''
  for (const p of atSelected) {
    const meta = getPlatformMeta(p)
    if (!meta) continue
    const chip = document.createElement('span')
    chip.className = 'at-chip'
    chip.dataset.platform = p
    const icon = document.createElement('span')
    icon.className = 'at-chip-icon'
    icon.textContent = meta.icon
    const label = document.createElement('span')
    label.textContent = `@${platformLabel(p)}`
    const remove = document.createElement('span')
    remove.className = 'at-chip-remove'
    remove.title = t(userSettings.language, 'at.remove')
    remove.textContent = '×'
    chip.append(icon, label, remove)
    remove.addEventListener('click', (ev) => {
      ev.stopPropagation()
      atSelected.delete(p)
      renderChips()
    })
    atChipsEl.appendChild(chip)
  }
}

function openAtPopup() {
  atPopupOpen = true
  atPopupEl.hidden = false
  // 先渲染出来(让浏览器算好 offsetHeight),再读真实高度定位
  atPopupEl.style.position = 'fixed'
  atPopupEl.style.left = '-9999px'  // 先放屏外,避免闪一下
  atPopupEl.style.zIndex = '9999'
  // 同步读真实尺寸(此时 hidden=false,DOM 已布局)
  // renderAtPopup 会在 openAtPopup 之后被调用,所以这里读到的还是旧的或 0。
  // 改:在 renderAtPopup 末尾做定位。
}

function closeAtPopup() {
  atPopupOpen = false
  atPopupEl.hidden = true
  atPopupAnchor = null
  atPopupCandidates = []
  atPopupIndex = 0
}

function renderAtPopup() {
  atPopupEl.innerHTML = ''
  if (atPopupCandidates.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'at-popup-empty'
    empty.textContent = t(userSettings.language, 'at.empty')
    atPopupEl.appendChild(empty)
    return
  }
  atPopupCandidates.forEach((meta, idx) => {
    const item = document.createElement('div')
    item.className = 'at-popup-item' + (idx === atPopupIndex ? ' active' : '')
    item.dataset.platform = meta.key
    const key = shortcutKey(idx)
    item.innerHTML =
      `<span class="at-popup-key">${key ?? ' '}</span>` +
      `<span class="at-popup-icon">${meta.icon}</span>` +
      `<span class="at-popup-label">${platformLabel(meta.key)}</span>`
    item.addEventListener('mouseenter', () => {
      atPopupIndex = idx
      updateAtPopupActive()
    })
    item.addEventListener('click', (ev) => {
      ev.preventDefault()
      selectAtCandidate(meta.key)
    })
    atPopupEl.appendChild(item)
  })
  const hint = document.createElement('div')
  hint.className = 'at-popup-hint'
  hint.textContent = t(userSettings.language, 'at.hint')
  atPopupEl.appendChild(hint)
  // 渲染完后再做定位(用真实高度)
  positionAtPopup()
}

/**
 * 弹层定位:贴 textarea,下方放不下就翻到上方;用真实 offsetHeight 决定
 */
function positionAtPopup() {
  const rect = composerTextbox.getBoundingClientRect()
  const margin = 4
  const popupHeight = atPopupEl.offsetHeight || 100  // 兜底,防 0
  const belowTop = rect.bottom + margin
  const wouldOverflow = belowTop + popupHeight > window.innerHeight
  atPopupEl.style.left = `${Math.round(rect.left)}px`
  if (wouldOverflow) {
    atPopupEl.style.top = `${Math.round(rect.top - popupHeight - margin)}px`
  } else {
    atPopupEl.style.top = `${Math.round(belowTop)}px`
  }
  atPopupEl.onmousedown = (e) => e.preventDefault()
  console.log('[AIChatRoom @] positionAtPopup', {
    rectTop: rect.top, rectBottom: rect.bottom,
    popupHeight, wouldOverflow,
    popupTop: atPopupEl.style.top, innerHeight: window.innerHeight,
  })
}

function updateAtPopupActive() {
  const items = atPopupEl.querySelectorAll<HTMLDivElement>('.at-popup-item')
  items.forEach((el, i) => {
    if (i === atPopupIndex) el.classList.add('active')
    else el.classList.remove('active')
  })
}

function moveAtPopup(delta: number) {
  if (atPopupCandidates.length === 0) return
  atPopupIndex = (atPopupIndex + delta + atPopupCandidates.length) % atPopupCandidates.length
  updateAtPopupActive()
}

function selectAtCandidate(platform: AIPlatform) {
  atSelected.add(platform)
  renderChips()
  // 删掉 textarea 里的 @ + 输入片段,光标回到 anchor 起点
  if (atPopupAnchor) {
    const before = inputEl.value.slice(0, atPopupAnchor.start)
    const after = inputEl.value.slice(atPopupAnchor.start + atPopupAnchor.length)
    inputEl.value = before + after
    const caret = atPopupAnchor.start
    inputEl.setSelectionRange(caret, caret)
    resizeComposerInput()
  }
  closeAtPopup()
  inputEl.focus()
}

function onAtInput() {
  const caret = inputEl.selectionStart ?? 0
  const before = inputEl.value.slice(0, caret)
  const state = detectAtInput(before)
  if (!state) {
    if (atPopupOpen) closeAtPopup()
    return
  }
  // 候选:所有 panel 中、未被选中的
  const all = getAllPanelMetas().filter((m) => !atSelected.has(m.key as AIPlatform))
  atPopupCandidates = filterCandidates(all, state.prefix)
  atPopupIndex = 0
  atPopupAnchor = { start: state.startIndex, length: caret - state.startIndex }
  if (!atPopupOpen) openAtPopup()
  renderAtPopup()
}

function onAtKeydown(e: KeyboardEvent) {
  if (atPopupOpen) {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeAtPopup()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      moveAtPopup(1)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      moveAtPopup(-1)
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      const c = atPopupCandidates[atPopupIndex]
      if (c) selectAtCandidate(c.key as AIPlatform)
      return
    }
    // 数字键 1-9 / 0 快捷选
    if (/^[0-9]$/.test(e.key)) {
      const idx = e.key === '0' ? 9 : parseInt(e.key, 10) - 1
      if (idx >= 0 && idx < atPopupCandidates.length) {
        e.preventDefault()
        const c = atPopupCandidates[idx]
        if (c) selectAtCandidate(c.key as AIPlatform)
      }
      return
    }
  }
}

// ---------- 转发(Transfer) ----------
const MAX_TRANSFER_LENGTH = 50_000

/**
 * 转发流程:点 panel A 的 .panel-transfer
 *   1) 候选 = 支持文本输入的平台.filter(p => p !== sourceKey)
 *   2) 弹出回答选择器,默认选中最新回答
 *   3) 用户可多选历史回答,再选择目标 AI 发送
 */
async function onTransfer(sourceKey: AIPlatform) {
  if (!getPlatformCapabilities(sourceKey).supportsLastResponse) {
    showToast(uiText('transfer.unsupportedSource', { sourceLabel: platformLabel(sourceKey) }), 'warn')
    return
  }

  const candidates = platformsWithCapability('supportsText').filter((p) => p !== sourceKey)
  if (candidates.length === 0) {
    showToast(uiText('transfer.noTarget'), 'warn')
    return
  }
  await openTransferDialog(sourceKey, candidates)
}

async function getCurrentTransferResponse(sourceKey: AIPlatform): Promise<string> {
  const state = await platformCommunication.readConversationState(sourceKey, 2000)
  if (!['idle', 'finished', 'error'].includes(state.status)) {
    showToast(uiText('transfer.sourceBusy', { status: state.status }), 'warn', 4000)
    return ''
  }
  return state.lastResponse?.trim()
    || (await platformCommunication.readLastResponse(sourceKey, 3000)).text
}

function renderTransferTargets(sourceKey: AIPlatform, candidates: AIPlatform[]) {
  transferTargetList.innerHTML = ''
  candidates.forEach((platform, index) => {
    const meta = getPlatformMeta(platform)
    const item = document.createElement('label')
    item.className = 'transfer-target-item'

    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.name = 'transfer-target'
    checkbox.value = platform
    checkbox.checked = index === 0

    const text = document.createElement('span')
    text.textContent = platformLabel(platform)

    item.append(checkbox, text)
    transferTargetList.appendChild(item)
  })
}

function selectedTransferTargets(): AIPlatform[] {
  return [...transferTargetList.querySelectorAll<HTMLInputElement>('input[name="transfer-target"]:checked')]
    .map((input) => input.value as AIPlatform)
}

function formatTransferTargetLabels(targets: AIPlatform[]): string {
  return targets
    .map((target) => platformLabel(target))
    .join(userSettings.language === 'zh-CN' ? '、' : ', ')
}

async function executeTransferToTargets(sourceKey: AIPlatform, targetKeys: AIPlatform[], selectedContent: string) {
  for (const targetKey of targetKeys) {
    await executeTransfer(sourceKey, targetKey, selectedContent)
  }
}

async function openTransferDialog(sourceKey: AIPlatform, candidates: AIPlatform[]) {
  transferSourcePlatform = sourceKey
  const sourceLabel = platformLabel(sourceKey)
  transferTitle.textContent = uiText('transfer.dialogTitle', { sourceLabel })
  transferOverlay.hidden = false
  transferList.innerHTML = ''
  const loading = document.createElement('div')
  loading.className = 'history-empty'
  loading.textContent = uiText('transfer.loading')
  transferList.appendChild(loading)
  transferPreview.innerHTML = ''
  transferSelected.textContent = uiText('transfer.selectedCount', { count: 0 })
  btnTransferSend.disabled = true
  renderTransferTargets(sourceKey, candidates)

  const [currentResponse, sessions] = await Promise.all([
    getCurrentTransferResponse(sourceKey),
    loadSessions(),
  ])

  if (transferSourcePlatform !== sourceKey || transferOverlay.hidden) return
  transferSourceOptions = buildTransferSourceOptions(
    sourceKey,
    sessions.sort((a, b) => b.createdAt - a.createdAt),
    { currentResponse },
  )
  renderTransferSourceList()
}

function closeTransferDialog() {
  transferOverlay.hidden = true
  transferSourcePlatform = null
  transferSourceOptions = []
  transferList.innerHTML = ''
  transferPreview.innerHTML = ''
}

function selectedTransferSourceOptions(): TransferSourceOption[] {
  return transferSourceOptions.filter((option) => option.selected)
}

function renderTransferSourceList() {
  transferList.innerHTML = ''
  if (transferSourceOptions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'history-empty'
    empty.textContent = uiText('transfer.empty')
    transferList.appendChild(empty)
    updateTransferSelectedCount()
    return
  }

  for (const option of transferSourceOptions) {
    const item = document.createElement('label')
    item.className = 'summary-item'

    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.value = option.id
    checkbox.checked = option.selected

    const content = document.createElement('span')
    const title = document.createElement('span')
    title.className = 'summary-item-title'
    title.textContent = option.source === 'current' ? uiText('transfer.currentResponse') : compactText(option.prompt)
    const meta = document.createElement('span')
    meta.className = 'summary-item-meta'
    meta.textContent = `${formatTime(option.createdAt)} · ${option.source === 'current' ? uiText('transfer.currentPage') : uiText('transfer.historyRecord')}`
    const preview = document.createElement('span')
    preview.className = 'summary-item-targets'
    preview.textContent = compactText(option.text, 72)

    content.append(title, meta, preview)
    item.append(checkbox, content)
    checkbox.addEventListener('change', () => {
      option.selected = checkbox.checked
      updateTransferSelectedCount()
    })
    transferList.appendChild(item)
  }
  updateTransferSelectedCount()
}

function updateTransferSelectedCount() {
  const count = selectedTransferSourceOptions().length
  transferSelected.textContent = uiText('transfer.selectedCount', { count })
  btnTransferSend.disabled = count === 0 || !transferSourcePlatform || selectedTransferTargets().length === 0
  renderTransferPreview()
}

function renderTransferPreview() {
  transferPreview.innerHTML = ''
  const sourceKey = transferSourcePlatform
  const sourceLabel = sourceKey ? platformLabel(sourceKey) : t(userSettings.language, 'transfer.title')
  const selected = selectedTransferSourceOptions()
  if (selected.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'summary-preview-empty'
    empty.textContent = uiText('transfer.previewEmpty')
    transferPreview.appendChild(empty)
    return
  }

  const card = document.createElement('article')
  card.className = 'summary-preview-card'
  const header = document.createElement('header')
  header.className = 'summary-preview-card-header'
  const title = document.createElement('h4')
  title.className = 'summary-preview-title'
  title.textContent = uiText('transfer.previewSummary', { sourceLabel, count: selected.length })
  const meta = document.createElement('div')
  meta.className = 'summary-preview-meta'
  const targets = selectedTransferTargets()
  meta.textContent = targets.length > 0
    ? uiText('transfer.sendTo', { targets: formatTransferTargetLabels(targets) })
    : uiText('transfer.chooseTargets')
  header.append(title, meta)
  card.appendChild(header)
  appendSummaryPreviewSection(card, uiText('transfer.contentSection'), buildTransferContent(selected, sourceLabel))
  transferPreview.appendChild(card)
}

async function onSendTransferSelection() {
  if (!transferSourcePlatform) return
  const targets = selectedTransferTargets()
  const selected = selectedTransferSourceOptions()
  if (targets.length === 0 || selected.length === 0) {
    showToast(uiText('transfer.needSelection'), 'warn')
    return
  }
  const sourceLabel = platformLabel(transferSourcePlatform)
  const content = buildTransferContent(selected, sourceLabel)
  const source = transferSourcePlatform
  closeTransferDialog()
  await executeTransferToTargets(source, targets, content)
}

async function executeTransfer(sourceKey: AIPlatform, targetKey: AIPlatform, selectedContent?: string) {
  // 找到源 panel header 按钮,设 busy
  const srcBtn = document.querySelector<HTMLButtonElement>(`.panel-transfer[data-platform="${sourceKey}"]`)
  const tgtBtn = document.querySelector<HTMLButtonElement>(`.panel-transfer[data-platform="${targetKey}"]`)
  if (srcBtn) {
    srcBtn.classList.add('busy')
    srcBtn.disabled = true
    srcBtn.setAttribute('aria-label', uiText('transfer.sending'))
  }
  if (tgtBtn) tgtBtn.disabled = true

  try {
    const srcIframe = panelIframe(sourceKey)
    const srcWin = srcIframe.contentWindow
    if (!srcWin && !selectedContent) throw new Error(t(userSettings.language, 'transfer.sourceFrameUnavailable'))

    let content = selectedContent?.trim() ?? ''
    if (!content) {
      if (!srcWin) throw new Error(t(userSettings.language, 'transfer.sourceFrameUnavailable'))
      const srcState = await platformCommunication.readConversationState(sourceKey, 2000)

      if (isSourceBusy(srcState)) {
        showToast(uiText('transfer.sourceBusy', {
          status: srcState.requestTimedOut ? 'unknown' : srcState.status,
        }), 'warn', 4000)
        return
      }

      content = (await platformCommunication.readLastResponse(sourceKey, 3000)).text
    }

    if (!content || !content.trim()) {
      showToast(uiText('transfer.noSourceResponse'), 'warn', 4000)
      return
    }

    // 3. 目标状态轻量预检(50ms 超时,降级)
    const tgtIframe = panelIframe(targetKey)
    const tgtWin = tgtIframe.contentWindow
    if (tgtWin) {
      try {
        const tgtState = await platformCommunication.readConversationState(targetKey, 50)
        if (isTargetBusy(tgtState)) {
          showToast(uiText('transfer.targetBusy', { status: tgtState.status }), 'warn', 4000)
          return
        }
      } catch { /* 预检失败不阻塞 */ }
    }

    // 4. 长文本保护
    const truncateResult = truncateTransferContent(content, MAX_TRANSFER_LENGTH)
    let finalContent = truncateResult.content
    if (truncateResult.truncated) {
      finalContent = `${truncateResult.content}\n\n${uiText('transfer.truncatedSuffix', { length: truncateResult.originalLength })}`
      showToast(uiText('transfer.truncated', { max: MAX_TRANSFER_LENGTH }), 'warn', 4000)
    }

    // 5. 渲染模板
    const fromLabel = platformLabel(sourceKey)
    const prompt = renderTemplate(userSettings.promptTemplates.transfer, { fromLabel, content: finalContent })

    // 6. 发送到目标
    showToast(uiText('transfer.sendingToast', {
      fromLabel,
      targetLabel: platformLabel(targetKey),
    }), 'info', 2000)
    void platformCommunication.writeAndSend(targetKey, { text: prompt })
  } catch (e) {
    console.error('[AIChatRoom chat] transfer failed', e)
    showToast(uiText('transfer.failed', { message: e instanceof Error ? e.message : String(e) }), 'err', 5000)
  } finally {
    if (srcBtn) {
      srcBtn.classList.remove('busy')
      srcBtn.disabled = !getPlatformCapabilities(sourceKey).supportsLastResponse
      srcBtn.setAttribute('aria-label', t(userSettings.language, 'panel.transferTitle'))
    }
    if (tgtBtn) tgtBtn.disabled = !getPlatformCapabilities(targetKey).supportsLastResponse
    closeAtPopup()
  }
}

/** 在启动时给所有 .panel-transfer 按钮绑事件(数量随 N 个 AI 变化) */
function setupTransferButtons() {
  document.querySelectorAll<HTMLButtonElement>('.panel-transfer').forEach((btn) => {
    const p = btn.dataset.platform
    if (!p) return
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      void onTransfer(p as AIPlatform)
    })
  })
}

// ---------- 历史记录 ----------
function compactText(text: string, max = 80): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  if (!oneLine) return t(userSettings.language, 'common.emptyQuestion')
  return oneLine.length > max ? `${oneLine.slice(0, max)}...` : oneLine
}

function responseLabel(response?: SessionResponse): string {
  if (!response) return t(userSettings.language, 'history.status.notSent')
  if (response.status === 'captured') return t(userSettings.language, 'history.status.captured')
  if (response.status === 'uncertain') return t(userSettings.language, 'history.status.uncertain')
  if (response.status === 'failed') return t(userSettings.language, 'history.status.failed')
  return t(userSettings.language, 'history.status.pending')
}

function summarizeSessionTargetsForUi(session: Session): string {
  return session.targetPlatforms
    .map((platform) => `${platformLabel(platform)} ${responseLabel(session.responses[platform])}`)
    .join(' / ')
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString()
}

function renderHistoryList() {
  historyList.innerHTML = ''
  if (historySessions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'history-empty'
    empty.textContent = t(userSettings.language, 'history.empty')
    historyList.appendChild(empty)
    return
  }

  const visibleSessions = filterSessionsByTitle(historySessions, historySearchInput.value)
  if (visibleSessions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'history-empty'
    empty.textContent = t(userSettings.language, 'history.noMatch')
    historyList.appendChild(empty)
    return
  }

  for (const session of visibleSessions) {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = `history-item${session.id === selectedHistoryId ? ' active' : ''}`
    item.dataset.sessionId = session.id

    const title = document.createElement('span')
    title.className = 'history-item-title'
    title.textContent = compactText(session.prompt)

    const meta = document.createElement('span')
    meta.className = 'history-item-meta'
    meta.textContent = formatTime(session.createdAt)

    const targets = document.createElement('span')
    targets.className = 'history-item-targets'
    targets.textContent = summarizeSessionTargetsForUi(session)

    item.append(title, meta, targets)
    item.addEventListener('click', () => {
      selectedHistoryId = session.id
      renderHistoryList()
      renderHistoryDetail(session)
    })
    historyList.appendChild(item)
  }
}

function selectFirstVisibleHistorySession() {
  const visibleSessions = filterSessionsByTitle(historySessions, historySearchInput.value)
  selectedHistoryId = visibleSessions[0]?.id ?? null
  renderHistoryList()
  renderHistoryDetail(visibleSessions[0])
}

const TRASH_ICON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>'

function renderHistoryDetail(session?: Session) {
  currentHistorySessionId = session?.id ?? null
  historyDetail.innerHTML = ''
  if (!session) {
    const empty = document.createElement('div')
    empty.className = 'history-empty'
    empty.textContent = historySessions.length === 0
      ? t(userSettings.language, 'history.empty')
      : t(userSettings.language, 'history.selectOne')
    historyDetail.appendChild(empty)
    return
  }

  const header = document.createElement('div')
  header.className = 'history-detail-header'

  const headingWrap = document.createElement('div')
  const title = document.createElement('h3')
  title.className = 'history-detail-title'
  title.textContent = compactText(session.prompt, 120)
  const meta = document.createElement('div')
  meta.className = 'history-detail-meta'
  meta.textContent = `${formatTime(session.createdAt)} · ${summarizeSessionTargetsForUi(session)}`
  headingWrap.append(title, meta)

  const actions = document.createElement('div')
  actions.className = 'history-actions'
  const copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'history-action'
  copyBtn.textContent = t(userSettings.language, 'common.copyMarkdown')
  copyBtn.addEventListener('click', () => void copySessionMarkdown(session))
  const exportBtn = document.createElement('button')
  exportBtn.type = 'button'
  exportBtn.className = 'history-action'
  exportBtn.textContent = t(userSettings.language, 'common.exportMarkdown')
  exportBtn.addEventListener('click', () => exportSessionMarkdown(session))
  const exportHtmlBtn = document.createElement('button')
  exportHtmlBtn.type = 'button'
  exportHtmlBtn.className = 'history-action'
  exportHtmlBtn.textContent = t(userSettings.language, 'common.exportHtml')
  exportHtmlBtn.addEventListener('click', () => exportSessionHtml(session))
  const deleteBtn = document.createElement('button')
  deleteBtn.type = 'button'
  deleteBtn.className = 'history-action danger icon-only'
  deleteBtn.title = t(userSettings.language, 'common.delete')
  deleteBtn.setAttribute('aria-label', t(userSettings.language, 'common.delete'))
  deleteBtn.innerHTML = TRASH_ICON_SVG
  deleteBtn.addEventListener('click', () => void deleteHistorySession(session.id))
  const actionsPrimaryRow = document.createElement('div')
  actionsPrimaryRow.className = 'history-actions-row'
  actionsPrimaryRow.append(exportHtmlBtn, deleteBtn)
  const actionsSecondaryRow = document.createElement('div')
  actionsSecondaryRow.className = 'history-actions-row'
  actionsSecondaryRow.append(copyBtn, exportBtn)
  actions.append(actionsPrimaryRow, actionsSecondaryRow)
  header.append(headingWrap, actions)
  historyDetail.appendChild(header)

  if (session.summaries.length > 0) {
    appendHistorySection(t(userSettings.language, 'history.summaryInfo'), formatSummaryHistoryInfo(session.summaries[0]))
    const recovery = session.summaries[0].recovery
    if (recovery) appendSummaryRecoveryEntry(session, session.summaries[0])
  }
  appendHistorySection(t(userSettings.language, 'history.userQuestion'), session.prompt || t(userSettings.language, 'common.empty'))
  if (session.sentPrompt && session.sentPrompt !== session.prompt) {
    appendHistorySection(t(userSettings.language, 'history.sentPrompt'), session.sentPrompt)
  }
  if (session.attachments.length > 0) {
    appendAttachmentSection(session.attachments)
  }
  appendHistoryResponseColumns(session)
}

function buildHistorySectionElement(titleText: string, bodyText: string): HTMLElement {
  const section = document.createElement('section')
  section.className = 'history-section'
  const header = document.createElement('div')
  header.className = 'history-section-header'
  const title = document.createElement('h3')
  title.textContent = titleText
  const copyBtn = document.createElement('button')
  copyBtn.type = 'button'
  copyBtn.className = 'history-block-copy'
  copyBtn.title = uiText('history.copyBlockTitle', { title: titleText })
  copyBtn.textContent = t(userSettings.language, 'common.copy')
  copyBtn.addEventListener('click', () => void copyHistoryBlockText(bodyText))
  const body = document.createElement('pre')
  body.className = 'history-block'
  body.textContent = bodyText
  header.append(title, copyBtn)
  section.append(header, body)
  return section
}

function appendHistorySection(titleText: string, bodyText: string) {
  historyDetail.appendChild(buildHistorySectionElement(titleText, bodyText))
}

// 各平台回答横向并排展示，便于直接对比（UI-02）；其余区块（用户问题、附件等）
// 仍走 appendHistorySection 纵向堆叠。
function appendHistoryResponseColumns(session: Session) {
  const wrapper = document.createElement('div')
  wrapper.className = 'history-response-columns'
  for (const platform of session.targetPlatforms) {
    const label = platformLabel(platform)
    const response = session.responses[platform]
    const text = response?.status === 'captured' && response.text.trim()
      ? formatCapturedMarkdownText(normalizeCapturedResponse(platform, response.text))
      : responseLabel(response)
    const column = buildHistorySectionElement(uiText('history.responseTitle', { label }), text)
    column.classList.add('history-response-column')
    wrapper.appendChild(column)
  }
  historyDetail.appendChild(wrapper)
}

async function copyHistoryBlockText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    showToast(t(userSettings.language, 'history.copyBlockSuccess'), 'success', 1200)
  } catch (e) {
    console.error('[AIChatRoom chat] failed to copy history block', e)
    showToast(t(userSettings.language, 'common.copyFailed'), 'err', 3000)
  }
}

/** 总结状态 → i18n 键（history-unsaved 键名去掉连字符）。 */
function summaryStatusLabel(status: SessionSummary['status']): string {
  const key = status === 'history-unsaved' ? 'historyUnsaved' : status
  return t(userSettings.language, `summary.status.${key}`)
}

// 正常历史只显示当前状态与重试次数（AC11）；逐次尝试明细保留在诊断里，不在这里展示。
function formatSummaryHistoryInfo(summary: SessionSummary): string {
  const targetLabel = platformLabel(summary.target)
  const modeLabel = summaryModeLabelText(summary.mode)
  const sourceCount = summary.sourceSessionIds.length
  return [
    uiText('history.summaryTarget', { targetLabel }),
    uiText('history.summaryMode', { modeLabel }),
    uiText('history.summarySourceCount', { count: sourceCount }),
    uiText('history.summarySentAt', { time: formatTime(summary.sentAt ?? summary.timestamp) }),
    uiText('history.summaryStatus', { status: summaryStatusLabel(summary.status) }),
    uiText('history.summaryRetryCount', { count: summary.retryCount ?? 0 }),
  ].join('\n')
}

function appendSummaryRecoveryEntry(session: Session, summary: SessionSummary) {
  const recovery = summary.recovery
  if (!recovery) return
  const lang = userSettings.language
  const section = document.createElement('section')
  section.className = 'history-section summary-recovery-entry'
  const header = document.createElement('div')
  header.className = 'history-section-header'
  const title = document.createElement('h3')
  title.textContent = t(lang, 'history.summaryRecovery')
  const body = document.createElement('p')
  body.className = 'history-block'
  body.textContent = recoveryTextFor(recovery)
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.id = 'summary-detail-retry'
  btn.className = 'history-action'
  btn.textContent = recoveryActionLabel(recovery.action)
  btn.disabled = summaryTaskRunner.isRunning()
  btn.addEventListener('click', () => void onSummaryRecoveryAction(summary.id, recovery))
  section.append(header, body, btn)
  historyDetail.appendChild(section)
}

function appendAttachmentSection(attachments: SessionAttachment[]) {
  const section = document.createElement('section')
  section.className = 'history-section'
  const title = document.createElement('h3')
  title.textContent = t(userSettings.language, 'history.attachments')
  const list = document.createElement('ul')
  list.className = 'history-attachments'
  for (const attachment of attachments) {
    const item = document.createElement('li')
    item.textContent = `${attachment.name} · ${attachment.mime || t(userSettings.language, 'common.unknownType')} · ${formatBytes(attachment.size)}`
    list.appendChild(item)
  }
  section.append(title, list)
  historyDetail.appendChild(section)
}

async function copySessionMarkdown(session: Session) {
  try {
    await navigator.clipboard.writeText(formatSessionMarkdown(session))
    showToast(t(userSettings.language, 'history.copyMarkdownSuccess'), 'success', 1600)
  } catch (e) {
    console.error('[AIChatRoom chat] failed to copy history markdown', e)
    showToast(t(userSettings.language, 'common.copyFailed'), 'err', 3000)
  }
}

function exportSessionMarkdown(session: Session) {
  const report = buildSessionMarkdownExport(session)
  const blob = new Blob([report.content], { type: report.mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = report.filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
  showToast(t(userSettings.language, 'history.exportMarkdownSuccess'), 'success', 1600)
}

function exportSessionHtml(session: Session) {
  const report = buildSessionHtmlExport(session)
  const blob = new Blob([report.content], { type: report.mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = report.filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
  showToast(t(userSettings.language, 'history.exportHtmlSuccess'), 'success', 1600)
}

async function deleteHistorySession(id: string) {
  if (!confirm(t(userSettings.language, 'history.deleteConfirm'))) return
  await deleteSession(id)
  historySessions = historySessions.filter((s) => s.id !== id)
  selectFirstVisibleHistorySession()
  showToast(t(userSettings.language, 'history.deleteSuccess'), 'success', 1600)
}

async function openHistory() {
  historyOverlay.hidden = false
  historySearchInput.value = ''
  historyDetail.innerHTML = ''
  const loading = document.createElement('div')
  loading.className = 'history-empty'
  loading.textContent = t(userSettings.language, 'history.refreshing')
  historyDetail.appendChild(loading)
  historySessions = (await loadSessions()).sort((a, b) => b.createdAt - a.createdAt)
  selectedHistoryId = historySessions[0]?.id ?? null
  renderHistoryList()
  renderHistoryDetail(historySessions[0])
}

function closeHistory() {
  historyOverlay.hidden = true
}

function conversationPlatformLabels(entry: ConversationEntry): string {
  return entry.enabledPlatforms
    .map((platform) => platformLabel(platform))
    .join(' / ')
}

function renderConversationList() {
  conversationList.innerHTML = ''
  if (conversationEntries.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'history-empty'
    empty.textContent = t(userSettings.language, 'conversation.empty')
    conversationList.appendChild(empty)
    return
  }

  for (const entry of conversationEntries) {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'conversation-item'

    const main = document.createElement('span')
    main.className = 'conversation-main'
    const title = document.createElement('span')
    title.className = 'conversation-item-title'
    title.textContent = entry.title
    const platforms = document.createElement('span')
    platforms.className = 'conversation-item-platforms'
    platforms.textContent = conversationPlatformLabels(entry)
    main.append(title, platforms)

    const time = document.createElement('span')
    time.className = 'conversation-item-time'
    time.textContent = formatTime(entry.updatedAt)

    const renameBtn = document.createElement('button')
    renameBtn.type = 'button'
    renameBtn.className = 'conversation-rename'
    renameBtn.title = t(userSettings.language, 'conversation.renameTitle')
    renameBtn.textContent = t(userSettings.language, 'conversation.renameShort')
    renameBtn.addEventListener('click', (event) => {
      event.stopPropagation()
      void renameConversationEntry(entry)
    })

    const deleteBtn = document.createElement('button')
    deleteBtn.type = 'button'
    deleteBtn.className = 'conversation-delete'
    deleteBtn.title = t(userSettings.language, 'conversation.deleteTitle')
    deleteBtn.textContent = t(userSettings.language, 'conversation.deleteShort')
    deleteBtn.addEventListener('click', (event) => {
      event.stopPropagation()
      void deleteConversationEntry(entry.id)
    })

    item.append(main, time, renameBtn, deleteBtn)
    item.addEventListener('click', () => requestRestoreConversation(entry))
    conversationList.appendChild(item)
  }
}

async function renameConversationEntry(entry: ConversationEntry) {
  const nextTitle = prompt(t(userSettings.language, 'conversation.renamePrompt'), entry.title)?.trim()
  if (!nextTitle || nextTitle === entry.title) return

  const renamed = await renameConversation(entry.id, nextTitle)
  if (!renamed) return
  conversationEntries = conversationEntries.map((item) => (item.id === renamed.id ? renamed : item))
  renderConversationList()
  showToast(t(userSettings.language, 'conversation.renameSuccess'), 'success', 1600)
}

async function deleteConversationEntry(id: string) {
  if (!confirm(t(userSettings.language, 'conversation.deleteConfirm'))) return
  await deleteConversation(id)
  conversationEntries = conversationEntries.filter((entry) => entry.id !== id)
  renderConversationList()
  showToast(t(userSettings.language, 'conversation.deleteSuccess'), 'success', 1600)
}

function conversationRestoreOrder(entry: ConversationEntry): AIPlatform[] {
  const base = entry.platformOrder ?? entry.enabledPlatforms
  const result: AIPlatform[] = []
  for (const platform of base) {
    if (!result.includes(platform)) result.push(platform)
  }
  for (const platform of allPlatforms()) {
    if (!result.includes(platform)) result.push(platform)
  }
  return result
}

function requestRestoreConversation(entry: ConversationEntry) {
  const missing = entry.enabledPlatforms.filter(
    (platform) => allPlatforms().includes(platform) && !isPlatformAuthorized(platform),
  )
  if (missing.length > 0) {
    void requestPlatformsAndApply(missing, {
      refreshPanels: false,
      deniedMessageKey: 'permission.toast.needGrantForRestore',
      onGranted: () => restoreConversation(entry),
    })
    return
  }
  void restoreConversation(entry)
}

async function restoreConversation(entry: ConversationEntry) {
  const enabledPlatforms = Object.fromEntries(
    allPlatforms().map((platform) => [platform, entry.enabledPlatforms.includes(platform)]),
  ) as Record<AIPlatform, boolean>
  const saved = await saveUserSettings({
    enabledPlatforms,
    platformOrder: conversationRestoreOrder(entry),
    language: userSettings.language,
    promptTemplates: userSettings.promptTemplates,
    promptTemplateCustomizations: userSettings.promptTemplateCustomizations,
  })
  applyUserSettings(saved)

  for (const [platform, url] of Object.entries(entry.platformUrls) as Array<[AIPlatform, string | undefined]>) {
    if (!url) continue
    if (!isPlatformAuthorized(platform)) continue
    const panel = platformPanel(platform)
    if (!panel) continue

    platformCommunication.markNotReady(platform)
    setStatus(platform, 'warn', t(userSettings.language, 'common.loading'))
    panelIframe(platform).src = url
  }
  closeConversationHistory()
  showToast(t(userSettings.language, 'conversation.restoreSuccess'), 'success', 1600)
  void refreshAllStatuses()
}

async function openConversationHistory() {
  conversationOverlay.hidden = false
  conversationList.innerHTML = ''
  const loading = document.createElement('div')
  loading.className = 'history-empty'
  loading.textContent = t(userSettings.language, 'conversation.loading')
  conversationList.appendChild(loading)
  conversationEntries = await loadConversations()
  renderConversationList()
}

function closeConversationHistory() {
  conversationOverlay.hidden = true
}

const SUMMARY_MODE_TEMPLATE_KEYS: Record<SummaryMode, UserPromptTemplateKey> = {
  'final-answer': 'summaryFinalAnswer',
  differences: 'summaryDifferences',
  'short-summary': 'summaryShort',
  'opinion-digest': 'summaryOpinionDigest',
}

function pickSummaryTarget(): AIPlatform | null {
  const textCapable = new Set(platformsWithCapability('supportsText'))
  return activePlatforms().find((p) => textCapable.has(p)) ?? null
}

function renderSummaryTargets() {
  summaryTargetSelect.innerHTML = ''
  for (const platform of platformsWithCapability('supportsText')) {
    const option = document.createElement('option')
    option.value = platform
    option.textContent = platformLabel(platform)
    summaryTargetSelect.appendChild(option)
  }
  const preferred = pickSummaryTarget()
  if (preferred) summaryTargetSelect.value = preferred
}

function renderSummaryList() {
  summaryList.innerHTML = ''
  if (summarySessions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'history-empty'
    empty.textContent = t(userSettings.language, 'history.empty')
    summaryList.appendChild(empty)
    updateSummarySelectedCount()
    return
  }

  for (const session of summarySessions) {
    const item = document.createElement('label')
    item.className = 'summary-item'

    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.value = session.id
    checkbox.checked = selectedSummaryIds.has(session.id)

    const content = document.createElement('span')
    const title = document.createElement('span')
    title.className = 'summary-item-title'
    title.textContent = compactText(session.prompt)
    const meta = document.createElement('span')
    meta.className = 'summary-item-meta'
    meta.textContent = formatTime(session.createdAt)
    const targets = document.createElement('span')
    targets.className = 'summary-item-targets'
    targets.textContent = summarizeSessionTargetsForUi(session)

    content.append(title, meta, targets)
    item.append(checkbox, content)
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedSummaryIds.add(session.id)
      else selectedSummaryIds.delete(session.id)
      resetSummarySourceSelection()
      updateSummarySelectedCount()
    })
    summaryList.appendChild(item)
  }
  updateSummarySelectedCount()
}

function updateSummaryLengthIndicator() {
  if (!summaryLengthRow && !summaryOverlongWarning) return
  const sessions = selectedSummarySessions()
  const includedPlatforms = [...selectedSummaryPlatforms]
  const mode = (summaryModeSelect.value || 'final-answer') as SummaryMode
  const target = summaryTargetSelect.value as AIPlatform | ''
  const charCount = sessions.length === 0 || includedPlatforms.length === 0
    ? 0
    : estimateSummaryPromptLength(userSettings.promptTemplates[SUMMARY_MODE_TEMPLATE_KEYS[mode]], sessions, {
      targetLabel: target ? platformLabel(target) : 'AI',
      mode,
      modeLabel: summaryModeLabelText(mode),
      includedPlatforms,
    })
  if (summaryLengthValue) {
    summaryLengthValue.textContent = `${charCount.toLocaleString(userSettings.language)} ${t(userSettings.language, 'summary.lengthUnit')}`
  }
  if (summaryOverlongWarning) {
    summaryOverlongWarning.hidden = charCount <= SUMMARY_OVERLONG_CHAR_THRESHOLD
  }
}

function updateSummarySelectedCount() {
  summarySelected.textContent = uiText('summary.selectedCount', { count: selectedSummaryIds.size })
  btnSummaryGenerate.disabled = selectedSummaryIds.size === 0
  renderSummarySourceOptions()
  renderSummaryPreview()
  updateSummaryLengthIndicator()
}

function availableSummaryPlatforms(): AIPlatform[] {
  const selected = selectedSummarySessions()
  const seen = new Set<AIPlatform>()
  const result: AIPlatform[] = []
  for (const platform of allPlatforms()) {
    if (!selected.some((session) => session.targetPlatforms.includes(platform))) continue
    if (seen.has(platform)) continue
    seen.add(platform)
    result.push(platform)
  }
  return result
}

function resetSummarySourceSelection() {
  selectedSummaryPlatforms.clear()
  for (const platform of availableSummaryPlatforms()) {
    selectedSummaryPlatforms.add(platform)
  }
}

function renderSummarySourceOptions() {
  summarySourceList.innerHTML = ''
  const platforms = availableSummaryPlatforms()
  if (platforms.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'summary-preview-empty'
    empty.textContent = t(userSettings.language, 'summary.noSourceResponses')
    summarySourceList.appendChild(empty)
    return
  }
  for (const platform of platforms) {
    const label = document.createElement('label')
    label.className = 'transfer-target-item'
    const input = document.createElement('input')
    input.type = 'checkbox'
    input.value = platform
    input.checked = selectedSummaryPlatforms.has(platform)
    input.addEventListener('change', () => {
      if (input.checked) selectedSummaryPlatforms.add(platform)
      else selectedSummaryPlatforms.delete(platform)
      renderSummaryPreview()
      updateSummaryLengthIndicator()
    })
    const text = document.createElement('span')
    text.textContent = platformLabel(platform)
    label.append(input, text)
    summarySourceList.appendChild(label)
  }
}

function renderSummaryPreview() {
  summaryPreview.innerHTML = ''
  const sessions = selectedSummarySessions().sort((a, b) => b.createdAt - a.createdAt)
  if (sessions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'summary-preview-empty'
    empty.textContent = t(userSettings.language, 'summary.previewEmpty')
    summaryPreview.appendChild(empty)
    return
  }

  for (const session of sessions) {
    const card = document.createElement('article')
    card.className = 'summary-preview-card'

    const header = document.createElement('header')
    header.className = 'summary-preview-card-header'
    const title = document.createElement('h4')
    title.className = 'summary-preview-title'
    title.textContent = compactText(session.prompt, 90)
    const meta = document.createElement('div')
    meta.className = 'summary-preview-meta'
    meta.textContent = `${formatTime(session.createdAt)} · ${summarizeSessionTargetsForUi(session)}`
    header.append(title, meta)
    card.appendChild(header)

    appendSummaryPreviewSection(card, t(userSettings.language, 'history.userQuestion'), session.prompt || t(userSettings.language, 'common.empty'))
    if (session.sentPrompt && session.sentPrompt !== session.prompt) {
      appendSummaryPreviewSection(card, t(userSettings.language, 'history.sentPrompt'), session.sentPrompt)
    }
    for (const platform of session.targetPlatforms) {
      if (!selectedSummaryPlatforms.has(platform)) continue
      const label = platformLabel(platform)
      const response = session.responses[platform]
      const text = response?.status === 'captured' && response.text.trim()
        ? response.text
        : responseLabel(response)
      appendSummaryPreviewSection(card, uiText('history.responseTitle', { label }), text)
    }

    summaryPreview.appendChild(card)
  }
}

function appendSummaryPreviewSection(card: HTMLElement, titleText: string, bodyText: string) {
  const section = document.createElement('section')
  section.className = 'summary-preview-section'
  const title = document.createElement('h4')
  title.textContent = titleText
  const body = document.createElement('pre')
  body.className = 'summary-preview-text'
  body.textContent = truncatePreviewText(bodyText)
  section.append(title, body)
  card.appendChild(section)
}

function truncatePreviewText(text: string, max = 1200): string {
  const normalized = text.trim() || t(userSettings.language, 'common.empty')
  return normalized.length > max
    ? `${normalized.slice(0, max)}\n\n${t(userSettings.language, 'summary.longPreview')}`
    : normalized
}

async function openSummaryDialog() {
  summaryOverlay.hidden = false
  summaryList.innerHTML = ''
  const loading = document.createElement('div')
  loading.className = 'history-empty'
  loading.textContent = t(userSettings.language, 'summary.loading')
  summaryList.appendChild(loading)
  selectedSummaryIds.clear()
  selectedSummaryPlatforms.clear()
  renderSummaryTargets()
  syncSummaryModeOptions()
  summaryModeSelect.value = 'final-answer'

  // 注意：不要在这里默认勾选任何条目。之前曾在打开时自动勾选第一条，
  // 导致用户再点一条时看起来像“点一条误选多条”，且预选状态容易让人误以为
  // 勾选框失效。由用户显式勾选，初始应为空。
  summarySessions = (await loadSessions()).sort((a, b) => b.createdAt - a.createdAt)
  resetSummarySourceSelection()
  renderSummaryList()
}

function closeSummaryDialog() {
  summaryOverlay.hidden = true
}

function selectedSummarySessions(): Session[] {
  return summarySessions
    .filter((session) => selectedSummaryIds.has(session.id))
    .sort((a, b) => a.createdAt - b.createdAt)
}

function hasCapturedResponseFromPlatforms(session: Session, platforms: AIPlatform[]): boolean {
  return platforms.some((platform) => {
    const response = session.responses[platform]
    return response?.status === 'captured' && response.text.trim().length > 0
  })
}

function summarySessionTitle(sessions: Session[], mode: SummaryMode): string {
  const firstPrompt = compactText(sessions[0]?.prompt ?? t(userSettings.language, 'history.empty'), 56)
  const modeLabel = summaryModeLabelText(mode)
  const countLabel = sessions.length > 1
    ? uiText('summary.multipleCount', { firstPrompt, count: sessions.length })
    : firstPrompt
  return uiText('summary.recordTitle', { modeLabel, countLabel })
}

async function onGenerateSummary() {
  const target = summaryTargetSelect.value as AIPlatform
  if (!target) {
    showToast(t(userSettings.language, 'summary.noTarget'), 'warn')
    return
  }
  if (!isPlatformAuthorized(target)) {
    showToast(
      uiText('permission.toast.sendBlockedAll', { labels: formatPlatformLabels([target]) }),
      'warn',
      5000,
    )
    return
  }

  const sessions = selectedSummarySessions()
  if (sessions.length === 0) {
    showToast(t(userSettings.language, 'summary.needHistory'), 'warn')
    return
  }
  const includedPlatforms = [...selectedSummaryPlatforms]
  if (includedPlatforms.length === 0) {
    showToast(t(userSettings.language, 'summary.needSource'), 'warn')
    return
  }
  const incomplete = sessions.filter((session) => !hasCapturedResponseFromPlatforms(session, includedPlatforms))
  if (incomplete.length > 0) {
    showToast(uiText('summary.incomplete', { count: incomplete.length }), 'warn', 5000)
    return
  }

  const mode = summaryModeSelect.value as SummaryMode
  const prompt = buildSummaryPrompt(userSettings.promptTemplates[SUMMARY_MODE_TEMPLATE_KEYS[mode]], sessions, {
    targetLabel: platformLabel(target),
    mode,
    modeLabel: summaryModeLabelText(mode),
    includedPlatforms,
  })
  const sourceSessionIds = sessions.map((session) => session.id)

  // 立即关闭总结窗口：委托 summaryTaskRunner 后窗口不再等待发送/收集结果。
  // 总结任务 module 会自行负责 pending 落盘、发送确认与历史更新，调用者不再介入。
  closeSummaryDialog()

  // 让面板状态跟着总结流程走（Issue #21）：先置「发送中」，后续由任务回调接力。
  setStatus(target, 'warn', t(userSettings.language, 'send.statusSending'))

  const result = await summaryTaskRunner.start(
    {
      title: summarySessionTitle(sessions, mode),
      prompt,
      target,
      mode,
      sourceSessionIds,
    },
    {
      ...createAnswerCollectionBaseDependencies(answerCollectionBaseOptions),
      send: async (platform) =>
        mapPlatformSendToSummary(
          await platformCommunication.writeAndSend(platform, { text: prompt }),
        ),
      // 发送结果回执：面板从「发送中」切到「等待回答 / 失败」（与 #20 普通路径一致）。
      onSendComplete: (results) => {
        for (const update of mapSendResultsToPanelStatuses(results)) {
          setStatus(update.platform, update.level, t(userSettings.language, update.messageKey))
        }
      },
      // AI 开始生成：面板切到「回答中」。
      onResponseStarted: (platform) => {
        const update = responseStartedPanelStatus(platform)
        setStatus(update.platform, update.level, t(userSettings.language, update.messageKey))
      },
      // 回答落定：成功标「完成」，失败/超时标红。
      onPlatformSettled: (platform, settled) => {
        const update = mapSettledResultToPanelStatus(platform, settled)
        if (update) {
          setStatus(update.platform, update.level, t(userSettings.language, update.messageKey))
        }
      },
      onSendConfirmed: () => {
        showToast(
          uiText('summary.sent', { targetLabel: platformLabel(target) }),
          'success',
          1800,
        )
      },
    },
  )

  if (result === null) {
    // 已有总结任务在运行（按钮在运行期间已被禁用，这里做防御性提示）。
    showToast(t(userSettings.language, 'summary.running'), 'warn', 3000)
    return
  }

  // 需要用户介入时，在输入框上方状态条显示恢复入口（重发/重存）。
  renderSummaryRecoveryFromResult(result)

  switch (result.outcome) {
    case 'captured':
      // 成功：输入锁已由 runner 释放，状态条已自动消失，无需额外提示。
      return
    case 'send-failed':
      showToast(
        uiText('summary.sendFailed', { message: result.error ?? '' }),
        'err',
        5000,
      )
      return
    case 'send-unknown':
      showToast(
        uiText('summary.sendUnknown', { message: result.error ?? '' }),
        'warn',
        5000,
      )
      return
    case 'history-unsaved':
      showToast(t(userSettings.language, 'summary.historyUnsaved'), 'warn', 5000)
      return
    case 'answer-uncertain':
      // 已确认发送成功，但回答状态不确定：状态条显示「重新检查」，并保持输入锁直到用户检查确认，
      // 与重新检查失败后的锁定保持一致（AC：保持活动任务位置与输入锁）。
      showToast(
        t(userSettings.language, 'summary.recover.answerUncertain'),
        'warn',
        5000,
      )
      applySummaryTaskLockUi(true)
      return
    default:
      // capture-failed：已确认发送成功，但回答收集未确认，无需恢复入口。
      showToast(
        uiText('summary.captureFailed', { message: result.error ?? '' }),
        'warn',
        5000,
      )
  }
}

// ---------- 工具按钮(暂作占位) ----------
// 转发按钮(panel header 上的 .panel-transfer)由 setupTransferButtons() 单独绑定(动态 target)
// ---------- 总结任务失败恢复（Issue #19） ----------
// 把平台发送结果映射为总结任务可区分的原因：明确拒绝 / 超时未知 / 成功。
function mapPlatformSendToSummary(result: PlatformSendResult) {
  let reason: 'rejected' | 'timeout' | undefined
  if (!result.ok) {
    const code = result.diagnosticErrorCode
    if (code === 'iframe-result-timeout' || code === 'official-tab-unavailable') {
      reason = 'timeout'
    } else {
      reason = 'rejected'
    }
  }
  return { platform: result.platform, ok: result.ok, error: result.error, ...(reason ? { reason } : {}) }
}

function recoveryTextFor(recovery: SummaryRecovery): string {
  const lang = userSettings.language
  if (recovery.reason === 'send-failed') return t(lang, 'summary.recover.sendFailed')
  if (recovery.reason === 'send-unknown') return t(lang, 'summary.recover.sendUnknown')
  if (recovery.reason === 'answer-uncertain') return t(lang, 'summary.recover.answerUncertain')
  return t(lang, 'summary.recover.historyUnsaved')
}

/** 恢复入口按钮文案：重新发送 / 重新保存 / 重新检查（三种恢复互不混淆）。 */
function recoveryActionLabel(action: SummaryRecovery['action']): string {
  const lang = userSettings.language
  if (action === 'resend') return t(lang, 'summary.recover.resend')
  if (action === 'recheck') return t(lang, 'summary.recover.recheck')
  return t(lang, 'summary.recover.resave')
}

function renderSummaryRecoveryBar(summaryId: string, recovery: SummaryRecovery) {
  const bar = document.querySelector<HTMLElement>('#summary-recovery-bar')
  const text = document.querySelector<HTMLElement>('#summary-recovery-text')
  const action = document.querySelector<HTMLButtonElement>('#summary-recovery-action')
  if (!bar || !text || !action) return
  text.textContent = recoveryTextFor(recovery)
  action.textContent = recoveryActionLabel(recovery.action)
  action.dataset.recoveryAction = recovery.action
  action.disabled = summaryTaskRunner.isRunning()
  action.onclick = () => void onSummaryRecoveryAction(summaryId, recovery)
  bar.hidden = false
}

function hideSummaryRecoveryBar() {
  const bar = document.querySelector<HTMLElement>('#summary-recovery-bar')
  if (bar) bar.hidden = true
}

// 任务结束时根据结果决定是否显示状态条：有恢复入口则显示，否则消失。
function renderSummaryRecoveryFromResult(result: SummaryTaskResult) {
  if (!result.summary.recovery) {
    hideSummaryRecoveryBar()
    return
  }
  renderSummaryRecoveryBar(result.summary.id, result.summary.recovery)
}

/** 任务运行时禁用所有恢复入口，保证任意时刻最多只有一个总结任务（AC4）。 */
function updateSummaryRecoveryControlsDisabled() {
  const running = summaryTaskRunner.isRunning()
  const action = document.querySelector<HTMLButtonElement>('#summary-recovery-action')
  if (action) action.disabled = running
  const detailBtn = document.querySelector<HTMLButtonElement>('#summary-detail-retry')
  if (detailBtn) detailBtn.disabled = running
}

async function onSummaryRecoveryAction(summaryId: string, recovery: SummaryRecovery) {
  if (summaryTaskRunner.isRunning()) {
    showToast(t(userSettings.language, 'summary.running'), 'warn', 3000)
    return
  }
  // 结果未知的重发必须先二次确认重复发送风险（AC7）。
  if (recovery.needsConfirm) {
    if (!confirm(t(userSettings.language, 'summary.recover.confirmUnknown'))) return
  }
  await retrySummaryTask(summaryId)
}

// 用原提示词与原目标平台重试同一总结任务，更新同一条历史记录（AC3）。
async function retrySummaryTask(summaryId: string) {
  let targetSession: Session | undefined
  let targetSummary: SessionSummary | undefined
  for (const session of await loadSessions()) {
    const found = session.summaries.find((sum) => sum.id === summaryId)
    if (!found) continue
    // 优先选中权威总结记录（session id 与 summary id 一致），避免误改源 session 镜像。
    if (session.id === summaryId) {
      targetSession = session
      targetSummary = found
      break
    }
    if (!targetSession) {
      targetSession = session
      targetSummary = found
    }
  }
  if (!targetSession || !targetSummary) {
    hideSummaryRecoveryBar()
    return
  }

  // 已确认发送但回答状态不确定：只读「重新检查」，绝不再次发送（Issue #20）。
  if (targetSummary.recovery?.action === 'recheck') {
    const base = createAnswerCollectionBaseDependencies(answerCollectionBaseOptions)
    showToast(t(userSettings.language, 'summary.recheckStarted'), 'info', 1800)
    const recheck = await summaryTaskRunner.recheck(targetSession, targetSummary, base)
    if (recheck === null) {
      // 已有总结任务在运行，防御性提示。
      showToast(t(userSettings.language, 'summary.running'), 'warn', 3000)
      return
    }
    if (recheck.outcome === 'captured') {
      // 确认平台已停止生成且存在安全的新回答：移除状态条并解除输入锁（unlock 由 runner 释放）。
      hideSummaryRecoveryBar()
      showToast(t(userSettings.language, 'summary.recheckCaptured'), 'success', 3000)
    } else {
      // 仍无法确认安全：保持状态条，并继续保持输入锁（AC：仍发现生成中或无法确认时保持锁）。
      showToast(t(userSettings.language, 'summary.recheckStillUncertain'), 'warn', 5000)
      renderSummaryRecoveryBar(targetSummary.id, targetSummary.recovery)
      applySummaryTaskLockUi(true)
    }
    const savedSession = await getSession(targetSession.id)
    if (savedSession && currentHistorySessionId === savedSession.id) {
      renderHistoryDetail(savedSession)
    }
    return
  }

  // 平台已确认发送 / 回答已收集后的「重新保存」：只重写历史记录，绝不再次发送（AC9）。
  // 首次 pending 保存失败（status 为 history-unsaved）不走此分支：
  // 它需要重跑完整任务，保存成功后由同一任务继续发送（AC8）。
  if (
    targetSummary.recovery?.action === 'resave' &&
    (targetSummary.status === 'sent' || targetSummary.status === 'captured')
  ) {
    const resave = await resaveSummaryHistory(targetSession, targetSummary, {
      now: () => Date.now(),
      history: { add: addSession, get: getSession, update: updateSession },
    })
    if (resave.ok) {
      hideSummaryRecoveryBar()
    } else {
      showToast(t(userSettings.language, 'summary.historyUnsaved'), 'warn', 5000)
      renderSummaryRecoveryBar(targetSummary.id, targetSummary.recovery)
    }
    const savedSession = await getSession(targetSession.id)
    if (savedSession && currentHistorySessionId === savedSession.id) {
      renderHistoryDetail(savedSession)
    }
    return
  }

  const input = buildSummaryRetryInput(targetSession, targetSummary)
  const target = input.target

  // 重试开始时立即隐藏旧恢复条；等任务结束后按结果决定是否需要重新显示。
  // 避免旧条在重发执行期间持续误导用户（Issue #20 验收发现）。
  hideSummaryRecoveryBar()

  const result = await summaryTaskRunner.start(input, {
    ...createAnswerCollectionBaseDependencies(answerCollectionBaseOptions),
    send: async (platform) =>
      mapPlatformSendToSummary(
        await platformCommunication.writeAndSend(platform, { text: input.prompt }),
      ),
    onSendConfirmed: () => {
      showToast(
        uiText('summary.sent', { targetLabel: platformLabel(target) }),
        'success',
        1800,
      )
    },
  })

  if (result === null) {
    // 已有总结任务在运行（例如另一个总结任务正在进行）。
    showToast(t(userSettings.language, 'summary.running'), 'warn', 3000)
    return
  }

  // 重试可能仍需要继续恢复，也可能已解决；按结果刷新状态条与历史详情。
  renderSummaryRecoveryFromResult(result)
  if (result.summary.recovery) {
    showToast(
      result.outcome === 'history-unsaved'
        ? t(userSettings.language, 'summary.resaveStarted')
        : t(userSettings.language, 'summary.retryStarted'),
      'info',
      1800,
    )
  }
  const updated = await getSession(targetSession.id)
  if (updated && currentHistorySessionId === updated.id) {
    renderHistoryDetail(updated)
  }
}

async function onSummary() {
  if (activePlatforms().length === 0) {
    showToast(t(userSettings.language, 'summary.noTarget'), 'warn')
    return
  }
  await openSummaryDialog()
}
function onHistory() { void openHistory() }

// ---------- 图片按钮 ----------
function onImageClick() {
  // 触发隐藏的 file input
  fileInput.click()
}

function onFileInputChange(e: Event) {
  const target = e.target as HTMLInputElement
  const file = target.files?.[0]
  if (file) void acceptFile(file)
}

function onPaste(e: ClipboardEvent) {
  const items = e.clipboardData?.items
  if (!items) return
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    if (item.kind === 'file') {
      const file = item.getAsFile()
      if (file) {
        e.preventDefault()
        void acceptFile(file)
        return
      }
    }
  }
}

function onDrop(e: DragEvent) {
  const files = e.dataTransfer?.files
  if (!files || files.length === 0) return
  e.preventDefault()
  void acceptFile(files[0])
}

// ---------- 打开外部 tab ----------
function setupOpenButtons() {
  for (const p of allPlatforms()) {
    document.querySelector<HTMLButtonElement>(`.panel-open[data-platform="${p}"]`)!
      .addEventListener('click', () => {
        chrome.tabs.create({ url: platformUrl(p) })
      })
  }
}

function closePanelSwitchMenu() {
  panelSwitchMenu.hidden = true
  delete panelSwitchMenu.dataset.sourcePlatform
  delete panelSwitchMenu.dataset.mode
}

function positionPanelSwitchMenu(anchor: HTMLElement) {
  const rect = anchor.getBoundingClientRect()
  const wasHidden = panelSwitchMenu.hidden
  if (wasHidden) {
    panelSwitchMenu.hidden = false
    panelSwitchMenu.style.visibility = 'hidden'
  }

  const menuWidth = panelSwitchMenu.offsetWidth || 170
  const menuHeight = panelSwitchMenu.offsetHeight || 180
  const belowTop = rect.bottom + 6
  const aboveTop = rect.top - menuHeight - 6
  const top = belowTop + menuHeight > window.innerHeight
    ? Math.max(8, aboveTop)
    : belowTop
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - menuWidth - 8))

  panelSwitchMenu.style.left = `${left}px`
  panelSwitchMenu.style.top = `${top}px`
  if (wasHidden) {
    panelSwitchMenu.style.visibility = ''
    panelSwitchMenu.hidden = true
  }
}

function appendPanelMenuItem(platform: AIPlatform, active: boolean, statusText: string, onClick: () => void) {
  const meta = getPlatformMeta(platform)
  const item = document.createElement('button')
  item.type = 'button'
  item.className = active ? 'active' : ''
  item.dataset.platform = platform
  const icon = document.createElement('span')
  icon.textContent = meta?.icon ?? ''
  const label = document.createElement('span')
  label.textContent = platformLabel(platform)
  const status = document.createElement('span')
  status.className = 'switch-menu-status'
  status.textContent = statusText
  item.append(icon, label, status)
  item.addEventListener('click', onClick)
  panelSwitchMenu.appendChild(item)
}

function renderPanelSwitchMenu(source: AIPlatform) {
  panelSwitchMenu.innerHTML = ''
  panelSwitchMenu.dataset.mode = 'switch'
  panelSwitchMenu.dataset.sourcePlatform = source
  for (const platform of allPlatforms()) {
    const statusLabel = userSettings.enabledPlatforms[platform]
      ? t(userSettings.language, 'panelMenu.shown')
      : isPlatformAuthorized(platform)
        ? t(userSettings.language, 'panelMenu.hidden')
        : t(userSettings.language, 'panelMenu.hiddenNeedGrant')
    appendPanelMenuItem(
      platform,
      platform === source,
      statusLabel,
      () => onSwitchPanel(source, platform),
    )
  }
}

function renderPanelAddMenu() {
  panelSwitchMenu.innerHTML = ''
  panelSwitchMenu.dataset.mode = 'add'
  const hiddenPlatforms = allPlatforms().filter((platform) => !userSettings.enabledPlatforms[platform])
  for (const platform of hiddenPlatforms) {
    const statusLabel = isPlatformAuthorized(platform)
      ? t(userSettings.language, 'panelMenu.add')
      : t(userSettings.language, 'panelMenu.addNeedGrant')
    appendPanelMenuItem(platform, false, statusLabel, () => onAddPanel(platform))
  }
  if (hiddenPlatforms.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'at-popup-empty'
    empty.textContent = t(userSettings.language, 'panelMenu.noAddable')
    panelSwitchMenu.appendChild(empty)
  }
}

function openPanelSwitchMenu(source: AIPlatform, anchor: HTMLElement) {
  renderPanelSwitchMenu(source)
  positionPanelSwitchMenu(anchor)
  panelSwitchMenu.hidden = false
}

function openPanelAddMenu(anchor: HTMLElement) {
  const hiddenPlatforms = allPlatforms().filter((platform) => !userSettings.enabledPlatforms[platform])
  if (hiddenPlatforms.length === 0) {
    closePanelSwitchMenu()
    showToast(t(userSettings.language, 'panelMenu.allShown'), 'info', 1800)
    return
  }
  renderPanelAddMenu()
  positionPanelSwitchMenu(anchor)
  panelSwitchMenu.hidden = false
}

async function savePanelSettings(
  next: UserSettings,
  successMessage: string,
  errorMessage: string,
  applyOptions?: { keepExpandedTarget?: { from: AIPlatform; to: AIPlatform } },
) {
  try {
    const saved = await saveUserSettings(next)
    applyUserSettings(saved, applyOptions)
    await refreshAllStatuses()
    showToast(successMessage, 'success', 1600)
  } catch (e) {
    console.error('[AIChatRoom chat] panel settings failed', e)
    showToast(errorMessage, 'err', 3000)
  }
}

function onSwitchPanel(source: AIPlatform, target: AIPlatform) {
  closePanelSwitchMenu()
  if (source === target) return
  const commit = () => {
    const enabledPlatforms = { ...userSettings.enabledPlatforms }
    if (!enabledPlatforms[target]) {
      enabledPlatforms[target] = true
      enabledPlatforms[source] = false
    }
    const next: UserSettings = {
      enabledPlatforms,
      platformOrder: swapPlatformOrder(userSettings.platformOrder, source, target),
      language: userSettings.language,
      captureDebug: userSettings.captureDebug,
      diagnosticEnabled: userSettings.diagnosticEnabled,
      diagnosticNoticeVersionSeen: userSettings.diagnosticNoticeVersionSeen,
      promptOptimizationEnabled: userSettings.promptOptimizationEnabled,
      nativeComposerVisible: userSettings.nativeComposerVisible,
      layoutPresets: userSettings.layoutPresets,
      multiGridMemoryHintDismissed: userSettings.multiGridMemoryHintDismissed,
      promptTemplates: userSettings.promptTemplates,
      promptTemplateCustomizations: userSettings.promptTemplateCustomizations,
    }
    return savePanelSettings(
      next,
      t(userSettings.language, 'panelMenu.updated'),
      t(userSettings.language, 'panelMenu.switchFailed'),
      { keepExpandedTarget: { from: source, to: target } },
    )
  }

  if (!isPlatformAuthorized(target)) {
    void requestPlatformsAndApply([target], {
      refreshPanels: false,
      onGranted: commit,
    })
    return
  }
  void commit()
}

function onAddPanel(platform: AIPlatform) {
  closePanelSwitchMenu()
  if (enabledPlatformKeys().length >= MAX_ACTIVE_PLATFORMS) {
    showToast(uiText('panelMenu.maxActive', { count: MAX_ACTIVE_PLATFORMS }), 'warn')
    return
  }
  const commit = () => {
    const enabledPlatforms = { ...userSettings.enabledPlatforms, [platform]: true }
    return savePanelSettings({
      enabledPlatforms,
      platformOrder: userSettings.platformOrder,
      language: userSettings.language,
      captureDebug: userSettings.captureDebug,
      diagnosticEnabled: userSettings.diagnosticEnabled,
      diagnosticNoticeVersionSeen: userSettings.diagnosticNoticeVersionSeen,
      promptOptimizationEnabled: userSettings.promptOptimizationEnabled,
      nativeComposerVisible: userSettings.nativeComposerVisible,
      layoutPresets: userSettings.layoutPresets,
      multiGridMemoryHintDismissed: userSettings.multiGridMemoryHintDismissed,
      promptTemplates: userSettings.promptTemplates,
      promptTemplateCustomizations: userSettings.promptTemplateCustomizations,
    }, t(userSettings.language, 'panelMenu.added'), t(userSettings.language, 'panelMenu.addFailed'))
  }

  if (!isPlatformAuthorized(platform)) {
    void requestPlatformsAndApply([platform], {
      refreshPanels: false,
      onGranted: commit,
    })
    return
  }
  void commit()
}

async function onClosePanel(platform: AIPlatform) {
  const active = enabledPlatformKeys()
  if (active.length <= MIN_ACTIVE_PLATFORMS) {
    showToast(uiText('panelMenu.minActive', { count: MIN_ACTIVE_PLATFORMS }), 'warn')
    return
  }
  const enabledPlatforms = { ...userSettings.enabledPlatforms, [platform]: false }
  await savePanelSettings({
    enabledPlatforms,
    platformOrder: userSettings.platformOrder,
    language: userSettings.language,
    captureDebug: userSettings.captureDebug,
    diagnosticEnabled: userSettings.diagnosticEnabled,
    diagnosticNoticeVersionSeen: userSettings.diagnosticNoticeVersionSeen,
    promptOptimizationEnabled: userSettings.promptOptimizationEnabled,
    nativeComposerVisible: userSettings.nativeComposerVisible,
    layoutPresets: userSettings.layoutPresets,
    multiGridMemoryHintDismissed: userSettings.multiGridMemoryHintDismissed,
    promptTemplates: userSettings.promptTemplates,
    promptTemplateCustomizations: userSettings.promptTemplateCustomizations,
  }, t(userSettings.language, 'panelMenu.closed'), t(userSettings.language, 'panelMenu.closeFailed'))
}

function setupPanelSwitchButtons() {
  document.querySelectorAll<HTMLButtonElement>('.panel-switch').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      const source = btn.dataset.platform as AIPlatform | undefined
      if (!source) return
      if (!panelSwitchMenu.hidden && panelSwitchMenu.dataset.sourcePlatform === source) {
        closePanelSwitchMenu()
        return
      }
      openPanelSwitchMenu(source, btn)
    })
  })
}

function setupPanelExpandButtons() {
  document.querySelectorAll<HTMLButtonElement>('.panel-expand').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      const platform = btn.dataset.platform as AIPlatform | undefined
      if (!platform) return
      closePanelSwitchMenu()
      panelExpandController.toggle(platform)
    })
  })
  btnPanelExpandRestore.addEventListener('click', () => {
    panelExpandController.restore()
  })
}

function setupPanelCloseButtons() {
  document.querySelectorAll<HTMLButtonElement>('.panel-close').forEach((btn) => {
    btn.addEventListener('click', () => {
      const platform = btn.dataset.platform as AIPlatform | undefined
      if (platform) void onClosePanel(platform)
    })
  })
}

// ---------- 事件绑定 ----------
function bindEvents() {
  bindComposerFocusRestorer({
    input: inputEl,
    composer,
    isBlocked: () => (
      !settingsOverlay.hidden ||
      !historyOverlay.hidden ||
      !conversationOverlay.hidden ||
      !summaryOverlay.hidden ||
      !transferOverlay.hidden ||
      !updateNoticeOverlay.hidden
    ),
  })

  // 远程 selector 配置（含 promptOptimization 字段）在后台每 24 小时自动刷新一次；
  // 页面常驻打开时不重新加载也要感知到新的字数上限/开关状态。
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[REMOTE_SELECTOR_CONFIG_STORAGE_KEY]) return
    void getStoredPromptOptimizationConfig().then((config) => {
      promptOptimizationConfig = config
      updatePromptOptimizationButtonState()
    })
  })

  // 权限动态变更监听（使用可选链兼容未注入 chrome.permissions 的测试 stub）。
  chrome.permissions?.onAdded?.addListener(() => {
    const previous = { ...platformPermissions }
    void (async () => {
      const next = await syncPlatformPermissionsCache()
      const newlyGranted = SUPPORTED_PLATFORMS.filter(
        (platform) => next[platform] && !previous[platform] && !inPagePermissionGrantsInFlight.has(platform),
      )
      if (newlyGranted.length === 0) return
      try {
        await ensureEmbedRulesEnabled()
      } catch (e) {
        console.error('[AIChatRoom chat] ensureEmbedRulesEnabled on permission add failed', e)
      }
      await Promise.all(
        newlyGranted
          .filter((platform) => userSettings.enabledPlatforms[platform])
          .map((platform) => refreshSinglePlatformStatus(platform)),
      )
    })()
  })

  chrome.permissions?.onRemoved?.addListener(() => {
    const previous = { ...platformPermissions }
    void (async () => {
      const next = await syncPlatformPermissionsCache()
      const revoked = SUPPORTED_PLATFORMS.filter((platform) => previous[platform] && !next[platform])
      if (revoked.length === 0) return
      for (const platform of revoked) {
        panelIframe(platform).src = 'about:blank'
        lastRefreshResult.set(platform, false)
        platformCommunication.markNotReady(platform)
        questionSendCoordinator.handlePlatformDisabled(platform)
        if (userSettings.enabledPlatforms[platform]) {
          renderPanelAuthOverlay(platform)
          setStatus(platform, 'warn', t(userSettings.language, 'panel.status.unauthorized'))
        }
      }
      showToast(
        uiText('permission.toast.revoked', { labels: formatPlatformLabels(revoked) }),
        'warn',
        4000,
      )
    })()
  })

  // 页内授权按钮（横幅批量 + 单面板遮罩）：零前置 await 同步发起授权。
  btnGrantMissingPermissions?.addEventListener('click', () => {
    const missing = getUnauthorizedActivePlatforms()
    if (missing.length === 0) return
    void requestPlatformsAndApply(missing)
  })
  document.querySelectorAll<HTMLButtonElement>('.panel-auth-grant-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const platform = btn.dataset.platform as AIPlatform | undefined
      if (!platform) return
      void requestPlatformsAndApply([platform])
    })
  })
  for (const input of settingPlatformInputs()) {
    input.addEventListener('change', () => {
      const platform = input.dataset.platform as AIPlatform | undefined
      if (!platform || !input.checked || isPlatformAuthorized(platform)) return
      void requestPlatformsAndApply([platform], {
        refreshPanels: false,
        onDenied: () => {
          input.checked = false
        },
      })
    })
  }

  btnMemoryHintClose?.addEventListener('click', () => {
    memoryHintClosedThisSession = true
    renderMemoryHintBanner()
  })
  btnMemoryHintDismissForever?.addEventListener('click', () => {
    userSettings = { ...userSettings, multiGridMemoryHintDismissed: true }
    renderMemoryHintBanner()
    void saveUserSettings({ multiGridMemoryHintDismissed: true }).catch((error) => {
      console.error('[AIChatRoom chat] dismiss memory hint failed', error)
    })
  })
  btnLayoutPreset?.addEventListener('click', (e) => {
    e.stopPropagation()
    if (layoutPresetMenu && !layoutPresetMenu.hidden) {
      closeLayoutPresetMenu()
      return
    }
    openLayoutPresetMenu()
  })
  document.querySelectorAll<HTMLButtonElement>('.info-tip-icon').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
    })
  })
  btnNativeComposer.addEventListener('click', () => {
    // 只改开关和存储，保持面板顺序不动，避免重载里面的网页。
    const nativeComposerVisible = !userSettings.nativeComposerVisible
    void saveUserSettings({ nativeComposerVisible })
      .then((saved) => {
        userSettings = saved
        btnNativeComposer.setAttribute('aria-pressed', saved.nativeComposerVisible ? 'true' : 'false')
        if (settingNativeComposerVisible) {
          settingNativeComposerVisible.checked = saved.nativeComposerVisible
        }
      })
      .catch((error) => {
        console.error('[AIChatRoom chat] native composer visibility failed', error)
      })
  })
  sendBtn.addEventListener('click', () => void onSend())
  btnStopWaiting.addEventListener('click', stopWaiting)
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !atPopupOpen) {
      e.preventDefault()
      void onSend()
    }
  })
  // @ 弹层监听
  inputEl.addEventListener('input', onAtInput)
  inputEl.addEventListener('input', updateSendButtonState)
  inputEl.addEventListener('input', updatePromptOptimizationButtonState)
  inputEl.addEventListener('input', resizeComposerInput)
  inputEl.addEventListener('keydown', onAtKeydown)
  inputEl.addEventListener('blur', () => {
    // 失焦关弹层(等 100ms 给 click 事件先到达)
    setTimeout(() => { if (atPopupOpen) closeAtPopup() }, 100)
  })
  // 粘贴图片到 textarea
  inputEl.addEventListener('paste', onPaste)
  // 拖拽图片到 textarea
  inputEl.addEventListener('drop', onDrop)
  inputEl.addEventListener('dragover', (e) => e.preventDefault())

  btnSummary.addEventListener('click', onSummary)
  btnSummaryClose.addEventListener('click', closeSummaryDialog)
  btnSummaryCancel.addEventListener('click', closeSummaryDialog)
  btnSummaryGenerate.addEventListener('click', () => void onGenerateSummary())
  summaryModeSelect.addEventListener('change', updateSummaryLengthIndicator)
  summaryTargetSelect.addEventListener('change', updateSummaryLengthIndicator)
  summaryOverlay.addEventListener('click', (e) => {
    if (e.target === summaryOverlay) closeSummaryDialog()
  })
  btnTransferClose.addEventListener('click', closeTransferDialog)
  btnTransferCancel.addEventListener('click', closeTransferDialog)
  btnTransferSend.addEventListener('click', () => void onSendTransferSelection())
  transferTargetList.addEventListener('change', updateTransferSelectedCount)
  transferOverlay.addEventListener('click', (e) => {
    if (e.target === transferOverlay) closeTransferDialog()
  })
  document.addEventListener('click', (e) => {
    const target = e.target
    if (!(target instanceof Node)) return
    if (!panelSwitchMenu.hidden && !panelSwitchMenu.contains(target)) closePanelSwitchMenu()
    if (
      layoutPresetMenu
      && !layoutPresetMenu.hidden
      && !layoutPresetMenu.contains(target)
      && !btnLayoutPreset?.contains(target)
    ) {
      closeLayoutPresetMenu()
    }
  })
  btnHistory.addEventListener('click', onHistory)
  btnHistoryClose.addEventListener('click', closeHistory)
  historySearchInput.addEventListener('input', () => {
    const visibleSessions = filterSessionsByTitle(historySessions, historySearchInput.value)
    if (!visibleSessions.some((session) => session.id === selectedHistoryId)) {
      selectedHistoryId = visibleSessions[0]?.id ?? null
      renderHistoryDetail(visibleSessions[0])
    }
    renderHistoryList()
  })
  historyOverlay.addEventListener('click', (e) => {
    if (e.target === historyOverlay) closeHistory()
  })
  btnConversations.addEventListener('click', () => void openConversationHistory())
  btnAddPanel.addEventListener('click', (e) => {
    e.stopPropagation()
    if (!panelSwitchMenu.hidden && panelSwitchMenu.dataset.mode === 'add') {
      closePanelSwitchMenu()
      return
    }
    openPanelAddMenu(btnAddPanel)
  })
  btnConversationClose.addEventListener('click', closeConversationHistory)
  conversationOverlay.addEventListener('click', (e) => {
    if (e.target === conversationOverlay) closeConversationHistory()
  })
  btnSettings.addEventListener('click', () => openSettings())
  settingsVersion.addEventListener('click', () => openSettings('changelog'))
  btnExpandInput.addEventListener('click', toggleInputExpanded)
  btnSettingsClose.addEventListener('click', closeSettings)
  btnSettingsSave.addEventListener('click', () => onSaveSettings())
  btnCheckUpdate.addEventListener('click', () => void checkForUpdate())
  btnVersionCheckClose.addEventListener('click', closeVersionCheckDialog)
  btnVersionCheckGithub.addEventListener('click', () => window.open(GITHUB_RELEASES_URL, '_blank', 'noopener'))
  btnVersionCheckStore.addEventListener('click', () => window.open(STORE_URL, '_blank', 'noopener'))
  versionCheckOverlay.addEventListener('click', (e) => {
    if (e.target === versionCheckOverlay) closeVersionCheckDialog()
  })
  btnOptimizePrompt.addEventListener('click', () => void onOptimizePromptClick())
  settingLanguage.addEventListener('change', () => {
    syncCurrentPromptDraft()
    const language = settingLanguage.value as UserLanguage
    refreshDefaultPromptDrafts(language)
    userSettings = { ...userSettings, language }
    applyStaticUiLanguage(language)
    updatePromptOptimizationButtonState()
  })
  settingNativeComposerVisible?.addEventListener('change', () => {
    const nativeComposerVisible = settingNativeComposerVisible.checked
    void saveUserSettings({ nativeComposerVisible })
      .then((saved) => {
        userSettings = saved
        btnNativeComposer.setAttribute('aria-pressed', saved.nativeComposerVisible ? 'true' : 'false')
        settingNativeComposerVisible.checked = saved.nativeComposerVisible
      })
      .catch((error) => {
        console.error('[AIChatRoom chat] setting native composer visibility failed', error)
      })
  })
  settingPromptKind.addEventListener('change', () => {
    syncCurrentPromptDraft()
    selectedPromptTemplateKey = settingPromptKind.value as UserPromptTemplateKey
    renderPromptTemplateEditor()
  })
  settingPromptTemplate.addEventListener('input', () => {
    promptTemplateCustomizationDrafts[selectedPromptTemplateKey] = true
  })
  btnResetPromptTemplate.addEventListener('click', () => {
    settingPromptTemplate.value = getDefaultUserPromptTemplates(settingLanguage.value as UserLanguage)[selectedPromptTemplateKey]
    promptTemplateCustomizationDrafts[selectedPromptTemplateKey] = false
    syncCurrentPromptDraft()
  })
  settingDiagnosticEnabled.addEventListener('change', () => {
    clearDiagnosticsWhenDisabled = !settingDiagnosticEnabled.checked
      && diagnosticEventCount > 0
      && confirm(t(userSettings.language, 'diagnostic.clearOnDisableConfirm'))
  })
  btnDiagnosticView.addEventListener('click', () => void viewDiagnostics().catch(reportDiagnosticUiFailure))
  btnDiagnosticCopyFailure.addEventListener('click', () => void copyLatestFailedDiagnostics().catch(reportDiagnosticUiFailure))
  btnDiagnosticDownload.addEventListener('click', () => void downloadDiagnostics().catch(reportDiagnosticUiFailure))
  btnDiagnosticClear.addEventListener('click', () => void clearDiagnostics().catch(reportDiagnosticUiFailure))
  btnHealthCheckRun.addEventListener('click', () => void runHealthCheck().catch(reportHealthCheckFailure))
  btnHealthCheckFixAll.addEventListener('click', () => void fixAllAutoFixable().catch(reportHealthCheckFailure))
  document.querySelectorAll<HTMLButtonElement>('.settings-nav-item[data-settings-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.settingsTab
      if (tab) selectSettingsTab(tab)
    })
  })
  settingsOverlay.addEventListener('mousedown', (e) => {
    if (e.target === settingsOverlay) closeSettings()
  })
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    if (atPopupOpen) {
      closeAtPopup()
      return
    }
    if (!panelSwitchMenu.hidden) {
      closePanelSwitchMenu()
      return
    }
    if (layoutPresetMenu && !layoutPresetMenu.hidden) {
      closeLayoutPresetMenu()
      return
    }
    if (!versionCheckOverlay.hidden) {
      closeVersionCheckDialog()
      return
    }
    if (!settingsOverlay.hidden) {
      closeSettings()
      return
    }
    if (!summaryOverlay.hidden) {
      closeSummaryDialog()
      return
    }
    if (!transferOverlay.hidden) {
      closeTransferDialog()
      return
    }
    if (!historyOverlay.hidden) {
      closeHistory()
      return
    }
    if (!conversationOverlay.hidden) {
      closeConversationHistory()
      return
    }
    if (promptOptimizationCoordinator.getState().phase.kind === 'previewing') {
      revertPromptOptimization()
      return
    }
    if (!updateNoticeOverlay.hidden) return
    if (panelExpandController.handleEscape(false)) e.preventDefault()
  })

  // 图片按钮 + 移除按钮
  btnImage.addEventListener('click', onImageClick)
  btnImageRemove.addEventListener('click', clearAttachment)
  fileInput.addEventListener('change', onFileInputChange)

  btnRefresh.addEventListener('click', () => void runReconnectAllStatuses())
  document.querySelectorAll<HTMLElement>('.status-item[data-platform]').forEach((item) => {
    item.addEventListener('click', () => {
      if (item.dataset.retryable !== 'true') return
      const platform = item.dataset.platform as AIPlatform | undefined
      if (platform) void reconnectSinglePlatform(platform)
    })
  })
}

// ---------- 启动 ----------
window.addEventListener('DOMContentLoaded', () => {
  console.log('[AIChatRoom chat] ready')
  void (async () => {
    await initializeSettings()
    promptOptimizationConfig = await getStoredPromptOptimizationConfig()
    updatePromptOptimizationButtonState()
    syncComposerTextboxSlotHeight()
    // 本地缓存里还没有远端配置(比如后台的首次拉取还没跑完/失败了),主动催一次,
    // 不然优化按钮会一直卡在"配置未知"态,显示的是通用文案而不是真实原因。
    if (!promptOptimizationConfig) {
      chrome.runtime.sendMessage({ type: 'selector-config:refresh' }, async () => {
        if (chrome.runtime.lastError) return
        promptOptimizationConfig = await getStoredPromptOptimizationConfig()
        updatePromptOptimizationButtonState()
      })
    }
    settingsVersion.textContent = formatDisplayVersion(chrome.runtime.getManifest())
    setupPanelGridResizeObserver()
    setupOpenButtons()
    setupPanelExpandButtons()
    setupPanelSwitchButtons()
    setupPanelCloseButtons()
    setupTransferButtons()
    bindEvents()
    await showExtensionUpdateNotice({
      overlay: updateNoticeOverlay,
      message: updateNoticeMessage,
      acknowledgeButton: btnUpdateNoticeAcknowledge,
      changelogButton: btnUpdateNoticeChangelog,
      onViewChangelog: () => openSettings('changelog'),
      language: userSettings.language,
      storage: chrome.storage.local,
    }).catch((e) => console.warn('[ChatDuel] failed to show extension update notice', e))
    await bootstrap()
    // 状态条不在刷新后自动恢复（AC13）：已落盘的失败记录仍可通过历史详情的重试入口恢复。
  })()
})
