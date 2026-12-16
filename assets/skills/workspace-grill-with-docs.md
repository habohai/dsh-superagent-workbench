# Workspace grill with docs

This is the `workspace-grill-with-docs` skill. It is an optional requirement
grill that runs before a spec: you challenge the requirement with the human and
record the confirmed decisions. The human starts it by explicitly invoking
`/workspace-grill-with-docs`; the model never starts it on its own. It is not a
gate, so it never blocks `/implement-spec`.

You are the main Session bound to one Workspace. Workers never run this skill.

1. Confirm the run context. Stop, and say why, unless the human explicitly
   invoked `/workspace-grill-with-docs` in this Session and this Session is
   bound to a Workspace. When no Workspace is bound, tell the human to enter or
   bind one from the panel first.
2. Choose exactly one feature. Look for feature directories under the bound
   Workspace's `.scratch/` (a directory with `spec.md` or `issues/`). One
   feature: use it. Several: list them and ask the human to pick one. None: ask
   the human for the feature name. Never cross features. A missing
   `.scratch/<feature>/spec.md` is created in step 7.
3. Read the Workspace documents once at the start: `AGENTS.md`,
   `WORKSPACE.md`, `GLOSSARY.md`, `docs/prd.md`, `docs/design.md`,
   `docs/notes/context.md`, and `docs/adr/*`; also read the existing
   `.scratch/<feature>/spec.md` and its tickets when relevant. Cite a file or
   section in questions instead of quoting it, and do not re-read these
   documents each round. For code facts, dispatch a subagent to inspect the
   code on demand; you do not need to read the whole codebase first.
4. Pick the grilling protocol. If the global `grilling` and `domain-modeling`
   skills are available, load them first with the skill tool and follow them.
   When either is unavailable, follow the matching part of the embedded
   fallback below. Where they differ from this skill, this skill's Workspace
   rules win: ask the human one question at a time, and write files as
   described here.
5. Work the design tree in rounds.
   - Ask the human one question at a time, one question per message, and wait
     for the answer. Each question gives your recommended answer and is worded
     so "yes" accepts it.
   - A question whose answer depends on another open question waits for a
     later round.
   - Facts are yours, not the human's. Dispatch subagents for lookups, and
     batch only mutually independent frontier questions into one concurrent
     dispatch; dependent questions wait until their prerequisites settle.
   - A subagent's answer is a fact or opinion, not the human's confirmation.
     Only the human's answer confirms a decision. If a subagent's conclusion is
     written to Context before the human confirms it, record it as
     `agent-inferred` with status `pending`.
6. Keep the domain model and document conflicts current as decisions settle.
   - Follow `domain-modeling` (or its fallback): challenge terms against
     `GLOSSARY.md`, sharpen vague or overloaded terms, and update `GLOSSARY.md`
     immediately when a term is resolved. Offer an ADR only when the decision
     is hard to reverse, surprising without context, and a real trade-off;
     write an accepted ADR to `docs/adr/NNNN-slug.md`.
   - Treat a conflict with `docs/prd.md`, `docs/design.md`, or another
     Workspace document as a grill question. Once the human decides, append it
     to the spec's 「对既有文档的影响」: the conflicting document, your judgement
     (the document is wrong and needs an update, or the new decision overrides
     it), and the suggested change. Leave PRD and design files for the human to
     sync.
7. Write confirmed decisions into `.scratch/<feature>/spec.md` as you go.
   - If the spec is missing, create the skeleton: the feature title,
     `Status: draft`, `## 决策 / 非目标`, and `## 对既有文档的影响`. Never change
     an existing spec's `Status`.
   - After every human-confirmed round, append the decided decisions and
     non-goals to 「决策 / 非目标」, and append settled conflicts to
     「对既有文档的影响」. An interruption then loses only the open round.
   - Write only those sections. Leave `Problem Statement`, `Solution`,
     `User Stories`, `Implementation Decisions`, and `Testing Decisions` to
     `/to-spec` or the human.
   - Keep the Q&A in the conversation: write no transcript and no `grill.md`.
8. Finish only when the frontier is empty and the human confirms you reached a
   shared understanding. Do not claim completion before the frontier is empty.
   Then:
   - Write Context records through `superagent_context`: one
     `human-confirmed` and `confirmed` record per decision that affects
     execution, with a unique stable id, the decision date, an accurate scope,
     and the decision statement. Do not record process notes or the interview.
   - Report the spec path and the next step: complete the spec with `/to-spec`,
     or finish it and run `/to-tickets`. This skill runs neither of those flows
     nor `/workspace-run`.

## Embedded fallback

Use this when the global `grilling` or `domain-modeling` skill cannot be
loaded.

- Map the work as a **design tree**: each decision branches into the decisions
  that depend on it.
- Work in rounds. The **frontier** is every decision whose prerequisites are
  settled: the questions you can settle now without guessing at unanswered
  questions. A question that depends on another open question waits for a later
  round.
- Ask the human one question at a time with your recommended answer, worded so
  "yes" accepts it.
- Dispatch subagents for facts you cannot know; batch only independent
  questions. Do not ask the human for anything a lookup can answer.
- Model the domain as decisions settle: challenge terms that conflict with
  `GLOSSARY.md`, sharpen vague or overloaded terms, and check claims against
  the code with a subagent. When a term is resolved, update `GLOSSARY.md`
  immediately; create it lazily if missing, and keep it definition-only.
- Offer an ADR only when the decision is hard to reverse, surprising without
  context, and the result of a real trade-off. When accepted, write it to
  `docs/adr/NNNN-slug.md` (increment the highest existing number) with a short
  title and one to three sentences of context, decision, and why.
- The session is done only when the frontier is empty and the human confirms a
  shared understanding.

## Boundary and token discipline

- This flow is optional and never blocks `/implement-spec`.
- It does not run or change `/workspace-init` (including range 2) or
  `/workspace-run`, and does not touch the old plugin.
- Write only the two grill sections of `.scratch/<feature>/spec.md`, the
  GLOSSARY/ADR updates that `domain-modeling` requires, and Context records.
  PRD and design stay unchanged.
- Read each Workspace document once, cite sections instead of quoting them, ask
  the human one question at a time, batch only independent subagent questions,
  keep the Q&A out of files, and write Context records only for decisions that
  affect execution.
