# dsh-superagent-workbench

[中文](README.md) | English

A complete successor to `dsh-feature-workbench`, developed from scratch according to the official DeepSeek Harness plugin contract.

The **Workspace** is the source-of-truth layer for a requirement's resources; the **main Session** is the primary session bound to a Workspace; a **Worker** is a one-off temporary subagent execution. The legacy plugin `dsh-feature-workbench` stays stable and receives only bug fixes; this plugin has no runtime dependency on it.

## Core concepts

- **Workspace**: the requirement directory, holding repository worktrees, documents, tickets, and context records.
- **main Session**: the primary session bound to a Workspace; responsible for initialization, task breakdown, resource allocation, Task acceptance, and integration, and does not directly write implementation; the feature's overall review belongs to the orchestrator.
- **Portfolio Controller**: the one persistent Session not bound to any Workspace; it only schedules across Workspaces (reads need_you / run status and delegates `(workspace, feature)` to an orchestrator) and never creates tickets, changes acceptance or permission boundaries, or writes Context authority.
- **Worker**: a temporary subagent that receives only the Task Packet and its assigned context and returns a structured Report.
- **Wrap-up**: after all Tasks are complete, perform one overall code review only (by the feature's orchestrator or the main Session); a human decides the final PR and merge.

## Design principles

Aim to accomplish more and more precise tasks with fewer tokens (token efficiency); the superagent workbench is a means, not the goal. Context, briefs, Task Packets, and Worker input carry only the necessary information; the design and acceptance of every new feature must pass this test.

## Features

### Workspace entry and panel

- Detect and validate an existing Workbench layout and import it read-only, or create a minimal layout and register it as a DSH project.
- Main Session binding and explicit takeover: a Workspace has only one main Session; a Session can own multiple Workspaces; a Worker never becomes the main Session.
- A separate right-sidebar tab: create, import, and enter Workspaces, show initialization status, and provide a re-initialization entry.
- A "Portfolio Controller" entry at the top of the tab: calls the `superagent-workspace` `controller-session` action to ensure and open the one persistent controller Session recorded in plugin data (nobody has to create it).
- A "Needs you" block: in the main Session bound to a Workspace, the tab reads the read-only `need-you` action and lists the current Workspace's person-stage tickets (review / blocked / failed / needs-decision); each row shows the ticket id, title, what it waits for, and an entry that opens the Workspace's bound main Session (`uiWorkspace.openSession`; a non-clickable hint appears when navigation is unavailable). With nothing waiting it renders one quiet empty line and no count badge; copy comes from the zh/en dictionaries in `src/client/messages.ts`.
- Panel, tab, initialization range names/descriptions, Client errors, and panel Host operation errors follow the DSH global language (Settings → General → Language; currently zh/en).
- On Web and DSH Desktop, the panel's automatic-open check and mount read-only `overview` / `init-status` / `need-you` reads use the Host read-only HTTP route (`GET /superagent-workbench/api/read`, requiring the profile's `webServer`) and no longer write read-only reads into the Session timeline; Web pages reach it with a same-origin HTTP(S) fetch, and the DSH Desktop page (`dsh-app://app`) uses a same-origin fetch that the Desktop `dsh-app` protocol bridge forwards to the authenticated Host. When `webServer`, the route, or transport is unavailable, or the page origin is neither HTTP(S) nor `dsh-app://app` (for example `file:` or `data:`), read-only reads fall back to that same Session command. The shared overview store and one-read-per-attach behavior stay unchanged. Write actions (create/import/enter/takeover/release) and `init-claim` / `init-select` still use the `superagent-workspace` Session command and keep their command records. Global Workspace-list visibility is unchanged.
- Retained `superagent-workspace` write and `init-claim` / `init-select` command records in the Session timeline use a plugin command row: it shows the localized title "Superagent Workbench" and a readable action-specific summary (enter/takeover/create/import/release/init-select/init-claim/init-status/overview/need-you/list/inspect, plus a safe fallback); running, failed, and unreadable request or result records have readable fallbacks. Every row has a keyboard-accessible expand/collapse control; expanding shows the operation explanation plus pretty-printed request JSON and result JSON. Other commands keep DSH's generic command card; the command protocol, recorded payloads, and read-only route are unchanged.
- Tool/parameter descriptions, skill descriptions, and command descriptions choose zh/en at plugin load time according to the DSH-saved `locale.preference`; changing the language takes effect after restarting DSH. Skill body text, tool results/errors, and non-panel Host errors remain in English.

### Initialization (`workspace-init` skill)

Four fixed ranges with no default value; a new Workspace auto-prompts at most once, while imported/discovered existing Workspaces are never auto-prompted. The panel's fixed form, the `superagent_init` tool, and `/workspace-init` share the same Host operation.

| Range | Content |
| --- | --- |
| 1 | Five fixed human-answer slots + start command detection, completing the basic information in `AGENTS.md` |
| 2 | On top of range 1, draft `docs/prd.md` / `docs/design.md` only when missing, marking unknown items TBD |
| 3 | Read-only reconnaissance; write a dated status note without changing the PRD/design |
| 4 | No initialization; only record the chosen state |

- Fill only empty slots or slots that still contain TBD markers; existing values are not overwritten, and deleting a marker counts as human takeover.
- Requirement sources for range 2 come from the form/state; empty values are marked TBD and are not generated by the model.
- All of ranges 1/2/3 append an initialization Context record through the shared writer when complete.

### Requirement Grill (`workspace-grill-with-docs` skill)

Optional, human-triggered only: launched before a spec is written when the human explicitly enters `/workspace-grill-with-docs`; it is not a mandatory gate and does not block `/workspace-implement-spec`.

- Runs in the main Session bound to the Workspace; handles one feature at a time (auto-locate when unique, let the human choose when there are several, ask when there are none); if unbound, it stops and asks the user to enter from the panel.
- First reads the workspace documents (`AGENTS.md`, `WORKSPACE.md`, `GLOSSARY.md`, `docs/prd.md`, `docs/design.md`, `docs/notes/context.md`, `docs/adr/*`); each document is read once, and questions cite sections instead of repeating the text.
- Reuses the global `grilling` and `domain-modeling` skills; if either is unavailable, the missing part uses the plugin's embedded compact fallback; subagents concurrently investigate only mutually independent questions, and their answers do not count as human confirmation.
- Every human-directed question (feature selection, feature naming, and each grill question) is shown as a DSH native `ask_user_question` card: one question per call with a clear header; the recommended answer comes first and ends with `(Recommended)` or `（推荐）`, meaningful alternatives include a tradeoff description, and the card's `selected`/custom answer is the human's answer; a skip or a pending result is not confirmation. This card rule wins over the global `grilling` skill's prose Q1/Q2 format; if `ask_user_question` is unavailable, the skill falls back to the original prose-question protocol.
- Unresolved-question lifecycle: the moment a question is skipped (empty `selected`, no `custom`) or left pending by a timed preset, write the question and why it is unresolved into `## 未决问题` in `spec.md` (question and reason only, no Q&A transcript); do not retry immediately, and continue the other independent frontier questions. Before closing, retry each still-unresolved question once; if it is still unanswered, keep it. The next explicit `/workspace-grill-with-docs` invocation re-asks unresolved items first, and an answer records the decision and removes the item. An unresolved item is not written as a `human-confirmed` Context record, and shared understanding is not claimed while items remain. The default blocking mode returns no pending result; a timed-preset pending is not an answer and the original card remains answerable, with an item still unanswered at closing following the same unresolved path.
- Each decision confirmed in a round is immediately appended to "Decisions / Non-goals" in `spec.md`; conflicts are appended to "Impact on existing docs" as rounds proceed (stating the conflicting object, the judgment, and the suggested change, without automatically modifying the PRD/design); at the end, write `human-confirmed` Context records that affect execution and suggest the next step.
- Does not save the Q&A process and does not create `grill.md`; independent of initialization range 2, and does not change initialization, `/workspace-run`, or the legacy plugin.

### Local workflow skills (`workspace-to-spec` / `workspace-to-tickets` / `workspace-implement-spec`)

These three commands ship with the plugin and are human-only (`modelInvocable: false`), covering the full spec → tickets → run loop. They do not require installing external Matt Pocock skills, and none of his short names is registered. The global `grilling` / `domain-modeling` skills remain optional.

- `workspace-to-spec`: reads the current conversation, Workspace documents, existing grill decisions, and existing spec/tickets, then fills in the missing spec sections (Problem Statement / Solution / User Stories / Implementation Decisions / Testing Decisions / Out of Scope / Further Notes); it does not re-interview or ask extra requirement questions. It preserves the existing "Decisions / Non-goals", "Impact on existing docs", and "Open questions" sections and never overwrites confirmed decisions; material that cannot be derived is marked `待补`/unresolved rather than invented; it does not edit PRD/design and writes no Q&A transcript or `grill.md`; it reports the spec path and the next step `workspace-to-tickets`.
- `workspace-to-tickets`: reads the spec and existing tickets (stop and point to `workspace-to-spec` when the spec is missing); first shows a proposed breakdown (title, Blocked by, delivery scope/granularity, vertical slices numbered from dependency upstream) and writes local `.scratch/<feature>/issues/NN-*.md` (Task ticket format: What to build / Blocked by / Status / checkable acceptance) only after explicit human confirmation. It uses only local files: no Gitee API, Gitee work item/PR, or external tracker, and it creates no Task worktree, dispatches no Worker, and starts no run.
- `workspace-implement-spec`: a thin alias of `workspace-run`, not a second orchestrator or state. The Host accepts an explicit human `workspace-implement-spec` invocation (skill-invocation event or user text first line) and `/workspace-run` as the same one-shot run authorization; they share `superagent_run`, state, lease, integration, and review, and `/workspace-run` still works.
- Unresolved questions: when the spec's `## 未决问题` section is non-empty, `workspace-to-tickets` and `workspace-implement-spec` list every unresolved item and its affected scope and continue only after explicit human confirmation (the human may refuse or go back to `workspace-grill-with-docs`). This is not a hard gate and does not claim shared understanding.

### Bug feedback (`workspace-report-bug` skill)

When a bug appears after a Task is done, the human explicitly invokes `/workspace-report-bug` to create one local fix Task ticket; the model and Workers cannot create one on their own. The ticket lives in `.scratch/<feature>/issues/` and reopens the feature's overall review through the existing mechanism. The default is local-only; a bug ticket reaches an external issue only when the human explicitly asks to push it.

- The ticket head carries `**Kind:** bug` and `**Regression of:** <feature>/<NN>`. The originating Task must exist and its `execution` must be `done`; otherwise the report is rejected with the reason. When the origin truly cannot be traced, an explicit `无` is allowed only together with a recorded discovery source (who, when, and where).
- The body records the phenomenon, reproduction steps, expected vs actual behavior, and the originating Task. The new ticket is always `Status: ready-for-agent` with an empty `Blocked by`, so it enters the `/workspace-run` dispatchable frontier directly.
- Before writing, near-duplicate tickets are listed: tickets in the same feature with the same `Regression of` come first, then title/phenomenon text similarity. This only informs the human's choice between a new ticket and appending; it never blocks creation.
- The skill embeds the plugin's own compact diagnosis protocol (reproduce → locate layer → root-cause hypothesis → minimal verification → fix scope), shared by the report and the later fix Task. It does not depend on or reference an external diagnosis skill, and diagnosis is not a hard gate.
- A fix Task Packet automatically carries the same diagnosis protocol and explicit regression requirements. Its done Report must include a `reproduction:` verification entry (the observed pre-fix result) and a `post-fix:` entry (the result of the same reproduction steps after the fix); otherwise the Task cannot reach `done`: integration refuses, names exactly which evidence is missing, and preserves the task worktree, task branch, and ticket scene. Ordinary Tasks keep their previous Packet and completion path.
- The local Task ticket remains the single source of truth: nothing is written to `docs/bugs/`. Ticket creation never pushes. Only when the human explicitly triggers `superagent_task` action `push_issue` does the Host detect Gitee (first)/GitHub/GitLab and `owner/repo` from the target repository's Git remote (SSH or HTTPS), create or update one issue, and write `**External:** <platform>:<owner>/<repo>#<number> <url>` into the ticket head. Pushing the same `platform + owner/repo + number` updates the recorded issue instead of creating a duplicate, and different repositories may each add an `External` entry.
- Push credentials resolve from the DSH credential store/environment layers (`GITEE_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN`, `GITLAB_TOKEN`, `GLAB_TOKEN`) and fall back to an existing `gitee` / `gh` / `glab` CLI login; tokens are never written to the repository, a ticket, or a log. A missing credential or issue-write permission is reported by name, never as a false success. The push only writes the title/body of the recorded issue, never closes or changes external issue state, and never calls Gitee/GitHub/GitLab work items.
- Import (external → local): the human supplies a Gitee (first)/GitHub/GitLab issue URL or `<owner>/<repo>#<number>`, and the main Session calls `superagent_task` action `import_issue_preview`. It reads the title, body, and author through the same credential resolver and HTTP transport as a push, returns a content-bound `approvalToken`, fetches only the first post by default (`includeComments: true` adds comments), writes nothing, and reports an issue that is already imported instead of fetching or duplicating it. The main Session must read the relevant code and return `yes` / `no` / `needs-more-info` with reasoning and concrete code or document references, never a restatement of the issue.
- Import write gate: only after explicit human confirmation may `import_issue_apply` run with `confirmed: true` and the preview `approvalToken`. `yes` creates a local ticket carrying `**Kind:** bug` and `**External:**`; `no` records a wontfix decision with the reasoning and references under `.scratch/<feature>/wontfix/`; `needs-more-info` writes nothing. The same `platform + owner/repo + number` never creates a second ticket or record, and import only reads the external issue: no labels, comments, assignments, or state changes, and no work item API.
- The original `done` Task keeps its state, and the human confirms the fix and closes the bug. The `superagent_review` closeout lists the feature's still-unrepaired bug tickets once (ticket id + title + `Regression of` original Task) instead of nagging per ticket, and lists the external issues attached to locally fixed (`done`) bug tickets that are still open and closeable; it adds no bug-count statistics and no release-blocking flag.
- External issues are closed only through `superagent_review` action `close_issues` and only after explicit human authorization: only the issues the human selected, or the whole closeable batch the human explicitly approved, are closed; nothing external changes before that authorization. `close_issues` accepts only issues on locally fixed bug tickets, writes the close result or failure reason back under `## Executions` (a successful close uses an `external-close:` reference and a failure uses `external-close-failed:`), and never calls the tracker twice for an issue already recorded as closed; push and import still never close an external issue.

### Context

- `docs/notes/context.md` is a durable ledger: stable id, date, source, nature, status, impact scope, decision/question, supersession relationships, and links.
- Authority rules: confirmed can only come from human confirmation; agent inference can only be pending or superseded; a human-confirmed record cannot be superseded by an agent-inferred record.
- The bound main Session receives one ≤500-token context brief when entering/activating a Workspace (repositories/branches, key documents and index pointers, at most the 5 most recent records); it is injected only once per Session+Workspace and not repeated after restart; a Worker never receives it.
- `superagent_context_brief` can read on demand the brief generated by the same rules.

### Task and Worker

- Reuses tickets in `.scratch/<feature>/issues`; the triage `Status` remains unchanged; `Execution` / `Worker` / `Reports`, an `## Executions` section, and the `External` links written by an explicit human push or import are added.
- Execution states: `pending / running / review / done / blocked / needs-decision / failed`; `review` and `done` are kept distinct.
- Computes the ready frontier from `Blocked by` and execution state; unresolved blockers make a Task ineligible and are reported.
- Task worktree: `<workspace>/.scratch/<feature>/worktrees/<NN>-<slug>/<repo>`, branch `task/<feature>/<NN>-<slug>`, created from the requirement HEAD; no fetch/rebase/push.
- Task Packet five-block validation: task contract, per-repo resources, human-confirmed facts only, permissions and tools, delivery contract; missing resources cause refusal, and scope is not expanded automatically.
- Workers are spawned through the official subagent `spawn` as non-inherited, with cwd at the task root; tools/skills are restricted by the Task Packet, plugin orchestration tools are disabled for Workers, and `structured_output` is preserved.
- Report validation: `done` must have verification evidence, non-`done` must state the reason/completed portion; a write Task's `done` Report must also list at least one commit SHA in the optional `commits` field; `done` is written back as `review`.
- Verification has two layers: a Worker runs only the tests relevant to its change plus build/typecheck (not the unrelated full suite) and writes the actual commands and results under Report `verification`; the Host neither parses nor re-runs the Worker's commands. After integration the Host runs the full verification configured in plugin Config on the requirement worktree (see Integration and cleanup).
- A Report may carry optional structured `needs`: `answer` (a human answer), `review` (human acceptance), or `blocked` (human handling). The Host validates them against the Report status (`done` → `review`, `needs-decision` → `answer`, `blocked`/`failed` → `blocked`) and the ticket execution state; conflicting combinations are rejected with a reason. Old tickets without needs fall back to execution-state derivation and are not backfilled.
- `need-you` is a pure derived query (no table): `src/task-stage.ts` derives `person / working / idle / ended` from the execution state, latest Worker Report status, and `needs` in a fixed order. `pending` (waiting on dependencies) and `running` are never `person`; `done` is `ended`. The `superagent_task` action `need_you` read-only returns every `person`-stage ticket in the current Workspace (id, title, feature, what it waits for) without changing state.

### Integration and cleanup

- **Per-Workspace serial integration queue**: task-worktree creation, the integration merge, and post-integration verification (including verification retries and closeout) are submitted to one persistent queue per Workspace (`$DSH_HOME/data/dsh-superagent-workbench/integration-queue.json`). A Host background consumer, one per Workspace, drains one request at a time with no model Session. A request records `id`, `workspace`, `feature`, `task`, `submitter`, `status` (`queued` / `running` / `done` / `blocked` / `failed`), `attempts`, and `result`; writes use the same serialized read-modify-write + temp-file + rename convention. It is a queue, not a lock: a duplicate submission with the same `(kind, feature, task, repos, closeout)` joins the existing request (a completed `integrate` result is reused and never merged twice); a failed/conflicting request records a readable reason and later requests still run; on restart a request left `running` is re-queued. In this version the run loop still waits for the queue result (async wake-up comes later).
- Integrates only Tasks whose execution state is `review` and whose latest Report is `done`.
- Pre-merge checks: the requirement worktree is clean, the task branch/worktree exists, and all changed paths are within the assigned scope.
- Hard pre-merge gates (all skipped for read-only Tasks):
  - Run `git rev-list --count <baseline>..<taskBranch>` per repository; 0 commits is refused with the stable code `no-new-commits`, naming the repository, branch, and baseline.
  - The task worktree's `git status --porcelain --untracked-files=normal` must be empty; otherwise integration is refused with the stable code `dirty-task-worktree`, listing the first few dirty paths, and no merge commit is created.
  - A write Task's `done` Report must carry at least one commit SHA in `commits`, and every SHA must exist in a task branch history inside its `baseline..taskBranch` range; a missing or unverifiable commit makes the done Report invalid (treated as failed) and it never enters a merge.
- Uses a non-fast-forward local merge; on conflict, abort and preserve the scene, and set the Task to `blocked`; partial failure across repositories does not roll back already integrated repositories.
- Post-merge fallback: the requirement branch must actually differ from the baseline; no change yields `verification-failed` and the Task is not marked done.
- Post-integration verification gate (`verify` Config): with the default `verify.timing: each`, every successful integration immediately runs that repository's own `verify.repos[slot].command` (with its own `timeoutMs`) in the repository's requirement worktree. Pass → continue; failure / timeout / missing command / invalid config (empty command) / a requirement worktree that is not clean or whose HEAD changed after the run → the failure is attributed to that repository, the Ticket becomes `blocked`, the run stops, and the merged commits and scene are preserved with **no automatic rollback**.
- The verification result (command, duration, pass/fail, and summary) is appended to the Ticket `## Executions` (`reference: verification:<task>`), naming the repository and the command that failed.
- With `verify.timing: closeout`, verification does not run per Ticket: it runs once per repository after all integrations and before the overall review; a failure is attributed to the last Ticket integrated in that repository and blocks it.
- When `verify` has no entry for a repository (or `verify.repos` is empty), verification does not run for it and behavior is unchanged. Only an explicit ticket-body `**Verify:** skip — <reason>` skips that Ticket's post-integration verification; an unexplained skip still runs. Read-only Tasks merge no requirement worktree and do not run post-integration verification.
- After a verification-blocked Ticket, the next explicit `/workspace-run` (new authorization) re-runs only the verification without re-dispatching the Worker; a pass marks the Ticket `done` and cleans up its clean task worktree/branch. The verification run must leave the git scene unchanged; a dirty worktree is reported as a failure, not a pass.
- After successful integration, clean up clean task worktrees/branches; dirty worktrees or states `blocked`/`needs-decision`/`failed` are always preserved.
- A failed pre-merge gate preserves the task worktree, task branch, and scene, and leaves the ticket in `review`.
- No push, no PR creation, no merge to trunk.

### `/workspace-run` orchestration

- The `workspace-run` skill (and its thin alias `workspace-implement-spec`) is human-invocable only; it must be started with an explicit `/workspace-run` or `/workspace-implement-spec` and handles one feature at a time.
- Deterministic Host scheduling: find the ready frontier in ticket-number order, default concurrency 3, constrained by `worker.maxConcurrent` and DSH subagent capacity; at most one Worker per Task at a time.
- After a non-`done` Report, automatically redispatch at most once, and only for **pre-authorized bounded repair** (adding confirmed Context fact references or re-ensuring the existing Task worktree); it cannot expand scope/acceptance/permissions/repositories/write boundaries; stop when no repair is available.
- Stop conditions preserve the scene: `blocked`/`needs-decision`/`failed`, no ready frontier but still unfinished work, or new authorization is needed. A post-integration verification failure stops the run with `stopReason: verification-failed` (the ticket is blocked and merged results are preserved).
- A human can stop at any time: `superagent_run` action `stop` (`mode: "soft" | "hard"`, omitted means the default soft stop) or the panel's stop block (both modes explicitly selectable, soft by default). The loop checks its stop signal before every round and before every wait, stops dispatching new Tasks, and releases the lease when it ends. Soft stop dispatches no new Task and lets running Workers finish; hard stop cancels running Worker activations through ancestor authority, moves running Tickets to `blocked`, preserves the worktree / task-branch commits / scene, and never records `failed`. Only the run owner or a Session on its creation-ancestor chain may stop it; an out-of-chain call returns `stop-not-authorized`. A stop never auto-resumes the run.
- Each Task result appends an agent-inferred, pending Context record.
- Run and recovery share a per-Workspace active lease persisted in the run state's `leases` (keyed by Workspace root): a lease is valid when its holder Session is still active **and** its heartbeat has not timed out. Recovery and overlapping starts are rejected while a run is live. A stale lease whose holder is gone (for example after a restart) or whose heartbeat exceeds `run.heartbeatTimeoutMs` can be reclaimed, and the result `warnings` state the reason (old holder, old heartbeat time, timeout value).
- Human-facing times use the DSH display zone: the `superagent_run` status message formats `heartbeatAt`, `startedAt`, `updatedAt`, and `stoppedAt` through one formatter and prints `2026-12-17 20:40:38 +08:00 (Asia/Shanghai)` (numeric offset plus IANA zone name). The display zone prefers the current turn's user-message `source.clientTimeZone` when it is the single valid report, falls back to the `timeZone` configured for `@deepseek-ai/dsh-time-context`, then to the process zone, and never hardcodes an offset. Raw time fields in `runs.json` and tool results remain ISO UTC.

### Orchestrator Session and run grant

- The main Session does not run the loop itself. After `/workspace-run` it calls `superagent_run` action `delegate`: the Host issues a durable run grant (`workspace / feature / authorizedBy / orchestrator / issuedAt / expiresAt / status`; unstarted grants expire after 24 hours and the grant is revoked when its run reaches a terminal state), spawns an orchestrator child Agent Session bound to that grant, and returns immediately with the orchestrator Session id, its name and the grant id; the main Session can keep talking to the human.
- The orchestrator is an official `spawn` subagent child Agent Session (`origin: subagent`, delegation depth 1), one per run and one-to-one with its grant. Its name is `orchestrator-<feature-slug>-<first 8 grantId chars>` (lower-case letters/digits/hyphens, at most 32 characters, never `lead`). It joins the main Session's current preset (no separate `agentPreset`) and inherits the main Session's model route (no `agentOptions` override). The orchestrator calls the SAME `superagent_run` with action `start` and its bound grantId; the main Session's `delegate` call has already returned and does not wait for the run.
- The main Session fixes the Task Packet plan at `delegate` time: the orchestrator may omit `plan` (the Host uses the delegated plan), but a different goal/acceptance/nonGoals/permissions/repos/facts/readOnly is refused with `invalid-plan` or `ORCHESTRATOR_DEFINITION_FORBIDDEN`. The run state records the orchestrator Session as `owner` (a run the main Session starts itself records that Session as owner); `mainSessionId` remains the authorizing main Session. The run loop also writes `heartbeatAt` / `heartbeatCount` and refreshes the Workspace lease holder / kind / heartbeat on every heartbeat.
- The orchestrator permission set is a whitelist: `superagent_run` (only `start` / `status` / `stop`), `superagent_task` (only `list` / `need_you` / `readiness` / `set_execution` / `append_report` / `create_worktree` / `cleanup_worktree` / `integrate`), `superagent_task_packet`, `superagent_worker`, `superagent_review` (only `status` / `record` / `auxiliary`; `record` may carry findings text but not `findingTasks`), plus the read-only tools `read` / `glob` / `grep`. It cannot call `issue`, create tickets, import or push issues, or call `superagent_context`, `superagent_workspace`, `superagent_init`, `superagent_recover` or `superagent_context_brief`; `superagent_review` refuses `findingTasks` with `ORCHESTRATOR_DEFINITION_FORBIDDEN` and `close_issues` with `ORCHESTRATOR_REVIEW_ACTION_FORBIDDEN`. Other over-privileged calls fail with the stable errors `ORCHESTRATOR_TOOL_NOT_ALLOWED` / `ORCHESTRATOR_RUN_ACTION_FORBIDDEN` / `ORCHESTRATOR_DEFINITION_FORBIDDEN` and a clear reason. Worker denial is unchanged: a Worker still cannot call any plugin tool.
- The orchestrator is not bound as a main Session: its Workspace check uses the grant's `workspace` root (still a registered Superagent Workspace whose binding still belongs to `authorizedBy`) instead of requiring the orchestrator itself to be bound. A failed check throws `workspace-changed` (or a grant error) before the lease, the run state write, or any Worker launch, and never starts the run.
- An orchestrator failure enters `need-you`: a launch failure (including insufficient depth), a run-start failure, or a model error (a stopReason other than `completed`) writes a derived `orchestrator-failure:<feature>` row (`stage=person`, `waitsFor=blocked`) whose title carries the reason and "Re-authorize or retry". If the orchestrator ends without starting its run, its unstarted grant is revoked (reason `orchestrator-failed`) so that a fresh explicit `/workspace-run` can re-authorize without being blocked by the one-active-grant-per-feature rule. A successful delegate or start clears the row; an orchestrator failure never changes ticket execution state.

### Portfolio Controller and cross-Workspace scheduling

- Plugin data `portfolio-controller.json` fixes a **single** controller Session (one per installation/profile): `{ sessionId, name: "portfolio-controller", createdAt, updatedAt, promptedAt? }`. It is not the main Session of any Workspace (`workspaces.json` never points `mainSessionId` at it) and never resolves a Workspace from its cwd. The panel's "Portfolio Controller" entry (`superagent-workspace` action `controller-session`) ensures the Session and returns its id for the panel to open; the first creation injects one controller briefing.
- The controller is a normal (non-subagent) Session with the whitelist `read` / `glob` / `grep` and `superagent_portfolio` only. Other tools (`superagent_task`, `superagent_context`, `superagent_run`, `superagent_workspace`, …) are refused as `PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED`; `superagent_portfolio` allows only the `workspaces` / `need_you` / `status` / `delegate` actions, and other actions are refused as `PORTFOLIO_CONTROLLER_ACTION_FORBIDDEN`. Workers, orchestrators and ordinary main Sessions cannot call `superagent_portfolio`; the Worker policy is unchanged.
- `superagent_portfolio`: `workspaces` lists Workspaces; `need_you` aggregates person-stage tickets across Workspaces (read-only, derived; optional `workspace` filter); `status` reads run status across Workspaces (optional `workspace` / `feature` filters); `delegate` schedules one `(workspace, feature)`. Every cross-Workspace call names the `workspace` root explicitly, with **no cwd binding**; `withPortfolioControllerWorkspaceBinding` resolves the explicit root through the plugin's own Workspace records only for the exact controller Session id.
- A controller delegate first read-only checks that the feature has `.scratch/<feature>/spec.md` and a ready ticket; the Host then issues the controller's own run grant (`authorizedBy` = the controller, `workspace` = that root, `feature` = that feature) without consuming a `/workspace-run` invocation and without resolving a cwd, and spawns an orchestrator bound to that grant. At start, `orchestratorGrantRoot` resolves the grant's `workspace` root and accepts `authorizedBy` being that Workspace's main Session **or** the recorded controller; a failed check is still refused and never starts a run.
- The controller schedules only and never defines: creating tickets, changing acceptance or permission boundaries, writing Context authority and other definition-authority actions are refused by its whitelist. Definition authority stays with each Workspace main Session.

### Recovery and wrap-up

- `superagent_recover`: after a Host restart/plugin reload, scan running Tasks, reclaim a stale lease whose holder is gone or whose heartbeat timed out (the reason is written to `warnings`), and read the Worker Session's final Report; if valid, record it and map the state, and if invalid/missing, mark it failed. It is idempotent and settles only from the existing Worker Session logs: it does not rebuild the orchestrator Session, re-dispatch work, merge, roll back, or clean up.
- `superagent_review`: only when all Tasks of the feature are `done` and integrated, perform one and only one overall code review (done by the feature's orchestrator or the main Session itself, or by dispatching a read-only auxiliary subagent); write it to disk according to workspace conventions and reference it in the last completed Task; findings become new Tasks or are reported to the human, and a pass is never faked. The orchestrator may call `status` / `record` (findings text) / `auxiliary`, but `findingTasks` and `close_issues` are refused for it. The main Session is no longer required to do this feature's overall review; it keeps definition and Context authority, and may still use `findingTasks` to create tickets and `close_issues` after explicit human authorization (see "Bug feedback").
- Wrap-up summary: completed Tasks, open issues, unrepaired bug tickets, closeable external issues, preserved worktrees/branches, and human next steps; it adds no bug-count statistics and no release-blocking flag; the final PR/merge and any external close remain human decisions.

## Host configuration requirements

The `/workspace-run` orchestrator is a child Agent Session spawned by the main Session (depth 1) and dispatches Workers itself (depth 2), so the Host profile must raise `subagent.maxDepth` to at least 2 (DSH default is 1). For example, write in the profile's `cordis.patch.yml`:

```yaml
- id: subagent
  config:
    maxDepth: 2
```

The plugin obeys the Host's depth and capacity policy and never raises it on its own. With insufficient depth, `superagent_run` action `delegate` returns the readable error `subagent-depth-insufficient` (naming the current `subagent.maxDepth` and the required minimum of 2) instead of failing silently; it issues no grant and starts no child Session. A Worker that needs auxiliary subagents relies on the same ≥ 2 setting.

The plugin Config also exposes the run-lease heartbeat settings: `run.heartbeatIntervalMs` (default 10000, minimum 100) and `run.heartbeatTimeoutMs` (default 30000, minimum 200, and strictly greater than the interval). A live run writes the run-state and lease heartbeat on that interval; once the timeout passes the lease is stale and reclaimable with its stated reason.

The plugin Config `verify` section maps post-integration full verification by repository slot:

```yaml
verify:
  timing: each            # each (default, after every Ticket integration) | closeout (after all integrations, before the overall review)
  repos:
    repo-a:
      command: mise exec -- pnpm check
      timeoutMs: 600000   # default 600000
```

A slot without a `repos` entry is unconfigured and does not run. An empty `command` or non-positive `timeoutMs` yields a readable failure at verification time instead of a silent skip; `verify.timing` accepts only `each` / `closeout`, and an invalid value fails plugin load. Verification is mapped per repository slot: whichever repository integrated is the requirement worktree where its command runs, and a failure is attributed to that repository.

## Development

The toolchain is pinned by `.mise.toml` at the repository root (Node 24.22.3, pnpm 12.6.0):

```sh
mise install
pnpm install
pnpm check
```

`pnpm check` includes type checking, Client build, unit/Client tests, and Host contract tests running in a real DSH runtime; the latter needs `DSH_NODE_EXECUTABLE` provided by the current DSH environment. This plugin does not need Python or uv. Verification has two layers: a Worker runs only tests relevant to its change plus build/typecheck, and after integration the Host runs the full command from `verify` Config (unconfigured means it does not run). `pnpm check` remains the maintainer's complete suite before submitting.

`pnpm test` cleans `.test-build` before compiling tests, so stale compiled JS from deleted tests cannot run.

`main` is a protected branch: any change (including documentation) must be submitted from a `feat/*` or `fix/*` branch and merged through a PR; do not push directly to `main`.

## Requirements documentation

Requirements, specs, and decision records live in this plugin's requirement Workspace, not in this repository.
