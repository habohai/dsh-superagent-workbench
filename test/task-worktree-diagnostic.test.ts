import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  describeDirtyRequirementWorktrees,
  describeDirtyWorktreeChanges,
  DIRTY_WORKTREE_PATH_LIMIT,
} from '../src/task-worktrees.js'

test('the dirty summary names paths and distinguishes modifications from untracked files', () => {
  const summary = describeDirtyWorktreeChanges([' M README.md', ' M README.en.md', '?? notes.txt'])
  assert.match(summary, /uncommitted modifications: README\.md, README\.en\.md/)
  assert.match(summary, /untracked files: notes\.txt/)
  assert.equal(describeDirtyWorktreeChanges([]), '')
})

test('the dirty summary names at most five paths and counts the rest', () => {
  const lines = [' M a.txt', ' M b.txt', '?? c.txt', ' M d.txt', '?? e.txt', ' M f.txt', '?? g.txt']
  const summary = describeDirtyWorktreeChanges(lines)
  assert.equal(DIRTY_WORKTREE_PATH_LIMIT, 5)
  assert.match(summary, /a\.txt/)
  assert.match(summary, /e\.txt/)
  assert.equal(summary.includes('f.txt'), false, 'paths after the limit are not named')
  assert.equal(summary.includes('g.txt'), false, 'paths after the limit are not named')
  assert.match(summary, /showing 5 of 7 dirty paths; 2 more not shown/)
})

test('the requirement worktree message names the repo, the paths, and the common cause', () => {
  const message = describeDirtyRequirementWorktrees([
    {
      repo: 'dsh-superagent-workbench',
      path: '/workspace/dsh-superagent-workbench',
      changes: [' M README.md', ' M README.en.md', '?? notes.txt'],
    },
  ])
  assert.match(message, /Requirements? worktree\(s\) are not clean/i)
  assert.match(message, /dsh-superagent-workbench/)
  assert.match(message, /README\.md/)
  assert.match(message, /README\.en\.md/)
  assert.match(message, /notes\.txt/)
  assert.match(message, /uncommitted modifications/i)
  assert.match(message, /untracked files/i)
  assert.match(message, /planning Session/i)
  assert.match(message, /stashed, committed, reset, or overwritten/i)
})

test('the requirement worktree message covers every unclean repository', () => {
  const message = describeDirtyRequirementWorktrees([
    { repo: 'repo-a', path: '/workspace/repo-a', changes: [' M a.ts'] },
    { repo: 'repo-b', path: '/workspace/repo-b', changes: ['?? b.ts'] },
  ])
  assert.match(message, /repo-a \(.*repo-a.*\): .*a\.ts/)
  assert.match(message, /repo-b \(.*repo-b.*\): .*b\.ts/)
})
