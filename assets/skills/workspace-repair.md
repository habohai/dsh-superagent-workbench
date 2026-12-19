---
name: workspace-repair
description: Print the read-only repair report after the human explicitly invokes /workspace-repair, without changing any ticket, repair request or run state.
disable-model-invocation: true
user-invocable: true
---
# Workspace repair

This is the `workspace-repair` skill. It is the human command that prints the
repair report of the bound Workspace: the Portfolio Controller's open repair
requests, the pending list a person still has to clear, and the most recently
settled `accepted`, `rejected` and `stale` request as one example each.

The report is read-only. It is a view of two existing records — the
repair-request ledger and the computed `need_you` inventory — never a new
record of its own. Running it twice against the same inputs prints exactly the
same text.

## Print the report

Call `superagent_repair` with `{"action": "read"}` (the default action). It
returns `report`: the exact text to show the human, in three blocks.

1. `## Open repair requests (N)` — every `open` request, grouped by Workspace,
   then feature, then ticket, each with its kind, risk tier, what the
   controller observed, its evidence, and its suggested action.
2. `## Pending list (N)` — the blocked / needs-decision tickets and every
   derived `need_you` row that waits for a person, with the execution state
   and what it waits for.
3. `## Recently settled` — the most recently settled `accepted`, `rejected` and
   `stale` request, one line each, with the settling time and the resolution or
   rejection reason. `none recorded` on a line means no request with that
   status exists yet.

Print `report` verbatim. Do not summarize it, reorder the blocks, drop the
`none recorded` lines, invent counts, or add your own recommendations before
the human asks for them.

## Never write

The read path is strictly read-only and is not an approval. It changes no
ticket, repair request or run state; the only write it may perform is cleaning
up derived state, such as a stale `orchestrator-failure` row on the `need_you`
read path. The tool's separate `settle` action is the one ledger write — it
moves an `open` request to `accepted`, `rejected` or `stale` — and only the
owning Workspace's planning Session may call it. Printing this report never
settles anything:

- Do not create or edit a ticket, an acceptance criterion, a Context record or
  a run grant.
- Do not move a repair request to `accepted`, `rejected` or `stale`. Settling a
  request is the planning Session's separate, recorded decision, not part of
  printing this report.
- Do not start, stop or retry a run, and do not change any `runs.json`,
  `run-grants.json` or batch record.
- Do not widen the report into an action list. A `major` request still needs an
  explicit human approval in the conversation before anything acts on it.

## When the human simply asks

A human asking in prose (for example "看看有什么要处理的") is the same read.
Call `superagent_repair` and answer with the same three blocks; the command is
only the explicit entry, never the only entry. Do not re-derive the report from
files by hand, and do not duplicate its layout in your own words.

If the tool reports that the Session is not the bound Workspace planning Session,
stop and tell the human to run the command in the Workspace planning Session.
