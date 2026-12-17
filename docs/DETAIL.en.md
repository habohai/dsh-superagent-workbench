# Superagent Workbench

[中文](DETAIL.md) | English

In DeepSeek Harness, turn a requirement into a Workspace that can be initialized, handed off, and orchestrated.

It is a complete successor to `dsh-feature-workbench`, developed from scratch according to the official DSH plugin contract; it has no runtime dependency on the legacy plugin, and the plugin id, data directory, tool prefix, and right-sidebar tab are independent of each other.

## What it solves

| Problem | This plugin's approach |
| --- | --- |
| Building a new requirement's Workspace from scratch, filling in AGENTS/PRD/design | Four fixed initialization ranges; panel/tool/skill share the same Host operation |
| Decisions scattered across chats; context lost at handoff | `docs/notes/context.md` durable ledger + ≤500-token context brief |
| Once a requirement is split into tasks, execution state and scheduling basis are missing | Task ticket execution state, `Blocked by` ready frontier, concurrency limits |
| Doing a large requirement all at once is risky | One temporary Worker per Task, an independent Task worktree, structured Report then main Session acceptance |
| Execution needs human monitoring | Deterministic loop after explicit `/workspace-run`; stops only on failure/needs decision/needs authorization |
| No one performs overall gatekeeping at the end | One overall review after all Tasks are done; wrap-up summary handed to the human |

## Core model

- **Workspace**: the requirement directory, holding repository worktrees, `AGENTS.md`, `WORKSPACE.md`, `docs/`, `.scratch/<feature>/`, and context records.
- **main Session**: the primary session bound to a Workspace. It handles initialization, task breakdown, resource allocation, Task Packets, acceptance, and integration, and does not directly write implementation.
- **Worker**: a one-off temporary subagent execution. It receives only the Task Packet and its assigned context and returns a structured Report; it has no long-lived identity or semantic memory.
- **Human**: decides the final PR and merge; explicitly triggers `/workspace-run`; handles Workspace takeover or authorization changes.

## Design principles

Aim to accomplish more and more precise tasks with fewer tokens (token efficiency); the superagent workbench is a means, not the goal. Context, briefs, Task Packets, and Worker input carry only the necessary information; the design and acceptance of every new feature must pass this test.

## Capabilities

### Workspace entry and panel

- Detects and validates an existing Workbench layout; explicit import is a read-only check and does not modify existing repositories or documents.
- Creates a minimal Workspace layout and registers it as a DSH project; supports docs-only.
- Main Session binding and explicit takeover: a Workspace has only one main Session at a time; a Session can own multiple Workspaces.
- A Worker (a subagent-origin Session) can never become the main Session; Agent tools cannot take over on behalf of a human and can only prompt the user to act in the panel.
- Workspaces created by the new plugin are marked as auto-initializable; imported/discovered existing Workspaces are marked as existing and are not auto-prompted.
- A separate right-sidebar tab: create, import, enter, and release Workspaces, show initialization status, and provide a re-initialization entry; the panel only calls Host operations and does not read the filesystem.
- Panel, tab, initialization range names/descriptions, Client errors, and panel Host operation errors follow the DSH global language (zh/en; other languages fall back to English); Host command errors keep the original English message: en shows the source text, zh shows a Chinese explanation.
- Tool/parameter descriptions, skill descriptions, and command descriptions read the DSH settings' `locale.preference` at plugin load time to choose zh/en; switching language takes effect after a DSH restart. Skill body text, tool results/errors, and non-panel Host errors remain in English.
- On Web and DSH Desktop, the panel's automatic-open check and mount/Session-switch read-only `overview` and `init-status` reads go through an optional read-only `webServer` prefix route `GET /superagent-workbench/api/read`. The route accepts only `overview` and `init-status`, resolves the live Agent from the request's current Session id (never creating an Agent), and reuses the existing `WorkspaceOperations` / `InitOperations` reads without writing state; auto-open and the panel still share the overview store and one read per attach, so read-only reads leave no `command/run`. The Client builds a same-origin read transport only on an HTTP(S) origin or the DSH Desktop application origin `dsh-app://app`: Web uses a same-origin HTTP(S) fetch, while Desktop uses a same-origin fetch that the Desktop `dsh-app` protocol bridge forwards to the authenticated Host; other origins (`file:`, `data:`, etc.) get no transport. When `webServer` is missing, the route is unregistered/unavailable, or the transport fails, the Client falls back to the existing `superagent-workspace` Session command (base-only Host behavior is unchanged); real errors (authentication, invalid requests, a non-live Session) are shown without falling back. Write actions (create/import/enter/takeover/release) and `init-claim`/`init-select` still use the Session command and keep command records; the global Workspace list remains visible to the whole plugin and is not filtered to the current Session.
- Retained `superagent-workspace` write commands (create/import/enter/takeover/release) and `init-claim`/`init-select` records in the Session timeline use a custom row registered for the `conversation.chat.commandview` slot by command name; this changes presentation only: the localized title is "Superagent Workbench", the summary is action-specific, success/running/error/malformed JSON all have readable fallbacks, and the raw single-line JSON is never the default summary. Each row has a native keyboard-operable button to expand/collapse; the expanded area shows the operation explanation, pretty-printed request JSON, and pretty-printed result JSON. No views are registered for other commands, and command input/output, error envelopes, recorded payloads, write/claim routing, and the read-only remote route are unchanged; the Client still imports no DSH Client runtime package.

### Initialization (`workspace-init`)

Four fixed ranges with no default value; the panel's fixed form, the `superagent_init` tool, and the `/workspace-init` skill share the same Host operation.

| Range | Content |
| --- | --- |
| 1 | Five fixed human-answer slots (prototype, front-end/back-end test environments, account sources, conventions and prohibitions) + start command detection confirmation, completing `AGENTS.md` |
| 2 | On top of range 1, draft `docs/prd.md` / `docs/design.md` only when missing, marking unknown items TBD |
| 3 | Read existing repositories and documents only; write a dated status note that does not overwrite a same-named one |
| 4 | No initialization; only record the chosen state |

- Fixed questions are asked only by plugin tools during an Agent turn; the model cannot invent questions or default the range.
- Only fill empty slots or slots that still contain TBD markers; existing values are not overwritten; deleting a slot marker is treated as human takeover.
- Requirement sources for range 2 are taken only from the form/persisted state; empty values are marked TBD and are not generated or overwritten by the model.
- Every completed range 1/2/3 appends an initialization Context record through the shared writer; range 4 writes no files and no records.
- For a new Workspace, the prompt is shown automatically at most once: skip, close, and timeout all count as shown; afterward it can only be reopened manually.
- Initialization state is stored in the plugin's own data and compared against the most recent initialization Context record; conflicts are reported, with workspace files as the source of truth.

### Requirement Grill (`workspace-grill-with-docs`)

- Optional, human-triggered only: before a spec, the human explicitly runs `/workspace-grill-with-docs`; it is not a mandatory gate, does not block `/workspace-implement-spec`, and neither the model nor a Worker can invoke it.
- Runs in the main Session bound to the Workspace; if unbound, it stops and asks the user to enter from the panel. Handles one feature at a time: auto-locate when unique, list for human selection when multiple, ask for the feature name when none; at the end, create a missing `spec.md` skeleton (`Status: draft`, without changing an existing Status).
- First reads `AGENTS.md`, `WORKSPACE.md`, `GLOSSARY.md`, `docs/prd.md`, `docs/design.md`, `docs/notes/context.md`, `docs/adr/*`; existing specs and tickets are read as needed; each document is read once, and questions cite sections instead of repeating the text; code facts are investigated by dispatching subagents as needed.
- Reuses the global `grilling` and `domain-modeling` skills; if either is unavailable, the missing part follows the embedded compact fallback: a design tree, a per-round frontier, a recommended answer for each question, and ending only when the frontier is empty; terminology comes from `GLOSSARY.md`, and an ADR is proposed when necessary.
- Human-directed questions are asked one at a time: feature selection, feature naming, and every grill question go through a DSH native `ask_user_question` card, one question per call; each card has a clear header, the recommended answer comes first and ends with `(Recommended)` or `（推荐）`, and meaningful alternatives include a tradeoff description. The card's `selected`/custom result is the human's answer; a skip (empty `selected` and no `custom`) or a pending result is not confirmation. Where the global `grilling` skill's prose Q1/Q2 format conflicts, this skill's card rule wins; if `ask_user_question` is unavailable, the skill falls back to the original prose-question protocol. Subagents concurrently handle only mutually independent questions, and their answers are facts or opinions—writes to Context can only be `agent-inferred` + `pending`, while a human's answer yields `human-confirmed`.
- Unresolved-question lifecycle: the moment a question is skipped or left pending by a timed preset, write it and why it is unresolved (skipped, or timed pending with no answer yet) into `## 未决问题` in `spec.md`; write only the question and reason, with no options, recommendation, or Q&A transcript, and never as a confirmed Context record. Do not retry immediately; continue the other independent frontier questions (dependents keep waiting). Before closing, retry each still-unresolved question once; if it is still unanswered, keep it. On the next explicit `/workspace-grill-with-docs` invocation, re-ask those questions first; after an answer, record the decision in "Decisions / Non-goals" and remove the item. The default blocking mode produces no pending result; only a timed preset does. A pending result is not an answer and the original card remains answerable: a late answer settles the item, and an item still unanswered at closing follows the same unresolved path. Shared understanding is not claimed while items remain.
- After each human confirmation round, immediately append the decision to "Decisions / Non-goals" in `spec.md`, and append conflicts confirmed in that round to "Impact on existing docs" (conflicting object, judgment, and suggested change); at the end, use `superagent_context` to record the execution-affecting `human-confirmed` decisions and suggest the next step; do not automatically change `docs/prd.md` / `docs/design.md`; GLOSSARY/ADR are updated immediately per domain-modeling.
- Does not save the Q&A process and does not create `grill.md`; independent of initialization range 2, and does not change initialization, `/workspace-run`, or the legacy plugin; at the end, suggest the next step: synthesize the spec with `/workspace-to-spec`, then split tickets with `/workspace-to-tickets`, then `/workspace-implement-spec`.

### Local workflow (`workspace-to-spec` / `workspace-to-tickets` / `workspace-implement-spec`)

- The plugin ships all three skills as human-only (`userInvocable: true`, `modelInvocable: false`) and adds them to the Worker plugin-skill deny list; their provider stays `dsh-superagent-workbench`, and descriptions follow `localizeHostText` for zh/en. No external short names are registered, and no Matt Pocock skills need to be installed; the global `grilling` / `domain-modeling` skills remain optional.
- `workspace-to-spec`: selects one feature (auto-locate when unique, let the human choose when several, ask for a name and create the directory/spec skeleton when none), then only synthesizes the current conversation, Workspace documents, existing `spec.md` / tickets, and grill decisions; it fills missing Problem Statement, Solution, User Stories, Implementation Decisions, Testing Decisions, Out of Scope, and Further Notes. It preserves the existing "Decisions / Non-goals", "Impact on existing docs", and "Open questions" sections and confirmed decisions, adding only missing content; facts not derivable from existing material are marked `待补`/unresolved without inventing, promoting unconfirmed recommendations, or editing `docs/prd.md` / `docs/design.md`; it does not interview again (no `ask_user_question` except feature selection), writes no Q&A process or `grill.md`, and reports the spec path and next step `workspace-to-tickets`.
- `workspace-to-tickets`: reads the spec and existing tickets, stopping and pointing to `workspace-to-spec` when the spec is missing. Before splitting it shows a proposed plan — each ticket's title, `Blocked by`, delivery scope, and granularity — and writes files only after explicit human confirmation or adjustment, never immediately. Slices are small vertical slices with end-to-end verifiable outcomes, numbered from dependency upstream and preserving `Blocked by`. One ticket per file at `.scratch/<feature>/issues/NN-*.md` in the plugin Task ticket format (What to build / Blocked by / Status / checkable acceptance); it creates or closes no parent issue, creates no Task worktree, dispatches no Worker, and starts no run; after writing it points to `workspace-implement-spec`.
- `workspace-to-tickets` reads only local files: no Gitee API, Gitee work item/PR, external issue tracker, or Gitee credentials; `.scratch` is the only tracker.
- `workspace-implement-spec` is a thin alias of `workspace-run`: it is not a second orchestrator, run store, Worker dispatch path, or review path; it reads `workspace-run.md` in the same directory and follows the same `superagent_run` loop, state, lease, integration, and review. In `workspace-run-operations` the Host explicit-invocation check accepts both `workspace-run` and `workspace-implement-spec` (a skill-invocation event, or a user message whose first line is the `/workspace-implement-spec` command form); one invocation is still consumed once, and `/workspace-run` remains available.
- When the spec's `## 未决问题` is non-empty, `workspace-to-tickets` and `workspace-implement-spec` list every unresolved item and its affected scope and continue only after explicit human confirmation (the human may also refuse or go back to `workspace-grill-with-docs`); this is not a hard gate, does not claim shared understanding, and does not settle or remove items in this feature.

### Bug feedback (`workspace-report-bug`)

- Human-only (`userInvocable: true`, `modelInvocable: false`) and added to the Worker plugin-skill deny list; the provider stays `dsh-superagent-workbench` and the description follows `localizeHostText` for zh/en. Neither the model nor a Worker can create a bug ticket on its own.
- Handles one feature at a time and writes `.scratch/<feature>/issues/NN-*.md`; the head carries `**Kind:** bug` and `**Regression of:** <feature>/<NN>`. The referenced Task must exist and its `execution` must be `done`, otherwise the Host rejects the report with the reason; when the origin cannot be traced, an explicit `无` is allowed only with a recorded discovery source (who, when, where).
- The body records the phenomenon, reproduction steps, expected vs actual behavior, and the originating Task; the new ticket is always `Status: ready-for-agent` with an empty `Blocked by`, entering the `/workspace-run` dispatchable frontier directly. The original `done` Task keeps its state and is never reopened or rewritten.
- Before writing, `superagent_task` action `bug_matches` lists near-duplicate tickets: same feature with the same `Regression of` first, then title/phenomenon text similarity. This only informs the human's choice between a new ticket and appending, and never blocks creation.
- The skill asset embeds the plugin's own compact diagnosis protocol: reproduce (minimal steps) → locate layer (configuration/contract/implementation/environment) → root-cause hypothesis → minimal verification → fix scope. Diagnosis is not a hard gate, does not depend on or reference an external diagnosis skill, and its conclusions are recorded in the ticket for the fix Task.
- A `Kind: bug` fix Task Packet automatically carries the same diagnosis protocol (its reference and five steps) plus explicit regression requirements: the done Report `verification` must contain both a `reproduction:` entry (reproduction steps and the pre-fix result) and a `post-fix:` entry (the result of the same steps after the fix). Integration checks this before any merge and refuses with exactly the missing evidence when either is absent, preserving the task worktree, task branch, and ticket scene; `set_execution done` refuses the same way. Ordinary Task Packets and the execution state machine are unchanged.
- Local by default: nothing is written to `docs/bugs/`, and ticket creation calls no external tracker. When the human explicitly asks for a push, the main Session calls `superagent_task` action `push_issue` (`feature`, `task`, plus `repo` when the Workspace has several repositories). The Host detects Gitee (first)/GitHub/GitLab and `owner/repo` from that repository worktree's Git remote, covering `git@host:owner/repo.git`, `ssh://git@host[:port]/owner/repo.git`, and `https://host[/group/subgroup]/repo.git` SSH/HTTPS forms.
- The push is idempotent on `platform + owner/repo + number`: an existing `External` entry for the same repository updates that issue's title/body (PATCH/PUT), and only a missing entry creates one (`POST`). On success the Host writes `**External:** <platform>:<owner>/<repo>#<number> <url>` into the ticket head; entries for different repositories coexist. Pushing again never creates a duplicate. The external issue is a collaboration outlet; the local ticket remains the single source of truth.
- The issue title comes from the ticket title, and the body maps only the phenomenon, reproduction steps, expected vs actual behavior, and originating Task. It reads no other Workspace file, Worker Report, or Context record, and redacts the active token once during rendering, so unrelated Workspace content cannot leak.
- Credentials resolve through DSH `ctx.credentials` first (managed file, then launch environment / project `.env` / harness-home `.env`), then the process environment (`GITEE_TOKEN`, `GITEE_ACCESS_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN`, `GITLAB_TOKEN`, `GLAB_TOKEN`, and so on), then an existing `gitee auth token` / `gh auth token` / `glab auth status --show-token` login. The token travels only in a request header and is never written to the repository, ticket, Report, or log. HTTP 401/403/404/422/429 report a rejected credential, missing issue-write permission, invisible repository, invalid payload, or rate limit respectively; no failure reports success.
- A push never closes or reopens an issue, adds labels/assignees, or changes external issue state, and it never calls Gitee/GitHub/GitLab work item APIs; it only creates or updates the recorded issue title/body. The `done` Task keeps its state, and the human confirms the fix and closes the bug.
- Close (external issue): only after explicit human authorization, through `superagent_review` action `close_issues`. The closeout lists unrepaired bug tickets once (ticket id + title + `Regression of` originating Task, no per-ticket nagging) and the open external issues attached to locally fixed (`done`) bug tickets; it adds no bug-count statistics and no release-blocking flag. `close_issues` accepts only the closeout selections or the whole batch the human explicitly approved with `closeAllCloseable`; an issue on an unfinished bug ticket is always skipped, and no external write is sent before authorization. Gitee/GitHub use `PATCH /issues/<n>` `{ state: "closed" }` and GitLab uses `PUT /issues/<iid>` `{ state_event: "close" }`; success appends an `external-close:<platform>:<owner/repo>#<n>` reference under `## Executions`, failure writes `external-close-failed:` with the reason, and an issue already recorded as closed is never requested twice.
- Import (external → local): `superagent_task` action `import_issue_preview` accepts a Gitee (first)/GitHub/GitLab issue URL or `<owner>/<repo>#<number>`. A short reference uses the `repo` worktree slot, from whose Git remote the Host resolves the platform and host. The reference must yield a platform, `owner/repo`, and a positive number; malformed URLs, pull/merge requests, missing numbers, unknown hosts, and short references without a repository are rejected with the reason before any request is sent.
- Reads are GET only: Gitee/GitHub use `/repos/<owner>/<repo>/issues/<n>` and GitLab uses `/projects/<url-encoded owner/repo>/issues/<iid>`; comments use `/comments` or `/notes`. Credentials reuse the `push_issue` resolver (DSH credential store/environment layers, then a local `gitee`/`gh`/`glab` CLI login) and the token stays in the request header. The first post is fetched by default; `includeComments: true` adds comments. Title, body, author, and comment text are redacted against the active token, and an oversized body is truncated. The preview returns a content-bound `approvalToken`, writes nothing, and reports an already imported issue instead of fetching it again.
- Main-Session verdict: the model must return `yes` / `no` / `needs-more-info`, non-empty reasoning, and at least one concrete code or document reference (for example `src/task-tools.ts:517` or `docs/DETAIL.md`). A verdict that only restates the issue title/body is rejected. The Host does not judge for the model; the verdict is recorded as part of the write.
- Write gate: `import_issue_apply` writes only with `confirmed: true` and the preview `approvalToken`. It re-reads the issue and verifies the token; changed content is refused and must be previewed again. `yes` uses `report_bug` to atomically write one local ticket carrying `**Kind:** bug`, `**External:** <platform>:<owner>/<repo>#<number> <url>`, and an `## Import verdict` section; an unknown originating Task records `Regression of: 无` with the external issue as the discovery source, while a known `done` Task may be named. `no` writes `.scratch/<feature>/wontfix/<platform>-<owner-repo>-<number>.md` with the reasoning, references, external identity, and body, and creates no ticket; `needs-more-info` writes nothing.
- Idempotency and read-only: the Host scans every `.scratch/*/issues` `External` entry and every `.scratch/*/wontfix` record across the Workspace, so the same `platform + owner/repo + number` only reports the existing ticket or record. A `yes` import is refused while a wontfix record exists, and the human must resolve that record first. Import never adds labels/comments/assignees, closes or reopens, or changes external state, and never calls a work item API.

### Context

- `docs/notes/context.md` uses a human-readable, machine-parseable stable record format: stable id, date, source/author, source nature, status, impact scope, decision/question, open questions, supersession relationships, and links.
- Authority rules: `confirmed` can only come from human confirmation; agent inference can only be pending or superseded; a human-confirmed record cannot be superseded by an agent-inferred record; history is append-only and never deleted.
- Serialized + atomic writes avoid lost updates under concurrency; when an older Workspace already has the file, append or update only according to supersession rules, without overwriting unrelated text.
- context brief: injected once into the bound main Session when entering/activating a Workspace, ≤500 tokens; includes repositories/current branches, key documents and full-index pointers, and at most the 5 most recent context records; excludes PR status, chat transcripts, and Worker content.
- Injected only once per (Session, Workspace) and not repeated after a Host restart/recovery; injection does not wake the Session or change the working directory; a Worker never receives it.
- `superagent_context_brief` can read on demand the brief generated by the same rules.

### Task and Worker

- Tasks reuse the tickets in `.scratch/<feature>/issues`; the triage `Status` is never changed; the plugin only adds `Execution` / `Worker` / `Reports`, an `## Executions` section, and the `External` links written by an explicit human push or import.
- Execution states: `pending / running / review / done / blocked / needs-decision / failed`; `review` and `done` are explicitly distinct; the `Worker` field points to the active Worker while running and is `none` when idle.
- Older tickets lacking execution fields are treated as `pending`; `Blocked by` accepts ticket numbers, feature-qualified ids, or unique titles; unresolved/ambiguous blockers make a Task ineligible and are reported.
- Task worktree: `<workspace>/.scratch/<feature>/worktrees/<NN>-<slug>/<repo>`, one per repository, branch `task/<feature>/<NN>-<slug>`, created from the requirement HEAD at creation time; no fetch/rebase/push.
- Before creation, check that the requirement worktree is clean (including untracked files, excluding ignore rules); if not clean, refuse; do not stash/commit/reset.
- Task Packet five-block validation: task contract, per-repo resources, human-confirmed facts only, permissions and tools, delivery contract; no persistent file is created—the Worker Session log is the actual input record.
- Workers are spawned through the official subagent `spawn` as non-inherited, with cwd at the task root (Workspace root for read-only Tasks); the initial input contains only the Task Packet.
- Worker tools/skills are determined by the Task Packet and restricted through the official `tools.restrict`/`guard`; plugin task/context/initialization/orchestration tools are disabled for Workers, `structured_output` is preserved; Workers cannot write tickets or Context.
- Report: `done` must have non-empty verification evidence; non-`done` must state the reason and completed portion; a write Task's `done` Report must also list at least one commit SHA in `commits` for integration verification; an invalid or missing Report is marked failed, without faking success.
- Worker `done` → the ticket enters `review`; other states map to the corresponding execution state; the Report is appended under `## Executions` without overwriting other ticket content.
- A Report may carry optional structured `needs` (`answer` / `review` / `blocked`), written as the `- **Needs:**` line of its `### Execution N` entry (omitted when absent). The Host validates the `needs` mapping against `reportStatus` (`done` → `review`, `needs-decision` → `answer`, `blocked`/`failed` → `blocked`) and the current execution state (only `running` or the mapped state; a `done` ticket is never reopened), refusing conflicting writes with a reason. Old tickets without `needs` fall back to execution-state derivation and are not backfilled.
- `need-you` has no second store: the pure function in `src/task-stage.ts` derives `person / working / idle / ended` from the execution state, latest Worker Report status, and `needs` in a fixed order (`done` → ended; `pending` / `running` are excluded from person first; then `answer` → `review` → `blocked`). The `superagent_task` action `need_you` read-only walks every feature in the current Workspace and returns `stage === 'person'` tickets (`id`, `title`, `feature`, `waitsFor`) without changing any state.

### Integration and cleanup

- Integrates only Tasks whose execution state is `review`, whose latest Worker Report is `done`, and that have verification evidence.
- Pre-merge checks: the requirement worktree is clean, the task branch/worktree still exists and belongs to that Task, and all changed paths remain within the scope allocated by the Task Packet; any failed check blocks the merge.
- Hard pre-merge gates (all skipped for read-only Tasks; a failure preserves the task worktree, task branch, and scene and leaves the ticket in `review`):
  - Run `git rev-list --count <baseline>..<taskBranch>` per repository; a count of 0 is refused with the stable code `no-new-commits`, naming the repository, branch, and baseline. Commit count is authoritative rather than a non-empty diff.
  - Check the task worktree's `git status --porcelain --untracked-files=normal`; a non-empty result is refused with the stable code `dirty-task-worktree`, listing the first few dirty paths, before any merge runs so no merge commit is created.
  - A write Task's `done` Report must carry at least one `commits` SHA; every SHA must exist in a task branch history and fall inside that repository's `baseline..taskBranch` range. A missing or unverifiable commit makes the done Report invalid (treated as failed), names what is missing, and never enters a merge.
- Uses a non-fast-forward merge commit to merge into the current branch of the requirement worktree; no rebase/cherry-pick/force overwrite/branch switching.
- On conflict, abort the merge and keep the requirement worktree clean; multiple repositories are integrated per repo; on any failed step, stop and report integrated/unintegrated repositories; already integrated repositories are not rolled back, and the Task becomes `blocked`.
- Post-merge fallback: compare `<baseline>..<requirement HEAD>`; no change at all yields the stable state `verification-failed`, nothing is marked done, and the Task never becomes `done`.
- After successful integration and verification, the Task becomes `done` and clean task worktrees/branches are cleaned up; if there are uncommitted changes or cleanup fails, the scene is preserved.
- `blocked` / `needs-decision` / `failed` are not automatically cleaned up; no per-ticket independent code review; no push, no PR creation, no merge to trunk.

### `/workspace-run` orchestration

- `workspace-run` (and its thin alias `workspace-implement-spec`) is a human-invocable-only skill (model-invocable=false); it must be started with an explicit `/workspace-run` or `/workspace-implement-spec` and handles one feature at a time; with multiple features, one must be selected first.
- After the main Session submits a plan, the Host schedules deterministically: find the ready frontier in ticket-number order, default concurrency 3, constrained by `worker.maxConcurrent` and DSH subagent capacity; at most one active Worker per Task at a time.
- Fixed order: read task graph/ready set → check requirement worktree → create task worktree → generate and validate Task Packet → start Worker → collect Report → main Session acceptance/integration → update ticket and Context record → next.
- After a non-`done` Report, automatically redispatch at most once, and only when the main Session performs a **pre-authorized bounded repair**: only adding confirmed Context fact references and/or re-ensuring the existing Task worktree is allowed; it cannot change scope/acceptance/permissions/repositories/read-only flag/write boundaries; stop when no repair is available or new authorization is needed.
- Stop conditions preserve the scene: a Task ultimately `blocked`/`needs-decision`/`failed`, a need to change scope/acceptance/permissions, no ready Tasks but unfinished work remaining, or inability to repair within existing authorization.
- Each Task result appends one agent-inferred, pending Context record; no implementation is written, no PR is raised, no push, no merge to trunk.
- run and recovery share a per-Workspace active lease: recovery and overlapping starts are rejected while a run is live.

### Stopping: soft stop and hard stop

- A human can stop at any time: `superagent_run` action `stop` (parameter `mode: "soft" | "hard"`, omitted means the default `soft`), or the stop block in the panel (both modes are explicitly selectable, soft by default). The panel Session command `superagent-run` (`{ action: "stop", mode?, feature? }`) and the tool action call the same `operations.stop` and the same owner/ancestor authority check.
- The loop checks its stop signal **before every round and before every wait** (an explicit stop request or the caller abort signal). On abort it stops dispatching new Tasks, ends the loop, finalizes, and releases the per-Workspace lease in `finally`.
- Soft stop (default): no new Task is dispatched; running Workers are not interrupted, they finish normally and their Report/integration is handled, then the run ends with `stopReason: "soft-stop"`.
- Hard stop (explicit): every running Worker activation is cancelled through `ctx.subagents.interrupt` with the calling live Agent's `{ kind: "ancestor" }` authority; each running Ticket moves `running -> blocked` and records a blocked execution entry, with the worktree, task-branch commits and scene preserved and **no `failed` write**. The run ends with `stopReason: "hard-stop"`. A dispatch that has not published yet observes the hardStop signal and also records `blocked`.
- Authority: only the owner of the run (the Session that called `start`, or the orchestrator) or a live Agent on its creation-ancestor chain may stop it (the main Session is the orchestrator's parent and authorizes through the ancestor chain; the panel uses the receiving Session as actor). An out-of-chain call throws `stop-not-authorized` and cancels no Worker; a Worker still cannot call `superagent_run`.
- A stop never auto-resumes the run: its grant is still revoked at the terminal state and a later run needs a new explicit `/workspace-run` authorization. The `blocked` Ticket and the preserved task-branch commits remain available for a later run to continue.

### Orchestrator Session and run grant

- The main Session's `superagent_run` action `delegate` (`feature` + `plan`) issues a durable run grant, spawns an orchestrator child Agent Session bound to it, and returns immediately (`orchestrator` Session id, `orchestratorName`, `grantId`, `authorizedBy`); the main Session turn is free again and can keep talking to the human. The `issue` + main-Session `start` synchronous path remains; `start` with a grantId bound to an orchestrator is the orchestrator path.
- A grant is `{ id, workspace, feature, authorizedBy, orchestrator, issuedAt, expiresAt, status, invocationSeq?, startedAt?, startedBy?, revokedAt? }`, stored in `$DSH_HOME/data/dsh-superagent-workbench/run-grants.json` (serialized read-modify-write + temp-file rename). One feature has at most one active grant at a time; the 24-hour unstarted expiry only blocks a run that has not started; finalize revokes the grant when its run reaches a terminal state; `issue`/`delegate` consume the latest explicit `/workspace-run` / `/workspace-implement-spec` invocation in the calling main Session log.
- The orchestrator is created by the official `spawn` subagent (`name`, `childId` = grant.orchestrator, `parent` = the main Session, `cwd` = the grant root, `delivery: caller`), `origin: subagent`, delegation depth 1; one per run and one-to-one with its grant; the orchestrator role is released when the activation result settles. The name is `orchestrator-<feature-slug>-<first 8 grantId chars>`; the preset is the main Session's current preset (no `agentPreset`); the model route is the main Session's current model (no `agentOptions`); the initial prompt carries the `Superagent Run Orchestrator` marker, the grantId and the single action `superagent_run action start`; the plan is not left to the model to rewrite.
- The orchestrator calls the SAME `superagent_run` Host loop (the same `createWorkspaceRunOperations`). `delegate` clones the main Session's Task Packet plan into an `OrchestratorScope`; when the orchestrator `start` omits `plan` the Host uses it, and a different plan throws `invalid-plan` (it cannot change goal / acceptance / nonGoals / permissions / repos / facts / readOnly / write boundaries). The run state keeps `mainSessionId` as the authorizing main Session and adds `owner` naming the orchestrator Session.
- The orchestrator permission set is a role whitelist (decided by `worker-policy` on the exact Session id; Worker policy is unchanged): `superagent_run` (`start`/`status`/`stop`), `superagent_task` (`list`/`need_you`/`readiness`/`set_execution`/`append_report`/`create_worktree`/`cleanup_worktree`/`integrate`), `superagent_task_packet`, `superagent_worker` and the read-only `read`/`glob`/`grep`. Arguments of `superagent_worker`/`superagent_task_packet` must equal the delegated plan exactly or the call is refused with `ORCHESTRATOR_DEFINITION_FORBIDDEN`; `issue` is refused with `ORCHESTRATOR_RUN_ACTION_FORBIDDEN`; `superagent_context`, `superagent_review`, `superagent_workspace`, `superagent_init`, `superagent_recover`, `superagent_context_brief` and any non-whitelisted tool are refused with `ORCHESTRATOR_TOOL_NOT_ALLOWED` (all with a readable reason). Workers and auxiliary reviewers still cannot call any `superagent_*` plugin tool.
- The orchestrator is not a main-Session binding: `withOrchestratorWorkspaceBinding` makes `requireBoundMain` return `OrchestratorScope.workspace` (the grant's `workspace` root) for a live orchestrator. The orchestrator `start` path also validates the grant root: the grant exists and `orchestrator` equals the calling Session, `workspace` is still a registered Superagent Workspace whose `mainSessionId === authorizedBy`, and the layout check is `valid`; a failure throws `workspace-changed`/a grant error before the lease, the run state write, or any dispatch — it never starts the run.
- Orchestrator depth: main Session (depth 0) -> orchestrator (depth 1) -> Worker (depth 2), so `subagent.maxDepth` must be >= 2. `delegate` checks `ctx.subagents.resolveMaxDepth()` before issuing a grant; insufficient depth records a `launch-failed` need-you row and throws the readable `subagent-depth-insufficient` (current value and the minimum 2); `start` re-checks against the actual `delegationDepthOf(agent)`. It never silently fails and never raises the Host setting itself.
- `need-you` gains a derived orchestrator-failure row: `orchestrator-failures.json` keeps the latest `{ workspace, feature, kind: launch-failed | run-start-failed | model-error, message, grantId?, orchestrator?, at }` per Workspace feature. `task-operations.needYou` turns each failure into a synthetic `TaskView` via `orchestratorFailureNeedYouRow` (`id = orchestrator-failure:<feature>`, `stage: person`, `waitsFor: blocked`, `execution: failed`, title carrying the reason and "Re-authorize or retry") and returns it in the existing `need-you` tool output without writing a ticket file. Launch failures (including insufficient depth), a `start` error before the run starts, and model errors (`stopReason` other than `completed`, with diagnostic) all write a row; an orchestrator that `completed` without starting its run is also recorded as `run-start-failed`; when the orchestrator ends without starting its run, its `issued` grant is revoked (reason `orchestrator-failed`) so a fresh explicit `/workspace-run` can re-authorize; a successful `delegate` or successful `start` clears the old row.

### Recovery

`superagent_recover` handles Host restart or plugin reload:

- Scans `running` tasks of this Workspace/feature and their Worker Session references; missing process state is never treated as success.
- Reads the final structured Report of the Worker Session: if valid, append per Report rules and map the execution state (`done` → `review`); if invalid or missing, mark `failed`.
- Idempotent: repeated entry does not append duplicate Reports, clean up, merge, or start Workers; already `done` Tasks are skipped.
- Does not change triage `Status`, does not roll back already integrated merges, does not delete uncommitted content; preserves worktrees/branches, and writes conditions requiring human follow-up into the result and Context record.

### Overall review and wrap-up

`superagent_review` can only be recorded after all Tasks are `done` and integrated, and it is performed only once per completed Task set:

- The main Session performs the review itself, or calls `auxiliary` to dispatch a read-only auxiliary reviewer through the official subagent runtime (no Task ticket, not a Worker, only read-only tools and `structured_output` allowed).
- Reviews are written to disk according to workspace conventions: before a PR, `.scratch/<feature>/reviews/<agent>.md`; when a PR exists, `docs/pr/<n>/review-<agent>.md`; and a `review:` reference is appended to the `## Executions` of the last completed Task.
- Findings must become new Tasks (using `findingTasks` if available) or be left for humans; never report pass while findings remain.
- The wrap-up summary includes completed Tasks, open issues, still-unrepaired bug tickets, closeable external issues, preserved worktrees/branches, and human next steps; it does not automatically change implementation, create a PR, git push, or merge to trunk.
- `close_issues` closes external issues only after explicit human authorization: the human either selects the issues listed by the closeout or explicitly approves the whole `closeAllCloseable` batch; without authorization it only reports the closeable list and changes nothing external. Close results and failure reasons are written back onto the ticket, and an issue already recorded as closed is never closed twice.

## Tools and skills

| Name | Purpose |
| --- | --- |
| `superagent_workspace` | List, inspect, create, import, enter, and release Workspaces |
| `superagent_init` | Query initialization state, execute after range selection (`execute`), range 3 reconnaissance (`recon`) |
| `superagent_context` | Main Session appends records to `docs/notes/context.md` and marks supersession (disabled for Workers) |
| `superagent_context_brief` | Read-only; retrieve on demand the context brief generated by the same rules (disabled for Workers) |
| `superagent_task` | Read Tasks, ready frontier, need-you (`need_you`, read-only all person-stage tickets), list near-duplicate bugs and create a local bug ticket, change execution state, append Reports (optionally with structured `needs`), preview/import an external issue (`import_issue_preview` / `import_issue_apply`), push a bug ticket to an external issue (`push_issue`), integrate (`integrate`) |
| `superagent_task_packet` | Validate and generate the five-block Task Packet (does not start a Worker) |
| `superagent_worker` | Start a temporary Worker per the Task Packet, receive and write back its Report |
| `superagent_run` | Start, delegate (`delegate`), issue a grant (`issue`), stop (`stop`, soft/hard), or query one deterministic `/workspace-run` loop |
| `superagent_recover` | Recover interrupted tasks after Host restart/plugin reload |
| `superagent_review` | Overall review state query, record, read-only auxiliary review, and close external issues after explicit human authorization (`close_issues`) |
| `workspace-init` skill | Initialization flow; callable by both humans and the model |
| `workspace-grill-with-docs` skill | Optional Requirement Grill before a spec; human-only |
| `workspace-run` skill | Orchestration loop; human-only |
| `workspace-implement-spec` skill | Thin alias of `workspace-run`, sharing its `superagent_run` loop and authorization; human-only |
| `workspace-to-spec` skill | Synthesizes one feature's spec from existing conversation/documents/grill decisions; human-only |
| `workspace-to-tickets` skill | Shows a proposal, then writes local `.scratch` Task tickets; human-only |
| `workspace-report-bug` skill | Turns a human-reported bug into a local fix Task ticket carrying `Kind: bug` / `Regression of`; on an explicit human request it previews and, after human confirmation, imports an external issue or records wontfix via `import_issue_preview` / `import_issue_apply`, or pushes with `push_issue` and writes `External` back; human-only |

All tools carry the `superagent_` prefix and are available only to the main Session; Workers are explicitly denied, or the tools are removed from the Worker's tool list. A grant-bound orchestrator child Agent Session gets only the whitelist tools (`superagent_run`/`superagent_task`/`superagent_task_packet`/`superagent_worker` and read-only) and only scheduling actions; definition-authority actions are explicitly refused.

## Data and state

- Plugin-owned state lives in `$DSH_HOME/data/dsh-superagent-workbench/` (Workspace binding and initialization state, run state, review state), written atomically with serialization + temp-file rename.
- Documents, tickets, and `docs/notes/context.md` inside the Workspace are the shared source of truth; conflicts between plugin state and files are reported, with files taking precedence.
- Does not read or migrate legacy plugin state; the two plugins can be installed at the same time, with no ownership coordination.

## Permissions and security boundaries

- Main Session binding is an ownership change: entering an already bound Workspace requires the human to explicitly take over in the panel; Agent tools can only return `user-action-required`.
- Workers inherit the main Session's DSH permission/approval policy and cannot elevate privileges; the plugin does not claim OS-level isolation under `danger-full-access`.
- Worker tools/skills are restricted by the Task Packet; `structured_output` must be preserved; Workers cannot write tickets or Context.
- Orchestrator permissions are a role whitelist (run/task/task_packet/worker + read-only): it cannot create tickets, change acceptance, write Context authority, or change permission boundaries; over-privileged calls have stable error codes; the orchestrator Workspace check uses the grant root rather than its own binding.
- Before integration, validate the actual changed paths against the Task Packet's allocated scope; out-of-scope commits must not be integrated.
- All code external actions (PR, git push, trunk merge, release) are not performed by the plugin; the only external issue write is the human-triggered bug-ticket push described above, while import only GETs the external issue and never changes labels, comments, assignees, or state.

## Host configuration requirements

The `/workspace-run` orchestrator sits at delegation depth 1 and must dispatch Workers at depth 2, so the Host profile must set `subagent.maxDepth` to at least 2 (DSH default is 1). In the profile's `cordis.patch.yml`:

```yaml
- id: subagent
  config:
    maxDepth: 2
```

The plugin obeys the Host's depth and capacity policy and never raises it on its own. With insufficient depth, `superagent_run` action `delegate` returns the stable, readable `subagent-depth-insufficient` (with the current `subagent.maxDepth` value and the minimum of 2) and records a `launch-failed` need-you row; it issues no grant and starts no child Session. A Worker that also needs auxiliary subagents relies on the same >= 2 setting.

`worker.maxConcurrent` (default 3, positive integer), `git.timeoutMs` (default 120000, minimum 5000), and `git.concurrency` (default 4, maximum 32) are validated by the plugin Config; invalid configuration fails at load time. The 500-token brief, 10-minute question wait, and at most one automatic replanning are fixed constraints and are not exposed as configuration.

## Known limitations

- Redispatch is awaited inside the scheduler's `handleSettled`: during a retry, other completed Tasks are not processed and empty slots are not filled (concurrency limits, duplication, and retry counts are still bounded).
- DSH subagent capacity is sampled once at startup and then controlled by Host admission.
- The Task Packet is validated twice: once in run and once at Worker dispatch.
- The read-only auxiliary review reviewer has no shell/git and cannot run `git diff`; when a diff must be inspected, the main Session does the review itself.
- Pre-PR review files are not automatically migrated to the PR directory; the human migrates them after creating the PR.
- The run/recovery active lease is in-process state and does not span multiple Host processes; single-machine, single-process use is safe.
- Integration only performs a local merge; PRs, pushes, and trunk merges are always decided by humans.
- In Requirement Grill, when either the global `grilling` or `domain-modeling` is unavailable, the missing part uses the plugin's embedded compact fallback; keeping the fallback in sync with the global skills is left for later.
- Requirement Grill question cards depend on the DSH `ask_user_question` tool being available in the Session; when it is unavailable the skill falls back to its original prose-question protocol, with no separate question UI.
- A measurable token-efficiency metric is not implemented yet; currently only design constraints apply (documents read once, input carries only necessary information, no Q&A saved, etc.).
- Tool/skill description language is determined at plugin load time; switching the DSH language requires a DSH restart; Host descriptions only recognize the DSH-saved `locale.preference` and fall back to English when unset; skill body text, tool results/errors, and non-panel Host errors remain in English.
- The read-only remote channel requires a profile that provides `webServer` and has registered the route; the Client uses that route only on an HTTP(S) origin or the DSH Desktop application origin `dsh-app://app` (Desktop through the `dsh-app` protocol bridge). When `webServer` is unavailable, an older Host does not provide the route, the transport fails, or the page origin is unsupported (such as `file:` or `data:`), the Client falls back to the `superagent-workspace` Session command, and read-only `overview` / `init-status` reads then still appear in the Session timeline. Write actions and `init-claim`/`init-select` always keep their command records whether or not the remote channel is available. The global Workspace list remains visible to all Sessions and is not scoped or filtered to the current Session.
