---
name: workspace-run
description: Run one feature's Superagent Task graph after the human explicitly invokes /workspace-run or /workspace-implement-spec; the Host schedules and integrates Workers.
disable-model-invocation: true
user-invocable: true
---
# Workspace run

This is the `workspace-run` skill. It runs one feature's Task graph in the
Workspace through the plugin's deterministic Host loop. You are the main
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
   A read-only Task lists no writable paths and no writable modules. Missing
   resources or facts stay missing; do not invent them. Optionally add a
   `repair` object to a Task's plan to pre-authorize the one bounded repair
   after that Task's first non-done Report. A repair may add missing confirmed
   Context record references in `facts` (ids that already exist as
   human-confirmed records in `docs/notes/context.md`) and may set
   `reEnsureWorktrees: true` to re-ensure the Task worktrees already assigned
   by the plan. It cannot change the goal, acceptance criteria, non-goals,
   permissions, tools, repositories, read-only mode, or write boundaries; do
   not try to widen them through a repair. If the needed repair would require
   new authorization, leave `repair` out rather than inventing authority.
4. Start the loop once. Call `superagent_run` with
   `{"action": "start", "feature": "<feature>", "plan": [...]}` (omit `feature`
   only when there is a single feature). Do not call `superagent_worker`
   directly and do not schedule or confirm each Worker yourself. The Host
   creates task worktrees, validates Task Packets, dispatches Workers up to the
   configured concurrency and DSH capacity, collects Reports, integrates done
   Tasks, updates tickets and Context records, and after a non-done Report
   applies at most one pre-authorized bounded repair (the plan's `repair`) and
   one automatic re-dispatch with the repaired, re-validated Task Packet. The
   old Report, worktrees, branches, and scene are preserved. Without an
   applicable repair, or if the repair needs new authorization, the Host stops
   and preserves the scene. A live run holds a per-Workspace activity lease,
   so a recovery or overlapping start during the run is refused.

   Worker auxiliary subagents are a Host policy decision: a Worker is at
   delegation depth 1, so helper subagents require the Host profile's
   `subagent.maxDepth` to be at least 2 (DSH defaults to 1). The plugin respects
   the Host limit and does not raise it; without that profile setting Workers
   still run, but cannot delegate helpers.
5. Report the returned result to the human. When the run stops, name the stop
   reason, the Task, and the preserved scene (worktrees/branches/reports), then
   wait for the human. Do not start another run without a new explicit
   `/workspace-run` or `/workspace-implement-spec` invocation. Never claim a
   Task is done unless the Host integrated and recorded it as done.
6. Close out the run. Call `superagent_review` with
   `{"action": "status", "feature": "<feature>"}` and report its human-readable
   closeout to the human: completed Tasks, unresolved items, unrepaired bug
   tickets (ticket id, title, and `Regression of` target), external issues
   attached to locally fixed bug tickets that are closeable, preserved
   worktrees/branches, and the next actions that need a human. Do not repeat the
   bug list ticket by ticket. Closing an external issue always needs explicit
   human authorization: call `superagent_review` with
   `{"action": "close_issues", "feature": "<feature>",
   "closeIssues": [{"task": "<feature>/<NN>", "platform": "...",
   "ownerRepo": "...", "number": "..."}]}` for the issues the human selected, or
   with `"closeAllCloseable": true` only after the human explicitly approves the
   whole closeable batch. Without that authorization nothing external changes,
   and never close an issue attached to an unfinished bug ticket. If every Task is
   done and integrated, perform the single overall code review exactly once:
   either review the Task set yourself and call `superagent_review` with
   `{"action": "record", "feature": "<feature>", "verdict": "pass" | "findings",
   "summary": "...", "findings": [...]}` (optionally with `findingTasks` to
   create new Task tickets for findings), or call `superagent_review` with
   `{"action": "auxiliary", "feature": "<feature>"}` to dispatch the official
   read-only auxiliary reviewer. Never claim a pass while findings exist, never
   create a Review Task, and do not record the review before every Task is done
   and integrated. New Tasks reopen the review; report them instead of claiming
   the feature is all done. Preserve review history in the Workspace review
   file and do not duplicate a recorded cycle. Final PR/merge remains with the
   human; do not open a PR, push, or merge a trunk branch.
7. Keep the authorization boundary. The run does not change scope, acceptance
   criteria, or permissions to get past a stop, and it does not mark Context
   records as human-confirmed. It does not open a PR, push, merge a trunk
   branch, or publish; the final PR/merge stays with the human. To inspect state
   without starting work, call
   `superagent_run` with `{"action": "status"}`.
