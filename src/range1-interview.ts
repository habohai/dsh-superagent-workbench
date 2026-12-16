/**
 * Range 1: the fixed basic-info interview and `AGENTS.md` fill.
 *
 * The plugin owns the questions. Only slots that are still fillable are asked;
 * answers land only in fillable slots, the file is re-read right before the
 * write, and a timeout writes no answer and installs no listener for a late
 * reply. A completed interview appends the shared range-1 initialization
 * Context record. PRD, design, and current-state notes are never touched here.
 */

import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions'
import { fillSlots, isSlotFillable, readSlots, singleLine } from './agents-md.js'
import type { SlotAnswers, SlotKey } from './agents-md.js'
import { ensureAgentsFile } from './agents-md.js'
import type { ContextOperations } from './context-operations.js'
import { appendInitializationRecord, localDateString } from './initialization-record.js'
import { detectStartCommands } from './start-command-probe.js'
import { AGENTS_FILE } from './workspace-layout.js'

/** Ask the fixed interview questions through the official user-questions seam. */
export type Range1Ask = (
  questions: AskUserQuestionItem[],
  signal?: AbortSignal,
) => Promise<AskUserQuestionAnswer | undefined>

/** Input for one range-1 execution. */
export interface Range1InterviewInput {
  root: string
  title: string
  agent: Agent
  context: Pick<ContextOperations, 'append'>
  ask: Range1Ask
  signal?: AbortSignal
  now?: Date
}

/** Result of the shared fixed requirements interview (`AGENTS.md` completion). */
export interface RequirementsInterviewResult {
  /** True when the fixed question wait timed out or was skipped; nothing was written. */
  pending: boolean
  /** Fillable slots put to the human. */
  asked: SlotKey[]
  /** Slots whose answer was written in this run. */
  filled: SlotKey[]
  /** Asked slots the human skipped or left empty. */
  skipped: SlotKey[]
  /** Slots that carried a written value and were therefore not asked. */
  answered: SlotKey[]
  /** Whether the entry file was created by this run. */
  created: boolean
}

/** Result of one range-1 execution. */
export interface Range1InterviewResult extends RequirementsInterviewResult {
  /** Appended initialization record id, when the range finished. */
  recordId?: string
  /** Path of the appended context record ledger, when the range finished. */
  recordPath?: string
}

interface QuestionSpec {
  question: string
  header?: string
  detail?: string
}

const QUESTIONS: Record<SlotKey, QuestionSpec> = {
  'proto.link': {
    question: '产品原型在哪？',
    header: '产品原型',
    detail: '链接或文件路径都行；没有就跳过。',
  },
  'test.env.front': {
    question: '测试环境的前端地址是什么？',
    header: '测试环境',
    detail: '写可访问的地址；没有就跳过。',
  },
  'test.env.back': {
    question: '测试环境的后端地址是什么？',
    header: '测试环境',
    detail: '写可访问的地址；没有就跳过。',
  },
  'test.env.creds': {
    question: '测试账号从哪里取？',
    header: '测试环境',
    detail: '写账号来源（密码库条目、共用账号说明等），不要贴明文密码。',
  },
  conventions: {
    question: '这个需求有哪些约定和禁忌？',
    header: '约定与禁忌',
    detail: '例如不能直接提交到 main、必须走哪个网关；没有就跳过。',
  },
  'repo.start': {
    question: '用什么命令把服务跑起来？',
    header: '怎么启动',
    detail: '已探测到候选命令，选一个，或另填自己的命令。',
  },
}

function questionFor(key: SlotKey, candidates: string[]): AskUserQuestionItem {
  const spec = QUESTIONS[key]
  if (key === 'repo.start' && candidates.length > 0) {
    return {
      id: key,
      question: spec.question,
      ...(spec.header === undefined ? {} : { header: spec.header }),
      ...(spec.detail === undefined ? {} : { detail: spec.detail }),
      options: candidates.map(label => ({ label })),
    }
  }
  if (key === 'repo.start') {
    return {
      id: key,
      question: spec.question,
      ...(spec.header === undefined ? {} : { header: spec.header }),
      detail: '没有探测到候选；直接写启动命令，或跳过。',
    }
  }
  return {
    id: key,
    question: spec.question,
    ...(spec.header === undefined ? {} : { header: spec.header }),
    ...(spec.detail === undefined ? {} : { detail: spec.detail }),
  }
}

function answerValue(answer: { selected: string[], custom?: string }): string {
  const custom = answer.custom?.trim() ?? ''
  const raw = custom !== ''
    ? custom
    : answer.selected.map(label => label.trim()).filter(label => label !== '').join(' / ')
  return singleLine(raw)
}

function recordIdFor(date: string): string {
  return `init-range1-${date.replace(/-/gu, '')}-${randomUUID().slice(0, 8)}`
}

function hasCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === code
}

/**
 * Run the fixed requirements interview shared by ranges 1 and 2 and fill only
 * fillable `AGENTS.md` slots. It does not append an initialization record; the
 * calling range owns the single record that describes the completed range.
 * @param input - Workspace identity, fixed ask port, Context writer, and Agent.
 * @returns which slots were asked, filled, skipped, or already answered.
 */
export async function runRequirementsInterview(input: Range1InterviewInput): Promise<RequirementsInterviewResult> {
  const agentsPath = join(input.root, AGENTS_FILE)
  const created = await ensureAgentsFile(input.root, input.title)
  let content = await readFile(agentsPath, 'utf8')
  const slots = readSlots(content)
  const asked = slots.filter(slot => isSlotFillable(slot)).map(slot => slot.key)
  const answered = slots.filter(slot => !isSlotFillable(slot)).map(slot => slot.key)
  const filled: SlotKey[] = []
  const skipped: SlotKey[] = []

  if (asked.length > 0) {
    const candidates = asked.includes('repo.start') ? await detectStartCommands(input.root) : []
    const answer = await input.ask(asked.map(key => questionFor(key, candidates)), input.signal)
    if (answer === undefined) {
      return { pending: true, asked, filled, skipped, answered, created }
    }
    const answers: SlotAnswers = {}
    for (const key of asked) {
      const item = answer.answers.find(candidate => candidate.id === key)
      const value = item === undefined ? '' : answerValue(item)
      if (value === '') skipped.push(key)
      else answers[key] = value
    }
    // The human edits this file by hand, and the wait can last ten minutes:
    // fill the content on disk now, not the snapshot taken before asking.
    let current: string | undefined
    try {
      current = await readFile(agentsPath, 'utf8')
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error
      current = undefined
    }
    if (current !== undefined) {
      const next = fillSlots(current, answers)
      if (next !== current) await writeFile(agentsPath, next, 'utf8')
      const written = new Map(readSlots(next).map(slot => [slot.key, slot.value]))
      for (const key of asked) {
        const value = answers[key]
        if (value !== undefined && written.get(key) === value) filled.push(key)
      }
    }
  }

  return { pending: false, asked, filled, skipped, answered, created }
}

/**
 * Run the fixed range-1 interview and fill only fillable `AGENTS.md` slots,
 * then append the range-1 initialization Context record.
 * @param input - Workspace identity, fixed ask port, Context writer, and Agent.
 * @returns which slots were asked, filled, skipped, or already answered.
 */
export async function runRange1Interview(input: Range1InterviewInput): Promise<Range1InterviewResult> {
  const outcome = await runRequirementsInterview(input)
  if (outcome.pending) return outcome
  const now = input.now ?? new Date()
  const date = localDateString(now)
  const details = outcome.filled.length === 0
    ? 'Completed range 1: no AGENTS.md slot was filled.'
    : `Completed range 1: AGENTS.md slots filled: ${outcome.filled.join(', ')}.`
  const appended = await appendInitializationRecord(input.context, {
    agent: input.agent,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    id: recordIdFor(date),
    date,
    range: 1,
    scope: [{ kind: 'doc', value: AGENTS_FILE }],
    links: [AGENTS_FILE],
    details,
  })
  return {
    ...outcome,
    recordId: appended.record.id,
    recordPath: appended.ledgerPath,
  }
}
