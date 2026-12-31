---
name: workspace-dispatch
description: The one human /workspace-dispatch command. In the Portfolio Controller Session it authorizes one or several (workspace, feature) items through the batch record — with no arguments via a multi-select ask_user_question card of known requirements, with arguments via {workspace}.{feature} short ids that use the Workspace title, not a directory path. In a bound Domain Lead Session it only hands one ready requirement to the controller and authorizes nothing.
disable-model-invocation: true
user-invocable: true
---
# Workspace dispatch

This is the `workspace-dispatch` skill. It replaces the removed
`/workspace-implement-spec`, `/workspace-run` and `/workspace-batch` commands:
those names no longer exist and must not be invoked or explained as available.
`/workspace-dispatch` is the one human command that authorizes work for the one
persistent Portfolio Controller Session. Single and batch are the same command:
selecting one requirement writes a one-item batch record, selecting several
writes a multi-item batch record. Both use the same Host-owned batch record,
its 24 hour expiry and its revoke semantics.

This skill is human-invocable only (`disable-model-invocation: true`): the
model cannot schedule anything by itself. Who may use it, and what it does,
depends on the Session:

- In the Portfolio Controller Session it is the authorization evidence for the
  batch flows below, and only the controller issues run grants.
- In a Domain Lead Session bound to a Workspace, `/workspace-dispatch` never
  authorizes a run: with one requirement argument it only hands that
  requirement to the Portfolio Controller (see "Domain Lead Session: hand one
  requirement to the controller" below). Authorization still belongs to the
  controller.
- Every other Session (an orchestrator, a Worker, an ordinary Session, or a
  Domain Lead that is not bound to a Workspace) must not authorize or hand off
  anything. Tell the human to open the Portfolio Controller Session, or the
  Workspace's Domain Lead for a handoff.

The human invocation of `/workspace-dispatch` in the Portfolio Controller
Session is the authorization evidence. The Host validates it from the
controller Session's log and consumes its sequence: a replayed, model-invented
or already-consumed call without a fresh human invocation is refused with
`human-invocation-required` / `human-invocation-consumed`. The numbers and
names in the invocation are the human's words; never widen the list, add a
pair the human did not choose, or guess a Workspace root. An invocation in a
Domain Lead Session is not authorization evidence for anything; it can only
request the one-requirement handoff below, and the controller still decides
whether to authorize that requirement.

## Domain Lead Session: hand one requirement to the controller

A Domain Lead Session is bound to one Workspace and has no run or batch
authority. There `/workspace-dispatch <feature>` (or
`/workspace-dispatch <workspaceTitle>.<feature>` for its own Workspace) does not
authorize anything. It only calls the Host `superagent_workspace` tool with

`{"action": "run-requirement", "feature": "<feature or workspaceTitle.feature>"}`.

The Host validates that this Session is the bound Domain Lead and that the
requirement exists and is runnable (`stage === "ready"`), then queues a
`/workspace-dispatch <workspaceTitle>.<feature>` user message on the Portfolio
Controller Session. The controller still authorizes it with the normal batch
flow below; the Domain Lead issues no grant.

- Pass the argument through unchanged: a bare feature directory name, or the
  exact `<workspaceTitle>.<feature>` id for this Workspace. Never turn the
  title into a directory path, and never invent a Workspace.
- One requirement at a time. Do not use the multi-select card, `all ready`,
  `revoke`, or `superagent_portfolio` from a Domain Lead Session: those are
  Portfolio Controller flows. If no requirement is named, ask the human to
  name one.
- A successful `run-requirement` result says `handed-to-controller`. Report
  that the requirement was handed to the Portfolio Controller; do not say it
  was authorized or started. A refusal is final: report its readable reason
  and do not retry through another tool.

## Decision markers for finalisation questions

When you ask the human with `ask_user_question` whether to finalise or
re-finalise tickets (or any other transient decision that should reach both
DSH and Feishu), set that question's `header` to `[DL-DECISION]` — the
canonical explicit decision marker. Accepted localized markers such as
`【定稿确认】`, `【重定稿确认】`, `【需要你拍板】`, `【待用户确认】`,
`【需要用户拍板】`, `[Decision needed]`, `[Needs your decision]` or
`[Finalization decision]` also work when they start the `header`. Put the
marker only in `header`, never only in the question body, option labels or
ids: the Host inspects only `header`, so an unmarked question never reaches
Feishu.

Ordinary grill, clarification, candidate-selection and initialisation
questions must not carry the marker: leave their `header` plain so they stay
DSH-only. Persistent decisions — a `needs-decision` ticket, an authorization
or scope change, whether to open a repair ticket, and similar durable calls —
still go through `superagent_task` `request_human_decision` with a stable
topic and the four written lines (what to decide, why now, my
recommendation, how to reply); never use the marked `ask_user_question` for
those. A plain conversation question only reaches this session; it never
notifies Feishu.

## Portfolio Controller Session: no arguments — the multi-select card

In the Portfolio Controller Session, when the human invokes `/workspace-dispatch` with nothing after the command:

1. Call `superagent_portfolio` with `{"action": "dispatch_options"}`. It is
   read-only and returns every known requirement as
   `{ workspace, workspaceTitle, feature, ready }`: `workspace` is the full
   Workspace root, `workspaceTitle` is its display title, `feature` is the
   `.scratch/<feature>` directory name, and `ready` says whether the feature has
   a spec and at least one ready Task.
2. Ask the human with ONE `ask_user_question` call and ONE question whose
   `multi_select` is `true`. Put every returned option on that card, in a fixed
   order. The option label is user-facing: `<workspaceTitle> · <feature>`. When
   two options would have the same label (legacy duplicate Workspace titles),
   add the candidate's full Workspace root path to the label so the two
   choices cannot be confused. The option description carries the full Workspace
   root path and the ready state. The card's `selected` labels (and a `custom`
   answer) are the human's answer.
3. A skip (empty `selected` and no `custom`) is not an answer; do not
   authorize anything and report what is still required. A pending result is
   not an answer either.
4. Map the chosen labels back to their known options and call
   `superagent_portfolio` with `{"action": "batch_authorize", "items": [
   {"workspace": "<full Workspace root>", "feature": "<feature>"}, ...]}`.
   One chosen option produces a batch with exactly one item; several chosen
   options produce one batch with several items. Always pass the full Workspace
   root from `dispatch_options` — never a title, a directory basename, or a
   guess.
5. Report the returned batch id and its items to the human, then continue with
   "Open the pending items" below.

If `dispatch_options` lists no requirement, say so and do not authorize
anything. If the human's answer names something that was not on the card, ask
again instead of authorizing it.

## Portfolio Controller Session: with arguments — `{workspace}.{feature}` short ids

In the Portfolio Controller Session the text after `/workspace-dispatch` is one of three forms.

- `all ready` authorizes every feature that has a spec and at least one ready
  ticket across the known Workspaces. Call `superagent_portfolio` with
  `{"action": "batch_authorize", "allReady": true}` and do not type the pair
  list yourself. Do not pass `items` together with `allReady`.
- `revoke <batchId>` is the human revoke: see "Read progress, expiry, revoke
  and resume" below.
- Otherwise the arguments are whitespace-separated short ids of the form
  `{workspaceTitle}.{feature}` (usually written `{workspace}.{feature}`). The
  `{workspace}` part is the Workspace **title** exactly as `dispatch_options`
  lists it (`workspaceTitle`), never the directory path or its basename. The `{feature}` part is the feature
  directory name under `.scratch/`. For example
  `/workspace-dispatch feat-superagent-v2.environment-panel` names the
  Workspace titled `feat-superagent-v2` and its `environment-panel` feature.

Resolve short ids with the Host, not by guessing:

1. Call `superagent_portfolio` with
   `{"action": "dispatch_options", "shortIds": ["<token>", ...]}` (the tokens
   after the command, unchanged and in order). The result is read-only and
   returns three groups:
   - `resolved`: exactly one known `(workspaceTitle, feature)` pair matches the
     short id. It carries the full Workspace root. Authorize that item.
   - `ambiguous`: the short id matches several candidates because several known
     Workspaces share the same title (legacy duplicate titles). Do **not** fail
     and do not pick one. Do not authorize an ambiguous short id before the human has chosen one of its candidates. Ask the human with
     `ask_user_question`: one
     single-select question per ambiguous short id, whose options are that
     candidate list. Each option label (or description) must show the
     candidate's **full Workspace root path** so the path is what the human
     chooses between. Only after the human selects a candidate does it become
     an item; a skip or pending is not a selection.
   - `unresolved`: no known `(workspaceTitle, feature)` pair matches. Report
     the short id and the returned message to the human; do not authorize it,
     do not reinterpret it as a path, and do not guess a Workspace.

   If the human writes a `{workspace}.{feature}` id with a directory path in
   place of the title, it is unresolved: say the short id must use the
   Workspace title and offer the multi-select card instead.
2. Once every short id is resolved by a unique match or by the human's choice,
   call `superagent_portfolio` with `{"action": "batch_authorize", "items":
   [...]}` for all chosen items in one batch. One id = a one-item batch, several
   ids = a multi-item batch. Never call `batch_authorize` for an ambiguous
   short id before the human has chosen its candidate.
3. Report the returned batch id and its items to the human, then continue with
   "Open the pending items" below. `all ready` also continues that way.

## Authorize, then open the batch

`batch_authorize` validates every item (known Workspace root, spec present, at
least one ready ticket) before writing the batch, and returns the batch id and
its items. The Host writes the batch record into plugin data (`batches.json`);
it is the only writer of the item states. Each item starts as `pending` with
its submission time and a 24 hour deadline. Report the batch id and items to
the human. Do not claim a feature is started until the Host has returned its
grant and orchestrator.

An authorized item is still only authorized: the controller opens it. For
every `pending` item of the batch, read the feature's Task tickets and build
its Task Packet input plan (the `task` / `goal` / `acceptance` / `nonGoals` /
`repos` / `permissions` inputs the Host run loop accepts; never invent missing
resources or widen acceptance). Then call

`superagent_portfolio` `{"action": "batch_open", "batchId": "<id>", "items":
[{"workspace": "<root>", "feature": "<feature>", "plan": [...]}, ...]}`.

The Host opens one item per requested pair: it read-only re-checks the spec and
ready tickets, issues that item's own run grant (`authorizedBy` = this
Portfolio Controller Session, `workspace` = that item's root, `feature` = that
item's feature), and spawns a fresh Run Orchestrator bound to the grant. The
orchestrator Session starts at that feature's `.scratch/<feature>/` cwd (so the
feature-level AGENTS.md is in its DSH instruction chain) and resolves its
Workspace from the grant root. It records the grant id and orchestrator on the
item as `started`.

- Only items that belong to `batchId` can be opened. The Host refuses a
  `(workspace, feature)` outside the batch, an item that already started, and
  an expired or revoked item: never cross to another feature or Workspace.
- Omit `items` to open every pending item with an empty plan, or name exactly
  the pending items you prepared plans for. `batch_open` on a batch that was
  already partly started opens only what is still pending, so after a Host
  restart call `batch_status` first and then `batch_open` the remaining
  pending items with their plans.
- After `batch_open` returns, tell the human which items started, which one the
  Host refused (and why), and each orchestrator's name and grant id. Do not run
  the loop yourself and do not call `superagent_run`.

## The Host run loop the controller delegates

The delegated Run Orchestrator runs the one deterministic `superagent_run`
loop for its single feature under the controller-issued grant. This is the
same loop for every dispatched item; a batch never crosses features.

1. In the Host's subagents column the orchestrator is labelled
   `Orchestrator · <feature>` (`编排者 · <feature>` on a Chinese Host) and each
   Worker is labelled `Worker · <taskId>`; their spawn names keep the
   `orchestrator-` and `worker-` prefixes so the path and hover origin card show
   the hierarchy.
2. The Host schedules the ready frontier from Task execution / Blocked by,
   creates task worktrees, validates Task Packets, dispatches Workers up to the
   configured per-run `worker.maxConcurrent`, the Host-wide
   `worker.globalMaxConcurrent` cap and DSH capacity, collects Reports,
   integrates done Tasks, updates tickets and Task Context records, and after a
   non-done Report applies at most one pre-authorized bounded repair (the
   plan's `repair`) and one automatic re-dispatch. Without an applicable repair
   the run stops and preserves the scene (worktrees, branches, reports).
3. Prepare the Task Packet inputs for every pending Task that may become
   dispatchable: `task`, `goal`, `acceptance` (non-empty), `nonGoals`
   (non-empty), `readOnly` when explicitly read-only, `repos` with writable
   paths/modules and the test environment or evidence, optional confirmed
   `facts`, and `permissions`. A read-only Task lists no writable paths and no
   writable modules. Missing resources or facts stay missing; do not invent
   them. Every ticket carries a mandatory `**Docs domain:** <domain>[, ...]`
   line over `runs`, `tasks`, `portfolio`, `verify`, `repos`, `client`; these
   six are semantic labels, not a promise of a fixed documentation path. No
   other value is valid — do not invent a seventh domain. When the Workspace
   has `docs/detail/<domain>.md` for a listed domain, its documentation
   acceptance is 「只更新 docs/detail/<domain>.md 与其 .en.md」; otherwise follow
   the Workspace's own docs convention, and write 「无文档改动」 when there is no
   document to update. Never create `docs/detail/`. Never a per-ticket README /
   DETAIL sweep. Do not widen a ticket to add a README update; report an
   unsuitable ticket instead of dispatching it. When a ticket's acceptance
   requires tests to pass, its writable paths must name the affected test files
   or the ticket must say
   「本票不要求改测试，测试改动由 <票号> 负责」; if it does neither, stop and
   report that ticket instead of dispatching a Task that cannot pass.
4. Verification has two layers. A Worker runs only the tests relevant to its
   change plus build/typecheck and writes the actual commands and results in
   its Report's Verification; the Host does not parse those commands. After
   each successful integration the Host itself runs the plugin Config's
   `verify.repos[<repo slot>]` command in that repository's requirement
   worktree (after every ticket by default, or once at closeout when Config
   sets `verify.timing: closeout`). On failure or timeout the ticket becomes
   `blocked`, the run stops with reason `verification-failed`, and the merged
   commits and scene are preserved without automatic rollback. Only an explicit
   ticket-body `**Verify:** skip — <reason>` skips that ticket's
   post-integration verification. After the next controller authorization the
   Host re-runs only verification for such a blocked ticket; no Worker is
   dispatched again.
5. Tickets from the old template may still demand a full-suite `pnpm check` or a
   repository `testEnvironment` such as `mise exec -- pnpm check`. Do not edit
   the ticket and do not pass that wording on as a full-suite Worker command: in
   the plan acceptance render the item in the two-layer form and set
   `testEnvironment` to the environment or command for the change-relevant tests
   only. Never put the full-suite command in `testEnvironment`. A ticket newly
   written from the ticket template already states the two-layer form.
6. The run needs two subagent levels: the orchestrator is a child Session at
   delegation depth 1 and it dispatches Workers at depth 2. The Host profile's
   `subagent.maxDepth` must be at least 2. The plugin respects the Host limit:
   with insufficient depth, `delegate` returns `subagent-depth-insufficient`
   instead of failing silently.
7. Integration is asynchronous: the delegated run submits task-worktree,
   merge and verification requests to the Workspace serial integration queue and
   keeps scheduling other ready work instead of waiting. When no Worker is in
   flight and only queue requests remain, `superagent_run` persists
   `status: "waiting-integration"` and blocks (long-polls) inside the same call
   until a queue request finishes; the orchestrator turn stays open, the grant
   stays valid, and DSH's Subagents column shows running. `waiting-integration`
   is returned to the caller only on abort or after a Host restart, and it is
   never a terminal run result. After an abort or Host restart a terminal wake
   resumes the run: call `superagent_run` with
   `{"action": "start", "grantId": "<same grant>"}` to continue. A repeated
   wake or repeated start is idempotent: do not issue a new grant, change the
   delegated plan, or repeat an integration or Worker dispatch yourself.
8. The overall review is a Host hard check. After every Task is done and
   integrated, if the feature has no current `pass` overall review the Host
   keeps the run in the persisted `waiting-review` state instead of
   `completed`, keeps the grant valid, and steers the review prompt into the
   same turn of the same `superagent_run start` (delivered at the next step of
   that turn). The orchestrator calls `superagent_review` `status`, then
   `record` (verdict pass, or findings) or `auxiliary` for the official
   read-only auxiliary reviewer now, in that same turn. Only as a post-turn
   fallback, when the orchestrator ends its turn and the run is still
   `waiting-review`, does the Host send `SUPERAGENT_REVIEW_REQUIRED` as one new
   turn. Recording a `pass` review completes the run; a `findings` verdict marks
   it `needs-decision` and surfaces a `run-needs-decision:<feature>` row in
   `need_you` (no Task ticket is created automatically). A run stopped earlier
   on a failed or blocked Task performs no review and goes straight to
   `stopped`, with the failed ticket's scene preserved in `need_you`.
9. A live run holds a feature-level activity lease (Workspace root + feature),
   so a recovery or overlapping start for the same feature during the run is
   refused; different features of one Workspace can run in parallel.
   Dispatch over `worker.globalMaxConcurrent` queues with a readable wait reason
   instead of failing.
10. The orchestrator reports its state by putting a `SUPERAGENT_REPORT` line in
   its final answer: `SUPERAGENT_REPORT completed` after a recorded review
   pass, `SUPERAGENT_REPORT need-human` when a ticket waits for a person, and
   `SUPERAGENT_REPORT failed` when the run stopped or failed. The Host parses
   that line and delivers the report to this Portfolio Controller Session, which
   wakes it; no messaging tool is needed. A terminal run whose final answer has
   no valid report line produces the `orchestrator-report-missing:<feature>`
   need_you row with the orchestrator's actual closing text.
11. The orchestrator never creates or edits tickets, acceptance criteria, goals,
    non-goals, Context authority or permission boundaries, never opens a PR,
    pushes, merges a trunk branch, or publishes; the final PR/merge stays with
    the human. A changed scope or permission boundary needs a new controller
    authorization.

The controller still only schedules. It never creates or edits tickets,
acceptance criteria, goals, non-goals, Context authority or permission
boundaries; those stay with each Workspace Domain Lead and over-privileged
calls are refused.

## The durable run authority

The controller may also hold a **durable run authority**: a human-granted,
revocable, non-expiring permission covering every feature of every Workspace or
a selected set of `(workspace, feature)` pairs. Read it with
`superagent_portfolio` `{"action": "authority_status"}`. It is a second
authorization source that coexists with batches: the controller may start a
pair when the active run authority covers it **or** an authorized batch names
it (the union).

- Inside the authority scope `delegate` needs no batch at all, so do not wait
  for a `/workspace-dispatch` invocation before scheduling a pair the authority
  covers. If the pair is also a pending batch item, `delegate` marks that item
  `started` so the batch stays truthful.
- Outside the scope, the batch rules above still apply exactly.
- A pair in neither source is refused as `batch-item-not-authorized` with a
  readable reason; never retry around the refusal.
- `authority_status` is read-only. The controller can never grant, widen or
  revoke the run authority. A human does that with the human-only
  `/superagent-authority` command (status / options / grant / revoke) or the
  panel's run-authority block; the command name, scope-selection UI and granter
  identity are still spec open items, so report them as provisional rather
  than choosing an answer. Do not call the authority command yourself, do not
  invent a scope, and do not claim the authority exists when the action reports
  none.
- Revoking the run authority only stops new starts; a run that already started
  keeps its grant and continues to completion, exactly like a batch item.
- `authority_status` also returns the spec's open decisions; report them as
  still pending rather than choosing an answer.

## Automatic scheduling under the run authority

While the run authority is active, the Host schedules inside its scope without
a per-run `/workspace-dispatch` command. When this Session is idle (or cold)
the Host sweeps the authorized scope for features that have a `spec.md`, at
least one ready Task and no active run or run grant, then wakes this Session
with a message whose first line is `SUPERAGENT_AUTO_SCHEDULE`. The message
names exactly the ready pairs the Host scanned, and a
`SUPERAGENT_AUTO_SCHEDULE_PAIRS` line carries the same list as JSON for
tooling.

- Start each named pair with `superagent_portfolio` `{"action": "delegate",
  "workspace": "<root>", "feature": "<feature>", "plan": [...]}`. Read the
  feature's tickets and Workspace documents first and build the same Task
  Packet plan described above; never invent repositories, acceptance criteria,
  permissions or write boundaries, and never add a pair the message did not
  name.
- The existing constraints still apply: `worker.globalMaxConcurrent`, the
  per-run `worker.maxConcurrent`, the feature-level lease and the serial
  Workspace integration queue. Never bypass, raise or reorder them, and never
  retry a refused start; report the refusal instead.
- A feature that is already running or still holds an active run grant is not
  listed again, so a steady state produces no further wake. Do not delegate the
  same pair twice or look for another authorization source inside this
  automatic path.
- Revoking the run authority only stops new automatic starts; runs already in
  flight keep their grants and continue to completion. After a Host restart the
  Host re-derives the sweep from `portfolio-run-authority.json`, the run records
  and the run grants, so resuming needs no repeated authorization and never
  starts a duplicate run.

## Read progress, expiry, revoke and resume

- `superagent_portfolio` `{"action": "batch_status"}` returns all batches; add
  `batchId` to read one. It is read-only and sweeps any pending item past its
  deadline to `expired`. It also folds a started item's terminal run state and
  result from the Host run record into the item: `completed`, `stopped` (with
  the stop reason) or `failed`.
- A pending item expires 24 hours after it was submitted. Expiry only moves
  unstarted items to `expired`; a `started` run is never expired and keeps
  running. Do not revive an expired or revoked item; a new human
  `/workspace-dispatch` authorization is required for new work.
- When the human explicitly invokes `/workspace-dispatch revoke <batchId>` (or
  asks to revoke the batch they named), call `superagent_portfolio`
  `{"action": "batch_revoke", "batchId": "<id>"}`. The Host revokes every
  still-`pending` item as `revoked`; items already `started` (and terminal
  items) are untouched and their runs continue to completion. Report both:
  what was revoked and what is still running. Never stop a started run as part
  of revoke.
- Resume after a Host restart: call `batch_status` to read the durable
  `batches.json` record, then `batch_open` the remaining `pending` items of
  the same batch. Do not create a duplicate batch or issue grants by hand.
- The batch record is Host-written plugin data (`batches.json`), not a
  Workspace document. Report states and results from the tool rather than
  writing or editing that file.

## Orchestrator reports and advancing the batch

Run Orchestrators report through their final answer: the Host parses the
`SUPERAGENT_REPORT` line from that answer and delivers it to this controller
as a Host message, which wakes this Session. No messaging tool is needed. The
report's first line is one of `SUPERAGENT_REPORT completed`,
`SUPERAGENT_REPORT need-human` or `SUPERAGENT_REPORT failed`, followed by the
workspace, feature, grant and a one-line reason. The Host also records the
parsed state as `reportState` / `reportedAt` on the batch item. A terminal run
whose final answer has no valid report line produces the
`orchestrator-report-missing:<feature>` need_you row with the orchestrator's
actual closing text; treat it like a feature that needs a person instead of
guessing that the run succeeded.

- `completed`: the feature finished and its overall review verdict is pass.
  A run in `waiting-review` is not complete: the Host steered the review
  prompt into the same turn to perform the missing overall review, and only
  the post-turn fallback sends `SUPERAGENT_REVIEW_REQUIRED` if the run is
  still `waiting-review`.
  Read `batch_status` (or call `batch_advance`) before acting so a duplicate
  report is a no-op. Call `superagent_portfolio`
  `{"action": "batch_advance", "batchId": "<id>"}`. It records the pass once
  and returns `newlyPassed`, `passed` and `next` — the first still-pending
  item of the batch — or `ended: true`. Report the pass to the human, then
  open `next` with `batch_open` and its Task Packet plan. If `ended` is true,
  tell the human the batch ended and open nothing.
- `need-human`: a feature waits for a person (a person-stage ticket, a blocked
  or needs-decision Report, or an unanswered question). Do not stop, revoke or
  wait for the other items — they keep running. Read the ticket with
  `{"action": "need_you"}` (aggregated across Workspaces; pass `workspace` to
  narrow) and surface it to the human: Workspace, feature, ticket id, and what
  it waits for.
- `failed`: the run stopped or failed. Tell the human the stop reason and the
  feature; the other items keep running.

Repeated reports and repeated advances are idempotent: `batch_advance` reports
a pass only the first time, `batch_open` skips every non-pending item, and a
batch whose `endedAt` is set has nothing left to open. Never reopen an item or
report the same pass twice to "retry" a report.

`batch_advance` only records the review pass and names the next item; it never
dispatches. It returns `next` without a plan, so prepare that item's Task
Packet plan from its own tickets (never invent acceptance or widen
permissions) and call `batch_open` yourself.

Instead of only reporting to the human, the controller may also leave one
structured repair request for the affected Workspace's Domain Lead with
`superagent_portfolio` `{"action": "requestRepair", "workspace": "<root>",
"feature": "<feature>", "task": "<task>", "kind": "<kind>", "risk": "routine" |
"major", "phenomenon": "...", "evidence": "...", "suggestion": "..."}`. A
`routine` request only records `open`, and that Domain Lead judges and
acts on it. A `major` request also lands in `need_you` marked as needing
approval and never executes automatically: it stays out of every execution
queue until a human explicitly approves it in the conversation. A repair
request is feedback, not a grant — it schedules nothing and changes no ticket,
file or code.
