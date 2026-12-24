/**
 * The model-facing `superagent_retro` entry point and its operations.
 *
 * A Workspace retro is human-triggered (`/workspace-retro`). The skill only
 * reads existing Workbench records and asks the human about at most five
 * candidates; this tool manages the one durable piece of state the flow has:
 * the retro ledger. It can
 *
 * - read the review window (default: from `lastRetroAt`, every feature) and
 *   the recorded candidate history, with `--since`, `--feature`, `--show`
 *   and `--all`-style parameters;
 * - record one candidate decision (`accepted` / `rejected` with its reason)
 *   with the fingerprint dedupe rule, so a decided pattern is not a new
 *   candidate unless a new instance appears (then it is a re-raise carrying
 *   the previous decision and reason);
 * - finish the retro by setting `lastRetroAt`.
 *
 * Only the Domain Lead bound to the Workspace may call it. Workers, the run
 * orchestrator, the Portfolio Controller and auxiliary reviewers are denied;
 * the Workspace admission is the same `requireBoundMain` every other
 * Domain-Lead-only tool uses. The tool never edits any file other than the
 * plugin's own `retro.json`.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'
import { FinalReviewStore, finalReviewStateKey } from './final-review.js'
import { isCurrentPassReview } from './feature-state.js'
import type { WorkspaceFeatureState } from './feature-state.js'
import type { FeatureStateReader } from './feature-state-tools.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import {
  RetroLedgerStore,
  planRetroCandidate,
  retroDecisionOf,
} from './retro-ledger.js'
import type {
  RetroCandidate,
  RetroCandidateStatus,
  RetroPreviousDecision,
  WorkspaceRetroRead,
} from './retro-ledger.js'
import { RETRO_CANDIDATE_STATUSES } from './retro-ledger.js'

/** Tool name, kept under the plugin's `superagent_` prefix. */
export const RETRO_TOOL_NAME = 'superagent_retro'

/** Chinese text for the `superagent_retro` tool description. */
export const RETRO_TOOL_DESCRIPTION_ZH = "读写 Workspace 级 retro 台账，供人类显式调用的 /workspace-retro 流程使用；只有绑定 Workspace 的领域主责可以调用。`read`（默认）读取复盘窗口与台账：默认自 `lastRetroAt` 以来、全部 feature（`since` 可覆盖起点，`feature` 只看一个 feature，`all` 忽略游标看全部历史，`show` 连同已决定的候选与状态一起看），返回 `{ lastRetroAt, since, feature, retro, features, dueFeatures, candidates, counts }`；`features` 列出窗口内 feature 的 stage、当前 pass 评审的 `doneAt` 与最近记录时间，`dueFeatures` 是其中 stage 为 done 且变 done 晚于起点的名字。`record` 记一条候选（`fingerprint` = 落点 + 主题、`evidence`、`landing`、`cost`、`instances`）：`status` 为 accepted / rejected 时必须带 `reason`；同一个 fingerprint 已有决定且 `instances` 没有新实例时返回 `outcome: \"duplicate\"` 且不新增候选，出现新实例时返回 `outcome: \"re-raised\"` 并带上上次决定的 `status` / `reason` / `time`，以 `reRaisedFrom` 关联新候选；同一 fingerprint 还有未决定的 open 候选时就地更新。`finish` 把所有候选决定记完之后把 `lastRetroAt` 置为当前时间。它只在 `retro.json` 里写状态与游标，不改任何其他文件、不读 session 日志。Worker、子代理、编排者、总控与只读评审者都不可用。"

const RETRO_COUNTS_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    total: { type: 'integer', required: true },
    open: { type: 'integer', required: true },
    accepted: { type: 'integer', required: true },
    rejected: { type: 'integer', required: true },
  },
} as const

const RETRO_PREVIOUS_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    id: { type: 'string', required: true },
    status: { type: 'string', required: true },
    reason: { type: 'string' },
    time: { type: 'string', required: true },
  },
} as const

const RETRO_CANDIDATE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    id: { type: 'string', required: true },
    fingerprint: { type: 'string', required: true },
    evidence: { type: 'string', required: true },
    landing: { type: 'string', required: true },
    cost: { type: 'string', required: true },
    status: { type: 'string', required: true },
    reason: { type: 'string' },
    time: { type: 'string', required: true },
    instances: { type: 'array', items: { type: 'string' } },
    reRaisedFrom: { type: 'string' },
    previous: RETRO_PREVIOUS_SCHEMA,
    newInstances: { type: 'array', items: { type: 'string' } },
  },
} as const

const RETRO_FEATURE_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    feature: { type: 'string', required: true },
    stage: { type: 'string', required: true },
    due: { type: 'boolean', required: true },
    doneAt: { type: 'string' },
    latestActivityAt: { type: 'string' },
  },
} as const

const RETRO_READ_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    lastRetroAt: {
      oneOf: [{ type: 'string' }, { type: 'null' }],
      required: true,
    },
    doneSince: { type: 'integer', required: true },
    hint: { type: 'string' },
  },
} as const

const RETRO_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {
    action: { type: 'string', required: true },
    message: { type: 'string', required: true },
    workspace: { type: 'string' },
    lastRetroAt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    since: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    feature: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    show: { type: 'boolean' },
    all: { type: 'boolean' },
    retro: RETRO_READ_SCHEMA,
    features: { type: 'array', items: RETRO_FEATURE_SCHEMA },
    dueFeatures: { type: 'array', items: { type: 'string' } },
    candidates: { type: 'array', items: RETRO_CANDIDATE_SCHEMA },
    counts: RETRO_COUNTS_SCHEMA,
    outcome: { type: 'string' },
    recorded: { type: 'boolean' },
    candidate: RETRO_CANDIDATE_SCHEMA,
    previous: RETRO_PREVIOUS_SCHEMA,
    newInstances: { type: 'array', items: { type: 'string' } },
  },
} as const

/** One feature in the retro review window. */
export interface RetroReadFeature {
  feature: string
  stage: string
  /** Stage `done` and reached after the window start (or at all without one). */
  due: boolean
  /** The current pass review's recordedAt, when the feature is done. */
  doneAt?: string
  /** Newest record file mtime under `.scratch/<feature>`, when known. */
  latestActivityAt?: string
}

/** A ledger candidate plus the re-raise context resolved from the ledger. */
export interface RetroCandidateView extends RetroCandidate {
  /** The decision the re-raised candidate carries from its predecessor. */
  previous?: RetroPreviousDecision
  /** Instances of this candidate not present on its predecessor. */
  newInstances?: string[]
}

/** The per-action count summary of the ledger. */
export interface RetroLedgerCounts {
  total: number
  open: number
  accepted: number
  rejected: number
}

/** Input of the read action. */
export interface RetroReadInput {
  agent: Agent
  workspace?: string
  signal?: AbortSignal
  /** Override the start of the review window (ISO timestamp / date). */
  since?: string
  /** Restrict the window to one feature. */
  feature?: string
  /** Include decided candidates and their status / reason / time. */
  show?: boolean
  /** Read all history: ignore the cursor and include decided candidates. */
  all?: boolean
}

/** Result of the read action. */
export interface RetroReadResult {
  action: 'read'
  message: string
  workspace: string
  lastRetroAt: string | null
  /** Effective start of the window; `null` means from the beginning. */
  since: string | null
  feature: string | null
  show: boolean
  all: boolean
  /** The same due read model `superagent_status` carries. */
  retro: WorkspaceRetroRead
  features: RetroReadFeature[]
  dueFeatures: string[]
  candidates: RetroCandidateView[]
  counts: RetroLedgerCounts
}

/** Input of the record action (one candidate, optionally already decided). */
export interface RetroRecordInput {
  agent: Agent
  workspace?: string
  signal?: AbortSignal
  /** Update one existing candidate in place instead of the dedupe path. */
  id?: string
  fingerprint: string
  evidence: string
  landing: string
  cost: string
  /** Concrete instances (feature or feature/ticket refs) that raised it. */
  instances?: string[]
  status?: RetroCandidateStatus
  reason?: string
}

/** Result of the record action. */
export interface RetroRecordResult {
  action: 'record'
  message: string
  workspace: string
  outcome: 'created' | 'updated' | 'duplicate' | 're-raised'
  recorded: boolean
  candidate?: RetroCandidateView
  /** The previous decision a re-raise (or a duplicate answer) refers to. */
  previous?: RetroPreviousDecision
  newInstances: string[]
  lastRetroAt: string | null
}

/** Input of the finish action. */
export interface RetroFinishInput {
  agent: Agent
  workspace?: string
  signal?: AbortSignal
}

/** Result of the finish action. */
export interface RetroFinishResult {
  action: 'finish'
  message: string
  workspace: string
  lastRetroAt: string
  counts: RetroLedgerCounts
}

/** The shared retro operations, used by the tool and its tests. */
export interface RetroOperations {
  read(input: RetroReadInput): Promise<RetroReadResult>
  record(input: RetroRecordInput): Promise<RetroRecordResult>
  finish(input: RetroFinishInput): Promise<RetroFinishResult>
}

/** Typed operational failure with a stable machine code. */
export class RetroToolError extends Error {
  constructor(
    readonly code: 'invalid-request' | 'reason-required' | 'candidate-not-found',
    message: string,
  ) {
    super(message)
    this.name = 'RetroToolError'
  }
}

/** Dependencies of the retro operations. */
export interface RetroOperationDependencies {
  workspace: Pick<WorkspaceOperations, 'requireBoundMain'>
  states: Pick<FeatureStateReader, 'read'>
  ledger?: RetroLedgerStore
  reviews?: Pick<FinalReviewStore, 'read'>
  /** The clock, injectable for deterministic tests. */
  now?: () => string
}

function countLedger(candidates: readonly RetroCandidate[]): RetroLedgerCounts {
  return {
    total: candidates.length,
    open: candidates.filter(candidate => candidate.status === 'open').length,
    accepted: candidates.filter(candidate => candidate.status === 'accepted').length,
    rejected: candidates.filter(candidate => candidate.status === 'rejected').length,
  }
}

function nextCandidateId(candidates: readonly RetroCandidate[]): string {
  const used = new Set(candidates.map(candidate => candidate.id))
  let max = 0
  for (const candidate of candidates) {
    const match = /^candidate-(\d+)$/u.exec(candidate.id)
    if (match !== null) max = Math.max(max, Number(match[1]))
  }
  let next = max + 1
  while (used.has(`candidate-${String(next).padStart(2, '0')}`)) next += 1
  return `candidate-${String(next).padStart(2, '0')}`
}

/** Resolve the re-raise context of one candidate from the whole ledger. */
function candidateView(candidate: RetroCandidate, all: readonly RetroCandidate[]): RetroCandidateView {
  if (candidate.reRaisedFrom === undefined) return { ...candidate }
  const previousCandidate = all.find(entry => entry.id === candidate.reRaisedFrom)
  if (previousCandidate === undefined) return { ...candidate }
  const previousInstances = new Set(previousCandidate.instances ?? [])
  return {
    ...candidate,
    previous: retroDecisionOf(previousCandidate),
    newInstances: (candidate.instances ?? []).filter(instance => !previousInstances.has(instance)),
  }
}

function instanceMatchesFeature(instance: string, feature: string): boolean {
  return instance === feature
    || instance.startsWith(`${feature}/`)
    || instance.startsWith(`${feature}:`)
    || instance.startsWith(`${feature}#`)
}

function candidateMatchesFeature(candidate: RetroCandidate, feature: string): boolean {
  return (candidate.instances ?? []).some(instance => instanceMatchesFeature(instance, feature))
}

function nonEmptyText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new RetroToolError('invalid-request', `${field} must be a non-empty string.`)
  }
  return value.trim()
}

function optionalText(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new RetroToolError('invalid-request', `${field} must be a string when present.`)
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function normalizeInstances(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) {
    throw new RetroToolError('invalid-request', 'instances must be an array of non-empty strings.')
  }
  const seen = new Set<string>()
  const instances: string[] = []
  for (const [index, item] of value.entries()) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new RetroToolError(
        'invalid-request',
        `instances[${index}] must be a non-empty string.`,
      )
    }
    const trimmed = item.trim()
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    instances.push(trimmed)
  }
  return instances.length === 0 ? undefined : instances
}

/** Newest file mtime (ms) under a feature directory, or undefined when none. */
async function latestActivity(directory: string): Promise<number | undefined> {
  let latest: number | undefined
  async function walk(current: string, depth: number): Promise<void> {
    if (depth > 4) return
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(path, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await stat(path)
        if (latest === undefined || info.mtimeMs > latest) latest = info.mtimeMs
      } catch {
        // A file that vanished between readdir and stat simply does not count.
      }
    }
  }
  await walk(directory, 0)
  return latest
}

/**
 * Create the retro operations shared by the tool and its tests.
 * @param _ctx - real Host context (kept for symmetry with the other domains).
 * @param deps - Workspace admission, the shared feature-state reader, the
 *   ledger / review stores and the clock.
 * @returns the read / record / finish operations of the retro ledger.
 */
export function createRetroOperations(
  _ctx: Context,
  deps: RetroOperationDependencies,
): RetroOperations {
  const ledger = deps.ledger ?? new RetroLedgerStore()
  const reviews = deps.reviews ?? new FinalReviewStore()
  const now = deps.now ?? (() => new Date().toISOString())

  async function rootFor(input: {
    agent: Agent
    workspace?: string
    signal?: AbortSignal
  }): Promise<string> {
    const binding = await deps.workspace.requireBoundMain({
      agent: input.agent,
      ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    return binding.workspace.root
  }

  return {
    async read(input) {
      const root = await rootFor(input)
      const state = await deps.states.read({
        agent: input.agent,
        workspace: root,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      }) as WorkspaceFeatureState
      const [ledgerState, reviewState] = await Promise.all([
        ledger.read(),
        reviews.read(),
      ])
      const lastRetroAt = ledgerState.lastRetroAt ?? null
      const rawSince = optionalText(input.since, 'since')
      if (rawSince !== undefined && !Number.isFinite(Date.parse(rawSince))) {
        throw new RetroToolError(
          'invalid-request',
          `since must be a valid ISO date or timestamp; received ${JSON.stringify(input.since)}.`,
        )
      }
      const all = input.all === true
      const show = all || input.show === true
      const since = all ? null : (rawSince ?? lastRetroAt)
      const boundary = since === null ? undefined : Date.parse(since)
      const featureFilter = optionalText(input.feature, 'feature') ?? null

      const entries: Array<RetroReadFeature & { inWindow: boolean }> = []
      for (const featureState of state.features) {
        const review = reviewState.reviews[finalReviewStateKey(root, featureState.feature)]
        let doneAt: string | undefined
        if (featureState.stage === 'done' && review !== undefined) {
          const current = featureState.tasks === undefined
            || isCurrentPassReview(featureState.tasks, review)
          if (current) doneAt = review.recordedAt
        }
        const due = featureState.stage === 'done'
          && (boundary === undefined
            || (doneAt !== undefined && Date.parse(doneAt) > boundary))
        const latest = await latestActivity(join(root, '.scratch', featureState.feature))
        const inWindow = boundary === undefined
          || due
          || (latest !== undefined && latest > boundary)
        entries.push({
          feature: featureState.feature,
          stage: featureState.stage,
          due,
          ...(doneAt === undefined ? {} : { doneAt }),
          ...(latest === undefined ? {} : { latestActivityAt: new Date(latest).toISOString() }),
          inWindow,
        })
      }

      const inWindow = entries.filter(entry => entry.inWindow)
      const features: RetroReadFeature[] = inWindow
        .filter(entry => featureFilter === null || entry.feature === featureFilter)
        .map(({ inWindow: _inWindow, ...entry }) => entry)
      const dueFeatures = features.filter(entry => entry.due).map(entry => entry.feature)

      let candidates = ledgerState.candidates.map(candidate => candidateView(candidate, ledgerState.candidates))
      if (featureFilter !== null) {
        candidates = candidates.filter(candidate => candidateMatchesFeature(candidate, featureFilter))
      }
      if (!show) candidates = candidates.filter(candidate => candidate.status === 'open')
      if (rawSince !== undefined && !all) {
        const cutoff = Date.parse(rawSince)
        candidates = candidates.filter(candidate => Date.parse(candidate.time) > cutoff)
      }

      const retro: WorkspaceRetroRead = state.retro ?? {
        lastRetroAt,
        doneSince: entries.filter(entry => entry.due).length,
      }
      const counts = countLedger(ledgerState.candidates)
      const message = `Workspace retro ledger for ${root}: lastRetroAt ${lastRetroAt ?? 'never'}; `
        + `window since ${since ?? 'the beginning'}${featureFilter === null ? '' : ` for feature ${featureFilter}`}; `
        + `${features.length} feature(s) in the window, ${dueFeatures.length} due; `
        + `${candidates.length} candidate(s) listed${show ? ' with decided history' : ' (open only)'}; `
        + `${counts.total} recorded in total.`
      return {
        action: 'read',
        message,
        workspace: root,
        lastRetroAt,
        since,
        feature: featureFilter,
        show,
        all,
        retro,
        features,
        dueFeatures,
        candidates,
        counts,
      }
    },

    async record(input) {
      const root = await rootFor(input)
      const id = optionalText(input.id, 'id')
      const fingerprint = nonEmptyText(input.fingerprint, 'fingerprint')
      const evidence = nonEmptyText(input.evidence, 'evidence')
      const landing = nonEmptyText(input.landing, 'landing')
      const cost = nonEmptyText(input.cost, 'cost')
      const instances = normalizeInstances(input.instances)
      const status = (input.status ?? 'open') as RetroCandidateStatus
      if (!(RETRO_CANDIDATE_STATUSES as readonly string[]).includes(status)) {
        throw new RetroToolError(
          'invalid-request',
          `status must be one of ${RETRO_CANDIDATE_STATUSES.join(', ')}; received ${JSON.stringify(input.status)}.`,
        )
      }
      const reason = optionalText(input.reason, 'reason')
      if ((status === 'accepted' || status === 'rejected') && reason === undefined) {
        throw new RetroToolError(
          'reason-required',
          `A ${status} candidate requires a non-empty reason.`,
        )
      }

      return await ledger.run((state): RetroRecordResult => {
        const time = now()
        if (id !== undefined) {
          const target = state.candidates.find(candidate => candidate.id === id)
          if (target === undefined) {
            throw new RetroToolError(
              'candidate-not-found',
              `No retro candidate with id ${JSON.stringify(id)} exists in the ledger.`,
            )
          }
          target.fingerprint = fingerprint
          target.evidence = evidence
          target.landing = landing
          target.cost = cost
          target.status = status
          target.time = time
          if (reason === undefined) delete target.reason
          else target.reason = reason
          if (instances === undefined) delete target.instances
          else target.instances = instances
          return {
            action: 'record',
            message: `Updated candidate ${target.id} to ${status}${reason === undefined ? '' : `: ${reason}`}.`,
            workspace: root,
            outcome: 'updated',
            recorded: true,
            candidate: candidateView(target, state.candidates),
            newInstances: [],
            lastRetroAt: state.lastRetroAt ?? null,
          }
        }

        const plan = planRetroCandidate(state.candidates, {
          fingerprint,
          ...(instances === undefined ? {} : { instances }),
        })
        if (plan.outcome === 'duplicate') {
          const previous = retroDecisionOf(plan.previous!)
          return {
            action: 'record',
            message: `Not recorded: fingerprint ${JSON.stringify(fingerprint)} was already decided `
              + `(${previous.status}${previous.reason === undefined ? '' : `: ${previous.reason}`}) `
              + 'and no new instance was offered.',
            workspace: root,
            outcome: 'duplicate',
            recorded: false,
            candidate: candidateView(plan.previous!, state.candidates),
            previous,
            newInstances: [],
            lastRetroAt: state.lastRetroAt ?? null,
          }
        }

        if (plan.outcome === 'open') {
          const target = plan.previous!
          target.fingerprint = fingerprint
          target.evidence = evidence
          target.landing = landing
          target.cost = cost
          target.status = status
          target.time = time
          if (reason === undefined) delete target.reason
          else target.reason = reason
          if (instances === undefined) delete target.instances
          else target.instances = instances
          return {
            action: 'record',
            message: `Updated the still-open candidate ${target.id} to ${status}`
              + `${reason === undefined ? '' : `: ${reason}`}.`,
            workspace: root,
            outcome: 'updated',
            recorded: true,
            candidate: candidateView(target, state.candidates),
            newInstances: [],
            lastRetroAt: state.lastRetroAt ?? null,
          }
        }

        const candidate: RetroCandidate = {
          id: nextCandidateId(state.candidates),
          fingerprint,
          evidence,
          landing,
          cost,
          status,
          ...(reason === undefined ? {} : { reason }),
          ...(instances === undefined ? {} : { instances }),
          ...(plan.outcome === 're-raise' ? { reRaisedFrom: plan.previous!.id } : {}),
          time,
        }
        state.candidates.push(candidate)
        if (plan.outcome === 're-raise') {
          const previous = retroDecisionOf(plan.previous!)
          return {
            action: 'record',
            message: `Re-raised candidate ${candidate.id} from ${previous.id} after new instance(s): `
              + `${plan.newInstances.join(', ')}. Previous decision: ${previous.status}`
              + `${previous.reason === undefined ? '' : ` — ${previous.reason}`} (${previous.time}).`,
            workspace: root,
            outcome: 're-raised',
            recorded: true,
            candidate: candidateView(candidate, state.candidates),
            previous,
            newInstances: plan.newInstances,
            lastRetroAt: state.lastRetroAt ?? null,
          }
        }
        return {
          action: 'record',
          message: `Recorded candidate ${candidate.id} (${status}) for fingerprint ${JSON.stringify(fingerprint)}`
            + `${reason === undefined ? '' : `: ${reason}`}.`,
          workspace: root,
          outcome: 'created',
          recorded: true,
          candidate: candidateView(candidate, state.candidates),
          newInstances: plan.newInstances,
          lastRetroAt: state.lastRetroAt ?? null,
        }
      })
    },

    async finish(input) {
      const root = await rootFor(input)
      const result = await ledger.run((state) => {
        const completedAt = now()
        state.lastRetroAt = completedAt
        return { lastRetroAt: completedAt, counts: countLedger(state.candidates) }
      })
      const message = `Retro finished at ${result.lastRetroAt}; lastRetroAt is now the ledger cursor. `
        + `${result.counts.total} candidate(s) recorded (${result.counts.open} still open).`
      return {
        action: 'finish',
        message,
        workspace: root,
        lastRetroAt: result.lastRetroAt,
        counts: result.counts,
      }
    },
  }
}

/**
 * Register the `superagent_retro` tool and its Worker guard.
 * @param ctx - real DSH Host context.
 * @param deps - the shared Workspace admission and feature-state read.
 * @returns the operations behind the tool.
 */
export function registerRetroTools(
  ctx: Context,
  deps: RetroOperationDependencies,
): RetroOperations {
  const operations = createRetroOperations(ctx, deps)
  registerHostTool(ctx, defineTool({
    name: RETRO_TOOL_NAME,
    description: localizeHostText(
      ctx,
      'Read and maintain the Workspace retro ledger for the human-invoked /workspace-retro flow; only the Workspace-bound Domain Lead may call it. '
        + 'action read (the default) reads the review window and the ledger: by default from lastRetroAt across all features, since overrides the window start, feature narrows it to one feature, all ignores the cursor and reads the full history, and show includes decided candidates with their status. '
        + 'It returns { lastRetroAt, since, feature, retro, features, dueFeatures, candidates, counts }; each feature carries its stage, the current pass review doneAt and the latest record time, and dueFeatures names the ones whose stage turned done after the window start. '
        + 'action record records one candidate (fingerprint = landing + topic, evidence, landing, cost, instances); accepted / rejected requires a non-empty reason. '
        + 'When the same fingerprint already has a decision and instances add no new instance the result is outcome "duplicate" and no candidate is added; with a new instance the result is outcome "re-raised" and carries the previous decision status / reason / time linked through reRaisedFrom. '
        + 'A still-open candidate with the same fingerprint is updated in place. '
        + 'action finish sets lastRetroAt to now after all candidate decisions are recorded. '
        + 'It writes only retro.json: no other file changes and session logs are never read. Workers, subagents, the orchestrator, the Portfolio Controller and read-only reviewers never get this tool.',
      RETRO_TOOL_DESCRIPTION_ZH,
    ),
    isConcurrencySafe: args => args.action === 'read',
    parameters: {
      workspace: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'Explicit Workspace root. Omit to use the Workspace this Session is bound to.',
          '显式 Workspace 根目录；省略时使用当前绑定 Workspace。',
        ),
      },
      action: {
        type: 'string',
        enum: ['read', 'record', 'finish'],
        required: true,
        description: localizeHostText(
          ctx,
          'Retro ledger operation: read (default; the review window and candidate history), record (one candidate decision) or finish (set lastRetroAt).',
          '台账操作：read（默认；读复盘窗口与候选历史）、record（记一条候选决定）或 finish（置 lastRetroAt）。',
        ),
      },
      since: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'read only: override the start of the review window (ISO date or timestamp). Defaults to lastRetroAt; with no cursor the whole history is in the window.',
          '仅 read：覆盖复盘窗口起点（ISO 日期或时间戳）。默认取 lastRetroAt；还没有游标时窗口为全部历史。',
        ),
      },
      feature: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'read only: restrict the window and the candidates to one feature.',
          '仅 read：把窗口与候选限定到一个 feature。',
        ),
      },
      show: {
        type: 'boolean',
        description: localizeHostText(
          ctx,
          'read only: include decided candidates with their status, reason and time (the full candidate ledger for the feature filter).',
          '仅 read：连同已决定的候选与它们的 status / reason / time 一起返回（按 feature 过滤）。',
        ),
      },
      all: {
        type: 'boolean',
        description: localizeHostText(
          ctx,
          'read only: ignore lastRetroAt and since and read the full history; implies show.',
          '仅 read：忽略 lastRetroAt 与 since，读全部历史；同时包含已决定候选。',
        ),
      },
      id: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'record only: update this existing candidate id in place instead of using the dedupe path.',
          '仅 record：直接更新这个已存在的候选 id，不走去重路径。',
        ),
      },
      fingerprint: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'record only: the dedupe key, the landing plus the topic (a stable string such as "AGENTS.md#write-scope:missing-file").',
          '仅 record：去重键，即落点 + 主题（稳定的字符串，例如 "AGENTS.md#write-scope:missing-file"）。',
        ),
      },
      evidence: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'record only: evidence across features (ticket ids / counts). Required.',
          '仅 record：证据（跨 feature 的票号 / 次数）。必填。',
        ),
      },
      landing: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'record only: where the change lands (which AGENTS.md section / skill / ticket template / automatic check). Without a landing there is no candidate.',
          '仅 record：落点（AGENTS.md 哪段 / skill / 票模板 / 自动检查）。没有落点就不写候选。',
        ),
      },
      cost: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'record only: the cost of the change. Required.',
          '仅 record：改动的代价。必填。',
        ),
      },
      instances: {
        type: 'array',
        items: { type: 'string' },
        description: localizeHostText(
          ctx,
          'record only: the concrete instances that raised the candidate, as feature names or feature/ticket refs (e.g. "alpha", "alpha/01"). A decided fingerprint is re-raised only when one of these is new.',
          '仅 record：催生该候选的具体实例，写 feature 名或 feature/票号（如 "alpha"、"alpha/01"）。已决定的 fingerprint 只有在出现新实例时才会重提。',
        ),
      },
      status: {
        type: 'string',
        enum: ['open', 'accepted', 'rejected'],
        description: localizeHostText(
          ctx,
          'record only: the decision. Defaults to open; accepted and rejected require a reason.',
          '仅 record：决定。默认 open；accepted / rejected 必须带 reason。',
        ),
      },
      reason: {
        type: 'string',
        description: localizeHostText(
          ctx,
          'record only: why the candidate was accepted or rejected. Required for accepted / rejected and stored in the ledger.',
          '仅 record：接受或拒绝的理由。accepted / rejected 必填，并写入台账。',
        ),
      },
    },
    output: {
      schema: RETRO_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: String(value.message) }],
    },
    async execute(args, exec) {
      if (exec.agent === undefined) {
        throw new Error(`${RETRO_TOOL_NAME} requires a calling Agent (the bound Workspace Domain Lead).`)
      }
      const agent = exec.agent
      if (args.action === 'read') {
        const value = await operations.read({
          agent,
          ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
          ...(args.since === undefined ? {} : { since: args.since }),
          ...(args.feature === undefined ? {} : { feature: args.feature }),
          ...(args.show === undefined ? {} : { show: args.show }),
          ...(args.all === undefined ? {} : { all: args.all }),
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        })
        return value as never
      }
      if (args.action === 'record') {
        if (args.fingerprint === undefined || args.evidence === undefined
          || args.landing === undefined || args.cost === undefined) {
          throw new Error(`${RETRO_TOOL_NAME} record requires fingerprint, evidence, landing and cost.`)
        }
        const value = await operations.record({
          agent,
          ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
          ...(args.id === undefined ? {} : { id: args.id }),
          fingerprint: args.fingerprint,
          evidence: args.evidence,
          landing: args.landing,
          cost: args.cost,
          ...(args.instances === undefined ? {} : { instances: args.instances }),
          ...(args.status === undefined ? {} : { status: args.status }),
          ...(args.reason === undefined ? {} : { reason: args.reason }),
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        })
        return value as never
      }
      if (args.action === 'finish') {
        const value = await operations.finish({
          agent,
          ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
          ...(exec.signal === undefined ? {} : { signal: exec.signal }),
        })
        return value as never
      }
      throw new Error(`unsupported action ${String(args.action)}`)
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: RETRO_TOOL_NAME,
    denialReason: 'Superagent plugin tool "superagent_retro" is unavailable to Worker subagent Sessions; only the bound Workspace Domain Lead can read or write the retro ledger.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_RETRO_FORBIDDEN' },
  })

  return operations
}
