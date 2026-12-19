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
| Doing a large requirement all at once is risky | One temporary Worker per Task, an independent Task worktree, structured Report then planning Session acceptance |
| Execution needs human monitoring | Deterministic loop after explicit `/workspace-run`; stops only on failure/needs decision/needs authorization |
| No one performs overall gatekeeping at the end | One overall review after all Tasks are done; the Host hard-checks it (no current pass review means the run is not complete and the orchestrator is prompted; findings become needs-decision in need_you; a mid-run failure triggers no review); wrap-up summary handed to the human |

## Core model

- **Workspace**: the requirement directory, holding repository worktrees, `AGENTS.md`, `WORKSPACE.md`, `docs/`, `.scratch/<feature>/`, and context records.
- **planning Session**: the session bound to a Workspace. It handles initialization, task breakdown, acceptance criteria and Context authority, and may read status, report bugs and review; it never authorizes a run, dispatches Workers or integrates. Run authorization belongs only to the Portfolio Controller; execution belongs to the orchestrator, and the feature's overall review is hard-checked by the Host (see [Run orchestration](detail/runs.en.md), "Overall review and wrap-up").
- **Worker**: a one-off temporary subagent execution. It receives only the Task Packet and its assigned context and returns a structured Report; it has no long-lived identity or semantic memory.
- **Subagent labels and hierarchy**: DSH's own Subagents column is unchanged. The orchestrator's `startActivation` label is `Orchestrator · <feature>` / `编排者 · <feature>` (Host language), and a Worker's is `Worker · <taskId>`; the spawn `name` starts with `orchestrator-` / `worker-`, so `path` and the hover origin card show the hierarchy.
- **Repository onboarding**: a planning Session bound to a Workspace submits several rows at once from the panel's bulk form or the `superagent_workspace` `add-repositories` action (type `dev` / `contract` / `reference`, URL or local path, branch, slot). The Host `git clone`s each source under the Workspace root as `<slot>` and appends the `WORKSPACE.md` repository table: `真实仓库` records the source, `分支` the checked-out branch, and `目录` equals the slot. An omitted slot defaults to the repository name (collisions get `-2`); an omitted branch uses the source's default branch. Any failed fetch rolls the whole batch back: the table is not written and every directory cloned by this submit is removed; the table is written atomically only after all clones succeed. Credentials stay with local git; the plugin stores no token. See [Repositories and trunk](detail/repos.en.md).
- **Environment repository rows**: the plugin registers three grouped rows in the DSH Session panel's Environment section through `conversation.session.panel.environment.row`: development repositories (each branch and clean/dirty), contract repositories (the contract tag recorded in `WORKSPACE.md` and its commit), and reference repositories (names only). The v2 repository table is marked with `<!-- workbench-repo-table: v2 -->` and adds `类型` / `契约 tag` columns: a missing type column or an empty type cell means `dev`, an invalid non-empty type is a clear error, and a legacy four-column table without the marker stays readable as all `dev` (no migration). A table whose v2 columns lost the marker or carry a mismatching marker is still readable, but a write warns and is refused instead of silently dropping columns; no repository table or an unknown Workspace returns empty and renders no rows; the forge checkout / local changes / connection rows stay untouched. A contract tag shows only the latest tag and its commit: no fetch, and no comparison against the trunk; see [Client and panel](detail/client.en.md).
- **Contract tag validation + need_you**: every `type: contract` row of the repository table records its own `契约 tag`, and a requirement's Task Packet may reference several of them (a referenced resource carries a validated `contractTag`, the markdown writes `Contract tag: <tag>`, and `contracts.md` lists them). `superagent_contract_tag` (`list` / `set` / `tag`): `list` read-only lists each contract repository's recorded tag, whether it exists, and its existing local tag list (no fetch); `set` writes a typed or chosen tag into that row's `契约 tag` cell (the local tag must exist before writing; a missing one is refused and the table is unchanged; the guard refuses an externally changed table; `set` never creates a tag); `tag` verifies, via the 06 trunk boundary (recorded remote HEAD plus the reserved `main` / `master` names), that the row's `分支` merge result reached the trunk (fetching remote-tracking refs first by default), creates the annotated tag the human named (or chose from existing tags) on that trunk commit and writes it into the `契约 tag` cell - it only adds a tag ref and never merges the trunk, pushes a branch, changes trunk commit content or moves an existing tag; an unmerged / non-trunk / invalid-name / already-elsewhere tag is refused with a readable error and no tag is created. `superagent_task_packet` validation and the `superagent_run` `start` preflight (before taking the lease / writing the run record) check every referenced contract tag via `refs/tags/<tag>^{commit}`; a missing or non-existent tag is refused with `contract-tag-missing` (no run start, no invalid Task Packet reference, no Worker dispatch) and derives a `contract-tag-missing:<feature>` need_you row (`stage: person`, `waitsFor: blocked`, `execution: failed`) naming which contract repository lacks which tag; after the tag is supplied or changed the same grant can `start` again, and a successful start clears the row. See [Repositories and trunk](detail/repos.en.md).
- **Runs activity section**: DSH Session panel activity `superagent.run` (registered through `ctx.sessionPanelActivities.register`, order 190 — before Subagents at 200, on the Session island with the running-run count), aggregated by run: one row per run (feature, orchestrator, DSH seven-state status, relative time), expanding into that run's tickets (ticket number, ellipsized title, state icon, 28px row height, no Worker name). The state mapping and ticket counts consume the shared feature-state projection only (`stage` / `flags` / `counts`, the same one used by `superagent_status`, `action=state` and the options list); no ticket is counted again. In `waiting-integration` it shows the queue request matched through `progress.pending` — kind, task and “已运行 Ns” from its `startedAt` (refreshed every second); `waiting-review` shows that the overall review is awaited; a suspended run never shows as done. A run stopped in failure is `failed`; a human stop is `canceled`. `observe` reads through the read-only `activity` action only while subscribed, stops on unsubscribe, and writes no state; only this Session's runs in the bound Workspace are listed. Stop reuses `superagent-run`'s stop semantics (soft / hard, with a two-press confirmation). See [Client and panel](detail/client.en.md).
- **Human**: decides the final PR and merge; explicitly triggers `/workspace-run`; handles Workspace takeover or authorization changes.

## Design principles

Aim to accomplish more and more precise tasks with fewer tokens (token efficiency); the superagent workbench is a means, not the goal. Context, briefs, Task Packets, and Worker input carry only the necessary information; the design and acceptance of every new feature must pass this test.

## Capabilities

Split into six domains; change only the Chinese and English files of the relevant domain. Cross-domain topics stay on this page. The domain order follows the six-domain definition in the spec.

| Domain | Covers | Chinese | English |
| --- | --- | --- | --- |
| `runs` | `/workspace-run` orchestration, soft/hard stop, Orchestrator Session and run grant, recovery, overall review and wrap-up | [运行编排](detail/runs.md) | [Run orchestration](detail/runs.en.md) |
| `tasks` | Initialization, Requirement Grill, local workflow, bug feedback, Context, Task and Worker | [任务与工作流](detail/tasks.md) | [Tasks and workflow](detail/tasks.en.md) |
| `portfolio` | Portfolio Controller and cross-Workspace scheduling, batch authorization and records, controller run authority, orchestrator reports and automatic advance | [总控与批次](detail/portfolio.md) | [Portfolio and batches](detail/portfolio.en.md) |
| `verify` | Integration and cleanup (including post-integration verification) | [验证与集成](detail/verify.md) | [Verification and integration](detail/verify.en.md) |
| `repos` | the repository table and trunk boundary | [仓库与主干](detail/repos.md) | [Repositories and trunk](detail/repos.en.md) |
| `client` | Workspace entry and panel | [客户端与面板](detail/client.md) | [Client and panel](detail/client.en.md) |

## Tools and skills

| Name | Purpose |
| --- | --- |
| `superagent_workspace` | List, inspect, create, import, enter, and release Workspaces; `add-repositories` bulk-adds repositories (type / URL or local path / branch / slot, all-or-nothing) |
| `superagent_init` | Query initialization state, execute after range selection (`execute`), range 3 reconnaissance (`recon`) |
| `superagent_context` | Planning Session appends records to `docs/notes/context.md` and marks supersession (disabled for Workers) |
| `superagent_context_brief` | Read-only; retrieve on demand the context brief generated by the same rules (disabled for Workers) |
| `superagent_task` | Read Tasks, ready frontier, need-you (`need_you`, read-only all person-stage tickets), list near-duplicate bugs and create a local bug ticket, change execution state, append Reports (optionally with structured `needs`), preview/import an external issue (`import_issue_preview` / `import_issue_apply`), push a bug ticket to an external issue (`push_issue`), integrate (`integrate`) |
| `superagent_task_packet` | Validate and generate the five-block Task Packet (does not start a Worker) |
| `superagent_worker` | Start a temporary Worker per the Task Packet, receive and write back its Report |
| `superagent_run` | Start, delegate (`delegate`), issue a grant (`issue`), stop (`stop`, soft/hard), or query one deterministic `/workspace-run` loop |
| `superagent_portfolio` | Cross-Workspace scheduling for the one persistent Portfolio Controller only: `workspaces`, `need_you`, `status`, `authority_status` (read the durable run authority), `delegate` (explicit `workspace` root and `(workspace, feature)`, authorized by the run-authority ∪ batch union), and the batch actions `batch_authorize` / `batch_status` / `batch_open` / `batch_revoke` / `batch_advance` |
| `superagent_recover` | Recover interrupted tasks after Host restart/plugin reload |
| `superagent_review` | Overall review state query, record, read-only auxiliary review, and close external issues after explicit human authorization (`close_issues`) |
| `superagent_repository` | Remove one repository worktree: development / contract / reference share one guard — a running / review Task referencing it or uncommitted changes in the worktree refuse with the scene preserved; when allowed, delete the worktree and remove only its `WORKSPACE.md` table row; shares the same Host operation as the panel's `superagent-workspace` `remove-repository` action |
| `superagent_git` | Push / PR / merge inside the trunk boundary: `status` is read-only and reports each repository slot's trunk (recorded remote HEAD + reserved `main`/`master`) and assigned branches; `push` pushes an assigned branch; `create_pr` opens a pull request (target may be any branch, including `main`); `merge` merges an intermediate branch into the own feature branch. Any action that would advance the trunk is refused with `trunk-advance-forbidden` |
| `superagent_contract_tag` | Contract-repository tag: `list` is read-only and returns the `contract` repositories, each recorded tag and its existing local tag list (no fetch); `set` writes a typed or chosen tag into the `契约 tag` cell in `WORKSPACE.md` after checking it exists locally, refusing a missing tag without changing the table; `tag` verifies the human merge via the 06 trunk boundary and creates the tag the human named (or chose from existing tags) on the trunk commit, then records it — it only creates a tag ref, never merges the trunk, pushes a branch, changes trunk content or moves an existing tag; bound planning Session only |
| `workspace-init` skill | Initialization flow; callable by both humans and the model |
| `workspace-grill-with-docs` skill | Optional Requirement Grill before a spec; human-only |
| `workspace-run` skill | Orchestration loop; human-only |
| `workspace-implement-spec` skill | Thin alias of `workspace-run`, sharing its `superagent_run` loop and authorization; human-only |
| `workspace-to-spec` skill | Synthesizes one feature's spec from existing conversation/documents/grill decisions; human-only |
| `workspace-to-tickets` skill | Shows a proposal, then writes local `.scratch` Task tickets; human-only |
| `workspace-report-bug` skill | Turns a human-reported bug into a local fix Task ticket carrying `Kind: bug` / `Regression of`; on an explicit human request it previews and, after human confirmation, imports an external issue or records wontfix via `import_issue_preview` / `import_issue_apply`, or pushes with `push_issue` and writes `External` back; human-only |
| `workspace-batch` skill | The human batch command in the controller Session: authorize a batch of `(workspace, feature)` items (or `all ready`), open it, inspect it, advance it and revoke it; the Host writes `batches.json`; human-only |

All tools carry the `superagent_` prefix and are available to the planning Session; the one controller Session gets only `superagent_portfolio` and the read-only tools (`read`/`glob`/`grep`) and is not bound to a Workspace; a grant-bound orchestrator child Agent Session gets only the whitelist tools (`superagent_run`/`superagent_task`/`superagent_task_packet`/`superagent_worker`/`superagent_review` and read-only), may dispatch Workers, integrate and perform the feature's overall review `status` / `record` (without `findingTasks`) / `auxiliary` (scheduling belongs to the controller), has other definition-authority actions explicitly refused, and has no messaging tool — its terminal report lives in its final answer. Workers are explicitly denied, or the tools are removed from the Worker's tool list.

## Data and state

- Plugin-owned state lives in `$DSH_HOME/data/dsh-superagent-workbench/` (Workspace binding and initialization state, run state, review state, the serial integration queue, the controller identity `portfolio-controller.json`, the batch authorization `batches.json`, the controller run authority `portfolio-run-authority.json`), written atomically with serialization + temp-file rename.
- Documents, tickets, and `docs/notes/context.md` inside the Workspace are the shared source of truth; conflicts between plugin state and files are reported, with files taking precedence.
- Does not read or migrate legacy plugin state; the two plugins can be installed at the same time, with no ownership coordination.

## Permissions and security boundaries

- Planning Session binding is an ownership change: entering an already bound Workspace requires the human to explicitly take over in the panel; Agent tools can only return `user-action-required`.
- Workers inherit the planning Session's DSH permission/approval policy and cannot elevate privileges; the plugin does not claim OS-level isolation under `danger-full-access`.
- Worker tools/skills are restricted by the Task Packet; `structured_output` must be preserved; Workers cannot write tickets or Context.
- Orchestrator permissions are a role whitelist (run/task/task_packet/worker/review + read-only): it may use `superagent_review` `status` / `record` (without `findingTasks`) / `auxiliary` for the feature's overall review, but cannot create tickets, change acceptance, write Context authority, close external issues, or change permission boundaries; over-privileged calls have stable error codes; the orchestrator Workspace check uses the grant root rather than its own binding.
- The Portfolio Controller has a narrower role whitelist (`superagent_portfolio` + read-only): it may read `need_you` / run status across Workspaces, read the durable run authority (`authority_status`) and delegate one `(workspace, feature)` with an explicit `workspace` root. Its start authority is the **union of the durable run-authority scope and the still-`pending` items of an authorized batch**: inside the scope no batch is needed, outside it a batch is still required, and a pair in neither is refused as `batch-item-not-authorized`. The run authority never expires and is revocable; revoke only blocks new starts and running runs continue. It cannot grant, widen or revoke the run authority, cannot create tickets, change acceptance or permission boundaries, or write Context authority; over-privileged calls return `PORTFOLIO_CONTROLLER_TOOL_NOT_ALLOWED` / `PORTFOLIO_CONTROLLER_ACTION_FORBIDDEN`; it is bound to no Workspace, resolves the explicit root only through the plugin's own Workspace records, and never reads cwd.
- Before integration, validate the actual changed paths against the Task Packet's allocated scope; out-of-scope commits must not be integrated.
- Code external actions follow the trunk boundary: `superagent_git` may push an assigned branch, open a pull request for an assigned branch (the target may be any branch, including `main` / `master`), and merge an intermediate branch into the own feature branch; any action that would advance the trunk (merge / rebase / cherry-pick into the trunk, or a direct push to it) is refused with `trunk-advance-forbidden`. The trunk is the repository's recorded remote HEAD branch plus the reserved names `main` / `master`; tagging on the trunk does not advance content. Trunk merges, the final PR review, and releases always stay with a human. The only external issue write is still the human-triggered bug-ticket push described above, while import only GETs the external issue and never changes labels, comments, assignees, or state.

## Host configuration requirements

The `/workspace-run` orchestrator sits at delegation depth 1 and must dispatch Workers at depth 2, so the Host profile must set `subagent.maxDepth` to at least 2 (DSH default is 1). In the profile's `cordis.patch.yml`:

```yaml
- id: subagent
  config:
    maxDepth: 2
```

The plugin obeys the Host's depth and capacity policy and never raises it on its own. With insufficient depth, `superagent_run` action `delegate` returns the stable, readable `subagent-depth-insufficient` (with the current `subagent.maxDepth` value and the minimum of 2) and records a `launch-failed` need-you row; it issues no grant and starts no child Session. A Worker that also needs auxiliary subagents relies on the same >= 2 setting.

`worker.maxConcurrent` (default 3, positive integer), `worker.globalMaxConcurrent` (default 6, positive integer; caps the total Workers across all runs, including a direct `superagent_worker` dispatch; over the cap a dispatch queues and the run's `waitReason` / `warnings` give the readable wait reason), `git.timeoutMs` (default 120000, minimum 5000), `git.concurrency` (default 4, maximum 32), `run.heartbeatIntervalMs` (default 10000, minimum 100), and `run.heartbeatTimeoutMs` (default 30000, minimum 200, and strictly greater than the interval) are validated by the plugin Config; invalid configuration fails at load time. The 500-token brief, 10-minute question wait, and at most one automatic replanning are fixed constraints and are not exposed as configuration.

Post-integration verification comes from the plugin Config `verify`: `timing` is `each` (default) or `closeout` (invalid values fail at load time), and `repos` maps repository slots to `{ command, timeoutMs }` (`timeoutMs` defaults to 600000). For example:

```yaml
verify:
  timing: each
  repos:
    repo-a:
      command: mise exec -- pnpm check
      timeoutMs: 600000
```

Unconfigured slots do not run; an explicitly configured empty `command` or non-positive `timeoutMs` yields a readable error at verification time. `verify` is never inferred from the Task Packet's free-text `testEnvironment`. `testEnvironment` describes only the environment or command for the change-relevant tests, not a full verification command; when an old ticket or plan still says `pnpm check` passes, the Task Packet Delivery contract resolves it to the Host post-integration gate requirement and the Worker runs only change-relevant tests plus build/typecheck.

## Known limitations

- Redispatch and integration are asynchronous through the integration queue: with no Worker in flight the run suspends in `waiting-integration` and the Host wakes the orchestrator Session to continue; the direct planning-Session `start` path waits for the result at the suspension point instead of waking another Session. Concurrency limits, duplication, and retry counts remain bounded.
- DSH subagent capacity is sampled once at startup and then controlled by Host admission.
- The Task Packet is validated twice: once in run and once at Worker dispatch.
- The read-only auxiliary review reviewer has no shell/git and cannot run `git diff`; when a diff must be inspected, the planning Session or the orchestrator does the review itself.
- Pre-PR review files are not automatically migrated to the PR directory; the human migrates them after creating the PR.
- Holder activity is judged from this Host's `ctx.agents` registry; two Host processes running concurrently are outside this plugin's concurrency model (the durable lease and heartbeat record a stale reason, but this is not a cross-process distributed lock).
- Integration itself only performs a local merge; push / PR / merge into the own feature branch is a separate `superagent_git` capability called explicitly by the planning Session, trunk advances are always refused, and trunk merges and the final PR review always stay with a human.
- In Requirement Grill, when either the global `grilling` or `domain-modeling` is unavailable, the missing part uses the plugin's embedded compact fallback; keeping the fallback in sync with the global skills is left for later.
- Requirement Grill question cards depend on the DSH `ask_user_question` tool being available in the Session; when it is unavailable the skill falls back to its original prose-question protocol, with no separate question UI.
- A measurable token-efficiency metric is not implemented yet; currently only design constraints apply (documents read once, input carries only necessary information, no Q&A saved, etc.).
- Tool/skill description language is determined at plugin load time; switching the DSH language requires a DSH restart; Host descriptions only recognize the DSH-saved `locale.preference` and fall back to English when unset; skill body text, tool results/errors, and non-panel Host errors remain in English.
- The read-only remote channel requires a profile that provides `webServer` and has registered the route; the Client uses that route only on an HTTP(S) origin or the DSH Desktop application origin `dsh-app://app` (Desktop through the `dsh-app` protocol bridge). When `webServer` is unavailable, an older Host does not provide the route, the transport fails, or the page origin is unsupported (such as `file:` or `data:`), the Client falls back to the `superagent-workspace` Session command, and read-only `overview` / `init-status` / `need-you` reads then still appear in the Session timeline. Write actions and `init-claim`/`init-select` always keep their command records whether or not the remote channel is available. The `repositories` read behind the Environment rows and the `activity` read behind the Runs activity section use this read-only route only and have no `superagent-workspace` command fallback: without the route (or on an unsupported page origin) no repository rows or activity section render.
- **Archiving cannot clean the subagent list**: The only effect `archiveSession` has on subagents comes from `installSubagentArchiveAdmission` (`dsh-subagent/src/archive-admission.ts`): it checks the Session's active (running) subagents, cancels them on archive, and blocks later model steps under an archived ancestor. It does **not** remove `subagentCatalog` entries (the catalog is a parent-owned projection, a separate set from the archive set), so archiving cannot clean the subagent list. Each subagent is a persistent session log that DSH never cleans automatically: `listDescendants()` recursively discovers history members and `maxActiveSubagents` (default 8) caps only simultaneous online children, not cumulative history; this is a known boundary, not a defect. List length is controlled by this plugin's Runs activity section aggregating by run (one row per run; the item count does not grow with Workers) and by DSH's own section folding: when all activity sections combined exceed 10 items, the folded items with the lowest total weight fold first and each section keeps up to 4 active items plus expand / collapse. This plugin adds no archive or cleanup logic and does not change `subagentCatalog`.
- **The Subagents column's completion state cannot be changed**: the activation `label` in DSH's Subagents column is a durable creation label fixed at creation (`dsh-subagent/src/projection-types.ts`); the ended state is derived by DSH from whether the **Session turn ended**, so the plugin cannot change it. When the orchestrator suspends (a run in `waiting-integration` / `waiting-review`), its turn has necessarily ended, so that column necessarily shows done. Read this plugin's Runs activity section for the run's real state (it shows those suspensions explicitly and never shows a suspended run as done), not the completion state in the Subagents column.
