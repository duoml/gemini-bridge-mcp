import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BRIDGE_DIR = path.join(os.homedir(), ".gemini-bridge");
export const CONFIG_PATH = path.join(BRIDGE_DIR, "config.json");
export const AUTH_PATH = path.join(BRIDGE_DIR, "auth.json");
export const SELECTORS_PATH = path.join(BRIDGE_DIR, "selectors.json");

export interface BridgeConfig {
  port: number;
  allowedExtensionIds: string[];
  minIntervalMs: number;
  apiKey?: string;
  defaultApiModel: string;
}

export interface SelectorsConfig {
  textbox: string[];
  sendButton: string[];
  stopButton: string[];
  responseContainer: string[];
  copyButton: string[];
  fileInput: string[];
}

const DEFAULT_CONFIG: BridgeConfig = {
  port: 19222,
  allowedExtensionIds: [],
  minIntervalMs: 3000,
  defaultApiModel: "gemini-2.5-pro",
};

// 按常见语义属性与 Gemini 网页结构提供多组回退选择器；若网页改版，直接改 ~/.gemini-bridge/selectors.json
export const DEFAULT_SELECTORS: SelectorsConfig = {
  textbox: [
    "rich-textarea div.ql-editor[contenteditable='true']",
    "div.ql-editor[contenteditable='true']",
    "div[role='textbox'][contenteditable='true']",
  ],
  sendButton: [
    "button[aria-label*='Send']",
    "button[aria-label*='发送']",
    "button.send-button",
  ],
  stopButton: [
    "button[aria-label*='Stop']",
    "button[aria-label*='停止']",
    "button.stop-button",
  ],
  responseContainer: [
    "model-response message-content",
    "message-content.model-response-text",
    "model-response",
  ],
  copyButton: [
    "button[aria-label*='Copy']",
    "button[aria-label*='复制']",
    "copy-button button",
  ],
  fileInput: ["input[type='file']"],
};

export function ensureBridgeDir(): void {
  fs.mkdirSync(BRIDGE_DIR, { recursive: true });
}

export function loadConfig(): BridgeConfig {
  ensureBridgeDir();
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2), "utf8");
    return { ...DEFAULT_CONFIG };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Partial<BridgeConfig>;
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      port: Number(process.env.GEMINI_BRIDGE_PORT || raw.port || DEFAULT_CONFIG.port),
      apiKey: process.env.GEMINI_API_KEY || raw.apiKey,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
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

export function loadSelectors(): SelectorsConfig {
  ensureBridgeDir();
  if (!fs.existsSync(SELECTORS_PATH)) {
    fs.writeFileSync(SELECTORS_PATH, JSON.stringify(DEFAULT_SELECTORS, null, 2), "utf8");
    return { ...DEFAULT_SELECTORS };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(SELECTORS_PATH, "utf8")) as Partial<SelectorsConfig>;
    return { ...DEFAULT_SELECTORS, ...raw };
  } catch {
    return { ...DEFAULT_SELECTORS };
  }
}
