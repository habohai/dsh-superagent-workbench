/**
 * Host operations for entering a contract tag into the Workspace repository
 * table, either by hand or chosen from the contract repository's local tags,
 * and for signing a contract after a human merged its pull request.
 *
 * The repository table's `契约 tag` cell is the one place a requirement records
 * which contract version an implementation relies on. `list` reads the table
 * and each contract repository's local tag list (no fetch); `set` writes one
 * chosen tag into the `契约 tag` cell through the guarded v2 table writer, and
 * refuses a tag the contract repository does not actually have, so an invalid
 * reference never lands in the table or a Task Packet.
 *
 * `tag` is the contract-signing action: after a human reviewed and merged the
 * contract pull request, it verifies the merge result against the trunk
 * (reusing the 06 trunk boundary), creates the tag the human named on that
 * trunk commit, and records it in the repository table. It never merges the
 * trunk, never pushes a branch to merge, and never moves an existing tag.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { GitRunner } from './git-runner.js'
import { contractTagExists, listContractTags } from './contract-tags.js'
import {
  contractTagCommit,
  contractTagRefPresent,
  createContractTagOnTrunk,
  isValidContractTagName,
  verifyContractMerge,
} from './contract-tag-signing.js'
import { readTrunkBoundary } from './trunk-guard.js'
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
  | 'repo-not-git'
  | 'branch-unknown'
  | 'tag-required'
  | 'tag-invalid'
  | 'tag-already-exists'
  | 'tag-not-found'
  | 'tag-list-unavailable'
  | 'tag-create-failed'
  | 'tag-verify-failed'
  | 'trunk-not-found'
  | 'branch-not-found'
  | 'branch-is-trunk'
  | 'merge-not-verified'
  | 'trunk-ambiguous'
  | 'merge-check-failed'
  | 'remote-not-found'
  | 'workspace-index-missing'
  | 'workspace-index-write-failed'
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

/** Result of signing a contract: verifying the merge and tagging the trunk. */
export interface ContractTagSignResult {
  workspace: string
  repo: string
  /** The tag that now points at the verified trunk commit. */
  tag: string
  /** The verified trunk commit the tag points at. */
  commit: string
  /** The contract branch whose pull request the human merged. */
  branch: string
  /** The trunk branch that carries the verified merge. */
  trunk: string
  /** False when the tag already existed at the same verified trunk commit. */
  created: boolean
  /** False when the repository table already recorded this tag. */
  changed: boolean
  /** Local tags in the contract repository after signing. */
  tags: string[]
  message: string
  /** A readable note when the remote refresh was attempted and failed. */
  warning?: string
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

/** Input for signing one contract repository after the human merge. */
export interface ContractTagSignInput {
  agent: Agent
  repo: string
  /** Tag name the human gave (or chose from the existing tag list). */
  tag: string
  /** Remote to refresh before verifying; defaults to origin, else the only remote. */
  remote?: string
  /** Set to false to verify against the local refs only (no remote refresh). */
  refresh?: boolean
  signal?: AbortSignal
}

/** Operations exposed through the `superagent_contract_tag` tool. */
export interface ContractTagOperations {
  list(input: ContractTagListInput): Promise<ContractTagListResult>
  set(input: ContractTagSetInput): Promise<ContractTagSetResult>
  tag(input: ContractTagSignInput): Promise<ContractTagSignResult>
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

async function readWorkspaceTable(
  root: string,
  missingMessage: string,
): Promise<{ indexPath: string; content: string; parsed: ReturnType<typeof parseRepositoryTable> }> {
  const indexPath = join(root, 'WORKSPACE.md')
  let content: string
  try {
    content = await readFile(indexPath, 'utf8')
  } catch (error) {
    if (missingFile(error)) {
      throw new ContractTagOperationError(
        'workspace-index-missing',
        `WORKSPACE.md is missing at ${indexPath}; ${missingMessage}`,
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
  return { indexPath, content, parsed }
}

function requireContractRow(
  rows: readonly RepositoryTableRow[],
  repo: string,
): RepositoryTableRow {
  const row = rows.find(candidate => candidate.slot === repo)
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
  return row
}

/** List the configured remotes of the contract repository (empty on error). */
async function remoteNames(git: GitRunner, path: string, signal?: AbortSignal): Promise<string[]> {
  try {
    const listed = await git.run(['remote'], {
      cwd: path,
      ...(signal === undefined ? {} : { signal }),
    })
    return listed.stdout.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '').sort()
  } catch (error) {
    if (signal?.aborted === true) throw error
    return []
  }
}

/**
 * Create the contract-tag operation surface.
 * @param _ctx - real Host context (kept for symmetry with the other domains).
 * @param deps - the shared Workspace operations and local Git runner.
 * @returns contract-tag list/set/sign operations for the bound planning Session.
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
      const { parsed } = await readWorkspaceTable(root, 'the repository table cannot be read.')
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
      const { indexPath, content, parsed } = await readWorkspaceTable(root, 'the contract tag cannot be recorded.')
      const row = requireContractRow(parsed.rows, repo)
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

    async tag(input) {
      const root = await rootFor(input.agent, input.signal)
      const repo = typeof input.repo === 'string' ? input.repo.trim() : ''
      if (repo === '') {
        throw new ContractTagOperationError('repo-required', 'A contract repository slot is required.')
      }
      const tag = typeof input.tag === 'string' ? input.tag.trim() : ''
      if (tag === '') {
        throw new ContractTagOperationError(
          'tag-required',
          'A non-empty contract tag name is required. Give the name the human chose; the list action shows the existing local tags.',
        )
      }
      const { indexPath, content, parsed } = await readWorkspaceTable(
        root,
        'the contract tag cannot be created and recorded.',
      )
      const row = requireContractRow(parsed.rows, repo)
      const branch = row.branch?.trim() ?? ''
      if (branch === '') {
        throw new ContractTagOperationError(
          'branch-unknown',
          `Contract repository ${JSON.stringify(repo)} has no branch recorded in the WORKSPACE.md repository table, `
            + 'so the pull-request branch whose merge should be verified is unknown. Record the branch first; no tag was created.',
          { repo },
        )
      }
      const path = join(root, repo)
      try {
        await git.run(['rev-parse', '--git-dir'], {
          cwd: path,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error) {
        if (input.signal?.aborted === true) throw error
        throw new ContractTagOperationError(
          'repo-not-git',
          `Contract repository ${JSON.stringify(repo)} is not a readable Git worktree at ${path}. No tag was created.`,
          { repo },
        )
      }
      if (!(await isValidContractTagName(git, path, tag, input.signal))) {
        throw new ContractTagOperationError(
          'tag-invalid',
          `Contract tag name ${JSON.stringify(tag)} is not a valid Git tag name. `
            + 'Use the tag name the human chose (it must pass git check-ref-format refs/tags/<tag>); no tag was created.',
          { repo, tag },
        )
      }

      let boundary = await readTrunkBoundary(git, path, input.signal)
      let warning: string | undefined
      if (input.refresh !== false) {
        const remotes = await remoteNames(git, path, input.signal)
        const requested = typeof input.remote === 'string' ? input.remote.trim() : ''
        let remote: string | undefined
        if (requested !== '') {
          if (!remotes.includes(requested)) {
            throw new ContractTagOperationError(
              'remote-not-found',
              `Remote ${JSON.stringify(requested)} is not configured for contract repository ${JSON.stringify(repo)}. `
                + `Configured remotes: ${remotes.join(', ') || 'none'}. No tag was created.`,
              { repo, remote: requested, remotes },
            )
          }
          remote = requested
        } else if (remotes.includes('origin')) {
          remote = 'origin'
        } else if (remotes.length === 1) {
          remote = remotes[0]
        }
        if (remote !== undefined) {
          try {
            await git.run(['fetch', '--no-tags', '--quiet', remote], {
              cwd: path,
              ...(input.signal === undefined ? {} : { signal: input.signal }),
            })
            boundary = await readTrunkBoundary(git, path, input.signal)
          } catch (error) {
            if (input.signal?.aborted === true) throw error
            warning = `Could not refresh the trunk from remote ${JSON.stringify(remote)}: ${errorText(error)}. `
              + 'Verification used the local refs only.'
          }
        }
      }

      let verification: Awaited<ReturnType<typeof verifyContractMerge>>
      try {
        verification = await verifyContractMerge({
          git,
          repoPath: path,
          branch,
          boundary,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        })
      } catch (error) {
        if (input.signal?.aborted === true) throw error
        throw new ContractTagOperationError(
          'merge-check-failed',
          `Could not verify whether contract branch ${JSON.stringify(branch)} is merged into the trunk: ${errorText(error)}. `
            + 'No tag was created.',
          { repo, branch },
        )
      }
      if (!verification.ok) {
        const reason = verification.reason ?? 'merge-not-verified'
        const message = `Contract repository ${JSON.stringify(repo)}: ${verification.message}`
        throw new ContractTagOperationError(
          reason,
          warning === undefined ? message : `${message} (${warning})`,
          { repo, branch, candidates: verification.candidates, merged: verification.merged },
        )
      }
      const trunk = verification.trunk ?? ''
      const commit = verification.commit ?? ''

      const existing = await contractTagRefPresent(git, path, tag, input.signal)
      let created = true
      if (existing) {
        const existingCommit = await contractTagCommit(git, path, tag, input.signal)
        if (existingCommit !== commit) {
          throw new ContractTagOperationError(
            'tag-already-exists',
            `Contract tag ${JSON.stringify(tag)} already exists in contract repository ${JSON.stringify(repo)}`
              + `${existingCommit === undefined ? '' : ` at ${existingCommit}`}, but the verified trunk commit is ${commit}. `
              + 'Refusing to overwrite or move an existing tag; no new tag was created.',
            { repo, tag, commit, ...(existingCommit === undefined ? {} : { existingCommit }) },
          )
        }
        created = false
      }

      const changed = row.contract !== tag
      let rewritten: string | undefined
      if (changed) {
        const rows: RepositoryTableRow[] = parsed.rows.map(candidate => (
          candidate.slot === repo ? { ...candidate, contract: tag } : candidate
        ))
        try {
          rewritten = rewriteRepositoryTable(content, rows)
        } catch (error) {
          if (error instanceof RepositoryTableError) {
            throw new ContractTagOperationError('repository-table-conflict', error.message, error.details)
          }
          throw error
        }
      }

      if (created) {
        try {
          await createContractTagOnTrunk(git, path, { tag, commit, branch, trunk }, input.signal)
        } catch (error) {
          if (input.signal?.aborted === true) throw error
          throw new ContractTagOperationError(
            'tag-create-failed',
            `Creating contract tag ${JSON.stringify(tag)} on trunk commit ${commit} in contract repository `
              + `${JSON.stringify(repo)} failed: ${errorText(error)}. No tag was created.`,
            { repo, tag, commit },
          )
        }
        const written = await contractTagCommit(git, path, tag, input.signal)
        if (written !== commit) {
          throw new ContractTagOperationError(
            'tag-verify-failed',
            `Contract tag ${JSON.stringify(tag)} was created but resolves to ${written ?? 'no commit'} instead of the verified `
              + `trunk commit ${commit}. Inspect the repository; the tag was not moved.`,
            { repo, tag, commit, written: written ?? null },
          )
        }
      }

      if (rewritten !== undefined) {
        try {
          await writeFile(indexPath, rewritten, 'utf8')
        } catch (error) {
          throw new ContractTagOperationError(
            'workspace-index-write-failed',
            `Contract tag ${JSON.stringify(tag)} was created on trunk commit ${commit}, but WORKSPACE.md could not be updated: `
              + `${errorText(error)}. The repository table still records the previous contract tag; record `
              + `${JSON.stringify(tag)} with the set action.`,
            { repo, tag, commit },
          )
        }
      }

      let tags: string[]
      try {
        tags = await listContractTags(git, path, input.signal)
      } catch (error) {
        if (input.signal?.aborted === true) throw error
        tags = [tag]
      }
      const suffix = warning === undefined ? '' : ` (${warning})`
      return {
        workspace: root,
        repo,
        tag,
        commit,
        branch,
        trunk,
        created,
        changed,
        tags,
        message: created
          ? `Created contract tag ${JSON.stringify(tag)} on trunk branch ${JSON.stringify(trunk)} at ${commit} for contract repository `
            + `${JSON.stringify(repo)}, after verifying that contract branch ${JSON.stringify(branch)} is merged into the trunk. `
            + `${changed ? 'Recorded it in the WORKSPACE.md repository table.' : 'The repository table already recorded it.'}${suffix}`
          : `Contract tag ${JSON.stringify(tag)} already exists on trunk branch ${JSON.stringify(trunk)} at ${commit} for contract repository `
            + `${JSON.stringify(repo)} and the merge of contract branch ${JSON.stringify(branch)} is verified. `
            + `${changed ? 'Recorded it in the WORKSPACE.md repository table.' : 'The repository table already recorded it.'}${suffix}`,
        ...(warning === undefined ? {} : { warning }),
      }
    },
  }
}
