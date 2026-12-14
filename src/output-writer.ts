import fs from "node:fs";
import path from "node:path";

export type OutputTarget =
  | { kind: "file"; filePath: string }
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

export function buildDirectOutputInstruction(target: OutputTarget): string {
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

  return [
    "",
    "[Direct-to-Disk Multi-File Output Protocol]",
    "Output each complete file using an exact header line immediately followed by a fenced code block:",
    "=== FILE: relative/path/to/file.ext ===",
    "```<lang>",
    "<complete file content>",
    "```",
    "- Every path MUST be relative to the target root directory (no leading slash, no `..`).",
    "- Output complete, ready-to-compile file contents—never use `// ... existing code ...` placeholders.",
    "- Keep any brief summary, build notes, or edge-case caveats concise and OUTSIDE the file blocks.",
  ].join("\n");
}

export function materializeOutput(markdown: string, target: OutputTarget): MaterializeResult {
  const normalized = (markdown || "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const savedFiles: SavedFileInfo[] = [];
  const skippedNotes: string[] = [];

  if (target.kind === "file") {
    const resolved = path.resolve(target.filePath);
    if (isSensitiveTargetPath(resolved)) {
      return {
        savedFiles: [],
        skippedNotes: [`拒绝写入敏感路径：${resolved}`],
        savedSummary: `[saved: 0 files (blocked sensitive path)]`,
        compactMarkdown: `DIRECT_WRITE_BLOCKED: 拒绝写入敏感路径 ${resolved}\n\n${normalized}`,
        totalSavedBytes: 0,
      };
    }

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
      skippedNotes.push(`${rawRelPath}: 代码块未闭合（输出可能被截断），为防损坏文件已跳过写入`);
      break;
    }

    // 路径安全校验：必须严格落在 rootDir 内部且不能是敏感路径
    const cleanRel = rawRelPath.replace(/\\/g, "/");
    if (!cleanRel || path.isAbsolute(cleanRel) || /^[a-zA-Z]:/.test(cleanRel)) {
      skippedNotes.push(`${rawRelPath}: 非法绝对路径，已阻止写入`);
      i = k + 1;
      continue;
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
  const savedSummary = `[saved: ${savedFiles.length} files (${(totalSavedBytes / 1024).toFixed(1)}KB) -> ${rootDir}${skippedNotes.length > 0 ? `, skipped: ${skippedNotes.length}` : ""}]`;

  const bodyParts = [
    `已由 MCP 直接写入 ${savedFiles.length} 个文件至 \`${rootDir}\`（共 ${(totalSavedBytes / 1024).toFixed(1)}KB，未占用主会话输出 Token）：`,
    ...savedFiles.map(
      (f) => `- \`${f.relPath}\`（${f.lines} 行，${(f.bytes / 1024).toFixed(1)}KB，${f.action}）`
    ),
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
