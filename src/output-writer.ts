import fs from "node:fs";
import path from "node:path";

export type OutputTarget =
  | { kind: "file"; filePath: string }
  | { kind: "raw_file"; filePath: string }
  | { kind: "dir"; dirPath: string };

export interface SavedFileInfo {
  path: string;
  relPath: string;
  bytes: number;
  lines: number;
  action: "created" | "overwritten";
}

export interface MaterializeResult {
  savedFiles: SavedFileInfo[];
  skippedNotes: string[];
  savedSummary: string;
  compactMarkdown: string;
  totalSavedBytes: number;
}

const SENSITIVE_BASENAME_RE = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
  /(^|[-_.])(secret|credential|id_rsa|id_ed25519)/i,
  /^auth\.json$/i,
];

const FILE_HEADER_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*|`)?===\s*FILE:\s*(.+?)\s*===(?:\*\*|`)?\s*$/;
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})([^\r\n]*)$/;

interface ParsedFenceBlock {
  lang: string;
  content: string;
  startLine: number;
  endLine: number;
  closed: boolean;
}

function isSensitiveTargetPath(resolvedPath: string): boolean {
  const parts = resolvedPath.split(path.sep);
  if (parts.some((p) => p.toLowerCase() === ".git")) return true;
  const base = path.basename(resolvedPath);
  return SENSITIVE_BASENAME_RE.some((re) => re.test(base));
}

function validateFileWriteTarget(resolvedPath: string, normalizedContent: string): MaterializeResult | null {
  if (isSensitiveTargetPath(resolvedPath)) {
    return {
      savedFiles: [],
      skippedNotes: [`拒绝写入敏感路径：${resolvedPath}`],
      savedSummary: `[saved: 0 files (blocked sensitive path)]`,
      compactMarkdown: `DIRECT_WRITE_BLOCKED: 拒绝写入敏感路径 ${resolvedPath}\n\n${normalizedContent}`,
      totalSavedBytes: 0,
    };
  }
  try {
    if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isDirectory()) {
      const reason = `目标路径是已存在的目录，请提供文件路径（当前值：${resolvedPath}）`;
      return {
        savedFiles: [],
        skippedNotes: [reason],
        savedSummary: `[saved: 0 files (target_is_directory)]`,
        compactMarkdown: `INVALID_TARGET: ${reason}`,
        totalSavedBytes: 0,
      };
    }
  } catch {
    // 路径探测异常时交由实际写入阶段处理
  }
  return null;
}

function countLines(text: string): number {
  if (!text) return 0;
  return text.split("\n").length;
}

function ensureTrailingNewline(content: string): string {
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized) return "";
  return normalized.endsWith("\n") ? normalized : `${normalized}\n`;
}

function parseAllFenceBlocks(lines: string[]): ParsedFenceBlock[] {
  const blocks: ParsedFenceBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const openMatch = lines[i].match(FENCE_OPEN_RE);
    if (!openMatch) {
      i++;
      continue;
    }
    const fenceStr = openMatch[1];
    const fenceChar = fenceStr[0];
    const fenceLen = fenceStr.length;
    const lang = (openMatch[2] || "").trim();
    const startLine = i;
    const bodyLines: string[] = [];
    let closed = false;
    i++;

    const closeRe = new RegExp(`^\\s*${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
    while (i < lines.length) {
      if (closeRe.test(lines[i])) {
        closed = true;
        break;
      }
      bodyLines.push(lines[i]);
      i++;
    }
    const endLine = closed ? i : lines.length - 1;
    blocks.push({
      lang,
      content: bodyLines.join("\n"),
      startLine,
      endLine,
      closed,
    });
    i++;
  }
  return blocks;
}

function collectProseOutsideRanges(lines: string[], excludedRanges: Array<[number, number]>, maxChars = 4000): string {
  const excluded = new Set<number>();
  for (const [s, e] of excludedRanges) {
    for (let idx = s; idx <= e; idx++) excluded.add(idx);
  }
  const prose = lines
    .filter((_, idx) => !excluded.has(idx))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!prose) return "";
  if (prose.length <= maxChars) return prose;
  return `${prose.slice(0, maxChars)}\n... [notes truncated at ${maxChars} chars]`;
}

function writeTargetFile(resolvedPath: string, relPath: string, rawContent: string): SavedFileInfo {
  const content = ensureTrailingNewline(rawContent);
  const existed = fs.existsSync(resolvedPath);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  fs.writeFileSync(resolvedPath, content, "utf8");
  return {
    path: resolvedPath,
    relPath,
    bytes: Buffer.byteLength(content, "utf8"),
    lines: countLines(content.replace(/\n$/, "")),
    action: existed ? "overwritten" : "created",
  };
}

function getNormalizedPathSegments(p: string): string[] {
  return path
    .resolve(p)
    .replace(/\\/g, "/")
    .split("/")
    .filter((seg) => seg.length > 0 && !/^[a-zA-Z]:$/.test(seg));
}

export function stripDuplicatedDirPrefix(
  rootDir: string,
  cleanRel: string
): { rel: string; strippedPrefix?: string } {
  const rootSegs = getNormalizedPathSegments(rootDir);
  const relSegs = cleanRel.split("/").filter((s) => s.length > 0);
  const caseInsensitive = process.platform === "win32";
  const eq = (a: string, b: string) => (caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b);

  // 仅自动剥离 >=2 级的尾部重复前缀（如 rootDir 结尾是 src/game 且 cleanRel 开头是 src/game/foo.cpp），
  // 避免误伤合法的 1 级同名子目录（如 foo/foo.cpp）。
  const maxOverlap = Math.min(rootSegs.length, relSegs.length - 1, 4);
  for (let len = maxOverlap; len >= 2; len--) {
    let matched = true;
    for (let idx = 0; idx < len; idx++) {
      if (!eq(rootSegs[rootSegs.length - len + idx], relSegs[idx])) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return {
        rel: relSegs.slice(len).join("/"),
        strippedPrefix: relSegs.slice(0, len).join("/"),
      };
    }
  }
  return { rel: cleanRel };
}

export function buildDirectOutputInstruction(target: OutputTarget): string {
  if (target.kind === "raw_file") {
    return "";
  }
  if (target.kind === "file") {
    const ext = path.extname(target.filePath).replace(/^\./, "");
    const baseName = path.basename(target.filePath);
    return [
      "",
      "[Direct-to-Disk Single-File Output Protocol]",
      `Output the complete, ready-to-compile content of \`${baseName}\` inside ONE fenced code block (\`\`\`${ext} ... \`\`\`).`,
      "- Output the entire file without placeholders (never write `// ... existing code ...` or ellipses).",
      "- Keep any brief implementation notes or edge-case caveats concise and OUTSIDE the code block.",
      "- Do not wrap the code block inside another code block.",
    ].join("\n");
  }

  const tailSegs = getNormalizedPathSegments(target.dirPath).slice(-2);
  const tailHint = tailSegs.length > 0 ? tailSegs.join("/") : path.basename(path.resolve(target.dirPath));

  return [
    "",
    "[Direct-to-Disk Multi-File Output Protocol]",
    "Output each complete file using an exact header line immediately followed by a fenced code block:",
    "=== FILE: relative/path/to/file.ext ===",
    "```<lang>",
    "<complete file content>",
    "```",
    `- Every path MUST be relative to the target root directory (no leading slash, no \`..\`). Target root ends with \`${tailHint}\` — do NOT repeat this directory prefix inside \`=== FILE: ... ===\`.`,
    "- Output complete, ready-to-compile file contents—never use `// ... existing code ...` placeholders.",
    "- Keep any brief summary, build notes, or edge-case caveats concise and OUTSIDE the file blocks.",
  ].join("\n");
}

export function buildMarkdownOutline(markdown: string, maxHeadings = 20, maxChars = 800): string {
  const normalized = (markdown || "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const fenceBlocks = parseAllFenceBlocks(lines);
  const inFence = new Set<number>();
  for (const b of fenceBlocks) {
    for (let idx = b.startLine; idx <= b.endLine; idx++) inFence.add(idx);
  }

  const headings: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (inFence.has(i)) continue;
    const m = lines[i].match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/);
    if (!m) continue;
    const hashes = m[1];
    const cleanTitle = m[2].replace(/\s+/g, " ").trim();
    if (!cleanTitle) continue;
    const title = cleanTitle.length > 60 ? `${cleanTitle.slice(0, 59)}…` : cleanTitle;
    headings.push(`L${i + 1} ${hashes} ${title}`);
  }

  if (headings.length === 0) return "";

  const sep = " | ";
  const kept: string[] = [];
  let usedChars = 0;
  for (let i = 0; i < headings.length && kept.length < maxHeadings; i++) {
    const item = headings[i];
    const addLen = (kept.length > 0 ? sep.length : 0) + item.length;
    if (kept.length > 0 && usedChars + addLen > maxChars) break;
    kept.push(item);
    usedChars += addLen;
  }

  const omitted = headings.length - kept.length;
  return omitted > 0 ? `${kept.join(sep)}${sep}...(+${omitted} more)` : kept.join(sep);
}

export function buildAutoRawResponsePath(responsesDir: string, jobId: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const shortId = (jobId || "job").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8) || "job";
  return path.join(responsesDir, `${ts}-${shortId}.md`);
}

export function materializePartialOutput(
  partialMarkdown: string,
  jobId: string,
  target?: OutputTarget,
  bridgeDir = ""
): { path: string; bytes: number; lines: number } | null {
  const normalized = (partialMarkdown || "").replace(/\r\n/g, "\n").trim();
  if (!normalized) return null;

  let candidatePath: string;
  if (target?.kind === "file" || target?.kind === "raw_file") {
    const resolved = path.resolve(target.filePath);
    if (isSensitiveTargetPath(resolved)) return null;
    candidatePath = `${resolved}.partial.md`;
  } else if (target?.kind === "dir") {
    const rootDir = path.resolve(target.dirPath);
    candidatePath = path.join(rootDir, `.gemini-partial-${jobId.slice(0, 8)}.md`);
  } else if (bridgeDir) {
    candidatePath = path.join(bridgeDir, `partial-${jobId.slice(0, 8)}.md`);
  } else {
    return null;
  }

  if (isSensitiveTargetPath(path.resolve(candidatePath))) return null;
  const info = writeTargetFile(path.resolve(candidatePath), path.basename(candidatePath), normalized);
  return { path: info.path, bytes: info.bytes, lines: info.lines };
}

export function materializeOutput(markdown: string, target: OutputTarget): MaterializeResult {
  const normalized = (markdown || "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const savedFiles: SavedFileInfo[] = [];
  const skippedNotes: string[] = [];

  if (target.kind === "raw_file") {
    const resolved = path.resolve(target.filePath);
    const blocked = validateFileWriteTarget(resolved, normalized);
    if (blocked) return blocked;

    if (!normalized.trim()) {
      const reason = "网页端返回空回复，已跳过写入目标文件";
      return {
        savedFiles: [],
        skippedNotes: [reason],
        savedSummary: `[saved: 0 files (empty_response)]`,
        compactMarkdown: `WARNING: ${reason}`,
        totalSavedBytes: 0,
      };
    }

    const info = writeTargetFile(resolved, path.basename(resolved), normalized);
    savedFiles.push(info);
    const kb = (info.bytes / 1024).toFixed(1);
    const savedSummary = `[saved: 1 raw file -> ${info.path} (${info.lines} lines, ${kb}KB, ${info.action})]`;
    const outline = buildMarkdownOutline(normalized);
    const bodyParts = [
      `已由 MCP 将完整 Markdown 原文直接落盘（未全量回传主会话）：`,
      `- \`${info.path}\`（${info.lines} 行，${kb}KB，${info.action}）`,
      ...(outline ? [`标题大纲：${outline}`] : []),
    ];

    return {
      savedFiles,
      skippedNotes,
      savedSummary,
      compactMarkdown: bodyParts.join("\n"),
      totalSavedBytes: info.bytes,
    };
  }

  if (target.kind === "file") {
    const resolved = path.resolve(target.filePath);
    const blocked = validateFileWriteTarget(resolved, normalized);
    if (blocked) return blocked;

    const blocks = parseAllFenceBlocks(lines);
    const closedBlocks = blocks.filter((b) => b.closed && b.content.trim().length > 0);
    const unclosedBlocks = blocks.filter((b) => !b.closed);

    if (closedBlocks.length === 0) {
      const reason =
        unclosedBlocks.length > 0
          ? "检测到未闭合的代码块（网页端输出可能被截断），为防止损坏目标文件已跳过写入"
          : "未在回复中检测到可写入的代码块，已返回原始回复";
      return {
        savedFiles: [],
        skippedNotes: [reason],
        savedSummary: `[saved: 0 files (${unclosedBlocks.length > 0 ? "unclosed_code_block" : "no_code_block"})]`,
        compactMarkdown: `WARNING: ${reason}\n\n${normalized}`,
        totalSavedBytes: 0,
      };
    }

    // 选择体积最大的完整代码块作为目标文件内容
    let chosen = closedBlocks[0];
    for (const b of closedBlocks) {
      if (b.content.length > chosen.content.length) chosen = b;
    }

    if (unclosedBlocks.length > 0) {
      skippedNotes.push(`另有 ${unclosedBlocks.length} 个未闭合代码块已忽略`);
    }

    const info = writeTargetFile(resolved, path.basename(resolved), chosen.content);
    savedFiles.push(info);

    const prose = collectProseOutsideRanges(lines, [[chosen.startLine, chosen.endLine]]);
    const kb = (info.bytes / 1024).toFixed(1);
    const savedSummary = `[saved: 1 file -> ${info.path} (${info.lines} lines, ${kb}KB, ${info.action})]`;
    const bodyParts = [
      `已由 MCP 直接写入目标文件（未占用主会话输出 Token）：`,
      `- \`${info.path}\`（${info.lines} 行，${kb}KB，${info.action}）`,
      ...(skippedNotes.length > 0 ? [`说明：${skippedNotes.join("；")}`] : []),
      ...(prose ? ["", "### Gemini 补充说明", prose] : []),
    ];

    return {
      savedFiles,
      skippedNotes,
      savedSummary,
      compactMarkdown: bodyParts.join("\n"),
      totalSavedBytes: info.bytes,
    };
  }

  // Multi-file mode (target.kind === "dir")
  const rootDir = path.resolve(target.dirPath);
  const excludedRanges: Array<[number, number]> = [];
  const infoNotes: string[] = [];
  let partialTruncated = false;
  let i = 0;

  while (i < lines.length) {
    const hdrMatch = lines[i].match(FILE_HEADER_RE);
    if (!hdrMatch) {
      i++;
      continue;
    }

    const headerLine = i;
    const rawRelPath = hdrMatch[1].trim().replace(/^["'`]|["'`]$/g, "").trim();

    // 允许 header 与代码块之间最多隔 2 行空行
    let j = i + 1;
    while (j < lines.length && j <= i + 3 && lines[j].trim() === "") {
      j++;
    }
    const openMatch = j < lines.length ? lines[j].match(FENCE_OPEN_RE) : null;
    if (!openMatch) {
      skippedNotes.push(`${rawRelPath}: 文件头后未紧跟代码块，已跳过`);
      i++;
      continue;
    }

    const fenceStr = openMatch[1];
    const fenceChar = fenceStr[0];
    const fenceLen = fenceStr.length;
    const closeRe = new RegExp(`^\\s*${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
    const bodyLines: string[] = [];
    let closed = false;
    let k = j + 1;

    while (k < lines.length) {
      if (closeRe.test(lines[k])) {
        closed = true;
        break;
      }
      bodyLines.push(lines[k]);
      k++;
    }

    if (!closed) {
      partialTruncated = true;
      skippedNotes.push(`${rawRelPath}: 代码块未闭合（输出可能被截断），为防损坏文件已跳过写入`);
      break;
    }

    // 路径安全校验：必须严格落在 rootDir 内部且不能是敏感路径
    const normalizedRel = rawRelPath.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    const rawSegs = normalizedRel.split("/").filter((s) => s.length > 0);
    if (
      !normalizedRel ||
      path.isAbsolute(normalizedRel) ||
      /^[a-zA-Z]:/.test(normalizedRel) ||
      rawSegs.includes("..")
    ) {
      skippedNotes.push(`${rawRelPath}: 非法绝对路径或包含越界段 ".."` + "，已阻止写入");
      i = k + 1;
      continue;
    }

    const dedup = stripDuplicatedDirPrefix(rootDir, normalizedRel);
    const cleanRel = dedup.rel;
    if (dedup.strippedPrefix) {
      infoNotes.push(
        `${rawRelPath}: 自动剥离与 save_dir 重复的前缀 "${dedup.strippedPrefix}/" -> "${cleanRel}"`
      );
    }

    const resolvedTarget = path.resolve(rootDir, cleanRel);
    const relFromRoot = path.relative(rootDir, resolvedTarget);
    if (!relFromRoot || relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
      skippedNotes.push(`${rawRelPath}: 越界路径（逃逸 save_dir），已阻止写入`);
      i = k + 1;
      continue;
    }

    if (isSensitiveTargetPath(resolvedTarget)) {
      skippedNotes.push(`${rawRelPath}: 敏感文件路径，已阻止写入`);
      i = k + 1;
      continue;
    }

    const info = writeTargetFile(resolvedTarget, relFromRoot.replace(/\\/g, "/"), bodyLines.join("\n"));
    savedFiles.push(info);
    excludedRanges.push([headerLine, k]);
    i = k + 1;
  }

  if (savedFiles.length === 0) {
    const note =
      skippedNotes.length > 0
        ? skippedNotes.join("；")
        : "未检测到符合 `=== FILE: ... ===` 协议的完整代码块，已返回原始回复";
    return {
      savedFiles: [],
      skippedNotes,
      savedSummary: `[saved: 0 files (fallback_raw)]`,
      compactMarkdown: `WARNING: ${note}\n\n${normalized}`,
      totalSavedBytes: 0,
    };
  }

  const totalSavedBytes = savedFiles.reduce((acc, f) => acc + f.bytes, 0);
  const prose = collectProseOutsideRanges(lines, excludedRanges);
  const summaryFlags: string[] = [];
  if (skippedNotes.length > 0) summaryFlags.push(`skipped: ${skippedNotes.length}`);
  if (infoNotes.length > 0) summaryFlags.push(`deduped: ${infoNotes.length}`);
  if (partialTruncated) summaryFlags.push("partial_truncated");
  const savedSummary = `[saved: ${savedFiles.length} files (${(totalSavedBytes / 1024).toFixed(1)}KB) -> ${rootDir}${summaryFlags.length > 0 ? `, ${summaryFlags.join(", ")}` : ""}]`;

  const bodyParts = [
    ...(partialTruncated
      ? [
          `PARTIAL_WRITE_TRUNCATED: 检测到未闭合代码块（网页端输出可能被截断），仅写入前 ${savedFiles.length} 个完整文件，请补全剩余文件。`,
          "",
        ]
      : []),
    `已由 MCP 直接写入 ${savedFiles.length} 个文件至 \`${rootDir}\`（共 ${(totalSavedBytes / 1024).toFixed(1)}KB，未占用主会话输出 Token）：`,
    ...savedFiles.map(
      (f) => `- \`${f.relPath}\`（${f.lines} 行，${(f.bytes / 1024).toFixed(1)}KB，${f.action}）`
    ),
    ...(infoNotes.length > 0 ? ["", `路径规范化：${infoNotes.join("；")}`] : []),
    ...(skippedNotes.length > 0 ? ["", `跳过/警告：${skippedNotes.join("；")}`] : []),
    ...(prose ? ["", "### Gemini 补充说明", prose] : []),
  ];

  return {
    savedFiles,
    skippedNotes,
    savedSummary,
    compactMarkdown: bodyParts.join("\n"),
    totalSavedBytes,
  };
}
