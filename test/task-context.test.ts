import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  assertTaskContextFiles,
  materializeTaskContext,
  missingTaskContextFiles,
  parseRepositoryContractTable,
  renderSpecExcerpt,
  taskContextDirectoryPath,
  taskContextFilePaths,
} from '../src/task-context.js'
import { parseTaskPacketMarkdown } from '../src/task-packet-operations.js'
import { RepositoryTableError } from '../src/repository-table.js'

function widgetTicket(): string {
  return [
    '# 01: Build header widget',
    '',
    '**What to build:** Build the header widget with a blue theme.',
    '',
    '- [ ] The header renders the widget.',
    '- [ ] The widget test passes.',
    '',
    '**Blocked by:** None',
    '',
    '**Status:** ready-for-agent',
    '',
  ].join('\n')
}

function widgetSpec(): string {
  return [
    '# Demo feature spec',
    '',
    '## Header widget',
    '',
    'The header widget is blue and lives above the page.',
    '',
    '## Billing',
    '',
    'Billing invoices are emailed monthly and are unrelated to the widget.',
    '',
  ].join('\n')
}

test('the spec excerpt keeps the relevant paragraph and omits unrelated and ubiquitous text', () => {
  const excerpt = renderSpecExcerpt({
    taskId: 'demo/01',
    ticketContent: widgetTicket(),
    specContent: widgetSpec(),
    specPath: '/workspace/.scratch/demo/spec.md',
  })
  assert.match(excerpt, /The header widget is blue and lives above the page\./)
  assert.match(excerpt, /## Header widget/)
  assert.equal(excerpt.includes('Billing invoices are emailed monthly'), false)
  assert.match(excerpt, /deterministic keyword overlap/i)
  assert.match(excerpt, /\/workspace\/\.scratch\/demo\/spec\.md/)
})

test('the spec excerpt is deterministic, a missing spec is an explicit placeholder, and no match is explained', () => {
  const first = renderSpecExcerpt({
    taskId: 'demo/01',
    ticketContent: widgetTicket(),
    specContent: widgetSpec(),
    specPath: '/spec.md',
  })
  const second = renderSpecExcerpt({
    taskId: 'demo/01',
    ticketContent: widgetTicket(),
    specContent: widgetSpec(),
    specPath: '/spec.md',
  })
  assert.equal(first, second)

  const missing = renderSpecExcerpt({ taskId: 'demo/01', ticketContent: widgetTicket(), specPath: '/none/spec.md' })
  assert.match(missing, /No feature spec is available/)
  assert.match(missing, /\/none\/spec\.md/)
  assert.match(missing, /placeholder/i)

  const unmatched = renderSpecExcerpt({
    taskId: 'demo/01',
    ticketContent: widgetTicket(),
    specContent: '# Notes\n\nMaritime logistics and tide tables.\n',
    specPath: '/spec.md',
  })
  assert.match(unmatched, /No spec paragraph matched/)
  assert.match(unmatched, /\/spec\.md/)
})

test('the repository table contract column is parsed with an explicit empty-cell distinction', () => {
  const legacy = [
    '## 仓库工作树',
    '',
    '| Worktree | 真实仓库 | 分支 | 目录 |',
    '| --- | --- | --- | --- |',
    '| `repo-a` | `.git/repo-a` | `dev` | `repo-a` |',
    '',
  ].join('\n')
  const legacyParsed = parseRepositoryContractTable(legacy)
  assert.equal(legacyParsed.hasContractColumn, false)
  assert.equal(legacyParsed.hasTypeColumn, false)
  assert.deepEqual(legacyParsed.rows, [{ repo: 'repo-a', type: 'dev', branch: 'dev' }])

  const extended = [
    '## 仓库工作树',
    '',
    '<!-- workbench-repo-table: v2 -->',
    '| Worktree | 类型 | 真实仓库 | 分支 | 契约 tag | 目录 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| `repo-a` | dev | `.git/repo-a` | `dev` | `v1.3.0` | `repo-a` |',
    '| `repo-b` | contract | `.git/repo-b` | `dev` | - | `repo-b` |',
    '',
  ].join('\n')
  const extendedParsed = parseRepositoryContractTable(extended)
  assert.equal(extendedParsed.hasContractColumn, true)
  assert.equal(extendedParsed.hasTypeColumn, true)
  assert.deepEqual(extendedParsed.rows, [
    { repo: 'repo-a', type: 'dev', branch: 'dev', contract: 'v1.3.0' },
    { repo: 'repo-b', type: 'contract', branch: 'dev' },
  ])

  // A contract column without a type column still defaults every row to dev.
  const oldWithContract = [
    '| Worktree | 真实仓库 | 分支 | 目录 | 契约 tag |',
    '| --- | --- | --- | --- | --- |',
    '| `repo-a` | `.git/repo-a` | `feat/x` | `repo-a` | `v2.0.0` |',
    '| `repo-b` | `.git/repo-b` | `dev` | `repo-b` | - |',
    '',
  ].join('\n')
  const oldWithContractParsed = parseRepositoryContractTable(oldWithContract)
  assert.equal(oldWithContractParsed.hasTypeColumn, false)
  assert.deepEqual(oldWithContractParsed.rows, [
    { repo: 'repo-a', type: 'dev', branch: 'feat/x', contract: 'v2.0.0' },
    { repo: 'repo-b', type: 'dev', branch: 'dev' },
  ])

  // Recognized kinds are kept and a blank type cell is dev; an invalid non-empty kind is a clear error.
  const kinds = [
    '<!-- workbench-repo-table: v2 -->',
    '| Worktree | 类型 | 真实仓库 | 分支 | 契约 tag | 目录 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| `a` | contract | `.git/a` | `dev` | `v1.0.0` | `a` |',
    '| `b` | reference | `.git/b` | `main` | - | `b` |',
    '| `c` |  | `.git/c` | `dev` | - | `c` |',
    '',
  ].join('\n')
  assert.deepEqual(parseRepositoryContractTable(kinds).rows, [
    { repo: 'a', type: 'contract', branch: 'dev', contract: 'v1.0.0' },
    { repo: 'b', type: 'reference', branch: 'main' },
    { repo: 'c', type: 'dev', branch: 'dev' },
  ])
  const invalidType = [
    '| Worktree | 类型 | 真实仓库 | 分支 | 契约 tag | 目录 |',
    '| --- | --- | --- | --- | --- | --- |',
    '| `d` | unknown-kind | `.git/d` | `dev` | - | `d` |',
    '',
  ].join('\n')
  assert.throws(
    () => parseRepositoryContractTable(invalidType),
    (error: unknown) => error instanceof RepositoryTableError
      && error.code === 'invalid-repository-type'
      && /invalid type "unknown-kind"/.test(error.message),
  )
})

test('materializing the context subset is complete, idempotent, and remembers missing references', async () => {
  const root = await mkdtemp(join(tmpdir(), 'task-context-unit-'))
  try {
    await mkdir(join(root, '.scratch', 'demo'), { recursive: true })
    await writeFile(join(root, '.scratch', 'demo', 'spec.md'), widgetSpec(), 'utf8')
    await writeFile(join(root, 'WORKSPACE.md'), [
      '# Demo',
      '',
      '## 仓库工作树',
      '',
      '| Worktree | 真实仓库 | 分支 | 目录 | 契约 tag |',
      '| --- | --- | --- | --- | --- |',
      '| `repo-a` | `.git/repo-a` | `dev` | `repo-a` | `v1.3.0` |',
      '',
    ].join('\n'), 'utf8')

    const files = taskContextFilePaths(root, 'demo', '01')
    assert.equal(files.directory, taskContextDirectoryPath(root, 'demo', '01'))
    assert.equal(files.directory, join(root, '.scratch', 'demo', 'context', '01'))

    const input = {
      workspaceRoot: root,
      feature: 'demo',
      taskId: 'demo/01',
      ticketNumber: '01',
      ticketContent: widgetTicket(),
      facts: [{
        id: 'ctx-header-widget',
        text: 'The header widget is blue.',
        status: 'confirmed',
        origin: 'human-confirmed',
        date: '2026-12-15',
        author: 'user',
      }],
      repos: ['repo-a'],
    }
    const written = await materializeTaskContext(input)
    assert.deepEqual(written, files)
    assert.deepEqual((await readdir(files.directory)).sort(), [
      'contracts.md', 'facts.md', 'spec.excerpt.md', 'ticket.md',
    ])
    assert.equal(await readFile(files.ticket, 'utf8'), widgetTicket())
    assert.match(await readFile(files.facts, 'utf8'), /ctx-header-widget/)
    assert.match(await readFile(files.facts, 'utf8'), /The header widget is blue\./)
    assert.match(await readFile(files.contracts, 'utf8'), /v1\.3\.0/)
    assert.match(await readFile(files.specExcerpt, 'utf8'), /The header widget is blue/)

    const first = await Promise.all(
      [files.ticket, files.specExcerpt, files.facts, files.contracts].map(path => readFile(path, 'utf8')),
    )
    await materializeTaskContext(input)
    const second = await Promise.all(
      [files.ticket, files.specExcerpt, files.facts, files.contracts].map(path => readFile(path, 'utf8')),
    )
    assert.deepEqual(second, first, 'a repeated run replaces the same content without appending')
    assert.equal(second[2]?.split('ctx-header-widget').length, 2, 'the cited record appears exactly once')

    await rm(files.facts)
    assert.deepEqual(await missingTaskContextFiles(files), [files.facts])
    await assert.rejects(
      () => assertTaskContextFiles(files),
      /Task Packet context reference is missing/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('contracts.md carries an explicit placeholder without a contract column or cited tag', async () => {
  const root = await mkdtemp(join(tmpdir(), 'task-context-placeholder-'))
  try {
    await mkdir(join(root, '.scratch', 'demo'), { recursive: true })
    await writeFile(join(root, 'WORKSPACE.md'), [
      '# Demo',
      '',
      '## 仓库工作树',
      '',
      '| Worktree | 真实仓库 | 分支 | 目录 |',
      '| --- | --- | --- | --- |',
      '| `repo-a` | `.git/repo-a` | `dev` | `repo-a` |',
      '',
    ].join('\n'), 'utf8')
    const files = await materializeTaskContext({
      workspaceRoot: root,
      feature: 'demo',
      taskId: 'demo/01',
      ticketNumber: '01',
      ticketContent: widgetTicket(),
      facts: [],
      repos: ['repo-a'],
    })
    const contracts = await readFile(files.contracts, 'utf8')
    assert.match(contracts, /contract/i)
    assert.match(contracts, /placeholder/i)
    assert.match(await readFile(files.facts, 'utf8'), /No confirmed human-origin Context record is cited/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('recovered Task Packet markdown parses the optional context references and stays compatible with old packets', () => {
  const contextLines = [
    '- Context directory: /ctx/01',
    '- Ticket file: /ctx/01/ticket.md',
    '- Spec excerpt file: /ctx/01/spec.excerpt.md',
    '- Facts file: /ctx/01/facts.md',
    '- Contracts file: /ctx/01/contracts.md',
  ]
  const markdown = [
    '# Task Packet demo/01 — Build widget',
    '',
    '## Assigned resources',
    '- Mode: read-only Task',
    '- Working directory: /ws',
    ...contextLines,
    '- Repositories: (none assigned)',
    '',
    '## Confirmed facts',
    '- Facts file: /ctx/01/facts.md',
    '- Cited records: (none cited)',
    '',
  ].join('\n')
  const parsed = parseTaskPacketMarkdown(markdown)
  assert.deepEqual(parsed.resources.context, {
    directory: '/ctx/01',
    ticket: '/ctx/01/ticket.md',
    specExcerpt: '/ctx/01/spec.excerpt.md',
    facts: '/ctx/01/facts.md',
    contracts: '/ctx/01/contracts.md',
  })

  const legacy = markdown.split('\n').filter(line => !contextLines.includes(line)).join('\n')
  const legacyParsed = parseTaskPacketMarkdown(legacy)
  assert.equal(legacyParsed.readOnly, true)
  assert.equal(legacyParsed.resources.context, undefined)
})
