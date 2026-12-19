import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  findActiveRepositoryReferences,
  isActiveRepositoryExecution,
  planEntryMatchesTask,
  planEntryReferencesRepository,
  repositoryFeatureDirectories,
} from '../src/repository-removal.js'
import type { TaskOperations, TaskView } from '../src/task-operations.js'
import type { WorkspaceRunStore } from '../src/workspace-run.js'

function task(overrides: Partial<TaskView> & Pick<TaskView, 'id' | 'number' | 'file' | 'execution'>): TaskView {
  return overrides as TaskView
}

const RUNNING = task({
  id: 'demo/10',
  feature: 'demo',
  number: '10',
  title: 'Build widget',
  file: '.scratch/demo/issues/10-build-widget.md',
  execution: 'running',
})

test('only running and review executions hold a live repository reference', () => {
  assert.equal(isActiveRepositoryExecution('running'), true)
  assert.equal(isActiveRepositoryExecution('review'), true)
  for (const state of ['pending', 'done', 'blocked', 'needs-decision', 'failed', '']) {
    assert.equal(isActiveRepositoryExecution(state), false, state)
  }
})

test('a run-plan entry matches feature-qualified, bare, and zero-padded Task numbers', () => {
  assert.equal(planEntryMatchesTask({ task: 'demo/10' }, 'demo', RUNNING), true)
  assert.equal(planEntryMatchesTask({ task: '10' }, 'demo', RUNNING), true)
  assert.equal(planEntryMatchesTask({ task: '010' }, 'demo', RUNNING), true)
  assert.equal(planEntryMatchesTask({ task: 'other/10' }, 'demo', RUNNING), false)
  assert.equal(planEntryMatchesTask({ task: 'demo/11' }, 'demo', RUNNING), false)
  assert.equal(planEntryMatchesTask({ task: 10 }, 'demo', RUNNING), false)
  assert.equal(planEntryMatchesTask(null, 'demo', RUNNING), false)
})

test('a run-plan entry references the repository only through its repos list', () => {
  assert.equal(planEntryReferencesRepository({ repos: [{ repo: 'api' }, { repo: 'contract' }] }, 'api'), true)
  assert.equal(planEntryReferencesRepository({ repos: [{ repo: 'contract' }] }, 'api'), false)
  assert.equal(planEntryReferencesRepository({ repos: [] }, 'api'), false)
  assert.equal(planEntryReferencesRepository({}, 'api'), false)
  assert.equal(planEntryReferencesRepository(null, 'api'), false)
})

test('feature directories are read under .scratch, sorted, and a missing .scratch is empty', async () => {
  const root = await mkdtemp(join(tmpdir(), 'repo-removal-dirs-'))
  try {
    assert.deepEqual(await repositoryFeatureDirectories(root), [])
    await mkdir(join(root, '.scratch', 'zeta'), { recursive: true })
    await mkdir(join(root, '.scratch', 'alpha'), { recursive: true })
    await mkdir(join(root, '.scratch', '.hidden'), { recursive: true })
    await writeFile(join(root, '.scratch', 'README.md'), 'not a feature', 'utf8')
    assert.deepEqual(await repositoryFeatureDirectories(root), ['alpha', 'zeta'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('running/review Tasks referencing the repo are found by task worktree or run plan; others are ignored', async () => {
  const root = await mkdtemp(join(tmpdir(), 'repo-removal-guard-'))
  try {
    await mkdir(join(root, '.scratch', 'demo', 'issues'), { recursive: true })
    await mkdir(join(root, '.scratch', 'demo', 'worktrees', '10-build-widget', 'api'), { recursive: true })

    const listed = [
      RUNNING,
      task({
        id: 'demo/11',
        feature: 'demo',
        number: '11',
        title: 'Review something',
        file: '.scratch/demo/issues/11-review-something.md',
        execution: 'review',
      }),
      task({
        id: 'demo/12',
        feature: 'demo',
        number: '12',
        title: 'Done task',
        file: '.scratch/demo/issues/12-done-task.md',
        execution: 'done',
      }),
      task({
        id: 'demo/13',
        feature: 'demo',
        number: '13',
        title: 'Pending task',
        file: '.scratch/demo/issues/13-pending-task.md',
        execution: 'pending',
      }),
    ]
    const tasks = {
      async listForProjection(input: { workspace: string; feature: string }) {
        return { workspace: input.workspace, feature: input.feature, tasks: listed }
      },
    } as unknown as Pick<TaskOperations, 'listForProjection'>
    const runs = {
      async read() {
        return {
          version: 1 as const,
          sessions: {},
          leases: {},
          runs: {
            key: {
              workspace: root,
              feature: 'demo',
              plan: [
                { task: 'demo/11', repos: [{ repo: 'api' }] },
                { task: '12', repos: [{ repo: 'api' }] },
                { task: 'demo/13', repos: [{ repo: 'api' }] },
              ],
            },
          },
        }
      },
    } as unknown as Pick<WorkspaceRunStore, 'read'>

    // A done Task's worktree or plan entry and a pending Task's plan entry
    // never block; a running worktree and a review plan entry do.
    const references = await findActiveRepositoryReferences({
      workspace: root,
      repo: 'api',
      tasks,
      runs,
    })
    assert.deepEqual(references, [
      { taskId: 'demo/10', feature: 'demo', execution: 'running', sources: ['task-worktree'] },
      { taskId: 'demo/11', feature: 'demo', execution: 'review', sources: ['run-plan'] },
    ])

    // The same Task for another repository is not a reference to `api`.
    assert.deepEqual(
      await findActiveRepositoryReferences({ workspace: root, repo: 'contract', tasks, runs }),
      [],
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a feature directory without an issues directory is skipped without error', async () => {
  const root = await mkdtemp(join(tmpdir(), 'repo-removal-empty-feature-'))
  try {
    await mkdir(join(root, '.scratch', 'demo'), { recursive: true })
    let called = false
    const tasks = {
      async listForProjection() {
        called = true
        throw new Error('listForProjection must not run for a feature without an issues directory')
      },
    } as unknown as Pick<TaskOperations, 'listForProjection'>
    const runs = { async read() { return { version: 1 as const, sessions: {}, leases: {}, runs: {} } } } as unknown as Pick<WorkspaceRunStore, 'read'>
    assert.deepEqual(
      await findActiveRepositoryReferences({ workspace: root, repo: 'api', tasks, runs }),
      [],
    )
    assert.equal(called, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
