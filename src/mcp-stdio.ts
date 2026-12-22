import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { bundlePaths, collectGitDiff } from "./bundler.js";
import { appendMcpLog, BRIDGE_VERSION, getOrCreateToken, loadConfig } from "./config.js";
import { buildDirectOutputInstruction, OutputTarget } from "./output-writer.js";

process.on("uncaughtException", (err) => {
  appendMcpLog(`uncaughtException: ${err instanceof Error ? err.stack || err.message : String(err)}`);
});

process.on("unhandledRejection", (reason) => {
  appendMcpLog(
    `unhandledRejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`
  );
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const config = loadConfig();
const token = getOrCreateToken();

const ModeSchema = z
  .enum(["current", "thinking", "pro", "fast"])
  .default("current")
  .describe("网页端模型/模式：current（保持当前）、thinking（深度思考）、pro（Pro 模式）、fast（快速模式）");

const DEFAULT_WAIT_SECONDS = 165;
const MAX_WAIT_SECONDS = 600;

interface HubResponse {
  status: number;
  data: Record<string, unknown>;
}

function hubRequest(
  method: "GET" | "POST",
  reqPath: string,
  body?: unknown,
  timeoutMs = (DEFAULT_WAIT_SECONDS + 30) * 1000,
  signal?: AbortSignal
): Promise<HubResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("MCP_REQUEST_ABORTED"));
      return;
    }
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: config.port,
        path: reqPath,
        method,
        timeout: timeoutMs,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload
            ? {
                "Content-Type": "application/json; charset=utf-8",
                "Content-Length": Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        });
        res.on("end", () => {
          signal?.removeEventListener("abort", onAbort);
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({
              status: res.statusCode || 500,
              data: text ? (JSON.parse(text) as Record<string, unknown>) : {},
            });
          } catch {
            resolve({ status: res.statusCode || 500, data: { raw: text } });
          }
        });
      }
    );
    const onAbort = () => req.destroy(new Error("MCP_REQUEST_ABORTED"));
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("timeout", () => {
      signal?.removeEventListener("abort", onAbort);
      req.destroy(new Error("HUB_REQUEST_TIMEOUT"));
    });
    req.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    if (payload) req.write(payload);
    req.end();
  });
}

async function getHubHealth(): Promise<Record<string, unknown> | null> {
  try {
    const res = await hubRequest("GET", "/health", undefined, 1500);
    if (res.status === 200 && res.data.ok === true) {
      return res.data;
    }
    return null;
  } catch {
    return null;
  }
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}

async function ensureHubRunning(): Promise<void> {
  const health = await getHubHealth();
  if (health) {
    // 仅当运行中的 Hub 严格旧于当前 MCP 版本且处于空闲态时才平滑升级；
    // 绝不让旧长驻 MCP 进程杀掉更新版本的 Hub（否则每次调用都会踢掉 Chrome 扩展连接）
    const hubVer = typeof health.version === "string" ? health.version : "0.0.0";
    const isIdle = !health.currentRunningJobId && Number(health.queueLength || 0) === 0;
    const hubIsOlder = hubVer === "legacy" || compareSemver(hubVer, BRIDGE_VERSION) < 0;
    if (hubIsOlder && isIdle) {
      try {
        const stopRes = await hubRequest("POST", "/shutdown", {}, 2000);
        if (stopRes.status === 200) {
          for (let i = 0; i < 12; i++) {
            await new Promise((r) => setTimeout(r, 150));
            if (!(await getHubHealth())) break;
          }
        } else {
          return;
        }
      } catch {
        return;
      }
    } else {
      return;
    }
  }

  const hubScript = path.resolve(__dirname, "hub.js");
  const child = spawn(process.execPath, [hubScript], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: process.env,
  });
  child.unref();

  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await getHubHealth()) return;
  }
  throw new Error(`无法启动本地 Hub（端口 127.0.0.1:${config.port}）`);
}

function formatJobOutput(data: Record<string, unknown>, extraNote?: string): string {
  const status = String(data.status || "unknown");
  const bundleSummary =
    typeof data.bundleSummary === "string" && data.bundleSummary
      ? data.bundleSummary
      : extraNote || "";

  if (status === "completed") {
    const header = [
      data.activeMode ? `[mode: ${data.activeMode}]` : "",
      data.elapsedSeconds !== undefined ? `[elapsed: ${data.elapsedSeconds}s]` : "",
      data.conversationUrl ? `[conversation_url: ${data.conversationUrl}]` : "",
      bundleSummary,
      typeof data.savedSummary === "string" ? data.savedSummary : "",
    ]
      .filter(Boolean)
      .join("\n");
    return header ? `${header}\n\n${String(data.markdown || "")}` : String(data.markdown || "");
  }
  if (status === "queued" || status === "running") {
    const staleSec = Number(data.progressStaleSeconds || 0);
    const phaseElapsedSec = Number(data.phaseElapsedSeconds || 0);
    const staleNote = staleSec >= 25 ? `, progress_stale: ${staleSec}s` : "";
    const phaseElapsedNote = phaseElapsedSec > 0 ? `, phase_elapsed: ${phaseElapsedSec}s` : "";
    return [
      `任务仍在 Gemini 网页端执行（status: ${status}, phase: ${data.phase || "unknown"}, elapsed: ${data.elapsedSeconds ?? 0}s${phaseElapsedNote}${staleNote}${data.activeMode ? `, mode: ${data.activeMode}` : ""}）。`,
      ...(bundleSummary ? [bundleSummary] : []),
      `请继续调用 gemini_poll(job_id="${data.jobId}", wait_seconds=${DEFAULT_WAIT_SECONDS}) 获取结果，或调用 gemini_cancel(job_id="${data.jobId}") 中止任务。`,
    ].join("\n");
  }
  if (status === "cancelled") {
    return `任务已取消（job_id: ${data.jobId || "n/a"}）。`;
  }
  const errText = String(data.error || "未知错误");
  let hint = "";
  if (errText.startsWith("ATTACHMENT_UPLOAD_FAILED") || errText.startsWith("ATTACHMENT_UPLOAD_TIMEOUT")) {
    hint = "\n提示：扩展已自动清理残留并重试上传仍失败（常见于 Gemini ProcessFile 代理/网络瞬断），建议检查代理或将单批 files 拆小至 <=100KB 后重试。";
  } else if (errText.startsWith("MODEL_QUOTA_EXHAUSTED")) {
    hint = "\n提示：网页端当前模式的订阅配额已耗尽，任务快照已记录到 ~/.gemini-bridge/quota-pending/（索引：quota-pending.jsonl）。请勿在重置时间前重复重试；可待额度恢复后按记录续接，或征求用户确认后改用 mode=\"pro\" / \"fast\"。";
  } else if (errText.startsWith("TAB_LOAD_TIMEOUT")) {
    hint = "\n提示：页面加载超时且已标记下次自动重置标签页，可检查代理连通性后重试。";
  } else if (errText.startsWith("SEND_FAILED")) {
    hint = "\n提示：发送确认超时且已标记下次自动重置标签页以防串台，请确认网页端网络/登录状态后重试。";
  }
  return `任务失败（job_id: ${data.jobId || "n/a"}）：${errText}${hint}`;
}

const server = new McpServer({
  name: "gemini-bridge",
  version: BRIDGE_VERSION,
});

function validateSaveRawToTarget(save_raw_to?: string): { target?: OutputTarget; errorText?: string } {
  if (!save_raw_to) return {};
  if (!path.isAbsolute(save_raw_to)) {
    return { errorText: `INVALID_ARGS: save_raw_to 必须是绝对路径（当前值：${save_raw_to}）。` };
  }
  return { target: { kind: "raw_file", filePath: path.resolve(save_raw_to) } };
}

// 注意：extra.signal 仅中止当前本地 HTTP 等待（防止客户端超时挂死），不会物理中止 Hub 后台任务；如需中止网页端生成请调用 gemini_cancel
server.tool(
  "gemini_ask",
  "调用 Gemini 网页端进行深度思考、架构设计、多文件代码分析或长文档推理，支持自动切换 Thinking / Pro 模式与 5 分钟以上长思考等待。",
  {
    prompt: z.string().min(1).describe("发给 Gemini 网页端的完整任务指令"),
    files: z.array(z.string()).optional().describe("可选：由本地 MCP 自动打包上传的文件或目录绝对路径列表"),
    mode: ModeSchema,
    conversation_url: z.string().url().optional().describe("可选：续接上一次 Gemini 网页端对话线程的 URL"),
    wait_seconds: z
      .number()
      .int()
      .min(5)
      .max(MAX_WAIT_SECONDS)
      .default(DEFAULT_WAIT_SECONDS)
      .describe("本次同步等待秒数（收到回复会立即返回），超时返回 job_id 供分段轮询"),
    timeout_seconds: z
      .number()
      .int()
      .min(60)
      .max(1800)
      .default(900)
      .describe("网页端任务总超时上限（秒），默认 900 秒（15 分钟），最长 1800 秒"),
    allow_truncated: z
      .boolean()
      .default(false)
      .describe("当附件触发 512KB 上限截断/跳过时是否仍继续发送；默认 false 直接快速失败并列出被跳过文件，避免发残缺包"),
    save_to: z
      .string()
      .optional()
      .describe("可选：单文件代码直出落盘绝对路径。启用后自动附加单文件代码协议，由本地 MCP 直接把网页端生成的代码写入该文件并仅返回简短回执，避免主会话复读和转抄代码"),
    save_raw_to: z
      .string()
      .optional()
      .describe("可选：长回答完整 Markdown 原文直出落盘绝对路径（适用于设计方案、逆向分析、长报告等非单代码块内容）。不强加代码块协议，直接把完整回复原文写入该文件并仅返回简短回执与带行号标题大纲；未传时超长回复也会自动落盘到 ~/.gemini-bridge/responses/"),
    save_dir: z
      .string()
      .optional()
      .describe("可选：多文件直出落盘根目录绝对路径。启用后自动附加 === FILE: rel/path === 多文件协议，由本地 MCP 安全校验路径后直接写入该目录并仅返回简短回执"),
  },
  async (
    {
      prompt,
      files,
      mode,
      conversation_url,
      wait_seconds,
      timeout_seconds,
      allow_truncated,
      save_to,
      save_raw_to,
      save_dir,
    },
    extra
  ) => {
    const targetCount = [save_to, save_raw_to, save_dir].filter(Boolean).length;
    if (targetCount > 1) {
      return {
        content: [{ type: "text", text: "INVALID_ARGS: save_to、save_raw_to 与 save_dir 互斥，请只传其中一个。" }],
      };
    }

    let outputTarget: OutputTarget | undefined;
    if (save_to) {
      if (!path.isAbsolute(save_to)) {
        return {
          content: [{ type: "text", text: `INVALID_ARGS: save_to 必须是绝对路径（当前值：${save_to}）。` }],
        };
      }
      outputTarget = { kind: "file", filePath: path.resolve(save_to) };
    } else if (save_raw_to) {
      const checked = validateSaveRawToTarget(save_raw_to);
      if (checked.errorText) {
        return { content: [{ type: "text", text: checked.errorText }] };
      }
      outputTarget = checked.target;
    } else if (save_dir) {
      if (!path.isAbsolute(save_dir)) {
        return {
          content: [{ type: "text", text: `INVALID_ARGS: save_dir 必须是绝对路径（当前值：${save_dir}）。` }],
        };
      }
      outputTarget = { kind: "dir", dirPath: path.resolve(save_dir) };
    }

    await ensureHubRunning();

    let bundleText: string | undefined;
    let bundleNote: string | undefined;
    let bundleBytes = 0;
    if (files && files.length > 0) {
      const bundled = bundlePaths(files);
      bundleBytes = bundled.totalBytes;
      const skippedPreview =
        bundled.skippedFiles.length > 0
          ? ` [${bundled.skippedFiles.slice(0, 5).join("; ")}${bundled.skippedFiles.length > 5 ? `; ...+${bundled.skippedFiles.length - 5}` : ""}]`
          : "";
      bundleNote = `[bundled: ${bundled.includedFiles.length} files (${Math.round(bundled.totalBytes / 1024)}KB), skipped: ${bundled.skippedFiles.length}${skippedPreview}${bundled.truncated ? ", truncated" : ""}]`;

      if (bundled.truncated && !allow_truncated) {
        return {
          content: [
            {
              type: "text",
              text: [
                `BUNDLE_TRUNCATED: 附件打包触发 512KB 上限，已阻止发送残缺上下文。`,
                bundleNote,
                `已纳入文件（${bundled.includedFiles.length}）：${bundled.includedFiles.join(", ") || "无"}`,
                `被跳过文件（${bundled.skippedFiles.length}）：${bundled.skippedFiles.join("; ")}`,
                `建议：将 files 按主题拆分为每批 100–150KB 在同一 conversation_url 下分批发送；若确需发送残缺包，请显式传入 allow_truncated=true。`,
              ].join("\n"),
            },
          ],
        };
      }

      if (bundled.includedFiles.length > 0) {
        bundleText = bundled.bundleText;
      }
    }

    const finalPrompt = outputTarget
      ? `${prompt.trimEnd()}\n${buildDirectOutputInstruction(outputTarget)}`
      : prompt;

    const res = await hubRequest(
      "POST",
      "/jobs",
      {
        prompt: finalPrompt,
        bundleName: "context-bundle.md",
        bundleText,
        bundleSummary: bundleNote,
        bundleBytes,
        outputTarget,
        mode,
        conversationUrl: conversation_url,
        waitSeconds: wait_seconds,
        timeoutSeconds: timeout_seconds,
      },
      (wait_seconds + 30) * 1000,
      extra.signal
    );

    return {
      content: [{ type: "text", text: formatJobOutput(res.data, bundleNote) }],
    };
  }
);

server.tool(
  "gemini_review",
  "采集指定 Git 仓库的本地 diff（可附带参考文件），发送给 Gemini 网页端进行深度代码审查。",
  {
    repo_path: z.string().min(1).describe("Git 仓库本地绝对路径"),
    diff_range: z.string().optional().describe("可选 git diff 范围（例如 main...HEAD），默认对比 HEAD"),
    focus: z.string().default("请重点检查逻辑缺陷、边界条件、性能风险与并发安全问题。").describe("审查侧重点"),
    extra_files: z.array(z.string()).optional().describe("可选：补充上下文文件或目录路径"),
    mode: ModeSchema,
    conversation_url: z.string().url().optional().describe("可选：复用已有方案讨论线程的 URL"),
    wait_seconds: z
      .number()
      .int()
      .min(5)
      .max(MAX_WAIT_SECONDS)
      .default(DEFAULT_WAIT_SECONDS)
      .describe("本次同步等待秒数（收到回复会立即返回），超时返回 job_id 供分段轮询"),
    timeout_seconds: z.number().int().min(60).max(1800).default(900).describe("网页端总超时上限（秒），默认 900 秒"),
    save_raw_to: z
      .string()
      .optional()
      .describe("可选：长篇代码审查报告完整 Markdown 原文直出落盘绝对路径，由本地 MCP 直接写入该文件并仅返回简短回执与带行号标题大纲；未传时超长回复也会自动落盘到 ~/.gemini-bridge/responses/"),
  },
  async (
    {
      repo_path,
      diff_range,
      focus,
      extra_files,
      mode,
      conversation_url,
      wait_seconds,
      timeout_seconds,
      save_raw_to,
    },
    extra
  ) => {
    const rawCheck = validateSaveRawToTarget(save_raw_to);
    if (rawCheck.errorText) {
      return { content: [{ type: "text", text: rawCheck.errorText }] };
    }
    const outputTarget = rawCheck.target;

    await ensureHubRunning();

    const diffRes = collectGitDiff(repo_path, diff_range);
    if (!diffRes.diff.trim()) {
      return { content: [{ type: "text", text: "未检测到 git diff 变更，无需审查。" }] };
    }

    let bundleText = `# Git Diff (${diff_range || "HEAD"})\n\n\`\`\`diff\n${diffRes.diff}\n\`\`\`\n\n`;
    const summaryParts = [
      `diff: ${Math.max(1, Math.round(diffRes.includedBytes / 1024))}KB${diffRes.truncated ? " (truncated)" : ""}`,
    ];

    if (extra_files && extra_files.length > 0) {
      const extra = bundlePaths(extra_files, 300 * 1024);
      bundleText += extra.bundleText;
      const skippedPreview =
        extra.skippedFiles.length > 0
          ? ` [${extra.skippedFiles.slice(0, 5).join("; ")}${extra.skippedFiles.length > 5 ? `; ...+${extra.skippedFiles.length - 5}` : ""}]`
          : "";
      summaryParts.push(
        `extra: ${extra.includedFiles.length} files, skipped: ${extra.skippedFiles.length}${skippedPreview}${extra.truncated ? ", truncated" : ""}`
      );
    }

    const bundleNote = `[bundled: ${summaryParts.join("; ")}]`;

    const res = await hubRequest(
      "POST",
      "/jobs",
      {
        prompt: `请对附件中的 Git Diff 进行代码审查。\n审查要求：${focus}\n请按严重程度（高/中/低）给出具体文件位置、问题原因与修改建议。`,
        bundleName: "git-diff-review.md",
        bundleText,
        bundleSummary: bundleNote,
        bundleBytes: Buffer.byteLength(bundleText, "utf8"),
        outputTarget,
        mode,
        conversationUrl: conversation_url,
        waitSeconds: wait_seconds,
        timeoutSeconds: timeout_seconds,
      },
      (wait_seconds + 30) * 1000,
      extra.signal
    );

    return {
      content: [{ type: "text", text: formatJobOutput(res.data, bundleNote) }],
    };
  }
);

server.tool(
  "gemini_poll",
  "轮询获取 Gemini 网页端长耗时深度思考任务的最新进度或最终结果。",
  {
    job_id: z.string().min(1).describe("gemini_ask 或 gemini_review 返回的 job_id"),
    wait_seconds: z.number().int().min(1).max(MAX_WAIT_SECONDS).default(DEFAULT_WAIT_SECONDS),
  },
  async ({ job_id, wait_seconds }, extra) => {
    await ensureHubRunning();
    const res = await hubRequest(
      "GET",
      `/jobs/${encodeURIComponent(job_id)}?wait=${wait_seconds}`,
      undefined,
      (wait_seconds + 30) * 1000,
      extra.signal
    );
    return {
      content: [{ type: "text", text: formatJobOutput(res.data) }],
    };
  }
);

server.tool(
  "gemini_cancel",
  "主动停止 Gemini 网页端正在生成的任务（点击网页停止按钮）并/或取消队列中排队的任务。",
  {
    job_id: z.string().optional().describe("可选：指定要取消的 job_id；不传则默认取消当前正在网页端运行的任务"),
    clear_queue: z.boolean().default(false).describe("设为 true 时同时取消队列中所有等待执行的任务"),
  },
  async ({ job_id, clear_queue }) => {
    await ensureHubRunning();
    const res = await hubRequest(
      "POST",
      "/jobs/cancel",
      {
        jobId: job_id,
        clearQueue: clear_queue,
      },
      15_000
    );

    const data = res.data;
    const cancelled = Array.isArray(data.cancelledJobIds) ? (data.cancelledJobIds as string[]) : [];
    const notes = Array.isArray(data.notes) ? (data.notes as string[]) : [];
    const lines = [
      cancelled.length > 0 ? `已取消任务（${cancelled.length} 个）：${cancelled.join(", ")}` : "未取消任何活跃任务。",
      `网页停止按钮触发：${data.stopClicked ? "是" : "否"}${data.extensionNote ? `（${data.extensionNote}）` : ""}`,
      `剩余排队任务数：${data.remainingQueueLength ?? 0}`,
      ...notes.map((n) => `说明：${n}`),
    ];

    return {
      content: [{ type: "text", text: lines.join("\n") }],
    };
  }
);

server.tool(
  "gemini_health",
  "检查本地 Hub、当前运行任务、队列长度与 Chrome 扩展连接状态。",
  {},
  async () => {
    await ensureHubRunning();
    const res = await hubRequest("GET", "/health");
    const hubVer = typeof res.data.version === "string" ? res.data.version : "legacy";
    const enriched = {
      ...res.data,
      mcpVersion: BRIDGE_VERSION,
      versionMatch: hubVer === BRIDGE_VERSION,
    };
    return {
      content: [{ type: "text", text: JSON.stringify(enriched, null, 2) }],
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
