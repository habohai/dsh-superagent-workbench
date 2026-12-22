/**
 * The model-facing read-only feature-state tool and the shared read helper
 * used by both exposure entries.
 *
 * `superagent_status` (this file) and the panel read route's `action=state`
 * (`src/workspace-read-route.ts`) call the same `createFeatureStateReader`,
 * which in turn wraps `createFeatureStateOperations` from
 * `src/feature-state.ts`. There is exactly one derivation; neither entry may
 * re-implement or reshape the projection.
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
import type { FeatureState, WorkspaceFeatureState } from './feature-state.js'
import { TaskOperationError, normalizeTaskFeature } from './task-operations.js'
import type { TaskOperations } from './task-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const FEATURE_STATE_TOOL_NAME = 'superagent_status'

/** Chinese text for the `superagent_status` tool description. */
export const FEATURE_STATE_TOOL_DESCRIPTION_ZH = "读取派生的 feature 状态投影，不写入任何状态。给出 feature 时返回该 feature 的 `{ feature, hasSpec, stage, flags, counts }`；省略时返回整个 Workspace 的 `{ workspace, features, archived, sessions }`（已归档的 feature 从 `features` 与 `sessions` 跳过，只列在只读的 `archived` 段）。`workspace` 省略时使用当前绑定 Workspace。投影每次调用都从现有票、run 记录、整体 review、修复请求与 live Session 现算；绝不创建或修改票、run、grant、修复请求或 Session。`stage` 与 `flags` 是开放字符串：无法识别的值按未知处理，不要因此失败。只有已绑定的领域主责可以调用本工具；Worker/subagent Session 永远不会获得它。"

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

const WORKSPACE_FEATURE_STATE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    workspace: { type: 'string', required: true },
    features: { type: 'array', required: true, items: FEATURE_STATE_SCHEMA },
    archived: {
      type: 'array',
      required: true,
      items: FEATURE_STATE_SCHEMA,
      description: 'The read-only archived list: archived feature projections, each with the archived flag set (stage stays done).',
    },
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

/** Existing handles the shared read reuses: no new state, no new reader. */
export interface FeatureStateReaderDependencies {
  /** Admission and Workspace resolution (`requireBoundMain`). */
  workspace: Pick<WorkspaceOperations, 'requireBoundMain'>
  /** Ticket loading (`TaskOperations.list`) used by `feature-state.ts`. */
  tasks: Pick<TaskOperations, 'list'>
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
  const states = createFeatureStateOperations(ctx, { tasks: deps.tasks })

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
      'Read the derived feature-state projection without writing anything. With feature, return that feature\'s { feature, hasSpec, stage, flags, counts }; without it, return the whole Workspace\'s { workspace, features, archived, sessions } (archived features are skipped from features and sessions and listed only in the read-only archived section). workspace defaults to the Workspace this Session is bound to. The projection is computed fresh on every call from existing tickets, the run record, the overall review, repair requests and live Session state; it never creates or changes tickets, runs, grants, repair requests or Sessions. stage and flags are open strings: treat a value you do not recognize as unknown instead of failing. Only the bound Domain Lead may call this tool; Worker/subagent Sessions never receive it.',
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
}
