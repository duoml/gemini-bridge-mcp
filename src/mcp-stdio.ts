import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { bundlePaths, collectGitDiff } from "./bundler.js";
import { getOrCreateToken, loadConfig } from "./config.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const config = loadConfig();
const token = getOrCreateToken();

interface HubResponse {
  status: number;
  data: Record<string, unknown>;
}

function hubRequest(
  method: "GET" | "POST",
  reqPath: string,
  body?: unknown,
  timeoutMs = 70_000
): Promise<HubResponse> {
  return new Promise((resolve, reject) => {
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
        res.on("end", () => {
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
    req.on("timeout", () => req.destroy(new Error("HUB_REQUEST_TIMEOUT")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function isHubAlive(): Promise<boolean> {
  try {
    const res = await hubRequest("GET", "/health", undefined, 1500);
    return res.status === 200 && res.data.ok === true;
  } catch {
    return false;
  }
}

async function ensureHubRunning(): Promise<void> {
  if (await isHubAlive()) return;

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
    if (await isHubAlive()) return;
  }
  throw new Error(`无法启动本地 Hub（端口 127.0.0.1:${config.port}）`);
}

function formatJobOutput(data: Record<string, unknown>, extraNote?: string): string {
  const status = String(data.status || "unknown");
  if (status === "completed") {
    const header = [
      `[channel: ${data.usedChannel || "unknown"}]`,
      data.conversationUrl ? `[conversation_url: ${data.conversationUrl}]` : "",
      data.fallbackReason ? `[note: ${data.fallbackReason}]` : "",
      extraNote || "",
    ]
      .filter(Boolean)
      .join("\n");
    return `${header}\n\n${String(data.markdown || "")}`;
  }
  if (status === "queued" || status === "running") {
    return [
      `任务仍在后台执行（status: ${status}）。`,
      `请调用 gemini_poll(job_id="${data.jobId}") 继续获取结果。`,
    ].join("\n");
  }
  return `任务失败（job_id: ${data.jobId || "n/a"}）：${String(data.error || "未知错误")}`;
}

const server = new McpServer({
  name: "gemini-bridge",
  version: "0.1.0",
});

server.tool(
  "gemini_ask",
  "将复杂架构设计、代码分析或长文档推理外包给 Gemini（默认优先走网页端订阅额度，失败自动降级到 Gemini API）。",
  {
    prompt: z.string().min(1).describe("发给 Gemini 的完整任务指令"),
    files: z.array(z.string()).optional().describe("可选：需要自动打包上传的本地文件或目录绝对路径列表"),
    conversation_url: z.string().url().optional().describe("可选：续接上一次 Gemini 网页端对话线程的 URL"),
    channel: z.enum(["auto", "web", "api"]).default("auto").describe("路由通道：auto（优先网页端，故障降级 API）、web、api"),
    model: z.string().optional().describe("仅 API 通道生效的模型名称"),
    wait_seconds: z.number().int().min(5).max(60).default(45).describe("同步等待秒数，超时转为异步 job_id"),
  },
  async ({ prompt, files, conversation_url, channel, model, wait_seconds }) => {
    await ensureHubRunning();

    let bundleText: string | undefined;
    let bundleNote: string | undefined;
    if (files && files.length > 0) {
      const bundled = bundlePaths(files);
      bundleText = bundled.bundleText;
      bundleNote = `[bundled: ${bundled.includedFiles.length} files, skipped: ${bundled.skippedFiles.length}${bundled.truncated ? ", truncated" : ""}]`;
    }

    const res = await hubRequest("POST", "/jobs", {
      prompt,
      bundleName: "context-bundle.md",
      bundleText,
      conversationUrl: conversation_url,
      channel,
      model,
      waitSeconds: wait_seconds,
    });

    return {
      content: [{ type: "text", text: formatJobOutput(res.data, bundleNote) }],
    };
  }
);

server.tool(
  "gemini_review",
  "采集指定 Git 仓库的本地 diff（可附带参考文件），发送给 Gemini 进行代码审查。",
  {
    repo_path: z.string().min(1).describe("Git 仓库本地绝对路径"),
    diff_range: z.string().optional().describe("可选 git diff 范围（例如 main...HEAD），默认对比 HEAD"),
    focus: z.string().default("请重点检查逻辑缺陷、边界条件、性能风险与并发安全问题。").describe("审查侧重点"),
    extra_files: z.array(z.string()).optional().describe("可选：补充上下文文件或目录路径"),
    conversation_url: z.string().url().optional().describe("可选：复用已有方案讨论线程的 URL"),
    channel: z.enum(["auto", "web", "api"]).default("auto"),
  },
  async ({ repo_path, diff_range, focus, extra_files, conversation_url, channel }) => {
    await ensureHubRunning();

    const diff = collectGitDiff(repo_path, diff_range);
    if (!diff.trim()) {
      return { content: [{ type: "text", text: "未检测到 git diff 变更，无需审查。" }] };
    }

    let bundleText = `# Git Diff (${diff_range || "HEAD"})\n\n\`\`\`diff\n${diff}\n\`\`\`\n\n`;
    if (extra_files && extra_files.length > 0) {
      bundleText += bundlePaths(extra_files, 300 * 1024).bundleText;
    }

    const res = await hubRequest("POST", "/jobs", {
      prompt: `请对附件中的 Git Diff 进行代码审查。\n审查要求：${focus}\n请按严重程度（高/中/低）给出具体文件位置、问题原因与修改建议。`,
      bundleName: "git-diff-review.md",
      bundleText,
      conversationUrl: conversation_url,
      channel,
      waitSeconds: 45,
    });

    return {
      content: [{ type: "text", text: formatJobOutput(res.data) }],
    };
  }
);

server.tool(
  "gemini_poll",
  "轮询获取长耗时异步任务（如网页端深度思考模式）的最终结果。",
  {
    job_id: z.string().min(1).describe("gemini_ask 或 gemini_review 返回的 job_id"),
    wait_seconds: z.number().int().min(1).max(60).default(30),
  },
  async ({ job_id, wait_seconds }) => {
    await ensureHubRunning();
    const res = await hubRequest("GET", `/jobs/${encodeURIComponent(job_id)}?wait=${wait_seconds}`);
    return {
      content: [{ type: "text", text: formatJobOutput(res.data) }],
    };
  }
);

server.tool(
  "gemini_health",
  "检查本地 Hub、Chrome 扩展 WebSocket 连接状态以及 Gemini API 兜底通道是否就绪。",
  {},
  async () => {
    await ensureHubRunning();
    const res = await hubRequest("GET", "/health");
    return {
      content: [{ type: "text", text: JSON.stringify(res.data, null, 2) }],
    };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
