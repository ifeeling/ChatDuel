// 问题发送协调器（领域词见 CONTEXT.md；边界决策见 docs/adr/0003）。
//
// 目标：把「问题发送」的编排从页面主文件收拢到这个深模块——页面只通过
// 提交入口与事件订阅和它交互，投递计划、会话记录、诊断、结果映射等
// 全部收进实现内部。
//
// 票 1（预重构）先收拢了提问发送、总结、总结重试三处共用的构件：
//   - 「结果→面板状态」映射：单一实现，页面负责翻译文案键与渲染；
//   - 回答收集基础依赖装配：计时、基线、读取与历史存储的默认实现。
//
// 票 2（Issue #30）接管提问发送路径：
//   - 页面提交入口走 submitFromComposer（门禁：总结互斥 / 队列暂停 / 入队 / 立即发送）；
//   - 队列补发（含任务结束后的自动补发）走 dispatchQueued；
//   - 投递计划、诊断上下文、发送锁起锁、会话记录、回答收集任务装配与收尾、
//     队列转移、会话网址快照全部收进实现内部；
//   - 协调器不触碰 DOM、不查文案：只播报语义事件，翻译与渲染由页面负责。
//
// 票 3（Issue #12）在 dispatch 最前面插入发送前风险扫描（本地规则，见
// pre-send-risk-scan.ts）：命中时播报一次 warn 级 toast，不阻断发送。

import type { AIPlatform, ConversationEntry, Session, SessionAttachment } from '../types'
import {
  buildAttachmentDeliveryPlan,
  buildInlineTextPrompt,
  type PreparedAttachment,
} from '../lib/file-handler'
import { createSessionRecord } from '../lib/session-record'
import {
  isPlatformStateSafeToResume,
  pauseReasonFor,
  type PendingQuestion,
  type PendingQuestionDraft,
  type PendingQuestionQueue,
  type QueuePauseReason,
} from '../lib/pending-question-queue'
import { dispatchPendingQuestion } from './pending-question-composer'
import { scanForSendRisk, type SendRiskFindingType } from '../lib/pre-send-risk-scan'
import { isSpecificConversationUrl } from '../lib/conversation-store'
import {
  createDiagnosticBatchId,
  createDiagnosticContext,
  createDiagnosticProducerId,
  createDiagnosticReporter,
} from '../lib/diagnostic-client'
import type { DiagnosticContext } from '../lib/diagnostic-types'
import { createResponseDiagnosticTracker } from './response-diagnostic'
import {
  runAnswerCollectionTask,
  type AnswerCollectionHistory,
  type AnswerCollectionPlatformResult,
  type AnswerCollectionRead,
  type AnswerCollectionSendResult,
  type AnswerCollectionTaskDependencies,
  type AnswerCollectionTaskResult,
} from '../lib/answer-collection-task'
import {
  iframeWriteResultTimeoutMs,
  routeTimeoutErrorCode,
  type ConversationStateResult,
  type PlatformCommunication,
  type ResponseReadResult,
} from './platform-communication'

/** 触发暂停前静默自动复核各轮等待间隔（默认最多 3 轮：2s -> 3s -> 3s）。 */
export const SILENT_RECHECK_RETRY_DELAYS_MS = [2_000, 3_000, 3_000] as const
/** 静默自动复核判定安全所需连续通过的只读探测次数（防思考/搜索切换瞬间的单次抖动误放）。 */
export const SILENT_RECHECK_REQUIRED_CONSECUTIVE_SAFE = 2
/** 暂停复核（静默/手动/观察到期）单次读取平台状态的超时时间（毫秒）。 */
export const PAUSE_RECHECK_READ_TIMEOUT_MS = 2_000
/** 「再观察 60 秒」观察窗口时长（毫秒）。 */
export const PAUSE_OBSERVATION_WINDOW_MS = 60_000

/** 一次面板状态更新：哪个平台、什么级别、哪条文案键。翻译与渲染由页面负责。 */
export interface PanelStatusUpdate {
  platform: AIPlatform
  level: 'ok' | 'warn' | 'err'
  messageKey: string
}

/** 发送阶段结算的单平台映射：成功→等待回答；失败→发送失败。 */
export function panelStatusForSendResult(
  result: Pick<AnswerCollectionSendResult, 'platform' | 'ok'>,
): PanelStatusUpdate {
  return result.ok
    ? { platform: result.platform, level: 'warn', messageKey: 'send.statusWaiting' }
    : { platform: result.platform, level: 'err', messageKey: 'send.statusFailed' }
}

/** 发送阶段结算的批量映射，保持输入顺序。 */
export function mapSendResultsToPanelStatuses(
  results: ReadonlyArray<Pick<AnswerCollectionSendResult, 'ok' | 'platform'>>,
): PanelStatusUpdate[] {
  return results.map((result) => panelStatusForSendResult(result))
}

/**
 * 回答收集结算的面板映射：
 * captured→完成；三类真正失败（超时/被打断/用户停止）→发送失败；
 * uncertain（platform 状态不确定，为安全起见暂不认定完成，不代表真的发送失败——
 * 语义上更接近 ai-arena `EXTRACT_STALE` 那类"还在等新内容"，不是发送失败）→
 * 单独一档警示级文案，不跟真正的失败共用同一句"发送失败"/错误红色样式；
 * 其它状态（observed-unsaved、send-failed）不改变面板，返回 null。
 */
export function mapSettledResultToPanelStatus(
  platform: AIPlatform,
  result: Pick<AnswerCollectionPlatformResult, 'status'> & { forceCaptured?: boolean },
): PanelStatusUpdate | null {
  if (result.status === 'captured') {
    // 强制完成只表示正文已写入历史，不代表平台确认停稳；禁止提前亮绿点「已完成」。
    if (result.forceCaptured === true) {
      return { platform, level: 'warn', messageKey: 'send.statusUncertain' }
    }
    return { platform, level: 'ok', messageKey: 'send.statusDone' }
  }
  if (result.status === 'uncertain') {
    return { platform, level: 'warn', messageKey: 'send.statusUncertain' }
  }
  if (
    result.status === 'capture-timeout'
    || result.status === 'capture-interrupted'
    || result.status === 'user-stopped'
  ) {
    return { platform, level: 'err', messageKey: 'send.statusFailed' }
  }
  return null
}

/** 平台开始回答（首次 streaming 或出现新回答文字）时的面板状态：切「回答中」。 */
export function responseStartedPanelStatus(platform: AIPlatform): PanelStatusUpdate {
  return { platform, level: 'warn', messageKey: 'send.statusResponding' }
}

export interface AnswerCollectionBaseDependenciesOptions {
  communication: Pick<PlatformCommunication, 'readConversationState' | 'readLastResponse'>
  history: AnswerCollectionHistory
}

/**
 * 回答收集基础依赖装配：提问发送、总结与总结重试共用。
 * read 优先使用会话状态里自带的最新回答，没有时再补读一次；
 * 读取报错时状态记为 error，超时与诊断错误码两侧合并（状态侧优先）。
 */
export function createAnswerCollectionBaseDependencies(
  options: AnswerCollectionBaseDependenciesOptions,
): Pick<AnswerCollectionTaskDependencies, 'now' | 'wait' | 'captureBaseline' | 'captureTurn' | 'read' | 'history'> {
  const read = async (platform: AIPlatform): Promise<AnswerCollectionRead> => {
    const state = await options.communication.readConversationState(platform, 1500)
    const responseRead: ResponseReadResult = state.lastResponse
      ? { text: state.lastResponse }
      : await options.communication.readLastResponse(platform, 1500)
    return {
      text: responseRead.text,
      status: responseRead.error ? 'error' : state.status,
      stopButtonDetected: state.stopButtonDetected,
      completionActionBarDetected: state.completionActionBarDetected,
      requestTimedOut: state.requestTimedOut || responseRead.requestTimedOut,
      diagnosticErrorCode: state.diagnosticErrorCode ?? responseRead.diagnosticErrorCode,
      assistantCount: state.assistantCount,
    }
  }
  return {
    now: () => Date.now(),
    wait: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
    captureBaseline: async (platform) => (
      await options.communication.readLastResponse(platform, 1500)
    ).text,
    captureTurn: async (platform) => (
      await options.communication.readConversationState(platform, 1500)
    ).assistantCount,
    read,
    history: options.history,
  }
}

// ---------- 票 2：提问发送编排 ----------

/** 提示级别：与页面 toast 的四种视觉级别一致。 */
export type CoordinatorToastLevel = 'info' | 'success' | 'warn' | 'err'

/**
 * 语义提示事件：协调器只描述「要提示什么」，翻译与渲染由页面负责。
 * - text：动态文本（如平台返回的错误串），页面原样展示；
 * - messageKey：文案键，页面用 t()/uiText() 翻译；
 * - params：文案键带的参数（走页面的参数替换翻译）。
 * text 与 messageKey 同时存在时，页面优先展示 text（动态错误串优先于兜底文案键）。
 */
export interface CoordinatorToast {
  level: CoordinatorToastLevel
  durationMs: number
  text?: string
  messageKey?: string
  params?: Record<string, string | number>
}

/** 发送锁端口：页面把现有发送锁包装函数绑上来，协调器只按阶段调用。 */
export interface SendLockPort {
  begin(targets: AIPlatform[]): void
  markSubmitted(): void
  finishPlatform(platform: AIPlatform): void
  resetUi(): void
}

/** 页面提交的问题输入：text 为输入框原值（入队逐字保存；立即发送内部 trim 后投递）。 */
export interface QuestionComposerInput {
  text: string
  targets: AIPlatform[]
  attachment: PreparedAttachment | null
}

export type QuestionSubmitRejectionReason =
  | 'summary-running'
  | `queue-paused:${QueuePauseReason}`
  | 'enqueue-failed'
  | 'empty-composer'
  | 'no-text-targets'
  | 'dispatch-not-started'

export type QuestionSubmitOutcome =
  | { kind: 'dispatched' }
  | { kind: 'enqueued' }
  | { kind: 'rejected'; reason?: QuestionSubmitRejectionReason }

/** 入队端口草稿：不含 text（入队实现直接读输入框原值，保证逐字一致）。 */
export type ComposerEnqueueDraft = Omit<PendingQuestionDraft, 'text'>

/** 内部投递输入：text 已 trim，直接作为提示词与会话标题。 */
interface InternalDispatchInput {
  text: string
  targets: AIPlatform[]
  attachment: PreparedAttachment | null
  clearComposerOnSendComplete: boolean
  taskAlreadyStarted: boolean
  sessionId?: string
  taskId?: string
}

export interface QuestionSendCoordinatorDependencies {
  /** 平台通信：投递、读取与取得会话网址。 */
  communication: Pick<
    PlatformCommunication,
    'writeAndSend' | 'routeFor' | 'readConversationState' | 'readLastResponse' | 'readConversationUrl'
  >
  /** 本机历史存储（会话记录读写）。 */
  history: AnswerCollectionHistory
  /** 待发送问题队列：任务位、暂停与恢复的状态机。 */
  queue: PendingQuestionQueue
  /** 发送锁端口。 */
  sendLock: SendLockPort
  /** 总结任务是否在运行（发送门禁用；不搬总结编排本身）。 */
  isSummaryRunning(): boolean
  /** 诊断上报是否启用。 */
  isDiagnosticEnabled(): boolean
  /** 平台是否支持 iframe 嵌入（会话网址快照过滤用）。 */
  supportsEmbed(platform: AIPlatform): boolean
  /** 平台展示名（手动上传提示里的平台列表用）。 */
  getPlatformLabel(platform: AIPlatform): string
  /** 发送前风险扫描命中类型的展示名（风险提示文案用）。 */
  getRiskFindingLabel(type: SendRiskFindingType): string
  /** 当前平台顺序（写入官网会话记录）。 */
  getPlatformOrder(): AIPlatform[]
  /** 会话标题压缩（空标题的兜底文案由页面翻译）。 */
  compactConversationTitle(title: string): string
  /** 官网会话记录落盘。 */
  saveConversationEntry(entry: ConversationEntry): Promise<unknown>
  /** 入队端口：页面实现继续读输入框原值并在成功时清附件。 */
  enqueueFromComposer(draft: ComposerEnqueueDraft): ReturnType<PendingQuestionQueue['enqueue']>
  // ---------- 语义事件 ----------
  /** 面板状态更新：页面翻译文案键并渲染。 */
  onPanelStatus(update: PanelStatusUpdate): void
  /** 提示：页面翻译文案键/参数后调 toast。 */
  onToast(toast: CoordinatorToast): void
  /** 立即发送路径发送阶段结算后触发：页面清输入框与附件。 */
  onComposerConsumed(): void
  /** 队列被协调器变动后触发：页面重绘队列区。 */
  onQueueChanged(): void
  /** 任务结束而历史未保存：页面暂存会话并保留既有日志。 */
  onHistoryUnsaved(payload: { taskId: string; session: Session }): void
  /** 平台当前是否仍开启（用于剔除已关闭面板，避免复核触发后台重载）。 */
  isPlatformEnabled?(platform: AIPlatform): boolean
  // ---------- 仅测试用的计时覆盖，生产默认使用真实计时 ----------
  now?(): number
  wait?(milliseconds: number): Promise<void>
  setTimer?(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout>
  clearTimer?(id: ReturnType<typeof setTimeout>): void
}

export interface QuestionSendCoordinator {
  /**
   * 页面提交入口：先做发送门禁（总结互斥→拒绝；队列暂停→拒绝；
   * 有任务在收集→入队），否则立即发送。
   */
  submitFromComposer(input: QuestionComposerInput): Promise<QuestionSubmitOutcome>
  /**
   * 队列补发入口：跳过建任务，沿用问题自带的会话/任务标识，
   * 发送结算后不清输入框。供页面薄委托与内部自动补发共用。
   */
  dispatchQueued(question: PendingQuestion): Promise<boolean>
  /** 停止等待：暂停当前任务并打断回答收集；没有活动任务时返回 false。 */
  stopWaiting(): boolean
  /** 当前暂停态是否已通过检查且已过观察期，允许点击「恢复列表」。 */
  canResumeFromPause(): boolean
  /** 手动重新检查已暂停平台状态（单飞互斥；空队列安全时一步归位 idle）。 */
  recheckPausedPlatforms(): Promise<boolean>
  /** 开启 60 秒观察期并挂真实定时器，到期自动触发一次只读平台复核。 */
  requestObservation(): boolean
  /** 从暂停状态恢复队列；未通过检查或仍在观察期内时拒绝并提示。 */
  resumeFromPause(): boolean
  /** 面板被关闭/禁用时联动移出暂停目标，避免死锁与后台幽灵重载。 */
  handlePlatformDisabled(platform: AIPlatform): void
  /** 页面销毁时清理观察定时器与进行中的复核任务。 */
  dispose(): void
}

// File → base64 dataURL(给 iframe 端)
function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error ?? new Error('FileReader failed'))
    reader.readAsDataURL(file)
  })
}

/** 官网会话记录 id。 */
function conversationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `conversation-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** 待发送问题 id。 */
function queuedQuestionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `queued-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** 入队失败原因→提示（文案键、级别与时长与原页面逐条一致）。 */
function toastForEnqueueFailure(
  reason: 'attachments-too-large' | 'empty' | 'full' | 'no-targets',
): CoordinatorToast {
  const messageKey = reason === 'full'
    ? 'queue.full'
    : reason === 'attachments-too-large'
      ? 'queue.attachmentsTooLargeKept'
      : reason === 'no-targets'
        ? 'send.noTextTarget'
        : 'send.needTextOrAttachment'
  return { level: 'warn', durationMs: 5000, messageKey }
}

export function createQuestionSendCoordinator(
  deps: QuestionSendCoordinatorDependencies,
): QuestionSendCoordinator {
  // 当前回答收集任务的打断控制器；stopWaiting 用它打断收集循环与静默复核等待。
  let activeAbortController: AbortController | null = null
  // 单调递增代际号：任何新任务、观察、恢复、停止等待、关面板或销毁都递增，丢弃过期异步回调。
  let recoveryEpoch = 0
  // 是否已通过最近一次平台状态安全检查。
  let recheckPassed = false
  // 暂停复核单飞互斥 Promise，防止连点按钮并发发出多组状态查询。
  let recheckInFlight: Promise<boolean> | null = null
  // 「再观察 60 秒」真实定时器句柄。
  let observationTimerId: ReturnType<typeof setTimeout> | null = null
  // 本轮仍处于核验/不确定黄灯状态的平台集合，确认全部安全时统一切回绿灯「已完成」。
  const uncertainPanelPlatforms = new Set<AIPlatform>()

  const currentNow = () => (deps.now ? deps.now() : Date.now())
  const isPlatformEnabled = (platform: AIPlatform) => (
    deps.isPlatformEnabled ? deps.isPlatformEnabled(platform) : true
  )
  const setTimerFn = deps.setTimer ?? ((callback: () => void, ms: number) => globalThis.setTimeout(callback, ms))
  const clearTimerFn = deps.clearTimer ?? ((id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id))

  function waitCancellable(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve()
    if (deps.wait) {
      return new Promise<void>((resolve) => {
        let settled = false
        const onAbort = () => {
          if (settled) return
          settled = true
          resolve()
        }
        signal.addEventListener('abort', onAbort, { once: true })
        Promise.resolve(deps.wait!(milliseconds)).then(
          () => {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', onAbort)
            resolve()
          },
          () => {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', onAbort)
            resolve()
          },
        )
      })
    }
    return new Promise<void>((resolve) => {
      let settled = false
      const onAbort = () => {
        if (settled) return
        settled = true
        clearTimerFn(timerId)
        resolve()
      }
      const timerId = setTimerFn(() => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, milliseconds)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  function clearObservationTimer(): void {
    if (observationTimerId === null) return
    clearTimerFn(observationTimerId)
    observationTimerId = null
  }

  function cancelRecovery(resetRecheckPassed = true): void {
    recoveryEpoch += 1
    clearObservationTimer()
    recheckInFlight = null
    if (resetRecheckPassed) recheckPassed = false
  }

  function markUncertainPanelsDone(): void {
    for (const platform of uncertainPanelPlatforms) {
      if (!isPlatformEnabled(platform)) continue
      deps.onPanelStatus({
        platform,
        level: 'ok',
        messageKey: 'send.statusDone',
      })
    }
    uncertainPanelPlatforms.clear()
  }

  function stripDisabledPausedTargets(): AIPlatform[] {
    const snapshot = deps.queue.snapshot()
    const enabled: AIPlatform[] = []
    for (const platform of snapshot.pausedTargetPlatforms) {
      if (isPlatformEnabled(platform)) {
        enabled.push(platform)
      } else {
        deps.queue.removePausedTargetPlatform(platform)
        uncertainPanelPlatforms.delete(platform)
      }
    }
    return enabled
  }

  function canRunSilentForceCaptureRecheck(
    result: AnswerCollectionTaskResult,
    abortController: AbortController,
  ): boolean {
    if (abortController.signal.aborted) return false
    if (deps.queue.snapshot().pauseReason) return false
    if (pauseReasonFor(result) !== 'uncertain') return false
    if (result.historyStatus !== 'saved') return false
    const targets = result.session.targetPlatforms
    if (targets.length === 0) return false
    let hasForceCaptured = false
    for (const platform of targets) {
      const platformResult = result.platforms[platform]
      if (!platformResult || (platformResult.status !== 'captured' && platformResult.status !== 'send-failed')) {
        return false
      }
      if (platformResult.status === 'captured' && platformResult.forceCaptured === true) {
        hasForceCaptured = true
      }
    }
    return hasForceCaptured
  }

  function buildClearedForceCaptureResult(
    result: AnswerCollectionTaskResult,
  ): AnswerCollectionTaskResult {
    const platforms: Partial<Record<AIPlatform, AnswerCollectionPlatformResult>> = {}
    for (const [key, value] of Object.entries(result.platforms) as Array<[
      AIPlatform,
      AnswerCollectionPlatformResult | undefined,
    ]>) {
      if (!value) continue
      if (value.status === 'captured' && value.forceCaptured === true) {
        platforms[key] = { status: 'captured', text: value.text }
      } else {
        platforms[key] = value
      }
    }
    return { ...result, platforms }
  }

  function settleSafeRecheck(epoch: number): boolean {
    if (epoch !== recoveryEpoch) return false
    const snapshot = deps.queue.snapshot()
    if (snapshot.status !== 'paused' || !snapshot.pauseReason || snapshot.pauseReason === 'history-unsaved') {
      return false
    }
    markUncertainPanelsDone()
    const now = currentNow()
    const observationElapsed = snapshot.resumeBlockedUntil === null || now >= snapshot.resumeBlockedUntil
    if (snapshot.items.length === 0 && observationElapsed) {
      clearObservationTimer()
      deps.queue.resume(now)
      recheckPassed = false
      deps.onQueueChanged()
      deps.onToast({ level: 'success', durationMs: 3000, messageKey: 'queue.recheckAutoResumed' })
      return true
    }
    recheckPassed = true
    deps.onQueueChanged()
    deps.onToast({ level: 'success', durationMs: 4000, messageKey: 'queue.recheckClear' })
    return true
  }

  function runPauseRecheck(source: 'manual' | 'observation' | 'panel-close'): Promise<boolean> {
    if (recheckInFlight) return recheckInFlight
    const snapshot = deps.queue.snapshot()
    if (snapshot.status !== 'paused' || !snapshot.pauseReason || snapshot.pauseReason === 'history-unsaved') {
      return Promise.resolve(false)
    }
    const epoch = recoveryEpoch
    const platforms = stripDisabledPausedTargets()
    if (platforms.length === 0) {
      return Promise.resolve(settleSafeRecheck(epoch))
    }
    const promise = (async () => {
      try {
        const entries = await Promise.all(
          platforms.map(async (platform) => [
            platform,
            await deps.communication.readConversationState(platform, PAUSE_RECHECK_READ_TIMEOUT_MS),
          ] as const),
        )
        if (epoch !== recoveryEpoch) return false
        const currentSnapshot = deps.queue.snapshot()
        if (
          currentSnapshot.status !== 'paused'
          || !currentSnapshot.pauseReason
          || currentSnapshot.pauseReason === 'history-unsaved'
        ) {
          return false
        }
        const stillEnabledStates: ConversationStateResult[] = []
        for (const [platform, state] of entries) {
          if (isPlatformEnabled(platform)) {
            stillEnabledStates.push(state)
          } else {
            deps.queue.removePausedTargetPlatform(platform)
            uncertainPanelPlatforms.delete(platform)
          }
        }
        if (stillEnabledStates.length === 0 || isPlatformStateSafeToResume(stillEnabledStates)) {
          return settleSafeRecheck(epoch)
        }
        recheckPassed = false
        deps.onQueueChanged()
        if (source !== 'panel-close') {
          deps.onToast({ level: 'warn', durationMs: 6000, messageKey: 'queue.recheckGenerating' })
        }
        return false
      } finally {
        if (epoch === recoveryEpoch) {
          recheckInFlight = null
        }
      }
    })()
    recheckInFlight = promise
    return promise
  }

  async function runSilentForceCaptureRecheck(
    result: AnswerCollectionTaskResult,
    abortController: AbortController,
    epoch: number,
  ): Promise<{
    aborted: boolean
    passed: boolean
    consecutiveSafeByPlatform: Map<AIPlatform, number>
    textGrewPlatforms: Set<AIPlatform>
  }> {
    const forceCapturedTargets: AIPlatform[] = []
    const forceCapturedTexts = new Map<AIPlatform, string>()
    for (const platform of result.session.targetPlatforms) {
      const platformResult = result.platforms[platform]
      if (platformResult?.status === 'captured' && platformResult.forceCaptured === true) {
        forceCapturedTargets.push(platform)
        forceCapturedTexts.set(platform, platformResult.text.trim())
      }
    }
    const consecutiveSafeByPlatform = new Map<AIPlatform, number>()
    const passedForcePlatforms = new Set<AIPlatform>()
    const textGrewPlatforms = new Set<AIPlatform>()
    let hardStop = false
    let silentPassed = false

    for (const delayMs of SILENT_RECHECK_RETRY_DELAYS_MS) {
      await waitCancellable(delayMs, abortController.signal)
      if (abortController.signal.aborted || epoch !== recoveryEpoch) {
        return { aborted: true, passed: false, consecutiveSafeByPlatform, textGrewPlatforms }
      }
      // 仅轮询仍在启用且尚未连续 2 轮安全的 forceCaptured 平台
      const pendingForceTargets = forceCapturedTargets.filter(
        (platform) => isPlatformEnabled(platform) && !passedForcePlatforms.has(platform),
      )
      if (pendingForceTargets.length === 0) {
        silentPassed = true
        break
      }
      const entries = await Promise.all(
        pendingForceTargets.map(async (platform) => [
          platform,
          await deps.communication.readConversationState(platform, PAUSE_RECHECK_READ_TIMEOUT_MS),
        ] as const),
      )
      if (abortController.signal.aborted || epoch !== recoveryEpoch) {
        return { aborted: true, passed: false, consecutiveSafeByPlatform, textGrewPlatforms }
      }
      const stillEnabledStates: ConversationStateResult[] = []
      for (const [platform, state] of entries) {
        if (!isPlatformEnabled(platform)) continue
        stillEnabledStates.push(state)
        const capturedText = forceCapturedTexts.get(platform)
        const observed = state.lastResponse?.trim() ?? ''
        const grew = capturedText !== undefined && observed.length > 0 && observed !== capturedText
        if (grew) {
          textGrewPlatforms.add(platform)
          consecutiveSafeByPlatform.set(platform, 0)
        } else if (isPlatformStateSafeToResume([state])) {
          const streak = (consecutiveSafeByPlatform.get(platform) ?? 0) + 1
          consecutiveSafeByPlatform.set(platform, streak)
          if (streak >= SILENT_RECHECK_REQUIRED_CONSECUTIVE_SAFE) {
            passedForcePlatforms.add(platform)
          }
        } else {
          consecutiveSafeByPlatform.set(platform, 0)
        }
      }
      // 防误发保险 1：forceCaptured 平台正文继续增长或变化，立即中止静默自愈并进入暂停。
      if (textGrewPlatforms.size > 0) {
        hardStop = true
        break
      }
      // 防误发保险 2：确定性异常（未登录 / 官方页不可用）立即短路止损。
      if (stillEnabledStates.some((state) => (
        state.needsLogin === true || state.diagnosticErrorCode === 'official-tab-unavailable'
      ))) {
        hardStop = true
        break
      }
      // 防误发保险 3：所有启用中的 forceCaptured 平台均已连续 2 轮安全，才允许静默放行。
      const remainingEnabled = forceCapturedTargets.filter(
        (platform) => isPlatformEnabled(platform) && !passedForcePlatforms.has(platform),
      )
      if (remainingEnabled.length === 0) {
        silentPassed = true
        break
      }
    }

    return {
      aborted: false,
      passed: silentPassed && !hardStop,
      consecutiveSafeByPlatform,
      textGrewPlatforms,
    }
  }

  // ---------- 会话网址快照 ----------
  // 发送结算后延时两次拍摄会话网址，落盘为官网会话记录。
  async function saveConversationSnapshot(title: string, platforms: AIPlatform[]): Promise<void> {
    const entries = await Promise.all(
      platforms.map(async (platform) => {
        if (platform === 'deepseek') {
          const url = await deps.communication.readConversationUrl('deepseek', 2000)
          return [platform, url] as const
        }
        return [platform, await deps.communication.readConversationUrl(platform)] as const
      }),
    )
    const platformUrls = Object.fromEntries(
      entries.filter(([platform, url]) => isSpecificConversationUrl(platform, url)),
    ) as Partial<Record<AIPlatform, string>>
    if (Object.keys(platformUrls).length === 0) return

    await deps.saveConversationEntry({
      id: conversationId(),
      title: deps.compactConversationTitle(title),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      enabledPlatforms: platforms,
      platformOrder: deps.getPlatformOrder(),
      platformUrls,
    })
  }

  function scheduleConversationSnapshot(title: string, platforms: AIPlatform[]): void {
    const activeTargets = platforms.filter((platform) => deps.supportsEmbed(platform))
    if (activeTargets.length === 0) return
    setTimeout(() => void saveConversationSnapshot(title, activeTargets), 1500)
    setTimeout(() => void saveConversationSnapshot(title, activeTargets), 4500)
  }

  // ---------- 投递 ----------
  async function dispatch(input: InternalDispatchInput): Promise<boolean> {
    const text = input.text
    let targets = [...input.targets]
    const attachment = input.attachment

    // 发送前风险扫描：只提醒，不阻断发送（本地规则扫描，见 pre-send-risk-scan.ts）。
    const riskFindings = scanForSendRisk(text)
    if (riskFindings.length > 0) {
      const labels = [...new Set(riskFindings.map((finding) => finding.type))]
        .map((type) => deps.getRiskFindingLabel(type))
        .join(' / ')
      deps.onToast({ level: 'warn', durationMs: 6000, messageKey: 'send.riskDetected', params: { labels } })
    }

    const deliveryPlan = buildAttachmentDeliveryPlan(
      targets,
      attachment?.classification ?? null,
      text.length > 0,
    )
    targets = deliveryPlan.sendTargets
    if (attachment?.classification.handling === 'file-upload') {
      if (deliveryPlan.manualUploadTargets.length > 0) {
        const labels = deliveryPlan.manualUploadTargets
          .map((platform) => deps.getPlatformLabel(platform))
          .join(' / ')
        deps.onToast({
          level: 'warn',
          durationMs: 6000,
          messageKey: text.length > 0 ? 'send.manualUploadWithText' : 'send.manualUploadOnly',
          params: { labels },
        })
      }
      if (targets.length === 0) {
        deps.onToast({ level: 'warn', durationMs: 6000, messageKey: 'send.noUploadTarget' })
        return false
      }
    }

    const diagnosticContexts: Partial<Record<AIPlatform, DiagnosticContext>> = {}
    if (deps.isDiagnosticEnabled()) {
      const batchId = createDiagnosticBatchId()
      for (const platform of targets) diagnosticContexts[platform] = createDiagnosticContext(batchId)
    }

    deps.sendLock.begin(targets)
    targets.forEach((platform) => deps.onPanelStatus({
      platform,
      level: 'warn',
      messageKey: 'send.statusSending',
    }))

    // 1. 准备附件:上传类转 dataURL,文本类拼进 prompt。
    let imageDataUrl: string | undefined
    let imageMime: string | undefined
    let imageName: string | undefined
    let textToSend = text
    if (attachment?.classification.handling === 'inline-text') {
      textToSend = buildInlineTextPrompt(attachment.file.name, attachment.textContent ?? '', text)
    }
    if (attachment?.classification.handling === 'file-upload') {
      try {
        imageDataUrl = await fileToDataUrl(attachment.file)
        imageMime = attachment.file.type
        imageName = attachment.file.name
      } catch (e) {
        console.error('[AIChatRoom chat] failed to read file as data URL', e)
      }
    }

    const attachments: SessionAttachment[] = attachment
      ? [{
          id: `attachment-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          name: attachment.file.name,
          mime: attachment.file.type,
          size: attachment.file.size,
          kind: attachment.classification.kind,
          handling: attachment.classification.handling,
          inlinedText: attachment.classification.handling === 'inline-text' ? attachment.textContent : undefined,
          uploadStatus: attachment.classification.handling === 'file-upload' ? 'pending' : undefined,
        }]
      : []

    const currentSession = createSessionRecord({
      id: input.sessionId,
      prompt: text,
      sentPrompt: textToSend,
      targetPlatforms: targets,
      attachments,
    })
    const taskId = input.taskId ?? `answer-collection-${currentSession.id}`
    if (!input.taskAlreadyStarted && !deps.queue.startTask(taskId, targets)) {
      deps.sendLock.resetUi()
      return false
    }
    cancelRecovery(true)
    uncertainPanelPlatforms.clear()
    const abortController = new AbortController()
    activeAbortController = abortController
    const deferredForceCapturedPlatforms = new Set<AIPlatform>()
    deps.onQueueChanged()
    const sentAttachmentHandling = attachment?.classification.handling

    void runAnswerCollectionTask(
      {
        id: taskId,
        session: currentSession,
        signal: abortController.signal,
      },
      {
        ...createAnswerCollectionBaseDependencies({
          communication: deps.communication,
          history: deps.history,
        }),
        ...(deps.now ? { now: deps.now } : {}),
        ...(deps.wait ? { wait: deps.wait } : {}),
        send: async (platform) => {
          const shouldUploadFile = deliveryPlan.autoUploadTargets.includes(platform)
          const diagnosticContext = diagnosticContexts[platform]
          const reporter = diagnosticContext
            ? createDiagnosticReporter(
              diagnosticContext,
              platform,
              createDiagnosticProducerId('chat-ui'),
            )
            : undefined
          const route = deps.communication.routeFor(platform)
          reporter?.emit({
            component: 'chat-ui',
            operation: 'route-select',
            stage: 'routed',
            eventStatus: 'succeeded',
            route,
            inputCharacterCount: textToSend.length,
            hasAttachment: shouldUploadFile,
          })
          const result = await deps.communication.writeAndSend(platform, {
            text: textToSend,
            imageDataUrl: shouldUploadFile ? imageDataUrl : undefined,
            imageMime: shouldUploadFile ? imageMime : undefined,
            imageName: shouldUploadFile ? imageName : undefined,
            diagnostics: diagnosticContext,
          })
          if (!result.ok) {
            const timedOutWithoutReply = !result.error
            const terminalErrorCode = result.diagnosticErrorCode
              ?? (timedOutWithoutReply ? routeTimeoutErrorCode(route) : undefined)
            reporter?.emit({
              component: route === 'iframe' ? 'iframe-bridge' : 'official-tab',
              operation: 'result-return',
              stage: timedOutWithoutReply ? 'timed-out' : 'failed',
              eventStatus: timedOutWithoutReply ? 'timed-out' : 'failed',
              route,
              ...(terminalErrorCode
                ? {
                    runOutcome: timedOutWithoutReply ? 'timed-out' : 'failed',
                    errorCode: terminalErrorCode,
                    timeoutMs: route === 'iframe'
                      ? iframeWriteResultTimeoutMs({
                          imageDataUrl: shouldUploadFile ? imageDataUrl : undefined,
                        })
                      : undefined,
                  }
                : {}),
            })
          }
          return {
            platform,
            ok: result.ok,
            error: result.error,
          }
        },
        createDiagnosticTracker: (platform, startedAt) => {
          const context = diagnosticContexts[platform]
          if (!context) return undefined
          return createResponseDiagnosticTracker(
            createDiagnosticReporter(
              context,
              platform,
              createDiagnosticProducerId('response-capture'),
            ),
            startedAt,
          )
        },
        createHistoryReporter: (platform) => {
          const context = diagnosticContexts[platform]
          if (!context) return undefined
          return createDiagnosticReporter(
            context,
            platform,
            createDiagnosticProducerId('history-store'),
          )
        },
        onSendComplete: (results) => {
          deps.sendLock.markSubmitted()
          deps.onQueueChanged()
          for (const result of results) {
            deps.onPanelStatus(panelStatusForSendResult(result))
            if (!result.ok) {
              deps.sendLock.finishPlatform(result.platform)
            }
          }
          scheduleConversationSnapshot(
            text,
            results.filter((result) => result.ok).map((result) => result.platform),
          )

          const okCount = results.filter((result) => result.ok).length
          const firstError = results.find((result) => !result.ok && result.error)?.error
          if (sentAttachmentHandling === 'file-upload') {
            if (okCount === results.length && results.length > 0) {
              deps.onToast({ level: 'success', durationMs: 2500, messageKey: 'send.fileAllSent' })
            } else if (okCount > 0) {
              deps.onToast({ level: 'warn', durationMs: 6000, messageKey: 'send.filePartial' })
            } else {
              deps.onToast({
                level: 'err',
                durationMs: 6000,
                ...(firstError ? { text: firstError } : {}),
                messageKey: 'send.fileFailed',
              })
            }
          } else if (okCount === 0 && results.length > 0) {
            deps.onToast({
              level: 'err',
              durationMs: 3000,
              ...(firstError ? { text: firstError } : {}),
              messageKey: 'send.failed',
            })
          } else {
            deps.onToast({ level: 'success', durationMs: 1200, messageKey: 'send.success' })
          }

          if (input.clearComposerOnSendComplete) {
            deps.onComposerConsumed()
          }
        },
        onPlatformSettled: (platform, result) => {
          if (result.status === 'captured' && result.forceCaptured === true) {
            // 强制捕获期间保持核验态（非绿灯），暂缓释放发送锁，等待静默复核结算。
            deferredForceCapturedPlatforms.add(platform)
            uncertainPanelPlatforms.add(platform)
            deps.onPanelStatus({
              platform,
              level: 'warn',
              messageKey: 'send.statusVerifying',
            })
            return
          }
          if (result.status === 'uncertain') {
            uncertainPanelPlatforms.add(platform)
          }
          const update = mapSettledResultToPanelStatus(platform, result)
          if (update) {
            deps.onPanelStatus(update)
            deps.sendLock.finishPlatform(platform)
          }
        },
        // 平台首次进入 streaming，或任务首次观察到区别于发送前 baseline 的新回答文字时，
        // 统一由回答收集任务通知页面切换到「回答中」。
        onResponseStarted: (platform) => {
          deps.onPanelStatus(responseStartedPanelStatus(platform))
        },
      },
    ).then(async (result) => {
      const releaseDisabledTargets = () => {
        for (const platform of result.session.targetPlatforms) {
          if (!isPlatformEnabled(platform)) {
            deps.queue.removePausedTargetPlatform(platform)
            uncertainPanelPlatforms.delete(platform)
          }
        }
      }

      if (!canRunSilentForceCaptureRecheck(result, abortController)) {
        for (const platform of deferredForceCapturedPlatforms) {
          if (isPlatformEnabled(platform)) {
            deps.onPanelStatus({
              platform,
              level: 'warn',
              messageKey: 'send.statusUncertain',
            })
          } else {
            uncertainPanelPlatforms.delete(platform)
          }
          deps.sendLock.finishPlatform(platform)
        }
        if (activeAbortController === abortController) {
          activeAbortController = null
        }
        if (result.historyStatus === 'unsaved') {
          deps.onHistoryUnsaved({ taskId: result.id, session: result.session })
        }
        const transition = deps.queue.finishTask(taskId, result)
        if (transition.kind === 'paused') {
          recheckPassed = false
          releaseDisabledTargets()
        }
        deps.onQueueChanged()
        if (transition.kind === 'dispatch') {
          void redispatchQueued(transition.next, '[AIChatRoom chat] queued question failed to start')
        }
        return
      }

      const epoch = recoveryEpoch
      const outcome = await runSilentForceCaptureRecheck(result, abortController, epoch)
      if (activeAbortController === abortController) {
        activeAbortController = null
      }

      if (outcome.aborted) {
        for (const platform of deferredForceCapturedPlatforms) {
          if (isPlatformEnabled(platform)) {
            deps.onPanelStatus({
              platform,
              level: 'warn',
              messageKey: 'send.statusUncertain',
            })
          } else {
            uncertainPanelPlatforms.delete(platform)
          }
          deps.sendLock.finishPlatform(platform)
        }
        const transition = deps.queue.finishTask(taskId, result)
        if (transition.kind === 'paused') {
          recheckPassed = false
          releaseDisabledTargets()
        }
        deps.onQueueChanged()
        return
      }

      if (outcome.passed) {
        for (const platform of deferredForceCapturedPlatforms) {
          if (isPlatformEnabled(platform)) {
            deps.onPanelStatus({
              platform,
              level: 'ok',
              messageKey: 'send.statusDone',
            })
          }
          deps.sendLock.finishPlatform(platform)
        }
        uncertainPanelPlatforms.clear()
        const transition = deps.queue.finishTask(taskId, buildClearedForceCaptureResult(result))
        deps.onQueueChanged()
        if (transition.kind === 'dispatch') {
          void redispatchQueued(transition.next, '[AIChatRoom chat] queued question failed to start')
        }
        return
      }

      for (const platform of deferredForceCapturedPlatforms) {
        deps.sendLock.finishPlatform(platform)
        if (!isPlatformEnabled(platform)) {
          uncertainPanelPlatforms.delete(platform)
          continue
        }
        const safeStreak = outcome.consecutiveSafeByPlatform.get(platform) ?? 0
        if (
          !outcome.textGrewPlatforms.has(platform)
          && safeStreak >= SILENT_RECHECK_REQUIRED_CONSECUTIVE_SAFE
        ) {
          deps.onPanelStatus({
            platform,
            level: 'ok',
            messageKey: 'send.statusDone',
          })
          uncertainPanelPlatforms.delete(platform)
        } else {
          deps.onPanelStatus({
            platform,
            level: 'warn',
            messageKey: 'send.statusUncertain',
          })
        }
      }
      const transition = deps.queue.finishTask(taskId, result)
      if (transition.kind === 'paused') {
        recheckPassed = false
        releaseDisabledTargets()
      }
      deps.onQueueChanged()
    }).catch((error) => {
      if (activeAbortController === abortController) {
        activeAbortController = null
      }
      deps.queue.pauseForTaskFailure(taskId)
      deps.sendLock.resetUi()
      deps.onQueueChanged()
      console.error('[AIChatRoom chat] answer collection task failed', error)
    })
    return true
  }

  /** 队列转移后自动补发下一条（沿用入队时的会话/任务标识，失败时暂停并重置发送锁）。 */
  function redispatchQueued(next: PendingQuestion, failureMessage: string): Promise<void> {
    return dispatchPendingQuestion(deps.queue, next, (queuedInput) =>
      dispatch({
        text: queuedInput.text,
        targets: queuedInput.targets,
        attachment: queuedInput.attachment,
        clearComposerOnSendComplete: queuedInput.clearComposerOnSendComplete,
        taskAlreadyStarted: queuedInput.taskAlreadyStarted,
        sessionId: queuedInput.sessionId,
        taskId: queuedInput.taskId,
      })).catch((error) => {
      deps.sendLock.resetUi()
      deps.onQueueChanged()
      console.error(failureMessage, error)
    })
  }

  return {
    async submitFromComposer(input: QuestionComposerInput): Promise<QuestionSubmitOutcome> {
      // 发送门禁：总结互斥与队列暂停优先于入队/发送判断（与原页面顺序一致）。
      if (deps.isSummaryRunning()) {
        return { kind: 'rejected', reason: 'summary-running' }
      }
      const queueSnapshot = deps.queue.snapshot()
      if (queueSnapshot.status === 'paused' && queueSnapshot.pauseReason) {
        return { kind: 'rejected', reason: `queue-paused:${queueSnapshot.pauseReason}` }
      }
      if (queueSnapshot.activeTaskId) {
        const id = queuedQuestionId()
        const enqueueResult = deps.enqueueFromComposer({
          id,
          taskId: `answer-collection-${id}`,
          targetPlatforms: input.targets,
          attachment: input.attachment,
        })
        if (!enqueueResult.ok) {
          deps.onToast(toastForEnqueueFailure(enqueueResult.reason))
          return { kind: 'rejected', reason: 'enqueue-failed' }
        }
        deps.onQueueChanged()
        deps.onToast({ level: 'success', durationMs: 1800, messageKey: 'queue.added' })
        return { kind: 'enqueued' }
      }

      // 与原页面顺序一致：空内容 / 无文本目标在门禁与入队分支之后才检查。
      const trimmedText = input.text.trim()
      if (!trimmedText && !input.attachment) {
        return { kind: 'rejected', reason: 'empty-composer' }
      }
      if (input.targets.length === 0) {
        return { kind: 'rejected', reason: 'no-text-targets' }
      }

      const dispatched = await dispatch({
        text: trimmedText,
        targets: input.targets,
        attachment: input.attachment,
        clearComposerOnSendComplete: true,
        taskAlreadyStarted: false,
      })
      return dispatched
        ? { kind: 'dispatched' }
        : { kind: 'rejected', reason: 'dispatch-not-started' }
    },

    async dispatchQueued(question: PendingQuestion): Promise<boolean> {
      return dispatch({
        text: question.text,
        targets: [...question.targetPlatforms],
        attachment: question.attachment ?? null,
        clearComposerOnSendComplete: false,
        taskAlreadyStarted: true,
        sessionId: question.id,
        taskId: question.taskId,
      })
    },

    stopWaiting(): boolean {
      const taskId = deps.queue.snapshot().activeTaskId
      if (!taskId || !deps.queue.pauseForUserStop(taskId)) return false
      cancelRecovery(true)
      activeAbortController?.abort()
      return true
    },

    canResumeFromPause(): boolean {
      const snapshot = deps.queue.snapshot()
      if (snapshot.status !== 'paused' || !snapshot.pauseReason) return false
      const now = currentNow()
      return recheckPassed
        && (snapshot.resumeBlockedUntil === null || now >= snapshot.resumeBlockedUntil)
    },

    recheckPausedPlatforms(): Promise<boolean> {
      return runPauseRecheck('manual')
    },

    requestObservation(): boolean {
      const snapshot = deps.queue.snapshot()
      if (snapshot.status !== 'paused' || !snapshot.pauseReason || snapshot.pauseReason === 'history-unsaved') {
        return false
      }
      cancelRecovery(true)
      if (!deps.queue.requestObservation(PAUSE_OBSERVATION_WINDOW_MS, currentNow())) {
        return false
      }
      const scheduledEpoch = recoveryEpoch
      observationTimerId = setTimerFn(() => {
        observationTimerId = null
        if (scheduledEpoch !== recoveryEpoch) return
        void runPauseRecheck('observation')
      }, PAUSE_OBSERVATION_WINDOW_MS)
      deps.onQueueChanged()
      return true
    },

    resumeFromPause(): boolean {
      const snapshot = deps.queue.snapshot()
      if (!snapshot.pauseReason) return false
      const now = currentNow()
      if (snapshot.resumeBlockedUntil !== null && now < snapshot.resumeBlockedUntil) {
        const seconds = Math.ceil((snapshot.resumeBlockedUntil - now) / 1000)
        deps.onToast({
          level: 'warn',
          durationMs: 3000,
          messageKey: 'queue.resumeBlocked',
          params: { seconds },
        })
        return false
      }
      if (!recheckPassed) {
        deps.onToast({
          level: 'warn',
          durationMs: 3000,
          messageKey: 'queue.resumeNeedRecheck',
        })
        return false
      }
      cancelRecovery(true)
      const transition = deps.queue.resume(now)
      deps.onQueueChanged()
      if (transition.kind === 'dispatch') {
        void redispatchQueued(
          transition.next,
          '[AIChatRoom chat] queued question failed to start on resume',
        )
      }
      return transition.kind !== 'ignored'
    },

    handlePlatformDisabled(platform: AIPlatform): void {
      uncertainPanelPlatforms.delete(platform)
      const removed = deps.queue.removePausedTargetPlatform(platform)
      const snapshot = deps.queue.snapshot()
      if (snapshot.status !== 'paused' || !snapshot.pauseReason || snapshot.pauseReason === 'history-unsaved') {
        return
      }
      if (!removed) return
      const remaining = stripDisabledPausedTargets()
      if (remaining.length === 0) {
        cancelRecovery(true)
        settleSafeRecheck(recoveryEpoch)
        return
      }
      if (recheckInFlight) {
        cancelRecovery(false)
      }
      void runPauseRecheck('panel-close')
    },

    dispose(): void {
      cancelRecovery(true)
      activeAbortController?.abort()
      activeAbortController = null
      uncertainPanelPlatforms.clear()
    },
  }
}
