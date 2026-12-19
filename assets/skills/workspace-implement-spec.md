---
name: workspace-implement-spec
description: Thin alias reference for workspace-run; a planning Session never authorizes a run.
disable-model-invocation: true
user-invocable: true
---
# Workspace implement spec

> **Authorization boundary:** only the Portfolio Controller Session may authorize
> a run and dispatch an orchestrator. A planning Session cannot issue a run
> grant (`superagent_run` issue / delegate / start is refused with
> `controller-authorization-required`) and cannot call `superagent_worker`
> (`PLANNING_WORKER_FORBIDDEN`). Do not call `superagent_run` from a planning
> Session; tell the human to hand the feature to the Portfolio Controller. The
> Host loop it refers to applies to the delegated orchestrator.

This is the `workspace-implement-spec` skill, a thin alias of `workspace-run`.
It describes the same Superagent Task graph through the same Host
`superagent_run` loop: one authorization, one run state, the same lease,
integration, recovery, and review. It is not a second orchestrator or run
store. The human may still invoke `/workspace-implement-spec`, but the
invocation never authorizes a planning Session to run: run authorization
belongs only to the Portfolio Controller, which starts a run through its
`superagent_portfolio` `delegate` / `batch_open` path. This is the plugin's own
local workflow; it never uses an external issue tracker or Gitee work items.

The alias does not create a second run state, lease, integration, or review
path, and `/workspace-run` remains available. Both names share one run state,
and an invocation is consumed once by the Portfolio Controller's grant; neither
name authorizes the model or a Worker to start a run.

Read `workspace-run.md` in this skill's base directory for the Host loop
contract. It is reference for the Portfolio Controller's delegated
orchestrator, not a permission for a planning Session to call `superagent_run`.

The planning Session still owns the definition and observation around a
feature:

1. It confirms which Workspace it is bound to, and reads the feature's spec and
   tickets. This alias does not skip the spec and tickets: if the feature's
   `spec.md` is missing, stop and point to `/workspace-to-spec`; if the
   `.scratch/<feature>/issues/` tickets are missing, stop and point to
   `/workspace-to-tickets`.
2. Check the spec's `## 未决问题` before handing the feature to the Portfolio
   Controller. If it has items, list every unresolved item and the scope it
   affects (spec sections, tickets, repositories, or modules). Tell the human
   they can stop, go back to re-grill with `/workspace-grill-with-docs`, or
   explicitly confirm continuing with the risk. Continue only after that explicit confirmation; a skip or no answer is not
   confirmation. This is a warning and confirmation step, not a hard gate, and
   it does not claim shared understanding. Leave the items in place; do not
   settle or remove them here.
3. The Portfolio Controller delegates the run with the same `workspace`,
   `feature` and `plan` inputs and the same Host boundaries as `workspace-run`:
   the Host schedules and integrates Workers asynchronously through the Workspace
   serial integration queue (a run with no Worker in flight and only queued
   integration requests left suspends as `waiting-integration` and continues
   only after the Host wakes its orchestrator Session to call `superagent_run`
   again under the same valid grant), the plan must cover every dispatchable
   pending Task, and the planning Session never writes implementation or calls
   `superagent_worker` directly. A planning Session never calls `superagent_run`
   issue, delegate or start.
4. The same two-layer verification gate applies: Workers run only
   change-relevant tests plus build/typecheck and record the actual commands and
   results; the Host runs the plugin Config's configured full verification
   after integration by default (or once at closeout when configured), blocks
   the ticket and stops the run with the scene preserved on failure, and after
   the next controller-issued authorization re-runs only verification without
   dispatching a Worker. Only a ticket body with `**Verify:** skip — <reason>`
   opts out of that ticket's post-integration verification. Ticket acceptance or
   a repository `testEnvironment` that still names the old full-suite `pnpm check` is not edited: `workspace-run` renders that acceptance item in the
   two-layer form for the plan, and the Task Packet delivery contract tells the
   Worker to run only change-relevant tests plus build/typecheck and leave the
   full check to the Host gate.
5. Every ticket carries a mandatory `**Docs domain:**` line over one or more of
   `runs`, `tasks`, `portfolio`, `verify`, `repos`, `client`, its documentation
   acceptance is 「只更新 docs/detail/<domain>.md 与其 .en.md」, and `README.md` /
   `README.en.md` are updated once by the planning Session at feature closeout
   rather than per ticket. A ticket that requires tests to pass names those test
   files inside its own write scope or names the ticket that owns the change.
6. The orchestrator performs the feature's overall review after every Task is
   done and integrated; the Host hard-checks it (a run stays `waiting-review`
   and is prompted until a `pass` review exists; findings become
   `needs-decision` in `need_you`; a mid-run failure triggers no review), and
   the planning Session is no longer required to. The final PR/merge remains
   with the human; no external issue tracker, Gitee API, Gitee work item, or PR
   is created by this skill.
