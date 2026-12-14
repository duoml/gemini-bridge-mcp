---
name: gemini-bridge-thinking
description: Offload deep reasoning, large-context analysis, large-file code generation, or code review to Gemini Web via gemini-bridge MCP.
disable-model-invocation: true
---

# Gemini Bridge Offload Workflow

The user explicitly invoked this skill. Offload reasoning, large-context ingestion, large-file code generation (`save_to` / `save_dir`), and code review directly to Gemini Web via `gemini-bridge`, keeping local Antigravity focused on orchestration, path discovery, running commands/tests, and targeted small edits.

## 1. Choose Entrypoint & Gather Paths (Zero Pre-Reading)

Pick the entry tool matching the request:
- **Reasoning, design, debugging, or file/log analysis**: `gemini_ask`.
- **Large code generation / new modules / full-file rewrite (>~150 lines or >6KB, or a new multi-file subsystem)**: **DEFAULT to `gemini_ask` with `save_to` (single absolute file path) or `save_dir` (absolute root directory for multi-file output)** rather than typing full source files locally with `write_file`. MCP automatically injects the file-output protocol, writes the generated code directly to disk upon completion (including across `gemini_poll`), and returns only a short receipt—saving both local output tokens and main-context bloat. Attach only the needed headers/types/interfaces in `files` and reuse the design `conversation_url`.
- **Git code review**: `gemini_review` directly (skip reading `git diff` locally). `git diff HEAD` omits untracked new files—pass any newly created files via `extra_files`.
- **Non-Git code review**: `gemini_ask` with modified file paths in `files`.

When local files or generated outputs (>~150 lines or >10KB, e.g., logs, traces, disassembly dumps) are needed:
1. Redirect verbose command output to a file (e.g., under `scratch/`) instead of printing it into the main context.
2. Discover exact **absolute paths** with lightweight metadata tools only (`ls`, `find`/`glob`, `wc -l`, `rg -l`)—pass paths directly to `files` rather than calling `read_file` on large files.
3. Respect bundle limits & sweet spot: `gemini_ask` hard-caps `files` at `512KB` total (and fails fast with `BUNDLE_TRUNCATED` by default unless `allow_truncated=true`); `gemini_review` caps diff at `512KB` and `extra_files` at `300KB`. **Keep each `gemini_ask` batch around `100–150KB`** (split larger inputs into topical batches on the same `conversation_url` rather than pushing near `200KB+`, which slows down Gemini Web and increases stall risk). Directory walks auto-skip `.git`, `node_modules`, `dist`, `build`, `out`, symlinks, binaries, and secret filenames—pass exact file paths if you need files under `out/` or `dist/`.

## 2. Set Mode & Prompt Discipline

Always set `mode` explicitly—the tool schema defaults `mode` to `"current"`, which inherits whatever tier is left active in the browser:
- **`mode="thinking"`** (default for initial offload, escalation, and final review): deep reasoning, architecture trade-offs, debugging/reverse engineering, high-risk reviews.
- **`mode="pro"`**: when requested, or for moderate synthesis, multi-file walkthroughs, and structured drafts.
- **`mode="fast"`** or **`"current"`**: quick follow-ups or clarifications in an existing thread (`"current"` skips dropdown switching).

Append a compact evidence rule to `prompt` when analyzing files or making design/debug calls (omit when using `save_to` / `save_dir`, which automatically appends the code-output protocol):
> "Be concise and actionable: state conclusions, root causes, exact file paths/changes, and edge-case risks. Base all deductions strictly on the attached files—do not guess missing constants, offsets, or behavior; list any missing files/ranges needed next. Avoid filler and large raw code quotes."

## 3. Poll, Verify & Handle Interrupts

1. **Segmented polling**: Always pass `wait_seconds=150` on both `gemini_ask` and `gemini_poll` (returns immediately once ready; stays under Antigravity's 180s default MCP tool timeout). Avoid shortening `wait_seconds` to `20–60s`—every extra poll replays the entire main-session history. Keep waiting via polling instead of submitting duplicate jobs or reading files locally.
2. **Verify `[mode: ...]`**: Check the `[mode: ...]` header on polled/completed output. If `mode="thinking"` was requested but the header is missing (e.g., legacy `[channel: ...]`) or shows a lower tier (`Fast`, `Low`, `低`, `Medium`, `中`), stop and alert the user instead of relying on degraded output.
3. **Verify `[bundled: ...]`**: If `BUNDLE_TRUNCATED` is returned or `skipped` lists unexpected files, split `files` into `100–150KB` topical batches on the same `conversation_url` before sending.
4. **Cancel when needed**: If the user asks to stop, the prompt went off-track, or `progress_stale` exceeds `~60s` / progress stalls outside active thinking, call `gemini_cancel(job_id=...)` (with `clear_queue=true` if queued jobs are backed up).

## 4. Sustain Multi-Stage Continuity

- **Thread reuse & compaction resilience**: Record `conversation_url` in your task notes/progress summary so it survives compaction. Reuse it across follow-ups, mid-task escalations, and final review for the same task; omit it for an unrelated task.
- **Mid-task escalation**: When local work produces new large artifacts (>~150 lines or >10KB) or hits a non-trivial blocker / failed hypothesis, pass those paths to `gemini_ask(mode="thinking", conversation_url=..., files=[...])`.
- **Code generation & local execution**: Whenever creating new source files or doing full-file rewrites (>~150 lines / >6KB, or cohesive `.hpp/.cpp` module groups), **offload generation via `gemini_ask(..., save_to=... | save_dir=...)`** so MCP writes directly to disk, then build/test locally and fix any minor compiler/test mismatches with targeted `edit_file`. Never ask Gemini Web to dump large code into chat only to re-type it locally with `write_file`, and avoid burning tens of thousands of local output tokens hand-writing boilerplate or full subsystems. Keep small surgical patches (<~150 lines) and mechanical build/test loops local.
- **Final review**: Before final sign-off on non-trivial or multi-file edits, run `gemini_review(mode="thinking", conversation_url=...)` (or `gemini_ask` with the actual modified file paths in `files` for non-Git workspaces—never replace real source attachments with a hand-written text summary).

## 5. Error Handling

- On `STREAM_STALLED`, `NO_GENERATION_STARTED`, or `EMPTY_RESPONSE_STALLED`: retry once with a smaller batch (`<=120KB`) or a fresh thread (omit `conversation_url` if the existing thread is very long); if it fails again, run `gemini_health` and report to the user.
- On `ATTACHMENT_UPLOAD_FAILED`, `ATTACHMENT_UPLOAD_TIMEOUT`, `EXTENSION_OFFLINE`, `LOGIN_REQUIRED`, `SELECTOR_MISS_*`, `SEND_FAILED`, `PAGE_STILL_GENERATING`, or `GENERATION_TIMEOUT`: run `gemini_health` once and report the exact error to the user rather than silently falling back to bulk local reads.
- On `MODEL_OPTION_NOT_FOUND` or `SELECTOR_MISS_MODEL_*`: report the exact scanned menu items from the error and ask the user whether to proceed with `mode="current"` or update `~/.gemini-bridge/selectors.json`.
