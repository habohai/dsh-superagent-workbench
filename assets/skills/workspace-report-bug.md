# Workspace report bug

This is the `workspace-report-bug` skill. It turns one human-reported bug into
one local Task ticket that a fix Worker can pick up. The human starts it by
explicitly invoking `/workspace-report-bug`; the model and Workers never start
it or create bug tickets on their own. The default is local-only: reporting a
bug writes a Workspace ticket and never pushes anywhere. Only a separate,
explicit human request may push that ticket to one Gitee, GitHub, or GitLab
issue; ticket creation itself never calls an external tracker.

You are the main Session bound to one Workspace. Workers never run this skill.

1. Confirm the invocation and the Workspace. Stop, and say why, unless the
   human explicitly invoked `/workspace-report-bug` in this Session and this
   Session is bound to a Workspace.
2. Choose exactly one feature. Look for feature directories under `.scratch/`
   (a directory with `spec.md` or `issues/`). One: use it. Several: list them
   and ask the human to pick one with one `ask_user_question` card (or one
   prose question when that tool is unavailable). Never cross features.
3. Identify the originating Task for `Regression of`. It is the Task whose
   delivered work later showed the bug. Call `superagent_task` with
   `{"action": "list", "feature": "<feature>"}` when you need to confirm the
   ticket id and execution state. The target must exist and its execution must
   be `done`; a `running`, `review`, `blocked`, `needs-decision`, `failed`, or
   `pending` Task is not accepted. If the origin truly cannot be traced, use
   the explicit `无` value only together with a recorded discovery source: say
   who found the bug, when, and where (a human report, a failed verification, a
   user session, or another concrete source). Never invent a target and never
   reopen or change the original done Task.
4. Collect the report from the human. You need a concise title, the phenomenon,
   reproduction steps, the expected behavior, and the actual behavior. Ask for
   missing facts instead of guessing; a reproduction can be "unknown" only when
   the human says so, and the known facts still belong in the ticket. Run the
   compact diagnosis protocol in this skill to sharpen the report. Diagnosis is
   not a hard gate: if the root cause is not found, create the ticket anyway
   and record what was observed and which hypotheses were ruled out.
5. Show near-duplicate tickets before writing. Call `superagent_task` with
   `{"action": "bug_matches", "feature": "<feature>", "title": "<title>",
   "phenomenon": "<phenomenon>", "regressionOf": "<feature>/<NN>"}` (or `无`).
   Present the returned candidates to the human, with tickets that share the
   same `Regression of` first and title/phenomenon text similarity after that.
   This hint only informs the decision; the human chooses whether to create a
   new fix Task or append to an existing one, and creation is never blocked.
6. Create the local bug Task ticket. Call `superagent_task` with
   `{"action": "report_bug", "feature": "<feature>", "title": "<title>",
   "phenomenon": "<phenomenon>", "reproduction": "<steps>",
   "expected": "<expected>", "actual": "<actual>",
   "regressionOf": "<feature>/<NN> or 无", "discoverySource": "<source when
   Regression of is 无>"}`. The Host validates the regression target, writes
   `.scratch/<feature>/issues/NN-<slug>.md` with `**Kind:** bug`,
   `**Regression of:**`, `**Status:** ready-for-agent`, and an empty
   `**Blocked by:**`, and returns the ticket plus the near matches. Do not write
   the ticket by hand and do not write `docs/bugs/`: the Task ticket is the
   single source of truth for this bug.
7. Push to an external issue only when the human explicitly asks for it in this
   Session. Name the target repository worktree when the Workspace has several
   (`WORKSPACE.md` slot). Call `superagent_task` with
   `{"action": "push_issue", "feature": "<feature>", "task": "<feature>/<NN>",
   "repo": "<worktree slot>"}`. The Host reads that repository's Git remote and
   detects Gitee, GitHub, or GitLab plus `owner/repo` from SSH (`git@host:...`,
   `ssh://git@host/...`) or HTTPS remotes. It resolves the token from the DSH
   credentials store or its environment layers (for example `GITEE_TOKEN`,
   `GITEE_ACCESS_TOKEN`, `GITHUB_TOKEN`, `GH_TOKEN`, `GITLAB_TOKEN`,
   `GLAB_TOKEN`) and falls back to an existing `gitee`, `gh`, or `glab` CLI
   login. It creates one issue and writes
   `**External:** <platform>:<owner>/<repo>#<number> <url>` into the ticket
   head. The issue body contains only the ticket title, phenomenon,
   reproduction steps, expected vs actual behavior, and originating Task.
   Pushing the same ticket to the same repository again updates the recorded
   issue instead of creating a duplicate; multiple `External` entries are
   allowed for different repositories. Never store a token in the ticket, the
   repository, or a message. If the credential or its issue-write permission is
   missing, report exactly which credential and permission are missing and do
   not claim success.
8. Report the written ticket path, any external issue link, and the next step:
   `/workspace-run` (or
   `/workspace-implement-spec`) dispatches the fix Task through the existing
   loop. The original done Task stays done. The human confirms the fix and
   closes the bug after the regression evidence is recorded; this skill does
   not dispatch a Worker, start a run, integrate, or close anything, and it
   never closes or changes the state of an external issue or a work item.

## Embedded diagnosis protocol

Use this compact protocol for the report and keep the results in the ticket.
It is the plugin's own protocol and does not reference or depend on any
external bug-diagnosis skill; edit it here when the plugin needs a different
version.

1. **Reproduce** — minimize the reproduction steps. Record the exact inputs,
   environment, and the smallest sequence that still shows the bug, or state
   precisely why it cannot be reproduced yet.
2. **Locate layer** — classify where the failure most likely lives:
   configuration, contract/spec, implementation, or environment. Name the
   repository, module, document, or command that points to that layer.
3. **Root-cause hypothesis** — state one falsifiable hypothesis, plus the
   alternatives already excluded and the evidence for each exclusion.
4. **Minimal verification** — describe the smallest change or probe that would
   confirm or refute the hypothesis. Do not make the fix here.
5. **Fix scope** — bound the likely fix: which repository, module, and write
   paths must change, what must not change, and which regression check proves
   the fix. This scope feeds the fix Task Packet.

Diagnosis informs the fix Task; it never replaces the fix Task's own
verification, and it does not block creating the ticket when a step is unknown.

## Boundaries

- Only a human invocation creates a bug ticket. A Worker that finds a problem
  during its own Task cannot create a ticket; it records the problem in its
  Report `unresolved` field and the main Session brings it to the human.
- Do not reopen, edit, or change the execution state of the original done Task.
  The fix Task references it through `Regression of`.
- Do not write to `docs/bugs/` or keep a second bug record. The local
  `.scratch/<feature>/issues/` Task ticket is the only source of truth.
- Never push automatically: creating the ticket, listing matches, and diagnosis
  are local-only. Only the human-triggered `push_issue` action may create or
  update an external issue, and only for the ticket the human named.
- Do not close, reopen, label, assign, or otherwise change the state of an
  external issue, and do not call Gitee/GitHub/GitLab work item APIs. An
  update refreshes the title/body of the already recorded issue only.
- Do not write a token to the repository, the ticket, a Report, or a log. Let
  the Host resolve it from DSH credentials, the environment, or an existing
  CLI login.
- Do not create the fix Task's worktree, dispatch Workers, start the run, or
  perform the fix yourself.
