---
name: gemini-bridge-thinking
description: Offload high-reasoning or large-context tasks to Gemini Web via the gemini-bridge MCP (Thinking/Pro modes with async polling) to save main-session quota and improve depth. Trigger whenever a task benefits from deep multi-step reasoning, complex trade-offs, non-trivial troubleshooting, thorough review, or digesting substantial local files/logs/dumps/diffs—even with zero files or a single large file—and sustain offloading across planning, mid-task bottlenecks, and final review while keeping routine, small, or mechanical work local.
---

# Gemini Bridge Selective Offload Guide

Use the 5 tools in `gemini-bridge` (`gemini_ask`, `gemini_review`, `gemini_poll`, `gemini_cancel`, `gemini_health`) to offload heavy reasoning and heavy context ingestion to Gemini Web. Keep Antigravity focused on orchestration, lightweight local evidence gathering, targeted edits, and build/test verification.

## 1. Principle-Based Routing & Multi-Stage Continuity

**Offload to Gemini Web when ANY of the following holds:**
1. **High Reasoning Depth** (even with 0 local files): Non-trivial design or architecture trade-offs, complex root-cause investigation, reverse engineering, concurrency/memory/performance analysis, algorithm derivation, technical proposals, or open-ended problems where a quick first-pass answer is likely suboptimal.
2. **Large Context Load**: Understanding or diagnosing substantial local input—whether a single large file, multiple files/directories, long logs/traces, generated disassembly/decompilation dumps, or sizable diffs—where reading everything into the main session would bloat context.
3. **Explicit User Cue**: The user asks for deep thinking, a second opinion, or explicitly invokes `/gemini-bridge-thinking` / mentions `gemini-bridge`.

**Sustain offloading across multi-step tasks** (do not stop after one initial `gemini_ask` and then brute-force heavy work locally):
1. **Initial Plan / Audit**: Offload architecture, gap analysis, or investigation planning via `gemini_ask(mode="thinking")` and save `conversation_url`.
2. **Mid-Task Offload & Escalation**: Whenever local scripts/tools generate large intermediate artifacts (>~150 lines or >10KB, e.g., disassembly dumps, long logs, traces) or you hit a non-trivial blocker / failed hypothesis, pass those paths to the same `conversation_url` via `gemini_ask(mode="thinking", files=[...])` instead of repeatedly `read_file`-ing them locally.
3. **Final Review**: After completing non-trivial or multi-file edits (and before final sign-off), run `gemini_review(mode="thinking", conversation_url=...)` in Git repos; in **non-Git workspaces**, pass the modified file paths to `gemini_ask(mode="thinking", conversation_url=..., files=[...])` for an equivalent review.

**Handle locally in Antigravity when BOTH hold:**
- Required context is small (1–2 targeted searches/reads, solvable locally within ~30s) or already in the conversation, **AND**
- Reasoning is straightforward (localized edits, obvious bug fixes, quick factual Q&A, running builds/tests/commands, or mechanical refactors).
- *Cost note*: Each `gemini_poll` turn replays main-session history—avoid offloading quick medium tasks that cost fewer tokens and seconds to resolve locally.

## 2. Zero Pre-Reading (Source Files & Generated Artifacts)

When offloading a task that depends on unread local files **or newly generated large intermediate outputs** (disassembly/decompilation dumps, long test/runtime logs, traces):
1. **Do NOT pre-read full contents** into the main session (avoid `read_file` or `cat`/`head`/`Get-Content` loops on large files). Redirect verbose command output (>~150 lines or >10KB) to a file (e.g., under `scratch/`).
2. **Use lightweight path/metadata discovery only** (directory listing, file size/line count, `glob`/`find`, or path-only `rg -l`) to obtain exact **absolute paths**.
3. **Respect the 512KB bundle budget**: Pass targeted absolute paths into `gemini_ask`'s `files` parameter (`512KB` cap; `gemini_review` caps diff at `512KB` and `extra_files` at `300KB`). Directory traversal auto-skips `out/`, `dist/`, `build/`, `.git`, `node_modules`, symlinks, secrets, and binaries—pass exact file paths when you specifically need files under `out/`. If total text exceeds `512KB`, split into topical batches using the same `conversation_url`.
4. For code reviews in Git repos, do not read `git diff` into the main context; call `gemini_review` directly (supports `mode`, `wait_seconds`, `diff_range`, and `extra_files`).

## 3. Mode Selection, Verification & Prompt Discipline

- **Always set `mode` explicitly for heavy tasks** (MCP schema defaults `mode` to `"current"`, which inherits whatever tier was left active in the browser):
  - **`mode="thinking"`**: Hard reasoning, complex debugging/reverse engineering, architecture trade-offs, and high-risk reviews (`timeout_seconds` default `900`, up to `1800` if needed).
  - **`mode="pro"`**: Moderate synthesis, multi-file walkthroughs, structured drafts, or broad analysis that does not require extended thinking.
  - **`mode="fast"` or `"current"`**: Quick follow-ups or clarifications within an existing thread (`"current"` skips dropdown switching).
- **Verify returned `[mode: ...]`**: Check the `[mode: ...]` header on polled/completed output. If you requested `mode="thinking"` but the header shows a lower tier (e.g., `Low` / `低` / `Fast`), alert the user instead of silently relying on low-effort output.
- **Keep replies compact & evidence-grounded**: Append a brevity and evidence rule to `prompt` when appropriate so replies stay tight and accurate:
  > "Be concise and actionable: state conclusions, root causes, exact file paths/changes, and edge-case risks. Base all deductions strictly on the attached files—do not guess missing constants, offsets, or behavior; explicitly list any missing files/ranges needed next. Avoid quoting large blocks of raw code or filler."

## 4. Long Polling, Thread Reuse & Compaction Resilience

1. **Segmented Polling (`gemini_poll`)**: When `status` is `queued` or `running`, keep calling `gemini_poll(job_id, wait_seconds=45)` until `completed` or `failed`. Do not submit duplicate jobs or fall back to bulk local reading while waiting.
2. **Abort (`gemini_cancel`)**: If the user asks to stop, the prompt went off-track, or the job stalls outside active thinking/generation, call `gemini_cancel(job_id=...)` immediately (add `clear_queue=true` if queued jobs are backed up).
3. **Reuse Threads & Survive Compaction**: Save `conversation_url` in your task notes/progress summaries so it survives context compaction; reuse it for mid-task follow-ups and final review within the same task, and omit it when switching to an unrelated task. Read and modify only the specific local files needed to apply the returned plan.

## 5. Error Handling

- On `EXTENSION_OFFLINE`, `LOGIN_REQUIRED`, `SELECTOR_MISS_*`, `SEND_FAILED`, `PAGE_STILL_GENERATING`, or `GENERATION_TIMEOUT`, run `gemini_health` once and report the exact cause to the user. Do not silently fall back to reading large files locally.
- On `MODEL_OPTION_NOT_FOUND` or `SELECTOR_MISS_MODEL_*`, report the exact scanned menu items from the error and ask the user whether to proceed with `mode="current"` or update `~/.gemini-bridge/selectors.json`.
- If the `[bundled: ...]` header (shown on both initial and polled replies) reports `truncated`, narrow `files` or `diff_range` to the most relevant subdirectories/files and send in batches using the same `conversation_url`.
