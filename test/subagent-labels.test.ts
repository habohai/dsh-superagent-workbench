import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Context } from '@deepseek-ai/cordis'
import {
  orchestratorActivationLabel,
  workerActivationLabel,
  workerSessionName,
} from '../src/subagent-labels.js'

function context(preference: 'zh' | 'en' | undefined): Context {
  return {
    reflect: {
      get: (name: string) => name === 'settings'
        ? {
          describe: () => [{
            ns: 'locale',
            value: preference === undefined ? undefined : { preference },
          }],
        }
        : undefined,
    },
  } as unknown as Context
}

test('the orchestrator activation label names the role and feature in the Host language', () => {
  assert.equal(orchestratorActivationLabel(context('zh'), 'demo'), '编排者 · demo')
  assert.equal(orchestratorActivationLabel(context('en'), 'demo'), 'Orchestrator · demo')
  assert.equal(
    orchestratorActivationLabel(context(undefined), 'demo'),
    'Orchestrator · demo',
    'no stored preference falls back to English',
  )
})

test('the Worker activation label names the role and Task id in both Host languages', () => {
  assert.equal(workerActivationLabel(context('zh'), 'demo/01'), 'Worker · demo/01')
  assert.equal(workerActivationLabel(context('en'), 'demo/01'), 'Worker · demo/01')
  assert.notEqual(
    orchestratorActivationLabel(context('en'), 'demo'),
    workerActivationLabel(context('en'), 'demo'),
    'the two roles never share a label',
  )
})

test('the Worker spawn name carries a role prefix, the Task and a per-dispatch suffix', () => {
  const name = workerSessionName('demo/01', '1234ABCD-0000-4000-8000-000000000001')
  assert.equal(name, 'worker-demo-01-1234abcd')
  assert.match(name, /^[a-z][a-z0-9-]{0,31}$/u)
  assert.match(name, /^worker-/u)

  // Relative to a sibling Task and to a re-dispatch of the same Task.
  assert.notEqual(name, workerSessionName('demo/02', '1234ABCD-0000-4000-8000-000000000001'))
  assert.notEqual(name, workerSessionName('demo/01', 'ffffffff-0000-4000-8000-000000000002'))

  const long = workerSessionName('a-very-long-feature-name/01', 'ABCDEF01-0000-4000-8000-000000000003')
  assert.ok(long.length <= 32, `the DSH name segment stays within 32 characters: ${long}`)
  assert.equal(long, 'worker-a-very-long-abcdef01')

  // A non-latin feature still yields a valid name, as orchestratorSessionName does.
  assert.equal(workerSessionName('中文/01', 'ABCDEF01-0000-4000-8000-000000000003'), 'worker-01-abcdef01')
  assert.equal(workerSessionName('中文', 'ABCDEF01-0000-4000-8000-000000000003'), 'worker-task-abcdef01')
})
