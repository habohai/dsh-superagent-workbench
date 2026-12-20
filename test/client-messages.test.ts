import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTranslator, en, zh } from '../src/client/messages.js'

test('the duplicate Workspace title error is localized in zh and en and asks for a rename', () => {
  assert.ok('error.host.workspace-title-duplicate' in en)
  assert.ok('error.host.workspace-title-duplicate' in zh)
  const hostMessage = 'Workspace titles must be unique: "Same" is already used by /tmp/a. Rename this Workspace and try again.'
  const enText = createTranslator(en)('error.host.workspace-title-duplicate', { message: hostMessage })
  assert.equal(enText, hostMessage)
  const zhText = createTranslator(zh)('error.host.workspace-title-duplicate', { message: hostMessage })
  assert.match(zhText, /标题/)
  assert.match(zhText, /唯一/)
  assert.match(zhText, /改名/)
  assert.doesNotMatch(zhText, /Workspace titles must be unique/)
})

test('the panel title field explains the uniqueness rule in both languages', () => {
  assert.ok('workspace.titleHint' in en)
  assert.ok('workspace.titleHint' in zh)
  assert.match(en['workspace.titleHint'], /unique/i)
  assert.match(en['workspace.titleHint'], /rename/i)
  assert.match(zh['workspace.titleHint'], /唯一/)
  assert.match(zh['workspace.titleHint'], /改名/)
})

test('the repository type groups, hints, and empty marker are localized in zh and en', () => {
  for (const kind of ['dev', 'contract', 'reference'] as const) {
    assert.ok(en[`environment.group.${kind}`], `en has the environment.group.${kind} label`)
    assert.ok(zh[`environment.group.${kind}`], `zh has the environment.group.${kind} label`)
    assert.notEqual(en[`environment.group.${kind}`], kind, 'en does not show the raw type')
    assert.notEqual(zh[`environment.group.${kind}`], kind, 'zh does not show the raw type')
    assert.ok(en[`repository.group.${kind}Hint`], `en has a hint for ${kind}`)
    assert.ok(zh[`repository.group.${kind}Hint`], `zh has a hint for ${kind}`)
  }
  assert.equal(zh['repository.group.empty'], '（无）')
  assert.equal(en['repository.group.empty'], '(none)')
  assert.match(zh['repository.group.devHint'], /Worker/)
  assert.match(en['repository.group.devHint'], /Worker/)
  assert.match(zh['repository.group.contractHint'], /契约 tag/)
  assert.match(en['repository.group.contractHint'], /contract tag/)
  assert.match(zh['repository.group.referenceHint'], /只读/)
  assert.match(en['repository.group.referenceHint'], /read-only/i)
})
