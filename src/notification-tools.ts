/**
 * The model-facing `superagent_notify` tool: `on` / `off` / `status`.
 *
 * The tool is the only entry a model can use to change notification
 * subscriptions. It resolves the bound Workspace through the same
 * `requireBoundMain` admission as the other Domain Lead tools, then delegates
 * every data rule (human-only source, conversation resolution, dedupe) to
 * `NotifyOperations`. It never renders a notification and never sends one.
 *
 * `on` additionally refuses a Session the Host observed as `subagent` even
 * when the arguments claim `by: 'human'`: an agent cannot subscribe itself,
 * so the refusal does not depend on the model telling the truth.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { HostLanguage } from './host-language.js'
import { NotifyOperationError } from './notify-operations.js'
import type {
  NotifyFeatureSwitchState,
  NotifyOperations,
  NotifyTarget,
  NotifyUnboundReason,
} from './notify-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import type { NotificationSubscription, NotifyEventKind } from './notification-store.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const NOTIFY_TOOL_NAME = 'superagent_notify'

/** The actions the notification tool exposes. */
export const NOTIFY_TOOL_ACTIONS = ['on', 'off', 'status'] as const

/** One of the tool's three actions. */
export type NotifyToolAction = (typeof NOTIFY_TOOL_ACTIONS)[number]

/** Chinese text for the `superagent_notify` tool description. */
export const NOTIFY_TOOL_DESCRIPTION_ZH = "管理 Superagent 进度通知的开关，只做数据层：不检测事件、不渲染、也不发送任何消息。通知模型是 workspace 级总开关（默认关，只在面板修改）AND per-feature 开关（默认开）：两个都开才会发送。action=on 由人类显式要求时，打开调用会话绑定的 Workspace + 指定 feature 的 feature 开关并记录总控 p2p 目标；只有人类可以订阅，Host 检测到非人类来源（例如 subagent 会话，或 by 不是 human）时会拒绝并给出可读原因，agent 不能自己订阅。action=off 关闭该 feature 的开关并删除它的通知目标。action=status 只读返回 workspace 总开关、每个 feature 开关及其生效值、已记录的通知目标、最近一次各事件记录的发送状态版本、通知目标会话与未绑定原因；workspace 开关默认关，所以默认不发送，feature 开关默认开（新 feature 也默认开）。通知目标一律按总控 Session（portfolio-controller.json 的 controller.sessionId）的 gateway bot p2p 绑定解析，不是调用会话自己的绑定：总控未绑定、或绑定了多个 p2p 而未指定 chatId 时，on 报可读错误（多个 p2p 会列出候选）且不写订阅。通知目标只保存 { chatId, threadId }，会话是否可用一律通过 ConversationDirectory 解析。去重按 (chatId, workspace, feature, eventKind) 的状态版本判断，同一版本不会重发，重启后仍然成立。"

const NOTIFY_SUBSCRIPTION_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    chatId: { type: 'string', required: true },
    threadId: { type: 'string' },
    workspace: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    by: { type: 'string', required: true },
    at: { type: 'string', required: true },
  },
} as const

const NOTIFY_LAST_SENT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    key: { type: 'string', required: true },
    version: { type: 'string', required: true },
    chatId: { type: 'string' },
    workspace: { type: 'string' },
    feature: { type: 'string' },
    eventKind: { type: 'string' },
  },
} as const

const NOTIFY_TARGET_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    sessionId: { type: 'string', required: true },
    conversation: {
      type: 'object',
      additionalProperties: true,
      properties: {
        chatId: { type: 'string', required: true },
        threadId: { type: 'string' },
      },
    },
  },
} as const

const NOTIFY_UNBOUND_REASON_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    code: { type: 'string', required: true },
    kind: { type: 'string', required: true },
    message: { type: 'string', required: true },
    sessionId: { type: 'string' },
    candidates: { type: 'array', items: { type: 'string' } },
  },
} as const

const NOTIFY_FEATURE_SWITCH_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    feature: { type: 'string', required: true },
    enabled: { type: 'boolean', required: true },
    effective: { type: 'boolean', required: true },
  },
} as const

const NOTIFY_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    action: { type: 'string', required: true, enum: [...NOTIFY_TOOL_ACTIONS] },
    message: { type: 'string', required: true },
    workspace: { type: 'string', required: true },
    feature: { type: 'string' },
    created: { type: 'boolean' },
    changed: { type: 'boolean' },
    enabled: { type: 'boolean' },
    removed: { type: 'integer' },
    subscription: NOTIFY_SUBSCRIPTION_SCHEMA,
    subscriptions: { type: 'array', required: true, items: NOTIFY_SUBSCRIPTION_SCHEMA },
    lastSent: { type: 'array', required: true, items: NOTIFY_LAST_SENT_SCHEMA },
    /** The workspace-level master switch (default off). */
    workspaceSwitch: { type: 'boolean' },
    /** The per-feature switches under `.scratch/` (default on). */
    featureSwitches: { type: 'array', items: NOTIFY_FEATURE_SWITCH_SCHEMA },
    bound: { type: 'boolean' },
    target: NOTIFY_TARGET_SCHEMA,
    unboundReason: NOTIFY_UNBOUND_REASON_SCHEMA,
  },
} as const

/** Everything `superagent_notify` needs from the Host. */
export interface NotifyToolDeps {
  /** Notification policy operations. */
  operations: NotifyOperations
  /** Bound-Workspace admission shared with the other Domain Lead tools. */
  workspace: Pick<WorkspaceOperations, 'requireBoundMain'>
  /** Output language for runtime refusals; defaults to English. */
  language?: HostLanguage
}

/** Uniform tool output for all three actions. */
interface NotifyToolResult {
  action: NotifyToolAction
  message: string
  workspace: string
  feature?: string
  created?: boolean
  changed?: boolean
  enabled?: boolean
  removed?: number
  subscription?: NotificationSubscription
  subscriptions: NotificationSubscription[]
  /** The workspace-level master switch (default off). */
  workspaceSwitch?: boolean
  /** The per-feature switch values (default on). */
  featureSwitches?: NotifyFeatureSwitchState[]
  lastSent: Array<{
    key: string
    version: string
    chatId?: string
    workspace?: string
    feature?: string
    eventKind?: NotifyEventKind
  }>
  bound?: boolean
  target?: NotifyTarget
  unboundReason?: NotifyUnboundReason
}

/**
 * The result schema stays open so a future Host can grow fields without
 * invalidating older consumers; the canonical value is exactly
 * `NotifyToolResult`, so the open-object inference is narrowed here.
 */
function wire(value: NotifyToolResult): never {
  return value as never
}

/**
 * Register the notification tool and hide it from Worker Sessions.
 * @param ctx - real DSH Host context.
 * @param deps - notification operations and the bound-Workspace admission.
 */
export function registerNotifyTools(ctx: Context, deps: NotifyToolDeps): void {
  const language: HostLanguage = deps.language ?? 'en'

  registerHostTool(ctx, defineTool({
    name: NOTIFY_TOOL_NAME,
    description: localizeHostText(ctx, 'Manage Superagent progress-notification subscriptions and switches. '
      + 'This is the data layer only: it detects no events, renders no message and sends nothing. '
      + 'The model is a workspace-level master switch (default off; the panel, not this tool, changes it) AND a per-feature switch (default on): a notification is effective only when both are on. '
      + 'action=on turns the feature switch on for the current Session\'s bound Workspace plus one feature when a human explicitly asks for it and records its controller-p2p target. '
      + 'Only a human may subscribe: the Host refuses a Session it observed as subagent and any source other than human with a readable reason, so an agent cannot subscribe itself. '
      + 'action=off turns the feature switch off and drops its delivery targets. '
      + 'action=status is read-only and returns the workspace switch, every feature switch with its effective value, the recorded targets, the last state version recorded per event, the notification target and any unbound reason; the workspace switch is off by default and each feature switch is on by default (new features too), so nothing is sent until both are on. '
      + 'The notification target is always the gateway-bot p2p binding of the Portfolio Controller Session (portfolio-controller.json\'s controller.sessionId), never the calling Session\'s own binding: an unbound controller or several p2p candidates makes on fail with a readable error, listing the candidates when there are several, and no subscription is written. '
      + 'A subscription stores only { chatId, threadId } and every conversation question is resolved through ConversationDirectory. '
      + 'Dedupe is keyed by the state version of (chatId, workspace, feature, eventKind): an unchanged version is not re-sent, including after a Host restart.', NOTIFY_TOOL_DESCRIPTION_ZH),
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: [...NOTIFY_TOOL_ACTIONS],
        description: localizeHostText(ctx, 'on turns one feature\'s switch on, off turns it off, status reads the workspace switch and the feature switches without writing.', 'on 打开指定 feature 的开关，off 关闭它，status 只读返回 workspace 总开关、各 feature 开关与最近发送记录。'),
      },
      feature: {
        type: 'string',
        description: localizeHostText(ctx, 'Feature directory name under .scratch/. Required for on and off; optional filter for status.', '.scratch/ 下的 feature 目录名。on / off 必填；status 可作过滤条件。'),
      },
      workspace: {
        type: 'string',
        description: localizeHostText(ctx, 'Optional explicit Workspace root; must equal the Session\'s bound Workspace. The workspace-level master switch can only be changed in the panel.', '可选的 Workspace 根路径；必须等于当前会话绑定的 Workspace。workspace 级总开关只能在面板修改。'),
      },
      chatId: {
        type: 'string',
        description: localizeHostText(ctx, 'Chat to subscribe when the Portfolio Controller Session is bound to several p2p conversations; defaults to its single binding.', '当总控会话绑定多个 p2p 私聊时，指定要订阅的 chatId；省略时使用总控唯一的绑定。'),
      },
      threadId: {
        type: 'string',
        description: localizeHostText(ctx, 'Optional thread/topic inside chatId; requires chatId.', 'chatId 内可选的 thread/topic；必须同时给出 chatId。'),
      },
      by: {
        type: 'string',
        enum: ['human', 'agent'],
        description: localizeHostText(ctx, 'Who asked for this subscription. Pass human only when the human explicitly asked for notifications in this conversation; agent (or an omitted value on on) is refused.', '本次订阅的来源。仅当人类显式要求在该群/话题开启通知时才传 human；agent（或 on 时省略）都会被拒绝。'),
      },
    },
    isConcurrencySafe: () => false,
    output: {
      schema: NOTIFY_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_notify requires a calling Agent (the bound Workspace Domain Lead).')
      }
      const action = args.action as NotifyToolAction
      if (action === 'on' && args.by === undefined) {
        throw new NotifyOperationError(
          'notify-invalid-request',
          language === 'zh'
            ? 'on 需要 by 参数：只有人类显式要求时才传 by="human"；缺省或 by="agent" 都会被拒绝。'
            : 'on requires by: pass by="human" only when a human explicitly asked for notifications; omitting it or passing by="agent" is refused.',
        )
      }
      if ((action === 'on' || action === 'off') && args.feature === undefined) {
        throw new NotifyOperationError(
          'notify-invalid-request',
          language === 'zh'
            ? `${action} 需要 feature 参数（.scratch/ 下的 feature 目录名）。`
            : `${action} requires the feature parameter (the feature directory name under .scratch/).`,
        )
      }
      if (args.threadId !== undefined && args.chatId === undefined) {
        throw new NotifyOperationError(
          'notify-invalid-request',
          language === 'zh'
            ? 'threadId 必须与 chatId 一起给出。'
            : 'threadId requires chatId.',
        )
      }

      // Refuse the agent case before the bound-Workspace admission, so the
      // model reads the real rule ("only a human may subscribe") instead of a
      // generic worker-not-eligible error. `NotifyOperations` repeats the
      // check on the declared source and on the observed origin.
      if (action === 'on' && exec.agent.session.header.origin === 'subagent') {
        throw new NotifyOperationError(
          'notify-non-human-source',
          language === 'zh'
            ? `未开启 feature ${JSON.stringify(args.feature)} 的通知：只有人类可以创建通知订阅，Host 检测到 subagent 会话来源；agent 不能自行订阅。`
            : `Notifications for feature ${JSON.stringify(args.feature)} were not enabled: only a human may create a notification subscription, and the Host observed a subagent Session; an agent never subscribes itself.`,
          { feature: args.feature, origin: 'subagent' },
        )
      }

      const bound = await deps.workspace.requireBoundMain({
        agent: exec.agent as Agent,
        signal: exec.signal,
        ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
      })
      const workspace = bound.workspace.root
      const sessionId = String(exec.agent.session.header.id)
      const conversation = args.chatId === undefined
        ? undefined
        : { chatId: args.chatId, ...(args.threadId === undefined ? {} : { threadId: args.threadId }) }

      if (action === 'on') {
        const result = await deps.operations.on({
          sessionId,
          workspace,
          feature: args.feature as string,
          by: args.by as 'human' | 'agent',
          ...(conversation === undefined ? {} : { conversation }),
          ...(exec.agent.session.header.origin === undefined
            ? {}
            : { callerOrigin: exec.agent.session.header.origin }),
        })
        return wire({
          action: 'on',
          message: result.message,
          workspace: result.workspace,
          feature: result.feature,
          created: result.created,
          changed: result.changed,
          enabled: result.enabled,
          subscription: result.subscription,
          subscriptions: [result.subscription],
          lastSent: [],
        } satisfies NotifyToolResult)
      }

      if (action === 'off') {
        const result = await deps.operations.off({
          sessionId,
          workspace,
          feature: args.feature as string,
          ...(conversation === undefined ? {} : { conversation }),
        })
        return wire({
          action: 'off',
          message: result.message,
          workspace: result.workspace,
          feature: result.feature,
          changed: result.changed,
          enabled: result.enabled,
          removed: result.removed.length,
          subscriptions: [],
          lastSent: [],
        } satisfies NotifyToolResult)
      }

      const result = await deps.operations.status({
        sessionId,
        workspace,
        ...(args.feature === undefined ? {} : { feature: args.feature }),
        ...(conversation === undefined ? {} : { conversation }),
      })
      return wire({
        action: 'status',
        message: result.message,
        workspace: result.workspace,
        ...(result.feature === undefined ? {} : { feature: result.feature }),
        workspaceSwitch: result.workspaceSwitch,
        featureSwitches: result.featureSwitches,
        subscriptions: result.subscriptions,
        lastSent: result.lastSent,
        bound: result.bound,
        ...(result.target === undefined ? {} : { target: result.target }),
        ...(result.unboundReason === undefined ? {} : { unboundReason: result.unboundReason }),
      } satisfies NotifyToolResult)
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: NOTIFY_TOOL_NAME,
    denialReason: 'Superagent plugin tool "superagent_notify" is unavailable to Worker subagent Sessions; '
      + 'only a human, through the bound Workspace Domain Lead, can change notification subscriptions.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_NOTIFY_FORBIDDEN' },
  })
}
