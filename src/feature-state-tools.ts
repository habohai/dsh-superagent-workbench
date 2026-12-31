/**
 * The model-facing read-only feature-state tools and the shared read helper
 * used by both exposure entries.
 *
 * `superagent_status` (this file) and the panel read route's `action=state`
 * (`src/workspace-read-route.ts`) call the same `createFeatureStateReader`,
 * which in turn wraps `createFeatureStateOperations` from
 * `src/feature-state.ts`. There is exactly one derivation; neither entry may
 * re-implement or reshape the projection.
 *
 * `superagent_hygiene` is the on-demand detail entry of that same derivation:
 * the status read carries only the anomaly count, and this tool returns the
 * six groups. It never pushes a message and never writes a file.
 *
 * Both entries resolve their Workspace through the same
 * `WorkspaceOperations.requireBoundMain` admission and they never write: no
 * ticket, run, grant, repair request or Session state changes and no file is
 * created. Consecutive calls re-read the existing records and return the same
 * projection.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import { createFeatureStateOperations } from './feature-state.js'
import type { FeatureState, HygieneSweepDetail, WorkspaceFeatureState } from './feature-state.js'
import { TaskOperationError, normalizeTaskFeature } from './task-operations.js'
import type { TaskOperations } from './task-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const FEATURE_STATE_TOOL_NAME = 'superagent_status'

/** The on-demand hygiene detail tool name. */
export const HYGIENE_TOOL_NAME = 'superagent_hygiene'

/** Chinese text for the `superagent_status` tool description. */
export const FEATURE_STATE_TOOL_DESCRIPTION_ZH = "读取派生的 feature 状态投影，不写入任何状态。给出 feature 时返回该 feature 的 `{ feature, hasSpec, stage, flags, counts }`；省略时返回整个 Workspace 的 `{ workspace, features, sessions, verify, hygiene, retro }`（不带归档段：已归档的 feature 在读取票与 spec 之前就被跳过，不进入 `features` 与 `sessions`；显式用 `feature` 点名归档 feature 仍可读取；`hygiene.count` 是顺带算出的卫生异常计数，不推送任何消息；`retro` 是 Workspace 的 retro 读模型 `{ lastRetroAt, doneSince, hint? }`：`lastRetroAt` 是台账游标（尚未 retro 时为 null），`doneSince` 是游标之后 stage 变 done 的 feature 数（游标为空时按全部已 done 计），`hint` 只在 `doneSince > 0` 时给出那句下一步提示「自上次 retro 后 N 个 feature done，可 /workspace-retro」；`verify` 说出本 Workspace 是否已配置验证，未配置时 `verify.status` 是 `unconfigured` 并带提醒领域主责探测候选 + 经人确认的 `reminder`，它不阻断 run）。`workspace` 省略时使用当前绑定 Workspace。投影每次调用都从现有票、run 记录、整体 review、修复请求与 live Session 现算；绝不创建或修改票、run、grant、修复请求或 Session。`stage` 与 `flags` 是开放字符串：无法识别的值按未知处理，不要因此失败。只有已绑定的领域主责可以调用本工具；Worker/subagent Session 永远不会获得它。"

const FEATURE_SESSION_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    sessionId: { type: 'string' },
    state: { type: 'string', required: true },
  },
} as const

const ORCHESTRATOR_SESSION_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    feature: { type: 'string', required: true },
    sessionId: { type: 'string' },
    state: { type: 'string', required: true },
  },
} as const

const WORKER_SESSION_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    feature: { type: 'string', required: true },
    taskId: { type: 'string', required: true },
    sessionId: { type: 'string' },
    state: { type: 'string', required: true },
  },
} as const

// The stage and flag value types stay open strings (no enum): a newer Host may
// add a stage or flag, and a consumer must degrade the unknown value for
// display instead of rejecting or crashing. The objects are open too, so a
// future field never invalidates an older output schema: fields only grow.
const FEATURE_STATE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    feature: { type: 'string', required: true },
    hasSpec: { type: 'boolean', required: true },
    stage: {
      type: 'string',
      required: true,
      description: 'One of empty, done, unreviewed, running, waiting, ready, stalled, stopped. A consumer must treat an unrecognized value as unknown instead of failing.',
    },
    flags: {
      type: 'array',
      required: true,
      items: { type: 'string' },
      description: 'Any of blocked, awaiting-human, repair-request, archived. Unknown flag values are passed through so the consumer can degrade them.',
    },
    counts: {
      type: 'object',
      additionalProperties: true,
      required: true,
      properties: {
        total: { type: 'integer', required: true },
        done: { type: 'integer', required: true },
        blocked: { type: 'integer', required: true },
        ready: { type: 'integer', required: true },
      },
    },
    schedulability: {
      type: 'object',
      additionalProperties: true,
      description: 'The one readable schedulability verdict: { feature, schedulable, reason, nextStep, problems? }. reason is spec-missing, no-tickets, tickets-non-compliant, no-ready-ticket, run-active, archived, dependency-waiting, dependency-cycle, dependency-unresolved, dependency-cross-workspace or runnable; nextStep is write-spec, write-tickets, fix-tickets, advance-tickets, wait, fix-dependencies or none. Unknown values are degraded, not rejected.',
      properties: {
        feature: { type: 'string', required: true },
        schedulable: { type: 'boolean', required: true },
        reason: { type: 'string', required: true },
        nextStep: { type: 'string', required: true },
        problems: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              ticket: { type: 'string', required: true },
              code: { type: 'string', required: true },
              detail: { type: 'string' },
            },
          },
        },
      },
    },
  },
} as const

const RETRO_READ_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    lastRetroAt: {
      oneOf: [{ type: 'string' }, { type: 'null' }],
      description: 'The retro ledger cursor (ISO timestamp), or null when no retro has finished yet. Unknown values are degraded, not rejected.',
    },
    doneSince: {
      type: 'integer',
      required: true,
      description: 'How many features\' stage turned done after lastRetroAt; all done features when lastRetroAt is null.',
    },
    hint: { type: 'string' },
  },
} as const

const WORKSPACE_FEATURE_STATE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    workspace: { type: 'string', required: true },
    features: { type: 'array', required: true, items: FEATURE_STATE_SCHEMA },
    sessions: {
      type: 'object',
      additionalProperties: true,
      required: true,
      properties: {
        controller: { ...FEATURE_SESSION_SCHEMA, required: true },
        planning: { ...FEATURE_SESSION_SCHEMA, required: true },
        orchestrators: { type: 'array', required: true, items: ORCHESTRATOR_SESSION_SCHEMA },
        workers: { type: 'array', required: true, items: WORKER_SESSION_SCHEMA },
      },
    },
    hygiene: {
      type: 'object',
      additionalProperties: true,
      required: true,
      description: 'The hygiene anomaly count of this read: { count }. It is a count only; the detail entry is superagent_hygiene.',
      properties: {
        count: { type: 'integer', required: true },
      },
    },
    retro: {
      ...RETRO_READ_SCHEMA,
      description: 'The Workspace retro read model { lastRetroAt, doneSince, hint? }: lastRetroAt is the ledger cursor (null before the first retro), doneSince counts features whose stage turned done after it (all done features when null), and hint is the one localized next-step sentence present only when doneSince > 0. Additive: an older Host may omit it.',
    },
    verify: {
      type: 'object',
      additionalProperties: true,
      description: 'Whether this Workspace has any verification configured: { status, source?, path, unconfigured, reminder?, nextStep?, error?, message? }. status is configured, unconfigured or invalid; when unconfigured is true the status is unconfigured and reminder names the Domain Lead probe + human-confirmation path (it never blocks a run). Unknown values are degraded, not rejected.',
      properties: {
        status: { type: 'string', required: true },
        source: { type: 'string' },
        path: { type: 'string', required: true },
        unconfigured: { type: 'boolean', required: true },
        reminder: { type: 'string' },
        nextStep: { type: 'string' },
        error: { type: 'string' },
        message: { type: 'string' },
      },
    },
  },
} as const

const SPEC_OVER_BUDGET_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    feature: { type: 'string', required: true },
    lines: { type: 'integer', required: true },
    bytes: { type: 'integer', required: true },
    lineExcess: { type: 'integer', required: true },
    byteExcess: { type: 'integer', required: true },
  },
} as const

const TICKET_OVER_BUDGET_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    feature: { type: 'string', required: true },
    ticket: { type: 'string', required: true },
    title: { type: 'string' },
    lines: { type: 'integer', required: true },
    excessLines: { type: 'integer', required: true },
  },
} as const

const DANGLING_REFERENCE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    feature: { type: 'string', required: true },
    ticket: { type: 'string' },
    kind: {
      type: 'string',
      required: true,
      description: 'missing-ticket, missing-feature or missing-path. Unknown values are degraded, not rejected.',
    },
    target: { type: 'string', required: true },
    detail: { type: 'string' },
  },
} as const

const ZOMBIE_TICKET_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    feature: { type: 'string', required: true },
    ticket: { type: 'string', required: true },
    title: { type: 'string' },
    days: { type: 'integer', required: true },
    thresholdDays: { type: 'integer', required: true },
    lastChangedAt: { type: 'string', required: true },
  },
} as const

const SHOULD_ARCHIVE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    feature: { type: 'string', required: true },
    tickets: { type: 'integer', required: true },
    done: { type: 'integer', required: true },
  },
} as const

const CANDIDATE_SOURCE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    requestId: { type: 'string', required: true },
    ticket: { type: 'string', required: true },
    feature: { type: 'string', required: true },
    at: { type: 'string', required: true },
  },
} as const

const UNCONVERTED_CANDIDATE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    workspace: { type: 'string', required: true },
    cause: { type: 'string', required: true },
    files: { type: 'array', required: true, items: { type: 'string' } },
    count: { type: 'integer', required: true },
    features: { type: 'array', required: true, items: { type: 'string' } },
    sources: { type: 'array', required: true, items: CANDIDATE_SOURCE_SCHEMA },
    latestAt: { type: 'string', required: true },
  },
} as const

const HYGIENE_SWEEP_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    workspace: { type: 'string', required: true },
    count: {
      type: 'integer',
      required: true,
      description: 'Every anomaly row across the six groups; the same number the status read carries as hygiene.count.',
    },
    zombieDays: { type: 'integer', required: true },
    groups: {
      type: 'object',
      additionalProperties: true,
      required: true,
      properties: {
        specOverBudget: { type: 'array', required: true, items: SPEC_OVER_BUDGET_SCHEMA },
        ticketOverBudget: { type: 'array', required: true, items: TICKET_OVER_BUDGET_SCHEMA },
        danglingReferences: { type: 'array', required: true, items: DANGLING_REFERENCE_SCHEMA },
        zombieTickets: { type: 'array', required: true, items: ZOMBIE_TICKET_SCHEMA },
        shouldArchive: { type: 'array', required: true, items: SHOULD_ARCHIVE_SCHEMA },
        unconvertedCandidates: { type: 'array', required: true, items: UNCONVERTED_CANDIDATE_SCHEMA },
      },
    },
    retro: {
      ...RETRO_READ_SCHEMA,
      description: 'The same Workspace retro read model the status read carries: { lastRetroAt, doneSince, hint? }.',
    },
  },
} as const

const FEATURE_STATE_RESULT_SCHEMA = {
  oneOf: [FEATURE_STATE_SCHEMA, WORKSPACE_FEATURE_STATE_SCHEMA],
} as const

/** Input for the shared feature-state read. */
export interface FeatureStateReadInput {
  /** The acting Session; the same Agent the tool / read route resolved. */
  agent: Agent
  /** Explicit Workspace root; omitted uses the acting Session's bound Workspace. */
  workspace?: string
  /** One feature directory name under `.scratch/`; omitted reads the whole Workspace. */
  feature?: string
  signal?: AbortSignal
}

/** Input for the on-demand hygiene detail read. */
export interface HygieneReadInput {
  /** The acting Session; the same Agent the tool resolved. */
  agent: Agent
  /** Explicit Workspace root; omitted uses the acting Session's bound Workspace. */
  workspace?: string
  /** Zombie threshold in days; omitted uses 90 (or the injected default). */
  zombieDays?: number
  signal?: AbortSignal
}

/** Existing handles the shared read reuses: no new state, no new reader. */
export interface FeatureStateReaderDependencies {
  /** Admission and Workspace resolution (`requireBoundMain`). */
  workspace: Pick<WorkspaceOperations, 'requireBoundMain'>
  /** Ticket loading (`TaskOperations.list`) used by `feature-state.ts`. */
  tasks: Pick<TaskOperations, 'list'>
  /** Optional hygiene-sweep clock / threshold; tests inject both. */
  hygiene?: {
    now?: () => number
    zombieDays?: number
  }
}

/**
 * The shared read behind the `superagent_status` tool and the panel read
 * route's `action=state`.
 */
export interface FeatureStateReader {
  /**
   * Resolve the Workspace and return one feature's projection or the whole
   * Workspace projection.
   * @param input - acting Agent and the optional Workspace / feature selection.
   * @returns `FeatureState` when `feature` is given, else `WorkspaceFeatureState`.
   */
  read(input: FeatureStateReadInput): Promise<FeatureState | WorkspaceFeatureState>
  /**
   * Resolve the Workspace and run the same hygiene sweep the status read
   * counts, returning its six groups.
   * @param input - acting Agent, optional Workspace and zombie threshold.
   * @returns the sweep with its count and groups.
   */
  hygiene(input: HygieneReadInput): Promise<HygieneSweepDetail>
}

/**
 * Create the shared feature-state read. Both exposure entries use this same
 * function: the tool registration below and `workspace-read-route.ts`.
 * @param ctx - real DSH Host context (live Agent registry for the `sessions` section).
 * @param deps - the Workspace admission and Task reader the projection reuses.
 * @returns the shared read entry point.
 */
export function createFeatureStateReader(
  ctx: Context,
  deps: FeatureStateReaderDependencies,
): FeatureStateReader {
  // Both entries share this one derivation implementation; the stores it
  // reads default to the plugin-owned instances of feature-state.ts.
  const states = createFeatureStateOperations(ctx, {
    tasks: deps.tasks,
    ...(deps.hygiene === undefined ? {} : { hygiene: deps.hygiene }),
  })

  return {
    async read(input) {
      const feature = input.feature === undefined ? undefined : normalizeTaskFeature(input.feature)
      const binding = await deps.workspace.requireBoundMain({
        agent: input.agent,
        ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      const root = binding.workspace.root
      const signal = input.signal === undefined ? {} : { signal: input.signal }
      if (feature === undefined) {
        return await states.workspace({ agent: input.agent, workspace: root, ...signal })
      }
      try {
        return await states.feature({ agent: input.agent, workspace: root, feature, ...signal })
      } catch (error) {
        // A real feature directory without `issues/` is a valid `empty` feature
        // (handled inside feature-state.ts); a missing directory is the read's
        // "unknown feature" error. Keep the stable code, make it name both the
        // feature and the Workspace it was looked up in.
        if (error instanceof TaskOperationError && error.code === 'feature-not-found') {
          throw new TaskOperationError(
            'feature-not-found',
            `Unknown feature ${JSON.stringify(feature)} in Workspace ${JSON.stringify(root)}: `
              + `no .scratch/${feature} directory exists.`,
          )
        }
        throw error
      }
    },

    async hygiene(input) {
      const binding = await deps.workspace.requireBoundMain({
        agent: input.agent,
        ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      return await states.hygiene({
        agent: input.agent,
        workspace: binding.workspace.root,
        ...(input.zombieDays === undefined ? {} : { zombieDays: input.zombieDays }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
    },
  }
}

/**
 * Register the model-facing read-only `superagent_status` tool.
 *
 * It takes `{ workspace?, feature? }`: without `feature` it returns the whole
 * Workspace projection `{ workspace, features, sessions }`, with `feature` it
 * returns that feature's `{ feature, hasSpec, stage, flags, counts }`. The
 * Workspace defaults to the acting Session's bound Workspace. The tool is
 * hidden from and denied to Worker/subagent Sessions, like the other plugin
 * read-only tools.
 * @param ctx - real DSH Host context.
 * @param reader - the shared feature-state reader (also used by the read route).
 */
export function registerFeatureStateTools(ctx: Context, reader: FeatureStateReader): void {
  registerHostTool(ctx, defineTool({
    name: FEATURE_STATE_TOOL_NAME,
    description: localizeHostText(
      ctx,
      'Read the derived feature-state projection without writing anything. With feature, return that feature\'s { feature, hasSpec, stage, flags, counts }; without it, return the whole Workspace\'s { workspace, features, sessions, verify, hygiene, retro } (archived features are skipped before any ticket or spec is read and stay out of features and sessions, with no separate archived list in this output; naming an archived feature with feature still reads it explicitly; hygiene.count is the hygiene anomaly count computed on the same read, with no message pushed; retro is the Workspace retro read model { lastRetroAt, doneSince, hint? } — lastRetroAt is the ledger cursor (null before the first retro), doneSince counts the features whose stage turned done after it (all done features when null), and hint is the one localized next-step sentence present only when doneSince > 0; verify says whether this Workspace has any verification configured — when it is unconfigured its status is unconfigured and it carries a Domain Lead reminder to probe candidates and have the human confirm, and it never blocks a run). workspace defaults to the Workspace this Session is bound to. The projection is computed fresh on every call from existing tickets, the run record, the overall review, repair requests and live Session state; it never creates or changes tickets, runs, grants, repair requests or Sessions. stage and flags are open strings: treat a value you do not recognize as unknown instead of failing. Only the bound Domain Lead may call this tool; Worker/subagent Sessions never receive it.',
      FEATURE_STATE_TOOL_DESCRIPTION_ZH,
    ),
    isConcurrencySafe: () => true,
    parameters: {
      workspace: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'Explicit Workspace root. Omit to use the Workspace this Session is bound to.',
          '显式 Workspace 根目录；省略时使用当前绑定 Workspace。',
        ),
      },
      feature: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'One feature directory name under .scratch/. Omit to read the whole Workspace projection.',
          '.scratch/ 下的单个 feature 目录名；省略时返回整个 Workspace 投影。',
        ),
      },
    },
    output: {
      schema: FEATURE_STATE_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error(
          `${FEATURE_STATE_TOOL_NAME} requires a calling Agent (the bound Workspace Domain Lead).`,
        )
      }
      const value = await reader.read({
        agent: exec.agent,
        ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
        ...(args.feature === undefined ? {} : { feature: args.feature }),
        signal: exec.signal,
      })
      if (args.feature === undefined) {
        // The shared Workspace projection keeps only the names of archived
        // features so run activity can exclude archived runs. That list is not
        // part of the model-facing status output: the Workspace read carries
        // no archived section at all.
        const { archived: _archived, ...workspace } = value as WorkspaceFeatureState
        return workspace as never
      }
      // The output schema deliberately keeps every object open
      // (`additionalProperties: true`) so fields may only grow. TypeScript
      // then infers a `Record<string, JsonValue>` intersection that these
      // nominal interfaces do not syntactically declare; the schema still
      // validates exactly these fields.
      return value as never
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: FEATURE_STATE_TOOL_NAME,
    denialReason: 'Superagent plugin tool "superagent_status" is unavailable to Worker subagent Sessions; only the bound Workspace Domain Lead can read the feature-state projection.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_FEATURE_STATE_FORBIDDEN' },
  })

  registerHygieneTool(ctx, reader)
}

/** Chinese text for the `superagent_hygiene` tool description. */
export const HYGIENE_TOOL_DESCRIPTION_ZH = "按需读取卫生巡检明细，不写入任何文件、不推送任何消息。返回 `{ workspace, count, zombieDays, groups, retro }`：`groups` 固定六组（`specOverBudget` 超预算 spec、`ticketOverBudget` 超预算票、`danglingReferences` 悬空引用、`zombieTickets` 僵尸票、`shouldArchive` 该归档、`unconvertedCandidates` 未转化），每组都可能是空数组。每一行都点名具体 feature 和/或票号；悬空引用覆盖不存在的票号、不存在的 feature 与 spec 里已删除的路径。状态读取里的 `hygiene.count` 与本工具的 `count` 来自同一次推导，修复一条异常后两者同步变化。`retro` 与状态读取的 retro 读模型相同（`lastRetroAt` + 游标之后 stage 变 done 的 feature 数 `doneSince`，`doneSince > 0` 时带同一句提示）。`zombieDays` 默认 90，正好 90 天未变按「未超」处理，可传正整数覆盖。`workspace` 省略时使用当前绑定 Workspace。只有已绑定的领域主责可以调用本工具；Worker/subagent Session 永远不会获得它。"

/**
 * Register the on-demand `superagent_hygiene` detail tool.
 *
 * It is the second, explicitly requested entry of the same derivation the
 * status read counts: the status read adds only `hygiene.count`, and this tool
 * lists the six groups. Both are read-only and neither pushes a message.
 * @param ctx - real DSH Host context.
 * @param reader - the shared feature-state reader.
 */
function registerHygieneTool(ctx: Context, reader: FeatureStateReader): void {
  registerHostTool(ctx, defineTool({
    name: HYGIENE_TOOL_NAME,
    description: localizeHostText(
      ctx,
      'Read the hygiene sweep detail without writing a file or sending a message. Returns { workspace, count, zombieDays, groups, retro } where groups always has six arrays (specOverBudget, ticketOverBudget, danglingReferences, zombieTickets, shouldArchive, unconvertedCandidates), each possibly empty. Every row names a feature and/or a ticket; danglingReferences covers a missing ticket number, a missing feature and a spec path that no longer exists. The status read carries the same number as hygiene.count and never pushes a notification; this entry is only for the detail. retro is the same Workspace retro read model the status read carries ({ lastRetroAt, doneSince, hint? }; the hint is present only when doneSince > 0). zombieDays defaults to 90 and a ticket unchanged for exactly 90 days is not over; a positive integer overrides it. workspace defaults to the Workspace this Session is bound to. Only the bound Domain Lead may call this tool; Worker/subagent Sessions never receive it.',
      HYGIENE_TOOL_DESCRIPTION_ZH,
    ),
    isConcurrencySafe: () => true,
    parameters: {
      workspace: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'Explicit Workspace root. Omit to use the Workspace this Session is bound to.',
          '显式 Workspace 根目录；省略时使用当前绑定 Workspace。',
        ),
      },
      zombieDays: {
        type: 'integer',
        description: localizeHostText(
          ctx,
          'Zombie threshold in days (a positive integer). Defaults to 90; a ticket unchanged for exactly 90 days is not over.',
          '僵尸票阈值（正整数，单位天）。默认 90；正好 90 天未变按「未超」处理。',
        ),
      },
    },
    output: {
      schema: HYGIENE_SWEEP_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error(
          `${HYGIENE_TOOL_NAME} requires a calling Agent (the bound Workspace Domain Lead).`,
        )
      }
      // The schema types zombieDays as an integer; the runtime check keeps the
      // refusal readable for a hand-written call.
      if (args.zombieDays !== undefined
        && (!Number.isInteger(args.zombieDays) || args.zombieDays < 1)) {
        throw new Error(
          `zombieDays must be a positive integer; received ${JSON.stringify(args.zombieDays)}.`,
        )
      }
      const value = await reader.hygiene({
        agent: exec.agent,
        ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
        ...(args.zombieDays === undefined ? {} : { zombieDays: args.zombieDays }),
        signal: exec.signal,
      })
      return value as never
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: HYGIENE_TOOL_NAME,
    denialReason: 'Superagent plugin tool "superagent_hygiene" is unavailable to Worker subagent Sessions; only the bound Workspace Domain Lead can read the hygiene detail.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_HYGIENE_FORBIDDEN' },
  })
}
