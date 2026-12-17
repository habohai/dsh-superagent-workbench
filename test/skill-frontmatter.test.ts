import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  WORKSPACE_GRILL_WITH_DOCS_SKILL_NAME,
  WORKSPACE_IMPLEMENT_SPEC_SKILL_NAME,
  WORKSPACE_INIT_SKILL_NAME,
  WORKSPACE_REPORT_BUG_SKILL_NAME,
  WORKSPACE_RUN_SKILL_NAME,
  WORKSPACE_TO_SPEC_SKILL_NAME,
  WORKSPACE_TO_TICKETS_SKILL_NAME,
  stripSkillFrontmatter,
} from '../src/skills.js'
import { readAsset, readSkillBody } from './skill-asset.js'

interface SkillAsset {
  readonly name: string
  readonly file: string
  readonly modelInvocable: boolean
  readonly heading: string
}

const SKILLS: readonly SkillAsset[] = [
  {
    name: WORKSPACE_INIT_SKILL_NAME,
    file: 'workspace-init.md',
    modelInvocable: true,
    heading: '# Workspace initialization',
  },
  {
    name: WORKSPACE_RUN_SKILL_NAME,
    file: 'workspace-run.md',
    modelInvocable: false,
    heading: '# Workspace run',
  },
  {
    name: WORKSPACE_GRILL_WITH_DOCS_SKILL_NAME,
    file: 'workspace-grill-with-docs.md',
    modelInvocable: false,
    heading: '# Workspace grill with docs',
  },
  {
    name: WORKSPACE_TO_SPEC_SKILL_NAME,
    file: 'workspace-to-spec.md',
    modelInvocable: false,
    heading: '# Workspace to spec',
  },
  {
    name: WORKSPACE_TO_TICKETS_SKILL_NAME,
    file: 'workspace-to-tickets.md',
    modelInvocable: false,
    heading: '# Workspace to tickets',
  },
  {
    name: WORKSPACE_IMPLEMENT_SPEC_SKILL_NAME,
    file: 'workspace-implement-spec.md',
    modelInvocable: false,
    heading: '# Workspace implement spec',
  },
  {
    name: WORKSPACE_REPORT_BUG_SKILL_NAME,
    file: 'workspace-report-bug.md',
    modelInvocable: false,
    heading: '# Workspace report bug',
  },
]

function splitFrontmatter(text: string): { data: Record<string, string>; body: string } {
  assert.ok(text.startsWith('---\n'), 'the asset starts with a frontmatter delimiter')
  const closing = text.indexOf('\n---\n', 4)
  assert.notEqual(closing, -1, 'the asset closes its frontmatter block')
  const data: Record<string, string> = {}
  for (const line of text.slice(4, closing).split('\n')) {
    if (line.trim() === '') continue
    const separator = line.indexOf(':')
    assert.notEqual(separator, -1, `frontmatter line is a key/value pair: ${line}`)
    data[line.slice(0, separator).trim()] = line.slice(separator + 1).trim()
  }
  return { data, body: text.slice(closing + 5) }
}

test('every skill asset declares the registered name and a description', () => {
  for (const skill of SKILLS) {
    const { data } = splitFrontmatter(readAsset(`assets/skills/${skill.file}`))
    assert.equal(data.name, skill.name, `${skill.file} names the registered skill`)
    assert.ok((data.description?.length ?? 0) > 20, `${skill.file} has an English description`)
    assert.equal(data.description?.includes(':'), false, `${skill.file} keeps its description as a plain scalar`)
  }
})

test('skill frontmatter mirrors the runtime invocation policy', () => {
  for (const skill of SKILLS) {
    const { data } = splitFrontmatter(readAsset(`assets/skills/${skill.file}`))
    assert.equal(Object.hasOwn(data, 'modelInvocable'), false, `${skill.file} avoids the unsupported legacy key`)
    assert.equal(Object.hasOwn(data, 'userInvocable'), false, `${skill.file} avoids the unsupported legacy key`)
    assert.equal(
      data['disable-model-invocation'],
      skill.modelInvocable ? 'false' : 'true',
      `${skill.file} mirrors modelInvocable`,
    )
    assert.equal(data['user-invocable'], 'true', `${skill.file} stays human-invocable`)
  }
})

test('stripping frontmatter leaves every skill body intact and delimiter-free', () => {
  for (const skill of SKILLS) {
    const raw = readAsset(`assets/skills/${skill.file}`)
    const { body } = splitFrontmatter(raw)
    const stripped = stripSkillFrontmatter(raw)
    assert.equal(stripped, body, `${skill.file} strips only the leading frontmatter block`)
    assert.equal(stripped.startsWith('---'), false, `${skill.file} leaves no leading delimiter`)
    assert.equal(stripped.includes('\n---\n'), false, `${skill.file} leaves no frontmatter delimiter`)
    assert.ok(stripped.startsWith(`${skill.heading}\n`), `${skill.file} keeps its heading`)
    assert.equal(stripped, readSkillBody(`assets/skills/${skill.file}`), `${skill.file} has one stripping path`)
  }
})

test('files without frontmatter pass through unchanged', () => {
  const plain = '# A skill\n\nBody text without frontmatter.\n'
  assert.equal(stripSkillFrontmatter(plain), plain)
  const unterminated = '---\nname: broken\n# Body without a closing delimiter\n'
  assert.equal(stripSkillFrontmatter(unterminated), unterminated)
  assert.equal(stripSkillFrontmatter('---\n---\n# Empty frontmatter\n'), '# Empty frontmatter\n')
  assert.equal(stripSkillFrontmatter('---\r\nname: crlf\r\n---\r\n# CRLF body\r\n'), '# CRLF body\r\n')
})
