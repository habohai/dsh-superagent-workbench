---
name: workspace-to-spec
description: Synthesize one feature's .scratch/<feature>/spec.md from the current conversation, Workspace documents, and existing grill decisions without interviewing again.
disable-model-invocation: true
user-invocable: true
---
# Workspace to spec

This is the `workspace-to-spec` skill. It turns material that already exists
into one feature's spec: the current conversation, the Workspace documents,
and earlier grill decisions. The human starts it by explicitly invoking
`/workspace-to-spec`; the model never starts it on its own. This is the
plugin's own local workflow, not an external issue-tracker flow.

You are the main Session bound to one Workspace. Workers never run this skill.

1. Confirm the invocation and the Workspace. Stop, and say why, unless the
   human explicitly invoked `/workspace-to-spec` in this Session and this
   Session is bound to a Workspace. When no Workspace is bound, tell the human
   to enter or bind one from the panel first.
2. Choose exactly one feature. Look for feature directories under the bound
   Workspace's `.scratch/` (a directory with `spec.md` or `issues/`). One
   feature: use it. Several: list them and ask the human to pick one with one
   `ask_user_question` card showing the candidates (or one prose question when
   that tool is unavailable). None: ask for the feature name the same way and
   create the directory. Never cross features.
3. Read once, as needed: the current conversation, the Workspace documents
   (`AGENTS.md`, `WORKSPACE.md`, `GLOSSARY.md`, `docs/prd.md`, `docs/design.md`,
   `docs/notes/context.md`, `docs/adr/*`), the feature's existing `spec.md`, and
   its tickets under `.scratch/<feature>/issues/`. Cite the source rather than
   copying long passages. This is synthesis from material already at hand, not
   a new requirement interview.
4. Fill in the spec. Keep or create `.scratch/<feature>/spec.md` with the
   feature title. Preserve an existing `Status`; a new skeleton starts with
   `Status: draft`. Cover the sections that are missing: `Problem Statement`,
   `Solution`, `User Stories`, `Implementation Decisions`,
   `Testing Decisions`, `Out of Scope`, and `Further Notes`.
   - Preserve the existing `## 决策 / 非目标`, `## 对既有文档的影响`, and
     `## 未决问题` sections. Never overwrite an existing confirmed decision,
     non-goal, document-impact note, or unresolved item.
   - Fill only gaps. When a section or fact cannot be derived from the
     conversation, Workspace documents, or grill decisions, write `待补` (or
     record the open point under `## 未决问题`) instead of inventing a decision.
     A recommendation that has not been confirmed is not a decision.
   - In `Testing Decisions`, state the two-layer verification: a Worker runs
     the tests relevant to a change plus build/typecheck, and the Host runs
     the configured full verification after integration. Do not write only
     `pnpm check` 通过, and never make a full `pnpm check` a Worker acceptance
     item.
   - Do not ask additional requirement questions, do not run the grill again,
     and do not use `ask_user_question` for anything except feature selection.
     Do not write an interview or a `grill.md`; the Q&A stays in conversation.
   - Do not modify `docs/prd.md` or `docs/design.md`; record conflicts under
     `## 对既有文档的影响` as the existing text describes.
5. Stop at the spec. Do not create tickets, dispatch Workers, start a run, or
   record Context decisions here. Report the spec path and any unresolved
   items, then point to the next step: `/workspace-to-tickets`.

Boundary: this skill writes only `.scratch/<feature>/spec.md`. It does not
create tickets, Task worktrees, or run state, and it never uses an external
issue tracker or Gitee APIs or work items.
