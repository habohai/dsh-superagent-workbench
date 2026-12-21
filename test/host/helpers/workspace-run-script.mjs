/**
 * Scripted main/Worker fixtures for the real-Host `/workspace-run` tests.
 * The scripted LLM calls are deterministic, while Tasks, Worktrees, git
 * branches, integrations and Context records are all real plugin/Host work.
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { runGit } from './workspace-fixture.mjs'

export const RUN_TOOL = 'superagent_run'

export async function* emitText(text) {
  yield { type: 'block-start', index: 0, blockType: 'text' }
  yield { type: 'text-delta', index: 0, text }
  yield { type: 'block-end', index: 0, block: { type: 'text', text } }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
}

export async function* emitStructured(value, id = 'report-call') {
  const args = JSON.stringify(value)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name: 'structured_output', argumentsDelta: args }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id, name: 'structured_output', arguments: args },
  }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

export async function* emitToolCall(name, value, id = 'tool-call') {
  const args = JSON.stringify(value)
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
  yield {
    type: 'block-end',
    index: 0,
    block: { type: 'tool-call', id, name, arguments: args },
  }
  yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

export function report(overrides = {}) {
  return {
    status: 'done',
    artifacts: ['repo-a: src/task-01.ts'],
    verification: ['pnpm test passes'],
    unresolved: ['No open questions remain.'],
    continuation: 'Ready for Domain Lead verification and integration.',
    ...overrides,
  }
}

export function runPlan(feature, number, slots = ['repo-a'], overrides = {}) {
  return {
    task: `${feature}/${number}`,
    goal: 'Build the header widget.',
    acceptance: ['The header renders the blue widget.', 'The test command passes.'],
    nonGoals: ['Do not change unrelated components.'],
    readOnly: false,
    repos: slots.map(slot => ({
      repo: slot,
      writablePaths: [`src/task-${number}.ts`],
      writableModules: ['widget'],
      testEnvironment: 'pnpm test',
      testEvidence: 'pnpm test passes',
    })),
    facts: [],
    permissions: {
      tools: ['read', 'write', 'bash'],
      skills: [],
      readBoundary: ['Read the assigned task worktree and Workspace docs.'],
      writeBoundary: ['Write only the listed paths in the assigned task worktree.'],
      whenToReportOrAsk: ['Ask the Domain Lead before widening the scope.'],
    },
    ...overrides,
  }
}

export function ticketBody(number, title, blockedBy = 'None (can start immediately)') {
  return `# ${number}: ${title}

**What to build:** ${title}.

**Blocked by:** ${blockedBy}

**Docs domain:** runs

**Status:** ready-for-agent

**Execution:** pending

- [ ] Preserve this checklist item
`
}

/**
 * Parse the append-only `## Executions` entries of a ticket markdown file.
 * Fields other than Status/Worker/Summary/Reference stay in `fields` so a test
 * can compare an entry before and after a later append byte-for-byte.
 */
export function executionEntries(ticket) {
  const lines = ticket.split('\n')
  const start = lines.findIndex(line => /^## Executions\s*$/u.test(line))
  if (start === -1) return []
  const entries = []
  let current
  for (const line of lines.slice(start + 1)) {
    if (/^## /u.test(line)) break
    const heading = /^### Execution (\d+)\s*$/u.exec(line)
    if (heading !== null) {
      current = { execution: Number(heading[1]), status: '', worker: '', fields: {} }
      entries.push(current)
      continue
    }
    const field = /^- \*\*([A-Za-z]+):\*\*\s*(.*)$/u.exec(line)
    if (current === undefined || field === null) continue
    const [, name, value] = field
    current.fields[name] = value
    if (name === 'Status') current.status = value
    if (name === 'Worker') current.worker = value
    if (name === 'Summary') current.summary = value
    if (name === 'Reference') current.reference = value
  }
  return entries
}

export function deferred() {
  let resolve
  const promise = new Promise(grant => { resolve = grant })
  return { promise, resolve }
}

export async function waitFor(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function parseWorkerPrompt(options) {
  const text = (options.messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
  return {
    text,
    taskId: /# Task Packet (\S+) —/u.exec(text)?.[1],
    cwd: /^- Working directory: (.+)$/mu.exec(text)?.[1]?.trim(),
    worktrees: [...text.matchAll(/^  - Task worktree: (.+)$/gmu)].map(match => match[1].trim()),
  }
}

async function commitWorkerWorktrees(info, taskId) {
  const number = taskId.split('/').pop() ?? 'task'
  const file = `src/task-${number}.ts`
  for (const worktree of info.worktrees) {
    await mkdir(join(worktree, 'src'), { recursive: true })
    await writeFile(join(worktree, file), `task ${taskId} ${basename(worktree)}\n`, 'utf8')
    runGit(['add', file], worktree)
    runGit(['commit', '-q', '-m', `task ${taskId} ${basename(worktree)}`], worktree)
  }
}

export function scriptedWorker(behaviors = {}) {
  const calls = new Map()
  return async function* worker(options) {
    const info = parseWorkerPrompt(options)
    if (info.taskId === undefined) throw new Error('the Worker received no parseable Task Packet')
    const behavior = behaviors[info.taskId] ?? {}
    const attempt = (calls.get(info.taskId) ?? 0) + 1
    calls.set(info.taskId, attempt)
    behavior.onStart?.({ ...info, attempt })
    const gates = behavior.gates ?? []
    if (gates[attempt - 1] !== undefined) await gates[attempt - 1]
    const reports = behavior.reports ?? [report()]
    let value = reports[Math.min(attempt - 1, reports.length - 1)] ?? report()
    if (value.status === 'done' && behavior.commit !== false) {
      if (typeof behavior.commit === 'function') await behavior.commit(info, attempt)
      else await commitWorkerWorktrees(info, info.taskId)
      if (value.commits === undefined) {
        value = {
          ...value,
          commits: info.worktrees.map(worktree => (
            runGit(['rev-parse', 'HEAD'], worktree).trim()
          )),
        }
      }
    }
    behavior.onEnd?.({ ...info, attempt })
    yield* emitStructured(value)
  }
}

function grantIdFromMessages(messages) {
  const text = (messages ?? []).map((message) => {
    if (typeof message.content === 'string') return message.content
    if (!Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join('')
  }).join('\n')
  const matches = [...text.matchAll(/Issued run grant ([A-Za-z0-9-]+)/gu)]
  return matches.at(-1)?.[1]
}

export function scriptedMain({ mainRunArgs, worker, ctx }) {
  let emitted = false
  return async function* main(options) {
    const toolNames = (options.tools ?? []).map(tool => tool.name)
    if (toolNames.includes('structured_output')) {
      yield* worker(options)
      return
    }
    if (mainRunArgs !== undefined && toolNames.includes(RUN_TOOL) && !emitted) {
      emitted = true
      if (ctx === undefined) {
        // No Host context was supplied: keep the legacy two-turn helper for
        // callers that do not drive a run from the model turn.
        yield* emitToolCall(RUN_TOOL, {
          action: 'issue',
          ...(mainRunArgs.feature === undefined ? {} : { feature: mainRunArgs.feature }),
        })
        return
      }
      const grant = await import('./test-orchestrator-grant.mjs')
      const agent = ctx.agents.get(options.sessionId)
      const provisioned = await grant.provisionTestOrchestrator(agent, mainRunArgs.feature, mainRunArgs.plan ?? [])
      const result = await grant.invokeTestRunStart(ctx, agent, {
        ...mainRunArgs,
        action: 'start',
        grantId: provisioned.grantId,
      })
      yield* emitText(result.isError ? result.text : `run ${result.result.value.status}`)
      return
    }
    yield* emitText('acknowledged')
  }
}
