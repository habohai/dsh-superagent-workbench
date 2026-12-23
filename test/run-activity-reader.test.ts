import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createWorkspaceRunActivityReader } from '../src/run-activity.js'
import type { FeatureState } from '../src/feature-state.js'
import type { WorkspaceFeatureState } from '../src/feature-state.js'
import type { WorkspaceRunRecord, WorkspaceRunState } from '../src/workspace-run.js'
import type { IntegrationQueueState } from '../src/integration-queue.js'

const ROOT = '/w/run-activity-archive'

function feature(feature: string, stage: FeatureState['stage'], flags: FeatureState['flags'] = []): FeatureState {
  return {
    feature,
    hasSpec: true,
    stage,
    flags,
    counts: { total: 1, done: stage === 'done' ? 1 : 0, blocked: 0, ready: stage === 'ready' ? 1 : 0 },
  }
}

function runRecord(feature: string, sessionId: string): WorkspaceRunRecord {
  return {
    workspace: ROOT,
    feature,
    planningSessionId: sessionId,
    owner: sessionId,
    status: 'running',
    startedAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:01:00.000Z',
    maxConcurrent: 1,
    tasks: {},
  }
}

test('the run activity list omits a run record whose feature has been archived', async () => {
  const sessionId = 'session-1'
  const state: WorkspaceFeatureState = {
    workspace: ROOT,
    features: [feature('alpha', 'running')],
    archived: [feature('gone', 'done', ['archived'])],
    sessions: {
      controller: { state: 'idle' },
      planning: { state: 'idle' },
      orchestrators: [],
      workers: [],
    },
    hygiene: { count: 0 },
  }
  const runs: WorkspaceRunState = {
    version: 1,
    sessions: {},
    leases: {},
    runs: {
      ...Object.fromEntries([
        [`${ROOT}\u0000alpha`, runRecord('alpha', sessionId)],
        [`${ROOT}\u0000gone`, runRecord('gone', sessionId)],
      ]),
    },
  }
  const queue: IntegrationQueueState = { version: 1, workspaces: {} }
  const reader = createWorkspaceRunActivityReader({
    features: { read: async () => state },
    tasks: {
      list: async () => ({ workspace: ROOT, feature: 'alpha', tasks: [] }),
    } as never,
    runs: { read: async () => runs },
    queue: { read: async () => queue },
  })

  const result = await reader.read({ agent: {} as Agent, sessionId })
  assert.deepEqual(result.runs.map(run => run.feature), ['alpha'],
    'the archived run record is left out of the activity list while the active one stays')
  assert.equal(result.runs[0]?.state?.stage, 'running', 'the active run still carries its projection')
})
