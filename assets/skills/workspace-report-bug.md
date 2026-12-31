---
name: workspace-report-bug
description: Turn one human-reported bug into a local bug Task ticket with the embedded diagnosis protocol and a Regression of link; never push or mutate an external issue unless explicitly asked.
disable-model-invocation: true
user-invocable: true
---
# Workspace report bug

This is the `workspace-report-bug` skill. It turns one human-reported bug into
one local Task ticket that a fix Worker can pick up. The human starts it by
explicitly invoking `/workspace-report-bug`; the model and Workers never start
it or create bug tickets on their own. The default is local-only: reporting a
bug writes a Workspace ticket and never pushes anywhere. Only a separate,
explicit human request may push that ticket to one Gitee, GitHub, or GitLab
issue; ticket creation itself never calls an external tracker.

The same skill also imports one existing external issue when the human asks for
it: the Host fetches the issue read-only, the Domain Lead judges it, and only
an explicit human confirmation writes a local bug ticket or a wontfix record.

You are the Domain Lead bound to one Workspace. Workers never run this skill.

1. Confirm the invocation and the Workspace. Stop, and say why, unless the
   human explicitly invoked `/workspace-report-bug` in this Session and this
   Session is bound to a Workspace.
2. Choose exactly one feature. Look for feature directories under `.scratch/`
   (a directory with `spec.md` or `issues/`). One: use it. Several: list them
   and ask the human to pick one with one `ask_user_question` card (or one
   prose question when that tool is unavailable). Never cross features.
3. Identify the originating Task for `Regression of`. It is the Task whose
   delivered work later showed the bug. Call `superagent_task` with
   `{"action": "list", "feature": "<feature>"}` when you need to confirm the
   ticket id and execution state. The target must exist and its execution must
   be `done`; a `running`, `review`, `blocked`, `needs-decision`, `failed`, or
   `pending` Task is not accepted. If the origin truly cannot be traced, use
   the explicit `无` value only together with a recorded discovery source: say
   who found the bug, when, and where (a human report, a failed verification, a
   user session, or another concrete source). Never invent a target and never
   reopen or change the original done Task.
4. Collect the report from the human. You need a concise title, the phenomenon,
   reproduction steps, the expected behavior, and the actual behavior. Ask for
   missing facts instead of guessing; a reproduction can be "unknown" only when
   the human says so, and the known facts still belong in the ticket. Run the
   compact diagnosis protocol in this skill to sharpen the report. Diagnosis is
   not a hard gate: if the root cause is not found, create the ticket anyway
   and record what was observed and which hypotheses were ruled out.
5. Show near-duplicate tickets before writing. Call `superagent_task` with
   `{"action": "bug_matches", "feature": "<feature>", "title": "<title>",
   "phenomenon": "<phenomenon>", "regressionOf": "<feature>/<NN>"}` (or `无`).
   Present the returned candidates to the human, with tickets that share the
   same `Regression of` first and title/phenomenon text similarity after that.
   This hint only informs the decision; the human chooses whether to create a
   new fix Task or append to an existing one, and creation is never blocked.
6. Create the local bug Task ticket. Call `superagent_task` with
   `{"action": "report_bug", "feature": "<feature>", "title": "<title>",
   "phenomenon": "<phenomenon>", "reproduction": "<steps>",
   "expected": "<expected>", "actual": "<actual>",
   "regressionOf": "<feature>/<NN> or 无", "discoverySource": "<source when
   Regression of is 无>"}`. The Host validates the regression target, writes
   `.scratch/<feature>/issues/NN-<slug>.md` with `**Kind:** bug`,
   `**Regression of:**`, `**Status:** ready-for-agent`, and an empty
   `**Blocked by:**`, and returns the ticket plus the near matches. Before the
   call, choose the ticket's mandatory
   `**Docs domain:** <domain>[, <domain>...]` from the same six documentation
   domains as `/workspace-to-tickets` (`runs`, `tasks`, `portfolio`, `verify`,
   `repos`, `client`), listing every domain the fix will touch comma-separated
   (for example `verify, tasks`). These six are semantic labels, not a promise
   of a fixed documentation path; no other value is valid, so do not invent a
   seventh domain. The Host-written head does not carry that field, so add the
   one header line to the returned ticket and change nothing else in it. Its
   documentation acceptance follows the Workspace's own docs convention: when
   the Workspace has `docs/detail/<domain>.md` for a listed domain, it is
   「只更新 docs/detail/<domain>.md 与其 .en.md」; otherwise follow that
   Workspace's own docs convention, or write 「无文档改动」 when there is no
   document to update. Never create `docs/detail/`. Never a README / DETAIL sweep:
   `README.md` / `README.en.md` are updated once by the Domain Lead at
   feature closeout. Do not write the ticket body by hand and do not
   write `docs/bugs/`: the Task ticket is the single source of truth for this
   bug.

   **Bug tickets are often late adds.** When a bug ticket joins a feature that
   already has tickets, apply the same late-add rescan as
   `/workspace-to-tickets`: re-scan every existing ticket's `Blocked by` and
   acceptance scope; if an existing regression, acceptance, or integration
   ticket should wait for this bug's fix, add the new bug ticket to that
   ticket's `Blocked by` and extend its acceptance to cover the bug fix's
   acceptance. Show those edits to the existing tickets to the human and make
   them only after the human confirms. If you leave them unchanged, the DAG
   makes that existing ticket ready too early: it becomes ready as soon as its
   old blockers are done, before the bug fix. This never reopens or edits the
   original done Task. Only the affected `Blocked by` line and acceptance
   scope change; parser, `Blocked by` semantics and scheduling do not change,
   and no ticket is rewritten automatically.

   The returned ticket has no `**Execution:**` field, so it reads as `draft`:
   it is not ready and is not dispatchable, and it stays `draft` until the
   human explicitly finalises it through the explicit decision question
   below. After adding the
   `**Docs domain:**` line to the returned ticket, report the ticket and ask the human whether
   to finalise it with one explicit decision question through the native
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
   (for example `<feature>/<NN>` and its title) and offer at least the two
   options 「定稿」 and 「先放着」 as its option labels. It asks
   only whether to finalise these tickets from `draft` to `pending`; do not
   add run authorization, permission to run, or a dispatch choice to it.

   Only after the human explicitly selects the 「定稿」 option or explicitly
   answers 「定稿」 (or gives another unambiguous explicit answer to finalise)
   in response to that marked question, call `superagent_task` with
   `{"action": "set_execution", "feature": "<feature>",
   "task": "<feature>/<NN>", "state": "pending"}` to finalise it. The
   confirmation that authorised creating the ticket is not that approval, and
   choosing 「先放着」, silence, a skip, an empty or timed-out answer, or time
   passing is not approval either. Never write `**Execution:**` by hand, and
   never finalise a ticket unless the human explicitly chose or answered
   「定稿」 to that question: leave it `draft`, say which ticket remains
   `draft`, and wait. Finalising only moves the ticket from `draft` to
   `pending`; it is not run authorization and does not authorise or start a
   run. Keep finalisation and run authorization separate: never put
   `/workspace-dispatch`, a dispatch selection, or an authorization question
   into the finalisation question.
   Do not present `/workspace-dispatch` as the next step while the new bug
   ticket is still `draft`; if the call fails,
   report that it remains `draft` and is not dispatchable.

7. Import an external issue only when the human explicitly asks to pull one in.
   Accept a Gitee (first), GitHub, or GitLab issue URL, or
   `<owner>/<repo>#<number>` for the repository worktree named with `repo`.
   a. Call `superagent_task` with `{"action": "import_issue_preview",
      "feature": "<feature>", "issue": "<url or owner/repo#number>", "repo":
      "<worktree slot when the reference is short>"}`. The Host resolves the
      platform, owner/repo, and number, reads the issue title, body, and author
      metadata through the same credential resolver and HTTP transport as
      `push_issue`, and returns a content-bound `approvalToken`. Only the first
      post is fetched; set `includeComments: true` only when the human asks for
      comments. Preview is read-only and reports an issue that is already
      imported instead of fetching or duplicating it.
   b. Read the relevant code or documents yourself and judge whether the issue
      is really a problem. Return a verdict of `yes`, `no`, or
      `needs-more-info` with reasoning and at least one concrete code or
      document reference (for example `src/task-tools.ts:517` or
      `docs/DETAIL.md`). Do not restate the issue; the Host rejects a verdict
      that only copies the title or body.
   c. Show the fetched issue, your verdict, the reasoning, and the references to
      the human. Ask explicitly whether to write. A verdict, a preview, or a
      tool call is not human confirmation; only an explicit yes from the human
      counts.
   d. On `needs-more-info`, ask the human for the missing facts and stop:
      nothing is written. After the answer, preview again before judging.
   e. Only after that explicit confirmation call `superagent_task` with
      `{"action": "import_issue_apply", "feature": "<feature>", "issue": "<same
      reference>", "verdict": "yes|no", "reasoning": "<why>", "references":
      ["<code or document path>"], "approvalToken": "<token from preview>",
      "confirmed": true}`. Use `regressionOf` only when a done Task is known;
      otherwise the ticket records `Regression of: 无` with the external issue as
      the discovery source. A `yes` writes one local bug ticket with
      `**Kind:** bug` and `**External:** <platform>:<owner>/<repo>#<number>
      <url>` in the head, plus the verdict and references. That ticket is also
      created as `draft`: after `import_issue_apply` returns it, report it and
      ask the human whether to finalise it with the same marked
      `ask_user_question` explicit decision question (dual channel: DSH and
      Feishu, first answer wins), listing this ticket and offering at least
      「定稿」 and 「先放着」; only when that tool is unavailable, fall back to
      a plain-prose question. Only after the human explicitly selects or
      answers 「定稿」 in response to that marked question, call
      `superagent_task` with
      `{"action": "set_execution",
      "feature": "<feature>", "task": "<feature>/<NN>", "state":
      "pending"}` to finalise it; the import confirmation is not that
      approval, and choosing 「先放着」, silence, a skip, an unanswered
      question, or time passing is not either. Finalising only moves the
      ticket from `draft` to `pending` and is not run authorization: do not
      put `/workspace-dispatch`, a dispatch choice, or an authorization
      question into the finalisation question, and do not present
      `/workspace-dispatch` as the next step until it is `pending`. While the
      human has not explicitly chosen or answered 「定稿」, leave it `draft`.
      A `no` writes one
      local `.scratch/<feature>/wontfix/` decision record with the reasoning and
      references and creates no ticket. If the issue content changed since the
      preview, the Host refuses the stale token; preview and ask again.
   f. Idempotency: the same `platform + owner/repo + number` never produces a
      second ticket or a second wontfix record. The Host reports the existing
      record instead. A `yes` import is refused while a wontfix record exists;
      the human must decide to remove or supersede that record first.
   g. Never mutate the external issue. Import only reads it: no label, comment,
      assignment, close, reopen, or state change, and no work item API. The
      external issue remains a collaboration source; the local ticket or
      wontfix record is the local record.
8. Push to an external issue only when the human explicitly asks for it in this
   Session. Name the target repository worktree when the Workspace has several
   (`WORKSPACE.md` slot). Call `superagent_task` with
   `{"action": "push_issue", "feature": "<feature>", "task": "<feature>/<NN>",
   "repo": "<worktree slot>"}`. The Host reads that repository's Git remote and
   detects Gitee, GitHub, or GitLab plus `owner/repo` from SSH (`git@host:...`,
   `ssh://git@host/...`) or HTTPS remotes. It resolves the token from the DSH
   credentials store or its environment layers (for example `GITEE_TOKEN`,
   `GITEE_ACCESS_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN`, `GITLAB_TOKEN`,
   `GLAB_TOKEN`) and falls back to an existing `gitee`, `gh`, or `glab` CLI
   login. It creates one issue and writes
   `**External:** <platform>:<owner>/<repo>#<number> <url>` into the ticket
   head. The issue body contains only the ticket title, phenomenon,
   reproduction steps, expected vs actual behavior, and originating Task.
   Pushing the same ticket to the same repository again updates the recorded
   issue instead of creating a duplicate; multiple `External` entries are
   allowed for different repositories. Never store a token in the ticket, the
   repository, or a message. If the credential or its issue-write permission is
   missing, report exactly which credential and permission are missing and do
   not claim success.
9. Report the written ticket path, any external issue link or wontfix record,
   and that every newly created ticket is still `draft` and not dispatchable;
   ask the human whether to finalise it (step 6 and step 7e). When asking whether to finalise in step 6 and step 7e, use the explicit decision question
   described in "Decision markers for finalisation questions" below: the
   marked `ask_user_question` listing the tickets to finalise and offering at
   least 「定稿」 and 「先放着」, or plain prose only when that tool is
   unavailable. Only after the human explicitly selects or
   answers 「定稿」 to that question, finalise it to `pending` with
   `superagent_task` `set_execution`; then the next step: ask the Portfolio
   Controller to delegate the fix Task through the existing loop (a Domain
   Lead cannot authorize a run). Finalising only moves the ticket from
   `draft` to `pending` and is separate from run authorization: the
   finalisation question never includes `/workspace-dispatch`, a dispatch
   choice, or an authorization question, and choosing 「先放着」, silence, a
   skip, an unanswered question, or time passing is not consent. Do not
   present `/workspace-dispatch` as the
   next step while any newly created ticket is still `draft`. The original
   done Task stays done. The human confirms the fix and
   closes the bug after the regression evidence is recorded; this skill does
   not dispatch a Worker, start a run, integrate, or close anything, and it
   never closes or changes the state of an external issue or a work item.
   After the fix, the `superagent_review` closeout lists the still-open external
   issues of locally fixed bug tickets; close them only when the human
   explicitly selects them or approves the whole closeable batch, through
   `superagent_review` action `close_issues`. Only the Domain Lead may call
   `close_issues`; the orchestrator is refused. Without that authorization,
   nothing external changes.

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

## Embedded diagnosis protocol

Use this compact protocol for the report and keep the results in the ticket.
It is the plugin's own protocol and does not reference or depend on any
external bug-diagnosis skill; edit it here when the plugin needs a different
version.

1. **Reproduce** — minimize the reproduction steps. Record the exact inputs,
   environment, and the smallest sequence that still shows the bug, or state
   precisely why it cannot be reproduced yet.
2. **Locate layer** — classify where the failure most likely lives:
   configuration, contract/spec, implementation, or environment. Name the
   repository, module, document, or command that points to that layer.
3. **Root-cause hypothesis** — state one falsifiable hypothesis, plus the
   alternatives already excluded and the evidence for each exclusion.
4. **Minimal verification** — describe the smallest change or probe that would
   confirm or refute the hypothesis. Do not make the fix here.
5. **Fix scope** — bound the likely fix: which repository, module, and write
   paths must change, what must not change, and which regression check proves
   the fix. This scope feeds the fix Task Packet.

Diagnosis informs the fix Task; it never replaces the fix Task's own
verification, and it does not block creating the ticket when a step is unknown.
The fix Task's Task Packet carries this same protocol and requires its done
Report to contain a `reproduction:` verification entry (the observed pre-fix
result) and a `post-fix:` entry (the result of the same reproduction steps after
the fix). The fix cannot reach `done` without both.

## Boundaries

- Only a human invocation creates a bug ticket. A Worker that finds a problem
  during its own Task cannot create a ticket; it records the problem in its
  Report `unresolved` field and the Domain Lead brings it to the human.
- Do not reopen, edit, or change the execution state of the original done Task.
  The fix Task references it through `Regression of`.
- Do not write to `docs/bugs/` or keep a second bug record. The local
  `.scratch/<feature>/issues/` Task ticket is the only source of truth.
- Never push automatically: creating the ticket, listing matches, and diagnosis
  are local-only. Only the human-triggered `push_issue` action may create or
  update an external issue, and only for the ticket the human named.
- Never import automatically: `import_issue_preview` is the only read and
  `import_issue_apply` must not be called without the human's explicit
  confirmation, `confirmed: true`, and the preview `approvalToken`. A
  `needs-more-info` verdict writes nothing.
- Import never mutates the external issue: do not add labels or comments,
  assign, close, reopen, or change its state, and do not call work item APIs.
  The import only reads the first post unless the human explicitly asks for
  comments.
- Do not close, reopen, label, assign, or otherwise change the state of an
  external issue, and do not call Gitee/GitHub/GitLab work item APIs. An
  update refreshes the title/body of the already recorded issue only.
- Do not write a token to the repository, the ticket, a Report, or a log. Let
  the Host resolve it from DSH credentials, the environment, or an existing
  CLI login.
- Do not create the fix Task's worktree, dispatch Workers, start the run, or
  perform the fix yourself.
