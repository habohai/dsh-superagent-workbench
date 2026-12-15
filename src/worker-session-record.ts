/**
 * Recovery of the authoritative Worker dispatch input and Report from the
 * Worker Session log.
 *
 * The Task Packet is not persisted as a file: the Worker Session log holds the
 * actual packet markdown T12 dispatched, and the Worker submits its structured
 * Report through `structured_output`. Integration reads both from this log
 * instead of inventing resources from the ticket or the current worktree
 * layout. T11 owns the packet markdown format; T12 owns the Report rules.
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionLogSnapshot } from '@deepseek-ai/dsh-session-query'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent'
import { parseTaskPacketMarkdown } from './task-packet-operations.js'
import type { ParsedTaskPacket } from './task-packet-operations.js'
import { validateWorkerReport } from './worker-report.js'
import type { WorkerReport } from './worker-report.js'

/** Stable failure codes for Worker Session log recovery. */
export type WorkerSessionRecordErrorCode =
  | 'worker-session-missing'
  | 'worker-session-not-subagent'
  | 'task-packet-missing'
  | 'task-packet-ambiguous'
  | 'task-packet-task-mismatch'
  | 'worker-report-missing'
  | 'worker-report-invalid'

/** Typed failure carrying a stable code for integration callers. */
export class WorkerSessionRecordError extends Error {
  /**
   * @param code - stable machine code.
   * @param message - human-readable reason.
   * @param details - optional structured facts.
   */
  constructor(
    readonly code: WorkerSessionRecordErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'WorkerSessionRecordError'
  }
}

/** Task Packet resources and structured Report recovered from one Worker log. */
export interface WorkerSessionEvidence {
  workerId: string
  packet: ParsedTaskPacket
  report: WorkerReport
  packetMarkdown: string
}

function messageTexts(content: readonly ContentBlock[]): string[] {
  const texts: string[] = []
  for (const block of content) {
    if (block.type === 'text') texts.push(block.text)
  }
  return texts
}

function collectPacketTexts(snapshot: SessionLogSnapshot): string[] {
  const found = new Set<string>()
  const push = (content: readonly ContentBlock[]): void => {
    for (const text of messageTexts(content)) {
      const at = text.indexOf('# Task Packet ')
      if (at !== -1) found.add(text.slice(at))
    }
  }
  for (const event of snapshot.events) {
    if (event.type === 'user/message') {
      push(event.data.content)
      continue
    }
    if (event.type === 'agent/inbox/spliced') {
      for (const message of event.data.inserted) push(message.content)
    }
  }
  return [...found]
}

interface StructuredCall {
  callId: string
  arguments: string
}

function collectStructuredCalls(events: readonly SessionEvent[]): {
  calls: StructuredCall[]
  results: Map<string, boolean>
} {
  const calls: StructuredCall[] = []
  const results = new Map<string, boolean>()
  for (const event of events) {
    if (event.type === 'tool/call' && event.data.name === 'structured_output') {
      calls.push({
        callId: String(event.data.callId),
        arguments: event.data.arguments,
      })
      continue
    }
    if (event.type === 'tool/result') {
      results.set(String(event.data.message.toolCallId), event.data.message.isError !== true)
    }
  }
  return { calls, results }
}

/**
 * Recover the Task Packet and structured Report from one Worker Session log.
 * @param query - official Host session-query service.
 * @param workerId - Worker Session id recorded by the Task ticket.
 * @param expectedTaskId - feature-qualified Task id that the packet must name.
 * @returns recovered packet resources and the validated structured Report.
 */
export async function readWorkerSessionEvidence(
  query: { readSession(sessionId: string): Promise<SessionLogSnapshot> },
  workerId: string,
  expectedTaskId: string,
): Promise<WorkerSessionEvidence> {
  let snapshot: SessionLogSnapshot
  try {
    snapshot = await query.readSession(workerId)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new WorkerSessionRecordError(
      'worker-session-missing',
      `Worker Session ${JSON.stringify(workerId)} recorded by the Task ticket cannot be read: ${reason}`,
      { workerId },
    )
  }
  if (snapshot.session.origin !== 'subagent') {
    throw new WorkerSessionRecordError(
      'worker-session-not-subagent',
      `Session ${JSON.stringify(workerId)} recorded as the Worker is not a Worker (subagent-origin) Session.`,
      { workerId, origin: snapshot.session.origin },
    )
  }
  const packetTexts = collectPacketTexts(snapshot)
  if (packetTexts.length === 0) {
    throw new WorkerSessionRecordError(
      'task-packet-missing',
      `Worker Session ${JSON.stringify(workerId)} has no Task Packet in its log; integration cannot invent the assigned resources.`,
      { workerId },
    )
  }
  if (packetTexts.length > 1) {
    throw new WorkerSessionRecordError(
      'task-packet-ambiguous',
      `Worker Session ${JSON.stringify(workerId)} contains ${packetTexts.length} distinct Task Packets; refusing to pick one.`,
      { workerId },
    )
  }
  const packetMarkdown = packetTexts[0] ?? ''
  const packet = parseTaskPacketMarkdown(packetMarkdown)
  if (packet.taskId !== expectedTaskId) {
    throw new WorkerSessionRecordError(
      'task-packet-task-mismatch',
      `Worker Session ${JSON.stringify(workerId)} was dispatched for Task ${packet.taskId}, not ${expectedTaskId}.`,
      { workerId, packetTaskId: packet.taskId, expectedTaskId },
    )
  }
  const { calls, results } = collectStructuredCalls(snapshot.events)
  let lastSuccessful: StructuredCall | undefined
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index]
    if (call === undefined) continue
    if (results.get(call.callId) !== true) continue
    lastSuccessful = call
    break
  }
  if (lastSuccessful === undefined) {
    throw new WorkerSessionRecordError(
      'worker-report-missing',
      `Worker Session ${JSON.stringify(workerId)} has no accepted structured_output Report.`,
      { workerId },
    )
  }
  let structured: unknown
  try {
    structured = JSON.parse(lastSuccessful.arguments)
  } catch {
    throw new WorkerSessionRecordError(
      'worker-report-invalid',
      `Worker Session ${JSON.stringify(workerId)} structured_output arguments are not valid JSON.`,
      { workerId },
    )
  }
  const validation = validateWorkerReport(structured)
  if (!validation.ok) {
    throw new WorkerSessionRecordError(
      'worker-report-invalid',
      `Worker Session ${JSON.stringify(workerId)} structured Report is invalid: ${validation.reason}`,
      { workerId },
    )
  }
  return {
    workerId,
    packet,
    report: validation.report,
    packetMarkdown,
  }
}
