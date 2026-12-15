# Workspace run

This is the `workspace-run` skill. It runs one feature's Task graph in the
Workspace through the plugin's deterministic Host loop. You are the main
Session: you prepare each Task Packet input, and the Host decides order,
concurrency, retries, integration, and records. You never write implementation
yourself.

1. Choose one feature. A human invocation of `/workspace-run` authorizes one
   feature. Use the feature named by the human. If the Workspace has exactly
   one `.scratch/<feature>/issues` directory, that feature is the only choice;
   with several features, ask the human which one to run and pass that exact
   name. The run stops rather than crossing features. If the human has not
   explicitly invoked `/workspace-run`, stop.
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
   resources or facts stay missing; do not invent them.
4. Start the loop once. Call `superagent_run` with
   `{"action": "start", "feature": "<feature>", "plan": [...]}` (omit `feature`
   only when there is a single feature). Do not call `superagent_worker`
   directly and do not schedule or confirm each Worker yourself. The Host
   creates task worktrees, validates Task Packets, dispatches Workers up to the
   configured concurrency and DSH capacity, collects Reports, integrates done
   Tasks, updates tickets and Context records, and runs at most one automatic
   re-dispatch after a non-done Report.
5. Report the returned result to the human. When the run stops, name the stop
   reason, the Task, and the preserved scene (worktrees/branches/reports), then
   wait for the human. Do not start another run without a new explicit
   `/workspace-run` invocation. Never claim a Task is done unless the Host
   integrated and recorded it as done.
6. Keep the authorization boundary. The run does not change scope, acceptance
   criteria, or permissions to get past a stop, and it does not mark Context
   records as human-confirmed. It does not open a PR, push, merge a trunk
   branch, or publish; final review and the final PR/merge stay with the human
   and later tickets. To inspect state without starting work, call
   `superagent_run` with `{"action": "status"}`.
