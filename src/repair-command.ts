/**
 * The human-only `/workspace-repair` command and the read-only repair report
 * behind it.
 *
 * Three blocks, always in this order and always all three:
 * 1. every open Portfolio Controller repair request, grouped by workspace,
 *    feature and ticket;
 * 2. the pending list: the computed `need_you` inventory (blocked and
 *    needs-decision tickets plus every derived row that waits for a person);
 * 3. one recently settled `accepted` and one `rejected` request as examples.
 *
 * The report is strictly read-only. It writes no ticket, no repair-request
 * record and no run state, and it carries no wall-clock timestamp, so running
 * it twice against the same inputs prints exactly the same text.
 *
 * Reading is one reusable function (`readRepairReport`) plus one pure builder
 * (`buildRepairReport`) and one renderer (`renderRepairReport`); the
 * `/workspace-repair` skill and the read-only `superagent_repair` tool both go
 * through it, so a planning Session can read the ledger and the pending list
 * when a human simply asks, not only through the command. The command is the
 * explicit entry, never the only one.
 */

import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { SkillRegistration } from '@deepseek-ai/dsh-skill'
import { localizeHostText, registerHostTool } from './host-i18n.js'
import type { RepairRequest, RepairRequestState } from './repair-requests.js'
import { stripSkillFrontmatter } from './skills.js'
import type { TaskOperations, TaskView } from './task-operations.js'
import { guardToolFromWorkers } from './worker-tool-visibility.js'

/** Human-only slash command that prints the repair report. */
export const WORKSPACE_REPAIR_SKILL_NAME = 'workspace-repair'

/** Model-facing read-only tool that returns the same repair report. */
export const WORKSPACE_REPAIR_TOOL_NAME = 'superagent_repair'

/** Heading of the first block: open repair requests by workspace/feature/ticket. */
export const REPAIR_REPORT_OPEN_HEADING = '## Open repair requests'

/** Heading of the second block: blocked / needs-decision tickets and person waits. */
export const REPAIR_REPORT_PENDING_HEADING = '## Pending list'

/** Heading of the third block: one recent accepted and one recent rejected example. */
export const REPAIR_REPORT_SETTLED_HEADING = '## Recently settled'

const REPAIR_SKILL_DESCRIPTION = 'Human command that prints the read-only repair report for the bound Workspace after the human explicitly invokes /workspace-repair: open Portfolio Controller repair requests grouped by workspace, feature and ticket, the pending list (blocked or needs-decision tickets plus every need_you row that waits for a person), and one recently settled accepted and one rejected request as examples. It never creates or changes a ticket, repair request or run state.'

const REPAIR_TOOL_DESCRIPTION = 'Read the read-only repair report for the bound Workspace: open Portfolio Controller repair requests grouped by workspace, feature and ticket, the pending list (blocked or needs-decision tickets plus every need_you row that waits for a person), and one recently settled accepted and one rejected request as examples. Call this when a human asks what still needs attention in this Workspace. It never creates or edits a ticket, a repair request, run state or any file, and it prints the same text for the same inputs. Only the bound Workspace main Session may call it; Worker and subagent Sessions never receive it.'

/** One open repair request, reduced to the fields the report prints. */
export interface RepairReportOpenRequest {
  workspace: string
  feature: string
  /** Feature-qualified Task id or the exact ticket reference the controller named. */
  task: string
  kind: string
  risk: string
  phenomenon: string
  evidence: string
  suggestion: string
  createdAt: string
}

/** One pending-list row, derived from the computed `need_you` inventory. */
export interface RepairReportPendingRow {
  /** Ticket id (`<feature>/<NN>`) or a derived non-ticket row id. */
  id: string
  feature: string
  /** Recorded execution state (`blocked`, `needs-decision`, `failed`, ...). */
  execution: string
  /** What a person must still do, when the derived row names it. */
  waitsFor?: string
}

/** One settled request used as the "recently settled" example. */
export interface RepairReportSettledExample {
  workspace: string
  feature: string
  task: string
  kind: string
  risk: string
  status: 'accepted' | 'rejected'
  settledAt?: string
  resolution?: string
}

/** The three-block repair report. */
export interface RepairReport {
  /** Canonical Workspace root the report is scoped to. */
  workspace: string
  /** Open repair requests, sorted and grouped by workspace/feature/ticket. */
  open: RepairReportOpenRequest[]
  pending: {
    rows: RepairReportPendingRow[]
    /** Rows whose execution is `blocked` or `failed`. */
    blocked: number
    /** Rows whose execution is `needs-decision`. */
    needsDecision: number
    /** Any other person-stage row such as a derived orchestrator failure. */
    other: number
  }
  recent: {
    accepted?: RepairReportSettledExample
    rejected?: RepairReportSettledExample
  }
}

/** The minimal `need_you` row the report builder consumes. */
export interface RepairReportPendingInput {
  id: string
  feature: string
  execution: string
  waitsFor?: string
}

/** Input for the pure report builder. */
export interface BuildRepairReportInput {
  /** Canonical Workspace root. */
  workspace: string
  /** Computed `need_you` rows for that Workspace. */
  tickets: readonly RepairReportPendingInput[]
  /** Every ledger record; the builder filters by workspace and status. */
  requests: readonly RepairRequest[]
}

/** Runtime seams the read-only report needs. */
export interface RepairReportDeps {
  /** The same computed `need_you` scan the panel, controller and wake-up use. */
  tasks: Pick<TaskOperations, 'needYou'>
  /** The repair-request ledger; reading never creates the file. */
  repairRequests: { read(): Promise<RepairRequestState> }
}

/** Input for one repair-report read. */
export interface ReadRepairReportInput {
  /** The calling Agent; `need_you` resolves its bound Workspace. */
  agent: Agent
  signal?: AbortSignal
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

function sortedOpenRequests(
  workspace: string,
  requests: readonly RepairRequest[],
): RepairReportOpenRequest[] {
  return requests
    .filter(request => request.status === 'open' && request.workspace === workspace)
    .map((request): RepairReportOpenRequest => ({
      workspace: request.workspace,
      feature: request.feature,
      task: request.task,
      kind: request.kind,
      risk: request.risk,
      phenomenon: request.phenomenon,
      evidence: request.evidence,
      suggestion: request.suggestion,
      createdAt: request.createdAt,
    }))
    .sort((left, right) => (
      left.workspace.localeCompare(right.workspace)
      || left.feature.localeCompare(right.feature)
      || left.task.localeCompare(right.task)
      || left.kind.localeCompare(right.kind)
      || left.createdAt.localeCompare(right.createdAt)
    ))
}

function sortedPendingRows(tickets: readonly RepairReportPendingInput[]): RepairReportPendingRow[] {
  return tickets
    .map((ticket): RepairReportPendingRow => ({
      id: ticket.id,
      feature: ticket.feature,
      execution: ticket.execution,
      ...(ticket.waitsFor === undefined ? {} : { waitsFor: ticket.waitsFor }),
    }))
    .sort((left, right) => (
      left.feature.localeCompare(right.feature) || left.id.localeCompare(right.id)
    ))
}

function settledExample(request: RepairRequest): RepairReportSettledExample {
  return {
    workspace: request.workspace,
    feature: request.feature,
    task: request.task,
    kind: request.kind,
    risk: request.risk,
    status: request.status === 'accepted' ? 'accepted' : 'rejected',
    ...(request.settledAt === undefined ? {} : { settledAt: request.settledAt }),
    ...(request.resolution === undefined ? {} : { resolution: request.resolution }),
  }
}

function latestSettled(
  workspace: string,
  requests: readonly RepairRequest[],
  status: 'accepted' | 'rejected',
): RepairReportSettledExample | undefined {
  const eligible = requests
    .filter(request => request.status === status && request.workspace === workspace)
    .slice()
    .sort((left, right) => {
      const leftTime = left.settledAt ?? left.createdAt
      const rightTime = right.settledAt ?? right.createdAt
      return leftTime.localeCompare(rightTime) || left.id.localeCompare(right.id)
    })
  const latest = eligible.at(-1)
  return latest === undefined ? undefined : settledExample(latest)
}

/**
 * Build the deterministic three-block report from already-read inputs. Pure:
 * it takes no clock, writes nothing and returns a stable order for stable
 * inputs.
 * @param input - the Workspace root, its computed `need_you` rows and the ledger records.
 * @returns the grouped open requests, the pending summary and the settled examples.
 */
export function buildRepairReport(input: BuildRepairReportInput): RepairReport {
  const rows = sortedPendingRows(input.tickets)
  const accepted = latestSettled(input.workspace, input.requests, 'accepted')
  const rejected = latestSettled(input.workspace, input.requests, 'rejected')
  return {
    workspace: input.workspace,
    open: sortedOpenRequests(input.workspace, input.requests),
    pending: {
      rows,
      blocked: rows.filter(row => row.execution === 'blocked' || row.execution === 'failed').length,
      needsDecision: rows.filter(row => row.execution === 'needs-decision').length,
      other: rows.filter(row => row.execution !== 'blocked'
        && row.execution !== 'failed'
        && row.execution !== 'needs-decision').length,
    },
    recent: {
      ...(accepted === undefined ? {} : { accepted }),
      ...(rejected === undefined ? {} : { rejected }),
    },
  }
}

/**
 * Read the repair ledger and the pending list and build the report. Read-only:
 * the ledger is only read, and the pending list is the same computed `need_you`
 * query every other read path uses.
 * @param deps - the `need_you` scan and the repair-request ledger.
 * @param input - the calling Agent and its cancellation signal.
 * @returns the report for the Agent's bound Workspace.
 */
export async function readRepairReport(
  deps: RepairReportDeps,
  input: ReadRepairReportInput,
): Promise<RepairReport> {
  const [needYou, state] = await Promise.all([
    deps.tasks.needYou({
      agent: input.agent,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }),
    deps.repairRequests.read(),
  ])
  return buildRepairReport({
    workspace: needYou.workspace,
    tickets: needYou.tasks.map((task: TaskView): RepairReportPendingInput => ({
      id: task.id,
      feature: task.feature,
      execution: task.execution,
      ...(task.waitsFor === undefined ? {} : { waitsFor: task.waitsFor }),
    })),
    requests: Object.values(state.requests),
  })
}

function settledLine(example: RepairReportSettledExample | undefined): string {
  if (example === undefined) return 'none recorded'
  const settledAt = example.settledAt === undefined || example.settledAt === ''
    ? 'unknown'
    : example.settledAt
  const resolution = example.resolution === undefined || oneLine(example.resolution) === ''
    ? '(no resolution note)'
    : oneLine(example.resolution)
  return `${example.workspace}/${example.task} | ${example.kind} | ${example.risk} | settled ${settledAt} | ${resolution}`
}

/**
 * Render the report as the exact text the command prints. Deterministic: no
 * timestamp, no locale-dependent formatting and one fixed line shape per row.
 * @param report - the built report.
 * @returns the three-block text, newline-terminated.
 */
export function renderRepairReport(report: RepairReport): string {
  const lines: string[] = [`Workspace repair report: ${report.workspace}`, '']

  lines.push(`${REPAIR_REPORT_OPEN_HEADING} (${report.open.length})`, '')
  if (report.open.length === 0) {
    lines.push('No open repair request.')
  } else {
    let workspace = ''
    let feature = ''
    for (const request of report.open) {
      if (request.workspace !== workspace) {
        workspace = request.workspace
        feature = ''
        lines.push(workspace)
      }
      if (request.feature !== feature) {
        feature = request.feature
        lines.push(`  ${feature}`)
      }
      lines.push(`    ${request.task} | ${request.kind} | ${request.risk} | opened ${oneLine(request.createdAt)}`)
      lines.push(`      phenomenon: ${oneLine(request.phenomenon)}`)
      if (oneLine(request.evidence) !== '') lines.push(`      evidence: ${oneLine(request.evidence)}`)
      if (oneLine(request.suggestion) !== '') lines.push(`      suggestion: ${oneLine(request.suggestion)}`)
    }
  }

  lines.push('', `${REPAIR_REPORT_PENDING_HEADING} (${report.pending.rows.length})`, '')
  if (report.pending.rows.length === 0) {
    lines.push('No blocked or needs-decision ticket and no need_you row waits for a person.')
  } else {
    const counts = [
      `${report.pending.blocked} blocked`,
      `${report.pending.needsDecision} needs-decision`,
    ]
    if (report.pending.other > 0) counts.push(`${report.pending.other} other person row(s)`)
    lines.push(`${counts.join(', ')}.`)
    for (const row of report.pending.rows) {
      lines.push(`- ${row.id} (${row.feature}) | ${row.execution} | waits for ${row.waitsFor ?? 'a person'}`)
    }
  }

  lines.push('', REPAIR_REPORT_SETTLED_HEADING, '')
  lines.push(`accepted: ${settledLine(report.recent.accepted)}`)
  lines.push(`rejected: ${settledLine(report.recent.rejected)}`)

  return `${lines.join('\n')}\n`
}

/**
 * Build the packaged repair-skill registration from an explicit asset body.
 * The registration is always human-invocable and never model-invocable: the
 * model must not print a repair report on its own, and Workers never receive
 * the skill.
 * @param input - asset path, asset text and the already-localized description.
 * @returns the registration accepted by `ctx.skills.register()`.
 */
export function workspaceRepairSkillRegistration(input: {
  /** Absolute path of the packaged asset. */
  path: string
  /** Raw asset text, frontmatter included. */
  content: string
  /** Description in the activation language. */
  description: string
}): SkillRegistration {
  return {
    name: WORKSPACE_REPAIR_SKILL_NAME,
    description: input.description,
    source: 'runtime',
    provider: 'dsh-superagent-workbench',
    path: input.path,
    resourceBase: { kind: 'directory', path: dirname(input.path) },
    content: stripSkillFrontmatter(input.content).trimEnd(),
    invocation: {
      modelInvocable: false,
      userInvocable: true,
    },
  }
}

/**
 * Register the packaged `workspace-repair` skill for the plugin's lifetime.
 * @param ctx - real DSH Host context carrying the skill registry.
 */
export function registerWorkspaceRepairSkill(ctx: Context): void {
  const path = fileURLToPath(new URL('../assets/skills/workspace-repair.md', import.meta.url))
  ctx.skills.register(workspaceRepairSkillRegistration({
    path,
    content: readFileSync(path, 'utf8'),
    description: localizeHostText(ctx, REPAIR_SKILL_DESCRIPTION),
  }))
}

const REPAIR_TOOL_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workspaceRoot: { type: 'string', required: true, description: 'Canonical Workspace root the report is scoped to.' },
    report: { type: 'string', required: true, description: 'The exact three-block report text.' },
    openRequests: { type: 'integer', required: true, description: 'Number of open repair requests in the report.' },
    pendingRows: { type: 'integer', required: true, description: 'Number of pending-list rows in the report.' },
  },
} as const

/**
 * Register the read-only `superagent_repair` tool for the bound Workspace main
 * Session. It is the shared read path: a planning Session can read the ledger
 * and pending list when a human simply asks, without the explicit command.
 * @param ctx - real DSH Host context.
 * @param deps - the `need_you` scan and the repair-request ledger.
 */
export function registerWorkspaceRepairTools(ctx: Context, deps: RepairReportDeps): void {
  registerHostTool(ctx, defineTool({
    name: WORKSPACE_REPAIR_TOOL_NAME,
    description: REPAIR_TOOL_DESCRIPTION,
    isConcurrencySafe: () => true,
    parameters: {},
    output: {
      schema: REPAIR_TOOL_RESULT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    async execute(_args, exec) {
      if (exec.agent === undefined) {
        throw new Error('superagent_repair requires the bound Workspace main Session as its caller.')
      }
      const report = await readRepairReport(deps, { agent: exec.agent, signal: exec.signal })
      return {
        workspaceRoot: report.workspace,
        report: renderRepairReport(report),
        openRequests: report.open.length,
        pendingRows: report.pending.rows.length,
      }
    },
  }))

  guardToolFromWorkers(ctx, {
    toolName: WORKSPACE_REPAIR_TOOL_NAME,
    denialReason: 'Worker and subagent Sessions never receive the read-only repair report; only the bound Workspace main Session can read it.',
    denialInfo: { name: 'SuperagentError', code: 'WORKER_REPAIR_FORBIDDEN' },
  })
}
