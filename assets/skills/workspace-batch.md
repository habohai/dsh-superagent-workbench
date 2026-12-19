---
name: workspace-batch
description: Authorize, open, inspect or revoke one batch of (workspace, feature) pairs for the Portfolio Controller after the human explicitly invokes /workspace-batch.
disable-model-invocation: true
user-invocable: true
---
# Workspace batch

This is the `workspace-batch` skill. It is the human command that authorizes a
batch of `(workspace, feature)` pairs for the one persistent Portfolio
Controller Session. Invoke it in the Portfolio Controller Session. The Host
writes the batch record into plugin data (`batches.json`) and is the only
writer of its per-item states.

The human invocation of `/workspace-batch` authorizes one batch command. The
Host validates that invocation from this Session's log and consumes its
sequence: a replayed or model-invented call without a fresh human invocation is
refused. The numbers in the invocation are the human's words; never widen the
list. If the invocation is not in the Portfolio Controller Session, tell the
human to open the controller and issue `/workspace-batch` there.

## Authorize a batch

- A human who lists pairs (for example `/workspace-batch /ws/a:feature-a
  /ws/b:feature-b`, one ``<workspace root>:<feature>`` per pair) authorizes
  exactly those pairs. Read each Workspace root and feature name, then call
  `superagent_portfolio` with
  `{"action": "batch_authorize", "items": [{"workspace": "<root>",
  "feature": "<feature>"}, ...]}`.
- A human who says "all ready" (`/workspace-batch all ready`) authorizes every
  feature that has a spec and at least one ready ticket across the known
  Workspaces. Call `superagent_portfolio` with
  `{"action": "batch_authorize", "allReady": true}` and do not type the pair
  list yourself.
- Do not pass both `items` and `allReady`. The Host resolves and validates
  every item (known Workspace root, spec present, at least one ready ticket)
  before writing the batch, and returns the batch id and its items. It records
  each item as `pending` with its submission time and a 24 hour deadline.
- Report the batch id and items to the human. Do not claim a feature is
  started until the Host has returned its grant and orchestrator.

## Open the batch's items

An authorized item is still only authorized: the controller opens it. For
every `pending` item of the batch, read the feature's Task tickets and build
its Task Packet input plan (the same `task` / `goal` / `acceptance` /
`nonGoals` / `repos` / `permissions` inputs used by `/workspace-run`; never
invent missing resources or widen acceptance). Then call

`superagent_portfolio` `{"action": "batch_open", "batchId": "<id>", "items":
[{"workspace": "<root>", "feature": "<feature>", "plan": [...]}, ...]}`.

The Host opens one item per requested pair: it read-only re-checks the spec
and ready tickets, issues that item's own run grant (`authorizedBy` = this
Portfolio Controller Session, `workspace` = that item's root, `feature` = that
item's feature), and spawns a fresh Run Orchestrator bound to the grant. The
orchestrator Session starts at that feature's `.scratch/<feature>/` cwd (so
the feature-level AGENTS.md is in its DSH instruction chain) and resolves its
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
- After `batch_open` returns, tell the human which items started, which one
  the Host refused (and why), and each orchestrator's name and grant id. Do not
  run the loop yourself and do not call `superagent_run`.

## The durable run authority

The controller may also hold a **durable run authority**: a human-granted,
revocable, non-expiring permission covering every feature of every Workspace or
a selected set of `(workspace, feature)` pairs. Read it with
`superagent_portfolio` `{"action": "authority_status"}`. It is a second
authorization source that coexists with batches: the controller may start a
pair when the active run authority covers it **or** an authorized batch names
it (the union).

- Inside the authority scope `delegate` needs no batch at all, so do not wait
  for a `/workspace-batch` invocation before scheduling a pair the authority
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
a per-run `/workspace-implement-spec` or `/workspace-run` command. When this
Session is idle (or cold) the Host sweeps the authorized scope for features
that have a `spec.md`, at least one ready Task and no active run or run grant,
then wakes this Session with a message whose first line is
`SUPERAGENT_AUTO_SCHEDULE`. The message names exactly the ready pairs the Host
scanned, and a `SUPERAGENT_AUTO_SCHEDULE_PAIRS` line carries the same list as
JSON for tooling.

- Start each named pair with `superagent_portfolio` `{"action": "delegate",
  "workspace": "<root>", "feature": "<feature>", "plan": [...]}`. Read the
  feature's tickets and Workspace documents first and build the same Task
  Packet plan `/workspace-run` uses; never invent repositories, acceptance
  criteria, permissions or write boundaries, and never add a pair the message
  did not name.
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

- `superagent_portfolio` `{"action": "batch_status"}` returns all batches;
  add `batchId` to read one. It is read-only and sweeps any pending item past
  its deadline to `expired`. It also folds a started item's terminal run state
  and result from the Host run record into the item: `completed`, `stopped`
  (with the stop reason) or `failed`.
- A pending item expires 24 hours after it was submitted. Expiry only moves
  unstarted items to `expired`; a `started` run is never expired and keeps
  running. Do not revive an expired or revoked item; a new human
  `/workspace-batch` command is required for new authorization.
- When the human explicitly invokes `/workspace-batch revoke <batchId>` (or
  asks to revoke the batch they named), call
  `superagent_portfolio` `{"action": "batch_revoke", "batchId": "<id>"}`. The
  Host revokes every still-`pending` item as `revoked`; items already
  `started` (and terminal items) are untouched and their runs continue to
  completion. Report both: what was revoked and what is still running. Never
  stop a started run as part of revoke.
- Resume after a Host restart: call `batch_status` to read the durable
  `batches.json` record, then `batch_open` the remaining `pending` items of
  the same batch. Do not create a duplicate batch or issue grants by hand.
- The batch record is Host-written plugin data (`batches.json`), not a
  Workspace document. Report states and results from the tool rather than
  writing or editing that file.

## Orchestrator reports and advancing the batch

Run Orchestrators report through their final answer: the Host parses the
`SUPERAGENT_REPORT` line from that answer and delivers it to this controller as
a Host message, which wakes this Session. No messaging tool is needed. The
report's first line is one of `SUPERAGENT_REPORT completed`,
`SUPERAGENT_REPORT need-human` or `SUPERAGENT_REPORT failed`, followed by the
workspace, feature, grant and a one-line reason. The Host also records the
parsed state as `reportState` / `reportedAt` on the batch item. A terminal run
whose final answer has no valid report line produces the
`orchestrator-report-missing:<feature>` need_you row with the orchestrator's
actual closing text; treat it like a feature that needs a person instead of
guessing that the run succeeded.

- `completed`: the feature finished and its overall review verdict is pass.
  A run suspended in `waiting-review` is not complete: the Host is prompting
  the orchestrator to perform the missing overall review.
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

The controller still only schedules. It never creates or edits tickets,
acceptance criteria, goals, non-goals, Context authority or permission
boundaries; those stay with each Workspace planning Session and over-privileged
calls are refused.

Instead of only reporting to the human, the controller may also leave one
structured repair request for the affected Workspace's planning Session with
`superagent_portfolio` `{"action": "requestRepair", "workspace": "<root>",
"feature": "<feature>", "task": "<task>", "kind": "<kind>", "risk": "routine" |
"major", "phenomenon": "...", "evidence": "...", "suggestion": "..."}`. A
`routine` request only records `open`, and that planning Session judges and
acts on it. A `major` request also lands in `need_you` marked as needing
approval and never executes automatically: it stays out of every execution
queue until a human explicitly approves it in the conversation. A repair
request is feedback, not a grant — it schedules nothing and changes no ticket,
file or code.
