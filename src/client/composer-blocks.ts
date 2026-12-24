/**
 * Make the composer of our own orchestrator / Worker Sessions inert.
 *
 * DSH's official `conversation.blocks` registry raises a localized reason and
 * makes that Session's input read-only. The Subagent identity projection
 * (`subagent.identity.label`) is the durable label this plugin wrote when the
 * Host spawned the Session (`编排者 · <feature>` / `Orchestrator · <feature>` /
 * `Worker · <task>`); a session that is not ours is left alone.
 *
 * @module dsh-superagent-workbench/client/composer-blocks
 */
import type { ClientContext, ClientSessionSummary, Translator } from './types.js'

/** Durable labels our Host writes for its orchestrator and Worker subagents. */
export const INTERNAL_SESSION_LABEL_PREFIXES = [
  '编排者 · ',
  'Orchestrator · ',
  'Worker · ',
] as const

/**
 * Whether one Session summary belongs to a Superagent orchestrator / Worker.
 * @param summary - the Session list row.
 * @returns true for our own subagent Sessions only.
 */
export function isInternalSuperagentSession(summary: ClientSessionSummary): boolean {
  if (summary.origin !== 'subagent') return false
  const subagent = summary.projectionValues?.['subagent'] as { readonly label?: unknown } | null | undefined
  const label = subagent?.label
  return typeof label === 'string'
    && INTERNAL_SESSION_LABEL_PREFIXES.some(prefix => label.startsWith(prefix))
}

/**
 * Subscribe to `ctx.sessions.list` and raise the official composer block for
 * our orchestrator / Worker Sessions. Blocks are cleared when the Session stops
 * matching and when the plugin disposes; only blocks this registration raised
 * are ever cleared.
 * @param ctx - client plugin context.
 * @param t - bundle translator for the localized block reason.
 * @returns a disposer that unsubscribes and clears the blocks it raised.
 */
export function registerInternalSessionComposerBlocks(
  ctx: ClientContext,
  t: Translator,
): () => void {
  const sessions = ctx.sessions
  const blocks = ctx.conversation?.blocks
  if (sessions === undefined || blocks === undefined) return () => {}
  const tracked = new Set<string>()
  const sync = (): void => {
    const wanted = new Set<string>()
    for (const summary of Object.values(sessions.list.getSnapshot().byId)) {
      if (summary !== undefined && isInternalSuperagentSession(summary)) wanted.add(summary.id)
    }
    for (const id of [...tracked]) {
      if (wanted.has(id)) continue
      blocks.set(id, undefined)
      tracked.delete(id)
    }
    for (const id of wanted) {
      if (tracked.has(id)) continue
      blocks.set(id, { reason: t('composer.block.reason') })
      tracked.add(id)
    }
  }
  sync()
  const unsubscribe = sessions.list.subscribe(sync)
  return () => {
    unsubscribe()
    for (const id of tracked) blocks.set(id, undefined)
    tracked.clear()
  }
}
