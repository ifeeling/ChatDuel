export type ChangelogLocale = 'zh-CN' | 'en-US'

export interface ChangelogEntryRecord {
  version: string
  date: string
  title: Record<ChangelogLocale, string>
  items: Record<ChangelogLocale, readonly string[]>
}

export interface LocalizedChangelogEntry {
  version: string
  date: string
  title: string
  items: readonly string[]
}

export interface ChangelogDateParts {
  monthDay: string
  year: string
}

// 仅收录已正式发布到 Chrome 应用市场的版本里程碑（倒序，面向普通用户）。
export const CHANGELOG_ENTRIES: readonly ChangelogEntryRecord[] = [
  {
    version: '0.6.0',
    date: '2026-12-30',
    title: {
      'zh-CN': '新增 Kimi 支持与按需最小权限升级',
      'en-US': 'Kimi support & on-demand site permissions',
    },
    items: {
      'zh-CN': [
        '新增 Kimi 完整支持：支持文字对话、图片与 TXT/PDF 文档上传、跨 AI 转发、对比总结、官网会话恢复及隐藏官方输入区',
        '全部 6 家 AI 官网统一升级为「按需申请权限」模型：升级不再导致扩展被停用，提供页内一键批量授权、设置页极简权限说明以及撤权后自动清理脚本与规则',
        '优化切换 AI 菜单的高度与滚动条、泛化默认汇总意见模板以适配任意启用组合，并修复切换英文时未授权状态文案未同步刷新的小问题',
      ],
      'en-US': [
        'Added full Kimi support including text chat, image and TXT/PDF uploads, cross-AI forwarding, comparison summaries, official session recovery, and hiding the native input box.',
        'Migrated all 6 supported AI sites to on-demand permissions so upgrades no longer disable the extension, with one-click in-page batch grants, concise permission tooltips in Settings, and automatic cleanup when access is revoked.',
        'Made the panel switch menu scrollable, generalized the default opinion-digest summary template for any enabled AI combination, and fixed minor English UI refresh issues.',
      ],
    },
  },
  {
    version: '0.5.0',
    date: '2026-12-22',
    title: {
      'zh-CN': '原生界面开关、单面板放大与内置更新日志',
      'en-US': 'Native input toggle, panel expand & in-app changelog',
    },
    items: {
      'zh-CN': [
        '新增「原生界面」开关：可隐藏各 AI 官方网页自带的输入区，专注在底部共用输入框统一提问，随时一键切换显示',
        '支持单 AI 面板一键放大与还原，并统一了面板顶栏的操作图标样式，专注查看长回答更清爽',
        '扩展内新增「更新日志」页面，并可在设置页、版本号和升级提醒弹窗三处直达查看历史版本变化',
        '修复 Gemini 深度思考阶段误判完成或发送失败、发送后主输入框未回缩、多栏卡顿以及豆包回答误过滤等体验问题',
      ],
      'en-US': [
        'Added a Native UI toggle to hide official AI input boxes so you can focus on the shared composer, with one-click switching back anytime.',
        'Added one-click expand and restore for any single AI panel and unified top-bar action icons for cleaner reading.',
        'Added an in-app Changelog page reachable directly from Settings, the version badge, and the post-update notice dialog.',
        'Fixed Gemini deep-thinking completion and send-confirmation issues, composer auto-shrink after sending, multi-panel stalls, and Doubao answer filtering edge cases.',
      ],
    },
  },
  {
    version: '0.4.22',
    date: '2026-10-02',
    title: {
      'zh-CN': '修复 ChatGPT 改版失灵',
      'en-US': 'Fix ChatGPT after site redesign',
    },
    items: {
      'zh-CN': [
        '修复 ChatGPT 网页大改版后发不出消息、读不到回答的问题',
        '保留对新旧页面结构的兼容，避免页面灰度切换时再次失效',
        '将此前已通过线上配置热修复的规则直接内置到扩展中',
      ],
      'en-US': [
        'Fixed ChatGPT not receiving messages or capturing answers after its webpage redesign.',
        'Added compatibility for both the redesigned and previous ChatGPT page layouts.',
        'Bundled the same fix directly into the extension after the earlier live-config hotfix.',
      ],
    },
  },
  {
    version: '0.4.21',
    date: '2026-08-25',
    title: {
      'zh-CN': '全平台文件上传、平台体检、隐私提醒与分享卡',
      'en-US': 'All-platform file uploads, health check, safety scan & share cards',
    },
    items: {
      'zh-CN': [
        '发送前本地敏感信息提醒：本机识别常见密钥、身份证号、银行卡号和手机号并弹窗提醒，不拦截发送、不联网',
        '设置页新增「平台体检」：一键检查所有已显示 AI 的页面加载、通道连接与登录状态，并支持一键自动修复',
        '全 5 平台支持非图片文件自动上传：PDF、Word、Excel、Markdown、HTML 等常见文件不再只限图片',
        '历史记录并排对比与 HTML 分享卡导出：多 AI 回答改为横向并排展示，支持导出自带深色模式的分享卡',
        '回答记录质量提升：过滤思考过程避免混入正文，保留排版与数学公式，修复停止或超时后卡在「待回填」',
      ],
      'en-US': [
        'Local pre-send safety scan: warns locally for API keys, IDs, bank cards, or phone numbers—never blocks sending or uploads anything.',
        'Platform health check in Settings: one-click check of page load, connection, and login status for every visible AI, with auto-fix.',
        'Non-image file uploads across all 5 AIs: attach and auto-upload PDF, Word, Excel, Markdown, HTML, and most common files.',
        'Side-by-side history layout & HTML share card export: compare answers horizontally and export self-contained cards with dark mode.',
        'Cleaner saved answers: stopped leaking thinking text, preserved formatting and math formulas, and fixed pending-entry stalls.',
      ],
    },
  },
  {
    version: '0.4.20',
    date: '2026-08-20',
    title: {
      'zh-CN': '一键提示词优化与全新紧凑输入栏',
      'en-US': 'One-click prompt optimization & reworked input bar',
    },
    items: {
      'zh-CN': [
        '新增「提示词优化」：点一下即可把简短想法改写成更详细的提示词，支持直接修改或一键恢复原文，设置里可随时关闭',
        '底部输入栏全面重做：按钮改为简洁图标分列左右，输入区居中限宽、展开时以浮层上浮不再挤压 AI 面板',
        '补充完善隐私政策披露：明确说明提示词优化、DeepSeek 访问权限与检查更新请求的范围',
      ],
      'en-US': [
        'Added one-click Prompt Optimization in the shared input box to expand brief drafts, with instant revert and a toggle in Settings.',
        'Reworked the bottom composer with left/right icon toolbars, a centered overlay that expands without squeezing AI panels, and faster hover tips.',
        'Updated privacy disclosures to clearly document prompt optimization, DeepSeek access, and update checks.',
      ],
    },
  },
  {
    version: '0.4.19',
    date: '2026-08-06',
    title: {
      'zh-CN': '修复面板分割线重叠',
      'en-US': 'Fix overlapping panel dividers',
    },
    items: {
      'zh-CN': [
        '修复隐藏多个 AI 面板后，相邻面板之间出现多余粗分割线的显示问题',
        '优化内部提问派发与排队流程的稳定性，日常发送体验更一致',
      ],
      'en-US': [
        'Fixed extra thick divider lines appearing between visible AI panels when multiple panels were hidden.',
        'Improved internal send and queue reliability for more consistent multi-AI delivery.',
      ],
    },
  },
  {
    version: '0.4.18',
    date: '2026-08-04',
    title: {
      'zh-CN': '检查更新、新版帮助中心与总结失败恢复',
      'en-US': 'Check for updates, new Help center & summary recovery',
    },
    items: {
      'zh-CN': [
        '设置底栏新增「检查更新」与官网 / GitHub 入口：查看当前版本号并一键检测新版，发现更新时展示说明与下载入口',
        '重写「使用帮助」：整理为清晰的功能卡片，涵盖 @ 指定发送、待发送列表、附件、转发、四种总结模式、记录与官网会话',
        '完善对比总结与失败恢复：支持失败一键重发、未保存重存、结果不确定只读重查，修复勾选串项与重复保存',
        '新增扩展升级后的一次性刷新提醒：提醒手动刷新已打开的 AI 标签页，不擅自刷新用户页面',
      ],
      'en-US': [
        'Added Check for Updates plus website and GitHub links in the Settings footer, with a release-notes dialog when a new version is available.',
        'Rewrote the in-app Help tab into clear feature cards covering @-mentions, the queue, attachments, forwarding, summary modes, records, and official chats.',
        'Completed summary recovery (resend, resave, and read-only re-check) and fixed list selection and duplicate-save bugs.',
        'Added a one-time reminder after extension upgrades to refresh already-open AI tabs without reloading them automatically.',
      ],
    },
  },
  {
    version: '0.4.17',
    date: '2026-07-29',
    title: {
      'zh-CN': '待发送问题队列与带附件排队',
      'en-US': 'Pending question queue with attachments',
    },
    items: {
      'zh-CN': [
        '新增「待发送问题列表」：AI 回答时可继续提前写好后续问题，支持编辑、删除、拖动排序，结束后按顺序自动发送',
        '排队问题支持携带附件：发送前可查看、替换或移除队列中的图片和文件，提升 DeepSeek 带图多轮对话稳定性',
        '保护历史写入失败时的已收回答：即使本地保存出错也不再悄悄丢掉已抓到的回答',
        '修复部分平台已经开始出字但顶栏仍停在「等待回答」的状态滞留问题',
      ],
      'en-US': [
        'Added a pending question queue: draft, edit, delete, and reorder follow-up questions while AIs are still replying.',
        'Queued questions now support attachments with pre-send preview/replace/remove and better DeepSeek multi-turn image stability.',
        'Protected captured answers from being silently dropped if saving to local history fails.',
        'Fixed panel status staying stuck on waiting even after an AI had already started replying.',
      ],
    },
  },
  {
    version: '0.4.16',
    date: '2026-07-27',
    title: {
      'zh-CN': '修复 Claude 改版与长思考超时',
      'en-US': 'Fix Claude redesign & long-thinking timeouts',
    },
    items: {
      'zh-CN': [
        '适配 Claude 新版消息页面，准确区分用户提问和 Claude 回答',
        '修复 Claude 回答完成判断，不再受旧轮次操作栏或隐藏按钮干扰',
        '优化长思考与工具调用等待：只要 Claude 仍在生成中就不会在 60 秒误判超时',
        '防止旧版线上配置覆盖扩展内置的新版修复',
      ],
      'en-US': [
        "Adapted to Claude's updated message layout to accurately separate user prompts from Claude answers.",
        'Improved Claude completion detection so older turns or hidden buttons do not trigger false finishes.',
        'Prevented false 60-second timeouts while Claude is still actively thinking or using tools.',
        'Prevented older remote selector configs from overriding newer bundled fixes.',
      ],
    },
  },
  {
    version: '0.4.15',
    date: '2026-07-21',
    title: {
      'zh-CN': '本地诊断记录、长回答防超时与豆包抓取修复',
      'en-US': 'Local diagnostics, progress-aware waiting & Doubao capture fixes',
    },
    items: {
      'zh-CN': [
        '新增仅存本机的技术诊断记录：可在设置里查看、复制最近失败或导出排查，不含对话内容、绝不自动上传',
        '长回答不再容易误超时：只要回答还在持续增长就会继续耐心等待（最长 10 分钟）',
        '修复豆包多轮长回答抓取：不再误抓旧回答、提前判完成或中途截断内容',
        '修复同时打开多个 ChatDuel 标签页时的网页嵌入规则冲突，并补充首次打开失败自动恢复',
      ],
      'en-US': [
        'Added local-only technical diagnostics in Settings to inspect, copy, or export troubleshooting trails without conversation text.',
        'Replaced fixed timeouts with progress-aware waiting (up to 10 minutes) so long streaming answers are not marked failed mid-way.',
        'Fixed Doubao multi-turn and long-answer capture to avoid grabbing stale replies, finishing too early, or truncating mid-stream.',
        'Fixed multi-tab embed-rule cleanup and added first-open panel recovery.',
      ],
    },
  },
  {
    version: '0.4.13',
    date: '2026-07-16',
    title: {
      'zh-CN': '正式开源、新增 Claude 支持与多语言上线',
      'en-US': 'Public open-source release, Claude support & multi-language UI',
    },
    items: {
      'zh-CN': [
        '正式以 MIT 协议开源发布，移除未使用的浏览器权限，只保留运行必需权限',
        '新增 Claude 平台支持：可在同屏工作区并排对比 ChatGPT、Gemini、豆包、DeepSeek、Claude 五大 AI',
        '支持 DeepSeek 自动切识图模式发图，修复 DeepSeek 多轮回答抓取与官网会话恢复问题',
        '优化对比总结与记录体验：总结配置改为紧凑一句话布局、弹窗更宽敞；长回答在独立区块内滚动',
        '扩展界面支持 9 种语言切换，首次打开自动匹配浏览器语言',
      ],
      'en-US': [
        'First public open-source release under MIT, with unused permissions removed.',
        'Added Claude support alongside ChatGPT, Gemini, Doubao, and DeepSeek in the split-screen workspace.',
        'Added DeepSeek auto-vision mode for image sending and fixed DeepSeek multi-turn capture and session handling.',
        'Refined the Summary dialog with a compact one-line setup and wider layout, with scrollable long reply cards.',
        'Added 9 interface languages with automatic browser-language detection on first launch.',
      ],
    },
  },
]

const SEMVER_CORE_RE = /^\s*v?(\d+\.\d+\.\d+)(?:$|[+\-\s(])/i
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

export function resolveChangelogLocale(locale: string): ChangelogLocale {
  const normalized = locale.trim().toLowerCase()
  if (normalized === 'zh' || normalized.startsWith('zh-') || normalized.startsWith('zh_')) {
    return 'zh-CN'
  }
  return 'en-US'
}

export function getChangelogEntries(locale: string): LocalizedChangelogEntry[] {
  const resolved = resolveChangelogLocale(locale)
  return CHANGELOG_ENTRIES.map((entry) => ({
    version: entry.version,
    date: entry.date,
    title: entry.title[resolved],
    items: entry.items[resolved],
  }))
}

export function formatChangelogDateParts(isoDate: string): ChangelogDateParts {
  const match = ISO_DATE_RE.exec(isoDate.trim())
  if (!match) return { monthDay: isoDate, year: '' }
  return { monthDay: `${match[2]} / ${match[3]}`, year: match[1] }
}

function extractSemverCore(version: string): string | null {
  const match = SEMVER_CORE_RE.exec(version)
  return match ? match[1] : null
}

export function isCurrentChangelogVersion(entryVersion: string, runtimeVersion: string): boolean {
  const entryCore = extractSemverCore(entryVersion)
  const runtimeCore = extractSemverCore(runtimeVersion)
  if (!entryCore || !runtimeCore) return false
  return entryCore === runtimeCore
}
