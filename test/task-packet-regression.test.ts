import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  TASK_PACKET_DIAGNOSIS_PROTOCOL_REFERENCE,
  TASK_PACKET_DIAGNOSIS_STEPS,
  TASK_PACKET_REGRESSION_PREFIXES,
  missingRegressionEvidence,
} from '../src/task-packet-operations.js'

test('a bug fix Report needs reproduction evidence and a post-fix result', () => {
  const none = missingRegressionEvidence([])
  assert.equal(none.length, 2)
  assert.match(none[0] ?? '', /^reproduction evidence/)
  assert.match(none[0] ?? '', /reproduction:/)
  assert.match(none[1] ?? '', /^post-fix result/)
  assert.match(none[1] ?? '', /post-fix:/)

  const onlyReproduction = missingRegressionEvidence([
    'reproduction: 1) open the form 2) press Save — the form clears before the fix.',
  ])
  assert.equal(onlyReproduction.length, 1)
  assert.match(onlyReproduction[0] ?? '', /^post-fix result/)

  const onlyPostFix = missingRegressionEvidence([
    'post-fix: the same steps keep the value and show Saved.',
  ])
  assert.equal(onlyPostFix.length, 1)
  assert.match(onlyPostFix[0] ?? '', /^reproduction evidence/)

  assert.deepEqual(missingRegressionEvidence([
    'reproduction: 1) open the form 2) press Save — the form clears before the fix.',
    'post-fix: the same steps keep the value and show Saved.',
    'pnpm test passes',
  ]), [])
})

test('generic or integration-only verification never counts as regression evidence', () => {
  const generic = missingRegressionEvidence(['pnpm test passes', 'the widget renders'])
  assert.equal(generic.length, 2)
  const integration = missingRegressionEvidence([
    'repository repo-a: task task/demo/02 is an ancestor of requirement HEAD and the requirement worktree is clean',
  ])
  assert.equal(integration.length, 2)
  const empty = missingRegressionEvidence(['', '   '])
  assert.equal(empty.length, 2)
})

test('the evidence prefixes accept English, Chinese, and before/after labels', () => {
  assert.deepEqual(missingRegressionEvidence([
    'Reproduce: the save button clears the form',
    'After fix: the value is saved',
  ]), [])
  assert.deepEqual(missingRegressionEvidence([
    'reproduction evidence: the form clears before the fix',
    'fix result: the value is saved',
  ]), [])
  assert.deepEqual(missingRegressionEvidence([
    'before the fix: pressing Save clears the form',
    'after the fix: pressing Save keeps the value',
  ]), [])
  assert.deepEqual(missingRegressionEvidence([
    '复现：点击保存后表单被清空',
    '修复后：点击保存后表单保留输入',
  ]), [])
  assert.deepEqual(missingRegressionEvidence([
    'repro: the form clears',
    'post-fix result: the value is saved',
  ]), [])
})

test('the bug diagnosis protocol is the plugin-owned skill asset', () => {
  assert.match(TASK_PACKET_DIAGNOSIS_PROTOCOL_REFERENCE, /workspace-report-bug/)
  assert.match(TASK_PACKET_DIAGNOSIS_PROTOCOL_REFERENCE, /diagnosis/)
  assert.equal(TASK_PACKET_DIAGNOSIS_STEPS.length, 5)
  const steps = TASK_PACKET_DIAGNOSIS_STEPS.join('\n')
  assert.match(steps, /Reproduce/)
  assert.match(steps, /Locate layer/)
  assert.match(steps, /Root-cause hypothesis/)
  assert.match(steps, /Minimal verification/)
  assert.match(steps, /Fix scope/)
  assert.equal(TASK_PACKET_REGRESSION_PREFIXES.reproduction, 'reproduction:')
  assert.equal(TASK_PACKET_REGRESSION_PREFIXES.postFix, 'post-fix:')
})
