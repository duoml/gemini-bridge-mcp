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
]);

const SENSITIVE_NAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /(^|[-_.])(secret|credential|id_rsa|id_ed25519)/i,
  /^auth\.json$/i,
];

const SECRET_VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/AIza[0-9A-Za-z\-_]{35}/g, "[REDACTED_GOOGLE_API_KEY]"],
  [/sk-[A-Za-z0-9\-_]{20,}/g, "[REDACTED_API_KEY]"],
  [/ghp_[A-Za-z0-9]{36}/g, "[REDACTED_GITHUB_TOKEN]"],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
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

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export interface BundleResult {
  bundleText: string;
  includedFiles: string[];
  skippedFiles: string[];
  truncated: boolean;
}

export function bundlePaths(inputPaths: string[], maxBytes = 512 * 1024): BundleResult {
  const includedFiles: string[] = [];
  const skippedFiles: string[] = [];
  const chunks: string[] = [];
  let totalBytes = 0;
  let truncated = false;

  const walk = (targetPath: string, baseDir: string) => {
    if (truncated) return;
    const resolved = path.resolve(targetPath);
    if (!fs.existsSync(resolved)) {
      skippedFiles.push(`${targetPath} (not found)`);
      return;
    }

    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      for (const entry of entries) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(resolved, entry.name), baseDir);
      }
      return;
    }

    if (!stat.isFile()) return;
    const name = path.basename(resolved);
    if (isSensitiveFile(name)) {
      skippedFiles.push(`${resolved} (sensitive)`);
      return;
    }

    const buf = fs.readFileSync(resolved);
    if (isBinaryBuffer(buf)) {
      skippedFiles.push(`${resolved} (binary)`);
      return;
    }

    const rel = path.relative(baseDir, resolved) || name;
    const ext = path.extname(name).replace(/^\./, "");
    const safeContent = redactSecrets(buf.toString("utf8"));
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
    const baseDir = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()
      ? resolved
      : path.dirname(resolved);
    walk(resolved, baseDir);
  }

  return {
    bundleText: chunks.join(""),
    includedFiles,
    skippedFiles,
    truncated,
  };
}

export function collectGitDiff(repoPath: string, diffRange?: string): string {
  const cwd = path.resolve(repoPath);
  const args = diffRange ? ["diff", diffRange] : ["diff", "HEAD"];
  const raw = execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  return redactSecrets(raw);
}
