import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { readSkillBody } from './skill-asset.js'

const root = new URL('../../', import.meta.url)

function read(path: string): string {
  return readFileSync(new URL(path, root), 'utf8')
}

const toSpec = readSkillBody('assets/skills/workspace-to-spec.md')
const toTickets = readSkillBody('assets/skills/workspace-to-tickets.md')
const reportBug = readSkillBody('assets/skills/workspace-report-bug.md')
const workspaceDispatch = readSkillBody('assets/skills/workspace-dispatch.md')
const workspaceRetro = readSkillBody('assets/skills/workspace-retro.md')
const workspaceInit = readSkillBody('assets/skills/workspace-init.md')

test('workspace-to-spec only synthesizes existing material and marks unknown content', () => {
  assert.match(toSpec, /current conversation/i)
  assert.match(toSpec, /Workspace documents/i)
  assert.match(toSpec, /grill decisions/i)
  assert.match(toSpec, /Do not ask additional requirement questions/)
  assert.match(toSpec, /do not run the grill again/)
  assert.match(toSpec, /待补/)
  assert.match(toSpec, /instead of inventing a decision/i)
  assert.match(toSpec, /Do not write an interview or a `grill\.md`/)
  assert.match(toSpec, /## 决策 \/ 非目标/)
  assert.match(toSpec, /## 对既有文档的影响/)
  assert.match(toSpec, /## 未决问题/)
  assert.match(toSpec, /Never overwrite an existing confirmed decision/)
  for (const heading of [
    'Problem Statement', 'Solution', 'User Stories', 'Implementation Decisions',
    'Testing Decisions', 'Out of Scope', 'Further Notes',
  ]) {
    assert.ok(toSpec.includes(`\`${heading}\``), `workspace-to-spec names the ${heading} section`)
  }
  assert.match(toSpec, /docs\/prd\.md/)
  assert.match(toSpec, /docs\/design\.md/)
  assert.match(toSpec, /workspace-to-tickets/)
  assert.equal(toSpec.includes('workspace-to-tickets invocation'), false, 'synthesis does not start tickets')
})

test('workspace-to-tickets confirms a vertical-slice proposal before writing local files', () => {
  assert.match(toTickets, /If the spec is missing/)
  assert.match(toTickets, /workspace-to-spec/)
  assert.match(toTickets, /## 未决问题/)
  assert.match(toTickets, /explicit confirmation/)
  assert.match(toTickets, /a\s+skip or no answer is not confirmation/)
  assert.match(toTickets, /not a hard gate/)
  assert.match(toTickets, /does not claim shared understanding/)
  assert.match(toTickets, /vertical slices/)
  assert.match(toTickets, /Blocked by/)
  assert.match(toTickets, /Do not write anything until the human explicitly confirms/)
  assert.match(toTickets, /\.scratch\/<feature>\/issues\/NN-<slug>\.md/)
  assert.match(toTickets, /\.scratch\/<feature>\/issues\/NN-\*\.md/)
  assert.match(toTickets, /\*\*What to build:\*\*/)
  assert.match(toTickets, /What to build/)
  assert.match(toTickets, /\*\*Status:\*\* ready-for-agent/)
  assert.match(toTickets, /checkable acceptance/)
  assert.match(toTickets, /- \[ \]/)
  assert.match(toTickets, /Gitee API/)
  assert.match(toTickets, /external issue tracker/)
  assert.match(toTickets, /does not create Task worktrees/)
  assert.match(toTickets, /dispatch Workers/)
  assert.match(toTickets, /workspace-dispatch/)
})

test('the Docs domain is a semantic label and docs follow the Workspace convention', () => {
  for (const [name, body] of [
    ['workspace-to-tickets', toTickets],
    ['workspace-dispatch', workspaceDispatch],
    ['workspace-report-bug', reportBug],
  ] as const) {
    assert.match(body, /six\s+(?:domains\s+)?are\s+semantic\s+labels/i,
      `${name} treats the six domains as semantic labels`)
    assert.match(body, /`runs`,\s*`tasks`,\s*`portfolio`,\s*`verify`,\s*`repos`,\s*`client`/,
      `${name} keeps the six domain values`)
    assert.match(body, /\*\*Docs domain:\*\*/, `${name} keeps the Docs domain line`)
    assert.match(body, /mandatory/i, `${name} says Docs domain is mandatory`)
    assert.match(body, /Workspace\s+has\s+`docs\/detail\/<domain>\.md`/,
      `${name} updates an existing docs/detail/<domain>.md`)
    assert.match(body, /docs\/detail\/<domain>\.md 与其 \.en\.md/,
      `${name} names the .en.md sibling`)
    assert.match(body, /Workspace's\s+(?:own\s+)?docs convention/i,
      `${name} falls back to the Workspace's own docs convention`)
    assert.match(body, /无文档改动/, `${name} writes 无文档改动 when no document applies`)
    assert.match(body, /Never create `docs\/detail\/`/, `${name} never creates docs/detail`)
    assert.match(body, /README\s*\/\s*DETAIL sweep/, `${name} keeps the no per-ticket README/DETAIL sweep rule`)
    assert.match(body, /invent\w*\s+(?:a\s+)?(?:seventh\s+)?domain/i,
      `${name} does not invent a domain`)
  }
  assert.equal(toTickets.includes('Each listed domain is a promise that the ticket updates'), false,
    'workspace-to-tickets no longer promises a fixed docs/detail path per domain')
  assert.equal(
    workspaceDispatch.includes('documentation acceptance is 「只更新 docs/detail/<domain>.md 与其 .en.md」 for'),
    false,
    'workspace-dispatch no longer states the fixed docs/detail path unconditionally',
  )
  assert.equal(
    reportBug.includes('Its documentation acceptance is 「只更新 docs/detail/<domain>.md 与其 .en.md」'),
    false,
    'workspace-report-bug no longer states the fixed docs/detail path unconditionally',
  )
})

test('a late-added ticket rescans existing Blocked by and acceptance scope', () => {
  for (const [name, body] of [
    ['workspace-to-tickets', toTickets],
    ['workspace-report-bug', reportBug],
  ] as const) {
    assert.match(body, /late[- ]add/i, `${name} names the late-add case`)
    assert.match(body, /re-?scan every existing ticket's `Blocked by` and\s+acceptance scope/i,
      `${name} rescans existing tickets' Blocked by and acceptance scope`)
    assert.match(body, /existing regression,\s*acceptance, or integration\s+ticket/i,
      `${name} names the existing regression / acceptance / integration tickets`)
    assert.match(body, /add the\s+new (?:bug\s+)?ticket to that\s+ticket's `Blocked by` and extend its acceptance/i,
      `${name} adds the new ticket to that ticket's Blocked by and extends its acceptance`)
    assert.match(body, /only after the human confirms/i,
      `${name} writes the backfill only after human confirmation`)
    assert.match(body, /DAG[\s\S]{0,80}?ready too early/i,
      `${name} states the DAG-ready-too-early consequence of skipping the rescan`)
    assert.match(body, /no ticket is rewritten automatically/i,
      `${name} says no ticket is rewritten automatically`)
  }
  assert.match(reportBug, /bug tickets are often late adds/i)
  assert.match(toTickets, /model-distillation-v2/)
  assert.match(toTickets, /13 was added\s+after ticket 12/)
  assert.match(toTickets, /12's `Blocked by` did not include 13/)
  assert.match(toTickets, /do not rewrite existing tickets/i)
})

test('the tasks docs record the 2026-12-25 late-add rescan decision', () => {
  for (const path of ['docs/detail/tasks.md', 'docs/detail/tasks.en.md']) {
    const text = read(path)
    assert.match(text, /late-ticket-dependencies\/01/, `${path} names the task that made the decision`)
    assert.match(text, /2026-12-25/, `${path} dates the decision`)
    assert.match(text, /model-distillation-v2/, `${path} records the model-distillation-v2 example`)
    assert.match(text, /13→12/, `${path} records the 13→12 example`)
    assert.match(text, /late[- ]add|晚加票/i, `${path} names the late-add case`)
    assert.match(text, /rescan|回扫/i, `${path} names the rescan`)
    assert.match(text, /DAG[^\n]*ready/i, `${path} states the DAG-ready consequence`)
  }
})

test('ticket-creation skills keep a new draft and ask the human before any set_execution pending', () => {
  for (const [name, body] of [
    ['workspace-to-tickets', toTickets],
    ['workspace-report-bug', reportBug],
  ] as const) {
    assert.match(body, /draft/, `${name} explains that a new ticket is a draft`)
    assert.match(body, /stays? `?draft`?|leave (it|the ticket) `draft`/,
      `${name} says a Domain Lead-created ticket stays draft`)
    assert.match(body, /ask the human[\s\S]{0,200}?whether/i,
      `${name} tells the Domain Lead to ask the human before finalising`)
    assert.match(body, /only after (the human|an)\s+explicit/i,
      `${name} finalises only after explicit human approval`)
    assert.match(body, /not (that )?approval|is not approval/i,
      `${name} says the earlier confirmation is not approval to finalise`)
    assert.match(body, /"action": "set_execution"/, `${name} names the set_execution action`)
    assert.match(body, /"state": "pending"/, `${name} names the pending target state`)
    assert.match(body, /Do not present `\/workspace-dispatch` as the next step/i,
      `${name} does not present /workspace-dispatch as the next step for a draft`)
    assert.ok(
      body.indexOf('set_execution') < body.indexOf('/workspace-dispatch'),
      `${name} mentions set_execution before it names /workspace-dispatch as the next step`,
    )
  }
  assert.equal(toTickets.includes('Immediately after the confirmed writes'), false,
    'workspace-to-tickets no longer finalises immediately after the confirmed writes')
  assert.match(toTickets, /Keep every ticket you just wrote as a `draft`/)
  assert.match(reportBug, /after `import_issue_apply` returns it/)
})

test('DL-facing skills emit the explicit decision marker for finalisation questions and keep persistent decisions on request_human_decision', () => {
  const markerHeading = '## Decision markers for finalisation questions'
  for (const [name, body] of [
    ['workspace-to-tickets', toTickets],
    ['workspace-report-bug', reportBug],
    ['workspace-dispatch', workspaceDispatch],
  ] as const) {
    assert.match(body, /\[DL-DECISION\]/, `${name} names the canonical explicit decision marker`)
    assert.match(body, /set that question's `header` to `\[DL-DECISION\]`/,
      `${name} puts the canonical marker in the ask_user_question header`)
    for (const localized of ['【定稿确认】', '【重定稿确认】', '【需要你拍板】', '【待用户确认】', '[Decision needed]', '[Needs your decision]']) {
      assert.ok(body.includes(localized), `${name} lists the accepted localized marker ${localized}`)
    }
    assert.match(body, /Ordinary grill, clarification, candidate-selection and initialisation\s+questions must not carry the marker/,
      `${name} forbids the marker on ordinary grill, clarification, selection and init questions`)
    assert.match(body, /Persistent decisions[\s\S]{0,260}?still go through `superagent_task` `request_human_decision`/,
      `${name} keeps persistent needs-decision/authorization decisions on request_human_decision`)
    assert.match(body, /never use the marked `ask_user_question` for\s+those/,
      `${name} keeps the marked native question for transient decisions only`)
    assert.doesNotMatch(body, /(?:finalis\w*|定稿)[^.\n。]{0,120}request_human_decision|request_human_decision[^.\n。]{0,120}(?:finalis\w*|定稿)/i,
      `${name} does not route finalisation through request_human_decision`)
  }
  for (const [name, body] of [
    ['workspace-to-tickets', toTickets],
    ['workspace-report-bug', reportBug],
  ] as const) {
    const headingAt = body.indexOf(markerHeading)
    assert.ok(headingAt > 0, `${name} carries the decision marker rule section`)
    const flow = body.slice(0, headingAt)
    const markerRules = body.slice(headingAt)
    assert.match(flow, /ask\s+the human\s+whether[\s\S]{0,240}?explicit decision question/i,
      `${name} asks whether to finalise through the explicit decision question`)
    assert.match(flow, /native\s+`ask_user_question`/,
      `${name} asks the finalisation question through the native ask_user_question tool`)
    assert.match(flow, /\[DL-DECISION\]/,
      `${name} tells the Domain Lead to mark the finalisation question header`)
    assert.match(flow, /accepted localized marker at the\s+start of the header/,
      `${name} mentions accepted localized marker alternatives`)
    assert.match(flow, /dual channel|dual-channel/i,
      `${name} says the finalisation question reaches both DSH and Feishu`)
    assert.match(flow, /first answer on either side wins/,
      `${name} keeps the first answer wins rule for the explicit decision question`)
    assert.match(flow, /list every ticket it asks to finalise|lists every ticket it asks to finalise/,
      `${name} lists every ticket the finalisation question asks to finalise`)
    assert.match(flow, /「定稿」 and 「先放着」/,
      `${name} offers at least the options 定稿 and 先放着`)
    assert.match(flow, /explicitly selects (?:the|or)\s*「定稿」/,
      `${name} requires an explicit 定稿 selection or answer`)
    assert.match(flow, /not (?:that )?approval|is not approval/i,
      `${name} says the earlier human confirmation is not finalisation approval`)
    assert.match(flow, /choosing 「先放着」[\s\S]{0,160}?(?:or an empty or timed-out answer|a skip)[\s\S]{0,120}?(?:not approval|not approval either|is not approval)/,
      `${name} says choosing 先放着, silence, a skip or an unanswered question is not consent`)
    assert.match(flow, /or\s+time passing is not (?:approval|approval either|consent)/i,
      `${name} says time passing is not consent to finalise`)
    assert.match(flow, /only moves[\s\S]{0,160}?`?draft`?\s+to\s+`pending`/i,
      `${name} keeps finalising as the draft to pending transition only`)
    assert.match(flow, /not run authorization/i,
      `${name} separates finalising from run authorization`)
    assert.doesNotMatch(flow, /finalise and run|finalised and run|可以跑|定稿开跑/i,
      `${name} no longer asks whether to finalise and run in one question`)
    assert.doesNotMatch(flow, /only after (?:the human|an) explicitly says?\s*(?:yes|可以)/i,
      `${name} no longer accepts a bare yes in conversation as finalisation consent`)

    assert.match(markerRules, /explicit decision question on both channels/,
      `${name} describes the marked question as a dual-channel explicit decision question`)
    assert.match(markerRules, /must list the tickets it asks to finalise and offer at\s+least the options 「定稿」 and 「先放着」/,
      `${name} marker rules list the tickets and offer 定稿 and 先放着`)
    assert.match(markerRules, /Only an explicit 「定稿」 choice or\s+answer is consent/,
      `${name} marker rules accept only an explicit 定稿 choice or answer`)
    assert.match(markerRules, /「先放着」, silence, a skip, an empty or timed-out answer,\s+or time passing is not/,
      `${name} marker rules reject 先放着, silence, skip, timeout and time passing`)
    assert.match(markerRules, /it is not run authorization, and a finalisation question never\s+includes `\/workspace-dispatch`, a dispatch choice, or an authorization\s+question/,
      `${name} marker rules keep run authorization and /workspace-dispatch out of the finalisation question`)
    assert.match(markerRules, /Persistent decisions[\s\S]{0,260}?still go through `superagent_task` `request_human_decision`/,
      `${name} keeps persistent decisions on request_human_decision`)
    assert.match(markerRules, /run\s+authorization, a major repair request/,
      `${name} names run authorization and major repairs as persistent decisions`)
    assert.match(markerRules, /existing Feishu authorization\/decision\s+cards and controller/,
      `${name} keeps the existing Feishu cards and controller for persistent decisions`)
    assert.match(markerRules, /`request_human_decision` remains the explicit\s+entry for persistent human decisions/,
      `${name} scopes request_human_decision to persistent human decisions`)
  }
  const toTicketsFlow = toTickets.slice(0, toTickets.indexOf(markerHeading))
  assert.match(toTicketsFlow, /marked `ask_user_question` listing these\s+tickets with at least 「定稿」 and 「先放着」/,
    'workspace-to-tickets keeps the explicit decision question marked and lists the options when restating the next step')
  assert.match(toTicketsFlow, /Only after the human explicitly selects or answers\s+「定稿」 to that question, make the `set_execution` calls from step 7/,
    'workspace-to-tickets calls set_execution only after the human explicitly chooses or answers 定稿')
  assert.match(toTicketsFlow, /does not create Task worktrees/,
    'workspace-to-tickets still does not create worktrees or start a run')
  const reportBugFlow = reportBug.slice(0, reportBug.indexOf(markerHeading))
  assert.match(reportBugFlow, /same\s+marked\s+`ask_user_question`\s+explicit decision question/,
    'workspace-report-bug keeps the imported bug ticket finalisation question marked')
  assert.match(reportBugFlow, /listing this ticket and offering at least\s+「定稿」 and 「先放着」/,
    'workspace-report-bug lists the imported ticket and the two finalisation options')
  assert.match(reportBugFlow, /Only after the human explicitly selects or\s+answers 「定稿」 in response to that marked question/,
    'workspace-report-bug finalises an imported ticket only after an explicit 定稿 answer')
  assert.match(reportBugFlow, /When asking whether to finalise in step 6\s+and step 7e, use the explicit\s+decision question/,
    'workspace-report-bug points its closing report step at the explicit decision question')
})

test('the tasks docs describe the explicit decision question for finalisation and keep persistent decisions on request_human_decision', () => {
  for (const path of ['docs/detail/tasks.md', 'docs/detail/tasks.en.md']) {
    const text = read(path)
    assert.match(text, /\[DL-DECISION\]/, `${path} names the explicit decision marker`)
    assert.match(text, /「定稿」/, `${path} names the 定稿 option`)
    assert.match(text, /「先放着」/, `${path} names the 先放着 option`)
    assert.match(text, /显式决策提问双通道|dual-channel explicit decision question/i,
      `${path} describes the explicit decision question dual channel`)
    assert.match(text, /只有用户明确选择或回答「定稿」|Only after the human explicitly selects or answers 「定稿」/,
      `${path} requires an explicit 定稿 choice or answer before finalising`)
    assert.match(text, /不算同意|is not (?:that approval|consent)/,
      `${path} says silence, skip, time passing and other confirmations are not consent`)
    assert.match(text, /与运行授权分开|separate from run authorization/i,
      `${path} separates finalising from run authorization`)
    assert.match(text, /定稿提问[^。]*不并入[^。]*\/workspace-dispatch|finalisation question never includes `\/workspace-dispatch`/,
      `${path} keeps /workspace-dispatch out of the finalisation question`)
    assert.match(text, /重大修复|major repair/, `${path} names major repair requests as persistent decisions`)
    assert.match(text, /request_human_decision/, `${path} keeps request_human_decision for persistent decisions`)
  }
})

test('ticket and spec guidance put the full pnpm check on the Host gate, not the Worker', () => {
  assert.match(toTickets, /never\s+require a full-suite command such as `pnpm check`/i)
  assert.match(toTickets, /old\s+template/i)
  assert.match(toTickets, /post-integration verification gate/i)
  const toSpecText = readSkillBody('assets/skills/workspace-to-spec.md')
  assert.match(toSpecText, /two-layer verification/i)
  assert.match(toSpecText, /full `pnpm check`/i)
})

test('dispatch run guidance renders old full-check acceptance in the two-layer form and keeps testEnvironment narrow', () => {
  assert.match(workspaceDispatch, /old[- ]template/i)
  assert.match(workspaceDispatch, /two-layer form/i)
  assert.match(workspaceDispatch, /Never put the full-suite command in `testEnvironment`/i)
  assert.match(workspaceDispatch, /pnpm check/)
})

test('dispatch run guidance names the role labels and the hierarchical subagent names', () => {
  assert.match(workspaceDispatch, /Orchestrator/)
  assert.match(workspaceDispatch, /Worker · <taskId>/)
  assert.match(workspaceDispatch, /orchestrator scopes|Run Orchestrator/)
})

test('workspace-dispatch clearly states the visible workflow change and the single/batch command', () => {
  assert.match(workspaceDispatch, /replaces the removed/)
  assert.match(workspaceDispatch, /`\/workspace-implement-spec`, `\/workspace-run` and `\/workspace-batch`/)
  assert.match(workspaceDispatch, /those names no longer exist/)
  assert.match(workspaceDispatch, /single and batch are the same command/i)
  assert.match(workspaceDispatch, /one-item batch record/)
  assert.match(workspaceDispatch, /multi-item batch record/)
  assert.match(workspaceDispatch, /human-invocable only/)
  assert.match(workspaceDispatch, /model cannot\s+schedule anything by itself/i)
  assert.match(workspaceDispatch, /multi_select` is `true`/)
  assert.match(workspaceDispatch, /ask_user_question/)
  assert.match(workspaceDispatch, /\{workspaceTitle\}\.\{feature\}/)
  assert.match(workspaceDispatch, /never the directory path|not a directory path/i)
  assert.match(workspaceDispatch, /ambiguous/i)
  assert.match(workspaceDispatch, /full Workspace root path/)
  assert.match(workspaceDispatch, /do not authorize.*before the human has chosen|do not authorize before the choice/i)
  assert.match(workspaceDispatch, /dispatch_options/)
  assert.match(workspaceDispatch, /shortIds/)
  assert.match(workspaceDispatch, /24 hour/)
  assert.match(workspaceDispatch, /revoke/)
  assert.match(workspaceDispatch, /batches\.json/)
})

test('workspace-dispatch authorizes one batch and opens only its pending items', () => {
  assert.match(workspaceDispatch, /Portfolio Controller Session/)
  assert.match(workspaceDispatch, /batch_authorize/)
  assert.match(workspaceDispatch, /allReady/)
  assert.match(workspaceDispatch, /all ready/)
  assert.match(workspaceDispatch, /batch_open/)
  assert.match(workspaceDispatch, /batch_status/)
  assert.match(workspaceDispatch, /batch_revoke/)
  assert.match(workspaceDispatch, /authority_status/)
  assert.match(workspaceDispatch, /run authority/)
  assert.match(workspaceDispatch, /SUPERAGENT_AUTO_SCHEDULE/)
  assert.match(workspaceDispatch, /Automatic scheduling under the run authority/)
  assert.match(workspaceDispatch, /union/)
  assert.match(workspaceDispatch, /24 hour/)
  assert.match(workspaceDispatch, /revoked/)
  assert.match(workspaceDispatch, /expired/)
  assert.match(workspaceDispatch, /never cross/)
  assert.match(workspaceDispatch, /authorizedBy/)
  assert.match(workspaceDispatch, /Host restart/i)
  assert.match(workspaceDispatch, /never creates or edits tickets/)
  assert.match(workspaceDispatch, /superagent_review/)
})

test('workspace-report-bug writes a local bug Task ticket with the embedded diagnosis protocol', () => {
  assert.match(reportBug, /explicitly invoking `\/workspace-report-bug`/)
  assert.match(reportBug, /Regression of/)
  assert.match(reportBug, /\*\*Kind:\*\* bug/)
  assert.match(reportBug, /execution must\s+be `done`/)
  assert.match(reportBug, /recorded discovery source/)
  assert.match(reportBug, /reopen or change the original done Task/)
  assert.match(reportBug, /bug_matches/)
  assert.match(reportBug, /report_bug/)
  assert.match(reportBug, /same `Regression of` first/)
  assert.match(reportBug, /creation is never blocked/)
  assert.match(reportBug, /ready-for-agent/)
  assert.match(reportBug, /docs\/bugs/)
  assert.match(reportBug, /single source of truth/)
  assert.match(reportBug, /push_issue/)
  assert.match(reportBug, /\*\*External:\*\*/)
  assert.match(reportBug, /ticket creation itself never calls an external tracker/)
  assert.match(reportBug, /Embedded diagnosis protocol/)
  assert.match(reportBug, /\*\*Reproduce\*\*/)
  assert.match(reportBug, /\*\*Locate layer\*\*/)
  assert.match(reportBug, /\*\*Root-cause hypothesis\*\*/)
  assert.match(reportBug, /\*\*Minimal verification\*\*/)
  assert.match(reportBug, /\*\*Fix scope\*\*/)
  assert.equal(reportBug.includes('diagnosing-bugs'), false,
    'the skill does not reference or depend on the external diagnosis skill')
  assert.match(reportBug, /gitee.*gh.*glab/is,
    'the skill documents the CLI credential fallbacks')
  assert.equal(reportBug.includes('Gitee'), true)
  assert.match(reportBug, /import_issue_preview/)
  assert.match(reportBug, /import_issue_apply/)
  assert.match(reportBug, /approvalToken/)
  assert.match(reportBug, /confirmed: true/)
  assert.match(reportBug, /needs-more-info/)
  assert.match(reportBug, /wontfix/)
  assert.match(reportBug, /Only the first\s+post/)
  assert.match(reportBug, /same `platform \+ owner\/repo \+ number`/)
  assert.match(reportBug, /Never mutate the external issue/i)
})

test('active plugin docs and the grill handoff use the prefixed workflow commands', () => {
  for (const path of [
    'README.md', 'README.en.md', 'docs/detail/tasks.md', 'docs/detail/tasks.en.md',
    'assets/skills/workspace-grill-with-docs.md',
  ]) {
    const text = read(path)
    for (const bare of ['to-spec', 'to-tickets', 'implement-spec']) {
      assert.equal(text.includes(`/${bare}`), false, `${path} does not send users to the external short command ${bare}`)
    }
    for (const name of ['workspace-to-spec', 'workspace-to-tickets', 'workspace-dispatch']) {
      assert.ok(text.includes(name), `${path} names ${name}`)
    }
    for (const removed of ['workspace-run', 'workspace-implement-spec', 'workspace-batch']) {
      if (text.includes(`/${removed}`)) {
        assert.match(
          text,
          /已删除|deleted|no longer registered|旧名不再注册|removed/i,
          `${path} only mentions /${removed} as a removed command`,
        )
      }
    }
  }
  for (const bare of ['to-spec', 'to-tickets', 'implement-spec']) {
    assert.equal(workspaceDispatch.includes(`/${bare}`), false, `assets/skills/workspace-dispatch.md does not send users to the external short command ${bare}`)
  }

  for (const path of ['README.md', 'README.en.md', 'docs/detail/tasks.md', 'docs/detail/tasks.en.md']) {
    const text = read(path)
    assert.match(text, /未决问题|unresolved questions/i, `${path} documents unresolved-question handling`)
    assert.match(text, /Gitee/, `${path} says external Gitee work belongs outside this flow`)
    assert.match(text, /\.scratch\/<feature>\/issues\/NN-/, `${path} names the local ticket path`)
    assert.match(text, /Blocked by/, `${path} names the ticket dependency field`)
    assert.match(text, /vertical|垂直/, `${path} requires vertical slicing`)
  }
})

function flattenedToSpec(): string {
  return toSpec.replace(/\s+/gu, ' ')
}

/** The indented feature AGENTS.md template from the skill, dedented for byte measurement. */
function featureAgentsTemplate(): string {
  const match = /```markdown\n([\s\S]*?)```/u.exec(toSpec)
  assert.notEqual(match, null, 'workspace-to-spec carries a markdown feature AGENTS.md template')
  return (match?.[1] ?? '')
    .split('\n')
    .map(line => line.replace(/^ {5}/u, ''))
    .join('\n')
}

test('workspace-to-spec drafts a short feature AGENTS.md from the existing spec', () => {
  const text = flattenedToSpec()
  assert.ok(text.includes('.scratch/<feature>/AGENTS.md'), 'the skill names the feature AGENTS.md path')
  const template = featureAgentsTemplate()
  for (const heading of ['## 目标', '## 已确认决策 / 非目标', '## 关键路径', '## 当前状态', '## 验证要求']) {
    assert.ok(template.includes(heading), `the feature AGENTS.md template has ${heading}`)
  }
  assert.ok(template.includes('[spec.md](spec.md)'), 'the feature AGENTS.md template links the spec')
  assert.equal(template.includes('[issues/](issues/)'), false, 'the template does not hard-code a future issues path')
  assert.equal(template.includes('[context/](context/)'), false, 'the template does not hard-code a future context path')
  assert.equal(template.includes('待补'), false, 'the template has no placeholder text')
  assert.ok(template.includes('票与执行状态以 Host 投影为准'), 'the template points live ticket/run state to the Host')
  assert.ok(text.includes('Add `- issues: [issues/](issues/)` and `- context: [context/](context/)` to 关键路径 only when those directories already exist when the draft is written'))
  assert.ok(text.includes('Never write `待补` or any placeholder path into AGENTS.md'))
  assert.ok(text.includes('With a spec, take the one-line goal from its `Problem Statement` / `Solution`'))
  assert.ok(text.includes('take the confirmed decisions and non-goals from `## 决策 / 非目标` and `## Out of Scope`'))
  assert.ok(text.includes('take the status from the spec\'s `Status` line; do not copy ticket `Status` / `Execution` or run state into this file'))
  assert.ok(text.includes('take the verification requirement from `Testing Decisions` and include any existing ticket `**Verify:**` lines that add requirements'))
  assert.ok(text.includes('The spec\'s `待补` convention applies only to the spec'))
  assert.ok(text.includes('Never turn an open question, a recommendation, or your own guess into a confirmed decision'))
})

test('workspace-to-spec summarizes the existing tickets when a feature has no spec', () => {
  const text = flattenedToSpec()
  assert.ok(text.includes('When the feature has no usable spec (no `.scratch/<feature>/spec.md`, or only a `待补` skeleton'))
  assert.ok(text.includes('do not skip the file and do not write a placeholder-only file'))
  assert.ok(text.includes('summarize the existing tickets'))
  for (const field of ['titles', '`**What to build:**`', '`Status`', '`Blocked by`', '`Execution`']) {
    assert.ok(text.includes(field), `the no-spec ticket summary draws on ${field}`)
  }
  assert.ok(text.includes('into the draft instead'))
})

test('workspace-to-spec never overwrites an existing feature AGENTS.md without explicit confirmation', () => {
  const text = flattenedToSpec()
  assert.ok(text.includes('Check whether the file already exists before writing'))
  assert.ok(text.includes('leave it untouched and report that it was not overwritten'))
  assert.ok(text.includes('Rewrite it only when the human explicitly confirms regeneration in this conversation'))
  assert.ok(text.includes('A repeated `/workspace-to-spec` invocation alone is not that confirmation'))
  assert.ok(text.includes('do not ask a question about it and do not rewrite it automatically'))
})

test('the feature AGENTS.md template stays within the 2KB budget', () => {
  const template = featureAgentsTemplate()
  const bytes = Buffer.byteLength(template, 'utf8')
  assert.ok(bytes <= 2048, `the feature AGENTS.md template is ${bytes} bytes`)
  assert.match(toSpec, /at most 2048 UTF-8 bytes/)
  assert.match(toSpec, /about 2KB or less/)
  const filled = template.replace(/<[^>\n]+>/gu, '来自现有 spec 或票的一句事实说明')
  const filledBytes = Buffer.byteLength(filled, 'utf8')
  assert.ok(filledBytes <= 2048, `a filled feature AGENTS.md template is ${filledBytes} bytes`)
  assert.equal(template.includes('## 详情'), false, 'detail links are not duplicated in a second section')
  assert.equal(template.includes('[issues/](issues/)'), false, 'the template does not hard-code a future issues path')
  assert.equal(template.includes('[context/](context/)'), false, 'the template does not hard-code a future context path')
  assert.equal(template.includes('待补'), false, 'the template has no placeholder text')
})


test('workspace-retro is a human-only Workspace retrospective over existing records', () => {
  assert.match(workspaceRetro, /human-invoked Workspace-level\s+retrospective/i)
  assert.match(workspaceRetro, /\/workspace-retro/)
  assert.match(workspaceRetro, /superagent_status/)
  assert.match(workspaceRetro, /lastRetroAt/)
  assert.match(workspaceRetro, /superagent_retro/)
  assert.match(workspaceRetro, /superagent_hygiene/)
  assert.match(workspaceRetro, /unconvertedCandidates/)
  assert.match(workspaceRetro, /## Executions/)
  assert.match(workspaceRetro, /repair-requests\.json/)
  assert.match(workspaceRetro, /runs\.json/)
  assert.match(workspaceRetro, /docs\/notes/)
  assert.match(workspaceRetro, /context\.md/)
  // Every scope flag the human can pass is named.
  for (const flag of ['--since', '--feature', '--show', '--all']) {
    assert.ok(workspaceRetro.includes(flag), `workspace-retro names ${flag}`)
  }
  // The candidate shape.
  assert.match(workspaceRetro, /at most five candidates/i)
  assert.match(workspaceRetro, /\*\*Evidence\*\*/)
  assert.match(workspaceRetro, /\*\*Landing\*\*/)
  assert.match(workspaceRetro, /\*\*Cost\*\*/)
  assert.match(workspaceRetro, /no landing, no candidate/i)
  assert.match(workspaceRetro, /If a candidate has no landing, do not write it/i)
  // Per-item human decision with a reason.
  assert.match(workspaceRetro, /ask_user_question/)
  assert.match(workspaceRetro, /each candidate separately/i)
  assert.match(workspaceRetro, /accepted/)
  assert.match(workspaceRetro, /rejected/)
  assert.match(workspaceRetro, /reason/)
  // Dedupe and re-raise.
  assert.match(workspaceRetro, /fingerprint/)
  assert.match(workspaceRetro, /not a\s+new candidate/i)
  assert.match(workspaceRetro, /re-raise|re-raised/i)
  assert.match(workspaceRetro, /previous decision/)
  assert.match(workspaceRetro, /new instance/)
  // Boundaries: no session logs, no global retro, no other file writes.
  assert.match(workspaceRetro, /Do not read session logs/i)
  assert.match(workspaceRetro, /Do not use the global retro skill/i)
  assert.match(workspaceRetro, /~\/\.agents\/skills\/retro/)
  assert.match(workspaceRetro, /Do not automatically change files/i)
  assert.match(workspaceRetro, /only write[^\n]*retro ledger/i)
  assert.match(workspaceRetro, /Do not write a markdown retro report/i)
  assert.match(workspaceRetro, /draft Task ticket/i)
  assert.match(workspaceRetro, /"action": "finish"/)
})

test('workspace-init documents the environment setup convention probe and human confirmation', () => {
  assert.match(workspaceInit, /Environment setup convention discovery/)
  assert.match(workspaceInit, /after the verification-command probe/)
  assert.match(workspaceInit, /\.mise\.toml/)
  assert.match(workspaceInit, /uv\.lock/)
  assert.match(workspaceInit, /pyproject\.toml/)
  assert.match(workspaceInit, /packageManager/)
  assert.match(workspaceInit, /local dev documentation/)
  assert.match(workspaceInit, /ask_user_question/)
  assert.match(workspaceInit, /repos\[slot\]\.setup/)
  assert.match(workspaceInit, /skipped or unanswered card writes nothing/)
  assert.match(workspaceInit, /never invents a setup command/)
  assert.match(workspaceInit, /Existing setup conventions are not asked/)
})
