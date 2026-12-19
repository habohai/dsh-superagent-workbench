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
