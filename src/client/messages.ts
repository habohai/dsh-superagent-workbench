/**
 * Client-side copy for the Superagent Workbench panel.
 *
 * The dictionaries use flat dotted keys, matching the DSH locale runtime
 * (`ctx.locale.register(namespace, { zh, en })`). Both baseline languages are
 * required; other languages fall back to English through the locale runtime.
 */

import type { Translator } from './types.js'

/** Locale namespace owned by this client bundle. */
export const LOCALE_NAMESPACE = 'superagent-workbench'

/** English baseline. Keep the current UI wording for fallback parity. */
export const en = {
  'panel.title': 'Superagent Workbench',
  'panel.subtitle': 'Requirement Workspaces: identify, create, import, enter, and initialize.',
  'session.openToManage': 'Open a Session to manage Workspaces.',
  'workspace.pathLabel': 'Workspace path',
  'workspace.pathPlaceholder': 'Absolute path or a path relative to this Session',
  'workspace.titleLabel': 'Workspace title (optional)',
  'workspace.titleAria': 'Workspace title',
  'workspace.count': '{count} Workspace(s)',
  'workspace.loading': 'Loading Workspaces…',
  'workspace.newEligible': 'New · initialization eligible',
  'workspace.existing': 'Existing',
  'workspace.noMainSession': 'No main Session',
  'workspace.mainSessionCurrent': 'Main Session: current Session',
  'workspace.mainSession': 'Main Session: {sessionId}',
  'action.create': 'Create',
  'action.creating': 'Creating…',
  'action.import': 'Import',
  'action.importing': 'Importing…',
  'action.takeOver': 'Take over',
  'action.enter': 'Enter',
  'action.release': 'Release',
  'action.initialize': 'Initialize',
  'action.reinitialize': 'Reinitialize',
  'action.starting': 'Starting…',
  'action.startInitialization': 'Start initialization',
  'action.skip': 'Skip',
  'action.close': 'Close',
  'action.skipInitialization': 'Skip initialization',
  'action.closeInitialization': 'Close initialization',
  'aria.takeOver': 'Take over {title}',
  'aria.enter': 'Enter {title}',
  'aria.release': 'Release {title}',
  'aria.initializeTitle': 'Initialize {title}',
  'aria.reinitializeTitle': 'Reinitialize {title}',
  'aria.initializeWorkspace': 'Initialize workspace {title}',
  'aria.reinitializeWorkspace': 'Reinitialize workspace {title}',
  'range.option': '{range}. {label}',
  'range.1.label': 'AGENTS basic info only',
  'range.1.description': 'Fill only the fixed requirement slots in AGENTS.md; leave PRD and design alone.',
  'range.2.label': 'Basic info + PRD/design draft',
  'range.2.description': 'Fill AGENTS.md and draft docs/prd.md and docs/design.md only when they are missing.',
  'range.3.label': 'Reconnaissance / current-state notes only',
  'range.3.description': 'Read existing repos and docs and write a dated current-state note; do not change PRD or design.',
  'range.4.label': 'No initialization',
  'range.4.description': 'Change no Workspace files and write no context record; only remember the choice.',
  'init.title': 'Initialization · {title}',
  'init.recent': 'Recent initialization: Range {range} — {label}',
  'init.selectedAt': 'Selected at: {time}',
  'init.requirementSource': 'Requirement source: {source}',
  'init.pendingRecord': 'Not yet recorded in docs/notes/context.md.',
  'init.noRangeRecorded': 'No initialization range has been recorded in docs/notes/context.md yet.',
  'init.notInitialized': 'Not initialized yet.',
  'init.latestSelection': 'Latest selection: Range {range} — {label}',
  'init.latestSelectionWithSource': 'Latest selection: Range {range} — {label} · Requirement source: {source}',
  'init.rangeLegend': 'Initialization range (no default)',
  'init.requirementSourceLabel': 'Requirement source (optional)',
  'init.requirementSourceAria': 'Requirement source',
  'init.requirementSourcePlaceholder': 'Leave blank to mark TBD',
  'common.unknown': 'unknown',
  'common.pending': 'TBD',
  'tab.title': 'Superagent',
  'tab.guide.description': 'Workspace facts, context handoff, and task orchestration',
  'error.workspacePathRequired': 'Workspace path is required.',
  'error.chooseWorkspace': 'Choose a Workspace before selecting an initialization range.',
  'error.chooseRange': 'Choose an initialization range first; there is no default.',
  'error.noSession': 'Open a Session to use Superagent Workbench.',
  'error.commandUnavailable': 'The Superagent Workbench Host command is unavailable in this Client.',
  'error.commandNotRegistered': 'The Superagent Workbench Host command is not registered.',
  'error.unexpectedList': 'Unexpected response from the Workspace list operation.',
  'error.unexpectedOverview': 'Unexpected response from the Workspace overview operation.',
  'error.unexpectedStatus': 'Unexpected response from the initialization status operation.',
  'error.unexpectedClaim': 'Unexpected response from the initialization claim operation.',
  'error.unexpectedSelect': 'Unexpected response from the initialization selection operation.',
  'error.host.invalid-request': '{message}',
  'error.host.invalid-path': '{message}',
  'error.host.workspace-not-found': '{message}',
  'error.host.workspace-exists': '{message}',
  'error.host.layout-invalid': '{message}',
  'error.host.session-required': '{message}',
  'error.host.session-not-live': '{message}',
  'error.host.worker-not-eligible': '{message}',
  'error.host.user-action-required': '{message}',
  'error.host.not-main-session': '{message}',
} as const

export type MessageKey = keyof typeof en

/** Chinese dictionary; the type requires every English key and nothing else. */
export const zh: Record<MessageKey, string> = {
  'panel.title': 'Superagent 工作台',
  'panel.subtitle': '需求 Workspace：识别、创建、导入、进入与初始化。',
  'session.openToManage': '打开一个 Session 以管理 Workspace。',
  'workspace.pathLabel': 'Workspace 路径',
  'workspace.pathPlaceholder': '绝对路径，或相对当前 Session 的路径',
  'workspace.titleLabel': 'Workspace 标题（可选）',
  'workspace.titleAria': 'Workspace 标题',
  'workspace.count': '{count} 个 Workspace',
  'workspace.loading': '正在加载 Workspace…',
  'workspace.newEligible': '新建 · 可初始化',
  'workspace.existing': '既有',
  'workspace.noMainSession': '无主会话',
  'workspace.mainSessionCurrent': '主会话：当前 Session',
  'workspace.mainSession': '主会话：{sessionId}',
  'action.create': '创建',
  'action.creating': '创建中…',
  'action.import': '导入',
  'action.importing': '导入中…',
  'action.takeOver': '接管',
  'action.enter': '进入',
  'action.release': '释放',
  'action.initialize': '初始化',
  'action.reinitialize': '重新初始化',
  'action.starting': '启动中…',
  'action.startInitialization': '开始初始化',
  'action.skip': '跳过',
  'action.close': '关闭',
  'action.skipInitialization': '跳过初始化',
  'action.closeInitialization': '关闭初始化',
  'aria.takeOver': '接管 {title}',
  'aria.enter': '进入 {title}',
  'aria.release': '释放 {title}',
  'aria.initializeTitle': '初始化 {title}',
  'aria.reinitializeTitle': '重新初始化 {title}',
  'aria.initializeWorkspace': '初始化 Workspace {title}',
  'aria.reinitializeWorkspace': '重新初始化 Workspace {title}',
  'range.option': '{range}. {label}',
  'range.1.label': '只补 AGENTS 基本信息',
  'range.1.description': '只填写 AGENTS.md 中的固定需求槽位；不改 PRD 和 design。',
  'range.2.label': '基本信息 + PRD/design 初稿',
  'range.2.description': '填写 AGENTS.md，并在缺失时起草 docs/prd.md 与 docs/design.md。',
  'range.3.label': '仅侦察 / 现状笔记',
  'range.3.description': '只读现有仓库和文档，写一份带日期的现状笔记；不改 PRD 或 design。',
  'range.4.label': '不初始化',
  'range.4.description': '不改 Workspace 文件，不写上下文记录；只记住选择。',
  'init.title': '初始化 · {title}',
  'init.recent': '最近初始化：范围 {range} — {label}',
  'init.selectedAt': '选择时间：{time}',
  'init.requirementSource': '需求来源：{source}',
  'init.pendingRecord': '尚未写入 docs/notes/context.md。',
  'init.noRangeRecorded': 'docs/notes/context.md 中还没有记录初始化范围。',
  'init.notInitialized': '尚未初始化。',
  'init.latestSelection': '最近选择：范围 {range} — {label}',
  'init.latestSelectionWithSource': '最近选择：范围 {range} — {label} · 需求来源：{source}',
  'init.rangeLegend': '初始化范围（无默认值）',
  'init.requirementSourceLabel': '需求来源（可选）',
  'init.requirementSourceAria': '需求来源',
  'init.requirementSourcePlaceholder': '留空表示待补',
  'common.unknown': '未知',
  'common.pending': '待补',
  'tab.title': '工作台',
  'tab.guide.description': 'Workspace 事实、上下文交接与任务编排',
  'error.workspacePathRequired': 'Workspace 路径不能为空。',
  'error.chooseWorkspace': '请先选择一个 Workspace，再选择初始化范围。',
  'error.chooseRange': '请先选择初始化范围；没有默认值。',
  'error.noSession': '打开一个 Session 以使用 Superagent 工作台。',
  'error.commandUnavailable': '当前 Client 中不可用 Superagent 工作台 Host 命令。',
  'error.commandNotRegistered': 'Superagent 工作台 Host 命令未注册。',
  'error.unexpectedList': 'Workspace 列表操作返回了意外响应。',
  'error.unexpectedOverview': 'Workspace 概览操作返回了意外响应。',
  'error.unexpectedStatus': '初始化状态操作返回了意外响应。',
  'error.unexpectedClaim': '初始化提示领取操作返回了意外响应。',
  'error.unexpectedSelect': '初始化选择操作返回了意外响应。',
  'error.host.invalid-request': '请求参数无效。',
  'error.host.invalid-path': 'Workspace 路径无效。',
  'error.host.workspace-not-found': '未找到 Workspace。',
  'error.host.workspace-exists': '该 Workspace 已存在。',
  'error.host.layout-invalid': 'Workspace 布局无效。',
  'error.host.session-required': '需要先打开一个 Session。',
  'error.host.session-not-live': '当前 Session 未在 Host 上运行。',
  'error.host.worker-not-eligible': '该操作不能由 Worker 执行。',
  'error.host.user-action-required': '该操作需要在面板中由用户确认。',
  'error.host.not-main-session': '只有主会话可以执行该操作。',
}

/** Locale bundles handed to the DSH locale runtime. */
export const messages = { zh, en }

function interpolate(template: string, params?: Record<string, string | number>): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (
    name in params ? String(params[name]) : match
  ))
}

/**
 * Build a translator over one dictionary. The same `{name}` interpolation
 * shape as the DSH locale runtime is used so tests can supply a dictionary
 * without depending on the running locale service.
 * @param dictionary - flat message table.
 * @returns translator for one language.
 */
export function createTranslator(dictionary: Readonly<Record<string, string>>): Translator {
  return (key, params) => {
    const template = dictionary[key] ?? key
    return interpolate(template, params)
  }
}

/** Deterministic English fallback when the Client locale service is absent. */
export const fallbackTranslator = createTranslator(en)
