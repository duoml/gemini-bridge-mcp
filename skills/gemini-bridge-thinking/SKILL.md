---
name: gemini-bridge-thinking
description: Offload deep reasoning, large-context analysis, large-file code generation, or code review to Gemini Web via gemini-bridge MCP.
disable-model-invocation: true
---

# Gemini Bridge Offload Workflow

Offload reasoning, large-context analysis, large-file codegen, and code review to Gemini Web via `gemini-bridge`; keep local work to orchestration, path discovery, build/test loops, and surgical edits (<~150 lines).

## 1. Entrypoint & Inputs (Zero Pre-Reading)

- **Analysis, design, debugging**: `gemini_ask`. Omit `save_raw_to` for normal answers so they return inline (Hub auto-saves oversized replies `> autoSaveRawThresholdChars` to `~/.gemini-bridge/responses/` and returns a receipt with a line-numbered heading outline for targeted `read_file`). Pass `save_raw_to` when delivering a report to a specific path (e.g., under `scratch/` or `evidence/`).
- **Large codegen / rewrites** (`>~150` lines, `>6KB`, multi-file, or existing files needing `>2` `read_file` / multi-round `edit_file` calls): use `gemini_ask` with `save_to` (single absolute file path) or `save_dir` (always the **repository root**, never a deep subdir). Include the target file and recently modified headers in `files`; keep cohesive modules together.
- **Code review**: `gemini_review` directly without reading `git diff` locally (pass untracked files via `extra_files`; split into 2 subsystem reviews if diff exceeds `~150KB`). For non-Git workspaces, use `gemini_ask` with the modified file paths in `files`.
- **Large local inputs** (`>~150` lines or `>10KB`): redirect verbose command output to a file (e.g., `scratch/`), discover exact **absolute paths** via metadata tools (`ls`, `find`/`glob`, `wc -l`, `rg -l`), and pass paths in `files`. Keep each `gemini_ask` batch around **`100–150KB`** (split larger inputs into topical batches on the same `conversation_url`). Pass explicit file paths for files under ignored dirs (`out/`, `dist/`).

## 2. Mode & Prompt

Always set `mode` explicitly (schema defaults to `"current"`):
- `mode="thinking"`: initial analysis, architecture, debugging/reverse engineering, escalations, and final reviews.
- `mode="pro"`: straightforward `save_to`/`save_dir` codegen and structured extraction once interfaces are settled.
- `mode="fast"` or `"current"`: quick follow-ups in an existing thread.

Send the real first batch directly—skip dummy warm-up turns (`"READY"` / `"OK"`).

For inline analysis/design/debug calls (omit for `save_to` / `save_dir` / `save_raw_to`), append:
> "Be concise and actionable: state conclusions, root causes, exact file paths/changes, and edge-case risks. Base all deductions strictly on the attached files—do not guess missing constants, offsets, or behavior; list any missing files/ranges needed next. Avoid filler and large raw code quotes."

## 3. Poll, Verify & Cancel

- **Poll at `wait_seconds=165`**: keep the default `165` on `gemini_ask` and `gemini_poll` (never shorten to `20–60s` or submit duplicate jobs while waiting).
- **Verify `[mode: ...]`**: if `mode="thinking"` was requested but `[mode: ...]` is missing or shows a lower tier (`Fast`, `Low`, `低`, `Medium`, `中`), stop and alert the user.
- **Verify `[saved: ...]`**: on `save_to` / `save_raw_to` / `save_dir`, check for `PARTIAL_WRITE_TRUNCATED` or `WARNING:` and regenerate missing/truncated files before building.
- **Cancel**: call `gemini_cancel(job_id=...)` (with `clear_queue=true` if queued jobs backed up) when the user asks to stop, output goes off-track, or `progress_stale` exceeds `~60s` outside active thinking.

## 4. Continuity, Local Loop & Review

- **Reuse & rotate threads**: record `conversation_url` in task notes and reuse it across related turns. Start a fresh thread (attach stable headers + a 5–10 line state summary) after **`~6–8` heavy turns** or **`>=2` large `save_to`/`save_dir` batches (`>120KB`)**.
- **Mid-task escalation**: when local work yields new large artifacts or hits a non-trivial blocker / failed hypothesis, pass those paths to `gemini_ask(mode="thinking", conversation_url=..., files=[...])`.
- **After codegen**: build and test locally right away; fix minor compiler/test mismatches with targeted `edit_file` instead of re-reading or re-typing generated files.
- **Final review**: before signing off on non-trivial edits, run `gemini_review(mode="thinking", conversation_url=...)` (or `gemini_ask` with modified files for non-Git repos); run a quick re-review if P0/P1 fixes require substantial edits.

## 5. Error Handling

- **`STREAM_STALLED` / `NO_GENERATION_STARTED` / `EMPTY_RESPONSE_STALLED`**: check for a saved `.partial.md` first; retry once with a smaller batch (`<=120KB`) or a fresh thread; if it fails again, run `gemini_health` and report to the user.
- **`MODEL_QUOTA_EXHAUSTED` / `MODEL_OPTION_NOT_FOUND` / `SELECTOR_MISS_MODEL_*`**: do not retry; report the reset time or scanned menu items and ask the user how to proceed.
- **Other extension/web/upload errors** (`ATTACHMENT_UPLOAD_*`, `EXTENSION_OFFLINE`, `LOGIN_REQUIRED`, `SELECTOR_MISS_*`, `SEND_FAILED`, `TAB_LOAD_TIMEOUT`, `PAGE_STILL_GENERATING`, `GENERATION_TIMEOUT`): run `gemini_health` once and report the exact error rather than falling back to bulk local reads.
