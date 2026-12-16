/**
 * The fixed `AGENTS.md` requirement slots.
 *
 * A slot has a `<!-- wb:key -->` marker and its value on the same line. Only an
 * empty slot or one still carrying `<!-- TODO -->` may be filled; a written
 * value is the human's, and a deleted marker means that section is taken over.
 */

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AGENTS_FILE, agentsTemplate } from './workspace-layout.js'

/** Every answerable slot, in template order. */
export const SLOT_KEYS = [
  'proto.link',
  'test.env.front',
  'test.env.back',
  'test.env.creds',
  'repo.start',
  'conventions',
] as const

/** One answerable slot key. */
export type SlotKey = typeof SLOT_KEYS[number]

/** Answers to write, keyed by slot. */
export type SlotAnswers = Partial<Record<SlotKey, string>>

/** Current state of one slot found in a file. */
export interface SlotState {
  key: SlotKey
  /** Value written after the marker; empty when nothing has been filled. */
  value: string
  /** Whether the placeholder is still present, meaning "safe to fill". */
  todo: boolean
}

/** Placeholder that keeps a slot visibly unanswered. */
const TODO = '<!-- TODO -->'

/** A `<!-- wb:key -->` marker on one line. */
const MARKER = /<!--\s*wb:([a-z0-9.-]+)\s*-->/u

/**
 * Collapse an answer onto the single line that holds its slot.
 * @param value - raw answer, possibly multi-line.
 * @returns one trimmed line; empty when nothing was answered.
 */
export function singleLine(value: string | undefined): string {
  if (value === undefined) return ''
  return value
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .join(' ')
}

/**
 * Whether a slot still wants an answer, which is also whether filling may
 * replace it: an empty slot and one carrying `<!-- TODO -->` are open.
 * @param slot - current state of one slot.
 * @returns whether the slot is open.
 */
export function isSlotFillable(slot: SlotState): boolean {
  return slot.value === '' || slot.todo
}

function slotStateOf(key: SlotKey, rest: string): SlotState {
  return {
    key,
    value: rest.replace(TODO, '').trim(),
    todo: rest.includes(TODO),
  }
}

/**
 * Read every slot the document currently carries.
 *
 * A key with no marker is absent rather than empty: the human deleted it.
 * @param content - whole document.
 * @returns slots in template order.
 */
export function readSlots(content: string): SlotState[] {
  const found = new Map<SlotKey, SlotState>()
  for (const line of content.split('\n')) {
    const match = MARKER.exec(line)
    if (match === null) continue
    const key = SLOT_KEYS.find(candidate => candidate === match[1])
    if (key === undefined) continue
    const end = (match.index ?? 0) + match[0].length
    found.set(key, slotStateOf(key, line.slice(end)))
  }
  return SLOT_KEYS
    .filter(key => found.has(key))
    .map(key => found.get(key) as SlotState)
}

/**
 * Write one answer into its slot.
 * @param content - whole document.
 * @param key - slot to write.
 * @param answer - already collapsed to one line.
 * @returns the document, unchanged when the slot is missing or already answered.
 */
function fillOne(content: string, key: SlotKey, answer: string): string {
  const escaped = key.replace(/\./gu, '\\.')
  const match = new RegExp(`<!--\\s*wb:${escaped}\\s*-->`, 'u').exec(content)
  if (match === null) return content
  const markerEnd = (match.index ?? 0) + match[0].length
  const lineEnd = content.indexOf('\n', markerEnd)
  const rest = content.slice(markerEnd, lineEnd === -1 ? content.length : lineEnd)
  if (!isSlotFillable(slotStateOf(key, rest))) return content
  const tail = lineEnd === -1 ? '' : content.slice(lineEnd)
  return `${content.slice(0, markerEnd)} ${answer}${tail}`
}

/**
 * Fill the slots the given answers cover.
 *
 * Idempotent: filling the same answers twice changes nothing the second time.
 * @param content - whole document.
 * @param answers - values keyed by slot; empty values are skipped.
 * @returns the updated document.
 */
export function fillSlots(content: string, answers: SlotAnswers): string {
  let next = content
  for (const key of SLOT_KEYS) {
    const answer = singleLine(answers[key])
    if (answer === '') continue
    next = fillOne(next, key, answer)
  }
  return next
}

/**
 * Create the entry file only when it is missing; an existing file is never
 * rebuilt or overwritten.
 * @param root - Workspace root.
 * @param title - display title for a newly created template.
 * @returns whether a new template was written.
 */
export async function ensureAgentsFile(root: string, title: string): Promise<boolean> {
  try {
    await writeFile(join(root, AGENTS_FILE), agentsTemplate(title), { encoding: 'utf8', flag: 'wx' })
    return true
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') return false
    throw error
  }
}
