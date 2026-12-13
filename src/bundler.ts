import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  ".idea",
  ".vscode",
  ".cache",
  ".turbo",
  "coverage",
]);

const SENSITIVE_NAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /(^|[-_.])(secret|credential|id_rsa|id_ed25519)/i,
  /^auth\.json$/i,
];

const SECRET_VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/AIza[0-9A-Za-z\-_]{35}/g, "[REDACTED_GOOGLE_API_KEY]"],
  [/sk-(?:proj-|ant-)?[A-Za-z0-9\-_]{20,}/g, "[REDACTED_API_KEY]"],
  [/(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}/g, "[REDACTED_GITHUB_TOKEN]"],
  [/github_pat_[A-Za-z0-9_]{22,}/g, "[REDACTED_GITHUB_PAT]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED_AWS_ACCESS_KEY]"],
  [/\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g, "[REDACTED_SLACK_TOKEN]"],
  [/Bearer\s+eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/g, "Bearer [REDACTED_JWT]"],
  [
    /((?:postgres|postgresql|mysql|mongodb|mongodb\+srv|redis|rediss):\/\/[^:\s/]+:)[^@\s]+(@)/gi,
    "$1[REDACTED_DB_PASS]$2",
  ],
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    "[REDACTED_PRIVATE_KEY]",
  ],
];

export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function isSensitiveFile(fileName: string): boolean {
  return SENSITIVE_NAME_PATTERNS.some((re) => re.test(fileName));
}

function isBinaryFileHead(filePath: string): boolean {
  const sampleSize = 4096;
  const buf = Buffer.allocUnsafe(sampleSize);
  const fd = fs.openSync(filePath, "r");
  try {
    const bytesRead = fs.readSync(fd, buf, 0, sampleSize, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

export interface BundleResult {
  bundleText: string;
  includedFiles: string[];
  skippedFiles: string[];
  truncated: boolean;
  totalBytes: number;
}

export function bundlePaths(inputPaths: string[], maxBytes = 512 * 1024): BundleResult {
  const includedFiles: string[] = [];
  const skippedFiles: string[] = [];
  const chunks: string[] = [];
  let totalBytes = 0;
  let truncated = false;

  const walk = (targetPath: string, baseDir: string) => {
    if (maxBytes - totalBytes < 128) {
      truncated = true;
      return;
    }
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) {
      skippedFiles.push(`${targetPath} (not found)`);
      return;
    }

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(resolved);
    } catch {
      skippedFiles.push(`${targetPath} (stat failed)`);
      return;
    }

    if (stat.isSymbolicLink()) {
      skippedFiles.push(`${resolved} (symlink)`);
      return;
    }

    if (stat.isDirectory()) {
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(resolved, entry.name), baseDir);
        if (maxBytes - totalBytes < 128) return;
      }
      return;
    }

    if (!stat.isFile()) return;
    const name = path.basename(resolved);
    if (isSensitiveFile(name)) {
      skippedFiles.push(`${resolved} (sensitive)`);
      return;
    }

    const rel = path.relative(baseDir, resolved) || name;

    // 读取前先校验文件体积，防止超大日志/数据文件触发 OOM
    if (stat.size > maxBytes) {
      truncated = true;
      skippedFiles.push(`${rel} (too large: ${stat.size}B > ${maxBytes}B)`);
      return;
    }

    const remainingBytes = maxBytes - totalBytes;
    const wrapperOverhead = Buffer.byteLength(`## File: ${rel}\n\n\`\`\`\n\n\`\`\`\n\n`, "utf8") + 32;
    if (stat.size + wrapperOverhead > remainingBytes) {
      truncated = true;
      skippedFiles.push(`${rel} (size cap reached)`);
      return;
    }

    if (isBinaryFileHead(resolved)) {
      skippedFiles.push(`${resolved} (binary)`);
      return;
    }

    const rawText = fs.readFileSync(resolved, "utf8");
    const ext = path.extname(name).replace(/^\./, "");
    const safeContent = redactSecrets(rawText);
    const block = `## File: ${rel}\n\n\`\`\`${ext}\n${safeContent}\n\`\`\`\n\n`;
    const blockBytes = Buffer.byteLength(block, "utf8");

    if (totalBytes + blockBytes > maxBytes) {
      truncated = true;
      skippedFiles.push(`${rel} (size cap reached)`);
      return;
    }

    chunks.push(block);
    totalBytes += blockBytes;
    includedFiles.push(rel);
  };

  for (const p of inputPaths) {
    const resolved = path.resolve(p);
    let baseDir = path.dirname(resolved);
    try {
      if (fs.existsSync(resolved) && fs.lstatSync(resolved).isDirectory()) {
        baseDir = resolved;
      }
    } catch {
      // 交由 walk 统一记录跳过原因
    }
    walk(resolved, baseDir);
  }

  return {
    bundleText: chunks.join(""),
    includedFiles,
    skippedFiles,
    truncated,
    totalBytes,
  };
}

export interface GitDiffResult {
  diff: string;
  truncated: boolean;
  originalBytes: number;
  includedBytes: number;
}

export function collectGitDiff(
  repoPath: string,
  diffRange?: string,
  maxBytes = 512 * 1024
): GitDiffResult {
  const cwd = path.resolve(repoPath);
  const args = diffRange ? ["diff", diffRange] : ["diff", "HEAD"];
  const raw = execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const redacted = redactSecrets(raw);
  const originalBytes = Buffer.byteLength(redacted, "utf8");

  if (originalBytes <= maxBytes) {
    return {
      diff: redacted,
      truncated: false,
      originalBytes,
      includedBytes: originalBytes,
    };
  }

  const notice = `\n\n... [Git Diff 已按 ${Math.round(maxBytes / 1024)}KB 上限截断，原始大小 ${Math.round(originalBytes / 1024)}KB；建议缩小 diff_range 分批审查] ...\n`;
  const budget = Math.max(1024, maxBytes - Buffer.byteLength(notice, "utf8"));
  const rawBuf = Buffer.from(redacted, "utf8");
  let cutPos = Math.min(budget, rawBuf.length);
  // 优先回退到最后一个换行符边界，保证 UTF-8 字符与 Diff 行结构完整
  const lastNewline = rawBuf.lastIndexOf(0x0a, cutPos - 1);
  if (lastNewline > 0) {
    cutPos = lastNewline;
  } else {
    // 无换行符时避开 UTF-8 多字节续字节（0x80..0xBF）
    while (cutPos > 0 && (rawBuf[cutPos] & 0xc0) === 0x80) {
      cutPos--;
    }
  }
  const sliced = rawBuf.subarray(0, cutPos).toString("utf8");
  const diff = sliced + notice;

  return {
    diff,
    truncated: true,
    originalBytes,
    includedBytes: Buffer.byteLength(diff, "utf8"),
  };
}
