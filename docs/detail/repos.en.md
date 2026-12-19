# Superagent Workbench — Repositories and trunk

[中文](repos.md) | English

Back to the [DETAIL index](../DETAIL.en.md). This file covers only the repository table and trunk boundary; cross-domain topics (Tools and skills, Data and state, Permissions and security boundaries, Host configuration requirements, Known limitations) stay on the index page.

### Repository table

The current Workspace `feat-superagent-v2` repository worktrees (from the workspace `WORKSPACE.md` "repository worktrees" table):

| Worktree | Real repository | Branch | Directory |
| --- | --- | --- | --- |
| `dsh-superagent-workbench` | `.git-store` | `dev` | `dsh-superagent-workbench` |

- One real repository can have several slots; branch and repository names stay unchanged, and documents live in the workspace-root `docs/`.
- The repository table may also carry `类型` (type: `dev` / `contract` / `reference`) and `契约 tag` (contract tag) columns; a missing or unrecognized type is `dev`, and the contract tag is the repository's current tag only — whether it is behind the trunk is never compared (see "Environment repository rows" in [Client and panel](client.en.md)).
- The plugin integrates and verifies per repository slot: `verify.repos[<slot>]` maps a slot to a command and timeout; see "Host configuration requirements" on the index page.
- A Task can create one task worktree per repository (see [Tasks and workflow](tasks.en.md)); integration and cleanup are in [Verification and integration](verify.en.md).

### Trunk boundary

- The trunk is determined by each repository's remote HEAD; the reserved names `main` / `master` are always the trunk.
- The plugin may push an allocated task branch and may create PRs (targeting any branch), but no action may advance the trunk: no branch of any repository may be merged into the trunk.
- Trunk merges, the final PR, and releases are always decided by humans; tagging on the trunk does not advance trunk content.
- Integration only performs a local non-fast-forward merge into the requirement worktree; no rebase, cherry-pick, force overwrite, or branch switching; no git push, no PR creation, no trunk merge (see [Verification and integration](verify.en.md)).
- `main` in `dsh-superagent-workbench` is a protected branch: any change (including documentation formatting) must open a `feat/*` or `fix/*` branch and go through a PR; pushing directly to `main` is forbidden (workspace `AGENTS.md`).
- Changes to these boundaries touch only this file and its language counterpart, never code.
