---
name: workspace-run
description: Run one feature's Superagent Task graph after the human explicitly invokes /workspace-run or /workspace-implement-spec; the Host schedules and integrates Workers.
disable-model-invocation: true
user-invocable: true
---
# Workspace run

> **Authorization boundary:** only the Portfolio Controller Session may authorize
> a run and dispatch an orchestrator. A planning Session cannot issue a run
> grant (`superagent_run` issue / delegate / start is refused with
> `controller-authorization-required`) and cannot call `superagent_worker`
> (`PLANNING_WORKER_FORBIDDEN`). This planning-Session skill is retained only
> until the unified dispatch command lands: do not call `superagent_run` from a
> planning Session; tell the human to hand the feature to the Portfolio
> Controller. The Host loop below applies to the Portfolio Controller's
> delegated orchestrator.

This is the `workspace-run` skill. It runs one feature's Task graph in the
Workspace through the plugin's deterministic Host loop. You are the planning
Session: you prepare each Task Packet input, and the Host decides order,
concurrency, retries, integration, and records. You never write implementation
yourself. `workspace-implement-spec` is a thin alias for the same loop: both
names use this same procedure, the same Host `superagent_run` state, and the
same one-shot human authorization.

1. Choose one feature. A human invocation of `/workspace-run` or its thin
   alias `/workspace-implement-spec` authorizes one feature. Use the feature
   named by the human. If the Workspace has exactly one
   `.scratch/<feature>/issues` directory, that feature is the only choice;
   with several features, ask the human which one to run and pass that exact
   name. The run stops rather than crossing features. If the human has not
   explicitly invoked `/workspace-run` or `/workspace-implement-spec`, stop.
2. Recover interrupted work first. If a Host restart or plugin reload left any
   Task `running` with a Worker reference, call `superagent_recover` for this
   feature before preparing a new plan. Recovery reads each Worker Session's
   final structured Report: a valid Report is recorded (`done` -> `review`),
   an invalid or missing one fails the Task, and the scene is preserved.
   Recovery never dispatches a Worker, merges, rolls back, cleans up, or
   changes triage Status; report every follow-up condition it returns to the
   human instead of continuing on its own.
3. Prepare the plan. Read the feature's Task tickets with `superagent_task`
   (`list`/`readiness`). For every pending Task that could become dispatchable,
   build a Task Packet input from the ticket and the Workspace facts: `task`,
   `goal`, `acceptance` (non-empty), `nonGoals` (non-empty), `readOnly` when
   explicitly read-only, `repos` with writable paths/modules and test
   environment or evidence, optional confirmed `facts`, and `permissions`.
   A read-only Task lists no writable paths and no writable modules. Every
   ticket carries a mandatory `**Docs domain:** <domain>[, <domain>...]` line
   over the six documentation domains (`runs`, `tasks`, `portfolio`, `verify`,
   `repos`, `client`); a ticket that touches several domains lists each one
   comma-separated. Its documentation acceptance is
   「只更新 docs/detail/<domain>.md 与其 .en.md」 for every listed domain, never
   a README / DETAIL sweep: `README.md`, `README.en.md`, `docs/DETAIL.md`, and
   `docs/DETAIL.en.md` are updated once by the planning Session at feature
   closeout, not per ticket. Do not widen a ticket to add a README update;
   report a newly written ticket whose acceptance still asks for a sweep
   instead of dispatching it. When a ticket's acceptance requires tests to
   pass, its writable paths must name the affected test files or the ticket
   must say 「本票不要求改测试，测试改动由 <票号> 负责」; if it does neither, stop
   and report that ticket to the human instead of dispatching a Task that
   cannot pass. These template rules apply to tickets written from now on; do
   not rewrite an existing ticket's acceptance to retrofit them. Missing
   resources or facts stay missing; do not invent them.
   Optionally add a `repair` object to a Task's plan to pre-authorize the one
   bounded repair after that Task's first non-done Report. A repair may add
   missing confirmed Context record references in `facts` (ids that already
   exist as human-confirmed records in `docs/notes/context.md`) and may set
   `reEnsureWorktrees: true` to re-ensure the Task worktrees already assigned
   by the plan. It cannot change the goal, acceptance criteria, non-goals,
   permissions, tools, repositories, read-only mode, or write boundaries; do
   not try to widen them through a repair. If the needed repair would require
   new authorization, leave `repair` out rather than inventing authority.
4. Delegate the loop once. Call `superagent_run` with
   `{"action": "delegate", "feature": "<feature>", "plan": [...]}` (omit
   `feature` only when there is a single feature). The Host issues a durable run
   grant, spawns one Run Orchestrator child Session bound to it, and returns
   immediately with the orchestrator Session id, its name and the grant id. The
   orchestrator Session's cwd is `.scratch/<feature>/` (not the Workspace
   root): the DSH AGENTS.md chain then carries the feature-level
   `.scratch/<feature>/AGENTS.md` along with the Workspace-level `AGENTS.md`.
   Its Workspace resolution still uses the grant root, not this cwd, and the
   Worker cwd is unchanged (the task worktree). In the Host's subagents column
   the orchestrator is labelled `Orchestrator · <feature>` (`编排者 · <feature>`
   on a Chinese Host) and each Worker is labelled `Worker · <taskId>`; their
   spawn names keep the `orchestrator-` and `worker-` prefixes, so the path and
   hover origin card show the hierarchy.
   Do not call action `start` for the orchestrator's grant yourself and do not call
   `superagent_worker` directly, schedule, or confirm each Worker yourself. The
   orchestrator runs the same `superagent_run` loop under the grant with the
   Task Packet plan you delegated unchanged: the Host creates task worktrees,
   validates Task Packets, dispatches Workers up to the configured per-run
   concurrency, the Host-wide `worker.globalMaxConcurrent` cap, and DSH
   capacity, collects Reports, integrates done Tasks, updates tickets
   and Context records, and after a non-done Report applies at most one
   pre-authorized bounded repair (the plan's `repair`) and one automatic
   re-dispatch with the repaired, re-validated Task Packet. The old Report,
   worktrees, branches, and scene are preserved. Without an applicable repair,
   or if the repair needs new authorization, the Host stops and preserves the
   scene. A live run holds a feature-level activity lease (Workspace root +
   feature), so a recovery or overlapping start for the same feature during the
   run is refused; different features of one Workspace can run in parallel.
   Dispatch over `worker.globalMaxConcurrent` queues with a readable wait reason
   instead of failing.
   You have definition authority; the orchestrator dispatches Workers, integrates
   their results and performs this feature's overall review (scheduling belongs
   to the Portfolio Controller), but cannot create tickets, change
   acceptance criteria or permissions, write Context authority, use review
   `findingTasks` to create tickets, or close external issues. Do not ask it to
   widen the plan; a changed scope, acceptance criterion, or permission boundary
   needs a new explicit `/workspace-run` from the human.

   Verification has two layers. A Worker runs only the tests relevant to its
   change plus build/typecheck and writes the actual commands and results in
   its Report's Verification; the Host does not parse those commands. After
   each successful integration the Host itself runs the plugin Config's
   `verify.repos[<repo slot>]` command (its own timeout) in that repository's
   requirement worktree — by default after every ticket, or once at closeout
   after all integrations and before the overall review when Config sets
   `verify.timing: closeout`. On failure or timeout the ticket becomes
   `blocked`, the run stops with reason `verification-failed`, and the merged
   commits and scene are preserved without automatic rollback; the failure
   names the repository and command. Only an explicit ticket-body
   `**Verify:** skip — <reason>` skips that ticket's post-integration
   verification (an unexplained skip still runs). After the next explicit
   `/workspace-run`, the Host re-runs only verification for such a blocked
   ticket: no Worker is dispatched again. Report the failure and preserved
   scene to the human instead of rolling anything back.

   The done Report convention for a write Task: its `commits` field must list
   at least one commit SHA, and every listed SHA must be a real commit within
   `baseline..taskBranch` of an assigned repository. A SHA written only in
   the Artifacts or Verification prose does not count; the integrator reads
   only the `commits` field and refuses the Report with `the done Report
   lists no commits in commits`. Put this requirement into the Task Packet
   acceptance you render (the delivery contract also repeats it) instead of
   relying on a per-ticket patch-up; a ticket newly written from the
   `workspace-to-tickets` template carries the same reminder in its
   acceptance criteria.

   Tickets written from the old template may still carry acceptance wording
   that demands the full suite (`pnpm check 通过`) and a repository
   `testEnvironment` such as `mise exec -- pnpm check`. Do not edit the ticket
   and do not pass that wording on as a full-suite Worker command: in the plan
   acceptance render the item in the two-layer form (the Worker runs the
   change-relevant tests plus build/typecheck; the full check is what the Host
   post-integration verification gate runs from `verify` Config), and set
   `testEnvironment` to the environment or command for those change-relevant
   tests only. Never put the full-suite command in `testEnvironment`. A ticket
   newly written from the ticket template already states the two-layer form
   and never asks for a full `pnpm check` (see `workspace-to-tickets`).

   The run needs two subagent levels: the orchestrator is a child Session at
   delegation depth 1 and it dispatches Workers at depth 2. The Host profile's
   `subagent.maxDepth` must therefore be at least 2 (DSH defaults to 1). The
   plugin respects the Host limit and does not raise it; with insufficient
   depth, `delegate` returns the readable error `subagent-depth-insufficient`
   instead of failing silently.

   Integration is asynchronous. The delegated run submits task-worktree,
   merge, and verification requests to the Workspace serial integration queue
   and keeps scheduling other ready work instead of waiting. When no Worker
   is in flight and only queue requests remain, its `superagent_run` call
   returns `status: "waiting-integration"`: the run is suspended and its grant
   stays valid (never revoked at a suspension). When a queue request finishes,
   the Host sends the orchestrator Session a wake message naming that grant;
   the orchestrator then calls `superagent_run` with
   `{"action": "start", "grantId": "<same grant>"}` to continue. A repeated
   wake or repeated start is idempotent: do not issue a new grant, do not
   change the delegated plan, and do not repeat an integration or a Worker
   dispatch yourself. A `waiting-integration` result is not a terminal run
   result, so do not close out or record the overall review from it.

   The overall review is a Host hard check, not a prompt expectation. After
   every Task is done and integrated, if the feature has no current `pass`
   overall review the Host does not report the run as `completed`: it returns
   `status: "waiting-review"`, keeps the grant valid, and sends the orchestrator
   a `SUPERAGENT_REVIEW_REQUIRED` message telling it to perform the overall
   review now. The orchestrator must do that before anything else; recording a
   `pass` review makes the Host close the run as `completed`, while a `findings`
   verdict marks it `needs-decision` and surfaces a `run-needs-decision:<feature>`
   row in `need_you` (no Task ticket is created automatically). A run that stops
   mid-way on a failed or blocked Task performs no review and goes straight to
   `stopped`, with the failed ticket's scene preserved in `need_you`.
5. Stay free and report the handoff. After `delegate` returns, tell the human
   the orchestrator Session (its name or id) and the grant id, and that the run
   continues in that Session while this conversation stays free. The run result
   is not returned to your turn. When you need the current state, call
   `superagent_task` action `need_you` (each person-stage item is there,
   including an `orchestrator-failure:<feature>` row that says to re-authorize
   or retry) or `superagent_run` action `status`. When the run has stopped,
   name the stop reason, the Task, and the preserved scene
   (worktrees/branches/reports), then wait for the human. Do not start another
   run without a new explicit `/workspace-run` or
   `/workspace-implement-spec` invocation. Never claim a Task is done unless
   the Host integrated and recorded it as done.

   If the human asks to stop a live run, call `superagent_run` with
   `{"action": "stop", "feature": "<feature>"}` (soft is the default when
   `mode` is omitted: no new Task is dispatched and running Workers finish) or
   explicitly with `"mode": "hard"` when the human asks to cancel the running
   Workers. A hard stop cancels their activations through ancestor authority
   and moves the running Tickets to `blocked` with the task-branch commits and
   scene preserved; it never records `failed`. Stopping never auto-resumes the
   run: after it ends, wait for a new explicit invocation. The human can also
   use the panel's stop block, which offers the same two modes (soft default).
6. Close out the run once the delegated run has finished. The Host hard-checks
   this feature's overall review: the orchestrator performs it (only that can
   turn a `waiting-review` run into `completed`), and a missing `pass` review
   means the run is not complete. The orchestrator calls `superagent_review`
   `status`, then `record` (verdict pass, or findings with findings text) or
   `auxiliary` for the official read-only auxiliary reviewer. The planning Session
   is no longer required to perform or record that review. A `findings` verdict
   is reported as `need-human`; it is not a pass and does not create tickets.
   When you need the closeout, call `superagent_review` with
   `{"action": "status", "feature": "<feature>"}` and report its human-readable
   closeout to the human: completed Tasks, unresolved items, unrepaired bug
   tickets (ticket id, title, and `Regression of` target), external issues
   attached to locally fixed bug tickets that are closeable, preserved
   worktrees/branches, and the next actions that need a human. Do not repeat the
   bug list ticket by ticket. Closing an external issue always needs explicit
   human authorization and only the planning Session may call `close_issues` (an
   orchestrator call is refused with `ORCHESTRATOR_REVIEW_ACTION_FORBIDDEN`):
   call `superagent_review` with
   `{"action": "close_issues", "feature": "<feature>",
   "closeIssues": [{"task": "<feature>/<NN>", "platform": "...",
   "ownerRepo": "...", "number": "..."}]}` for the issues the human selected, or
   with `"closeAllCloseable": true` only after the human explicitly approves the
   whole closeable batch. Without that authorization nothing external changes,
   and never close an issue attached to an unfinished bug ticket. If every Task
   is done and integrated, the single overall code review is performed exactly
   once: the orchestrator may call `superagent_review` with
   `{"action": "record", "feature": "<feature>", "verdict": "pass" | "findings",
   "summary": "...", "findings": [...]}` (findings text only; the orchestrator
   cannot pass `findingTasks`) or with
   `{"action": "auxiliary", "feature": "<feature>"}`. The planning Session may still
   perform the review itself and then use `record` (with `findingTasks` to
   create new Task tickets for findings, which only the planning Session may do) or
   `auxiliary`. Every ticket created from `findingTasks` carries the same
   mandatory `**Docs domain:**` line and the domain-detail documentation
   acceptance as any other ticket. Never claim a pass while findings exist,
   never create a Review Task, and do not record the review before every Task
   is done and integrated.
   New Tasks reopen the review; report them instead of claiming the feature is
   all done.
   The orchestrator reports its state by putting a `SUPERAGENT_REPORT` line in
   its final answer: `SUPERAGENT_REPORT completed` after a recorded review
   pass, `SUPERAGENT_REPORT need-human` when a ticket waits for a person
   (other features keep running), and `SUPERAGENT_REPORT failed` when the run
   stopped or failed. The Host parses that line and delivers the report to the
   Session that authorized the run (always the Portfolio Controller Session);
   no messaging tool is needed and the
   orchestrator never chooses a recipient. Those reports are notifications, not
   a new authorization. A duplicate report is harmless. If the final answer has
   no valid report line after a terminal run, the Host records an
   `orchestrator-report-missing:<feature>` need_you row with the actual closing
   text.
 Preserve review history in the Workspace review file and do not
   duplicate a recorded cycle. Final PR/merge remains with the human; do not
   open a PR, push, or merge a trunk branch.
7. Keep the authorization boundary. The run does not change scope, acceptance
   criteria, or permissions to get past a stop, and it does not mark Context
   records as human-confirmed. It does not open a PR, push, merge a trunk
   branch, or publish; the final PR/merge stays with the human. To inspect state
   without starting work, call
   `superagent_run` with `{"action": "status"}`.
