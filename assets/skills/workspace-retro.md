---
name: workspace-retro
description: Human-invoked Workspace-level retrospective that reads existing Workbench records across features since the last retro and proposes at most five environment-improvement candidates with evidence, landing and cost for the human to accept or reject per item; it never reads session logs, never calls the global retro skill, and never changes files other than the retro ledger.
disable-model-invocation: true
user-invocable: true
---
# Workspace retro

This is the `workspace-retro` skill. It is the human-invoked Workspace-level
retrospective, not a per-session retro and not a per-feature report. One
Workspace has several features, and each feature has several Sessions; only
the Workspace view can show a problem repeated across features. The human
starts this skill explicitly with `/workspace-retro`. The model and Workers
must never start it on their own.

You are the Domain Lead bound to one Workspace. The target is the environment
that produced the work — `AGENTS.md`, a plugin skill, the ticket template, an
automatic check — not the quality of one delivery (that is the overall review).

This skill does **not** read session logs, does **not** call or copy the global
retro skill (`~/.agents/skills/retro`), and does **not** automatically change
files. Its only writes go through `superagent_retro` into the retro ledger
(`~/.dsh/data/dsh-superagent-workbench/retro.json`).

## 1. Confirm the invocation and read the due state

Stop and say why unless the human explicitly invoked `/workspace-retro` in
this Session and this Session is bound to a Workspace.

First read the Workspace retro read model with `superagent_status` (omit
`feature`): it returns `retro: { lastRetroAt, doneSince, hint? }`.
`lastRetroAt` is the ledger cursor, `doneSince` is how many features turned
`done` after it, and `hint` is present only when something is due. Do not
write anything while reading.

Then read the ledger and the review window with `superagent_retro`:

- `{"action": "read"}` is the default: from `lastRetroAt` (or from the
  beginning when there is no cursor), across all features.
- `{"action": "read", "since": "2026-12-01"}` overrides the window start
  (`--since <date>`). The default is always `lastRetroAt`.
- `{"action": "read", "feature": "alpha"}` restricts the window to one
  feature (`--feature <name>`). Without it every feature is in scope.
- `{"action": "read", "show": true}` also returns the candidates already in
  the ledger with their `status`, `reason`, `time`, `instances` and any
  re-raise link (`--show`).
- `{"action": "read", "all": true}` ignores the cursor and reads the whole
  history, including decided candidates (`--all`). Use `--all --show` when you
  need the complete candidate history.
- `{"action": "read", "since": "...", "feature": "..."}` combines the two
  filters.

`read` returns `{ lastRetroAt, since, feature, retro, features, dueFeatures,
candidates, counts }`. `features` lists the features in the window with their
`stage`, the current pass review's `doneAt` and the newest record time;
`dueFeatures` names the ones whose stage turned `done` after the window start.
`retro` is the same read model `superagent_status` carries.

## 2. Read only existing Workbench records

Read the records for the features in the window. Use these inputs and no
others:

- each ticket's `## Executions` section;
- the overall review findings;
- `repair-requests.json` (`cause`, `files`, `resolution`);
- `runs.json` `stopReason`;
- verification and hygiene results;
- the spec's confirmed decisions and non-goals;
- `docs/notes` and the feature's `context.md`;
- `superagent_hygiene`'s `unconvertedCandidates` group.

Reuse `superagent_hygiene` for `unconvertedCandidates` (three or more of the
same unconverted check candidate); do not compute a second candidate detector.
Call `superagent_hygiene` and read `groups.unconvertedCandidates` when you need
that input. A retro candidate may simply be "turn that check candidate into an
automatic check".

**Do not read session logs.** They are large and are not an input to this
skill. Process-only themes such as navigation or tool economy are out of scope.

**Do not use the global retro skill.** `~/.agents/skills/retro` is a per-session
skill for another unit of analysis. Do not invoke it, copy its flow, or cite it
as this workflow. This skill is the whole flow.

## 3. Form at most five candidates

Aggregate across features. Propose **at most five candidates (≤5)** in one retro,
sorted by severity. Every candidate has exactly this three-part shape:

- **Evidence** — ticket numbers and counts across features that show the
  repeating problem.
- **Landing** — where the change lands: which paragraph of `AGENTS.md`, which
  skill, the ticket template, or an automatic check.
- **Cost** — what the change takes (the edit, the review, the maintenance).

If a candidate has no landing, do not write it. "No landing, no candidate" is
the rule: leave it out of the list and out of the ledger.

Give every candidate a stable `fingerprint` = landing + topic (for example
`AGENTS.md#write-scope:missing-file`) and its concrete `instances` (feature
names or `feature/ticket` references such as `alpha` or `alpha/01`).

Before you present a candidate, check the ledger's previous decisions with
`superagent_retro {"action": "read", "show": true}` (or with `all: true` for
the full history):

- A fingerprint that already has an accepted or rejected decision is **not a
  new candidate** when its instances add nothing new. Do not propose it again.
- When a decision is followed by a **new instance** (the count went up, or a
  feature that was not in the old instances was hit), raise it again as a
  **re-raise**: include the previous decision and its reason in the proposal.
  `superagent_retro` records the re-raise with `reRaisedFrom` and returns the
  previous `status` / `reason` / `time`.
- An `open` candidate with the same fingerprint is the same candidate; update
  it instead of adding a second one.

## 4. Ask the human, per candidate

Show the candidates with their evidence, landing and cost. Then ask the human
about **each candidate separately** with `ask_user_question` — one card per
candidate, offering `accepted` and `rejected`. Do not use one batch card to
decide several candidates and do not decide for the human. Ask for the reason
on a rejected (or accepted) candidate; the reason is part of the decision.

Record the answer immediately with `superagent_retro`:

```json
{
  "action": "record",
  "fingerprint": "AGENTS.md#write-scope:missing-file",
  "evidence": "alpha/01 and beta/03 both lost the same write-scope file (2 features, 2 tickets)",
  "landing": "AGENTS.md — Task and Worker write-scope paragraph",
  "cost": "one paragraph in the existing document",
  "instances": ["alpha/01", "beta/03"],
  "status": "accepted",
  "reason": "the human accepted the wording change"
}
```

`status` is `accepted`, `rejected` or `open` (default `open`); `accepted` and
`rejected` require a non-empty `reason`. The result's `outcome` is `created`,
`updated`, `duplicate` or `re-raised`. If it is `duplicate`, the fingerprint
already has a decision and no new instance was offered: do **not** present it
as a new candidate again. If it is `re-raised`, present it as a re-raise and
include the previous decision and reason the result returns.

## 5. Accepted changes are not made by this skill

The skill only proposes candidates and records the human's decision. An
accepted candidate is landed by the normal flow, not here:

- a document change is made by the Domain Lead through the normal document
  change flow;
- a change that needs code becomes a draft Task ticket through the normal
  ticket workflow.

**Do not automatically change files.** Do not edit `AGENTS.md`, a skill, the
ticket template, a ticket, acceptance criteria, or a Context authority record
from this skill. Do not write a markdown retro report or a per-feature
summary. The only write of this skill is the retro ledger, through
`superagent_retro`.

## 6. Finish the retro

After every candidate of this retro has its decision recorded, call:

```json
{ "action": "finish" }
```

This sets `lastRetroAt` to the current time; the next `superagent_status`
`retro.doneSince` then counts only what turned `done` after it and the hint
disappears. With zero candidates, say so and still finish so the cursor moves.
Never set `lastRetroAt` by editing the ledger file directly.

Then report to the human: the number of candidates, each decision with its
reason, and — only for accepted ones — the normal next step that will land the
change. Do not present `/workspace-retro` as complete until `finish` ran.
