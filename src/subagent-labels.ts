/**
 * Subagent activation labels and spawn-name segments.
 *
 * DSH's built-in subagent column is flat: it shows the durable catalog label
 * but not the hierarchical name path. The label therefore names the role plus
 * its object, while the spawn `name` is the path segment shown by `path` and
 * the hover origin card. DSH's own subagent column is left untouched.
 */

import type { Context } from '@deepseek-ai/cordis'
import { hostLanguage } from './host-language.js'

/** Roles whose activation labels this plugin writes. */
export type SubagentRole = 'orchestrator' | 'worker'

const ROLE_LABELS: Record<SubagentRole, { zh: string; en: string }> = {
  orchestrator: { zh: '编排者', en: 'Orchestrator' },
  worker: { zh: 'Worker', en: 'Worker' },
}

function roleLabel(ctx: Context, role: SubagentRole): string {
  const labels = ROLE_LABELS[role]
  return hostLanguage(ctx) === 'zh' ? labels.zh : labels.en
}

/**
 * The orchestrator's activation label: role plus feature, in the Host language.
 * @param ctx - Host context carrying the stored language preference.
 * @param feature - feature directory name of the run.
 * @returns `编排者 · <feature>` or `Orchestrator · <feature>`.
 */
export function orchestratorActivationLabel(ctx: Context, feature: string): string {
  return `${roleLabel(ctx, 'orchestrator')} · ${feature}`
}

/**
 * The Worker's activation label: role plus Task id. `Worker` is the role token
 * in both Host languages, so only the lookup goes through the Host language.
 * @param ctx - Host context carrying the stored language preference.
 * @param taskId - Task id, for example `demo/01`.
 * @returns `Worker · <taskId>`.
 */
export function workerActivationLabel(ctx: Context, taskId: string): string {
  return `${roleLabel(ctx, 'worker')} · ${taskId}`
}

/**
 * The Worker's spawn name: `worker-<task-slug>-<workerId8>`.
 *
 * The `worker-` prefix makes the role visible in the model-facing path. The
 * worker id suffix is required for uniqueness: a Task may be re-dispatched
 * under the same orchestrator, whose durable child catalog keeps every name it
 * has ever committed. The 12-character slug cap keeps the name inside DSH's
 * 32-character segment limit (7 + 12 + 1 + 8 = 28).
 * @param taskId - Task id, for example `demo/01`.
 * @param workerId - pre-minted Worker Session id (a UUID per dispatch).
 * @returns a valid, deterministic DSH child name.
 */
export function workerSessionName(taskId: string, workerId: string): string {
  const slug = taskId
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 12)
    .replace(/-+$/u, '')
  const suffix = workerId.toLowerCase().replace(/[^a-z0-9]/gu, '').slice(0, 8)
  return `worker-${slug === '' ? 'task' : slug}-${suffix === '' ? 'worker' : suffix}`
}
