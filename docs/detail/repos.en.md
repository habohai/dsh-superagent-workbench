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

### Trunk boundary

- The trunk is determined by each repository's recorded remote HEAD (`refs/remotes/<remote>/HEAD`); the reserved names `main` / `master` are always the trunk.
- `superagent_git` provides push / PR / merge: `status` is read-only and reports the trunk, assigned branches, and requirement branch; `push` only pushes an assigned branch (the requirement branch recorded in the repository table, or a task branch checked out by a worktree inside this Workspace); `create_pr` opens a pull request for an assigned branch whose target may be any branch, including `main` / `master` (opening a PR does not advance the trunk by itself); `merge` only merges an intermediate branch into that slot's own feature branch (the branch recorded in the repository table).
- Any action that would advance the trunk — merge / rebase / cherry-pick into the trunk, or a direct push to it — is refused with `trunk-advance-forbidden` and a clear message; ordinary branch merges still work. Tagging on the trunk does not advance trunk content.
- Trunk merges, the final PR review, and releases always stay with a human.
- Integration (`integrate`) only performs a local non-fast-forward merge into the requirement worktree; no rebase, cherry-pick, force overwrite, or branch switching; integration itself does no git push, no PR creation, and no trunk merge (see [Verification and integration](verify.en.md)). If the requirement branch is a trunk branch, the integration preflight refuses it with `trunk-advance-forbidden` too.
- `main` in `dsh-superagent-workbench` is a protected branch: any change (including documentation formatting) must open a `feat/*` or `fix/*` branch and go through a PR; pushing directly to `main` is forbidden (workspace `AGENTS.md`).
