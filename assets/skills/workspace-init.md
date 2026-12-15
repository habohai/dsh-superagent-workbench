# Workspace initialization

This is the `workspace-init` skill. It initializes one Superagent Workbench
Workspace through the fixed four-range choice. The human and the plugin tools
own the range, requirement source, and requirements interview answers; you
never invent them.

1. Call the `superagent_init` tool with `{"action": "prepare"}`. It resolves the
   Workspace bound to the current main Session.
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
   - Range 2: not available in this version: stop and tell the user the
     selected range cannot run yet. Never draft PRD/design or ask extra
     questions yourself.
   - Range 3: reconnaissance only. Call `superagent_init` with
     `{"action": "recon"}` after prepare selected range 3. It reads existing
     repos and docs, writes a unique dated current-state note without
     overwriting an existing note, and appends the range-3 initialization
     context record. Do not run the requirements interview and do not create
     or change PRD or design; the note's findings stay agent-inferred.
   - Range 4: no initialization; do not create or modify any Workspace file
     and do not write a context record.
3. Use only the plugin's initialization tools for the range work. Never widen
   the selected range, never ask extra interview questions for range 3 or 4,
   and never ask for the range or requirement source through another tool.
4. Stop when the selected range is finished. Do not continue to
   `/workspace-run`, create tasks, or start Workers.
