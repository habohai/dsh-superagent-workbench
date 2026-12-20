import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { readSkillBody } from './skill-asset.js'

const root = new URL('../../', import.meta.url)

function read(path: string): string {
  return readFileSync(new URL(path, root), 'utf8')
}

const skill = readSkillBody('assets/skills/workspace-grill-with-docs.md')

test('a skip or pending never confirms and is recorded at once without an immediate retry', () => {
  assert.match(skill, /A skipped item — empty `selected` and no `custom` — is not confirmation and\n  not permission/)
  assert.match(skill, /do not retry it immediately/)
  assert.match(skill, /Record it at once in the spec's `## 未决问题` section \(step 7\), continue with\n  the rest of the independent frontier/)
  assert.match(skill, /pending is not an answer and not confirmation/)
  assert.match(skill, /The default `ask_user_question` is blocking mode and returns no pending\n  result; only a timed preset can return pending/)
  assert.match(skill, /Record a pending item at\n  once in `## 未决问题`, continue with the other independent frontier\n  questions/)
  assert.match(skill, /The original card remains\n  answerable: if the human answers it later, treat that reply as the answer\n  and settle the item/)
  assert.match(skill, /a question that depends on an open or\n     unresolved question waits for a later round/)
})

test('unresolved items are retried once at closing and re-asked first on the next explicit invocation', () => {
  assert.match(skill, /Do not retry immediately after a skip or pending\. Once the rest of the\n  independent frontier has been asked, re-ask each still-unresolved item once\n  with one new single-question `ask_user_question` card\./)
  assert.match(skill, /If it is still skipped\n  or pending, keep it in `## 未决问题`; an item still unanswered at closing\n  follows the same unresolved path\./)
  assert.match(skill, /Do not claim shared understanding while\n  any item remains unresolved\./)
  assert.match(skill, /On the next explicit `\/workspace-grill-with-docs` invocation, read the\n     chosen spec's `## 未决问题` first and re-ask those items before any new\n     frontier question\./)
  assert.match(skill, /When that question is later answered, record the confirmed decision \(and\n     any conflict effect\), then remove the item from 「未决问题」\./)
  assert.match(skill, /Do not write a Context record for an unresolved item — a skipped or\n     pending question stays out of Context until a human answer confirms it\./)
  assert.match(skill, /The session is done only when the frontier is empty and the human confirms\n     a shared understanding\. A skipped or pending item is unresolved, not\n     settled: do not claim shared understanding while any item remains\./)
})

test('the unresolved lifecycle is ordered record -> closing retry -> next invocation -> removal', () => {
  const record = skill.indexOf('Record it at once in the spec')
  const closingRetry = skill.indexOf('Once the rest of the\n  independent frontier has been asked')
  const nextInvocation = skill.indexOf('On the next explicit `/workspace-grill-with-docs` invocation')
  const removal = skill.indexOf('When that question is later answered')
  assert.ok(record >= 0 && closingRetry > record, 'record before the closing retry')
  assert.ok(nextInvocation > closingRetry, 'next invocation comes after the closing retry')
  assert.ok(removal >= 0, 'answer removal is documented')
  assert.doesNotMatch(skill, /do not ask the same question\s+again/i, 'the old never-ask-again rule is gone')
})

test('unresolved items contain only the question and reason, and the spec skeleton mounts the section', () => {
  assert.match(skill, /If the spec is missing, create the skeleton: the feature title,\n     `Status: draft`, `## 决策 \/ 非目标`, `## 未决问题`, and\n     `## 对既有文档的影响`/)
  assert.match(skill, /only the question and why it is unresolved \(skipped, or\n     timed pending with no answer yet\)/)
  assert.match(skill, /Write no options, recommendation, or\n     Q&A transcript there\./)
  assert.match(skill, /Keep the Q\&A in the conversation: write no transcript and no `grill\.md`\.\n     An unresolved item carries only the question and the reason, never the\n     conversation/)
  assert.match(skill, /Write only those three sections/)
  assert.match(skill, /Record such a skipped question in `## 未决问题` at once\n  and follow the same unresolved lifecycle/)
})

test('README and DETAIL describe the skip and pending unresolved lifecycle in Chinese', () => {
  for (const path of ['README.md', 'docs/detail/tasks.md']) {
    const text = read(path)
    assert.match(text, /未决题生命周期/, `${path} names the lifecycle`)
    assert.match(text, /跳过（`selected` 为空且无 `custom`）[^\n]*pending/, `${path} covers skip and pending`)
    assert.match(text, /## 未决问题/, `${path} names the spec section`)
    assert.match(text, /只写问题(和|与)原因/, `${path} limits what is written`)
    assert.match(text, /不立刻重问/, `${path} does not retry immediately`)
    assert.match(text, /收尾前[^\n]*再问一次/, `${path} retries once before closing`)
    assert.match(text, /下次显式 `\/workspace-grill-with-docs` 先复问/, `${path} re-asks first next time`)
    assert.match(text, /回答后[^\n]*移除/, `${path} removes the item after an answer`)
    assert.match(text, /blocking/, `${path} distinguishes blocking mode`)
    assert.match(text, /timed preset/, `${path} distinguishes the timed preset`)
    assert.match(text, /原卡仍可回答/, `${path} keeps the original pending card answerable`)
    assert.match(text, /不宣称达成共识/, `${path} does not claim shared understanding`)
    assert.match(text, /human-confirmed/, `${path} keeps unresolved items out of confirmed Context records`)
  }
})

test('README and DETAIL describe the skip and pending unresolved lifecycle in English', () => {
  for (const path of ['README.en.md', 'docs/detail/tasks.en.md']) {
    const text = read(path)
    assert.match(text, /Unresolved-question lifecycle/, `${path} names the lifecycle`)
    assert.match(text, /skip[^\n]*pending/, `${path} covers skip and pending`)
    assert.match(text, /## 未决问题/, `${path} names the spec section`)
    assert.match(text, /question and reason only|only the question and reason/, `${path} limits what is written`)
    assert.match(text, /do not retry immediately/i, `${path} does not retry immediately`)
    assert.match(text, /retry each still-unresolved question once before closing|retry each still-unresolved question once;/, `${path} retries once before closing`)
    assert.match(text, /next explicit `\/workspace-grill-with-docs` invocation/, `${path} re-asks first next time`)
    assert.match(text, /removes? the item/, `${path} removes the item after an answer`)
    assert.match(text, /blocking/, `${path} distinguishes blocking mode`)
    assert.match(text, /timed[ -]preset/, `${path} distinguishes the timed preset`)
    assert.match(text, /original card remains answerable/i, `${path} keeps the original pending card answerable`)
    assert.match(text, /shared understanding is not claimed while items remain/i, `${path} does not claim shared understanding`)
    assert.match(text, /human-confirmed/, `${path} keeps unresolved items out of confirmed Context records`)
  }
})
