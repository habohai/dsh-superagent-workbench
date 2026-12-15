/**
 * Range 2: the shared requirements interview plus deterministic PRD/design
 * drafts and the range-2 initialization Context record.
 *
 * Drafts are assembled only from the recorded initialization range, the fixed
 * requirements interview (AGENTS.md slots), and the existing repositories and
 * documents. No language model writes the drafts, no extra questions are asked,
 * and every unknown item is explicitly marked 待补 (TBD). A file is created only
 * with exclusive creation; an existing PRD/design is never touched and is
 * reported skipped. Range-2 records go through the T05 shared writer so the
 * fixed statement/author convention and T03 authority stay in one place.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SLOT_KEYS, readSlots, singleLine } from './agents-md.js'
import type { SlotKey } from './agents-md.js'
import { currentRepoBranch } from './context-brief.js'
import type { ContextOperations } from './context-operations.js'
import type { ContextScopeEntry } from './context-record.js'
import { REQUIREMENT_SOURCE_PENDING } from './init-contract.js'
import { appendInitializationRecord, localDateString } from './initialization-record.js'
import { runRequirementsInterview } from './range1-interview.js'
import type { Range1Ask } from './range1-interview.js'
import { AGENTS_FILE, GLOSSARY_FILE, WORKSPACE_INDEX, inspectWorkspaceLayout } from './workspace-layout.js'

/** Workspace-relative path of the PRD draft. */
export const PRD_PATH = 'docs/prd.md'

/** Workspace-relative path of the design draft. */
export const DESIGN_PATH = 'docs/design.md'

/** Key documents a range-2 draft references. */
const KEY_DOCS = [
  AGENTS_FILE,
  WORKSPACE_INDEX,
  GLOSSARY_FILE,
  'docs/README.md',
  PRD_PATH,
  DESIGN_PATH,
] as const

const MAX_DOC_ENTRIES = 100

/** Whether one draft file was generated or left untouched because it existed. */
export type Range2DocStatus = 'generated' | 'skipped'

/** Outcome for one of the two range-2 draft targets. */
export interface Range2DocOutcome {
  path: string
  status: Range2DocStatus
}

/** Input for one range-2 execution. */
export interface Range2DocsInput {
  root: string
  title: string
  agent: Agent
  context: Pick<ContextOperations, 'append'>
  /** Requirement source from the persisted range-2 selection; never model-supplied. */
  requirementSource?: string
  /** The shared fixed requirements interview ask port. */
  ask: Range1Ask
  signal?: AbortSignal
  now?: Date
}

/** Result of one range-2 execution. */
export interface Range2DocsResult {
  /** True when the fixed question wait timed out or was skipped; no range-2 work was done. */
  pending: boolean
  asked: SlotKey[]
  filled: SlotKey[]
  skipped: SlotKey[]
  answered: SlotKey[]
  /** Whether the AGENTS.md entry file was created by this run. */
  created: boolean
  /** Requirement source actually written, when provided. */
  requirementSource?: string
  /** True when the requirement source is 待补 (TBD). */
  requirementSourcePending: boolean
  generatedDocs: string[]
  skippedDocs: string[]
  docs: Range2DocOutcome[]
  /** Generated/referenced files recorded as links. */
  links: string[]
  /** Appended initialization record id, when the range finished. */
  recordId?: string
  /** Path of the appended context record ledger, when the range finished. */
  recordPath?: string
}

interface Range2RepoFact {
  slot: string
  branch?: string
  listed: boolean
  isWorktree: boolean
}

interface Range2Facts {
  repos: Range2RepoFact[]
  existingDocs: string[]
  presentKeyDocs: string[]
  missingKeyDocs: string[]
  slots: Partial<Record<SlotKey, string>>
  pendingSlots: SlotKey[]
  missingLayout: string[]
}

const SLOT_LABELS: Readonly<Record<SlotKey, string>> = {
  'proto.link': '产品原型 / Prototype',
  'test.env.front': '前端测试环境 / Frontend test environment',
  'test.env.back': '后端测试环境 / Backend test environment',
  'test.env.creds': '账号来源 / Test account source',
  'repo.start': '启动命令 / Start command',
  conventions: '约定与禁忌 / Conventions and constraints',
}

const PENDING_LABEL = `${REQUIREMENT_SOURCE_PENDING} (TBD)`

function isCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === code
}

function normalizeSource(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const text = value.trim()
  if (text === '' || text === REQUIREMENT_SOURCE_PENDING || text === `(${REQUIREMENT_SOURCE_PENDING})`) {
    return undefined
  }
  return text
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch (error) {
    if (isCode(error, 'ENOENT')) return false
    throw error
  }
}

async function readTextIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (isCode(error, 'ENOENT')) return undefined
    throw error
  }
}

async function collectDocs(root: string): Promise<string[]> {
  const results: string[] = []
  async function walk(relativeDir: string): Promise<void> {
    let entries
    try {
      entries = await readdir(join(root, relativeDir), { withFileTypes: true })
    } catch (error) {
      if (isCode(error, 'ENOENT')) return
      throw error
    }
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (results.length >= MAX_DOC_ENTRIES) return
      const relative = `${relativeDir}/${entry.name}`
      if (entry.isDirectory()) await walk(relative)
      else if (entry.isFile()) results.push(relative)
    }
  }
  await walk('docs')
  return results
}

async function gatherFacts(root: string): Promise<Range2Facts> {
  const layout = await inspectWorkspaceLayout(root)
  const repos: Range2RepoFact[] = []
  for (const repo of layout.repos) {
    const current = repo.isWorktree ? await currentRepoBranch(repo.path) : undefined
    const branch = current ?? repo.branch
    repos.push({
      slot: repo.slot,
      ...(branch === undefined ? {} : { branch }),
      listed: repo.listed,
      isWorktree: repo.isWorktree,
    })
  }
  const existingDocs = await collectDocs(root)
  const presentKeyDocs: string[] = []
  const missingKeyDocs: string[] = []
  for (const candidate of KEY_DOCS) {
    if (await isFile(join(root, candidate))) presentKeyDocs.push(candidate)
    else missingKeyDocs.push(candidate)
  }
  const agents = await readTextIfExists(join(root, AGENTS_FILE))
  const slots: Partial<Record<SlotKey, string>> = {}
  const pendingSlots: SlotKey[] = []
  if (agents === undefined) {
    pendingSlots.push(...SLOT_KEYS)
  } else {
    const found = new Map(readSlots(agents).map(slot => [slot.key, slot]))
    for (const key of SLOT_KEYS) {
      const slot = found.get(key)
      const value = slot === undefined ? '' : singleLine(slot.value)
      if (slot !== undefined && !slot.todo && value !== '' && value !== REQUIREMENT_SOURCE_PENDING) {
        slots[key] = value
      } else {
        pendingSlots.push(key)
      }
    }
  }
  return {
    repos,
    existingDocs,
    presentKeyDocs,
    missingKeyDocs,
    slots,
    pendingSlots,
    missingLayout: layout.missing,
  }
}

function uniqueLines(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

function renderList(items: readonly string[], empty: string): string {
  return items.length === 0 ? empty : items.join(', ')
}

function renderSlotLines(facts: Range2Facts): string[] {
  return SLOT_KEYS.map(key => (
    `- ${SLOT_LABELS[key]}: ${facts.slots[key] ?? PENDING_LABEL}`
  ))
}

function renderRepos(facts: Range2Facts): string[] {
  if (facts.repos.length === 0) {
    return ['- 无仓库工作树 / none (docs-only Workspace); 代码范围待补 (TBD).']
  }
  return facts.repos.map(repo => (
    `- \`${repo.slot}\`: branch \`${repo.branch ?? 'unknown'}\`; `
    + `${repo.listed ? 'listed' : 'not listed'} in WORKSPACE.md; `
    + `${repo.isWorktree ? 'Git worktree' : 'not a Git worktree'}`
  ))
}

function renderCommonSections(
  facts: Range2Facts,
  source: string | undefined,
  generatedDocs: readonly string[],
): string[] {
  const existingPrd = facts.presentKeyDocs.includes(PRD_PATH)
    ? `${PRD_PATH} (referenced as-is; never overwritten)`
    : 'none yet (drafted or still 待补)'
  const existingDesign = facts.presentKeyDocs.includes(DESIGN_PATH)
    ? `${DESIGN_PATH} (referenced as-is; never overwritten)`
    : 'none yet (drafted or still 待补)'
  const otherDocs = facts.existingDocs.filter(doc => doc !== PRD_PATH && doc !== DESIGN_PATH)
  return [
    '## 需求来源 / Requirement source',
    '',
    source ?? PENDING_LABEL,
    '',
    '## 现有仓库 / Repositories',
    '',
    ...renderRepos(facts),
    '',
    '## 现有文档 / Existing documents',
    '',
    `- Existing PRD: ${existingPrd}`,
    `- Existing design: ${existingDesign}`,
    `- Key documents present at draft time: ${renderList(facts.presentKeyDocs, '(none)')}`,
    `- Key documents missing at draft time: ${renderList(facts.missingKeyDocs, '(none)')}`,
    `- Drafted by this range: ${renderList(generatedDocs, '(none)')}`,
    `- Other documents under docs/: ${renderList(otherDocs, '(none)')}`,
    '',
    '## 需求引导记录 / Fixed requirements interview',
    '',
    ...renderSlotLines(facts),
    '',
  ]
}

function renderUnknownItems(
  facts: Range2Facts,
  source: string | undefined,
  draftKind: 'prd' | 'design',
): string[] {
  const items: string[] = []
  if (source === undefined) {
    items.push(`[待补] 需求来源尚未填写 / Requirement source is ${PENDING_LABEL}.`)
  }
  for (const slot of facts.pendingSlots) {
    items.push(`[待补] AGENTS.md slot \`${slot}\` is not filled yet.`)
  }
  for (const missing of facts.missingLayout) {
    items.push(`[待补] Workspace layout item is missing: ${missing}.`)
  }
  if (draftKind === 'prd') {
    items.push('[待补] 目标用户、核心场景、需求范围、优先级与验收标准尚未由人确认。')
  } else {
    items.push('[待补] 架构、模块边界、数据模型、接口与测试方案尚未由人确认。')
  }
  return items
}

function renderDraftHeader(
  title: string,
  kindLabel: string,
  date: string,
  source: string | undefined,
): string[] {
  return [
    `# ${title} — ${kindLabel}`,
    '',
    '> 由 Superagent Workbench 范围 2 初始化起草。只使用范围表单、固定需求引导、现有仓库与现有文档；'
      + `未知项明确标为 \`${REQUIREMENT_SOURCE_PENDING}\` (TBD)，需由人确认。`,
    '',
    `- Date: ${date}`,
    '- Initialization range: 2 (Basic info + PRD/design draft)',
    `- Requirement source: ${source ?? REQUIREMENT_SOURCE_PENDING}`,
    `- Requirement source status: ${source === undefined ? PENDING_LABEL : 'provided by the range form'}`,
    '- Status: draft — 待补充 / TBD',
    '',
  ]
}

function renderPrd(
  title: string,
  date: string,
  source: string | undefined,
  facts: Range2Facts,
  generatedDocs: readonly string[],
): string {
  return [
    ...renderDraftHeader(title, 'PRD（初稿 / Draft）', date, source),
    ...renderCommonSections(facts, source, generatedDocs),
    '## 目标与范围 / Goals and scope',
    '',
    '- 待补 (TBD): 目标用户、核心场景、范围与优先级需要由人确认；本初稿不自行补充需求。',
    '',
    '## 验收标准 / Acceptance criteria',
    '',
    '- 待补 (TBD): 验收标准尚未由人确认。',
    '',
    '## 未知项 / TBD',
    '',
    ...renderUnknownItems(facts, source, 'prd').map(item => `- ${item}`),
    '',
  ].join('\n')
}

function renderDesign(
  title: string,
  date: string,
  source: string | undefined,
  facts: Range2Facts,
  generatedDocs: readonly string[],
): string {
  const constraints = facts.slots.conventions ?? PENDING_LABEL
  const startCommand = facts.slots['repo.start'] ?? PENDING_LABEL
  return [
    ...renderDraftHeader(title, 'Design（初稿 / Draft）', date, source),
    ...renderCommonSections(facts, source, generatedDocs),
    '## 设计状态 / Design status',
    '',
    '- 待补 (TBD): 架构、模块边界、数据模型、接口与测试策略尚未由人确认；本初稿不自行确定技术方案。',
    '',
    '## 约束与启动 / Constraints and startup',
    '',
    `- 约定与禁忌 / Conventions and constraints: ${constraints}`,
    `- 启动命令 / Start command: ${startCommand}`,
    '',
    '## 未知项 / TBD',
    '',
    ...renderUnknownItems(facts, source, 'design').map(item => `- ${item}`),
    '',
  ].join('\n')
}

async function writeDraftIfMissing(root: string, relativePath: string, content: string): Promise<Range2DocStatus> {
  const absolutePath = join(root, relativePath)
  await mkdir(dirname(absolutePath), { recursive: true })
  try {
    await writeFile(absolutePath, content, { encoding: 'utf8', flag: 'wx' })
    return 'generated'
  } catch (error) {
    if (isCode(error, 'EEXIST')) return 'skipped'
    throw error
  }
}

function recordIdFor(date: string): string {
  return `init-range2-${date.replace(/-/gu, '')}-${randomUUID().slice(0, 8)}`
}

/**
 * Run range 2: the shared fixed requirements interview, then draft missing
 * `docs/prd.md` and `docs/design.md` and append one range-2 initialization
 * Context record. Existing files are left untouched and reported skipped.
 * @param input - Workspace identity, requirement source, ask port, Context writer, and Agent.
 * @returns interview outcomes, generated/skipped docs, links, and record id.
 */
export async function runRange2Docs(input: Range2DocsInput): Promise<Range2DocsResult> {
  const source = normalizeSource(input.requirementSource)
  const interview = await runRequirementsInterview({
    root: input.root,
    title: input.title,
    agent: input.agent,
    context: input.context,
    ask: input.ask,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  })
  const base = {
    pending: interview.pending,
    asked: interview.asked,
    filled: interview.filled,
    skipped: interview.skipped,
    answered: interview.answered,
    created: interview.created,
    ...(source === undefined ? {} : { requirementSource: source }),
    requirementSourcePending: source === undefined,
    generatedDocs: [] as string[],
    skippedDocs: [] as string[],
    docs: [] as Range2DocOutcome[],
    links: [] as string[],
  }
  if (interview.pending) return base

  const now = input.now ?? new Date()
  const date = localDateString(now)
  const facts = await gatherFacts(input.root)
  const plannedGenerated = [PRD_PATH, DESIGN_PATH].filter(path => !facts.presentKeyDocs.includes(path))
  const prdStatus = await writeDraftIfMissing(
    input.root,
    PRD_PATH,
    renderPrd(input.title, date, source, facts, plannedGenerated),
  )
  const designStatus = await writeDraftIfMissing(
    input.root,
    DESIGN_PATH,
    renderDesign(input.title, date, source, facts, plannedGenerated),
  )
  const docs: Range2DocOutcome[] = [
    { path: PRD_PATH, status: prdStatus },
    { path: DESIGN_PATH, status: designStatus },
  ]
  const generatedDocs = docs.filter(doc => doc.status === 'generated').map(doc => doc.path)
  const skippedDocs = docs.filter(doc => doc.status === 'skipped').map(doc => doc.path)
  const links = uniqueLines([
    ...docs.map(doc => doc.path),
    ...facts.presentKeyDocs,
    ...facts.existingDocs,
  ])
  const scope: ContextScopeEntry[] = [
    ...links.map(value => ({ kind: 'doc' as const, value })),
    ...facts.repos.map(repo => ({ kind: 'repo' as const, value: repo.slot })),
  ]
  const outcomeText = [
    generatedDocs.length === 0 ? undefined : `generated ${generatedDocs.join(', ')}`,
    skippedDocs.length === 0 ? undefined : `left existing ${skippedDocs.join(', ')} untouched`,
  ].filter((part): part is string => part !== undefined).join('; ')
  const details = `Completed range 2: ${outcomeText}. Drafts use only the range form, the fixed `
    + `requirements interview, existing repositories, and existing documents; unknown items are `
    + `${REQUIREMENT_SOURCE_PENDING} (TBD).`
  const openQuestions: string[] = []
  if (source === undefined) {
    openQuestions.push(`Requirement source is ${REQUIREMENT_SOURCE_PENDING} (TBD).`)
  }
  for (const slot of facts.pendingSlots) {
    openQuestions.push(`AGENTS.md slot \`${slot}\` is still ${REQUIREMENT_SOURCE_PENDING} (TBD).`)
  }
  openQuestions.push(
    `Unknown requirement and design details in the drafts remain ${REQUIREMENT_SOURCE_PENDING} (TBD) until a human confirms them.`,
  )
  let appended
  try {
    appended = await appendInitializationRecord(input.context, {
      agent: input.agent,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      id: recordIdFor(date),
      date,
      range: 2,
      ...(source === undefined ? {} : { requirementSource: source }),
      scope,
      links,
      openQuestions,
      details,
    })
  } catch (error) {
    for (const path of generatedDocs) {
      await rm(join(input.root, path), { force: true }).catch(() => undefined)
    }
    throw error
  }
  return {
    ...base,
    generatedDocs,
    skippedDocs,
    docs,
    links,
    recordId: appended.record.id,
    recordPath: appended.ledgerPath,
  }
}
