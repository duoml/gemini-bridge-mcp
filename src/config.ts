import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BRIDGE_VERSION = "0.6.3";
export const BRIDGE_DIR = path.join(os.homedir(), ".gemini-bridge");
export const RESPONSES_DIR = path.join(BRIDGE_DIR, "responses");
export const QUOTA_PENDING_DIR = path.join(BRIDGE_DIR, "quota-pending");
export const QUOTA_PENDING_INDEX_PATH = path.join(BRIDGE_DIR, "quota-pending.jsonl");
export const CONFIG_PATH = path.join(BRIDGE_DIR, "config.json");
export const AUTH_PATH = path.join(BRIDGE_DIR, "auth.json");
export const SELECTORS_PATH = path.join(BRIDGE_DIR, "selectors.json");
export const METRICS_PATH = path.join(BRIDGE_DIR, "metrics.jsonl");
export const MCP_LOG_PATH = path.join(BRIDGE_DIR, "mcp-stdio.log");

export type ModelMode = "current" | "thinking" | "pro" | "fast";

export interface BridgeConfig {
  port: number;
  allowedExtensionIds: string[];
  minIntervalMs: number;
  taskTimeoutMs: number;
  streamStallTimeoutMs: number;
  idleShutdownMs: number;
  finishingGraceSeconds: number;
  autoSaveRawThresholdChars: number;
}

export interface SelectorsConfig {
  textbox: string[];
  sendButton: string[];
  stopButton: string[];
  userQuery: string[];
  responseContainer: string[];
  copyButton: string[];
  fileInput: string[];
  attachmentChip: string[];
  modelPickerButton: string[];
  modelOption: string[];
  newChatButton: string[];
  thinkingIndicator: string[];
  modelKeywords: Record<Exclude<ModelMode, "current">, string[]>;
  modelSubmenuKeywords: Record<Exclude<ModelMode, "current">, string[]>;
  modelFallbackKeywords: Record<Exclude<ModelMode, "current">, string[]>;
  modelRequiredKeywords: Record<Exclude<ModelMode, "current">, string[]>;
}

const DEFAULT_CONFIG: BridgeConfig = {
  port: 19222,
  allowedExtensionIds: [],
  minIntervalMs: 3000,
  taskTimeoutMs: 900_000, // 默认允许单次深度思考最长等待 15 分钟
  streamStallTimeoutMs: 120_000, // 正文开始流式输出后连续停滞超过 120 秒自动中止并报错
  idleShutdownMs: 0, // 0 表示不自动空闲退出；可设为正毫秒数（如 1800000）启用空闲自退
  finishingGraceSeconds: 15, // wait_seconds 到点但处于收尾阶段（如 extracting_markdown）时的额外宽限秒数
  autoSaveRawThresholdChars: 10_000, // 未传落盘参数时超过该字符数自动落盘并仅返回回执；0 强制全量落盘，-1 关闭
};

export const DEFAULT_SELECTORS: SelectorsConfig = {
  textbox: [
    "rich-textarea div.ql-editor[contenteditable='true']",
    "div.ql-editor[contenteditable='true']",
    "div[role='textbox'][contenteditable='true']",
  ],
  sendButton: [
    "button[aria-label*='Send']",
    "button[aria-label*='发送']",
    "button.send-button:not(.stop)",
  ],
  stopButton: [
    "button[aria-label*='Stop']",
    "button[aria-label*='停止']",
    "button[aria-label*='中断']",
    "button.stop-button",
    "button.send-button.stop",
    "button.submit.stop",
  ],
  userQuery: [
    "user-query",
    ".user-query-container",
    "[data-test-id='user-query']",
  ],
  responseContainer: [
    "model-response",
    "message-content.model-response-text",
  ],
  copyButton: [
    "message-actions copy-button button",
    "model-response-actions copy-button button",
    "copy-button[data-test-id='copy-button'] button",
    "button[data-test-id='copy-button']",
    "copy-button button",
    "button[aria-label*='Copy response']",
    "button[aria-label*='复制回答']",
    "button[aria-label*='复制内容']",
    "button[aria-label*='Copy']",
    "button[aria-label*='复制']",
  ],
  fileInput: ["input[type='file']"],
  attachmentChip: [
    "uploader-file-preview",
    "file-preview",
    "[data-test-id='file-preview']",
    ".file-preview-chip",
    "[class*='file-preview']",
    "[class*='attachment-preview']",
    "[class*='upload-preview']",
    "button[aria-label*='Remove file']",
    "button[aria-label*='移除文件']",
    "button[aria-label*='删除文件']",
  ],
  modelPickerButton: [
    "button[data-test-id='bard-mode-menu-button']",
    "bard-mode-switcher button",
    "button.input-area-switch",
    "button[aria-haspopup='menu'][aria-label*='mode']",
    "button[aria-haspopup='menu'][aria-label*='模型']",
    "button[aria-haspopup='menu'][aria-label*='模式']",
  ],
  modelOption: [
    "button[data-test-id^='bard-mode-option']",
    "button.bard-mode-list-button",
    "[role='menuitemradio']",
    "[role='menuitem']",
    ".mat-mdc-menu-item",
    ".mat-mdc-menu-content button",
    "[role='option']",
    "[role='radio']",
  ],
  newChatButton: [
    "a[data-test-id='new-chat-button']",
    "button[data-test-id='new-chat-button']",
    "[data-test-id='new-chat-button'] a",
    "[data-test-id='new-chat-button'] button",
    "[data-test-id='expanded-new-chat-button']",
    "[data-test-id='new-chat-button']",
    "button[aria-label*='New chat']",
    "a[aria-label*='New chat']",
    "button[aria-label*='发起新对话']",
    "a[aria-label*='发起新对话']",
    "button[aria-label*='新对话']",
    "a[aria-label*='新对话']",
    "button[aria-label*='发起新聊天']",
    "a[aria-label*='发起新聊天']",
    "button[aria-label*='新聊天']",
    "a[aria-label*='新聊天']",
    "button[aria-label*='新建对话']",
    "a[aria-label*='新建对话']",
    "side-nav-action-button a[href='/app']",
  ],
  thinkingIndicator: [],
  modelKeywords: {
    thinking: ["Thinking", "深度思考", "推理", "Neon 高", "高思考"],
    pro: ["Pro", "专业", "Neon 中"],
    fast: ["Fast", "Flash", "快速", "极速", "Neon 低"],
  },
  modelSubmenuKeywords: {
    thinking: ["高", "High", "深度", "Deep", "Max", "最大"],
    pro: ["中", "Medium", "Balanced", "均衡", "标准", "Pro"],
    fast: ["低", "Low", "快速", "极速", "Fast", "最小", "Minimal", "关闭", "Off"],
  },
  modelFallbackKeywords: {
    thinking: ["更深入的分析", "4 Neon", "Neon"],
    pro: ["更深入的分析", "4 Neon", "代码和复杂工作", "4 Carbon"],
    fast: ["日常帮助", "4 Hydrogen", "快速"],
  },
  modelRequiredKeywords: {
    thinking: ["Neon"],
    pro: [],
    fast: [],
  },
};

export function ensureBridgeDir(): void {
  fs.mkdirSync(BRIDGE_DIR, { recursive: true });
}

export function appendMetricsRecord(record: Record<string, unknown>): void {
  try {
    ensureBridgeDir();
    fs.appendFileSync(METRICS_PATH, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    // 指标写入失败不影响主流程
  }
}

export function appendMcpLog(message: string): void {
  try {
    ensureBridgeDir();
    const line = `[${new Date().toISOString()}] ${message}\n`;
    fs.appendFileSync(MCP_LOG_PATH, line, "utf8");
  } catch {
    // 日志写入失败不影响主流程
  }
}

export function loadConfig(): BridgeConfig {
  ensureBridgeDir();
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2), "utf8");
    return {
      ...DEFAULT_CONFIG,
      port: Number(process.env.GEMINI_BRIDGE_PORT || DEFAULT_CONFIG.port),
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Partial<BridgeConfig>;
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      port: Number(process.env.GEMINI_BRIDGE_PORT || raw.port || DEFAULT_CONFIG.port),
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(nextConfig: BridgeConfig): void {
  ensureBridgeDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(nextConfig, null, 2), "utf8");
}

export function getOrCreateToken(): string {
  ensureBridgeDir();
  if (fs.existsSync(AUTH_PATH)) {
    try {
      const data = JSON.parse(fs.readFileSync(AUTH_PATH, "utf8")) as { token?: string };
      if (data.token && data.token.length >= 32) return data.token;
    } catch {
      // 文件损坏时重新生成
    }
  }
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(AUTH_PATH, JSON.stringify({ token }, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  return token;
}

function mergeUnique(userList: string[] | undefined, defaultList: string[]): string[] {
  if (!Array.isArray(userList) || userList.length === 0) {
    return [...defaultList];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of [...userList, ...defaultList]) {
    if (typeof item !== "string" || !item.trim()) continue;
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function loadSelectors(): SelectorsConfig {
  ensureBridgeDir();
  if (!fs.existsSync(SELECTORS_PATH)) {
    fs.writeFileSync(SELECTORS_PATH, JSON.stringify(DEFAULT_SELECTORS, null, 2), "utf8");
    return {
      ...DEFAULT_SELECTORS,
      modelKeywords: { ...DEFAULT_SELECTORS.modelKeywords },
      modelSubmenuKeywords: { ...DEFAULT_SELECTORS.modelSubmenuKeywords },
      modelFallbackKeywords: { ...DEFAULT_SELECTORS.modelFallbackKeywords },
      modelRequiredKeywords: { ...DEFAULT_SELECTORS.modelRequiredKeywords },
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(SELECTORS_PATH, "utf8")) as Partial<SelectorsConfig>;
    return {
      ...DEFAULT_SELECTORS,
      ...raw,
      textbox: mergeUnique(raw.textbox, DEFAULT_SELECTORS.textbox),
      sendButton: mergeUnique(raw.sendButton, DEFAULT_SELECTORS.sendButton),
      stopButton: mergeUnique(raw.stopButton, DEFAULT_SELECTORS.stopButton),
      userQuery: mergeUnique(raw.userQuery, DEFAULT_SELECTORS.userQuery),
      responseContainer: mergeUnique(raw.responseContainer, DEFAULT_SELECTORS.responseContainer),
      copyButton: mergeUnique(raw.copyButton, DEFAULT_SELECTORS.copyButton),
      fileInput: mergeUnique(raw.fileInput, DEFAULT_SELECTORS.fileInput),
      attachmentChip: mergeUnique(raw.attachmentChip, DEFAULT_SELECTORS.attachmentChip),
      modelPickerButton: mergeUnique(raw.modelPickerButton, DEFAULT_SELECTORS.modelPickerButton),
      modelOption: mergeUnique(raw.modelOption, DEFAULT_SELECTORS.modelOption),
      newChatButton: mergeUnique(raw.newChatButton, DEFAULT_SELECTORS.newChatButton),
      thinkingIndicator: mergeUnique(raw.thinkingIndicator, DEFAULT_SELECTORS.thinkingIndicator),
      modelKeywords: {
        thinking: mergeUnique(raw.modelKeywords?.thinking, DEFAULT_SELECTORS.modelKeywords.thinking),
        pro: mergeUnique(raw.modelKeywords?.pro, DEFAULT_SELECTORS.modelKeywords.pro),
        fast: mergeUnique(raw.modelKeywords?.fast, DEFAULT_SELECTORS.modelKeywords.fast),
      },
      modelSubmenuKeywords: {
        thinking: mergeUnique(
          raw.modelSubmenuKeywords?.thinking,
          DEFAULT_SELECTORS.modelSubmenuKeywords.thinking
        ),
        pro: mergeUnique(raw.modelSubmenuKeywords?.pro, DEFAULT_SELECTORS.modelSubmenuKeywords.pro),
        fast: mergeUnique(
          raw.modelSubmenuKeywords?.fast,
          DEFAULT_SELECTORS.modelSubmenuKeywords.fast
        ),
      },
      modelFallbackKeywords: {
        thinking: mergeUnique(
          raw.modelFallbackKeywords?.thinking,
          DEFAULT_SELECTORS.modelFallbackKeywords.thinking
        ),
        pro: mergeUnique(raw.modelFallbackKeywords?.pro, DEFAULT_SELECTORS.modelFallbackKeywords.pro),
        fast: mergeUnique(raw.modelFallbackKeywords?.fast, DEFAULT_SELECTORS.modelFallbackKeywords.fast),
      },
      modelRequiredKeywords: {
        thinking: mergeUnique(
          raw.modelRequiredKeywords?.thinking,
          DEFAULT_SELECTORS.modelRequiredKeywords.thinking
        ),
        pro: mergeUnique(raw.modelRequiredKeywords?.pro, DEFAULT_SELECTORS.modelRequiredKeywords.pro),
        fast: mergeUnique(raw.modelRequiredKeywords?.fast, DEFAULT_SELECTORS.modelRequiredKeywords.fast),
      },
    };
  } catch {
    return {
      ...DEFAULT_SELECTORS,
      modelKeywords: { ...DEFAULT_SELECTORS.modelKeywords },
      modelSubmenuKeywords: { ...DEFAULT_SELECTORS.modelSubmenuKeywords },
      modelFallbackKeywords: { ...DEFAULT_SELECTORS.modelFallbackKeywords },
      modelRequiredKeywords: { ...DEFAULT_SELECTORS.modelRequiredKeywords },
    };
  }
}
