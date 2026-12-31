---
name: workspace-to-tickets
description: Split one feature's local spec into vertically sliced local Task tickets after explicit human confirmation; never call Gitee APIs or an external issue tracker.
disable-model-invocation: true
user-invocable: true
---
# Workspace to tickets

This is the `workspace-to-tickets` skill. It turns one feature's local spec
into local Task tickets. The human starts it by explicitly invoking
`/workspace-to-tickets`; the model never starts it on its own. This is the
plugin's own local workflow: it reads and writes only Workspace files and never
calls Gitee APIs, creates Gitee work items or PRs, or uses an external issue
tracker.

You are the Domain Lead bound to one Workspace. Workers never run this skill.

1. Confirm the invocation and the Workspace. Stop, and say why, unless the
   human explicitly invoked `/workspace-to-tickets` in this Session and this
   Session is bound to a Workspace.
2. Choose exactly one feature. Look for feature directories under `.scratch/`
   (a directory with `spec.md` or `issues/`). One: use it. Several: list them
   and ask the human to pick one with one `ask_user_question` card (or one
   prose question when that tool is unavailable). Never cross features.
3. Read the spec first. Read `.scratch/<feature>/spec.md` and the existing
   tickets under `.scratch/<feature>/issues/`. If the spec is missing, stop and
   tell the human to run `/workspace-to-spec` first; do not split tickets from
   nothing. Do not rewrite the spec or existing tickets, except for the
   late-add `Blocked by` and acceptance backfill described in step 5.
4. Check `## 未决问题` before proposing a breakdown. If the section has items,
   list every item and the scope it affects (the spec sections, tickets,
   repositories, or modules it touches). Tell the human they can stop, go back
   to re-grill with `/workspace-grill-with-docs`, or explicitly confirm
   continuing with the risk. Continue only after that explicit confirmation; a
   skip or no answer is not confirmation. This is a warning and confirmation
   step, not a hard gate, and it does not claim shared understanding. Do not
   remove or settle unresolved items here.
5. Propose the breakdown and wait for confirmation. Show, for every proposed
   ticket: its title, its `Docs domain`, `Blocked by`, its delivery scope (what
   end-to-end result it delivers), and its slicing granularity. Prefer small
   vertical slices that each deliver an end-to-end verifiable outcome; do not
   create layer-only horizontal tickets. Number tickets from the dependency
   upstream (blockers first) and keep the `Blocked by` relations between
   slices. Show the intended local file names.

   **Late-add rescan.** When the feature already has tickets and you are adding
   another one (a late add), re-scan every existing ticket's `Blocked by` and
   acceptance scope before proposing the new ticket. If an existing regression,
   acceptance, or integration ticket should wait for the new ticket, add the
   new ticket to that ticket's `Blocked by` and extend its acceptance to cover
   the new ticket's acceptance. Show those edits to the existing tickets in the
   proposal and make them only after the human confirms. If you skip this
   rescan, the DAG will make that existing ticket ready too early: it becomes
   ready as soon as its old blockers are done, before the new ticket finishes.
   For example, on 2026-12-25 in model-distillation-v2 ticket 13 was added
   after ticket 12 but 12's `Blocked by` did not include 13, so 12 would have
   become ready without 13. This late-add backfill is the one exception to the
   "do not rewrite existing tickets" rule above: change only the affected
   `Blocked by` line and acceptance scope, and leave the rest untouched. This
   is a ticket-text rule only: no ticket is rewritten automatically, and the
   parser, `Blocked by` semantics and scheduling do not change.

   Do not write anything until the human explicitly confirms the proposal or
   asks for changes; revise and show it again until confirmed.
6. Write the confirmed tickets locally. For a confirmed late add, also apply
   the existing tickets' `Blocked by` and acceptance-scope backfill from the
   confirmed proposal. Create one file per ticket at
   `.scratch/<feature>/issues/NN-<slug>.md` using the plugin Task ticket
   format: a `# NN: <title>` heading, `**What to build:**`, the mandatory
   `**Docs domain:** <domain>[, <domain>...]` line, `**Blocked by:**`,
   `**Status:** ready-for-agent`, and checkable acceptance criteria as `- [ ]`
   items under the `## 验收` second-level heading. Acceptance must use the
   `## 验收` second-level heading — not a bold paragraph such as `**验收**`.
   The automatic plan derivation also reads `## Acceptance` and, for older
   tickets, a bold `**验收**` paragraph, but a new ticket always writes
   `## 验收`. Do not create or close a parent issue, and do not create or modify
   an external work item.

   `Docs domain` is mandatory whenever this skill writes tickets. Its values are
   exactly the six documentation domains and nothing else: `runs`, `tasks`,
   `portfolio`, `verify`, `repos`, `client`. The six domains are semantic
   labels — they say which part of the Workspace a ticket affects; they do not
   promise a fixed documentation path. A ticket that touches more than one
   domain lists every domain, comma-separated (for example `runs, portfolio`);
   it does not record only its primary domain and does not add a note pointing
   at another document. There is no seventh domain and no catch-all value: when
   a change fits none of the six, stop and ask the human to revise the spec's
   domain split instead of inventing a domain.

   The documentation part of a ticket's acceptance follows the Workspace's own
   docs convention. When the Workspace has `docs/detail/<domain>.md` for a
   listed domain, it is 「只更新 docs/detail/<domain>.md 与其 .en.md」 — update
   that file and its `.en.md` sibling, and nothing else. When the Workspace has
   no such file, follow its own docs convention (`docs/prd.md`,
   `docs/design.md`, `docs/bugs/`, ...); when there is no document to update,
   write 「无文档改动」. Never create `docs/detail/` just to satisfy this rule.
   Whatever the convention, never do a per-ticket README / DETAIL sweep. A
   ticket does not touch `README.md`, `README.en.md`, `docs/DETAIL.md`, or
   `docs/DETAIL.en.md`: the Domain Lead updates the README pair once at feature
   closeout, not ticket by ticket. Self-check the acceptance before writing the
   file; if it still asks for a README / DETAIL sweep, it came from the old
   template — rewrite it to the Workspace's docs convention.

   A ticket whose acceptance requires tests to pass must also settle the test
   scope in that acceptance: either name the affected test files and include
   them in the ticket's writable paths, or state
   「本票不要求改测试，测试改动由 <票号> 负责」. Never require tests to pass while
   the write scope excludes the test files: the Worker can then only stop at
   `needs-decision`, and the integrated full verification fails.

   Verification is two layers: a Worker runs only the tests relevant to its
   change plus build/typecheck, and the Host runs the configured full
   verification after integration. A ticket's acceptance must therefore never
   require a full-suite command such as `pnpm check`: state the verification as
   the affected test files (or the narrow test command) plus build/typecheck.
   Self-check the acceptance before writing the file: if it still asks for
   「pnpm check 通过」 or the full suite, it came from the old template — rewrite
   it to the two-layer form. The full check belongs to the Host's
   post-integration verification gate (`verify` Config).

   Every write ticket's acceptance also carries the done Report reminder: the
   Worker's done Report must list at least one commit SHA in its `commits`
   field, and every listed SHA must be a real commit within
   `baseline..taskBranch` of an assigned repository. A SHA written only in
   the Artifacts or Verification prose does not count; the integrator reads
   only the `commits` field and refuses the Report with `the done Report
   lists no commits in commits`. Include a checkable acceptance item such as
   「写任务的 done Report 必须在 `commits` 字段列出至少一个
   `baseline..taskBranch` 内的 commit SHA；只写在 Artifacts 或 Verification
   叙述里不算」 so every Worker sees the requirement without a per-ticket
   patch-up.
7. Keep every ticket you just wrote as a `draft`; do not finalise it now. A
   new ticket has no `**Execution:**` field and therefore reads as `draft`: it
   is not ready and is not dispatchable. That is intended: a ticket you created
   yourself stays `draft` until the human explicitly finalises it through the
   explicit decision question below. Report the written paths, then ask the human whether
   to finalise these tickets with one explicit decision question through the native
   `ask_user_question` tool. When that tool is available, ask with one card whose
   `header` carries the explicit decision marker
   `[DL-DECISION]` (or an accepted localized marker at the start of the header,
   such as `【定稿确认】` or `【重定稿确认】`), as described in
   "Decision markers for finalisation questions" below. That question is an
   explicit decision question offered on both DSH and Feishu (dual channel):
   the same request is shown natively in DSH and mirrored to a Feishu decision
   card, and the first answer on either side wins. Only when
   `ask_user_question` is unavailable, fall back to a plain-prose question;
   plain prose reaches only this session and is never mirrored to Feishu.

   The question must list every ticket it asks to finalise in this round
   (`<feature>/<NN>` and its title) and offer at least the two options
   「定稿」 and 「先放着」 as its option labels. It asks only
   whether to finalise these tickets from `draft` to `pending`; do not add run
   authorization, permission to run, or a dispatch choice to it.

   Only after the human explicitly selects the 「定稿」 option or explicitly
   answers 「定稿」 (or gives another unambiguous explicit answer to finalise)
   in response to that marked question, call `superagent_task` once per listed
   ticket with
   `{"action": "set_execution", "feature": "<feature>",
   "task": "<feature>/<NN>", "state": "pending"}`. That moves the ticket from
   `draft` to `pending`; only then can it become ready. The earlier breakdown
   confirmation is not that approval, a ticket's own
   `Status: ready-for-agent` is not that approval, a `/workspace-dispatch`
   selection cannot stand in for it (a `draft` ticket is not selectable there),
   and choosing 「先放着」, silence, a skip, an empty or timed-out answer, or
   time passing is not approval. If the human has not explicitly chosen or
   answered 「定稿」, leave the ticket `draft`, say which tickets remain
   `draft`, and wait: never finalise on your own. Finalising only moves `draft`
   to `pending`; it is not run authorization and does not authorise or start a
   run. Keep finalisation and run authorization separate: never put
   `/workspace-dispatch`, a dispatch selection, or an authorization question
   into the finalisation question. Never write `**Execution:**` by hand, and
   never change the execution state of an existing ticket.
   Do not present `/workspace-dispatch` as the next step while any newly
   created ticket is still `draft`. If a `set_execution` call fails, report that ticket as still
   `draft` and not dispatchable.
8. Report the written ticket paths and that every new ticket is still `draft`
   and not dispatchable. The next step is the human's answer to the explicit
   decision question from step 7: the marked `ask_user_question` listing these
   tickets with at least 「定稿」 and 「先放着」 (or plain prose only when that
   tool is unavailable). Only after the human explicitly selects or answers
   「定稿」 to that question, make the `set_execution` calls from step 7;
   choosing 「先放着」, closing the question, silence, a skip, or time passing
   leaves every ticket `draft`. Finalising is not run authorization: it only
   moves the tickets to `pending` and does not start a run. Only after every
   newly created ticket is finalised to `pending`, the next step: the human
   opens the Portfolio Controller Session and issues `/workspace-dispatch`
   there (or the Host sends its separate run-authorization card when no valid
   run authorization covers the feature). This skill does not create Task worktrees,
   dispatch Workers, or start a run; it does not change the spec.

## Decision markers for finalisation questions

When you ask the human with `ask_user_question` whether to finalise or
re-finalise tickets — or any other real-time decision the Domain Lead needs
the human to settle on the spot, such as changing the scope of the current
step — set that question's `header` to `[DL-DECISION]` — the canonical
explicit decision marker. Accepted localized markers such as
`【定稿确认】`, `【重定稿确认】`, `【需要你拍板】`, `【待用户确认】`,
`【需要用户拍板】`, `[Decision needed]`, `[Needs your decision]` or
`[Finalization decision]` also work when they start the `header`. Put the
marker only in `header`, never only in the question body, option labels or
ids: the Host inspects only `header`, so an unmarked question never reaches
Feishu.

A marked question is an explicit decision question on both channels: the
native DSH question stays, a Feishu decision card carries the same request,
the first answer on either side wins, and the other side is settled. A
finalisation question must list the tickets it asks to finalise and offer at
least the options 「定稿」 and 「先放着」. Only an explicit 「定稿」 choice or
answer is consent; 「先放着」, silence, a skip, an empty or timed-out answer,
or time passing is not. Finalising only moves those tickets from `draft` to
`pending`; it is not run authorization, and a finalisation question never
includes `/workspace-dispatch`, a dispatch choice, or an authorization
question. If the human has not explicitly chosen or answered 「定稿」, leave
the tickets `draft`.

Ordinary grill, clarification, candidate-selection and initialisation
questions must not carry the marker: leave their `header` plain so they stay
DSH-only. Persistent decisions — a `needs-decision` ticket, run
authorization, a major repair request, and similar durable human decisions —
still go through `superagent_task` `request_human_decision` with a stable
topic and the four written lines (what to decide, why now, my
recommendation, how to reply), or the existing Feishu authorization/decision
cards and controller; never use the marked `ask_user_question` for those.
The marked native question is the dual-channel entry only for the DL's
real-time decisions above; `request_human_decision` remains the explicit
entry for persistent human decisions. A plain conversation question only
reaches this session; it never notifies Feishu.

Boundary: local `.scratch/<feature>/issues/NN-*.md` is the only ticket store.
Never call Gitee APIs, never create Gitee work items or PRs, and never read or
write an external issue tracker or require Gitee credentials.
