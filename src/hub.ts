import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, WebSocket, RawData } from "ws";
import { runApiFallback } from "./api-fallback.js";
import { getOrCreateToken, loadConfig, loadSelectors } from "./config.js";

type ChannelMode = "auto" | "web" | "api";

interface JobRequest {
  prompt: string;
  bundleName?: string;
  bundleText?: string;
  conversationUrl?: string;
  channel?: ChannelMode;
  model?: string;
  waitSeconds?: number;
}

interface JobRecord {
  id: string;
  status: "queued" | "running" | "completed" | "failed";
  requestedChannel: ChannelMode;
  usedChannel?: "web" | "api";
  prompt: string;
  bundleName?: string;
  bundleText?: string;
  conversationUrl?: string;
  model?: string;
  markdown?: string;
  error?: string;
  fallbackReason?: string;
  createdAt: number;
  updatedAt: number;
  waiters: Array<() => void>;
}

const config = loadConfig();
const authToken = getOrCreateToken();
const jobs = new Map<string, JobRecord>();
const queue: string[] = [];

let extSocket: WebSocket | null = null;
let processingQueue = false;
let lastWebFinishAt = 0;

interface PendingWsTask {
  resolve: (data: { markdown: string; conversationUrl?: string }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}
const pendingWsTasks = new Map<string, PendingWsTask>();

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isValidBearer(req: http.IncomingMessage): boolean {
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) return false;
  return safeEqual(header.slice(7).trim(), authToken);
}

function isValidExtensionOrigin(origin: string | undefined): boolean {
  if (!origin || !origin.startsWith("chrome-extension://")) return false;
  const freshCfg = loadConfig();
  if (freshCfg.allowedExtensionIds.length === 0) return true;
  const extId = origin.replace("chrome-extension://", "").split("/")[0];
  return freshCfg.allowedExtensionIds.includes(extId);
}

function notifyWaiters(job: JobRecord): void {
  job.updatedAt = Date.now();
  while (job.waiters.length > 0) {
    const fn = job.waiters.shift();
    fn?.();
  }
}

function waitForJob(job: JobRecord, waitSeconds: number): Promise<void> {
  if (job.status === "completed" || job.status === "failed") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const onDone = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const idx = job.waiters.indexOf(onDone);
      if (idx >= 0) job.waiters.splice(idx, 1);
      resolve();
    }, Math.max(1, waitSeconds) * 1000);
    job.waiters.push(onDone);
  });
}

function serializeJob(job: JobRecord) {
  return {
    jobId: job.id,
    status: job.status,
    usedChannel: job.usedChannel,
    markdown: job.markdown,
    conversationUrl: job.conversationUrl,
    error: job.error,
    fallbackReason: job.fallbackReason,
  };
}

function dispatchToExtension(job: JobRecord): Promise<{ markdown: string; conversationUrl?: string }> {
  return new Promise((resolve, reject) => {
    if (!extSocket || extSocket.readyState !== WebSocket.OPEN) {
      reject(new Error("EXTENSION_OFFLINE: Chrome 扩展未连接到本地 Hub"));
      return;
    }

    const timer = setTimeout(() => {
      pendingWsTasks.delete(job.id);
      reject(new Error("WEB_TIMEOUT: Gemini 网页端响应超时（超过 300 秒）"));
    }, 300_000);

    pendingWsTasks.set(job.id, { resolve, reject, timer });

    extSocket.send(
      JSON.stringify({
        type: "RUN_TASK",
        jobId: job.id,
        prompt: job.prompt,
        bundleName: job.bundleName,
        bundleText: job.bundleText,
        conversationUrl: job.conversationUrl,
        selectors: loadSelectors(),
        timeoutMs: 280_000,
      })
    );
  });
}

async function processQueue(): Promise<void> {
  if (processingQueue) return;
  processingQueue = true;

  try {
    while (queue.length > 0) {
      const jobId = queue.shift()!;
      const job = jobs.get(jobId);
      if (!job) continue;

      job.status = "running";
      job.updatedAt = Date.now();

      const freshCfg = loadConfig();
      const apiKey = process.env.GEMINI_API_KEY || freshCfg.apiKey;
      const apiModel = job.model || freshCfg.defaultApiModel;

      const tryApi = async (fallbackReason?: string) => {
        if (!apiKey) {
          throw new Error(
            fallbackReason
              ? `${fallbackReason}；且未配置 GEMINI_API_KEY 无法自动降级`
              : "未配置 GEMINI_API_KEY（环境变量或 ~/.gemini-bridge/config.json）"
          );
        }
        const markdown = await runApiFallback({
          apiKey,
          model: apiModel,
          prompt: job.prompt,
          bundleText: job.bundleText,
        });
        job.usedChannel = "api";
        job.markdown = markdown;
        job.fallbackReason = fallbackReason;
        job.status = "completed";
      };

      try {
        if (job.requestedChannel === "api") {
          await tryApi();
        } else {
          // 强制最小请求间隔，降低网页端风控触发概率
          const elapsed = Date.now() - lastWebFinishAt;
          if (elapsed < freshCfg.minIntervalMs) {
            await new Promise((r) => setTimeout(r, freshCfg.minIntervalMs - elapsed));
          }
          try {
            const res = await dispatchToExtension(job);
            lastWebFinishAt = Date.now();
            job.usedChannel = "web";
            job.markdown = res.markdown;
            job.conversationUrl = res.conversationUrl || job.conversationUrl;
            job.status = "completed";
          } catch (webErr) {
            lastWebFinishAt = Date.now();
            const msg = webErr instanceof Error ? webErr.message : String(webErr);
            if (job.requestedChannel === "auto" && apiKey) {
              await tryApi(`Web 通道失败已自动降级 API（${msg}）`);
            } else {
              throw new Error(msg);
            }
          }
        }
      } catch (err) {
        job.status = "failed";
        job.error = err instanceof Error ? err.message : String(err);
      } finally {
        notifyWaiters(job);
      }
    }
  } finally {
    processingQueue = false;
  }
}

function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve((text ? JSON.parse(text) : {}) as T);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${config.port}`);

  if (req.method === "GET" && url.pathname === "/health") {
    const freshCfg = loadConfig();
    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      port: config.port,
      extensionConnected: Boolean(extSocket && extSocket.readyState === WebSocket.OPEN),
      apiFallbackReady: Boolean(process.env.GEMINI_API_KEY || freshCfg.apiKey),
      queueLength: queue.length,
    });
    return;
  }

  if (!isValidBearer(req)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  if (req.method === "POST" && url.pathname === "/jobs") {
    try {
      const body = await readJsonBody<JobRequest>(req);
      if (!body.prompt || !body.prompt.trim()) {
        sendJson(res, 400, { error: "prompt 不能为空" });
        return;
      }

      const job: JobRecord = {
        id: crypto.randomUUID(),
        status: "queued",
        requestedChannel: body.channel || "auto",
        prompt: body.prompt,
        bundleName: body.bundleName,
        bundleText: body.bundleText,
        conversationUrl: body.conversationUrl,
        model: body.model,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        waiters: [],
      };

      jobs.set(job.id, job);
      queue.push(job.id);
      void processQueue();

      // 超过 200 条历史记录时清理最旧的已结束任务
      if (jobs.size > 200) {
        for (const [oldId, oldJob] of jobs) {
          if (oldJob.status === "completed" || oldJob.status === "failed") {
            jobs.delete(oldId);
            if (jobs.size <= 150) break;
          }
        }
      }

      await waitForJob(job, body.waitSeconds ?? 45);
      sendJson(res, 200, serializeJob(job));
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname.startsWith("/jobs/")) {
    const jobId = url.pathname.slice("/jobs/".length);
    const job = jobs.get(jobId);
    if (!job) {
      sendJson(res, 404, { error: "Job not found" });
      return;
    }
    const waitSec = Number(url.searchParams.get("wait") || "30");
    await waitForJob(job, Math.min(Math.max(waitSec, 1), 60));
    sendJson(res, 200, serializeJob(job));
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url || "/", `http://127.0.0.1:${config.port}`);
  const token = url.searchParams.get("token") || "";
  const origin = req.headers.origin;

  if (url.pathname !== "/ws" || !safeEqual(token, authToken) || !isValidExtensionOrigin(origin)) {
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", (ws) => {
  if (extSocket && extSocket.readyState === WebSocket.OPEN) {
    extSocket.close(1000, "Replaced by new extension connection");
  }
  extSocket = ws;

  ws.on("message", (raw: RawData) => {
    try {
      const msg = JSON.parse(raw.toString("utf8")) as {
        type: string;
        jobId?: string;
        markdown?: string;
        conversationUrl?: string;
        error?: string;
      };

      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }

      if (msg.type === "TASK_RESULT" && msg.jobId) {
        const pending = pendingWsTasks.get(msg.jobId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingWsTasks.delete(msg.jobId);
        if (msg.error) {
          pending.reject(new Error(msg.error));
        } else {
          pending.resolve({
            markdown: msg.markdown || "",
            conversationUrl: msg.conversationUrl,
          });
        }
      }
    } catch {
      // 忽略异常帧
    }
  });

  ws.on("close", () => {
    if (extSocket === ws) extSocket = null;
    for (const [jobId, pending] of pendingWsTasks) {
      clearTimeout(pending.timer);
      pending.reject(new Error("EXTENSION_DISCONNECTED: 任务执行期间扩展连接中断"));
      pendingWsTasks.delete(jobId);
    }
  });
});

server.on("error", (err: NodeJS.ErrnoException) => {
  // 多窗口并发自启 Hub 时，后抢占端口的实例直接安静退出
  if (err.code === "EADDRINUSE") {
    process.exit(0);
  }
  console.error("[gemini-bridge-hub] fatal:", err);
  process.exit(1);
});

server.listen(config.port, "127.0.0.1", () => {
  console.error(`[gemini-bridge-hub] listening on http://127.0.0.1:${config.port}`);
});
