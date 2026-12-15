/**
 * Client-callable Host entry point for the panel: one session command whose
 * JSON request envelope calls the same Workspace operation module as the
 * Agent tool. The receiving Agent resolved by the Host is always the actor.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import { WorkspaceOperationError } from './workspace-operations.js'
import type { WorkspaceOperations } from './workspace-operations.js'

/** Slash command name used by the panel's Client module. */
export const WORKSPACE_COMMAND_NAME = 'superagent-workspace'

type WorkspaceAction = 'list' | 'inspect' | 'create' | 'import' | 'enter' | 'release'

const ACTIONS: readonly WorkspaceAction[] = ['list', 'inspect', 'create', 'import', 'enter', 'release']

interface WorkspaceCommandRequest {
  action: WorkspaceAction
  path?: string
  title?: string
  takeover?: boolean
}

function requestError(message: string): WorkspaceOperationError {
  return new WorkspaceOperationError('invalid-request', message)
}

/**
 * Validate the command's JSON grammar before any operation runs.
 * @param rawInput - text after the command name.
 * @returns validated request fields.
 */
export function parseWorkspaceCommandInput(rawInput: string): WorkspaceCommandRequest {
  const text = rawInput.trim()
  if (text === '') throw requestError('Expected a JSON Workspace operation after the command.')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw requestError('Workspace command input must be valid JSON.')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw requestError('Workspace command input must be a JSON object.')
  }
  const record = parsed as Record<string, unknown>
  const allowed = new Set(['action', 'path', 'title', 'takeover'])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw requestError(`Unsupported Workspace command field ${JSON.stringify(key)}.`)
  }
  const action = record.action
  if (typeof action !== 'string' || !ACTIONS.includes(action as WorkspaceAction)) {
    throw requestError(`Unsupported Workspace action ${JSON.stringify(action)}.`)
  }
  const typedAction = action as WorkspaceAction
  const path = record.path
  if (path !== undefined && (typeof path !== 'string' || path.length === 0 || path.length > 4096)) {
    throw requestError('path must be a non-empty string of at most 4096 characters.')
  }
  const title = record.title
  if (title !== undefined && (typeof title !== 'string' || title.length > 200)) {
    throw requestError('title must be a string of at most 200 characters.')
  }
  const takeover = record.takeover
  if (takeover !== undefined && typeof takeover !== 'boolean') {
    throw requestError('takeover must be a boolean.')
  }
  if (typedAction === 'list') {
    if (path !== undefined || title !== undefined || takeover !== undefined) {
      throw requestError('The list action accepts no path, title, or takeover.')
    }
  } else if (path === undefined) {
    throw requestError(`path is required for ${typedAction}.`)
  }
  if (title !== undefined && typedAction !== 'create' && typedAction !== 'import') {
    throw requestError(`title is only supported for create or import, not ${typedAction}.`)
  }
  if (takeover !== undefined && typedAction !== 'enter') {
    throw requestError(`takeover is only supported for enter, not ${typedAction}.`)
  }
  return {
    action: typedAction,
    ...(path === undefined ? {} : { path }),
    ...(title === undefined ? {} : { title }),
    ...(takeover === undefined ? {} : { takeover }),
  }
}

async function executeRequest(
  operations: WorkspaceOperations,
  agent: Agent,
  request: WorkspaceCommandRequest,
  signal: AbortSignal,
): Promise<unknown> {
  switch (request.action) {
    case 'list':
      return await operations.list()
    case 'inspect':
      return await operations.inspect({ path: request.path ?? '', agent, signal })
    case 'create':
      return await operations.create({
        path: request.path ?? '',
        agent,
        signal,
        ...(request.title === undefined ? {} : { title: request.title }),
      })
    case 'import':
      return await operations.importWorkspace({
        path: request.path ?? '',
        agent,
        signal,
        ...(request.title === undefined ? {} : { title: request.title }),
      })
    case 'enter':
      return await operations.enter({
        path: request.path ?? '',
        agent,
        signal,
        ...(request.takeover === undefined ? {} : { takeover: request.takeover }),
      })
    case 'release':
      return await operations.release({ path: request.path ?? '', agent, signal })
  }
}

/**
 * Register the panel's session command for the plugin's lifetime.
 * @param ctx - Host context carrying commands.
 * @param operations - shared Workspace operations.
 */
export function registerWorkspaceCommand(ctx: Context, operations: WorkspaceOperations): void {
  ctx.commands.register({
    name: WORKSPACE_COMMAND_NAME,
    description: 'Inspect, create, import, enter, or release Superagent Workspaces',
    input: { hint: '<json>' },
    handler: async (invocation): Promise<CommandResult> => {
      try {
        const request = parseWorkspaceCommandInput(invocation.rawInput)
        const value = await executeRequest(operations, invocation.agent, request, invocation.signal)
        return { kind: 'success', text: JSON.stringify(value) }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}
