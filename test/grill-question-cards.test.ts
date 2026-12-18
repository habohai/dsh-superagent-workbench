import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { readSkillBody } from './skill-asset.js'

const root = new URL('../../', import.meta.url)

function read(path: string): string {
  return readFileSync(new URL(path, root), 'utf8')
}

const skill = readSkillBody('assets/skills/workspace-grill-with-docs.md')

test('workspace-grill-with-docs asks every human question through one native DSH card per call', () => {
  assert.match(skill, /Every question to the human in this skill — feature selection, feature naming,\nand each grilling question — goes through the installed DSH native\n`ask_user_question` tool/)
  assert.match(skill, /pick one with one\n   `ask_user_question` card/, 'feature selection uses a card')
  assert.match(skill, /ask for the feature name with one\n   `ask_user_question` card/, 'feature naming uses a card')
  assert.match(skill, /One call asks one question: pass a `questions` array with exactly one object/)
  assert.match(skill, /this skill asks one question per `ask_user_question` call/)
  assert.match(skill, /short, clear `header`/)
  assert.match(skill, /recommended answer in the first option/)
  assert.match(skill, /`\(Recommended\)` or `（推荐）`/)
  assert.match(skill, /meaningful alternatives as further options, each with a concise\n  `description`/)
  assert.match(skill, /custom-answer input/)
  assert.match(skill, /`selected` carries chosen option labels/)
  assert.match(skill, /`custom`\n  carries free text/)
  assert.match(skill, /A skipped item — empty `selected` and no `custom` — is not confirmation/)
  assert.match(skill, /pending is not an answer and not confirmation/)
  assert.match(skill, /card protocol wins over the global `grilling` skill's prose round format/)
})

test('the grill skill keeps the existing flow and falls back to prose when ask_user_question is unavailable', () => {
  assert.match(skill, /Work the design tree in rounds/)
  assert.match(skill, /A round's frontier is the questions whose\n     prerequisites are settled/)
  assert.match(skill, /Facts are yours, not the human's\. Dispatch subagents for lookups/)
  assert.match(skill, /Only the human's answer — the card's `selected`\/`custom` result, or a\n     prose reply in the fallback — confirms a decision/)
  assert.match(skill, /The session is done only when the frontier is empty and the human confirms\n     a shared understanding/)
  assert.match(skill, /Follow `domain-modeling`, or the embedded fallback when it is unavailable/)
  assert.match(skill, /Write confirmed decisions into `\.scratch\/<feature>\/spec\.md` as you go/)
  assert.match(skill, /After every human-confirmed round, append the decided decisions and\n     non-goals/)
  assert.match(skill, /`human-confirmed` and `confirmed` record per decision/)
  assert.match(skill, /Keep the Q&A in the conversation: write no transcript and no `grill\.md`/)
  assert.match(skill, /## Prose fallback when `ask_user_question` is unavailable/)
  assert.match(skill, /Ask one question at a time, one question per message, and wait for the\n  human's reply before the next question/)
  assert.match(skill, /Give your recommended answer and word the question so "yes" accepts it/)
  assert.match(skill, /Do not invent\nanother question tool or question UI/)
})

test('README and DETAIL describe grill questions as DSH question cards in both languages', () => {
  for (const path of ['README.md', 'README.en.md', 'docs/detail/tasks.md', 'docs/detail/tasks.en.md']) {
    const text = read(path)
    assert.match(text, /ask_user_question/, `${path} names the native question tool`)
    assert.match(text, /DSH[^.]*(?:card|卡片)/i, `${path} describes DSH question cards`)
    assert.match(text, /fallback|回退|不可用/i, `${path} describes the unavailable-tool fallback`)
    assert.match(text, /\(Recommended\)/, `${path} names the recommended suffix`)
    assert.match(text, /（推荐）/, `${path} names the localized recommended suffix`)
  }
})
