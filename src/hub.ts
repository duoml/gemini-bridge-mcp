import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, WebSocket, RawData } from "ws";
import {
  appendMetricsRecord,
  BRIDGE_DIR,
  BRIDGE_VERSION,
  getOrCreateToken,
  loadConfig,
  loadSelectors,
  ModelMode,
  QUOTA_PENDING_DIR,
  QUOTA_PENDING_INDEX_PATH,
  RESPONSES_DIR,
  saveConfig,
} from "./config.js";
import {
  buildAutoRawResponsePath,
  materializeOutput,
  materializePartialOutput,
  OutputTarget,
} from "./output-writer.js";

const DEFAULT_WAIT_SECONDS = 165;
const MAX_WAIT_SECONDS = 600;

class ExtensionTaskError extends Error {
  partialMarkdown?: string;
  constructor(message: string, partialMarkdown?: string) {
    super(message);
    this.partialMarkdown = partialMarkdown;
  }
}

interface JobRequest {
  prompt: string;
  bundleName?: string;
  bundleText?: string;
  bundleSummary?: string;
  bundleBytes?: number;
  outputTarget?: OutputTarget;
  conversationUrl?: string;
  mode?: ModelMode;
  waitSeconds?: number;
  timeoutSeconds?: number;
}

interface CancelRequest {
  jobId?: string;
  clearQueue?: boolean;
}

interface CancelAck {
  stopClicked: boolean;
  note?: string;
}

interface JobRecord {
  id: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  requestedMode: ModelMode;
  activeMode?: string;
  phase?: string;
  phaseTimings: Record<string, number>;
  currentPhaseBase?: string;
  currentPhaseStartedAt?: number;
  prompt: string;
  promptChars: number;
  bundleName?: string;
  bundleText?: string;
  bundleSummary?: string;
  bundleBytes: number;
  outputTarget?: OutputTarget;
  savedSummary?: string;
  savedFilesCount: number;
  savedBytes: number;
  rawResponseChars: number;
  conversationUrl?: string;
  timeoutMs: number;
  markdown?: string;
  error?: string;
  createdAt: number;
  startedAt?: number;
  lastProgressAt?: number;
  finishedAt?: number;
  updatedAt: number;
  metricsLogged?: boolean;
  prepDiag?: string;
  waiters: Array<() => void>;
}

const config = loadConfig();
const authToken = getOrCreateToken();
const jobs = new Map<string, JobRecord>();
const queue: string[] = [];
const hubStartedAt = Date.now();

let extSocket: WebSocket | null = null;
let connectedExtensionId: string | null = null;
let connectedExtensionVersion: string | null = null;
let processingQueue = false;
let currentRunningJobId: string | null = null;
let lastWebFinishAt = 0;
let lastHttpActivityAt = Date.now();

interface PendingWsTask {
  resolve: (data: { markdown: string; conversationUrl?: string; activeMode?: string }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}
const pendingWsTasks = new Map<string, PendingWsTask>();

interface PendingCancelAck {
  resolve: (ack: CancelAck) => void;
  timer: NodeJS.Timeout;
}
const pendingCancelAcks = new Map<string, PendingCancelAck>();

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

function extractExtensionId(origin: string | undefined): string | null {
  if (!origin || !origin.startsWith("chrome-extension://")) return null;
  const extId = origin.replace("chrome-extension://", "").split("/")[0].trim();
  return extId || null;
}

function isValidExtensionOrigin(origin: string | undefined): boolean {
  const extId = extractExtensionId(origin);
  if (!extId) return false;
  const freshCfg = loadConfig();
  if (freshCfg.allowedExtensionIds.length === 0) return true;
  return freshCfg.allowedExtensionIds.includes(extId);
}

function notifyWaiters(job: JobRecord): void {
  job.updatedAt = Date.now();
  while (job.waiters.length > 0) {
    const fn = job.waiters.shift();
    fn?.();
  }
}

function releaseJobPayloadMemory(job: JobRecord): void {
  job.bundleText = undefined;
  job.prompt = "";
}

function extractQuotaResetHint(errMsg: string): string | null {
  const m = errMsg.match(
    /(?:用量限额重置时间|限额重置时间|usage\s*limit\s*reset|limit\s*resets)[：:\s]*([^|\]\r\n]+)/i
  );
  return m && m[1] ? m[1].trim() : null;
}

function saveQuotaPendingJob(
  job: JobRecord,
  errMsg: string
): { payloadPath: string; resetHint: string | null } | null {
  try {
    fs.mkdirSync(QUOTA_PENDING_DIR, { recursive: true });
    const savedAt = new Date().toISOString();
    const resetHint = extractQuotaResetHint(errMsg);
    const payloadPath = path.join(QUOTA_PENDING_DIR, `${job.id}.json`);
    const payload = {
      jobId: job.id,
      savedAt,
      resetHint,
      error: errMsg,
      requestedMode: job.requestedMode,
      conversationUrl: job.conversationUrl || null,
      prompt: job.prompt,
      bundleName: job.bundleName || null,
      bundleText: job.bundleText ?? null,
      bundleSummary: job.bundleSummary || null,
      bundleBytes: job.bundleBytes,
      outputTarget: job.outputTarget || null,
      timeoutSeconds: Math.round(job.timeoutMs / 1000),
    };
    fs.writeFileSync(payloadPath, JSON.stringify(payload, null, 2), "utf8");

    const indexRecord = {
      ts: savedAt,
      jobId: job.id,
      requestedMode: job.requestedMode,
      resetHint,
      conversationUrl: job.conversationUrl || null,
      promptChars: job.promptChars,
      promptPreview: job.prompt.slice(0, 120).replace(/\s+/g, " ").trim(),
      bundleBytes: job.bundleBytes,
      bundleSummary: job.bundleSummary || null,
      outputTarget: job.outputTarget || null,
      payloadPath,
      error: errMsg,
    };
    fs.appendFileSync(QUOTA_PENDING_INDEX_PATH, `${JSON.stringify(indexRecord)}\n`, "utf8");
    return { payloadPath, resetHint };
  } catch {
    return null;
  }
}

function extractBasePhase(phase: string): string {
  const idx = phase.indexOf("[");
  return (idx >= 0 ? phase.slice(0, idx) : phase).trim() || "unknown";
}

function transitionJobPhase(job: JobRecord, nextPhase: string, now = Date.now()): void {
  const nextBase = extractBasePhase(nextPhase);
  if (job.currentPhaseBase && job.currentPhaseStartedAt !== undefined) {
    if (job.currentPhaseBase !== nextBase) {
      const delta = Math.max(0, now - job.currentPhaseStartedAt);
      job.phaseTimings[job.currentPhaseBase] = (job.phaseTimings[job.currentPhaseBase] || 0) + delta;
      job.currentPhaseBase = nextBase;
      job.currentPhaseStartedAt = now;
    }
  } else {
    job.currentPhaseBase = nextBase;
    job.currentPhaseStartedAt = now;
  }
  job.phase = nextPhase;
}

// 仅统计运行期各阶段耗时（对齐 elapsedSeconds），调用后清空指针确保严格幂等
function finalizePhaseTimings(job: JobRecord, endTs: number): Record<string, number> {
  if (
    job.currentPhaseBase &&
    job.currentPhaseStartedAt !== undefined &&
    job.currentPhaseBase !== "completed" &&
    job.currentPhaseBase !== "failed" &&
    job.currentPhaseBase !== "cancelled"
  ) {
    const delta = Math.max(0, endTs - job.currentPhaseStartedAt);
    job.phaseTimings[job.currentPhaseBase] = (job.phaseTimings[job.currentPhaseBase] || 0) + delta;
  }
  job.currentPhaseBase = undefined;
  job.currentPhaseStartedAt = undefined;
  return { ...job.phaseTimings };
}

function isNearCompletionPhase(phase: string | undefined): boolean {
  if (!phase) return false;
  if (
    phase.startsWith("settling") ||
    phase.startsWith("extracting_markdown") ||
    phase.startsWith("materializing")
  ) {
    return true;
  }
  if (phase.startsWith("generating") && /\bstop=0\b/.test(phase)) {
    return true;
  }
  return false;
}

function recordJobMetricsOnce(job: JobRecord): void {
  if (job.metricsLogged) return;
  job.metricsLogged = true;
  const endTs = job.finishedAt || Date.now();
  const phaseTimingsMs = finalizePhaseTimings(job, endTs);
  const elapsedSeconds = job.startedAt ? Math.max(0, Math.round((endTs - job.startedAt) / 1000)) : 0;
  const totalSeconds = Math.max(0, Math.round((endTs - job.createdAt) / 1000));
  appendMetricsRecord({
    ts: new Date(endTs).toISOString(),
    version: BRIDGE_VERSION,
    jobId: job.id,
    status: job.status,
    requestedMode: job.requestedMode,
    activeMode: job.activeMode || null,
    phase: job.phase || null,
    ...(job.prepDiag ? { prepDiag: job.prepDiag } : {}),
    elapsedSeconds,
    totalSeconds,
    phaseTimingsMs,
    promptChars: job.promptChars,
    bundleBytes: job.bundleBytes,
    rawResponseChars: job.rawResponseChars,
    responseChars: job.markdown ? job.markdown.length : 0,
    savedFilesCount: job.savedFilesCount,
    savedBytes: job.savedBytes,
    error: job.error || null,
    conversationUrl: job.conversationUrl || null,
  });
}

function waitForJob(job: JobRecord, waitSeconds: number, abortSignal?: AbortSignal): Promise<void> {
  if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
    return Promise.resolve();
  }
  const baseWaitSec = Math.max(1, waitSeconds);
  return new Promise((resolve) => {
    let settled = false;
    let graceTimer: NodeJS.Timeout | null = null;
    const cleanupAndResolve = () => {
      if (settled) return;
      settled = true;
      clearTimeout(primaryTimer);
      if (graceTimer) clearTimeout(graceTimer);
      abortSignal?.removeEventListener("abort", cleanupAndResolve);
      const idx = job.waiters.indexOf(cleanupAndResolve);
      if (idx >= 0) job.waiters.splice(idx, 1);
      resolve();
    };
    if (abortSignal) {
      if (abortSignal.aborted) {
        resolve();
        return;
      }
      abortSignal.addEventListener("abort", cleanupAndResolve, { once: true });
    }
    const primaryTimer = setTimeout(() => {
      if (settled) return;
      // 仅对 >=30s 的常规长等待启用收尾宽限；<=170s 统一封顶 170s 远离 180s Antigravity MCP 硬超时
      if (baseWaitSec >= 30 && job.status === "running" && isNearCompletionPhase(job.phase)) {
        const freshCfg = loadConfig();
        const configuredGrace = Math.max(0, Math.min(freshCfg.finishingGraceSeconds ?? 15, 25));
        const maxAllowedGrace =
          baseWaitSec <= 170
            ? Math.max(0, 170 - baseWaitSec)
            : Math.max(0, MAX_WAIT_SECONDS - baseWaitSec);
        const graceSec = Math.min(configuredGrace, maxAllowedGrace);
        if (graceSec > 0) {
          graceTimer = setTimeout(cleanupAndResolve, graceSec * 1000);
          return;
        }
      }
      cleanupAndResolve();
    }, baseWaitSec * 1000);
    job.waiters.push(cleanupAndResolve);
  });
}

function serializeJob(job: JobRecord) {
  const now = Date.now();
  const endTs = job.finishedAt || now;
  const progressStaleSeconds =
    job.status === "running" && job.lastProgressAt
      ? Math.max(0, Math.floor((now - job.lastProgressAt) / 1000))
      : 0;
  const phaseElapsedSeconds =
    job.status === "running" && job.currentPhaseStartedAt
      ? Math.max(0, Math.floor((now - job.currentPhaseStartedAt) / 1000))
      : 0;
  return {
    jobId: job.id,
    status: job.status,
    requestedMode: job.requestedMode,
    activeMode: job.activeMode,
    phase: job.phase,
    elapsedSeconds: job.startedAt ? Math.floor((endTs - job.startedAt) / 1000) : 0,
    phaseElapsedSeconds,
    progressStaleSeconds,
    bundleSummary: job.bundleSummary,
    savedSummary: job.savedSummary,
    markdown: job.markdown,
    conversationUrl: job.conversationUrl,
    error: job.error,
  };
}

async function waitForExtensionReady(maxWaitMs = 5000): Promise<boolean> {
  if (extSocket && extSocket.readyState === WebSocket.OPEN) return true;
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    if (extSocket && extSocket.readyState === WebSocket.OPEN) return true;
  }
  return false;
}

async function dispatchToExtension(
  job: JobRecord
): Promise<{ markdown: string; conversationUrl?: string; activeMode?: string }> {
  const ready = await waitForExtensionReady(5000);
  if (!ready || !extSocket || extSocket.readyState !== WebSocket.OPEN) {
    throw new Error("EXTENSION_OFFLINE: Chrome 扩展未连接到本地 Hub");
  }
  if (job.status !== "running") {
    throw new Error("CANCELLED_BY_USER");
  }

  return new Promise((resolve, reject) => {
    if (!extSocket || extSocket.readyState !== WebSocket.OPEN) {
      reject(new Error("EXTENSION_OFFLINE: Chrome 扩展未连接到本地 Hub"));
      return;
    }

    const hubTimeoutMs = job.timeoutMs + 20_000;
    const timer = setTimeout(() => {
      pendingWsTasks.delete(job.id);
      reject(
        new Error(`WEB_TIMEOUT: Gemini 网页端响应超时（超过 ${Math.round(job.timeoutMs / 1000)} 秒）`)
      );
    }, hubTimeoutMs);

    pendingWsTasks.set(job.id, { resolve, reject, timer });

    const freshCfg = loadConfig();
    extSocket.send(
      JSON.stringify({
        type: "RUN_TASK",
        jobId: job.id,
        prompt: job.prompt,
        bundleName: job.bundleName,
        bundleText: job.bundleText,
        conversationUrl: job.conversationUrl,
        mode: job.requestedMode,
        selectors: loadSelectors(),
        timeoutMs: job.timeoutMs,
        stallTimeoutMs: freshCfg.streamStallTimeoutMs,
      })
    );
  });
}

function requestExtensionCancel(jobId: string): Promise<CancelAck> {
  return new Promise((resolve) => {
    if (!extSocket || extSocket.readyState !== WebSocket.OPEN) {
      resolve({ stopClicked: false, note: "EXTENSION_OFFLINE" });
      return;
    }

    const timer = setTimeout(() => {
      pendingCancelAcks.delete(jobId);
      resolve({ stopClicked: false, note: "CANCEL_ACK_TIMEOUT" });
    }, 8000);

    pendingCancelAcks.set(jobId, { resolve, timer });

    extSocket.send(
      JSON.stringify({
        type: "CANCEL_TASK",
        jobId,
        selectors: loadSelectors(),
      })
    );
  });
}

async function cancelRunningJob(job: JobRecord): Promise<CancelAck> {
  job.status = "cancelled";
  job.phase = "cancelled";
  job.error = "CANCELLED_BY_USER";
  job.finishedAt = Date.now();
  releaseJobPayloadMemory(job);
  recordJobMetricsOnce(job);
  notifyWaiters(job);

  // 先等扩展点击网页停止按钮并清理页面状态，再释放队列锁
  const ack = await requestExtensionCancel(job.id);

  const pending = pendingWsTasks.get(job.id);
  if (pending) {
    clearTimeout(pending.timer);
    pendingWsTasks.delete(job.id);
    pending.reject(new Error("CANCELLED_BY_USER"));
  }
  return ack;
}

async function handleCancelRequest(body: CancelRequest) {
  const cancelledJobIds: string[] = [];
  const skippedNotes: string[] = [];
  let stopClicked = false;
  let extensionNote: string | undefined;

  // 1. 若要求清空队列，先排空排队任务，避免正在运行的任务释放后立刻被下一个任务顶上
  if (body.clearQueue) {
    while (queue.length > 0) {
      const queuedId = queue.shift()!;
      const qJob = jobs.get(queuedId);
      if (qJob && qJob.status === "queued") {
        qJob.status = "cancelled";
        qJob.phase = "cancelled";
        qJob.error = "CANCELLED_BY_USER";
        qJob.finishedAt = Date.now();
        releaseJobPayloadMemory(qJob);
        recordJobMetricsOnce(qJob);
        notifyWaiters(qJob);
        cancelledJobIds.push(queuedId);
      }
    }
  }

  // 2. 取消指定 jobId，或默认取消当前运行中的任务
  const targetId = body.jobId || currentRunningJobId || undefined;
  if (targetId) {
    const job = jobs.get(targetId);
    if (!job) {
      skippedNotes.push(`未找到任务 ${targetId}`);
    } else if (job.status === "queued") {
      const idx = queue.indexOf(targetId);
      if (idx >= 0) queue.splice(idx, 1);
      job.status = "cancelled";
      job.phase = "cancelled";
      job.error = "CANCELLED_BY_USER";
      job.finishedAt = Date.now();
      releaseJobPayloadMemory(job);
      recordJobMetricsOnce(job);
      notifyWaiters(job);
      cancelledJobIds.push(targetId);
    } else if (job.status === "running") {
      const ack = await cancelRunningJob(job);
      cancelledJobIds.push(targetId);
      stopClicked = ack.stopClicked;
      extensionNote = ack.note;
    } else if (!cancelledJobIds.includes(targetId)) {
      skippedNotes.push(`任务 ${targetId} 已处于终态（${job.status}）`);
    }
  } else if (cancelledJobIds.length === 0) {
    skippedNotes.push("当前没有正在运行或排队的任务");
  }

  return {
    ok: true,
    cancelledJobIds,
    stopClicked,
    extensionNote,
    remainingQueueLength: queue.length,
    notes: skippedNotes,
  };
}

async function processQueue(): Promise<void> {
  if (processingQueue) return;
  processingQueue = true;

  try {
    while (queue.length > 0) {
      const jobId = queue.shift()!;
      const job = jobs.get(jobId);
      if (!job || job.status !== "queued") continue;

      currentRunningJobId = job.id;
      job.status = "running";
      job.startedAt = Date.now();
      job.lastProgressAt = job.startedAt;
      transitionJobPhase(job, "dispatching", job.startedAt);
      job.updatedAt = job.startedAt;

      const freshCfg = loadConfig();
      const elapsed = Date.now() - lastWebFinishAt;
      if (elapsed < freshCfg.minIntervalMs) {
        await new Promise((r) => setTimeout(r, freshCfg.minIntervalMs - elapsed));
      }

      // 冷却期间可能已被用户取消
      if (job.status !== "running") {
        currentRunningJobId = null;
        continue;
      }

      try {
        const res = await dispatchToExtension(job);
        lastWebFinishAt = Date.now();
        if (job.status === "running") {
          job.rawResponseChars = res.markdown.length;
          let effectiveTarget = job.outputTarget;
          if (!effectiveTarget && res.markdown.trim().length > 0) {
            const postCfg = loadConfig();
            const threshold = postCfg.autoSaveRawThresholdChars;
            if (typeof threshold === "number" && threshold >= 0 && res.markdown.length > threshold) {
              effectiveTarget = {
                kind: "raw_file",
                filePath: buildAutoRawResponsePath(RESPONSES_DIR, job.id),
              };
            }
          }
          if (effectiveTarget) {
            transitionJobPhase(job, "materializing");
            const mat = materializeOutput(res.markdown, effectiveTarget);
            job.markdown = mat.compactMarkdown;
            job.savedSummary = mat.savedSummary;
            job.savedFilesCount = mat.savedFiles.length;
            job.savedBytes = mat.totalSavedBytes;
          } else {
            job.markdown = res.markdown;
          }
          job.conversationUrl = res.conversationUrl || job.conversationUrl;
          job.activeMode = res.activeMode || job.activeMode;
          const doneTs = Date.now();
          job.phase = "completed";
          job.status = "completed";
          job.finishedAt = doneTs;
          recordJobMetricsOnce(job);
        }
      } catch (err) {
        lastWebFinishAt = Date.now();
        if (job.status === "running") {
          const failTs = Date.now();
          job.phase = "failed";
          job.status = "failed";
          let errMsg = err instanceof Error ? err.message : String(err);
          if (errMsg.startsWith("MODEL_QUOTA_EXHAUSTED")) {
            const saved = saveQuotaPendingJob(job, errMsg);
            if (saved) {
              errMsg += `\n已记录待恢复任务至：${saved.payloadPath}${saved.resetHint ? `（限额重置参考：${saved.resetHint}）` : ""}`;
            }
          }
          const partialMd = err instanceof ExtensionTaskError ? err.partialMarkdown : undefined;
          if (partialMd && partialMd.trim().length >= 200) {
            job.rawResponseChars = partialMd.length;
            try {
              const savedPartial = materializePartialOutput(partialMd, job.id, job.outputTarget, BRIDGE_DIR);
              if (savedPartial) {
                errMsg += `\n已保留停滞前已生成的半截内容（${savedPartial.lines} 行，${(savedPartial.bytes / 1024).toFixed(1)}KB）至：${savedPartial.path}`;
              }
            } catch {
              // 忽略半截落盘异常，保留原始错误
            }
          }
          job.error = errMsg;
          job.finishedAt = failTs;
          recordJobMetricsOnce(job);
        }
      } finally {
        releaseJobPayloadMemory(job);
        if (currentRunningJobId === job.id) {
          currentRunningJobId = null;
        }
        notifyWaiters(job);
      }
    }
  } finally {
    currentRunningJobId = null;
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

function bindExtensionIdToWhitelist(extId: string): string[] {
  const freshCfg = loadConfig();
  if (!freshCfg.allowedExtensionIds.includes(extId)) {
    freshCfg.allowedExtensionIds = [...freshCfg.allowedExtensionIds, extId];
    saveConfig(freshCfg);
  }
  return freshCfg.allowedExtensionIds;
}

const server = http.createServer(async (req, res) => {
  lastHttpActivityAt = Date.now();
  const url = new URL(req.url || "/", `http://127.0.0.1:${config.port}`);

  if (req.method === "GET" && url.pathname === "/health") {
    const freshCfg = loadConfig();
    sendJson(res, 200, {
      ok: true,
      version: BRIDGE_VERSION,
      pid: process.pid,
      port: config.port,
      startedAt: new Date(hubStartedAt).toISOString(),
      extensionConnected: Boolean(extSocket && extSocket.readyState === WebSocket.OPEN),
      connectedExtensionId,
      extensionVersion: connectedExtensionVersion,
      allowedExtensionIdsCount: freshCfg.allowedExtensionIds.length,
      currentRunningJobId,
      queueLength: queue.length,
      defaultTaskTimeoutSeconds: Math.round(freshCfg.taskTimeoutMs / 1000),
      streamStallTimeoutSeconds: Math.round(freshCfg.streamStallTimeoutMs / 1000),
      finishingGraceSeconds: Math.max(0, Math.min(freshCfg.finishingGraceSeconds ?? 15, 25)),
      autoSaveRawThresholdChars: freshCfg.autoSaveRawThresholdChars,
      idleShutdownSeconds: Math.round((freshCfg.idleShutdownMs || 0) / 1000),
    });
    return;
  }

  if (!isValidBearer(req)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  if (req.method === "POST" && url.pathname === "/shutdown") {
    try {
      const body = await readJsonBody<{ force?: boolean }>(req);
      if (!body.force && (currentRunningJobId || queue.length > 0)) {
        sendJson(res, 409, {
          ok: false,
          error: "HUB_BUSY",
          currentRunningJobId,
          queueLength: queue.length,
        });
        return;
      }
      sendJson(res, 200, { ok: true, shuttingDown: true, version: BRIDGE_VERSION });
      setTimeout(() => {
        try {
          extSocket?.close(1001, "Hub shutting down");
          server.close(() => process.exit(0));
        } finally {
          setTimeout(() => process.exit(0), 500).unref();
        }
      }, 50);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/jobs/cancel") {
    try {
      const body = await readJsonBody<CancelRequest>(req);
      const result = await handleCancelRequest(body);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/jobs") {
    try {
      const body = await readJsonBody<JobRequest>(req);
      if (!body.prompt || !body.prompt.trim()) {
        sendJson(res, 400, { error: "prompt 不能为空" });
        return;
      }

      const freshCfg = loadConfig();
      const timeoutSec = body.timeoutSeconds
        ? Math.min(Math.max(body.timeoutSeconds, 60), 1800)
        : Math.round(freshCfg.taskTimeoutMs / 1000);

      const job: JobRecord = {
        id: crypto.randomUUID(),
        status: "queued",
        requestedMode: body.mode || "current",
        phase: "queued",
        phaseTimings: {},
        prompt: body.prompt,
        promptChars: body.prompt.length,
        bundleName: body.bundleName,
        bundleText: body.bundleText,
        bundleSummary: body.bundleSummary,
        bundleBytes:
          typeof body.bundleBytes === "number"
            ? body.bundleBytes
            : body.bundleText
              ? Buffer.byteLength(body.bundleText, "utf8")
              : 0,
        outputTarget: body.outputTarget,
        savedFilesCount: 0,
        savedBytes: 0,
        rawResponseChars: 0,
        conversationUrl: body.conversationUrl,
        timeoutMs: timeoutSec * 1000,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        waiters: [],
      };

      jobs.set(job.id, job);
      queue.push(job.id);
      void processQueue();

      if (jobs.size > 200) {
        for (const [oldId, oldJob] of jobs) {
          if (
            oldJob.status === "completed" ||
            oldJob.status === "failed" ||
            oldJob.status === "cancelled"
          ) {
            jobs.delete(oldId);
            if (jobs.size <= 150) break;
          }
        }
      }

      const ac = new AbortController();
      const onClientClose = () => {
        if (!res.writableEnded) ac.abort();
      };
      res.on("close", onClientClose);
      try {
        await waitForJob(
          job,
          Math.min(Math.max(body.waitSeconds ?? DEFAULT_WAIT_SECONDS, 5), MAX_WAIT_SECONDS),
          ac.signal
        );
      } finally {
        res.off("close", onClientClose);
      }
      if (!res.writableEnded) {
        sendJson(res, 200, serializeJob(job));
      }
    } catch (err) {
      if (!res.writableEnded) {
        sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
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
    const waitSec = Number(url.searchParams.get("wait") || String(DEFAULT_WAIT_SECONDS));
    const ac = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.on("close", onClientClose);
    try {
      await waitForJob(job, Math.min(Math.max(waitSec, 1), MAX_WAIT_SECONDS), ac.signal);
    } finally {
      res.off("close", onClientClose);
    }
    if (!res.writableEnded) {
      sendJson(res, 200, serializeJob(job));
    }
    return;
  }

  sendJson(res, 404, { error: "Not found" });
});

server.requestTimeout = 0;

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

wss.on("connection", (ws, req) => {
  if (extSocket && extSocket.readyState === WebSocket.OPEN) {
    extSocket.close(1000, "Replaced by new extension connection");
  }
  extSocket = ws;
  const currentExtId = extractExtensionId(req.headers.origin);
  connectedExtensionId = currentExtId;
  const wsUrl = new URL(req.url || "/", `http://127.0.0.1:${config.port}`);
  connectedExtensionVersion = wsUrl.searchParams.get("extVersion") || "legacy";

  ws.on("message", (raw: RawData) => {
    try {
      const msg = JSON.parse(raw.toString("utf8")) as {
        type: string;
        jobId?: string;
        phase?: string;
        activeMode?: string;
        markdown?: string;
        partialMarkdown?: string;
        conversationUrl?: string;
        error?: string;
        stopClicked?: boolean;
        note?: string;
      };

      if (msg.type === "ping") {
        ws.send(JSON.stringify({ type: "pong" }));
        return;
      }

      if (msg.type === "BIND_EXTENSION_ID") {
        if (!currentExtId) {
          ws.send(JSON.stringify({ type: "BIND_EXTENSION_ACK", ok: false, error: "UNKNOWN_EXTENSION_ID" }));
          return;
        }
        const allowedExtensionIds = bindExtensionIdToWhitelist(currentExtId);
        ws.send(JSON.stringify({ type: "BIND_EXTENSION_ACK", ok: true, extensionId: currentExtId, allowedExtensionIds }));
        return;
      }

      if (msg.type === "CANCEL_ACK" && msg.jobId) {
        const pendingAck = pendingCancelAcks.get(msg.jobId);
        if (pendingAck) {
          clearTimeout(pendingAck.timer);
          pendingCancelAcks.delete(msg.jobId);
          pendingAck.resolve({
            stopClicked: Boolean(msg.stopClicked),
            note: msg.note,
          });
        }
        return;
      }

      if (msg.type === "TASK_PROGRESS" && msg.jobId) {
        const job = jobs.get(msg.jobId);
        if (job && job.status === "running") {
          const now = Date.now();
          if (msg.phase) {
            if (msg.phase.startsWith("preparing_tab[") && msg.phase.endsWith("]")) {
              job.prepDiag = msg.phase.slice("preparing_tab[".length, -1);
            }
            transitionJobPhase(job, msg.phase, now);
          }
          if (msg.activeMode) job.activeMode = msg.activeMode;
          job.lastProgressAt = now;
          job.updatedAt = now;
        }
        return;
      }

      if (msg.type === "TASK_RESULT" && msg.jobId) {
        const pending = pendingWsTasks.get(msg.jobId);
        if (!pending) return;
        clearTimeout(pending.timer);
        pendingWsTasks.delete(msg.jobId);
        if (msg.error) {
          pending.reject(new ExtensionTaskError(msg.error, msg.partialMarkdown));
        } else {
          pending.resolve({
            markdown: msg.markdown || "",
            conversationUrl: msg.conversationUrl,
            activeMode: msg.activeMode,
          });
        }
      }
    } catch {
      // 忽略异常帧
    }
  });

  ws.on("close", () => {
    if (extSocket === ws) {
      extSocket = null;
      connectedExtensionId = null;
      connectedExtensionVersion = null;
    }
    for (const [jobId, pending] of pendingWsTasks) {
      clearTimeout(pending.timer);
      pending.reject(new Error("EXTENSION_DISCONNECTED: 任务执行期间扩展连接中断"));
      pendingWsTasks.delete(jobId);
    }
    for (const [jobId, pendingAck] of pendingCancelAcks) {
      clearTimeout(pendingAck.timer);
      pendingAck.resolve({ stopClicked: false, note: "EXTENSION_DISCONNECTED" });
      pendingCancelAcks.delete(jobId);
    }
  });
});

// 可选空闲自动退出守护（idleShutdownMs > 0 时生效）
setInterval(() => {
  const freshCfg = loadConfig();
  if (!freshCfg.idleShutdownMs || freshCfg.idleShutdownMs <= 0) return;
  if (currentRunningJobId || queue.length > 0) return;
  if (Date.now() - lastHttpActivityAt >= freshCfg.idleShutdownMs) {
    console.error("[gemini-bridge-hub] idle timeout reached, shutting down");
    extSocket?.close(1001, "Idle shutdown");
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  }
}, 60_000).unref();

server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    process.exit(0);
  }
  console.error("[gemini-bridge-hub] fatal:", err);
  process.exit(1);
});

server.listen(config.port, "127.0.0.1", () => {
  console.error(`[gemini-bridge-hub] v${BRIDGE_VERSION} listening on http://127.0.0.1:${config.port}`);
});
