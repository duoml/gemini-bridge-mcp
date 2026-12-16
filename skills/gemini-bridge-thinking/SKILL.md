---
name: gemini-bridge-thinking
description: Offload deep reasoning, large-context analysis, large-file code generation, or code review to Gemini Web via gemini-bridge MCP.
disable-model-invocation: true
---

# Gemini Bridge Offload Workflow

The user explicitly invoked this skill. Offload reasoning, large-context ingestion, long-report direct-to-disk (`save_raw_to`), large-file code generation/rewrites (`save_to` / `save_dir`), and code review directly to Gemini Web via `gemini-bridge`, keeping local Antigravity focused on orchestration, path discovery, running commands/tests, and small surgical edits.

## 1. Choose Entrypoint & Gather Paths (Zero Pre-Reading)

Pick the entry tool matching the request:
- **Reasoning, design, debugging, or file/log analysis**: `gemini_ask`.
  - **Long analysis/design/disassembly reports (>~100 lines or >3KB expected output)**: pass **`save_raw_to`** (e.g., an absolute path under `scratch/` or `evidence/`) so the full Markdown reply is written directly to disk and only a compact receipt + preview enters the main session—preventing context bloat and `/compact` churn. Omit `save_raw_to` only for short Q&A or when you explicitly need the full raw reply inline.
- **Large code generation, new modules, or heavy existing-file edits (>~150 lines or >6KB, a multi-file subsystem, OR an existing large file requiring >2 segmented `read_file` calls / multi-round `edit_file`)**: **DEFAULT to `gemini_ask` with `save_to` (single absolute file path) or `save_dir` (absolute repo root directory for multi-file output)** rather than writing/rewriting large code locally with `write_file` or multi-round `edit_file`.
  - **`save_dir` root & header discipline**: Always pass the **repository root** as `save_dir` (never a deep subdirectory like `src/game`) so `=== FILE: src/... ===` paths stay canonical and avoid double-nesting. Always include the current file (for rewrites) and any recently modified public/protocol headers in `files`—keep the prompt concise rather than hand-typing long prose specs. Keep cohesive modules/subsystems together rather than artificially micro-splitting them at the cost of code quality.
- **Git code review**: `gemini_review` directly (skip reading `git diff` locally); pass `save_raw_to` when expecting a long multi-section review report. `git diff HEAD` omits untracked new files—pass newly created files via `extra_files`. If the diff exceeds ~150KB, split into 2 subsystem reviews rather than cherry-picking a few files and missing the most heavily edited entrypoints.
- **Non-Git code review**: `gemini_ask` with modified file paths in `files`.

When local files or generated outputs (>~150 lines or >10KB, e.g., logs, traces, disassembly dumps) are needed:
1. Redirect verbose command output to a file (e.g., under `scratch/`) instead of printing it into the main context.
2. Discover exact **absolute paths** with lightweight metadata tools only (`ls`, `find`/`glob`, `wc -l`, `rg -l`)—pass paths directly to `files` rather than calling `read_file` repeatedly on large files.
3. Respect bundle limits & sweet spot: `gemini_ask` hard-caps `files` at `512KB` total (and fails fast with `BUNDLE_TRUNCATED` by default unless `allow_truncated=true`); `gemini_review` caps diff at `512KB` and `extra_files` at `300KB`. **Keep each `gemini_ask` batch around `100–150KB`** (split larger inputs into topical batches on the same `conversation_url` rather than pushing near `200KB+`, which slows down Gemini Web and increases stall/upload-failure risk). Directory walks auto-skip `.git`, `node_modules`, `dist`, `build`, `out`, symlinks, binaries, and secret filenames—pass exact file paths if you need files under `out/` or `dist/`.

## 2. Set Mode & Prompt Discipline

Always set `mode` explicitly—the tool schema defaults `mode` to `"current"`, which inherits whatever tier is left active in the browser:
- **`mode="thinking"`** (default for initial offload, design, debugging, escalation, and final review): deep reasoning, architecture trade-offs, debugging/reverse engineering, high-risk reviews, and algorithmically tricky modules.
- **`mode="pro"`**: **preferred for straightforward `save_to` / `save_dir` code-generation batches and structured extraction/mapping batches once interfaces or patterns are settled** (cuts deep-thinking lead time, reduces `gemini_poll` rounds, and preserves 5h Thinking quota).
- **`mode="fast"`** or **`"current"`**: quick follow-ups or clarifications in an existing thread (`"current"` skips dropdown switching).

**Never send dummy warm-up prompts** (e.g., `"Reply ONLY: READY"` or `"OK"`) before starting a new thread—it wastes Thinking quota and creates extra failure surface; send the real first batch directly (the extension already prepares a clean `/app` session via SPA).

Append a compact evidence rule to `prompt` when analyzing files or making design/debug calls (omit when using `save_to` / `save_dir`, which automatically appends the code-output protocol; when using `save_raw_to`, tailor conciseness to the target report rather than suppressing needed details):
> "Be concise and actionable: state conclusions, root causes, exact file paths/changes, and edge-case risks. Base all deductions strictly on the attached files—do not guess missing constants, offsets, or behavior; list any missing files/ranges needed next. Avoid filler and large raw code quotes."

## 3. Poll, Verify & Handle Interrupts

1. **Segmented polling**: Always pass `wait_seconds=165` on both `gemini_ask` and `gemini_poll` (returns immediately once ready; Hub caps finishing grace at 170s, keeping a 10s safety buffer below Antigravity's verified 180s hard MCP tool timeout). Avoid shortening `wait_seconds` to `20–60s`—every extra poll replays the entire main-session history. Keep waiting via polling instead of submitting duplicate jobs or reading files locally.
2. **Verify `[mode: ...]`**: Check the `[mode: ...]` header on polled/completed output. If `mode="thinking"` was requested but the header is missing (e.g., legacy `[channel: ...]`) or shows a lower tier (`Fast`, `Low`, `低`, `Medium`, `中`), stop and alert the user instead of relying on degraded output.
3. **Verify `[bundled: ...]` & `[saved: ...]`**: If `BUNDLE_TRUNCATED` is returned or `skipped` lists unexpected files, split `files` into `100–150KB` topical batches on the same `conversation_url`. On `save_to`/`save_raw_to`/`save_dir`, check for `PARTIAL_WRITE_TRUNCATED` or `WARNING:` in the receipt and regenerate any missing/truncated files before building.
4. **Cancel when needed**: If the user asks to stop, the prompt went off-track, or `progress_stale` exceeds `~60s` / progress stalls outside active thinking, call `gemini_cancel(job_id=...)` (with `clear_queue=true` if queued jobs are backed up).

## 4. Sustain Multi-Stage Continuity & Thread Rotation

- **Thread reuse & rotation threshold**: Record `conversation_url` in your task notes so it survives compaction, and reuse it across related design/codegen/review turns. **Rotate to a fresh thread** (omit `conversation_url`, attaching only the latest stable headers + a concise 5–10 line state summary) once a thread accumulates **~6–8 heavy turns** or **>=2 large `save_to`/`save_dir` batches (>120KB cumulative output)**—avoid over-rotating every 3–4 turns when context is still healthy, and never start a new thread with a dummy warm-up turn.
- **Mid-task escalation**: When local work produces new large artifacts (>~150 lines or >10KB) or hits a non-trivial blocker / failed hypothesis, pass those paths to `gemini_ask(mode="thinking", conversation_url=..., files=[...])`.
- **Code generation vs local execution**: Offload new modules, full-file rewrites, and heavy edits to existing large files (>~150 lines changed or >2 segmented `read_file` calls) via `gemini_ask(..., save_to=... | save_dir=...)`; then build/test locally and fix minor compiler/test mismatches with targeted `edit_file`. Never ask Gemini Web to dump large code into chat only to re-type it locally, and never burn >5K local output tokens doing multi-round `edit_file` rewrites on large files. Keep small surgical patches (<~150 lines) and mechanical build/test loops local.
- **Final review**: Before final sign-off on non-trivial or multi-file edits, run `gemini_review(mode="thinking", conversation_url=...)` (passing untracked files in `extra_files`; or `gemini_ask` with actual modified file paths for non-Git workspaces—never replace source attachments with a hand-written summary). If P0/P1 fixes trigger substantial follow-up edits, run a quick verification review on the changed files.

## 5. Error Handling

- On `STREAM_STALLED`, `NO_GENERATION_STARTED`, or `EMPTY_RESPONSE_STALLED`: check whether `STREAM_STALLED` preserved a `.partial.md` file on disk first; retry once with a smaller batch (`<=120KB`) or a fresh thread (omit `conversation_url` if the existing thread is very long); if it fails again, run `gemini_health` and report to the user.
- On `MODEL_QUOTA_EXHAUSTED`: **do not retry** before the reset timestamp shown in the error; report the reset time to the user and ask whether to switch to `mode="pro"` / `"fast"` or pause.
- On `ATTACHMENT_UPLOAD_FAILED` or `ATTACHMENT_UPLOAD_TIMEOUT`: the extension has already cleaned up leftover chips and retried with backoff (commonly caused by transient Gemini `ProcessFile` proxy/network errors). Run `gemini_health` once and report the exact error to the user (suggesting a proxy check or splitting `files` to `<=100KB`).
- On `EXTENSION_OFFLINE`, `LOGIN_REQUIRED`, `SELECTOR_MISS_*`, `SEND_FAILED`, `TAB_LOAD_TIMEOUT`, `PAGE_STILL_GENERATING`, or `GENERATION_TIMEOUT`: run `gemini_health` once and report the exact error to the user rather than silently falling back to bulk local reads.
- On `MODEL_OPTION_NOT_FOUND` or `SELECTOR_MISS_MODEL_*`: report the exact scanned menu items from the error and ask the user whether to proceed with `mode="current"` or update `~/.gemini-bridge/selectors.json`.
