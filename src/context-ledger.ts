/**
 * Serialized, atomic persistence of `docs/notes/context.md`.
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  contextLedgerPath,
  defaultLedgerHeader,
  normalizeContextRecordInput,
  renderContextRecordLines,
} from './context-record.js'
import type { ContextRecordInput, StoredContextRecord } from './context-record.js'
import { parseContextLedger, replaceContextRecordFields } from './context-ledger-format.js'
import type { ParsedContextLedger } from './context-ledger-format.js'

/** Result of appending one context record. */
export interface ContextLedgerAppendResult {
  ledgerPath: string
  record: StoredContextRecord
  supersededIds: string[]
}

function appendBlock(content: string, blockLines: readonly string[], eol: string): string {
  const block = `${blockLines.join(eol)}${eol}`
  if (content === '') {
    return `${defaultLedgerHeader().join(eol)}${eol}${block}`
  }
  let prefix = content
  if (!prefix.endsWith('\n') && !prefix.endsWith('\r')) prefix += eol
  if (!prefix.endsWith(`${eol}${eol}`)) prefix += eol
  return `${prefix}${block}`
}

/**
 * One ledger writer per plugin instance. Appends to the same ledger path are
 * serialized so concurrent tool calls cannot lose each other's updates.
 */
export class ContextLedger {
  private readonly tails = new Map<string, Promise<void>>()

  /**
   * Append one record and persist atomically.
   * @param workspaceRoot - canonical Workspace root.
   * @param input - validated record fields.
   * @returns ledger path and the appended record.
   */
  append(workspaceRoot: string, input: ContextRecordInput): Promise<ContextLedgerAppendResult> {
    const ledgerPath = contextLedgerPath(workspaceRoot)
    const task = async (): Promise<ContextLedgerAppendResult> => {
      const record = normalizeContextRecordInput(input)
      let existing = ''
      try {
        existing = await readFile(ledgerPath, 'utf8')
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
      }
      const parsed: ParsedContextLedger = existing === ''
        ? { content: '', lines: [], eol: '\n', records: [], byId: new Map() }
        : parseContextLedger(existing)
      if (parsed.byId.has(record.id)) {
        throw new Error(`Context record id ${JSON.stringify(record.id)} already exists in the ledger.`)
      }
      for (const supersededId of record.supersedes) {
        const target = parsed.byId.get(supersededId)
        if (target === undefined) {
          throw new Error(
            `Context record ${JSON.stringify(supersededId)} referenced by supersedes does not exist in the ledger.`,
          )
        }
        if (target.record.status === 'superseded' || target.record.supersededBy !== undefined) {
          const by = target.record.supersededBy === undefined
            ? 'another record'
            : JSON.stringify(target.record.supersededBy)
          throw new Error(
            `Context record ${JSON.stringify(supersededId)} is already superseded by ${by} and cannot be superseded again.`,
          )
        }
        // Product decision (T04): an agent-inferred record may not remove a
        // confirmed decision from authority. Only a human-confirmed record may
        // supersede a confirmed record, so inferred pending questions can never
        // displace human-confirmed decisions in the brief or ledger authority.
        if (record.origin === 'agent-inferred' && target.record.status === 'confirmed') {
          throw new Error(
            `Context record ${JSON.stringify(supersededId)} is confirmed and cannot be superseded by agent-inferred record ${JSON.stringify(record.id)}; only a human-confirmed record may supersede a confirmed decision.`,
          )
        }
      }
      let updated = existing
      for (const supersededId of record.supersedes) {
        const current = parseContextLedger(updated)
        updated = replaceContextRecordFields(current, supersededId, {
          status: 'superseded',
          supersededBy: record.id,
        })
      }
      const blockLines = renderContextRecordLines(record)
      const content = appendBlock(updated, blockLines, parsed.eol)
      await this.writeAtomic(ledgerPath, content)
      return { ledgerPath, record, supersededIds: [...record.supersedes] }
    }
    return this.enqueue(ledgerPath, task)
  }

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const result = previous.then(task, task)
    const settled = result.then(() => undefined, () => undefined)
    this.tails.set(key, settled)
    void settled.then(() => {
      if (this.tails.get(key) === settled) this.tails.delete(key)
    })
    return result
  }

  private async writeAtomic(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    try {
      await writeFile(temporary, content, 'utf8')
      await rename(temporary, path)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }
}
