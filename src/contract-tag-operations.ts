/**
 * Host operations for entering a contract tag into the Workspace repository
 * table, either by hand or chosen from the contract repository's local tags.
 *
 * The repository table's `契约 tag` cell is the one place a requirement records
 * which contract version an implementation relies on. `list` reads the table
 * and each contract repository's local tag list (no fetch); `set` writes one
 * chosen tag into the `契约 tag` cell through the guarded v2 table writer, and
 * refuses a tag the contract repository does not actually have, so an invalid
 * reference never lands in the table or a Task Packet. This module never
 * creates, moves or deletes a tag.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GitRunner } from './git-runner.js'
import { contractTagExists, listContractTags } from './contract-tags.js'
import {
  RepositoryTableError,
  parseRepositoryTable,
  rewriteRepositoryTable,
} from './repository-table.js'
import type { RepositoryTableRow } from './repository-table.js'
import type { WorkspaceOperations } from './workspace-operations.js'
import type {} from '@deepseek-ai/dsh-tools'

/** Stable failure codes of the contract-tag operations. */
export type ContractTagOperationErrorCode =
  | 'repo-required'
  | 'repo-not-found'
  | 'repo-not-contract'
  | 'tag-required'
  | 'tag-not-found'
  | 'tag-list-unavailable'
  | 'workspace-index-missing'
  | 'repository-table-conflict'

/** Typed failure of one contract-tag operation. */
export class ContractTagOperationError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts (repo, tag, available tags).
   */
  constructor(
    readonly code: ContractTagOperationErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(`${code}: ${message}`)
    this.name = 'ContractTagOperationError'
  }
}

/** One contract repository's recorded tag and the tags a human may choose. */
export interface ContractTagRepositoryView {
  repo: string
  /** The tag recorded in the repository table's `契约 tag` cell, when any. */
  contract?: string
  /** Whether the recorded tag exists locally; absent when no tag is recorded. */
  tagExists?: boolean
  /** Local tags available to choose from, newest first (no fetch). */
  tags: string[]
  /** Why the local tag list could not be read, when it could not. */
  error?: string
}

/** Result of the read-only `list` action. */
export interface ContractTagListResult {
  workspace: string
  repositories: ContractTagRepositoryView[]
}

/** Result of setting one contract repository's tag. */
export interface ContractTagSetResult {
  workspace: string
  repo: string
  /** The tag now recorded in the repository table. */
  contract: string
  /** False when the table already recorded that tag. */
  changed: boolean
  /** Local tags that were available at the time of the check. */
  tags: string[]
  message: string
}

/** Input for listing contract repositories and their available local tags. */
export interface ContractTagListInput {
  agent: Agent
  signal?: AbortSignal
}

/** Input for setting one contract repository's recorded tag. */
export interface ContractTagSetInput {
  agent: Agent
  repo: string
  tag: string
  signal?: AbortSignal
}

/** Operations exposed through the `superagent_contract_tag` tool. */
export interface ContractTagOperations {
  list(input: ContractTagListInput): Promise<ContractTagListResult>
  set(input: ContractTagSetInput): Promise<ContractTagSetResult>
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function missingFile(error: unknown): boolean {
  return error !== null
    && typeof error === 'object'
    && 'code' in error
    && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Create the contract-tag operation surface.
 * @param _ctx - real Host context (kept for symmetry with the other domains).
 * @param deps - the shared Workspace operations and local Git runner.
 * @returns contract-tag list/set operations for the bound main Session.
 */
export function createContractTagOperations(
  _ctx: Context,
  deps: { workspace: WorkspaceOperations; git: GitRunner },
): ContractTagOperations {
  const { workspace, git } = deps

  async function rootFor(agent: Agent, signal?: AbortSignal): Promise<string> {
    const binding = await workspace.requireBoundMain({
      agent,
      ...(signal === undefined ? {} : { signal }),
    })
    return binding.workspace.root
  }

  return {
    async list(input) {
      const root = await rootFor(input.agent, input.signal)
      const indexPath = join(root, 'WORKSPACE.md')
      let content: string
      try {
        content = await readFile(indexPath, 'utf8')
      } catch (error) {
        if (missingFile(error)) {
          throw new ContractTagOperationError(
            'workspace-index-missing',
            `WORKSPACE.md is missing at ${indexPath}; the repository table cannot be read.`,
            { path: indexPath },
          )
        }
        throw error
      }
      let parsed: ReturnType<typeof parseRepositoryTable>
      try {
        parsed = parseRepositoryTable(content)
      } catch (error) {
        if (error instanceof RepositoryTableError) {
          throw new ContractTagOperationError('repository-table-conflict', error.message, error.details)
        }
        throw error
      }
      const repositories: ContractTagRepositoryView[] = []
      for (const row of parsed.rows) {
        if (row.type !== 'contract') continue
        const path = join(root, row.slot)
        try {
          const tags = await listContractTags(git, path, input.signal)
          const view: ContractTagRepositoryView = { repo: row.slot, tags }
          if (row.contract !== undefined && row.contract !== '') {
            view.contract = row.contract
            view.tagExists = await contractTagExists(git, path, row.contract, input.signal)
          }
          repositories.push(view)
        } catch (error) {
          if (input.signal?.aborted === true) throw error
          repositories.push({
            repo: row.slot,
            tags: [],
            ...(row.contract === undefined || row.contract === '' ? {} : { contract: row.contract }),
            error: `the local tag list of contract repository ${JSON.stringify(row.slot)} could not be read: ${errorText(error)}`,
          })
        }
      }
      return { workspace: root, repositories }
    },

    async set(input) {
      const root = await rootFor(input.agent, input.signal)
      const repo = typeof input.repo === 'string' ? input.repo.trim() : ''
      if (repo === '') {
        throw new ContractTagOperationError('repo-required', 'A contract repository slot is required.')
      }
      const tag = typeof input.tag === 'string' ? input.tag.trim() : ''
      if (tag === '') {
        throw new ContractTagOperationError('tag-required', 'A non-empty contract tag is required.')
      }
      const indexPath = join(root, 'WORKSPACE.md')
      let content: string
      try {
        content = await readFile(indexPath, 'utf8')
      } catch (error) {
        if (missingFile(error)) {
          throw new ContractTagOperationError(
            'workspace-index-missing',
            `WORKSPACE.md is missing at ${indexPath}; the contract tag cannot be recorded.`,
            { path: indexPath },
          )
        }
        throw error
      }
      let parsed: ReturnType<typeof parseRepositoryTable>
      try {
        parsed = parseRepositoryTable(content)
      } catch (error) {
        if (error instanceof RepositoryTableError) {
          throw new ContractTagOperationError('repository-table-conflict', error.message, error.details)
        }
        throw error
      }
      const row = parsed.rows.find(candidate => candidate.slot === repo)
      if (row === undefined) {
        throw new ContractTagOperationError(
          'repo-not-found',
          `Repository ${JSON.stringify(repo)} is not listed in the WORKSPACE.md repository table.`,
          { repo },
        )
      }
      if (row.type !== 'contract') {
        throw new ContractTagOperationError(
          'repo-not-contract',
          `Repository ${JSON.stringify(repo)} has type ${JSON.stringify(row.type)}; only a contract repository carries a contract tag. `
            + 'Set its type to contract in the WORKSPACE.md repository table first.',
          { repo, type: row.type },
        )
      }
      const path = join(root, repo)
      let tags: string[]
      try {
        tags = await listContractTags(git, path, input.signal)
      } catch (error) {
        if (input.signal?.aborted === true) throw error
        throw new ContractTagOperationError(
          'tag-list-unavailable',
          `The local tag list of contract repository ${JSON.stringify(repo)} could not be read: ${errorText(error)}. `
            + 'The repository table was not changed.',
          { repo },
        )
      }
      const exists = await contractTagExists(git, path, tag, input.signal)
      if (!exists) {
        throw new ContractTagOperationError(
          'tag-not-found',
          `Contract tag ${JSON.stringify(tag)} does not exist in contract repository ${JSON.stringify(repo)}. `
            + `Available local tags: ${tags.length === 0 ? '(none)' : tags.join(', ')}. `
            + 'The repository table was not changed.',
          { repo, tag, tags },
        )
      }
      if (row.contract === tag) {
        return {
          workspace: root,
          repo,
          contract: tag,
          changed: false,
          tags,
          message: `Contract repository ${JSON.stringify(repo)} already records contract tag ${JSON.stringify(tag)}; the repository table is unchanged.`,
        }
      }
      const rows: RepositoryTableRow[] = parsed.rows.map(candidate => (
        candidate.slot === repo ? { ...candidate, contract: tag } : candidate
      ))
      let rewritten: string
      try {
        rewritten = rewriteRepositoryTable(content, rows)
      } catch (error) {
        if (error instanceof RepositoryTableError) {
          throw new ContractTagOperationError('repository-table-conflict', error.message, error.details)
        }
        throw error
      }
      await writeFile(indexPath, rewritten, 'utf8')
      return {
        workspace: root,
        repo,
        contract: tag,
        changed: true,
        tags,
        message: `Recorded contract tag ${JSON.stringify(tag)} for contract repository ${JSON.stringify(repo)} in WORKSPACE.md. `
          + 'The next Task Packet and run start validate that this tag exists.',
      }
    },
  }
}
