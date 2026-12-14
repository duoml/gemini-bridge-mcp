let currentTask = null;

function plainSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function wakeDueSleepWaiters(task, now = Date.now(), forceAll = false) {
  if (!task || !Array.isArray(task.sleepWaiters) || task.sleepWaiters.length === 0) return;
  const remaining = [];
  for (const waiter of task.sleepWaiters) {
    if (forceAll || task.aborted || now >= waiter.wakeAt) {
      waiter.wake();
    } else {
      remaining.push(waiter);
    }
  }
  task.sleepWaiters = remaining;
}

function cancellableSleep(ms, task) {
  if (task?.aborted) return Promise.resolve();
  const delayMs = Math.max(0, ms);
  return new Promise((resolve) => {
    let settled = false;
    const wakeAt = Date.now() + delayMs;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (task) {
        const aIdx = task.abortWaiters.indexOf(finish);
        if (aIdx >= 0) task.abortWaiters.splice(aIdx, 1);
        const sIdx = task.sleepWaiters.indexOf(sleepEntry);
        if (sIdx >= 0) task.sleepWaiters.splice(sIdx, 1);
      }
      resolve();
    };
    const sleepEntry = { wakeAt, wake: finish };
    const timer = setTimeout(finish, delayMs);
    if (task) {
      task.abortWaiters.push(finish);
      task.sleepWaiters.push(sleepEntry);
    }
  });
}

function assertNotAborted(task) {
  if (task?.aborted) {
    throw new Error("CANCELLED_BY_USER");
  }
}

function abortTask(task) {
  if (!task || task.aborted) return;
  task.aborted = true;
  while (task.abortWaiters.length > 0) {
    const fn = task.abortWaiters.shift();
    fn?.();
  }
  task.sleepWaiters = [];
}

function queryFirst(selectors, root = document) {
  for (const sel of selectors || []) {
    try {
      const el = root.querySelector(sel);
      if (el) return el;
    } catch {
      // 忽略无效选择器
    }
  }
  return null;
}

function queryFirstGroup(selectors, root = document) {
  for (const sel of selectors || []) {
    try {
      const list = root.querySelectorAll(sel);
      if (list.length > 0) return Array.from(list);
    } catch {
      // 忽略无效选择器
    }
  }
  return [];
}

function queryAll(selectors, root = document) {
  const seen = new Set();
  const out = [];
  for (const sel of selectors || []) {
    try {
      for (const el of root.querySelectorAll(sel)) {
        if (!seen.has(el)) {
          seen.add(el);
          out.push(el);
        }
      }
    } catch {
      // 忽略无效选择器
    }
  }
  return out;
}

function isVisible(el) {
  if (!el || !el.isConnected) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
}

function isDisabled(el) {
  if (!el) return true;
  if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") return true;
  const cls = typeof el.className === "string" ? el.className : "";
  if (/\b(mat-mdc-button-disabled|mdc-button--disabled|disabled)\b/.test(cls)) return true;
  try {
    const style = getComputedStyle(el);
    if (style.pointerEvents === "none") return true;
  } catch {
    // 忽略样式读取异常
  }
  return false;
}

function normalizeText(text) {
  return (text || "").replace(/\s+/g, " ").trim();
}

function matchesKeywords(text, keywords) {
  const lower = normalizeText(text).toLowerCase();
  if (!lower) return false;
  return (keywords || []).some((kw) => {
    const k = String(kw || "").trim().toLowerCase();
    return k.length > 0 && lower.includes(k);
  });
}

function reportProgress(jobId, phase, activeMode) {
  chrome.runtime
    .sendMessage({ type: "TASK_PROGRESS", jobId, phase, activeMode })
    .catch(() => {});
}

function findVisibleStopButton(selectors) {
  const candidates = queryAll(selectors?.stopButton || []);
  return candidates.find((el) => isVisible(el) && !isDisabled(el)) || null;
}

function clickVisibleStopButton(selectors) {
  const btn = findVisibleStopButton(selectors);
  if (btn && btn instanceof HTMLElement) {
    btn.click();
    return true;
  }
  return false;
}

async function waitForTextbox(selectors, task, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    assertNotAborted(task);
    const el = queryFirst(selectors.textbox);
    if (el && isVisible(el)) return el;
    await cancellableSleep(300, task);
  }
  throw new Error(
    "SELECTOR_MISS_TEXTBOX: 未找到 Gemini 输入框（可能未登录或网页 DOM 改版，请检查 ~/.gemini-bridge/selectors.json）"
  );
}

function findVisiblePickerButton(selectors) {
  const candidates = queryAll(selectors.modelPickerButton);
  return candidates.find((el) => isVisible(el)) || null;
}

function collectVisibleMenuOptions(selectors) {
  const containers = Array.from(
    document.querySelectorAll("div.cdk-overlay-container, .mat-mdc-menu-panel, [role='menu'], [role='listbox'], [popover]")
  ).filter((el) => el.isConnected);

  const inContainers = [];
  const seen = new Set();
  for (const container of containers) {
    for (const el of queryAll(selectors.modelOption, container)) {
      if (!seen.has(el) && isVisible(el)) {
        seen.add(el);
        inContainers.push(el);
      }
    }
    if (inContainers.length === 0) {
      for (const el of container.querySelectorAll(
        "button, [role='menuitem'], [role='menuitemradio'], [role='option'], [role='radio']"
      )) {
        if (!seen.has(el) && isVisible(el) && normalizeText(el.innerText || el.getAttribute("aria-label") || "")) {
          seen.add(el);
          inContainers.push(el);
        }
      }
    }
  }
  if (inContainers.length > 0) return inContainers;

  return queryAll(selectors.modelOption).filter((el) => isVisible(el));
}

function getOptionPrimaryText(el) {
  const raw = String(el?.innerText || "");
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => normalizeText(line))
    .find(Boolean);
  if (firstLine) return firstLine;
  return normalizeText(el?.getAttribute?.("aria-label") || "");
}

function getOptionFullText(el) {
  return normalizeText(el?.innerText || el?.getAttribute?.("aria-label") || "");
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesKeywordStrict(text, kw) {
  const t = normalizeText(text).toLowerCase();
  const k = String(kw || "").trim().toLowerCase();
  if (!t || !k) return false;
  if (t === k) return true;
  if (/^[a-z0-9]+$/i.test(k)) {
    return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(k)}(?:$|[^a-z0-9])`, "i").test(t);
  }
  return t.includes(k);
}

function findBestMatchingOption(options, keywords, { allowFullTextFallback = true } = {}) {
  const validKws = (keywords || []).map((k) => String(k || "").trim()).filter(Boolean);
  if (validKws.length === 0) return null;

  const candidates = options
    .filter((el) => !isDisabled(el))
    .map((el) => ({
      el,
      primary: getOptionPrimaryText(el),
      full: getOptionFullText(el),
    }));

  // 1. 优先精确匹配选项标题（首行），避免说明文案中的“推理/Thinking”串味误命中“低/Low”
  for (const kw of validKws) {
    const kl = kw.toLowerCase();
    const hit = candidates.find((c) => c.primary.toLowerCase() === kl);
    if (hit) return hit.el;
  }

  // 2. 次优匹配选项标题中的词边界/包含关键词（按关键词优先级而非 DOM 顺序）
  for (const kw of validKws) {
    const hit = candidates.find((c) => matchesKeywordStrict(c.primary, kw));
    if (hit) return hit.el;
  }

  // 3. 仅在允许时回退到完整文本（同样按关键词优先级 + 严格词边界）
  if (allowFullTextFallback) {
    for (const kw of validKws) {
      const hit = candidates.find((c) => matchesKeywordStrict(c.full, kw));
      if (hit) return hit.el;
    }
  }

  return null;
}

function isSubmenuTrigger(el, text) {
  if (el.getAttribute("aria-haspopup") === "menu" || el.classList.contains("mat-mdc-menu-trigger")) {
    return true;
  }
  const primary = getOptionPrimaryText(el);
  return /^(思考等级|思考程度|thinking\s*level)(?:\b|\s|$)/i.test(primary || text);
}

async function closeOverlayMenu(task = null) {
  const sleepFn = (ms) => (task ? cancellableSleep(ms, task) : plainSleep(ms));
  try {
    // Angular CDK 菜单常用透明遮罩（opacity: 0），不能用 isVisible 过滤，只要有几何尺寸即点击关闭
    const backdrops = Array.from(
      document.querySelectorAll(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-backdrop")
    );
    for (const backdrop of backdrops) {
      if (backdrop instanceof HTMLElement && backdrop.isConnected) {
        const rect = backdrop.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          backdrop.click();
          await sleepFn(150);
        }
      }
    }

    const activeTarget = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
    const esc = new KeyboardEvent("keydown", {
      key: "Escape",
      code: "Escape",
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true,
    });
    activeTarget.dispatchEvent(esc);
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        keyCode: 27,
        which: 27,
        bubbles: true,
        cancelable: true,
      })
    );
    await sleepFn(150);
  } catch {
    // 关闭兜底不抛出二次异常
  }
}

async function switchModelMode(targetMode, selectors, task) {
  assertNotAborted(task);
  const pickerBtn = findVisiblePickerButton(selectors);
  const currentLabel = pickerBtn
    ? normalizeText(pickerBtn.innerText || pickerBtn.getAttribute("aria-label") || "")
    : "";

  if (!targetMode || targetMode === "current") {
    return currentLabel || "current";
  }

  const keywords = selectors.modelKeywords?.[targetMode];
  const submenuKeywords = selectors.modelSubmenuKeywords?.[targetMode] || [];
  if ((!keywords || keywords.length === 0) && submenuKeywords.length === 0) {
    throw new Error(`UNKNOWN_MODE_KEYWORDS: selectors.json 中未配置 mode="${targetMode}" 的匹配关键词`);
  }

  if (!pickerBtn) {
    throw new Error(
      "SELECTOR_MISS_MODEL_PICKER: 未找到模型切换按钮，请更新 ~/.gemini-bridge/selectors.json 中的 modelPickerButton"
    );
  }

  if (matchesKeywords(currentLabel, keywords)) {
    return currentLabel;
  }

  // 仅通过安全遮罩/Escape 清理残留弹层，绝不反向误点 pickerBtn
  await closeOverlayMenu(task);
  const baselineOptions = new Set(collectVisibleMenuOptions(selectors));

  pickerBtn.click();

  let visibleOptions = [];
  for (let i = 0; i < 12; i++) {
    await cancellableSleep(200, task);
    assertNotAborted(task);
    const newlyOpened = collectVisibleMenuOptions(selectors).filter((el) => !baselineOptions.has(el));
    if (newlyOpened.length > 0) {
      visibleOptions = newlyOpened;
      break;
    }
  }

  if (visibleOptions.length === 0) {
    await closeOverlayMenu();
    throw new Error(
      "SELECTOR_MISS_MODEL_OPTIONS: 已点击模型切换按钮，但未检测到可见菜单项，请检查 selectors.json 中的 modelOption"
    );
  }

  const topDiscovered = visibleOptions
    .map((el) => getOptionFullText(el))
    .filter(Boolean);

  const submenuTrigger = visibleOptions.find((el) => {
    if (isDisabled(el)) return false;
    return isSubmenuTrigger(el, getOptionFullText(el));
  });

  const leafOptions = visibleOptions.filter((el) => !isSubmenuTrigger(el, getOptionFullText(el)));

  // 1. 优先匹配非子菜单入口的叶子选项；若存在“思考等级”子菜单，顶层仅匹配标题避免描述文案截胡
  let matched = findBestMatchingOption(leafOptions, keywords, {
    allowFullTextFallback: !submenuTrigger,
  });
  let viaSubmenu = false;

  // 2. 若无直接叶子项命中，但存在 "思考等级 / Thinking level" 子菜单入口，则展开子菜单继续匹配
  let subDiscovered = [];
  if (!matched && submenuTrigger instanceof HTMLElement) {
    const beforeSet = new Set([...baselineOptions, ...visibleOptions]);
    submenuTrigger.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    submenuTrigger.click();

    let subOptions = [];
    for (let i = 0; i < 10; i++) {
      await cancellableSleep(180, task);
      assertNotAborted(task);
      const nowVisible = collectVisibleMenuOptions(selectors);
      const newlyAdded = nowVisible.filter((el) => !beforeSet.has(el));
      if (newlyAdded.length > 0) {
        subOptions = newlyAdded;
        break;
      }
    }

    subDiscovered = subOptions
      .map((el) => getOptionFullText(el))
      .filter(Boolean);

    // 严格先只用 submenuKeywords 匹配子菜单档位（高/中/低），绝不把顶层 "Thinking/推理" 混入导致误命中 "低"
    matched = findBestMatchingOption(subOptions, submenuKeywords, {
      allowFullTextFallback: true,
    });
    if (!matched) {
      matched = findBestMatchingOption(subOptions, keywords, {
        allowFullTextFallback: false,
      });
    }
    if (matched) {
      viaSubmenu = true;
    }
  }

  if (!matched) {
    await closeOverlayMenu();
    const subNote = subDiscovered.length > 0 ? `；子菜单可见项: [${subDiscovered.join(" | ")}]` : "";
    throw new Error(
      `MODEL_OPTION_NOT_FOUND: 未找到匹配 mode="${targetMode}"（关键词: ${(keywords || []).join("/")}）的可用选项。当前菜单可见项: [${topDiscovered.join(" | ")}]${subNote}`
    );
  }

  const chosenPrimary = getOptionPrimaryText(matched) || targetMode;
  matched.click();
  await cancellableSleep(450, task);
  assertNotAborted(task);

  // 若仍有显示中的 CDK backdrop 或嵌套菜单面板再清理一次，不反点 pickerBtn
  if (
    document.querySelector(
      ".cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-pane .mat-mdc-menu-panel, .cdk-overlay-pane [role='menu']"
    )
  ) {
    await closeOverlayMenu(task);
    await cancellableSleep(200, task);
  }

  const updatedBtn = findVisiblePickerButton(selectors);
  const afterLabel = updatedBtn ? normalizeText(updatedBtn.innerText || "") : "";
  if (viaSubmenu && afterLabel && !afterLabel.toLowerCase().includes(chosenPrimary.toLowerCase())) {
    return `${afterLabel} (${chosenPrimary})`;
  }
  return afterLabel || chosenPrimary;
}

const BUILTIN_ATTACHMENT_CHIP_SELECTORS = [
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
];

function isInsideChatHistory(el) {
  return Boolean(
    el &&
      el.closest &&
      el.closest("user-query, model-response, .user-query-container, [data-test-id='user-query']")
  );
}

function findComposerRoot(textbox) {
  return (
    textbox?.closest?.("input-container, input-area-v2, .input-area-container, .bottom-container, form") ||
    document.querySelector("input-container, input-area-v2, .input-area-container, .bottom-container") ||
    document
  );
}

function getMergedChipSelectors(selectors) {
  const seen = new Set();
  const out = [];
  for (const sel of [...(selectors.attachmentChip || []), ...BUILTIN_ATTACHMENT_CHIP_SELECTORS]) {
    if (sel && !seen.has(sel)) {
      seen.add(sel);
      out.push(sel);
    }
  }
  return out;
}

function countVisibleComposerChips(composerRoot, chipSelectors) {
  if (!chipSelectors.length) return 0;
  return queryAll(chipSelectors, composerRoot).filter(
    (el) => isVisible(el) && !isInsideChatHistory(el)
  ).length;
}

function composerHasFilenameMarker(composerRoot, textbox, filenameMarker) {
  if (!filenameMarker || !composerRoot) return false;
  const candidates = composerRoot.querySelectorAll(
    "uploader-file-preview, file-preview, [data-test-id*='file'], [class*='file'], [class*='chip'], [class*='preview'], [aria-label], [title], span, div"
  );
  for (const el of candidates) {
    if (textbox && (el === textbox || textbox.contains(el))) continue;
    if (isInsideChatHistory(el)) continue;
    if (!isVisible(el)) continue;
    const aria = el.getAttribute("aria-label") || "";
    const title = el.getAttribute("title") || "";
    if (aria.includes(filenameMarker) || title.includes(filenameMarker)) return true;
    if (el.childElementCount === 0) {
      const txt = el.textContent || "";
      if (txt.includes(filenameMarker)) return true;
    }
  }
  return false;
}

function summarizeComposerTags(composerRoot) {
  if (!composerRoot || composerRoot === document) return "document";
  const tags = new Set();
  for (const el of composerRoot.querySelectorAll("*")) {
    if (isInsideChatHistory(el) || !isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    if (tag.includes("-") || /file|upload|chip|preview|attach/i.test(`${tag} ${el.className || ""}`)) {
      tags.add(tag);
      if (tags.size >= 12) break;
    }
  }
  return tags.size > 0 ? Array.from(tags).join(",") : "none";
}

function makeUniqueUploadFilename(bundleName) {
  const raw = (bundleName || "context-bundle.md").trim() || "context-bundle.md";
  const dotIdx = raw.lastIndexOf(".");
  const stem = dotIdx > 0 ? raw.slice(0, dotIdx) : raw;
  const ext = dotIdx > 0 ? raw.slice(dotIdx) : ".md";
  const marker = `gb-${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`;
  return {
    filename: `${marker}-${stem}${ext}`,
    marker,
  };
}

function pickCandidateFileInputs(selectors, composerRoot) {
  const all = queryAll(selectors.fileInput).filter(
    (el) => el instanceof HTMLInputElement && el.isConnected
  );
  // 优先选择位于输入区且未仅限 image/* 的 <input type="file">
  return all.sort((a, b) => {
    const score = (el) => {
      let s = 0;
      if (composerRoot && composerRoot !== document && composerRoot.contains(el)) s += 10;
      const accept = (el.getAttribute("accept") || "").toLowerCase();
      if (!accept || accept.includes("*/*") || accept.includes("text") || accept.includes(".md")) s += 5;
      if (accept && accept.includes("image/") && !accept.includes("text") && !accept.includes("*")) s -= 5;
      return s;
    };
    return score(b) - score(a);
  });
}

async function waitForAttachmentReady(
  selectors,
  composerRoot,
  textbox,
  beforeChips,
  filenameMarker,
  task,
  { detectTimeoutMs = 8000, uploadTimeoutMs = 15000 } = {}
) {
  const chipSelectors = getMergedChipSelectors(selectors);
  const start = Date.now();
  let chipDetected = chipSelectors.length === 0;
  let nameMatched = false;
  let chipDetectedAt = chipDetected ? start : 0;
  let sawSpinner = false;
  let uploading = false;
  let nowChips = beforeChips;

  const inspect = () => {
    nowChips = countVisibleComposerChips(composerRoot, chipSelectors);
    if (!nameMatched && filenameMarker) {
      nameMatched = composerHasFilenameMarker(composerRoot, textbox, filenameMarker);
    }
    if (!chipDetected && (nowChips > beforeChips || nameMatched)) {
      chipDetected = true;
      chipDetectedAt = Date.now();
    }
    const uploadSpinner = queryFirst(
      [
        "mat-progress-bar",
        "mat-spinner",
        "mat-progress-spinner",
        "[role='progressbar']",
        "[aria-busy='true']",
        "uploader-file-preview .loading",
        "uploader-file-preview .uploading",
      ],
      composerRoot
    );
    uploading = Boolean(uploadSpinner && isVisible(uploadSpinner) && !isInsideChatHistory(uploadSpinner));
    if (uploading) sawSpinner = true;

    const settled = chipDetected && !uploading && Date.now() - chipDetectedAt >= 600;
    return { ready: settled, chipDetected, nameMatched, uploading, sawSpinner, nowChips };
  };

  let state = inspect();
  if (state.ready) return state;

  let checks = 0;
  while (true) {
    assertNotAborted(task);
    await cancellableSleep(250, task);
    checks++;
    state = inspect();
    if (state.ready) return state;

    const now = Date.now();
    // 未检测到任何卡片或上传进度条时按 detectTimeoutMs 快速切换回退策略；
    // 一旦检测到卡片或进度条，则放宽至 uploadTimeoutMs（并在卡片出现后再给至少 12s 完成上传）
    const activeDeadline = chipDetected
      ? Math.max(start + uploadTimeoutMs, chipDetectedAt + 12000)
      : sawSpinner
        ? start + uploadTimeoutMs
        : start + detectTimeoutMs;

    if (now >= activeDeadline && checks >= 3) break;
  }

  state = inspect();
  // 若卡片已挂载且当前无上传进度条，仅差几百毫秒未满 settle 静默窗，补等 600ms 复检，避免误杀
  if (state.chipDetected && !state.uploading && !state.ready) {
    await cancellableSleep(600, task);
    assertNotAborted(task);
    state = inspect();
    if (state.chipDetected && !state.uploading) {
      return { ...state, ready: true };
    }
  }
  return state;
}

async function attachBundleFile(textbox, selectors, bundleName, bundleText, task) {
  assertNotAborted(task);
  const composerRoot = findComposerRoot(textbox);
  const chipSelectors = getMergedChipSelectors(selectors);
  const beforeChips = countVisibleComposerChips(composerRoot, chipSelectors);
  const uploadTimeoutMs = Math.min(30000, Math.max(15000, Math.round(bundleText.length / 15)));
  const detectTimeoutMs = 8000;
  const sizeKb = Math.max(1, Math.round(bundleText.length / 1024));
  const { filename, marker } = makeUniqueUploadFilename(bundleName);

  const createDataTransfer = () => {
    const file = new File([bundleText], filename, {
      type: "text/markdown",
    });
    const dt = new DataTransfer();
    dt.items.add(file);
    return dt;
  };

  let res = {
    ready: false,
    chipDetected: false,
    nameMatched: false,
    uploading: false,
    sawSpinner: false,
    nowChips: beforeChips,
  };
  const tried = [];

  // 1. 优先尝试 <input type="file"> 注入（先重置 value 避免同名去重静默跳过）
  const fileInputs = pickCandidateFileInputs(selectors, composerRoot);
  for (let i = 0; i < Math.min(fileInputs.length, 2); i++) {
    const fileInput = fileInputs[i];
    if (!fileInput.isConnected) continue;
    tried.push(`fileInput#${i}`);
    try {
      fileInput.value = "";
    } catch {
      // 忽略部分浏览器只读限制
    }
    const dt = createDataTransfer();
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    res = await waitForAttachmentReady(
      selectors,
      composerRoot,
      textbox,
      beforeChips,
      marker,
      task,
      { detectTimeoutMs, uploadTimeoutMs }
    );
    assertNotAborted(task);
    if (res.ready) return;
    if (res.chipDetected || res.sawSpinner) break;
  }

  // 2. 若 fileInput 未挂载任何附件卡片，回退到 ClipboardEvent("paste")
  if (!res.chipDetected) {
    tried.push("paste");
    const liveBox = textbox && textbox.isConnected ? textbox : await waitForTextbox(selectors, task, 5000);
    liveBox.focus();
    const dt = createDataTransfer();
    const pasteEvent = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    liveBox.dispatchEvent(pasteEvent);
    res = await waitForAttachmentReady(
      selectors,
      composerRoot,
      liveBox,
      beforeChips,
      marker,
      task,
      { detectTimeoutMs, uploadTimeoutMs }
    );
    assertNotAborted(task);
    if (res.ready) return;
  }

  // 3. 若 paste 仍未挂载卡片，回退到 DragEvent("dragenter" + "dragover" + "drop")
  if (!res.chipDetected) {
    tried.push("drop");
    const liveBox = textbox && textbox.isConnected ? textbox : await waitForTextbox(selectors, task, 5000);
    const dropTarget = composerRoot !== document ? composerRoot : liveBox;
    const dt = createDataTransfer();
    for (const evtType of ["dragenter", "dragover", "drop"]) {
      const evt = new DragEvent(evtType, {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      });
      dropTarget.dispatchEvent(evt);
    }
    res = await waitForAttachmentReady(
      selectors,
      composerRoot,
      liveBox,
      beforeChips,
      marker,
      task,
      { detectTimeoutMs, uploadTimeoutMs }
    );
    assertNotAborted(task);
    if (res.ready) return;
  }

  const diag = `fileInputs=${fileInputs.length}, strategies=${tried.join("+") || "none"}, beforeChips=${beforeChips}, nowChips=${res.nowChips}, chipDetected=${res.chipDetected ? 1 : 0}, nameMatched=${res.nameMatched ? 1 : 0}, sawSpinner=${res.sawSpinner ? 1 : 0}, uploading=${res.uploading ? 1 : 0}, composerTags=${summarizeComposerTags(composerRoot)}`;

  if (res.chipDetected && res.uploading) {
    throw new Error(
      `ATTACHMENT_UPLOAD_TIMEOUT: 附件仍在上传中（${sizeKb}KB，${diag}），已中止发送防止丢失上下文`
    );
  }
  throw new Error(
    `ATTACHMENT_UPLOAD_FAILED: 未检测到附件卡片挂载（${sizeKb}KB，${diag}），已中止发送防止空发裸 Prompt`
  );
}

function fillPrompt(textbox, prompt) {
  textbox.click();
  textbox.focus();

  try {
    const sel = window.getSelection();
    if (sel) {
      const range = document.createRange();
      range.selectNodeContents(textbox);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  } catch {
    // 忽略选区异常
  }

  const ok = document.execCommand("insertText", false, prompt);
  if (!ok || !normalizeText(textbox.innerText || textbox.textContent || "")) {
    // 保留 Quill 的 <p> 段落结构，确保 Angular 表单状态与发送按钮正常激活
    textbox.innerHTML = "";
    const p = document.createElement("p");
    p.textContent = prompt;
    textbox.appendChild(p);
    textbox.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: prompt }));
    textbox.dispatchEvent(new Event("change", { bubbles: true }));
  }
}

function describeButton(el) {
  if (!el) return "missing";
  const label = (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 24);
  const cls = (typeof el.className === "string" ? el.className : "").trim().split(/\s+/).slice(0, 3).join(".");
  const state = isDisabled(el) ? "disabled" : "enabled";
  return `${state}[${label}|${cls}]`;
}

function getPrioritizedSendSelectors(selectors) {
  const seen = new Set();
  const out = [];
  for (const sel of [
    "button.send-button:not(.stop)",
    "button.submit:not(.stop)",
    ...(selectors.sendButton || []),
  ]) {
    if (sel && !seen.has(sel)) {
      seen.add(sel);
      out.push(sel);
    }
  }
  return out;
}

function findComposerSendButton(textbox, selectors) {
  const composerRoot = findComposerRoot(textbox);
  const sendSelectors = getPrioritizedSendSelectors(selectors);
  const scoped = queryAll(sendSelectors, composerRoot).filter(
    (el) => isVisible(el) && !isInsideChatHistory(el)
  );
  if (scoped.length > 0) return scoped[0];
  const globalMatches = queryAll(sendSelectors).filter(
    (el) => isVisible(el) && !isInsideChatHistory(el)
  );
  return globalMatches[0] || null;
}

function findEnabledSendButton(selectors, textbox = null) {
  const composerRoot = findComposerRoot(textbox);
  const sendSelectors = getPrioritizedSendSelectors(selectors);
  const scoped = queryAll(sendSelectors, composerRoot).filter(
    (el) => isVisible(el) && !isInsideChatHistory(el)
  );
  if (scoped.length > 0) {
    return scoped.find((el) => !isDisabled(el)) || null;
  }
  const globalMatches = queryAll(sendSelectors).filter(
    (el) => isVisible(el) && !isInsideChatHistory(el)
  );
  return globalMatches.find((el) => !isDisabled(el)) || null;
}

function triggerSend(textbox, selectors, { preferEnter = false, usePointerEvents = false } = {}) {
  if (!preferEnter) {
    const sendBtn = findEnabledSendButton(selectors, textbox);
    if (sendBtn && sendBtn instanceof HTMLElement) {
      sendBtn.focus();
      if (usePointerEvents) {
        sendBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
        sendBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        sendBtn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
        sendBtn.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
      }
      sendBtn.click();
      return true;
    }
  }
  const liveBox = textbox && textbox.isConnected ? textbox : queryFirst(selectors.textbox);
  if (liveBox && liveBox instanceof HTMLElement) {
    liveBox.focus();
    const keyInit = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    };
    liveBox.dispatchEvent(new KeyboardEvent("keydown", keyInit));
    liveBox.dispatchEvent(new KeyboardEvent("keypress", keyInit));
    liveBox.dispatchEvent(new KeyboardEvent("keyup", keyInit));
  }
  return false;
}

function isMessageSent(textbox, selectors, beforeUserCount, beforeResponseCount) {
  const nowUserCount = queryFirstGroup(selectors.userQuery || []).length;
  const nowRespCount = queryFirstGroup(selectors.responseContainer).length;
  const liveBox = textbox && textbox.isConnected ? textbox : queryFirst(selectors.textbox);
  const boxCleared = liveBox ? normalizeText(liveBox.innerText || liveBox.textContent || "") === "" : false;
  const stopVisible = Boolean(findVisibleStopButton(selectors));
  return nowUserCount > beforeUserCount || nowRespCount > beforeResponseCount || boxCleared || stopVisible;
}

async function clickSendAndVerify(textbox, selectors, beforeResponseCount, task, { hasAttachment = false } = {}) {
  assertNotAborted(task);
  // 发送前校验页面没有残留的正在生成态，防止误把旧生成当作本次结果
  if (findVisibleStopButton(selectors)) {
    throw new Error("PAGE_STILL_GENERATING: 检测到网页端仍有未结束的生成任务，已阻止发送以防串台");
  }

  // 若有残留遮罩或菜单面板先清理，避免拦截发送按钮点击
  if (
    document.querySelector(
      ".cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-pane .mat-mdc-menu-panel, .cdk-overlay-pane [role='menu']"
    )
  ) {
    await closeOverlayMenu(task);
  }

  // 等待发送按钮进入可点击态（带附件时放宽至 15s，避免附件后台上传尚未完成就提前点发送）
  const maxReadyWaitMs = hasAttachment ? 15000 : 4000;
  const readyStart = Date.now();
  while (!findEnabledSendButton(selectors, textbox) && Date.now() - readyStart < maxReadyWaitMs) {
    assertNotAborted(task);
    await cancellableSleep(250, task);
  }
  if (!findEnabledSendButton(selectors, textbox)) {
    const liveBox = textbox && textbox.isConnected ? textbox : queryFirst(selectors.textbox);
    if (liveBox) {
      liveBox.focus();
      liveBox.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "" }));
      await cancellableSleep(300, task);
    }
  }

  const beforeUserCount = queryFirstGroup(selectors.userQuery || []).length;
  await cancellableSleep(250, task);
  assertNotAborted(task);
  triggerSend(textbox, selectors, { preferEnter: false });

  const verifyStart = Date.now();
  let retriedPointerClick = false;
  let retriedEnter = false;
  let retriedLateClick = false;
  let checks = 0;
  const maxVerifyMs = hasAttachment ? 12000 : 8000;

  while (Date.now() - verifyStart < maxVerifyMs || checks < 6) {
    assertNotAborted(task);
    if (isMessageSent(textbox, selectors, beforeUserCount, beforeResponseCount)) {
      return;
    }

    const elapsed = Date.now() - verifyStart;
    if (!retriedPointerClick && (elapsed >= 2000 || checks === 3)) {
      retriedPointerClick = true;
      triggerSend(textbox, selectors, { preferEnter: false, usePointerEvents: true });
    } else if (!retriedEnter && (elapsed >= 4500 || checks === 5)) {
      retriedEnter = true;
      triggerSend(textbox, selectors, { preferEnter: true });
    } else if (hasAttachment && !retriedLateClick && elapsed >= 8000) {
      retriedLateClick = true;
      triggerSend(textbox, selectors, { preferEnter: false, usePointerEvents: true });
    }

    if (elapsed >= maxVerifyMs && checks >= 6) break;
    await cancellableSleep(300, task);
    checks++;
  }

  // 退出循环前必须再做一次最终状态复检，防止最后一次 sleep 后消息刚好发出却误报 SEND_FAILED (boxLen=0)
  if (isMessageSent(textbox, selectors, beforeUserCount, beforeResponseCount)) {
    return;
  }

  const composerSend = findComposerSendButton(textbox, selectors);
  const liveBox = textbox && textbox.isConnected ? textbox : queryFirst(selectors.textbox);
  const boxLen = liveBox ? normalizeText(liveBox.innerText || liveBox.textContent || "").length : -1;
  const overlays = document.querySelectorAll(
    ".cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-pane .mat-mdc-menu-panel, .cdk-overlay-pane [role='menu']"
  ).length;
  const composerRoot = findComposerRoot(liveBox);
  const spinner = queryFirst(
    ["mat-progress-bar", "mat-spinner", "mat-progress-spinner", "[role='progressbar']", "[aria-busy='true']"],
    composerRoot
  );
  const hasSpinner = Boolean(spinner && isVisible(spinner) && !isInsideChatHistory(spinner));
  throw new Error(
    `SEND_FAILED: 未检测到消息成功发出（boxLen=${boxLen}, sendBtn=${describeButton(composerSend)}, overlays=${overlays}, spinner=${hasSpinner ? 1 : 0}）`
  );
}

function getResponseBodyText(responseEl) {
  if (!responseEl) return "";
  if (responseEl.matches("message-content") && !responseEl.closest("model-thoughts")) {
    return (responseEl.innerText || responseEl.textContent || "").trim();
  }
  // 严格排除 <model-thoughts> 内折叠的思考块 <message-content>，只读取真实回答正文
  const nonThoughtContents = Array.from(responseEl.querySelectorAll("message-content")).filter(
    (el) => !el.closest("model-thoughts")
  );
  if (nonThoughtContents.length > 0) {
    const joined = nonThoughtContents
      .map((el) => (el.innerText || el.textContent || "").trim())
      .filter(Boolean)
      .join("\n\n")
      .trim();
    if (joined) return joined;
  }
  const clone = responseEl.cloneNode(true);
  if (clone instanceof HTMLElement) {
    clone.querySelectorAll("model-thoughts, message-actions, button").forEach((n) => n.remove());
    return (clone.innerText || clone.textContent || "").trim();
  }
  return (responseEl.innerText || responseEl.textContent || "").trim();
}

function isThinkingActive(latestResponseEl, selectors) {
  const scope = latestResponseEl
    ? latestResponseEl.closest("model-response") || latestResponseEl
    : null;

  for (const sel of selectors.thinkingIndicator || []) {
    try {
      // 避免无作用域全局匹配 [aria-busy='true'] / mat-progress-bar 造成永久卡死
      const isGlobalSafe =
        sel.includes("model-thoughts") ||
        sel.includes("model-response") ||
        sel.includes("bard-avatar") ||
        sel.includes("thinking-indicator");

      const root = scope || (isGlobalSafe ? document : null);
      if (!root) continue;

      const el = root.querySelector(sel);
      if (el && isVisible(el)) return true;
    } catch {
      // 忽略无效选择器
    }
  }
  return false;
}

async function waitForGenerationComplete(
  jobId,
  beforeCount,
  selectors,
  timeoutMs,
  stallTimeoutMs,
  activeMode,
  task
) {
  const start = Date.now();
  const NO_START_TIMEOUT_MS = 45_000;
  const EMPTY_IDLE_TIMEOUT_MS = 30_000;
  let started = false;
  let emptyIdleSince = 0;
  let lastText = "";
  let lastChangeAt = Date.now();
  let lastHeartbeatAt = 0;
  let lastBasePhase = "";

  // DOM 变化时立即唤醒等待检查（配合 background.js 的 TASK_TICK，彻底不受后台标签页降频影响）
  let observer = null;
  let lastMutateWakeAt = 0;
  try {
    observer = new MutationObserver(() => {
      const now = Date.now();
      if (now - lastMutateWakeAt >= 300) {
        lastMutateWakeAt = now;
        wakeDueSleepWaiters(task, now, true);
      }
    });
    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
  } catch {
    observer = null;
  }

  try {
    while (Date.now() - start < timeoutMs) {
      assertNotAborted(task);

      const now = Date.now();
      const stopVisible = Boolean(findVisibleStopButton(selectors));
      const responses = queryFirstGroup(selectors.responseContainer);
      const latest = responses.length > beforeCount ? responses[responses.length - 1] : null;
      const thinkingVisible = isThinkingActive(latest, selectors);

      if (stopVisible || thinkingVisible || Boolean(latest)) {
        started = true;
      }

      const currentText = getResponseBodyText(latest);

      if (currentText !== lastText) {
        lastText = currentText;
        lastChangeAt = now;
      }

      const idleMs = now - lastChangeAt;
      const idleSec = Math.floor(idleMs / 1000);

      // 1. 发送后长期未进入生成态（无 stop 按钮、无新回复节点），快速失败避免白等 5 分钟
      if (!started && now - start >= NO_START_TIMEOUT_MS) {
        throw new Error(
          `NO_GENERATION_STARTED: 消息发送后超过 ${Math.round(NO_START_TIMEOUT_MS / 1000)} 秒未检测到网页端开始生成（resp=${responses.length}/${beforeCount}, stop=0）`
        );
      }

      // 1.5 已进入过生成态，但持续 stop=0 且正文为空超过 30 秒（请求被网页端静默中断/限流），快速失败
      if (started && !stopVisible && !thinkingVisible && currentText.length === 0) {
        if (!emptyIdleSince) emptyIdleSince = now;
        if (now - emptyIdleSince >= EMPTY_IDLE_TIMEOUT_MS) {
          throw new Error(
            `EMPTY_RESPONSE_STALLED: 网页端未处于生成态且超过 ${Math.round(EMPTY_IDLE_TIMEOUT_MS / 1000)} 秒无正文输出（resp=${responses.length}/${beforeCount}, stop=0），可能被网页端静默中断或限流`
          );
        }
      } else {
        emptyIdleSince = 0;
      }

      // 2. 正文已开始输出但流式停滞超过阈值（仅在已输出正文且 stop=1 时触发，不误伤纯思考阶段）
      if (
        started &&
        stopVisible &&
        currentText.length > 0 &&
        stallTimeoutMs > 0 &&
        idleMs >= stallTimeoutMs
      ) {
        clickVisibleStopButton(selectors);
        throw new Error(
          `STREAM_STALLED: Gemini 网页端正文输出已停滞超过 ${Math.round(stallTimeoutMs / 1000)} 秒（resp=${responses.length}/${beforeCount}, len=${currentText.length}, stop=1），已主动停止释放队列`
        );
      }

      const basePhase = !started
        ? "waiting_start"
        : thinkingVisible || (stopVisible && currentText.length === 0)
          ? "thinking"
          : "generating";

      if (basePhase !== lastBasePhase || now - lastHeartbeatAt >= 10000) {
        lastBasePhase = basePhase;
        lastHeartbeatAt = now;
        const phase = `${basePhase} [resp=${responses.length}/${beforeCount}, len=${currentText.length}, stop=${stopVisible ? 1 : 0}, idle=${idleSec}s]`;
        reportProgress(jobId, phase, activeMode);
      }

      if (
        started &&
        latest &&
        !stopVisible &&
        !thinkingVisible &&
        currentText.length > 0 &&
        idleMs >= 3000
      ) {
        await cancellableSleep(500, task);
        assertNotAborted(task);
        return latest;
      }

      await cancellableSleep(800, task);
    }

    throw new Error(
      `GENERATION_TIMEOUT: 等待 Gemini 深度思考完成超时（已超过 ${Math.round(timeoutMs / 1000)} 秒）`
    );
  } finally {
    observer?.disconnect();
  }
}

function isExcludedCopyButton(el) {
  return Boolean(
    el.closest("user-query, .user-query-container, code-block, pre, .code-block, model-thoughts")
  );
}

function findScopedCopyButton(scope, selectors) {
  const candidates = queryAll(selectors.copyButton, scope);
  const valid = candidates.filter(
    (el) => isVisible(el) && !isDisabled(el) && !isExcludedCopyButton(el)
  );
  // 若响应容器内存在多个合法按钮，优先取末尾（响应底部操作栏）
  return valid.length > 0 ? valid[valid.length - 1] : null;
}

function pickSafeBacktickFence(codeText) {
  let maxRun = 0;
  const matches = String(codeText || "").match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

function extractCodeBlockLanguage(codeBlockEl, codeEl) {
  if (codeEl && typeof codeEl.className === "string") {
    const m = codeEl.className.match(/(?:^|\s)(?:language-|lang-)([a-zA-Z0-9_+#.-]+)/i);
    if (m && m[1]) return m[1].toLowerCase();
  }
  const headerSelectors = [
    ".code-block-decoration span",
    ".code-block-header span",
    "[class*='language']",
    ".header span",
  ];
  for (const sel of headerSelectors) {
    const el = codeBlockEl.querySelector(sel);
    if (!el || (codeEl && (el === codeEl || codeEl.contains(el)))) continue;
    const raw = (el.textContent || "").trim();
    if (raw && !/^(copy|copy code|复制|复制代码)$/i.test(raw) && raw.length <= 24) {
      return raw.toLowerCase().replace(/\s+/g, "");
    }
  }
  return "";
}

function serializeDomNodeToMarkdown(node) {
  if (!node) return "";
  if (node.nodeType === Node.TEXT_NODE) {
    return node.nodeValue || "";
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";

  const el = node;
  const tag = el.tagName.toLowerCase();

  // 跳过思考区、操作栏、按钮等非正文元素
  if (
    tag === "model-thoughts" ||
    tag === "message-actions" ||
    tag === "model-response-actions" ||
    tag === "button" ||
    tag === "mat-icon" ||
    tag === "svg" ||
    tag === "style" ||
    tag === "script"
  ) {
    return "";
  }

  // Gemini <code-block> 或标准 <pre>：提取原始 code.textContent 并套上安全围栏
  if (tag === "code-block" || tag === "pre") {
    const codeEl = el.querySelector("pre code") || el.querySelector("code") || el.querySelector("pre") || el;
    const rawCode = (codeEl.textContent || "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
    if (!rawCode.trim()) return "";
    const lang = extractCodeBlockLanguage(el, codeEl);
    const fence = pickSafeBacktickFence(rawCode);
    return `\n\n${fence}${lang}\n${rawCode}\n${fence}\n\n`;
  }

  if (tag === "br") return "\n";
  if (tag === "hr") return "\n\n---\n\n";

  if (tag === "code") {
    const inline = (el.textContent || "").replace(/\r?\n/g, " ");
    return inline.includes("`") ? `\`\` ${inline} \`\`` : `\`${inline}\``;
  }

  const childrenMd = Array.from(el.childNodes).map(serializeDomNodeToMarkdown).join("");

  if (/^h[1-6]$/.test(tag)) {
    const level = Number.parseInt(tag[1], 10);
    const title = childrenMd.trim();
    return title ? `\n\n${"#".repeat(level)} ${title}\n\n` : "";
  }

  if (tag === "p") {
    const body = childrenMd.trim();
    return body ? `\n\n${body}\n\n` : "";
  }

  if (tag === "li") {
    const body = childrenMd.trim();
    return body ? `\n- ${body}` : "";
  }

  if (tag === "ul" || tag === "ol") {
    const body = childrenMd.trim();
    return body ? `\n\n${body}\n\n` : "";
  }

  if (tag === "blockquote") {
    const body = childrenMd
      .trim()
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    return body ? `\n\n${body}\n\n` : "";
  }

  if (tag === "tr") {
    const cells = Array.from(el.children)
      .filter((c) => c.tagName === "TD" || c.tagName === "TH")
      .map((c) => serializeDomNodeToMarkdown(c).replace(/\s+/g, " ").trim());
    return cells.length > 0 ? `\n| ${cells.join(" | ")} |` : childrenMd;
  }

  if (tag === "table") {
    const body = childrenMd.trim();
    return body ? `\n\n${body}\n\n` : "";
  }

  if (tag === "strong" || tag === "b") {
    const body = childrenMd.trim();
    return body ? `**${body}**` : "";
  }

  if (tag === "div" || tag === "section" || tag === "article" || tag === "message-content") {
    return childrenMd;
  }

  return childrenMd;
}

function extractDomAsMarkdown(responseEl) {
  if (!responseEl) return "";
  const nonThoughtContents = responseEl.matches("message-content") && !responseEl.closest("model-thoughts")
    ? [responseEl]
    : Array.from(responseEl.querySelectorAll("message-content")).filter((el) => !el.closest("model-thoughts"));

  const roots = nonThoughtContents.length > 0 ? nonThoughtContents : [responseEl];
  const raw = roots
    .map((root) => serializeDomNodeToMarkdown(root))
    .join("\n\n")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return raw || getResponseBodyText(responseEl);
}

async function extractMarkdown(latestResponseEl, selectors, task) {
  document.querySelectorAll("[data-gb-copy-target='1']").forEach((el) => {
    el.removeAttribute("data-gb-copy-target");
  });

  const scope = latestResponseEl.closest("model-response") || latestResponseEl;
  const hasDomCodeBlocks = Boolean(
    scope.querySelector("code-block, pre code") &&
      Array.from(scope.querySelectorAll("code-block, pre")).some((el) => !el.closest("model-thoughts"))
  );

  // 严格限定在当前 model-response 内等待底部复制按钮渲染，绝不越界回退到 document（避免误点用户消息复制按钮）
  let copyBtn = null;
  for (let i = 0; i < 8; i++) {
    assertNotAborted(task);
    copyBtn = findScopedCopyButton(scope, selectors);
    if (copyBtn) break;
    await cancellableSleep(250, task);
  }

  if (copyBtn) {
    copyBtn.setAttribute("data-gb-copy-target", "1");
    const res = await chrome.runtime.sendMessage({ type: "EXTRACT_COPY" });
    if (res && typeof res.markdown === "string" && res.markdown.trim()) {
      // 若 DOM 含代码块但复制结果意外丢失代码围栏，回退到 DOM Markdown 重建
      if (!hasDomCodeBlocks || /(?:^|\n)(?:`{3,}|~{3,})/.test(res.markdown)) {
        return res.markdown;
      }
    }
  }

  return extractDomAsMarkdown(latestResponseEl);
}

async function waitForHistoryHydrated(selectors, task, maxWaitMs = 4000) {
  const start = Date.now();
  let lastCount = queryFirstGroup(selectors.responseContainer).length;
  let stableSince = Date.now();
  while (Date.now() - start < maxWaitMs) {
    assertNotAborted(task);
    await cancellableSleep(300, task);
    const nowCount = queryFirstGroup(selectors.responseContainer).length;
    if (nowCount !== lastCount) {
      lastCount = nowCount;
      stableSince = Date.now();
    } else if (nowCount > 0 && Date.now() - stableSince >= 800) {
      return nowCount;
    }
  }
  return queryFirstGroup(selectors.responseContainer).length;
}

async function executeTaskAsync(msg, task) {
  const { jobId, selectors } = msg;
  try {
    reportProgress(jobId, "waiting_textbox");
    let textbox = await waitForTextbox(selectors, task);

    reportProgress(jobId, "switching_mode");
    const activeMode = await switchModelMode(msg.mode || "current", selectors, task);
    reportProgress(jobId, "mode_ready", activeMode);

    // 切模式后 Angular 可能重建输入框 DOM，重新获取活节点防 SEND_FAILED
    if (!textbox.isConnected || !isVisible(textbox)) {
      textbox = await waitForTextbox(selectors, task, 8000);
    } else {
      textbox = (await waitForTextbox(selectors, task, 5000)) || textbox;
    }

    // 续聊场景等待 SPA 历史轮次水合稳定后再采样 beforeCount
    const beforeCount = msg.isFollowUp
      ? await waitForHistoryHydrated(selectors, task)
      : queryFirstGroup(selectors.responseContainer).length;

    if (msg.bundleText) {
      reportProgress(jobId, "uploading_bundle", activeMode);
      await attachBundleFile(textbox, selectors, msg.bundleName, msg.bundleText, task);
    }

    reportProgress(jobId, "sending_prompt", activeMode);
    assertNotAborted(task);
    textbox = await waitForTextbox(selectors, task, 5000);
    fillPrompt(textbox, msg.prompt);
    await clickSendAndVerify(textbox, selectors, beforeCount, task, {
      hasAttachment: Boolean(msg.bundleText),
    });

    reportProgress(jobId, "thinking", activeMode);
    const latestEl = await waitForGenerationComplete(
      jobId,
      beforeCount,
      selectors,
      msg.timeoutMs || 900000,
      msg.stallTimeoutMs ?? 120000,
      activeMode,
      task
    );

    reportProgress(jobId, "extracting_markdown", activeMode);
    const markdown = await extractMarkdown(latestEl, selectors, task);
    assertNotAborted(task);

    await chrome.runtime.sendMessage({
      type: "TASK_RESULT",
      jobId,
      markdown,
      conversationUrl: window.location.href,
      activeMode,
    });
  } catch (err) {
    if (task.aborted) {
      // 取消流程由 CANCEL_ACK 闭环，避免补发错误覆盖取消态
      return;
    }
    await chrome.runtime.sendMessage({
      type: "TASK_RESULT",
      jobId,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (currentTask === task) {
      currentTask = null;
    }
    task.resolveDone();
  }
}

async function handleCancelMessage(msg) {
  const stopClicked = clickVisibleStopButton(msg.selectors);
  const taskToCancel = currentTask;
  const matched = Boolean(taskToCancel && (!msg.jobId || taskToCancel.jobId === msg.jobId));

  if (matched && taskToCancel) {
    abortTask(taskToCancel);
    // 用事件 Promise 等待 executeTaskAsync 的 finally 清理，不受后台标签页 setTimeout 降频影响
    await Promise.race([taskToCancel.donePromise, plainSleep(1500)]);
  } else if (stopClicked) {
    await plainSleep(200);
  }

  return {
    ok: true,
    stopClicked,
    note: matched ? (stopClicked ? "ABORTED_AND_STOPPED" : "ABORTED_NO_STOP_BUTTON") : "NO_MATCHING_TASK",
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "PING") {
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "TASK_TICK") {
    wakeDueSleepWaiters(currentTask, msg.now || Date.now(), false);
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "START_TASK") {
    if (currentTask) {
      sendResponse({ accepted: false, error: `PAGE_BUSY: 当前页面已有任务 ${currentTask.jobId} 正在执行` });
      return false;
    }
    let resolveDone = () => {};
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const task = {
      jobId: msg.jobId,
      aborted: false,
      abortWaiters: [],
      sleepWaiters: [],
      donePromise,
      resolveDone,
    };
    currentTask = task;
    sendResponse({ accepted: true });
    void executeTaskAsync(msg, task);
    return false;
  }

  if (msg.type === "CANCEL_TASK") {
    handleCancelMessage(msg)
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({ ok: false, stopClicked: false, note: err instanceof Error ? err.message : String(err) })
      );
    return true;
  }
});
