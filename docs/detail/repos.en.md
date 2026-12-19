# Superagent Workbench — Repositories and trunk

[中文](repos.md) | English

Back to the [DETAIL index](../DETAIL.en.md). This file covers only the repository table and trunk boundary; cross-domain topics (Tools and skills, Data and state, Permissions and security boundaries, Host configuration requirements, Known limitations) stay on the index page.

### Repository table

The current Workspace `feat-superagent-v2` repository worktrees (from the workspace `WORKSPACE.md` "repository worktrees" table, v2 shape):

<!-- workbench-repo-table: v2 -->
| Worktree | 类型 | 真实仓库 | 分支 | 契约 tag | 目录 |
| --- | --- | --- | --- | --- | --- |
| `dsh-superagent-workbench` | dev | `.git-store` | `dev` | - | `dsh-superagent-workbench` |

- One real repository can have several slots; branch and repository names stay unchanged, and documents live in the workspace-root `docs/`.
- The v2 repository table columns are fixed as `| Worktree | 类型 | 真实仓库 | 分支 | 契约 tag | 目录 |`; the `<!-- workbench-repo-table: v2 -->` marker above the header is the version marker, and the `WORKSPACE.md` template of a new Workspace writes this empty v2 table (placeholder row).
- `类型` is `dev` (writable development), `contract` (writable contract, delivered as PR + tag), or `reference` (read-only reference). A missing type column or an empty type cell means `dev` (same as legacy), an invalid type value is a clear error, and a legacy four-column table without the marker is read as all `dev` with no migration.
- Reference (`reference`) repositories are read-only: they cannot be assigned to a write Task and cannot enter the writable `create_worktree` allocation.
- Before writing the repository table the version marker is checked: an extended table with a missing `<!-- workbench-repo-table: v2 -->`, a mismatching marker version, or an externally changed header warns and the write is stopped instead of silently dropping columns; a legacy four-column table is upgraded to v2 on its first write.
- The contract tag is the repository's current tag only — whether it is behind the trunk is never compared (see "Environment repository rows" in [Client and panel](client.en.md)).
- The plugin integrates and verifies per repository slot: `verify.repos[<slot>]` maps a slot to a command and timeout; see "Host configuration requirements" on the index page.
- A Task can create one task worktree per repository (see [Tasks and workflow](tasks.en.md)); integration and cleanup are in [Verification and integration](verify.en.md).

### Adding repositories (bulk)

- Entry points: a main Session bound to a Workspace opens "Add repositories" on the Workspace card in the panel; the form lets you add rows of `type` (`dev` / `contract` / `reference`), `URL or local path`, `branch`, and `slot` in one submit. The `superagent_workspace` Agent tool takes the same `repositories` array through its `add-repositories` action; the panel uses the `add-repositories` action of the `superagent-workspace` command.
- Each source is cloned as a `<slot>` directory under the Workspace root (`git clone`, with a `.git` directory inside) and appended to the `WORKSPACE.md` repository table: `真实仓库` records the source (the URL as given or the local path), `分支` records the checked-out branch, and `目录` equals the slot. All three repository types land the same way.
- When `branch` is omitted the source's default branch is used; when `slot` is omitted it is derived from the repository name (the last URL/path segment without a trailing `.git`) and collisions with the table or an earlier row in the same batch get `-2`, `-3`, … appended. A manually given slot must be a safe path segment and must not already exist (a conflict is an error, never a silent rename).
- A source is a URL or a local path: local paths resolve from the Workspace root (absolute paths work too) and are cloned directly; URLs go to `git clone` unchanged. Credentials stay with the local git (SSH key / configured https); the plugin neither reads nor stores a token.
- All-or-nothing rollback: every row is validated first (type, slot, branch name, path), then clones run in submission order. If any row fails, every directory cloned by this submit is removed and `WORKSPACE.md` stays exactly as it was. The table is written atomically (temporary file + rename) only after all clones succeed; if `WORKSPACE.md` changed externally before that write, the submit is cancelled and rolled back. Failure codes are `repository-add-invalid` (bad request), `repository-add-conflict` (slot or table conflict), and `repository-add-failed` (fetch/write failure).
- A legacy four-column unmarked table is still read as all `dev`; the first bulk add rewrites it as the v2 table (marker plus type and contract-tag columns). Extended tables whose marker is missing or changed externally are still refused by the write guard.

### Removing repositories

- Development, contract, and reference repositories are all removable through one guarded Host operation (`RepositoryRemovalOperations.remove`). The panel entry is the right-sidebar tab's "Repository worktrees" block ("Manage repositories" → per-row "Remove" → confirm) through the `superagent-workspace` `remove-repository` action (`repo: <slot>`); the Agent tool is `superagent_repository` (`action: "remove"`, `repo: <slot>`). Both entries call the same implementation, so the rules cannot drift.
- Reference guard: while a `running` / `review` Task still references the repository, removal is refused with an explanation — the reference is the Task's task worktree (`.scratch/<feature>/worktrees/<task>/<slot>` exists) or a persisted run plan assigning the repository to that Task; the error names the Task id, execution state, and source. The worktree and the table row stay.
- Dirty guard: when the requirement worktree's `git status --porcelain` is non-empty (including untracked files), removal is refused and the dirty paths are listed; nothing is stashed, committed, or reset, and the worktree, its changes, and the table row all stay.
- When allowed: a linked worktree is removed with `git worktree remove`, a standalone clone by deleting its directory; then only that slot's row is removed from the `WORKSPACE.md` repository table, leaving other repositories, other rows, and text outside the table unchanged (a legacy four-column table is upgraded to v2 by the table write rules). A worktree directory that is already missing only has its table row synced and is reported as such.
- A slot not in the repository table, a repository-table write-guard conflict, a path that is not a Git worktree, or an unreadable Git status is refused with the scene preserved; a refused removal changes no file or table row.
- After a successful removal the panel re-reads `repositories` and dispatches a `window` event so the Environment rows refresh; the panel's repository list is read from the read-only `repositories` action only when "Manage repositories" is opened (no command fallback, nothing written to the Session timeline).
### Contract tag validation and need_you

- A requirement can register several contract repositories: each `contract` row of the `WORKSPACE.md` repository table records its own tag in the `契约 tag` cell (one tag per contract repository), and a Task Packet `repos` list may reference several of them. A referenced contract repository resource carries its validated `contractTag` in the Task Packet; the Task Packet markdown's resource block writes `Contract tag: <tag>` and `contracts.md` lists the referenced repositories and their tags.
- The tag can be entered by hand or chosen from the contract repository's existing tags: `superagent_contract_tag` action `list` is read-only and returns every `contract` row's recorded tag (and whether it exists locally) plus that repository's local tag list (`git tag --list`, no fetch); `set` writes the chosen/typed tag into that row's `契约 tag` cell. The write goes through the repository-table guard (refused without dropping columns when the marker is missing/mismatching or the header was changed) and, before writing, checks the tag really exists locally with `git rev-parse --verify refs/tags/<tag>^{commit}`; a tag that does not exist is refused, the table is unchanged, and the error lists the available local tags. Only a main Session bound to the Workspace may call it; Workers, the orchestrator and the Portfolio Controller are denied. It never creates, moves or deletes a tag (automatic tagging is a later ticket).
- Validation covers only repositories that are `type: contract` and referenced by the Task Packet / run plan: `dev` / `reference` rows make no contract-tag promise, and a legacy four-column (all `dev`) table needs no migration.
- Two gates, both fail closed (a failed Git read or a non-existent tag counts as missing, never as usable):
  - `superagent_task_packet` validation: when any referenced contract repository has no tag or records a non-existent one, validation fails with `contract-tag-missing` and lists every repository in `details`; nothing is materialized, so `contracts.md` is not written and no invalid reference enters a Task Packet.
  - The `superagent_run` `start` preflight: before taking the lease, marking the grant started or writing the run record it validates every contract repository the plan references; failure refuses with `contract-tag-missing` and starts no run, dispatches no Worker and leaves the run record / grant untouched. The same grant can be started again after the tag is supplied; no new `/workspace-run` invocation is needed.
- need_you row for a missing tag: `need_you` derives `contract-tag-missing:<feature>` (`stage: person`, `waitsFor: blocked`, `execution: failed`) whose title and `errors` name which contract repository lacks which tag (no tag recorded: `contract repository "<slot>" has no contract tag recorded …`; recorded tag does not exist: `… records contract tag "<tag>", but that tag does not exist …`) and ask for the fix before retrying. The record is stored in `orchestrator-failures.json` (`kind: contract-tag-missing`), writes no ticket, and the next successful `start` clears it.
- As with the Environment repository rows above: local tags only, no fetch, and no comparison of a tag against the trunk.

### Trunk boundary

- The trunk is determined by each repository's recorded remote HEAD (`refs/remotes/<remote>/HEAD`); the reserved names `main` / `master` are always the trunk.
- `superagent_git` provides push / PR / merge: `status` is read-only and reports the trunk, assigned branches, and requirement branch; `push` only pushes an assigned branch (the requirement branch recorded in the repository table, or a task branch checked out by a worktree inside this Workspace); `create_pr` opens a pull request for an assigned branch whose target may be any branch, including `main` / `master` (opening a PR does not advance the trunk by itself); `merge` only merges an intermediate branch into that slot's own feature branch (the branch recorded in the repository table).
- Any action that would advance the trunk — merge / rebase / cherry-pick into the trunk, or a direct push to it — is refused with `trunk-advance-forbidden` and a clear message; ordinary branch merges still work. Tagging on the trunk does not advance trunk content.
- Trunk merges, the final PR review, and releases always stay with a human.
- Integration (`integrate`) only performs a local non-fast-forward merge into the requirement worktree; no rebase, cherry-pick, force overwrite, or branch switching; integration itself does no git push, no PR creation, and no trunk merge (see [Verification and integration](verify.en.md)). If the requirement branch is a trunk branch, the integration preflight refuses it with `trunk-advance-forbidden` too.
- `main` in `dsh-superagent-workbench` is a protected branch: any change (including documentation formatting) must open a `feat/*` or `fix/*` branch and go through a PR; pushing directly to `main` is forbidden (workspace `AGENTS.md`).
