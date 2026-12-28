---
name: workspace-init
description: Initialize a Superagent Workbench Workspace with its fixed four-range choice, then execute only the selected range.
disable-model-invocation: false
user-invocable: true
---
# Workspace initialization

This is the `workspace-init` skill. It initializes one Superagent Workbench
Workspace through the fixed four-range choice. The human and the plugin tools
own the range, requirement source, and requirements interview answers; you
never invent them.

1. Call the `superagent_init` tool with `{"action": "prepare"}`. It resolves the
   Workspace bound to the current Domain Lead.
   - When no range is selected yet, the tool shows the fixed range question
     itself. Do not ask the range through any other tool or in prose. If the
     answer is skipped or times out, stop: nothing is initialized.
   - For range 2 the same tool asks the fixed optional requirement-source
     question. A skipped or empty answer stays `待补`.
   - When a range is already selected, the tool returns it without asking
     again. Re-running `/workspace-init` therefore executes the existing
     selection; use the panel to choose a different range.
2. Follow the fixed initialization instruction returned by the tool. It names
   the Workspace root, the selected range, and the requirement source for
   range 2. Execute only that range by calling the plugin's initialization
   tools:
   - Range 1: call `superagent_init` with `{"action": "execute"}`. The tool
     runs the fixed five human-answer slots plus the probed start-command
     confirmation, writes only fillable slots in `AGENTS.md`, and appends the
     range-1 initialization context record. Do not ask those questions
     yourself and do not write or edit `AGENTS.md` yourself.
   - Range 2: call `superagent_init` with `{"action": "execute"}`. It first
     runs the exact same fixed five human-answer slots plus probed start-command
     confirmation as range 1, filling only fillable `AGENTS.md` slots. It then
     drafts `docs/prd.md` and `docs/design.md` only when they are missing:
     existing files are never overwritten and are reported skipped, missing
     drafts are assembled only from the range form, the fixed requirements
     interview, existing repositories, and existing documents, unknown items
     are marked `待补` (TBD), and the recorded requirement source (or `待补`)
     is written into the drafts and the range-2 initialization context record.
     Do not ask extra/deep questions and do not write or edit PRD, design, or
     the requirement source yourself; the plugin owns those writes.
   - Range 3: reconnaissance only. Call `superagent_init` with
     `{"action": "recon"}` after prepare selected range 3. It reads existing
     repos and docs, writes a unique dated current-state note without
     overwriting an existing note, and appends the range-3 initialization
     context record. Do not run the requirements interview and do not create
     or change PRD or design; the note's findings stay agent-inferred.
   - Range 4: no initialization; do not create or modify any Workspace file
     and do not write a context record.
   - Verification discovery (ranges 1 and 2): in the same `superagent_init`
     `execute` call, after the fixed interview the tool probes each repository
     slot listed in `WORKSPACE.md` by reading that repository's package.json
     scripts, Makefile, CI configuration, and README. It offers the real
     candidate commands (and any related-test entry) and asks the human to
     confirm one full-verification command per slot that is not configured yet
     through a fixed `ask_user_question` card. Only a confirmed answer is
     written, to `.scratch/verify-config.json`, through the shared Domain Lead
     verify-config write entry (with an audit record). A skipped or unanswered
     card writes nothing. When nothing is detected the tool says so plainly; it
     never invents a command. Existing slots are never asked again or
     overwritten, and an invalid existing file is left untouched and reported.
     Do not ask these confirmation questions yourself, call
     `superagent_workspace` `set-verify-config` yourself for this discovery, or
     write `.scratch/verify-config.json` yourself.
   - Environment setup convention discovery (ranges 1 and 2): in the same
     `superagent_init` `execute` call, after the verification-command probe,
     the tool probes each repository slot that has no `setup` yet for real
     environment setup candidates: `.mise.toml` (`mise install` and setup-like
     tasks), `uv.lock` (`uv sync`), `pyproject.toml`, `package.json`'s
     `packageManager`, and the repository's local dev documentation (for
     example `.agents/skills/local-dev-validation/SKILL.md`, README, AGENTS,
     and CONTRIBUTING). It asks the human through a fixed `ask_user_question`
     card to confirm one setup command text per slot. Only a confirmed answer
     is written, as `repos[slot].setup` in `.scratch/verify-config.json`, via
     the same shared Domain Lead verify-config write entry (with an audit
     record). A skipped or unanswered card writes nothing and does not block
     initialization. When nothing is detected the tool says so plainly; it
     never invents a setup command. Existing setup conventions are not asked
     again and are never overwritten. Do not ask these confirmation questions
     yourself, call `superagent_workspace` `set-verify-config` yourself for
     this discovery, or write `.scratch/verify-config.json` yourself.
3. Use only the plugin's initialization tools for the range work. Never widen
   the selected range, never invent extra interview questions for range 2 or
   ask any for range 3 or 4, and never ask for the range or requirement source
   through another tool.
4. Stop when the selected range is finished. Do not continue to
   `/workspace-dispatch`, create tasks, or start Workers.
