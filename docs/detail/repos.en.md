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

### Removing repositories

- Development, contract, and reference repositories are all removable through one guarded Host operation (`RepositoryRemovalOperations.remove`). The panel entry is the right-sidebar tab's "Repository worktrees" block ("Manage repositories" → per-row "Remove" → confirm) through the `superagent-workspace` `remove-repository` action (`repo: <slot>`); the Agent tool is `superagent_repository` (`action: "remove"`, `repo: <slot>`). Both entries call the same implementation, so the rules cannot drift.
- Reference guard: while a `running` / `review` Task still references the repository, removal is refused with an explanation — the reference is the Task's task worktree (`.scratch/<feature>/worktrees/<task>/<slot>` exists) or a persisted run plan assigning the repository to that Task; the error names the Task id, execution state, and source. The worktree and the table row stay.
- Dirty guard: when the requirement worktree's `git status --porcelain` is non-empty (including untracked files), removal is refused and the dirty paths are listed; nothing is stashed, committed, or reset, and the worktree, its changes, and the table row all stay.
- When allowed: a linked worktree is removed with `git worktree remove`, a standalone clone by deleting its directory; then only that slot's row is removed from the `WORKSPACE.md` repository table, leaving other repositories, other rows, and text outside the table unchanged (a legacy four-column table is upgraded to v2 by the table write rules). A worktree directory that is already missing only has its table row synced and is reported as such.
- A slot not in the repository table, a repository-table write-guard conflict, a path that is not a Git worktree, or an unreadable Git status is refused with the scene preserved; a refused removal changes no file or table row.
- After a successful removal the panel re-reads `repositories` and dispatches a `window` event so the Environment rows refresh; the panel's repository list is read from the read-only `repositories` action only when "Manage repositories" is opened (no command fallback, nothing written to the Session timeline).

### Trunk boundary

- The trunk is determined by each repository's recorded remote HEAD (`refs/remotes/<remote>/HEAD`); the reserved names `main` / `master` are always the trunk.
- `superagent_git` provides push / PR / merge: `status` is read-only and reports the trunk, assigned branches, and requirement branch; `push` only pushes an assigned branch (the requirement branch recorded in the repository table, or a task branch checked out by a worktree inside this Workspace); `create_pr` opens a pull request for an assigned branch whose target may be any branch, including `main` / `master` (opening a PR does not advance the trunk by itself); `merge` only merges an intermediate branch into that slot's own feature branch (the branch recorded in the repository table).
- Any action that would advance the trunk — merge / rebase / cherry-pick into the trunk, or a direct push to it — is refused with `trunk-advance-forbidden` and a clear message; ordinary branch merges still work. Tagging on the trunk does not advance trunk content.
- Trunk merges, the final PR review, and releases always stay with a human.
- Integration (`integrate`) only performs a local non-fast-forward merge into the requirement worktree; no rebase, cherry-pick, force overwrite, or branch switching; integration itself does no git push, no PR creation, and no trunk merge (see [Verification and integration](verify.en.md)). If the requirement branch is a trunk branch, the integration preflight refuses it with `trunk-advance-forbidden` too.
- `main` in `dsh-superagent-workbench` is a protected branch: any change (including documentation formatting) must open a `feat/*` or `fix/*` branch and go through a PR; pushing directly to `main` is forbidden (workspace `AGENTS.md`).
