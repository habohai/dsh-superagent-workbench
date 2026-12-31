---
name: workspace-grill-with-docs
description: Optional requirement grill before a spec, run only after the human explicitly invokes /workspace-grill-with-docs; record confirmed decisions in spec.md.
disable-model-invocation: true
user-invocable: true
---
# Workspace grill with docs

This is the `workspace-grill-with-docs` skill. It is an optional requirement
grill that runs before a spec: you challenge the requirement with the human and
record the confirmed decisions. The human starts it by explicitly invoking
`/workspace-grill-with-docs`; the model never starts it on its own. It is not a
gate, so it never blocks `/workspace-dispatch`.

You are the Domain Lead bound to one Workspace. Workers never run this skill.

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
- Wait for this card's result before you send the next question. The result
  identifies the question `id` you sent: `selected` carries chosen option labels
  (the card returns them without the recommendation suffix), and `custom`
  carries free text when the human typed one. When it is not a skip or a
  pending result, treat that `selected`/`custom` result as the human's answer;
  for this single-select question a non-empty `custom` replaces `selected`. The
  recommendation by itself is never confirmation.
- A skipped item — empty `selected` and no `custom` — is not confirmation and
  not permission. Do not write a decision from it, do not accept the
  recommendation on the human's behalf, and do not retry it immediately.
  Record it at once in the spec's `## 未决问题` section (step 7), continue with
  the rest of the independent frontier, and retry it once before closing.
- A timed preset may return a pending result instead of an answer; pending is not an answer and not confirmation.
  The default `ask_user_question` is blocking mode and returns no pending
  result; only a timed preset can return pending. Record a pending item at
  once in `## 未决问题`, continue with the other independent frontier
  questions, and retry it once before closing. The original card remains
  answerable: if the human answers it later, treat that reply as the answer
  and settle the item (step 7).
- Do not retry immediately after a skip or pending. Once the rest of the
  independent frontier has been asked, re-ask each still-unresolved item once
  with one new single-question `ask_user_question` card. If it is still skipped
  or pending, keep it in `## 未决问题`; an item still unanswered at closing
  follows the same unresolved path. Do not claim shared understanding while
  any item remains unresolved.

The card protocol wins over the global `grilling` skill's prose round format:
even where `grilling` shows several numbered `Q1`/`Q2` question blocks in one
message, this skill asks one question per `ask_user_question` call and waits
for that answer before the next call.

This unresolved-question lifecycle also wins over a general suggestion —
including the global `grilling` skill's or the `ask_user_question` tool's
generic guidance — to drop a skipped question. Within this skill's explicit
run, a skipped or pending question is recorded in `## 未决问题`, retried once
before closing, and re-asked first at the next explicit invocation. Do not
change the global skills or the DSH tool itself.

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
     prerequisites are settled; a question that depends on an open or
     unresolved question waits for a later round.
   - Ask the human one question at a time through `ask_user_question` (one
     question per call, as described above), and wait for its result. Each
     question gives your recommended answer and is worded so "yes" accepts it.
     An answer settles it; a skip or pending follows the unresolved-question
     lifecycle above (do not retry it now; continue the other independent
     frontier questions).
   - On the next explicit `/workspace-grill-with-docs` invocation, read the
     chosen spec's `## 未决问题` first and re-ask those items before any new
     frontier question. An answer settles the item and removes it.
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
     a shared understanding. A skipped or pending item is unresolved, not
     settled: do not claim shared understanding while any item remains.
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
7. Write confirmed decisions into `.scratch/<feature>/spec.md` as you go;
   record unresolved questions there immediately.
   - If the spec is missing, create the skeleton: the feature title,
     `Status: draft`, `## 决策 / 非目标`, `## 未决问题`, and
     `## 对既有文档的影响`. Never change an existing spec's `Status`.
   - After every human-confirmed round, append the decided decisions and
     non-goals to 「决策 / 非目标」, and append settled conflicts to
     「对既有文档的影响」. An interruption then loses only the open round.
   - The moment a question is skipped or left pending — empty `selected` and no
     `custom`, or a `pending` result with no answer — append it to
     「未决问题」: only the question and why it is unresolved (skipped, or
     timed pending with no answer yet). Write no options, recommendation, or
     Q&A transcript there. Do not write it as a confirmed Context record.
   - When that question is later answered, record the confirmed decision (and
     any conflict effect), then remove the item from 「未决问题」. Also remove
     it when a later answer to the original pending card settles it.
   - Write only those three sections. Leave `Problem Statement`, `Solution`,
     `User Stories`, `Implementation Decisions`, and `Testing Decisions` to
     `/workspace-to-spec` or the human.
   - The spec header may already carry, or the human may explicitly give or
     confirm, one optional single-line display title for notifications:
     `**Display title:** <text>` at the top of the file (before the first
     `##` section), in the user's own language and maintained by the Domain
     Lead. It is display-only and is not one of the three grill sections or a
     fixed field; when absent, notifications fall back to an event title with
     the feature slug as a secondary identifier. Keep an existing line as
     written; when the human has explicitly given or confirmed the name, you
     may record only that name on that one header line. Otherwise never
     invent, automatically generate or translate a title, and never add or
     rewrite one in a historical spec just to backfill the convention;
     omitting it is always valid. Apart from that optional line, this skill's
     write scope stays limited to the sections and records named here.
   - Keep the Q&A in the conversation: write no transcript and no `grill.md`.
     An unresolved item carries only the question and the reason, never the
     conversation.
8. On completion:
   - Write Context records through `superagent_context`: one
     `human-confirmed` and `confirmed` record per decision that affects
     execution, with a unique stable id, the decision date, an accurate scope,
     and the decision statement. Do not record process notes or the interview.
     Do not write a Context record for an unresolved item — a skipped or
     pending question stays out of Context until a human answer confirms it.
   - Report the spec path and the next step: synthesize the spec with
     `/workspace-to-spec`, then split it with `/workspace-to-tickets`, then hand
     the start to the Portfolio Controller with `/workspace-dispatch` in the
     controller Session. This skill runs none of those flows. If items remain in
     `## 未决问题`, report them and say
     shared understanding is not reached; the next explicit
     `/workspace-grill-with-docs` invocation re-asks them first.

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
  not confirmation. Record such a skipped question in `## 未决问题` at once
  and follow the same unresolved lifecycle (continue other independent
  frontier questions, retry once before closing, re-ask first at the next
  explicit invocation, remove the item after an answer). Do not record the
  recommendation until the human accepts it.
- Return to the card protocol when the tool becomes available; do not combine
  both forms for one question.

## Boundary and token discipline

- Scope: this flow does not run or change `/workspace-init` (including range 2)
  or `/workspace-dispatch`, and does not touch the old plugin. Writes are limited to
  what steps 6–8 name: the three grill sections of `.scratch/<feature>/spec.md`
  (「决策 / 非目标」, 「对既有文档的影响」, and 「未决问题」), GLOSSARY/ADR
  updates, and final Context records.
- Token discipline is built into the steps: documents are read once (step 3),
  the human is asked one question at a time with independent-only subagent
  batching (step 5), no transcript is written (step 7), and Context records
  cover only execution-affecting decisions (step 8).
- Questions use only the installed DSH `ask_user_question` tool, or the prose
  fallback above when it is unavailable. This skill adds no question tool,
  panel, API, or registration.
