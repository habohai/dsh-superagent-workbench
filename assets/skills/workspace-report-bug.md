# Workspace report bug

This is the `workspace-report-bug` skill. It turns one human-reported bug into
one local Task ticket that a fix Worker can pick up. The human starts it by
explicitly invoking `/workspace-report-bug`; the model and Workers never start
it or create bug tickets on their own. This is the plugin's own local workflow:
it reads and writes only Workspace files and never calls Gitee, GitHub, GitLab,
or any other external issue tracker.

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
7. Report the written ticket path and the next step: `/workspace-run` (or
   `/workspace-implement-spec`) dispatches the fix Task through the existing
   loop. The original done Task stays done. The human confirms the fix and
   closes the bug after the regression evidence is recorded; this skill does
   not dispatch a Worker, start a run, integrate, or close anything.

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
- Do not call an external issue tracker, create an external issue, or require
  tracker credentials in this workflow.
- Do not create the fix Task's worktree, dispatch Workers, start the run, or
  perform the fix yourself.
