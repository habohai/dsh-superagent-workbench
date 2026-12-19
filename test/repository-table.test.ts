import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  LEGACY_REPOSITORY_TABLE_COLUMNS,
  REPOSITORY_TABLE_COLUMNS,
  REPOSITORY_TABLE_MARKER,
  RepositoryTableError,
  parseRepositoryTable,
  renderRepositoryTable,
  repositoryTableWriteBlocker,
  rewriteRepositoryTable,
  writeWorkspaceRepositoryTable,
} from '../src/repository-table.js'
import type { RepositoryTableRow } from '../src/repository-table.js'
import { inspectWorkspaceLayout, parseWorkspaceIndex, workspaceIndexTemplate } from '../src/workspace-layout.js'

function separator(count: number): string {
  return `| ${Array.from({ length: count }, () => '---').join(' | ')} |`
}

function v2Table(rows: readonly string[], marker = REPOSITORY_TABLE_MARKER): string {
  return [
    '# Demo',
    '',
    '## 仓库工作树',
    '',
    marker,
    `| ${REPOSITORY_TABLE_COLUMNS.join(' | ')} |`,
    separator(REPOSITORY_TABLE_COLUMNS.length),
    ...rows,
    '',
    '## 文档',
    '',
    'Keep this tail untouched.',
    '',
  ].join('\n')
}

function legacyTable(rows: readonly string[]): string {
  return [
    '# Legacy Demo',
    '',
    '## 仓库工作树',
    '',
    `| ${LEGACY_REPOSITORY_TABLE_COLUMNS.join(' | ')} |`,
    separator(LEGACY_REPOSITORY_TABLE_COLUMNS.length),
    ...rows,
    '',
  ].join('\n')
}

const ROWS: RepositoryTableRow[] = [
  { slot: 'api', type: 'dev', repository: '.git/api', branch: 'feat/x', directory: 'api' },
  { slot: 'contract', type: 'contract', repository: '.git/contract', branch: 'dev', directory: 'contract', contract: 'v1.3.0' },
  { slot: 'upstream', type: 'reference', repository: '.git/upstream', branch: 'main', directory: 'upstream' },
]

test('v2 table with the marker parses all three repository types and the contract tag', () => {
  const content = v2Table([
    '| `api` | dev | `.git/api` | `feat/x` | - | `api` |',
    '| `contract` | contract | `.git/contract` | `dev` | `v1.3.0` | `contract` |',
    '| `upstream` | reference | `.git/upstream` | `main` | - | `upstream` |',
  ])
  const parsed = parseRepositoryTable(content)
  assert.equal(parsed.present, true)
  assert.equal(parsed.version, 2)
  assert.equal(parsed.markerVersion, 'v2')
  assert.equal(parsed.hasTypeColumn, true)
  assert.equal(parsed.hasContractColumn, true)
  assert.deepEqual(parsed.warnings, [])
  assert.deepEqual(parsed.rows, ROWS)

  const index = parseWorkspaceIndex(content)
  assert.equal(index.tablePresent, true)
  assert.equal(index.tableVersion, 2)
  assert.deepEqual(index.warnings, [])
  assert.deepEqual(index.repos, [
    { slot: 'api', repository: '.git/api', branch: 'feat/x', type: 'dev' },
    { slot: 'contract', repository: '.git/contract', branch: 'dev', type: 'contract', contract: 'v1.3.0' },
    { slot: 'upstream', repository: '.git/upstream', branch: 'main', type: 'reference' },
  ])
})

test('legacy four-column tables stay readable and default to dev without a migration', async () => {
  const content = legacyTable([
    '| `api` | `.git/api` | `feat/x` | `api` |',
    '| `other` | `.git/other` | `dev` | `other` |',
  ])
  const parsed = parseRepositoryTable(content)
  assert.equal(parsed.present, true)
  assert.equal(parsed.version, 1)
  assert.equal(parsed.markerVersion, undefined)
  assert.equal(parsed.hasTypeColumn, false)
  assert.equal(parsed.hasContractColumn, false)
  assert.deepEqual(parsed.warnings, [])
  assert.deepEqual(parsed.rows, [
    { slot: 'api', type: 'dev', repository: '.git/api', branch: 'feat/x', directory: 'api' },
    { slot: 'other', type: 'dev', repository: '.git/other', branch: 'dev', directory: 'other' },
  ])
  assert.equal(parseWorkspaceIndex(content).tableVersion, 1)
  assert.equal(parseWorkspaceIndex(content).repos.every(repo => repo.type === 'dev'), true)

  // A blank (or placeholder) type cell in the v2 table consistently means dev.
  const blankType = parseRepositoryTable(v2Table([
    '| `api` |  | `.git/api` | `feat/x` | - | `api` |',
    '| `other` | - | `.git/other` | `dev` | - | `other` |',
  ]))
  assert.deepEqual(blankType.rows.map(row => row.type), ['dev', 'dev'])

  // The layout check reads the legacy table too: no migration is required.
  const root = await mkdtemp(join(tmpdir(), 'repository-table-legacy-'))
  try {
    await writeFile(join(root, 'WORKSPACE.md'), content, 'utf8')
    const layout = await inspectWorkspaceLayout(root)
    const api = layout.repos.find(repo => repo.slot === 'api')
    assert.equal(api?.type, 'dev')
    assert.equal(layout.repositoryTableVersion, 1)
    assert.deepEqual(layout.warnings, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an invalid non-empty type is a clear RepositoryTableError', async () => {
  const content = v2Table([
    '| `api` | unknown-kind | `.git/api` | `feat/x` | - | `api` |',
  ])
  assert.throws(
    () => parseRepositoryTable(content),
    (error: unknown) => error instanceof RepositoryTableError
      && error.code === 'invalid-repository-type'
      && /"api"/.test(error.message)
      && /invalid type "unknown-kind"/.test(error.message)
      && /dev, contract, or reference/.test(error.message)
      && error.details.repo === 'api',
  )
  assert.throws(() => parseWorkspaceIndex(content), RepositoryTableError)

  const root = await mkdtemp(join(tmpdir(), 'repository-table-invalid-type-'))
  try {
    await writeFile(join(root, 'WORKSPACE.md'), content, 'utf8')
    await assert.rejects(() => inspectWorkspaceLayout(root), /invalid type "unknown-kind"/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a missing or mismatching version marker warns on read and blocks every write', async () => {
  const withoutMarker = parseRepositoryTable(v2Table([
    '| `api` | dev | `.git/api` | `feat/x` | - | `api` |',
  ], '').replace('\n\n\n', '\n\n'))
  assert.equal(withoutMarker.present, true)
  assert.equal(withoutMarker.version, 1)
  assert.equal(withoutMarker.warnings.length, 1)
  assert.equal(withoutMarker.warnings[0]?.code, 'missing-version-marker')
  assert.match(withoutMarker.warnings[0]?.message ?? '', /no .*workbench-repo-table: v2.* version marker/)
  assert.equal(withoutMarker.rows[0]?.type, 'dev')

  const mismatched = parseRepositoryTable(v2Table([
    '| `api` | dev | `.git/api` | `feat/x` | - | `api` |',
  ], '<!-- workbench-repo-table: v3 -->'))
  assert.equal(mismatched.version, undefined)
  assert.equal(mismatched.markerVersion, 'v3')
  assert.equal(mismatched.warnings[0]?.code, 'unknown-version-marker')
  assert.match(mismatched.warnings[0]?.message ?? '', /"v3".*not v2/)

  const index = parseWorkspaceIndex(v2Table([
    '| `api` | dev | `.git/api` | `feat/x` | - | `api` |',
  ], '').replace('\n\n\n', '\n\n'))
  assert.equal(index.tableVersion, 1)
  assert.equal(index.warnings.length, 1)

  const root = await mkdtemp(join(tmpdir(), 'repository-table-warn-'))
  try {
    const markerless = v2Table([
      '| `api` | dev | `.git/api` | `feat/x` | - | `api` |',
    ], '').replace('\n\n\n', '\n\n')
    await writeFile(join(root, 'WORKSPACE.md'), markerless, 'utf8')
    await writeFile(join(root, 'AGENTS.md'), '# Demo\n', 'utf8')
    await writeFile(join(root, 'GLOSSARY.md'), '# Glossary\n', 'utf8')
    await mkdir(join(root, 'docs'), { recursive: true })
    await mkdir(join(root, 'api'), { recursive: true })
    await writeFile(join(root, 'api', '.git'), 'gitdir: fixture\n', 'utf8')
    const layout = await inspectWorkspaceLayout(root)
    assert.equal(layout.valid, true, 'a readable table with a warning is still a usable layout')
    assert.equal(layout.warnings.length, 1)
    assert.equal(layout.repos[0]?.type, 'dev')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the write guard allows v2 and legacy tables but stops on an externally overwritten header', () => {
  assert.equal(repositoryTableWriteBlocker(v2Table([
    '| `api` | dev | `.git/api` | `feat/x` | - | `api` |',
  ])), undefined)
  assert.equal(repositoryTableWriteBlocker(legacyTable([
    '| `api` | `.git/api` | `feat/x` | `api` |',
  ])), undefined, 'a legacy table may be upgraded by a write')

  const missingMarker = v2Table(['| `api` | dev | `.git/api` | `feat/x` | - | `api` |'], '')
    .replace('\n\n\n', '\n\n')
  assert.match(repositoryTableWriteBlocker(missingMarker) ?? '', /version marker/)
  assert.match(repositoryTableWriteBlocker(missingMarker) ?? '', /overwritten externally/)

  const wrongMarker = v2Table(
    ['| `api` | dev | `.git/api` | `feat/x` | - | `api` |'],
    '<!-- workbench-repo-table: v3 -->',
  )
  assert.match(repositoryTableWriteBlocker(wrongMarker) ?? '', /"v3".*not v2/)

  const extraColumn = [
    '# Demo',
    '',
    '## 仓库工作树',
    '',
    REPOSITORY_TABLE_MARKER,
    `| ${REPOSITORY_TABLE_COLUMNS.join(' | ')} | Owner |`,
    `| ${Array.from({ length: REPOSITORY_TABLE_COLUMNS.length + 1 }, () => '---').join(' | ')} |`,
    '| `api` | dev | `.git/api` | `feat/x` | - | `api` | owner@example |',
    '',
  ].join('\n')
  assert.match(repositoryTableWriteBlocker(extraColumn) ?? '', /header does not match the v2 columns/)

  assert.match(
    repositoryTableWriteBlocker('# No table here\n') ?? '',
    /no repository table/,
  )
})

test('rewriting a v2 table keeps every column, the marker, and text outside the table', () => {
  const before = v2Table([
    '| `api` | dev | `.git/api` | `feat/x` | - | `api` |',
  ])
  const after = rewriteRepositoryTable(before, ROWS)
  assert.match(after, new RegExp(REPOSITORY_TABLE_MARKER.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')))
  assert.match(after, /\| Worktree \| 类型 \| 真实仓库 \| 分支 \| 契约 tag \| 目录 \|/)
  assert.match(after, /\| `contract` \| contract \| `\.git\/contract` \| `dev` \| `v1\.3\.0` \| `contract` \|/)
  assert.match(after, /\| `upstream` \| reference \|/)
  assert.match(after, /Keep this tail untouched\./)
  assert.equal(after.startsWith('# Demo\n'), true)
  assert.deepEqual(parseRepositoryTable(after).rows, ROWS)

  // The legacy table is upgraded to v2 on write, preserving its row values.
  const legacy = rewriteRepositoryTable(legacyTable([
    '| `api` | `.git/api` | `feat/x` | `api` |',
  ]), ROWS)
  assert.match(legacy, /<!-- workbench-repo-table: v2 -->/)
  assert.match(legacy, /\| Worktree \| 类型 \| 真实仓库 \| 分支 \| 契约 tag \| 目录 \|/)
  assert.deepEqual(parseRepositoryTable(legacy).rows, ROWS)
})

test('a conflict refuses the write, warns, and leaves WORKSPACE.md byte-for-byte untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'repository-table-conflict-'))
  try {
    const conflict = v2Table([
      '| `api` | dev | `.git/api` | `feat/x` | - | `api` |',
    ], '<!-- workbench-repo-table: v9 -->')
    const path = join(root, 'WORKSPACE.md')
    await writeFile(path, conflict, 'utf8')
    const warnings: string[] = []
    await assert.rejects(
      () => writeWorkspaceRepositoryTable(root, ROWS, { warn: message => warnings.push(message) }),
      (error: unknown) => error instanceof RepositoryTableError
        && error.code === 'repository-table-conflict'
        && /"v9".*not v2/.test(error.message),
    )
    assert.equal(warnings.length, 1)
    assert.equal(await readFile(path, 'utf8'), conflict, 'the refused write leaves the file unchanged')

    // A valid table is rewritten through the file helper.
    await writeFile(path, v2Table([
      '| `api` | dev | `.git/api` | `feat/x` | - | `api` |',
    ]), 'utf8')
    await writeWorkspaceRepositoryTable(root, ROWS)
    assert.deepEqual(parseRepositoryTable(await readFile(path, 'utf8')).rows, ROWS)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the Workspace template carries the marker and canonical v2 columns', () => {
  const template = workspaceIndexTemplate('Demo')
  assert.match(template, /<!-- workbench-repo-table: v2 -->/)
  assert.match(template, /\| Worktree \| 类型 \| 真实仓库 \| 分支 \| 契约 tag \| 目录 \|/)
  assert.match(template, /\| — \| — \| — \| — \| — \| — \|/)
  const parsed = parseWorkspaceIndex(template)
  assert.equal(parsed.tablePresent, true)
  assert.equal(parsed.tableVersion, 2)
  assert.deepEqual(parsed.warnings, [])
  assert.deepEqual(parsed.repos, [])
  assert.equal(template.includes(renderRepositoryTable([])), true)
})
