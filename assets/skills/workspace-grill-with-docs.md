# Workspace grill with docs

This is the `workspace-grill-with-docs` skill. It is an optional requirement
grill that runs before a spec: you challenge the requirement with the human and
record the confirmed decisions. The human starts it by explicitly invoking
`/workspace-grill-with-docs`; the model never starts it on its own. It is not a
gate, so it never blocks `/implement-spec`.

You are the main Session bound to one Workspace. Workers never run this skill.

## Ask with DSH question cards

Every question to the human in this skill — feature selection, feature naming,
and each grilling question — goes through the installed DSH native
`ask_user_question` tool. While the tool is available, do not send a prose-only
question or a `Q1`/`Q2` block. A question counts as asked only when its card is
sent.

- One call asks one question: pass a `questions` array with exactly one object.
  Never bundle the frontier or several questions into one call.
- Give each question a stable `id` and a short, clear `header` (for example
  "Feature", "Naming", or the decision's topic), and put the full context in
  `question`. Cite a document and section instead of quoting it.
- Put your recommended answer in the first option, with its `label` ending in
  `(Recommended)` or `（推荐）`. Word the question so "yes" accepts that
  recommendation. Leave the question single-select (omit `multi_select`).
- Add only meaningful alternatives as further options, each with a concise
  `description` of its trade-off or impact. Keep labels short. The card already
  provides custom-answer input; do not add an "Other" option for it.
- Wait for this card's answer before you send the next question. The result
  answers the question `id` you sent: `selected` carries chosen option labels
  (the card returns them without the recommendation suffix), and `custom`
  carries free text when the human typed one. Treat that `selected`/`custom`
  result as the human's answer; for this single-select question a non-empty
  `custom` replaces `selected`. The recommendation by itself is never
  confirmation.
- A skipped item — empty `selected` and no `custom` — is not confirmation and
  not permission. Do not write a decision from it, do not accept the
  recommendation on the human's behalf, and do not ask the same question
  again. Continue with the rest of the frontier but keep that branch
  unresolved; report it as an open question and do not claim shared
  understanding while it remains.
- If a timed preset returns a pending result instead of an answer, wait for
  the human's later reply; pending is not an answer and not confirmation.

The card protocol wins over the global `grilling` skill's prose round format:
even where `grilling` shows several numbered `Q1`/`Q2` question blocks in one
message, this skill asks one question per `ask_user_question` call and waits
for that answer before the next call.

If `ask_user_question` is unavailable in this Session — it is absent from the
tool list, or the call reports that human interaction is unavailable — follow
the prose fallback below for every remaining question instead. Do not invent
another question tool or question UI.

1. Confirm the run context. Stop, and say why, unless the human explicitly
   invoked `/workspace-grill-with-docs` in this Session and this Session is
   bound to a Workspace. When no Workspace is bound, tell the human to enter or
   bind one from the panel first.
2. Choose exactly one feature. Look for feature directories under the bound
   Workspace's `.scratch/` (a directory with `spec.md` or `issues/`). One
   feature: use it. Several: list them and ask the human to pick one with one
   `ask_user_question` card showing the candidate features as its options (your
   recommended one first). None: ask for the feature name with one
   `ask_user_question` card, offering your recommended name first. Never
   cross features. A missing `.scratch/<feature>/spec.md` is created in step 7.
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
   rules win; in particular, the question-card protocol above overrides the
   global `grilling` skill's prose `Q1`/`Q2` round format.
5. Work the design tree in rounds.
   - Map the requirement as a design tree: each decision branches into the
     decisions that depend on it. A round's frontier is the questions whose
     prerequisites are settled; a question that depends on an open question
     waits for a later round.
   - Ask the human one question at a time through `ask_user_question` (one
     question per call, as described above), and wait for the answer. Each
     question gives your recommended answer and is worded so "yes" accepts it.
   - Facts are yours, not the human's. Dispatch subagents for lookups, and
     batch only mutually independent frontier questions into one concurrent
     dispatch. Do not ask the human for anything a lookup can answer.
   - A subagent's answer is a fact or opinion, not the human's confirmation.
     Only the human's answer — the card's `selected`/`custom` result, or a
     prose reply in the fallback — confirms a decision; a skip or pending
     result does not. If a subagent's conclusion is written to Context before
     the human confirms it, record it as `agent-inferred` with status
     `pending`.
   - The session is done only when the frontier is empty and the human confirms
     a shared understanding.
6. Keep the domain model and document conflicts current as decisions settle.
   - Follow `domain-modeling`, or the embedded fallback when it is unavailable,
     for terms, `GLOSSARY.md`, and ADRs; update as soon as a term or decision
     settles.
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
8. On completion:
   - Write Context records through `superagent_context`: one
     `human-confirmed` and `confirmed` record per decision that affects
     execution, with a unique stable id, the decision date, an accurate scope,
     and the decision statement. Do not record process notes or the interview.
   - Report the spec path and the next step: complete the spec with `/to-spec`,
     or finish it and run `/to-tickets`. This skill runs neither of those flows
     nor `/workspace-run`.

## Embedded fallback

Use the missing part of this protocol when the global `grilling` or
`domain-modeling` skill cannot be loaded.

- **grilling**: follow the round rules in step 5.
- **domain-modeling**: challenge terms that conflict with `GLOSSARY.md`,
  sharpen vague or overloaded terms, and check claims against the code with a
  subagent. When a term is resolved, update `GLOSSARY.md` immediately; create
  it lazily if missing, and keep it definition-only. Offer an ADR only when the
  decision is hard to reverse, surprising without context, and the result of a
  real trade-off. When accepted, write it to `docs/adr/NNNN-slug.md` (increment
  the highest existing number) with a short title and one to three sentences of
  context, decision, and why.

## Prose fallback when `ask_user_question` is unavailable

Use this only when the DSH `ask_user_question` tool is unavailable in this
Session: it is absent from your tools, or a call reports that human interaction
is unavailable. Then ask every remaining question (feature selection, feature
naming, and each grilling question) in the original prose form instead:

- Ask one question at a time, one question per message, and wait for the
  human's reply before the next question. This skill's rule still wins over the
  global `grilling` skill's multi-question round.
- Give your recommended answer and word the question so "yes" accepts it, for
  example:

  ```
  ❓ **Q1** - **<question title>**: <question body, including alternatives>

  ➡️ <your recommended answer>
  ```

- The human's typed reply is the answer; an empty reply or an explicit skip is
  not confirmation. Do not record the recommendation until the human accepts
  it.
- Return to the card protocol when the tool becomes available; do not combine
  both forms for one question.

## Boundary and token discipline

- Scope: this flow does not run or change `/workspace-init` (including range 2)
  or `/workspace-run`, and does not touch the old plugin. Writes are limited to
  what steps 6–8 name: the two grill sections of `.scratch/<feature>/spec.md`,
  GLOSSARY/ADR updates, and final Context records.
- Token discipline is built into the steps: documents are read once (step 3),
  the human is asked one question at a time with independent-only subagent
  batching (step 5), no transcript is written (step 7), and Context records
  cover only execution-affecting decisions (step 8).
- Questions use only the installed DSH `ask_user_question` tool, or the prose
  fallback above when it is unavailable. This skill adds no question tool,
  panel, API, or registration.
