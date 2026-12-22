const DOC_INSTANCE_ID = `doc_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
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

function findVisibleStopButton(selectors, composerRoot = null) {
  if (composerRoot && composerRoot !== document) {
    const scoped = queryAll(selectors?.stopButton || [], composerRoot);
    const hit = scoped.find((el) => isVisible(el) && !isDisabled(el));
    if (hit) return hit;
  }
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
    ).filter((el) => {
      if (!(el instanceof HTMLElement) || !el.isConnected) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    const hasOpenMenu = Boolean(
      document.querySelector(".cdk-overlay-pane .mat-mdc-menu-panel, .cdk-overlay-pane [role='menu']")
    );
    // 无任何弹层/遮罩时直接返回，避免平白 sleep 150ms
    if (backdrops.length === 0 && !hasOpenMenu) {
      return;
    }

    for (const backdrop of backdrops) {
      backdrop.click();
      await sleepFn(120);
    }

    if (
      document.querySelector(
        ".cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-pane .mat-mdc-menu-panel, .cdk-overlay-pane [role='menu']"
      )
    ) {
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
      await sleepFn(120);
    }
  } catch {
    // 关闭兜底不抛出二次异常
  }
}

const QUOTA_EXHAUSTED_RE =
  /用量限额重置|限额重置时间|usage\s*limit\s*reset|limit\s*resets|quota\s*(?:exceeded|exhausted|reached)/i;

async function openPickerAndCollectOptions(pickerBtn, selectors, task) {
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
  return { baselineOptions, visibleOptions };
}

async function switchModelMode(targetMode, selectors, task, allowFollowUpSubmenu = true) {
  assertNotAborted(task);
  let pickerBtn = findVisiblePickerButton(selectors);
  let currentLabel = pickerBtn
    ? normalizeText(pickerBtn.innerText || pickerBtn.getAttribute("aria-label") || "")
    : "";

  if (!targetMode || targetMode === "current") {
    return currentLabel || "current";
  }

  const keywords = selectors.modelKeywords?.[targetMode];
  const submenuKeywords = selectors.modelSubmenuKeywords?.[targetMode] || [];
  const fallbackKeywords = selectors.modelFallbackKeywords?.[targetMode] || [];
  const requiredKeywords = Array.isArray(selectors.modelRequiredKeywords?.[targetMode])
    ? selectors.modelRequiredKeywords[targetMode]
    : targetMode === "thinking"
      ? ["Neon"]
      : [];
  const matchesRequiredModel = (label) =>
    requiredKeywords.length === 0 || matchesKeywords(label, requiredKeywords);
  if ((!keywords || keywords.length === 0) && submenuKeywords.length === 0 && fallbackKeywords.length === 0) {
    throw new Error(`UNKNOWN_MODE_KEYWORDS: selectors.json 中未配置 mode="${targetMode}" 的匹配关键词`);
  }

  // 页面导航/早退探测刚放行时 textbox 可能比模型切换器先水合，等待最多 6s 直到切换按钮挂载可见
  if (!pickerBtn) {
    const pickerWaitStart = Date.now();
    while (!pickerBtn && Date.now() - pickerWaitStart < 6000) {
      await cancellableSleep(200, task);
      assertNotAborted(task);
      pickerBtn = findVisiblePickerButton(selectors);
    }
    currentLabel = pickerBtn
      ? normalizeText(pickerBtn.innerText || pickerBtn.getAttribute("aria-label") || "")
      : "";
  }

  if (!pickerBtn) {
    throw new Error(
      "SELECTOR_MISS_MODEL_PICKER: 未找到模型切换按钮，请更新 ~/.gemini-bridge/selectors.json 中的 modelPickerButton"
    );
  }

  if (matchesKeywords(currentLabel, keywords) && matchesRequiredModel(currentLabel)) {
    return currentLabel;
  }

  let { baselineOptions, visibleOptions } = await openPickerAndCollectOptions(pickerBtn, selectors, task);

  // 刚切页或菜单动画尚未绑定时首击偶发不弹出，清理后等 400ms 重试一次
  if (visibleOptions.length === 0) {
    await closeOverlayMenu(task);
    await cancellableSleep(400, task);
    assertNotAborted(task);
    const retryBtn = findVisiblePickerButton(selectors);
    if (retryBtn) {
      pickerBtn = retryBtn;
      const retryOpen = await openPickerAndCollectOptions(pickerBtn, selectors, task);
      baselineOptions = retryOpen.baselineOptions;
      visibleOptions = retryOpen.visibleOptions;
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
  const currentHasRequiredModel = matchesRequiredModel(currentLabel);
  const requiredLeafOptions =
    requiredKeywords.length > 0
      ? leafOptions.filter((el) => matchesKeywords(getOptionFullText(el), requiredKeywords))
      : leafOptions;

  // 1. 优先匹配满足 requiredKeywords 的非子菜单叶子选项；若存在“思考等级”子菜单，顶层仅匹配标题避免描述文案截胡
  let matched = findBestMatchingOption(requiredLeafOptions, keywords, {
    allowFullTextFallback: !submenuTrigger,
  });
  let viaSubmenu = false;

  // 2. 仅当当前模型已满足 requiredKeywords（例如 thinking 模式下已是 Neon）时，才展开 "思考等级 / Thinking level" 子菜单切换档位，
  //    避免额度快耗尽网页端自动切到氦/Hydrogen 等轻量模型后误把 "氦 高" / "Hydrogen 高" 当成 thinking 成功
  let subDiscovered = [];
  if (!matched && currentHasRequiredModel && submenuTrigger instanceof HTMLElement) {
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

  let matchedViaFallback = false;
  // 3. 在无“思考等级”子菜单、或当前模型不满足 requiredKeywords（需先从轻量模型切回 Neon）时，
  //    先匹配顶层兜底档位（优先包含 requiredKeywords 的选项，如 "更深入的分析 Neon" / "4 Neon"），跳过明确提示限额耗尽的项
  if (!matched && (!submenuTrigger || !currentHasRequiredModel) && fallbackKeywords.length > 0) {
    const eligibleFallbackLeaves = leafOptions.filter((el) => !QUOTA_EXHAUSTED_RE.test(getOptionFullText(el)));
    const eligibleRequiredLeaves = requiredLeafOptions.filter((el) => !QUOTA_EXHAUSTED_RE.test(getOptionFullText(el)));
    if (requiredKeywords.length > 0) {
      matched = findBestMatchingOption(eligibleRequiredLeaves, fallbackKeywords, {
        allowFullTextFallback: true,
      });
    }
    if (!matched) {
      matched = findBestMatchingOption(eligibleFallbackLeaves, fallbackKeywords, {
        allowFullTextFallback: true,
      });
    }
    if (matched) matchedViaFallback = true;
  }

  // 4. 若仍未找到且目标模式相关菜单项（或思考主项）明确提示配额耗尽，归类为 MODEL_QUOTA_EXHAUSTED 阻止盲目重试
  const quotaHitForTarget = topDiscovered.some(
    (t) =>
      QUOTA_EXHAUSTED_RE.test(t) &&
      (matchesKeywords(t, keywords) ||
        matchesKeywords(t, fallbackKeywords) ||
        matchesKeywords(t, requiredKeywords) ||
        targetMode === "thinking")
  );
  if (!matched && quotaHitForTarget) {
    await closeOverlayMenu(task);
    throw new Error(
      `MODEL_QUOTA_EXHAUSTED: 网页端 mode="${targetMode}" 配额已用尽。当前菜单可见项: [${topDiscovered.join(" | ")}]`
    );
  }

  if (!matched) {
    await closeOverlayMenu(task);
    const subNote = subDiscovered.length > 0 ? `；子菜单可见项: [${subDiscovered.join(" | ")}]` : "";
    const reqNote =
      !currentHasRequiredModel && requiredKeywords.length > 0
        ? `（要求模型匹配 ${requiredKeywords.join("/")}，当前为 "${currentLabel || "unknown"}"）`
        : "";
    throw new Error(
      `MODEL_OPTION_NOT_FOUND: 未找到匹配 mode="${targetMode}"（关键词: ${(keywords || []).join("/")}）的可用选项${reqNote}。当前菜单可见项: [${topDiscovered.join(" | ")}]${subNote}`
    );
  }

  const chosenPrimary = getOptionPrimaryText(matched) || targetMode;
  matched.click();
  // 轮询等待模式按钮文案更新或弹层关闭（50ms 步进，上限 450ms），避免固定空等
  const switchWaitStart = Date.now();
  while (Date.now() - switchWaitStart < 450) {
    await cancellableSleep(50, task);
    assertNotAborted(task);
    const probeBtn = findVisiblePickerButton(selectors);
    const probeLabel = probeBtn ? normalizeText(probeBtn.innerText || "") : "";
    const overlayOpen = Boolean(
      document.querySelector(
        ".cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-pane .mat-mdc-menu-panel, .cdk-overlay-pane [role='menu']"
      )
    );
    if (!overlayOpen && probeLabel && probeLabel !== currentLabel) {
      break;
    }
  }
  assertNotAborted(task);

  // 若仍有显示中的 CDK backdrop 或嵌套菜单面板再清理一次，不反点 pickerBtn
  if (
    document.querySelector(
      ".cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-pane .mat-mdc-menu-panel, .cdk-overlay-pane [role='menu']"
    )
  ) {
    await closeOverlayMenu(task);
    await cancellableSleep(150, task);
  }

  const updatedBtn = findVisiblePickerButton(selectors);
  const afterLabel = updatedBtn ? normalizeText(updatedBtn.innerText || "") : "";

  // 若通过顶层 4 Neon 兜底切换后才展开了“思考等级”子菜单，再尝试一次确认切换到高/中档位
  if (
    matchedViaFallback &&
    allowFollowUpSubmenu &&
    afterLabel &&
    matchesRequiredModel(afterLabel) &&
    !matchesKeywords(afterLabel, keywords)
  ) {
    await cancellableSleep(250, task);
    try {
      return await switchModelMode(targetMode, selectors, task, false);
    } catch (err) {
      if (
        task?.aborted ||
        (err instanceof Error &&
          (err.message === "CANCELLED_BY_USER" || err.message.startsWith("MODEL_QUOTA_EXHAUSTED")))
      ) {
        throw err;
      }
      return afterLabel;
    }
  }

  const finalLabel =
    viaSubmenu && afterLabel && !afterLabel.toLowerCase().includes(chosenPrimary.toLowerCase())
      ? `${afterLabel} (${chosenPrimary})`
      : afterLabel || chosenPrimary;

  // 最终校验：严禁 thinking 模式在网页端自动回退/滞留在轻量模型（如 氦 / Hydrogen / Carbon / 自动）上继续发送
  if (!matchesRequiredModel(finalLabel)) {
    if (quotaHitForTarget || QUOTA_EXHAUSTED_RE.test(finalLabel)) {
      throw new Error(
        `MODEL_QUOTA_EXHAUSTED: 网页端 mode="${targetMode}" 切换后仍为 "${finalLabel}"（要求匹配 ${requiredKeywords.join("/")}）。当前菜单可见项: [${topDiscovered.join(" | ")}]`
      );
    }
    throw new Error(
      `MODEL_OPTION_NOT_FOUND: mode="${targetMode}" 要求模型匹配 [${requiredKeywords.join("/")}]，但切换后仍为 "${finalLabel}"（可能因额度接近耗尽被网页端自动切换到轻量模型）。当前菜单可见项: [${topDiscovered.join(" | ")}]`
    );
  }

  return finalLabel;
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

const UPLOAD_ERROR_TEXT_RE =
  /error|fail|unable|couldn['’]t|can['’]t|retry|try again|unsupported|失败|错误|无法|重试|上传.*失败|出错/i;
const TOAST_SELECTORS = [
  ".cdk-overlay-container mat-snack-bar-container",
  ".cdk-overlay-container [role='alert']",
  "mat-snack-bar-container",
];
const NON_REMOVE_CHIP_BTN_RE = /retry|重试|preview|open|view|预览|打开|查看/i;

function collectVisibleErrorToasts() {
  const set = new Set();
  for (const el of queryAll(TOAST_SELECTORS)) {
    if (isVisible(el)) set.add(el);
  }
  return set;
}

function detectUploadError(composerRoot, baselineToasts = null) {
  const chipErrSelectors = [
    "uploader-file-preview [class*='error']",
    "file-preview [class*='error']",
    "uploader-file-preview [aria-label*='重试']",
    "uploader-file-preview [aria-label*='Retry']",
    "file-preview [aria-label*='重试']",
    "file-preview [aria-label*='Retry']",
  ];
  const chipErr = queryFirst(chipErrSelectors, composerRoot);
  if (chipErr && isVisible(chipErr) && !isInsideChatHistory(chipErr)) {
    return normalizeText(chipErr.innerText || chipErr.getAttribute("aria-label") || "chip_error").slice(0, 120);
  }

  for (const el of queryAll(TOAST_SELECTORS)) {
    if (baselineToasts && baselineToasts.has(el)) continue;
    if (!isVisible(el)) continue;
    const text = normalizeText(el.innerText || el.textContent || "");
    if (text && UPLOAD_ERROR_TEXT_RE.test(text)) {
      return text.slice(0, 120);
    }
  }
  return "";
}

async function clearComposerAttachments(composerRoot, selectors, beforeChips, task) {
  const chipSelectors = getMergedChipSelectors(selectors);

  // 第 1 级：仅点击明确语义的删除/移除/取消按钮，避免误点芯片上的「预览」或「重试」按钮
  const exactRemoveSelectors = [
    "button[aria-label*='Remove file']",
    "button[aria-label*='移除文件']",
    "button[aria-label*='删除文件']",
    "uploader-file-preview button[aria-label*='Remove']",
    "uploader-file-preview button[aria-label*='Delete']",
    "uploader-file-preview button[aria-label*='Close']",
    "uploader-file-preview button[aria-label*='Cancel']",
    "uploader-file-preview button[aria-label*='移除']",
    "uploader-file-preview button[aria-label*='删除']",
    "uploader-file-preview button[aria-label*='取消']",
    "file-preview button[aria-label*='Remove']",
    "file-preview button[aria-label*='Delete']",
    "file-preview button[aria-label*='Close']",
    "file-preview button[aria-label*='Cancel']",
    "file-preview button[aria-label*='移除']",
    "file-preview button[aria-label*='删除']",
    "file-preview button[aria-label*='取消']",
    "uploader-file-preview button[data-test-id*='remove']",
    "uploader-file-preview button[data-test-id*='delete']",
    "uploader-file-preview button[data-test-id*='cancel']",
  ];

  const exactButtons = queryAll(exactRemoveSelectors, composerRoot).filter(
    (el) => el instanceof HTMLElement && isVisible(el) && !isInsideChatHistory(el)
  );
  for (const btn of exactButtons) {
    if (countVisibleComposerChips(composerRoot, chipSelectors) <= beforeChips) break;
    try {
      btn.click();
    } catch {
      // 忽略已卸载节点
    }
  }

  // 第 2 级：仅当精确选择器一个都未命中且芯片仍残留时，兜底扫描芯片内按钮并严格排除预览/重试按钮
  if (exactButtons.length === 0 && countVisibleComposerChips(composerRoot, chipSelectors) > beforeChips) {
    const fallbackButtons = queryAll(
      ["uploader-file-preview button", "file-preview button", "[data-test-id='file-preview'] button"],
      composerRoot
    ).filter((el) => {
      if (!(el instanceof HTMLElement) || !isVisible(el) || isInsideChatHistory(el)) return false;
      const desc = `${el.getAttribute("aria-label") || ""} ${el.innerText || ""}`;
      return !NON_REMOVE_CHIP_BTN_RE.test(desc);
    });
    for (const btn of fallbackButtons) {
      if (countVisibleComposerChips(composerRoot, chipSelectors) <= beforeChips) break;
      try {
        btn.click();
      } catch {
        // ignore
      }
      await cancellableSleep(120, task);
    }
  }

  // 尝试关闭残留的错误 snackbar（点击非重试关闭按钮 + Escape）
  const toastButtons = queryAll(["mat-snack-bar-container button", ".cdk-overlay-container mat-snack-bar-container button"]);
  for (const btn of toastButtons) {
    if (!(btn instanceof HTMLElement) || !isVisible(btn)) continue;
    const desc = `${btn.getAttribute("aria-label") || ""} ${btn.innerText || ""}`;
    if (!/retry|重试/i.test(desc)) {
      try {
        btn.click();
      } catch {
        // ignore
      }
    }
  }

  const start = Date.now();
  while (Date.now() - start < 2000) {
    assertNotAborted(task);
    if (countVisibleComposerChips(composerRoot, chipSelectors) <= beforeChips) {
      return;
    }
    await cancellableSleep(200, task);
  }
}

async function waitForAttachmentReady(
  selectors,
  composerRoot,
  textbox,
  beforeChips,
  filenameMarker,
  task,
  { detectTimeoutMs = 8000, uploadTimeoutMs = 15000, requireSendEnabled = false, baselineToasts = null } = {}
) {
  const chipSelectors = getMergedChipSelectors(selectors);
  const start = Date.now();
  let everSawChip = chipSelectors.length === 0;
  let firstChipSeenAt = everSawChip ? start : 0;
  let readySince = 0;
  let sawSpinner = false;
  let uploading = false;
  let nowChips = beforeChips;
  let nameMatched = false;
  let chipAlive = everSawChip;
  let sendBtnEnabled = false;
  let uploadErrorText = "";
  let disappearedTicks = 0;

  const inspect = () => {
    const now = Date.now();
    nowChips = countVisibleComposerChips(composerRoot, chipSelectors);
    nameMatched = filenameMarker ? composerHasFilenameMarker(composerRoot, textbox, filenameMarker) : false;
    chipAlive = chipSelectors.length === 0 ? true : nowChips > beforeChips || nameMatched;

    if (chipAlive) {
      if (!everSawChip) {
        everSawChip = true;
        firstChipSeenAt = now;
      }
      disappearedTicks = 0;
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

    uploadErrorText = detectUploadError(composerRoot, baselineToasts);
    sendBtnEnabled = Boolean(findEnabledSendButton(selectors, textbox));

    const sendGateOk = !requireSendEnabled || sendBtnEnabled;
    const allReadyNow = chipAlive && !uploading && !uploadErrorText && sendGateOk;
    // 严格要求 4 个就绪条件同时连续满足 >= 800ms，避免芯片刚挂载而 sendBtn 尚未异步置灰时抢跑
    if (allReadyNow) {
      if (!readySince) readySince = now;
    } else {
      readySince = 0;
    }
    const settled = allReadyNow && readySince > 0 && now - readySince >= 800;

    return {
      ready: settled,
      chipDetected: everSawChip,
      chipAlive,
      nameMatched,
      uploading,
      sawSpinner,
      nowChips,
      sendBtnEnabled,
      uploadErrorText,
      failureReason: "",
    };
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

    // 1. 检测到网页端显式上传错误（如 ProcessFile 报错芯片或新弹出的错误 snackbar），立即失败进入重试
    if (state.uploadErrorText) {
      return { ...state, ready: false, failureReason: "process_file_error" };
    }

    // 2. 曾挂载过附件芯片但随后消失（ProcessFile 报错被前端自动卸载），连续 2 拍确认后立即失败
    if (everSawChip && !state.chipAlive && !state.uploading) {
      disappearedTicks++;
      if (disappearedTicks >= 2) {
        return { ...state, ready: false, failureReason: "chip_disappeared" };
      }
    }

    const now = Date.now();
    // 使用不可变的 firstChipSeenAt 计算超时，防止芯片闪烁无限拉长 deadline
    const activeDeadline = everSawChip
      ? Math.max(start + uploadTimeoutMs, firstChipSeenAt + 12000)
      : sawSpinner
        ? start + uploadTimeoutMs
        : start + detectTimeoutMs;

    if (now >= activeDeadline && checks >= 3) break;
  }

  state = inspect();
  if (state.uploadErrorText) {
    return { ...state, ready: false, failureReason: "process_file_error" };
  }
  if (everSawChip && !state.chipAlive && !state.uploading) {
    return { ...state, ready: false, failureReason: "chip_disappeared" };
  }
  if (state.chipAlive && !state.uploading && (!requireSendEnabled || state.sendBtnEnabled) && !state.ready) {
    await cancellableSleep(800, task);
    assertNotAborted(task);
    state = inspect();
    if (state.chipAlive && !state.uploading && !state.uploadErrorText && (!requireSendEnabled || state.sendBtnEnabled)) {
      return { ...state, ready: true };
    }
  }
  if (state.chipAlive && !state.uploading && requireSendEnabled && !state.sendBtnEnabled) {
    return { ...state, ready: false, failureReason: "send_btn_still_disabled" };
  }
  return state;
}

async function attachBundleFileOnce(
  textbox,
  selectors,
  bundleName,
  bundleText,
  task,
  { requireSendEnabled = false, beforeChips = null } = {}
) {
  assertNotAborted(task);
  const composerRoot = findComposerRoot(textbox);
  const chipSelectors = getMergedChipSelectors(selectors);
  const baselineChips = beforeChips !== null ? beforeChips : countVisibleComposerChips(composerRoot, chipSelectors);
  // 注入前快照已存在的 toast 节点，避免前一次失败残留的 snackbar 误杀本次重试
  const baselineToasts = collectVisibleErrorToasts();
  const uploadTimeoutMs = Math.min(30000, Math.max(15000, Math.round(bundleText.length / 15)));
  const detectTimeoutMs = 8000;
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
    chipAlive: false,
    nameMatched: false,
    uploading: false,
    sawSpinner: false,
    nowChips: baselineChips,
    sendBtnEnabled: false,
    uploadErrorText: "",
    failureReason: "",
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
      baselineChips,
      marker,
      task,
      { detectTimeoutMs, uploadTimeoutMs, requireSendEnabled, baselineToasts }
    );
    assertNotAborted(task);
    if (res.ready) return { ok: true, res, tried, fileInputsCount: fileInputs.length, beforeChips: baselineChips };
    if (res.chipDetected || res.sawSpinner || res.failureReason) break;
  }

  // 2. 若 fileInput 未挂载任何附件卡片，优先尝试 DragEvent("drop")（不影响已填入输入框的文本）
  if (!res.chipDetected && !res.failureReason) {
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
      baselineChips,
      marker,
      task,
      { detectTimeoutMs, uploadTimeoutMs, requireSendEnabled, baselineToasts }
    );
    assertNotAborted(task);
    if (res.ready) return { ok: true, res, tried, fileInputsCount: fileInputs.length, beforeChips: baselineChips };
  }

  // 3. 若 drop 仍未挂载卡片，回退到 ClipboardEvent("paste")（先将光标折叠到末尾避免覆盖已填 Prompt）
  if (!res.chipDetected && !res.failureReason) {
    tried.push("paste");
    const liveBox = textbox && textbox.isConnected ? textbox : await waitForTextbox(selectors, task, 5000);
    liveBox.focus();
    try {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(liveBox);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch {
      // ignore selection failure
    }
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
      baselineChips,
      marker,
      task,
      { detectTimeoutMs, uploadTimeoutMs, requireSendEnabled, baselineToasts }
    );
    assertNotAborted(task);
    if (res.ready) return { ok: true, res, tried, fileInputsCount: fileInputs.length, beforeChips: baselineChips };
  }

  return { ok: false, res, tried, fileInputsCount: fileInputs.length, beforeChips: baselineChips };
}

async function attachBundleFileWithRetry(
  textbox,
  selectors,
  bundleName,
  bundleText,
  prompt,
  task,
  { jobId, activeMode, requireSendEnabled = false } = {}
) {
  const sizeKb = Math.max(1, Math.round(bundleText.length / 1024));
  const retryBackoffsMs = [1500, 3500];
  let lastAttempt = null;
  let liveBox = textbox;
  const chipSelectors = getMergedChipSelectors(selectors);
  // 在重试循环外一次性采样初始芯片基线，防止上一次清理失败残留的坏芯片在后续重试中不断叠加
  const initialBaselineChips = countVisibleComposerChips(findComposerRoot(liveBox), chipSelectors);

  for (let attempt = 0; attempt <= retryBackoffsMs.length; attempt++) {
    assertNotAborted(task);
    if (attempt > 0) {
      if (jobId) {
        reportProgress(jobId, `uploading_bundle [retry=${attempt}/${retryBackoffsMs.length}]`, activeMode);
      }
      await cancellableSleep(retryBackoffsMs[attempt - 1], task);
      assertNotAborted(task);
      liveBox = liveBox && liveBox.isConnected ? liveBox : await waitForTextbox(selectors, task, 5000);
      const retryRoot = findComposerRoot(liveBox);
      if (countVisibleComposerChips(retryRoot, chipSelectors) > initialBaselineChips) {
        await clearComposerAttachments(retryRoot, selectors, initialBaselineChips, task);
      }
      if (normalizeText(liveBox.innerText || liveBox.textContent || "") === "" && prompt) {
        fillPrompt(liveBox, prompt);
        await cancellableSleep(250, task);
      }
    }

    const composerRoot = findComposerRoot(liveBox);
    const attemptRes = await attachBundleFileOnce(liveBox, selectors, bundleName, bundleText, task, {
      requireSendEnabled,
      beforeChips: initialBaselineChips,
    });
    lastAttempt = attemptRes;
    if (attemptRes.ok) {
      return;
    }

    // 失败后立即清理残留芯片/错误提示，避免污染下一次重试或留脏状态
    await clearComposerAttachments(composerRoot, selectors, initialBaselineChips, task);
  }

  const res = lastAttempt?.res || {};
  const composerRoot = findComposerRoot(liveBox);
  const diag = [
    `attempts=${retryBackoffsMs.length + 1}`,
    `reason=${res.failureReason || (res.uploading ? "upload_timeout" : "no_chip")}`,
    `fileInputs=${lastAttempt?.fileInputsCount ?? 0}`,
    `strategies=${(lastAttempt?.tried || []).join("+") || "none"}`,
    `beforeChips=${lastAttempt?.beforeChips ?? 0}`,
    `nowChips=${res.nowChips ?? 0}`,
    `chipDetected=${res.chipDetected ? 1 : 0}`,
    `chipAlive=${res.chipAlive ? 1 : 0}`,
    `nameMatched=${res.nameMatched ? 1 : 0}`,
    `sawSpinner=${res.sawSpinner ? 1 : 0}`,
    `uploading=${res.uploading ? 1 : 0}`,
    `sendBtnEnabled=${res.sendBtnEnabled ? 1 : 0}`,
    ...(res.uploadErrorText ? [`pageErr="${res.uploadErrorText}"`] : []),
    `composerTags=${summarizeComposerTags(composerRoot)}`,
  ].join(", ");

  if (res.chipDetected && res.uploading) {
    throw new Error(
      `ATTACHMENT_UPLOAD_TIMEOUT: 附件仍在上传中（${sizeKb}KB，${diag}），已中止发送防止丢失上下文`
    );
  }
  throw new Error(
    `ATTACHMENT_UPLOAD_FAILED: 附件上传失败（${sizeKb}KB，${diag}），已清理残留并中止发送防止空发裸 Prompt`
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
      if (usePointerEvents) {
        let clientX = 0;
        let clientY = 0;
        let clickTarget = sendBtn;
        try {
          const rect = sendBtn.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            clientX = rect.left + rect.width / 2;
            clientY = rect.top + rect.height / 2;
            if (typeof document.elementFromPoint === "function") {
              const hit = document.elementFromPoint(clientX, clientY);
              if (hit instanceof HTMLElement && sendBtn.contains(hit)) {
                clickTarget = hit;
              }
            }
          }
        } catch {
          // 忽略坐标探测异常，回退到按钮本身
        }
        const pointerBase = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX,
          clientY,
          button: 0,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
        };
        const mouseBase = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX,
          clientY,
          button: 0,
        };
        clickTarget.dispatchEvent(new PointerEvent("pointerdown", { ...pointerBase, buttons: 1 }));
        clickTarget.dispatchEvent(new MouseEvent("mousedown", { ...mouseBase, buttons: 1 }));
        clickTarget.dispatchEvent(new PointerEvent("pointerup", { ...pointerBase, buttons: 0 }));
        clickTarget.dispatchEvent(new MouseEvent("mouseup", { ...mouseBase, buttons: 0 }));
      }
      sendBtn.click();
      return true;
    }
  }
  const liveBox = textbox && textbox.isConnected ? textbox : queryFirst(selectors.textbox);
  if (liveBox && liveBox instanceof HTMLElement) {
    liveBox.focus();
    try {
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(liveBox);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch {
      // 忽略选区折叠异常
    }
    const keyInit = {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      view: window,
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

  // 等待发送按钮进入可点击态（带附件时 attachBundleFileWithRetry 已做过门控，此处最多再等 6s）
  const maxReadyWaitMs = hasAttachment ? 6000 : 4000;
  const readyStart = Date.now();
  while (!findEnabledSendButton(selectors, textbox) && Date.now() - readyStart < maxReadyWaitMs) {
    assertNotAborted(task);
    await cancellableSleep(200, task);
  }
  if (!findEnabledSendButton(selectors, textbox)) {
    const liveBox = textbox && textbox.isConnected ? textbox : queryFirst(selectors.textbox);
    if (liveBox) {
      liveBox.focus();
      liveBox.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "" }));
      await cancellableSleep(300, task);
    }
  }
  if (hasAttachment && !findEnabledSendButton(selectors, textbox)) {
    const composerSend = findComposerSendButton(textbox, selectors);
    const composerRoot = findComposerRoot(textbox);
    const pageErr = detectUploadError(composerRoot);
    throw new Error(
      `ATTACHMENT_UPLOAD_FAILED: 附件阶段后发送按钮仍不可用（sendBtn=${describeButton(composerSend)}${pageErr ? `, pageErr="${pageErr}"` : ""}），已中止发送防止误走 Enter`
    );
  }

  const beforeUserCount = queryFirstGroup(selectors.userQuery || []).length;
  assertNotAborted(task);
  // 留出短暂事件循环窗口让 Angular 表单同步按钮点击处理器
  await cancellableSleep(80, task);
  assertNotAborted(task);
  triggerSend(textbox, selectors, { preferEnter: false });

  const verifyStart = Date.now();
  let nudgedTab = false;
  let nudgedState = "none";
  let nudgedPrevTabId = null;
  let stoppedDueToOcclusion = false;
  let retriedPointerClick = false;
  let retriedEnter = false;
  let retriedLateClick = false;
  let checks = 0;
  const maxVerifyMs = hasAttachment ? 14000 : 10000;
  const occludedWaitMs = hasAttachment ? 4500 : 3000;
  const isSubmissionInFlight = (allowDisabledDebounce = false) => {
    if (isMessageSent(textbox, selectors, beforeUserCount, beforeResponseCount)) return true;
    const curBtn = findComposerSendButton(textbox, selectors);
    const curRoot = findComposerRoot(textbox);
    const curSpinner = queryFirst(
      ["mat-progress-bar", "mat-spinner", "mat-progress-spinner", "[role='progressbar']", "[aria-busy='true']"],
      curRoot
    );
    if (curSpinner && isVisible(curSpinner) && !isInsideChatHistory(curSpinner)) return true;
    // 仅在首击后短窗（2.2s）内把 disabled 视作疑似提交中，避免按钮卡在 disabled 时屏蔽 4.5s/6.5s InputEvent 恢复重试
    if (allowDisabledDebounce && curBtn && isDisabled(curBtn) && !hasAttachment) return true;
    return false;
  };

  try {
    while (Date.now() - verifyStart < maxVerifyMs || checks < 6) {
      assertNotAborted(task);
      if (isMessageSent(textbox, selectors, beforeUserCount, beforeResponseCount)) {
        return;
      }

      const elapsed = Date.now() - verifyStart;
      // 若标签页在 Chrome 后台导致 Angular 提交挂起，1s 未发出即短切 active 冲刷事件队列
      if (!nudgedTab && elapsed >= 1000) {
        nudgedTab = true;
        const nudgeRes = await chrome.runtime.sendMessage({ type: "NUDGE_TAB_ACTIVE" }).catch(() => null);
        if (nudgeRes && nudgeRes.nudged) {
          nudgedState = "yes";
          if (typeof nudgeRes.prevTabId === "number") {
            nudgedPrevTabId = nudgeRes.prevTabId;
          }
          const flushStart = Date.now();
          while (Date.now() - flushStart < 900) {
            assertNotAborted(task);
            if (isMessageSent(textbox, selectors, beforeUserCount, beforeResponseCount)) {
              return;
            }
            await cancellableSleep(180, task);
          }
          if (isMessageSent(textbox, selectors, beforeUserCount, beforeResponseCount)) {
            return;
          }
        } else {
          nudgedState = nudgeRes?.ok ? "already_active" : "err";
        }
      }

      const postNudgeElapsed = Date.now() - verifyStart;
      // 窗口本身处于隐藏/遮挡态（nudge=already_active 或切 active 后仍为 hidden）时停止所有重试，避免盲目连点 4 次重复消耗配额
      if (nudgedTab && document.visibilityState === "hidden") {
        stoppedDueToOcclusion = true;
        if (postNudgeElapsed >= occludedWaitMs) {
          break;
        }
      } else {
        stoppedDueToOcclusion = false;
        if (nudgedTab && !retriedPointerClick && (postNudgeElapsed >= 2200 || checks === 4)) {
          retriedPointerClick = true;
          if (!isSubmissionInFlight(true)) {
            triggerSend(textbox, selectors, { preferEnter: false, usePointerEvents: true });
          }
        } else if (nudgedTab && !retriedEnter && (postNudgeElapsed >= 4500 || checks === 6)) {
          retriedEnter = true;
          await closeOverlayMenu(task);
          if (!isSubmissionInFlight(false)) {
            triggerSend(textbox, selectors, { preferEnter: true });
          }
        } else if (nudgedTab && !retriedLateClick && postNudgeElapsed >= 6500) {
          retriedLateClick = true;
          await closeOverlayMenu(task);
          if (!isSubmissionInFlight(false)) {
            const freshBox = textbox && textbox.isConnected ? textbox : queryFirst(selectors.textbox);
            if (freshBox && freshBox instanceof HTMLElement) {
              freshBox.focus();
              freshBox.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "" }));
              await cancellableSleep(150, task);
            }
            assertNotAborted(task);
            if (!isSubmissionInFlight(false)) {
              triggerSend(freshBox || textbox, selectors, { preferEnter: false, usePointerEvents: true });
            }
          }
        }
      }

      if (postNudgeElapsed >= maxVerifyMs && checks >= 6) break;
      await cancellableSleep(300, task);
      checks++;
    }

    // 退出循环前必须再做一次最终状态复检，防止最后一次 sleep 后消息刚好发出却误报 SEND_FAILED (boxLen=0)
    if (isMessageSent(textbox, selectors, beforeUserCount, beforeResponseCount)) {
      return;
    }
  } finally {
    if (nudgedPrevTabId !== null) {
      chrome.runtime.sendMessage({ type: "RESTORE_TAB_ACTIVE", prevTabId: nudgedPrevTabId }).catch(() => {});
    }
  }

  const nowUserCount = queryFirstGroup(selectors.userQuery || []).length;
  const nowRespCount = queryFirstGroup(selectors.responseContainer).length;
  const hasStop = Boolean(findVisibleStopButton(selectors));
  const composerSend = findComposerSendButton(textbox, selectors);
  const liveBox = textbox && textbox.isConnected ? textbox : queryFirst(selectors.textbox);
  const boxLen = liveBox ? normalizeText(liveBox.innerText || liveBox.textContent || "").length : -1;
  if (nowUserCount > beforeUserCount || nowRespCount > beforeResponseCount || hasStop || boxLen === 0) {
    return;
  }
  const overlays = document.querySelectorAll(
    ".cdk-overlay-backdrop.cdk-overlay-backdrop-showing, .cdk-overlay-pane .mat-mdc-menu-panel, .cdk-overlay-pane [role='menu']"
  ).length;
  const dialogs = document.querySelectorAll(
    "[role='dialog'], mat-dialog-container, .cdk-overlay-pane > *"
  ).length;
  const composerRoot = findComposerRoot(liveBox);
  const rootTag =
    composerRoot && composerRoot !== document && composerRoot.tagName
      ? composerRoot.tagName.toLowerCase()
      : "doc";
  const sendFullCls = composerSend
    ? `${typeof composerSend.className === "string" ? composerSend.className.trim().split(/\s+/).join(".") : ""}${composerSend.getAttribute("data-test-id") ? `@${composerSend.getAttribute("data-test-id")}` : ""}`
    : "none";
  let hitTag = "none";
  if (composerSend && composerSend instanceof HTMLElement && typeof document.elementFromPoint === "function") {
    try {
      const rect = composerSend.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        if (hit) {
          const hitTestId = hit.getAttribute?.("data-test-id") || "";
          hitTag = `${hit.tagName.toLowerCase()}${hitTestId ? `#${hitTestId}` : ""}${composerSend.contains(hit) ? "(in)" : "(OUT)"}`;
        }
      }
    } catch {
      hitTag = "err";
    }
  }
  const vis = `${document.visibilityState}/${document.hasFocus?.() ? 1 : 0}`;
  const spinner = queryFirst(
    ["mat-progress-bar", "mat-spinner", "mat-progress-spinner", "[role='progressbar']", "[aria-busy='true']"],
    composerRoot
  );
  const hasSpinner = Boolean(spinner && isVisible(spinner) && !isInsideChatHistory(spinner));

  // 确认超时后立即清空输入框和残留附件芯片，防止被节流的点击/输入回调在报错后滞后补发
  let composerCleared = false;
  try {
    const boxOk = clearTextboxDraft(liveBox);
    const chipSelectors = getMergedChipSelectors(selectors);
    if (countVisibleComposerChips(composerRoot, chipSelectors) > 0) {
      await clearComposerAttachments(composerRoot, selectors, 0, null);
    }
    composerCleared = boxOk && countVisibleComposerChips(composerRoot, chipSelectors) === 0;
  } catch {
    composerCleared = false;
  }

  const isHiddenStop = stoppedDueToOcclusion && document.visibilityState === "hidden";
  const failHeadline = isHiddenStop
    ? "SEND_FAILED: Chrome 窗口当前处于隐藏/被遮挡状态，已停止重复重试以避免多次发送（该消息可能已发出，刷新页面后可见）；请避免完全遮挡 Chrome 或设置 WindowOcclusionEnabled=0 并重启 Chrome"
    : "SEND_FAILED: 未检测到消息成功发出";

  throw new Error(
    `${failHeadline}（boxLen=${boxLen}, u=${nowUserCount}/${beforeUserCount}, r=${nowRespCount}/${beforeResponseCount}, stop=${hasStop ? 1 : 0}, cleared=${composerCleared ? 1 : 0}, sendBtn=${describeButton(composerSend)}, overlays=${overlays}, dlg=${dialogs}, spinner=${hasSpinner ? 1 : 0}, root=${rootTag}, cls=${sendFullCls}, hit=${hitTag}, vis=${vis}, nudge=${nudgedState}）`
  );
}

function getResponseBodyText(responseEl, { fast = false } = {}) {
  if (!responseEl) return "";
  const readText = (el) => (fast ? el.textContent || "" : el.innerText || el.textContent || "").trim();

  if (responseEl.matches("message-content") && !responseEl.closest("model-thoughts")) {
    return readText(responseEl);
  }
  // 严格排除 <model-thoughts> 内折叠的思考块 <message-content>，只读取真实回答正文
  const nonThoughtContents = Array.from(responseEl.querySelectorAll("message-content")).filter(
    (el) => !el.closest("model-thoughts")
  );
  if (nonThoughtContents.length > 0) {
    const joined = nonThoughtContents
      .map((el) => readText(el))
      .filter(Boolean)
      .join("\n\n")
      .trim();
    if (joined) return joined;
  }
  // 关键修复：若存在 <model-thoughts> 且尚无任何非思考正文节点，说明仍处于纯思考阶段，
  // 必须直接返回 ""；fast 巡检模式下若尚无任何非思考 <message-content> 节点也返回 ""，
  // 避免读取空响应壳内的按钮/操作栏 textContent 误判正文已开始输出
  if (responseEl.querySelector("model-thoughts") || fast) {
    return "";
  }
  const clone = responseEl.cloneNode(true);
  if (clone instanceof HTMLElement) {
    clone.querySelectorAll("model-thoughts, message-actions, button").forEach((n) => n.remove());
    return (clone.innerText || clone.textContent || "").trim();
  }
  return readText(responseEl);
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

const STREAM_PERF_STYLE_ID = "gb-stream-perf-style";

function ensureStreamPerfStyle() {
  if (document.getElementById(STREAM_PERF_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STREAM_PERF_STYLE_ID;
  style.textContent =
    "[data-gb-perf-hidden='1'] { content-visibility: hidden !important; contain-intrinsic-size: auto 320px !important; }";
  (document.head || document.documentElement)?.appendChild(style);
}

// 仅折叠旧对话轮次（index < beforeCount）的绘制开销，不影响最新一轮及输入框/停止按钮的几何检测
function markHistoryPerfHidden(selectors, beforeCount) {
  if (!beforeCount || beforeCount <= 0) return;
  ensureStreamPerfStyle();
  const resps = queryFirstGroup(selectors.responseContainer || []);
  for (let idx = 0; idx < Math.min(beforeCount, resps.length); idx++) {
    const el = resps[idx];
    if (el instanceof HTMLElement) {
      el.setAttribute("data-gb-perf-hidden", "1");
    }
  }
  const queries = queryFirstGroup(selectors.userQuery || []);
  for (let idx = 0; idx < Math.min(beforeCount, queries.length); idx++) {
    const el = queries[idx];
    if (el instanceof HTMLElement) {
      el.setAttribute("data-gb-perf-hidden", "1");
    }
  }
}

// 仅在活跃流式生成阶段（stop=1 且已生成>=600字）跳过非思考正文容器的布局绘制；
// 保持 model-response 外壳、model-thoughts、message-actions/copyButton 完全可见，停笔瞬间立刻恢复
function setActiveStreamPerfHidden(latestResponseEl, hidden) {
  if (!latestResponseEl) return;
  const contents =
    latestResponseEl.matches("message-content") && !latestResponseEl.closest("model-thoughts")
      ? [latestResponseEl]
      : Array.from(latestResponseEl.querySelectorAll("message-content")).filter(
          (el) => !el.closest("model-thoughts") && !el.querySelector("copy-button")
        );
  if (hidden) {
    ensureStreamPerfStyle();
    for (const el of contents) {
      if (el instanceof HTMLElement && el.getAttribute("data-gb-perf-hidden") !== "1") {
        el.setAttribute("data-gb-perf-hidden", "1");
        el.setAttribute("data-gb-perf-active", "1");
      }
    }
  } else {
    for (const el of contents) {
      if (el instanceof HTMLElement && el.getAttribute("data-gb-perf-active") === "1") {
        el.removeAttribute("data-gb-perf-hidden");
        el.removeAttribute("data-gb-perf-active");
      }
    }
  }
}

function cleanupAllStreamPerf() {
  document.querySelectorAll("[data-gb-perf-hidden], [data-gb-perf-active]").forEach((el) => {
    el.removeAttribute("data-gb-perf-hidden");
    el.removeAttribute("data-gb-perf-active");
  });
  document.getElementById(STREAM_PERF_STYLE_ID)?.remove();
}

function collectVisiblePageErrorSnippet(latestResponseEl) {
  const toasts = queryAll(TOAST_SELECTORS)
    .filter((el) => isVisible(el))
    .map((el) => normalizeText(el.innerText || el.textContent || ""))
    .filter(Boolean);
  if (toasts.length > 0) {
    return toasts[0].slice(0, 140);
  }
  if (latestResponseEl) {
    const errEl = latestResponseEl.querySelector("[class*='error'], [role='alert']");
    if (errEl) {
      const txt = normalizeText(errEl.innerText || errEl.textContent || "");
      if (txt) return txt.slice(0, 140);
    }
  }
  return "";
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

  const composerRoot = findComposerRoot(queryFirst(selectors.textbox));
  let lastStopVisible = false;
  markHistoryPerfHidden(selectors, beforeCount);

  // 仅监听 DOM 节点增删（移除 characterData: true），避免 85KB 流式打字时 3.3Hz 高频唤醒与页面抢 CPU；
  // 仅在尚未开始、刚停笔（stop 消失）或距上次唤醒 >= 1000ms 时唤醒
  let observer = null;
  let lastMutateWakeAt = 0;
  let lastStopProbeAt = 0;
  try {
    observer = new MutationObserver(() => {
      const now = Date.now();
      if (!started) {
        if (now - lastMutateWakeAt >= 300) {
          lastMutateWakeAt = now;
          wakeDueSleepWaiters(task, now, true);
        }
        return;
      }
      if (lastStopVisible) {
        // 先更新探测时间戳再查 DOM 几何属性，保证流式输出期间最多每 400ms 探测一次停笔状态
        if (now - lastStopProbeAt < 400) return;
        lastStopProbeAt = now;
        if (!findVisibleStopButton(selectors, composerRoot)) {
          lastMutateWakeAt = now;
          wakeDueSleepWaiters(task, now, true);
        }
        return;
      }
      if (now - lastMutateWakeAt >= 400) {
        lastMutateWakeAt = now;
        wakeDueSleepWaiters(task, now, true);
      }
    });
    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }
  } catch {
    observer = null;
  }

  try {
    while (Date.now() - start < timeoutMs) {
      assertNotAborted(task);

      const now = Date.now();
      const stopVisible = Boolean(findVisibleStopButton(selectors, composerRoot));
      lastStopVisible = stopVisible;
      const responses = queryFirstGroup(selectors.responseContainer);
      const latest = responses.length > beforeCount ? responses[responses.length - 1] : null;
      const thinkingVisible = isThinkingActive(latest, selectors);

      if (stopVisible || thinkingVisible || Boolean(latest)) {
        started = true;
      }

      // 流式巡检改用 textContent（fast: true）消除 85KB 高亮代码块的同步 Layout Reflow
      const currentText = getResponseBodyText(latest, { fast: true });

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
          const errSnippet = collectVisiblePageErrorSnippet(latest);
          throw new Error(
            `EMPTY_RESPONSE_STALLED: 网页端未处于生成态且超过 ${Math.round(EMPTY_IDLE_TIMEOUT_MS / 1000)} 秒无正文输出（resp=${responses.length}/${beforeCount}, stop=0${errSnippet ? `, pageMsg="${errSnippet}"` : ""}），可能被网页端静默中断或限流`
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
        setActiveStreamPerfHidden(latest, false);
        cleanupAllStreamPerf();
        clickVisibleStopButton(selectors);
        let partialMarkdown = "";
        try {
          partialMarkdown = latest ? extractDomAsMarkdown(latest) || currentText : currentText;
        } catch {
          partialMarkdown = currentText;
        }
        const stallErr = new Error(
          `STREAM_STALLED: Gemini 网页端正文输出已停滞超过 ${Math.round(stallTimeoutMs / 1000)} 秒（resp=${responses.length}/${beforeCount}, len=${currentText.length}, stop=1），已主动停止释放队列`
        );
        stallErr.partialMarkdown = partialMarkdown;
        throw stallErr;
      }

      // 活跃流式期间且长度 >= 600 字符时屏蔽正在生成的正文区布局重绘；一旦 stop 消失立即无条件恢复
      if (latest && stopVisible && currentText.length >= 600) {
        setActiveStreamPerfHidden(latest, true);
      } else if (latest && !stopVisible) {
        setActiveStreamPerfHidden(latest, false);
      }

      const basePhase = !started
        ? "waiting_start"
        : thinkingVisible || (stopVisible && currentText.length === 0)
          ? "thinking"
          : !stopVisible && currentText.length > 0
            ? "settling"
            : "generating";

      if (basePhase !== lastBasePhase || now - lastHeartbeatAt >= 10000) {
        lastBasePhase = basePhase;
        lastHeartbeatAt = now;
        const phase = `${basePhase} [resp=${responses.length}/${beforeCount}, len=${currentText.length}, stop=${stopVisible ? 1 : 0}, idle=${idleSec}s]`;
        reportProgress(jobId, phase, activeMode);
      }

      if (started && latest && !stopVisible && !thinkingVisible && currentText.length > 0) {
        setActiveStreamPerfHidden(latest, false);
        const scope = latest.closest("model-response") || latest;
        const copyReady = Boolean(findScopedCopyButton(scope, selectors));
        // Gemini 底部 copyButton 仅在回答彻底定稿后渲染；命中时静默窗压缩至 800ms（无 copyButton 时保留 2500ms 兜底）
        if ((copyReady && idleMs >= 800) || idleMs >= 2500) {
          assertNotAborted(task);
          return latest;
        }
      }

      // 活跃流式期间用 1000ms 节拍减少 CPU 竞争；等待开始或刚停笔收尾阶段用 400ms 尽快定稿
      const pollMs = started && stopVisible ? 1000 : 400;
      await cancellableSleep(pollMs, task);
    }

    throw new Error(
      `GENERATION_TIMEOUT: 等待 Gemini 深度思考完成超时（已超过 ${Math.round(timeoutMs / 1000)} 秒）`
    );
  } finally {
    cleanupAllStreamPerf();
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
    .trim();

  return raw || getResponseBodyText(responseEl);
}

async function extractMarkdown(latestResponseEl, selectors, task) {
  cleanupAllStreamPerf();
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

    // 仅在实际发生页面导航/重载的续聊场景等待 SPA 历史水合，同页续聊直接采样省 ~1.1s
    const shouldHydrate = msg.needsHydrate !== undefined ? Boolean(msg.needsHydrate) : Boolean(msg.isFollowUp);
    const beforeCount = shouldHydrate
      ? await waitForHistoryHydrated(selectors, task)
      : queryFirstGroup(selectors.responseContainer).length;

    if (msg.bundleText) {
      // 先填 Prompt 激活发送按钮，再上传附件，使 sendBtn 可用态成为 ProcessFile 成功的端到端真值门控
      reportProgress(jobId, "uploading_bundle", activeMode);
      assertNotAborted(task);
      textbox = await waitForTextbox(selectors, task, 5000);
      fillPrompt(textbox, msg.prompt);
      const activateStart = Date.now();
      while (!findEnabledSendButton(selectors, textbox) && Date.now() - activateStart < 3000) {
        assertNotAborted(task);
        await cancellableSleep(150, task);
      }
      if (!findEnabledSendButton(selectors, textbox)) {
        textbox.focus();
        textbox.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: "" }));
        await cancellableSleep(250, task);
      }
      const requireSendEnabled = Boolean(findEnabledSendButton(selectors, textbox));
      await attachBundleFileWithRetry(textbox, selectors, msg.bundleName, msg.bundleText, msg.prompt, task, {
        jobId,
        activeMode,
        requireSendEnabled,
      });

      reportProgress(jobId, "sending_prompt", activeMode);
      assertNotAborted(task);
      textbox = await waitForTextbox(selectors, task, 5000);
      if (normalizeText(textbox.innerText || textbox.textContent || "") === "") {
        fillPrompt(textbox, msg.prompt);
      }
    } else {
      reportProgress(jobId, "sending_prompt", activeMode);
      assertNotAborted(task);
      textbox = await waitForTextbox(selectors, task, 5000);
      fillPrompt(textbox, msg.prompt);
    }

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
      partialMarkdown: err && typeof err === "object" && typeof err.partialMarkdown === "string" ? err.partialMarkdown : undefined,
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

function isCleanHomeDom(selectors) {
  try {
    const parsed = new URL(window.location.href);
    if (!/^\/(?:u\/\d+\/)?app\/?$/.test(parsed.pathname)) return false;
  } catch {
    return false;
  }
  const userCount = queryFirstGroup(selectors?.userQuery || []).length;
  const respCount = queryFirstGroup(selectors?.responseContainer || []).length;
  if (userCount > 0 || respCount > 0) return false;
  if (findVisibleStopButton(selectors)) return false;
  const chipSelectors = getMergedChipSelectors(selectors || {});
  if (countVisibleComposerChips(document, chipSelectors) > 0) return false;
  return true;
}

function clearTextboxDraft(textbox) {
  if (!textbox || !textbox.isConnected) return true;
  if (normalizeText(textbox.innerText || textbox.textContent || "") === "") return true;
  textbox.focus();
  try {
    document.execCommand("selectAll", false);
    document.execCommand("delete", false);
  } catch {
    // 忽略选区清空异常，继续回退 DOM 重置
  }
  if (normalizeText(textbox.innerText || textbox.textContent || "") !== "") {
    textbox.innerHTML = "<p><br></p>";
    textbox.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward", data: null }));
    textbox.dispatchEvent(new Event("change", { bubbles: true }));
  }
  return normalizeText(textbox.innerText || textbox.textContent || "") === "";
}

function isExcludedNewChatCandidate(el) {
  const testId = (el.getAttribute("data-test-id") || "").toLowerCase();
  if (testId.includes("sparkle") || testId.includes("logo")) return true;
  if (el.closest("[data-test-id='side-nav-sparkle-button'], [data-test-id*='logo']")) return true;
  return false;
}

function isNewChatControlDisabled(el) {
  if (!el) return true;
  if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") return true;
  const cls = typeof el.className === "string" ? el.className : "";
  if (/\b(mat-mdc-button-disabled|mdc-button--disabled|mdc-list-item--disabled)\b/.test(cls)) return true;
  if (el.getAttribute("aria-disabled") !== "false" && /\bdisabled\b/.test(cls)) return true;
  try {
    const style = getComputedStyle(el);
    if (style.pointerEvents === "none") return true;
  } catch {
    // 忽略样式读取异常
  }
  return false;
}

function findVisibleNewChatButton(selectors) {
  const newChatSelectors =
    Array.isArray(selectors?.newChatButton) && selectors.newChatButton.length > 0
      ? selectors.newChatButton.filter((sel) => sel !== "a[href='/app']")
      : [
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
        ];
  const bySel = queryAll(newChatSelectors).find(
    (el) =>
      el instanceof HTMLElement &&
      isVisible(el) &&
      !isNewChatControlDisabled(el) &&
      !isInsideChatHistory(el) &&
      !isExcludedNewChatCandidate(el)
  );
  if (bySel) return bySel;

  const textMatched = Array.from(
    document.querySelectorAll("button, a, side-nav-action-button a, side-nav-action-button button")
  ).find((el) => {
    if (
      !(el instanceof HTMLElement) ||
      !isVisible(el) ||
      isNewChatControlDisabled(el) ||
      isInsideChatHistory(el) ||
      isExcludedNewChatCandidate(el)
    ) {
      return false;
    }
    const txt = normalizeText(el.innerText || el.getAttribute("aria-label") || "");
    return /^(发起新对话|发起新聊天|新对话|新聊天|新建对话|new chat)$/i.test(txt);
  });
  return textMatched || null;
}

async function handleNewChatSpa(selectors) {
  cleanupAllStreamPerf();
  if (findVisibleStopButton(selectors)) {
    return { ok: false, reason: "stop_button_active" };
  }
  await closeOverlayMenu(null);

  const ensureComposerClean = async () => {
    const tb = queryFirst(selectors.textbox);
    if (!tb || !isVisible(tb)) return false;
    const composerRoot = findComposerRoot(tb);
    const chipSelectors = getMergedChipSelectors(selectors);
    if (countVisibleComposerChips(composerRoot, chipSelectors) > 0) {
      await clearComposerAttachments(composerRoot, selectors, 0, null);
    }
    const textCleared = clearTextboxDraft(tb);
    return textCleared && countVisibleComposerChips(composerRoot, chipSelectors) === 0;
  };

  if (isCleanHomeDom(selectors) && findVisiblePickerButton(selectors)) {
    const cleaned = await ensureComposerClean();
    if (cleaned) {
      return { ok: true, mode: "already_clean_home" };
    }
  }

  let btn = findVisibleNewChatButton(selectors);
  if (!btn) {
    // 窄窗口/折叠侧边栏下先尝试展开左侧菜单一次再查找“新对话”按钮
    const menuToggle = queryAll([
      "button[data-test-id='side-nav-menu-button']",
      "button[aria-label*='主菜单']",
      "button[aria-label*='Main menu']",
      "button[aria-label*='菜单']",
      "button[aria-label*='Menu']",
    ]).find((el) => el instanceof HTMLElement && isVisible(el) && !isDisabled(el) && !isInsideChatHistory(el));
    if (menuToggle) {
      menuToggle.click();
      // 侧边栏展开动画期间元素可能短暂带 pointer-events: none 或 opacity: 0，短轮询最多 1.5s 等待按钮就绪
      for (let i = 0; i < 10; i++) {
        await plainSleep(150);
        btn = findVisibleNewChatButton(selectors);
        if (btn) break;
      }
    }
  }
  if (!btn) {
    const selMatched = new Set(
      queryAll(
        Array.isArray(selectors?.newChatButton) && selectors.newChatButton.length > 0
          ? selectors.newChatButton.filter((sel) => sel !== "a[href='/app']")
          : []
      )
    );
    const hints = Array.from(document.querySelectorAll("button[aria-label], a[aria-label], [data-test-id]"))
      .filter((el) => el instanceof HTMLElement && isVisible(el) && !isInsideChatHistory(el))
      .slice(0, 8)
      .map((el) => {
        const name = el.getAttribute("data-test-id") || el.getAttribute("aria-label") || "";
        if (!/new[-_\s]?chat|发起新对话|新对话|新聊天|新建对话/i.test(name)) {
          return `${el.tagName.toLowerCase()}:${name}`;
        }
        const cls = typeof el.className === "string" ? el.className.trim().split(/\s+/).join(".") : "";
        return `${el.tagName.toLowerCase()}:${name}[q=${selMatched.has(el) ? 1 : 0},d=${isNewChatControlDisabled(el) ? 1 : 0},e=${isExcludedNewChatCandidate(el) ? 1 : 0},cls=${cls}]`;
      })
      .join(",");
    return { ok: false, reason: `new_chat_button_not_found(${hints})` };
  }

  const clickedLabel = normalizeText(btn.getAttribute("data-test-id") || btn.getAttribute("aria-label") || btn.innerText || btn.tagName);
  btn.click();

  const waitStart = Date.now();
  while (Date.now() - waitStart < 4500) {
    await plainSleep(150);
    if (isCleanHomeDom(selectors) && findVisiblePickerButton(selectors)) {
      const tb = queryFirst(selectors.textbox);
      if (tb && isVisible(tb)) {
        await plainSleep(300);
        if (isCleanHomeDom(selectors)) {
          await ensureComposerClean();
          return { ok: true, mode: "spa_new_chat" };
        }
      }
    }
  }
  const u = queryFirstGroup(selectors?.userQuery || []).length;
  const r = queryFirstGroup(selectors?.responseContainer || []).length;
  const p = findVisiblePickerButton(selectors) ? 1 : 0;
  const tb = queryFirst(selectors.textbox);
  const t = tb && isVisible(tb) ? 1 : 0;
  return {
    ok: false,
    reason: `spa_switch_timeout(clicked=${clickedLabel},path=${window.location.pathname},u=${u},r=${r},p=${p},t=${t})`,
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "PING") {
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "CHECK_READY") {
    const textboxSelectors = msg.selectors?.textbox || [
      "rich-textarea div.ql-editor[contenteditable='true']",
      "div.ql-editor[contenteditable='true']",
      "div[role='textbox'][contenteditable='true']",
    ];
    const el = queryFirst(textboxSelectors);
    const textboxReady = Boolean(el && isVisible(el));
    const hasPickerSelectors = Array.isArray(msg.selectors?.modelPickerButton) && msg.selectors.modelPickerButton.length > 0;
    const pickerReady = !hasPickerSelectors || Boolean(findVisiblePickerButton(msg.selectors));
    const docComplete = document.readyState === "complete";
    sendResponse({
      ok: true,
      ready: docComplete && textboxReady && pickerReady,
      docId: DOC_INSTANCE_ID,
      href: window.location.href,
      readyState: document.readyState,
      isCleanHome: isCleanHomeDom(msg.selectors || {}),
      hasStopButton: Boolean(findVisibleStopButton(msg.selectors || {})),
    });
    return false;
  }

  if (msg.type === "NEW_CHAT_SPA") {
    handleNewChatSpa(msg.selectors || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, reason: err instanceof Error ? err.message : String(err) }));
    return true;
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
