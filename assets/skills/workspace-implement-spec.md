---
name: workspace-implement-spec
description: Thin alias of workspace-run that starts the same Superagent Task graph through superagent_run after the human explicitly invokes /workspace-implement-spec.
disable-model-invocation: true
user-invocable: true
---
# Workspace implement spec

> **Authorization boundary:** only the Portfolio Controller Session may authorize
> a run and dispatch an orchestrator. A planning Session cannot issue a run
> grant (`superagent_run` issue / delegate / start is refused with
> `controller-authorization-required`) and cannot call `superagent_worker`
> (`PLANNING_WORKER_FORBIDDEN`). This planning-Session alias is retained only
> until the unified dispatch command lands: do not call `superagent_run` from a
> planning Session; tell the human to hand the feature to the Portfolio
> Controller. The Host loop it refers to applies to the delegated orchestrator.

This is the `workspace-implement-spec` skill, a thin alias of `workspace-run`.
It starts the same Superagent Task graph through the same Host
`superagent_run` loop: one authorization, one run state, the same lease,
integration, recovery, and review. It is not a second orchestrator or run
store. The human starts it by explicitly invoking
`/workspace-implement-spec`; the model never starts it on its own. This is the
plugin's own local workflow; it never uses an external issue tracker or Gitee
work items.

You are the planning Session bound to one Workspace. Workers never run this skill.

1. Confirm the invocation and the Workspace. Stop, and say why, unless the
   human explicitly invoked `/workspace-implement-spec` (or `/workspace-run`)
   in this Session and this Session is bound to a Workspace. When no Workspace
   is bound, tell the human to enter or bind one from the panel first.
2. Choose exactly one feature the same way `workspace-run` does. A human
   invocation authorizes one feature. Use the feature named by the human; with
   exactly one `.scratch/<feature>/issues` directory that is the only choice;
   with several, ask and pass that exact name. Never cross features. This alias
   does not skip the spec and tickets: if the feature's `spec.md` is missing,
   stop and point to `/workspace-to-spec`; if the `.scratch/<feature>/issues/`
   tickets are missing, stop and point to `/workspace-to-tickets`.
3. Check the spec's `## 未决问题` before starting the loop. If it has items,
   list every unresolved item and the scope it affects (spec sections, tickets,
   repositories, or modules). Tell the human they can stop, go back to
   re-grill with `/workspace-grill-with-docs`, or explicitly confirm continuing
   with the risk. Continue only after that explicit confirmation; a skip or no
   answer is not confirmation. This is a warning and confirmation step, not a
   hard gate, and it does not claim shared understanding. Leave the items in
   place; do not settle or remove them here.
4. Follow the same run steps as `workspace-run`. Read `workspace-run.md` in this
   skill's base directory and follow it exactly as if the human had invoked
   `/workspace-run`, starting with recovering interrupted work and preparing
   Task Packet inputs and calling `superagent_run`. All `workspace-run`
   boundaries apply unchanged: the Host schedules and integrates Workers
   asynchronously through the Workspace serial integration queue — a run with
   no Worker in flight and only queued integration requests left suspends as
   `waiting-integration` and continues only after the Host wakes its
   orchestrator Session to call `superagent_run` again under the same valid
   grant — the
   plan must cover every dispatchable pending Task, and you never write
   implementation or call `superagent_worker` directly. The same two-layer
   verification gate applies: Workers run only change-relevant tests plus
   build/typecheck and record the actual commands and results; the Host runs
   the plugin Config's configured full verification after integration by
   default (or once at closeout when configured), blocks the ticket and stops
   the run with the scene preserved on failure, and after the next explicit
   authorization re-runs only verification without dispatching a Worker.
   Only a ticket body with `**Verify:** skip — <reason>` opts out of that
   ticket's post-integration verification. Ticket acceptance or a repository
   `testEnvironment` that still names the old full-suite `pnpm check` is not
   edited: `workspace-run` renders that acceptance item in the two-layer form
   for the plan, and the Task Packet delivery contract tells the Worker to run
   only change-relevant tests plus build/typecheck and leave the full check to
   the Host gate. The ticket convention is the same
   one: every ticket carries a mandatory `**Docs domain:**` line over one or
   more of `runs`, `tasks`, `portfolio`, `verify`, `repos`, `client`, its
   documentation acceptance is
   「只更新 docs/detail/<domain>.md 与其 .en.md」, and `README.md` /
   `README.en.md` are updated once by the planning Session at feature closeout
   rather than per ticket. A ticket that requires tests to pass names those
   test files inside its own write scope or names the ticket that owns the
   change.
5. Share the authorization. A human invocation of either
   `/workspace-implement-spec` or `/workspace-run` authorizes the same one-shot
   `superagent_run` loop and is consumed once. Do not start another run without
   a new explicit invocation of one of those commands. `/workspace-run` remains
   available unchanged. Having both names does not create a second run state,
   lease, integration, or review path, and does not authorize the model or a
   Worker to start a run.
6. Report the returned result to the human and close out exactly as
   `workspace-run` describes, including the `superagent_review` closeout after
   every Task is done and integrated: the orchestrator performs the feature's
   overall review, the Host hard-checks it (a run stays `waiting-review` and is
   prompted until a `pass` review exists; findings become `needs-decision` in
   `need_you`; a mid-run failure triggers no review), and the planning Session is
   no longer required to. The final
   PR/merge remains with the human; no external issue tracker, Gitee API, Gitee
   work item, or PR is created by this skill.
