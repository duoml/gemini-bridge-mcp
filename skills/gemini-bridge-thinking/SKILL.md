---
name: gemini-bridge-thinking
description: Offload deep reasoning, large-context analysis, or code review to Gemini Web via gemini-bridge MCP.
disable-model-invocation: true
---

# Gemini Bridge Offload Workflow

The user explicitly invoked this skill. Offload reasoning, large-context ingestion, and code review directly to Gemini Web via `gemini-bridge`, keeping local Antigravity focused on orchestration, path discovery, running commands/tests, and applying targeted edits.

## 1. Choose Entrypoint & Gather Paths (Zero Pre-Reading)

Pick the entry tool matching the request:
- **Reasoning, design, debugging, or file/log analysis**: `gemini_ask`.
- **Git code review**: `gemini_review` directly (skip reading `git diff` locally). `git diff HEAD` omits untracked new files—pass any newly created files via `extra_files`.
- **Non-Git code review**: `gemini_ask` with modified file paths in `files`.

When local files or generated outputs (>~150 lines or >10KB, e.g., logs, traces, disassembly dumps) are needed:
1. Redirect verbose command output to a file (e.g., under `scratch/`) instead of printing it into the main context.
2. Discover exact **absolute paths** with lightweight metadata tools only (`ls`, `find`/`glob`, `wc -l`, `rg -l`)—pass paths directly to `files` rather than calling `read_file` on large files.
3. Respect bundle limits: `gemini_ask` caps `files` at `512KB` total and skips any single file `>512KB`; `gemini_review` caps diff at `512KB` and `extra_files` at `300KB`. Directory walks auto-skip `.git`, `node_modules`, `dist`, `build`, `out`, symlinks, binaries, and secret filenames—pass exact file paths if you need files under `out/` or `dist/`. Split larger inputs into topical batches on the same `conversation_url`.

## 2. Set Mode & Prompt Discipline

Always set `mode` explicitly—the tool schema defaults `mode` to `"current"`, which inherits whatever tier is left active in the browser:
- **`mode="thinking"`** (default for initial offload, escalation, and final review): deep reasoning, architecture trade-offs, debugging/reverse engineering, high-risk reviews.
- **`mode="pro"`**: when requested, or for moderate synthesis, multi-file walkthroughs, and structured drafts.
- **`mode="fast"`** or **`"current"`**: quick follow-ups or clarifications in an existing thread (`"current"` skips dropdown switching).

Append a compact evidence rule to `prompt` when analyzing files or making design/debug calls:
> "Be concise and actionable: state conclusions, root causes, exact file paths/changes, and edge-case risks. Base all deductions strictly on the attached files—do not guess missing constants, offsets, or behavior; list any missing files/ranges needed next. Avoid filler and large raw code quotes."

## 3. Poll, Verify & Handle Interrupts

1. **Segmented polling**: While `status` is `queued` or `running`, call `gemini_poll(job_id, wait_seconds=150)` until `completed` or `failed` (returns immediately once ready; stays under Antigravity's 180s default MCP tool timeout). Keep waiting via polling instead of submitting duplicate jobs or reading files locally.
2. **Verify `[mode: ...]`**: Check the `[mode: ...]` header on polled/completed output. If `mode="thinking"` was requested but the header is missing (e.g., legacy `[channel: ...]`) or shows a lower tier (`Fast`, `Low`, `低`, `Medium`, `中`), stop and alert the user instead of relying on degraded output.
3. **Verify `[bundled: ...]`**: If `truncated` appears or `skipped` is unexpectedly non-zero, narrow `files` / `diff_range` (or split >512KB files) and send follow-up batches on the same `conversation_url`.
4. **Cancel when needed**: If the user asks to stop, the prompt went off-track, or progress stalls outside active thinking/generation, call `gemini_cancel(job_id=...)` (with `clear_queue=true` if queued jobs are backed up).

## 4. Sustain Multi-Stage Continuity

- **Thread reuse & compaction resilience**: Record `conversation_url` in your task notes/progress summary so it survives compaction. Reuse it across follow-ups, mid-task escalations, and final review for the same task; omit it for an unrelated task.
- **Mid-task escalation**: When local work produces new large artifacts (>~150 lines or >10KB) or hits a non-trivial blocker / failed hypothesis, pass those paths to `gemini_ask(mode="thinking", conversation_url=..., files=[...])`.
- **Local execution**: Read and edit only the specific local files needed to apply the returned plan. Each `gemini_poll` replays main-session history—handle trivial 1-line fixes and mechanical build/test checks locally once a plan is in hand.
- **Final review**: Before final sign-off on non-trivial or multi-file edits, run `gemini_review(mode="thinking", conversation_url=...)` (or `gemini_ask` with modified files in non-Git workspaces).

## 5. Error Handling

- On `EXTENSION_OFFLINE`, `LOGIN_REQUIRED`, `SELECTOR_MISS_*`, `SEND_FAILED`, `PAGE_STILL_GENERATING`, or `GENERATION_TIMEOUT`: run `gemini_health` once and report the exact error to the user rather than silently falling back to bulk local reads.
- On `MODEL_OPTION_NOT_FOUND` or `SELECTOR_MISS_MODEL_*`: report the exact scanned menu items from the error and ask the user whether to proceed with `mode="current"` or update `~/.gemini-bridge/selectors.json`.
