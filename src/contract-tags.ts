/**
 * Contract-tag validation against the Workspace repository table.
 *
 * A v2 repository-table row of type `contract` names one contract tag in its
 * `契约 tag` cell. That tag is a promise the implementation relies on, so the
 * Host checks it exists locally before a Task Packet is built or a run starts:
 *
 * - a contract repository with no tag recorded is a `missing-contract-tag`
 *   problem (the tag cell is `-` / empty);
 * - a recorded tag that the contract repository's local tag refs do not contain
 *   is a `contract-tag-not-found` problem.
 *
 * Only `contract` rows are checked; `dev` and `reference` rows carry no
 * contract-tag promise. A check always fails closed: a Git error is treated as
 * "does not exist", never as usable. Nothing here writes the repository table,
 * fetches, or creates a tag.
 */

import { join } from 'node:path'
import type { GitRunner } from './git-runner.js'
import { readRepositoryContractTable } from './task-context.js'
import type { RepositoryContractRow } from './task-context.js'

/** Why one referenced contract repository failed the tag check. */
export type ContractTagProblemReason = 'missing-contract-tag' | 'contract-tag-not-found'

/** One contract repository that blocks a Task Packet / run from using it. */
export interface ContractTagProblem {
  /** Repository-table slot whose tag is missing. */
  repo: string
  /** The recorded tag that does not exist, when one was recorded. */
  tag?: string
  reason: ContractTagProblemReason
  /** Human-readable sentence naming the repository and (when any) the tag. */
  message: string
}

/** One contract repository whose recorded tag was confirmed to exist. */
export interface ContractTagChecked {
  repo: string
  tag: string
}

/** Result of checking the contract tags referenced by a Task Packet / run plan. */
export interface ContractTagCheckResult {
  ok: boolean
  /** Contract repositories whose recorded tag exists. */
  checked: ContractTagChecked[]
  /** Contract repositories that block the Task Packet / run. */
  problems: ContractTagProblem[]
  /** Readable summary of every problem; empty when `ok` is true. */
  message: string
}

/** Input for checking the contract tags referenced by a set of repositories. */
export interface CheckContractTagsInput {
  /** Canonical Workspace root that holds WORKSPACE.md and the worktrees. */
  workspaceRoot: string
  /** Repository slots referenced by the Task Packet / run plan (deduplicated here). */
  repos: readonly string[]
  /** Shared local Git runner; only local tag refs are read. */
  git: GitRunner
  /** Parsed rows to use instead of re-reading WORKSPACE.md. */
  rows?: readonly RepositoryContractRow[]
  signal?: AbortSignal
}

function contractTagProblem(
  repo: string,
  reason: ContractTagProblemReason,
  tag?: string,
): ContractTagProblem {
  const message = reason === 'missing-contract-tag'
    ? `contract repository ${JSON.stringify(repo)} has no contract tag recorded in the WORKSPACE.md repository table`
    : `contract repository ${JSON.stringify(repo)} records contract tag ${JSON.stringify(tag ?? '')}, `
      + 'but that tag does not exist in the contract repository'
  return {
    repo,
    reason,
    message,
    ...(tag === undefined ? {} : { tag }),
  }
}

/**
 * Render the readable summary for a non-empty list of contract-tag problems.
 * @param problems - problems in repository order.
 * @returns one sentence per problem plus the remedy; empty for no problems.
 */
export function contractTagCheckMessage(problems: readonly ContractTagProblem[]): string {
  if (problems.length === 0) return ''
  return `Contract tag validation failed: ${problems.map(problem => problem.message).join('; ')}. `
    + 'Record an existing contract tag in the WORKSPACE.md repository table (契约 tag column) or with '
    + 'superagent_contract_tag, then try again.'
}

/**
 * Whether one local tag exists in a contract repository worktree.
 *
 * The ref is looked up as `refs/tags/<tag>^{commit}` so only a tag counts — a
 * branch with the same name is not a contract version. A failed Git command is
 * a missing tag (fail closed); an aborted caller signal is rethrown.
 * @param git - shared local Git runner.
 * @param worktree - contract repository worktree directory.
 * @param tag - tag name recorded in the repository table.
 * @param signal - optional cancellation signal.
 * @returns true only when the local tag resolves to a commit.
 */
export async function contractTagExists(
  git: GitRunner,
  worktree: string,
  tag: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (tag === '') return false
  try {
    const result = await git.run(
      ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`],
      { cwd: worktree, ...(signal === undefined ? {} : { signal }) },
    )
    return result.stdout.trim() !== ''
  } catch (error) {
    if (signal?.aborted === true) throw error
    return false
  }
}

/**
 * List the local tags a contract repository already has, newest first.
 *
 * This is the "choose from the contract repository's existing tag list" side:
 * it reads local tag refs only and never fetches. A repository that has no
 * tags returns an empty list.
 * @param git - shared local Git runner.
 * @param worktree - contract repository worktree directory.
 * @param signal - optional cancellation signal.
 * @returns local tag names, without duplicates or blank lines.
 */
export async function listContractTags(
  git: GitRunner,
  worktree: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const result = await git.run(
    ['tag', '--list', '--sort=-creatordate'],
    { cwd: worktree, ...(signal === undefined ? {} : { signal }) },
  )
  const seen = new Set<string>()
  for (const line of result.stdout.split('\n')) {
    const tag = line.trim()
    if (tag !== '') seen.add(tag)
  }
  return [...seen]
}

/** Whether a repository-table slot is a single safe path segment. */
function safeSlot(slot: string): boolean {
  return slot !== ''
    && slot !== '.'
    && slot !== '..'
    && !slot.includes('/')
    && !slot.includes('\\')
    && !slot.startsWith('.')
}

/**
 * Check the contract tags of the contract repositories referenced by a set of
 * repository slots.
 *
 * A slot that is not a `contract` row (or is not in the table at all) is
 * skipped: resolving an unknown slot stays the caller's resource validation.
 * @param input - Workspace root, referenced slots, Git runner, and optional rows.
 * @returns the problems plus the contract tags that were confirmed.
 */
export async function checkContractTags(input: CheckContractTagsInput): Promise<ContractTagCheckResult> {
  const rows = input.rows ?? (await readRepositoryContractTable(input.workspaceRoot)).rows
  const checked: ContractTagChecked[] = []
  const problems: ContractTagProblem[] = []
  const seen = new Set<string>()
  for (const repo of input.repos) {
    if (seen.has(repo)) continue
    seen.add(repo)
    const row = rows.find(candidate => candidate.repo === repo)
    if (row === undefined || row.type !== 'contract') continue
    if (!safeSlot(repo)) continue
    if (row.contract === undefined || row.contract === '') {
      problems.push(contractTagProblem(repo, 'missing-contract-tag'))
      continue
    }
    const exists = await contractTagExists(
      input.git,
      join(input.workspaceRoot, repo),
      row.contract,
      input.signal,
    )
    if (!exists) {
      problems.push(contractTagProblem(repo, 'contract-tag-not-found', row.contract))
      continue
    }
    checked.push({ repo, tag: row.contract })
  }
  return {
    ok: problems.length === 0,
    checked,
    problems,
    message: contractTagCheckMessage(problems),
  }
}
