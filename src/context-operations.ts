/**
 * Context-record operations. Writes always resolve the Workspace from the
 * acting Session's current working directory and require that Session to be
 * the Workspace's bound main Session.
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { ContextLedger } from './context-ledger.js'
import type { ContextLedgerAppendResult } from './context-ledger.js'
import type { ContextRecordInput } from './context-record.js'
import type { WorkspaceOperations } from './workspace-operations.js'

/** Input for appending one context record. */
export interface ContextAppendInput {
  agent: Agent
  record: ContextRecordInput
  signal?: AbortSignal
}

/** Operations exposed to the context tool. */
export interface ContextOperations {
  append(input: ContextAppendInput): Promise<ContextLedgerAppendResult>
}

/**
 * Create the plugin's context-record operation surface.
 * @param workspaces - shared Workspace operations and binding store.
 * @returns context operations.
 */
export function createContextOperations(
  workspaces: WorkspaceOperations,
): ContextOperations {
  const ledger = new ContextLedger()
  return {
    async append(input) {
      input.signal?.throwIfAborted()
      const { workspace } = await workspaces.resolveMainWorkspace({ agent: input.agent })
      input.signal?.throwIfAborted()
      return await ledger.append(workspace.root, input.record)
    },
  }
}
