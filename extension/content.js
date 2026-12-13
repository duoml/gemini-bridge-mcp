let currentTask = null;

function plainSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function cancellableSleep(ms, task) {
  if (task?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (task) {
        const idx = task.abortWaiters.indexOf(onAbort);
        if (idx >= 0) task.abortWaiters.splice(idx, 1);
      }
      resolve();
    }, ms);
    if (task) {
      task.abortWaiters.push(onAbort);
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
  return el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";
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

async function closeOverlayMenu() {
  try {
    const backdrops = Array.from(
      document.querySelectorAll(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing")
    );
    for (const backdrop of backdrops) {
      if (backdrop instanceof HTMLElement && isVisible(backdrop)) {
        backdrop.click();
        await plainSleep(150);
      }
    }

    const activeTarget = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
    activeTarget.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        keyCode: 27,
        which: 27,
        bubbles: true,
        cancelable: true,
      })
    );
    await plainSleep(150);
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
  await closeOverlayMenu();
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

  // 若仍有显示中的 CDK backdrop 再清理一次，不反点 pickerBtn
  if (document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing")) {
    await closeOverlayMenu();
  }

  const updatedBtn = findVisiblePickerButton(selectors);
  const afterLabel = updatedBtn ? normalizeText(updatedBtn.innerText || "") : "";
  if (viaSubmenu && afterLabel && !afterLabel.toLowerCase().includes(chosenPrimary.toLowerCase())) {
    return `${afterLabel} (${chosenPrimary})`;
  }
  return afterLabel || chosenPrimary;
}

async function waitForAttachmentReady(selectors, beforeChips, task, timeoutMs = 6000) {
  const chipSelectors = selectors.attachmentChip || [];
  const start = Date.now();
  let chipDetected = chipSelectors.length === 0;

  while (Date.now() - start < timeoutMs) {
    assertNotAborted(task);
    if (!chipDetected && chipSelectors.length > 0) {
      const nowChips = queryAll(chipSelectors).filter((el) => isVisible(el)).length;
      if (nowChips > beforeChips) {
        chipDetected = true;
      }
    }

    const composerArea =
      document.querySelector("input-area-v2, .input-area-container, .bottom-container") || document;
    const uploadSpinner = queryFirst(
      ["mat-progress-bar", "mat-spinner", "[role='progressbar']"],
      composerArea
    );
    const uploading = Boolean(uploadSpinner && isVisible(uploadSpinner));

    if (chipDetected && !uploading && Date.now() - start >= 800) {
      return true;
    }
    await cancellableSleep(250, task);
  }
  return chipDetected;
}

async function attachBundleFile(textbox, selectors, bundleName, bundleText, task) {
  assertNotAborted(task);
  const beforeChips = queryAll(selectors.attachmentChip || []).filter((el) => isVisible(el)).length;

  const file = new File([bundleText], bundleName || "context-bundle.md", {
    type: "text/markdown",
  });
  const dt = new DataTransfer();
  dt.items.add(file);

  const fileInput = queryFirst(selectors.fileInput);
  if (fileInput instanceof HTMLInputElement) {
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    await waitForAttachmentReady(selectors, beforeChips, task, 6000);
    assertNotAborted(task);
    return;
  }

  textbox.focus();
  const pasteEvent = new ClipboardEvent("paste", {
    bubbles: true,
    cancelable: true,
    clipboardData: dt,
  });
  textbox.dispatchEvent(pasteEvent);
  await waitForAttachmentReady(selectors, beforeChips, task, 6000);
  assertNotAborted(task);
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

function triggerSend(textbox, selectors) {
  const sendCandidates = queryAll(selectors.sendButton);
  const sendBtn = sendCandidates.find((el) => isVisible(el) && !isDisabled(el));
  if (sendBtn && sendBtn instanceof HTMLElement) {
    sendBtn.click();
    return true;
  }
  textbox.focus();
  textbox.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    })
  );
  return false;
}

async function clickSendAndVerify(textbox, selectors, beforeResponseCount, task) {
  assertNotAborted(task);
  // 发送前校验页面没有残留的正在生成态，防止误把旧生成当作本次结果
  if (findVisibleStopButton(selectors)) {
    throw new Error("PAGE_STILL_GENERATING: 检测到网页端仍有未结束的生成任务，已阻止发送以防串台");
  }

  const beforeUserCount = queryFirstGroup(selectors.userQuery || []).length;
  await cancellableSleep(350, task);
  assertNotAborted(task);
  triggerSend(textbox, selectors);

  const verifyStart = Date.now();
  let retried = false;
  while (Date.now() - verifyStart < 5000) {
    assertNotAborted(task);
    const nowUserCount = queryFirstGroup(selectors.userQuery || []).length;
    const nowRespCount = queryFirstGroup(selectors.responseContainer).length;
    const boxCleared = normalizeText(textbox.innerText || textbox.textContent || "") === "";
    const stopVisible = Boolean(findVisibleStopButton(selectors));

    if (nowUserCount > beforeUserCount || nowRespCount > beforeResponseCount || boxCleared || stopVisible) {
      return;
    }

    if (!retried && Date.now() - verifyStart >= 2200) {
      retried = true;
      triggerSend(textbox, selectors);
    }
    await cancellableSleep(250, task);
  }

  const sendCandidates = queryAll(selectors.sendButton);
  const visibleSend = sendCandidates.find((el) => isVisible(el));
  const boxLen = normalizeText(textbox.innerText || textbox.textContent || "").length;
  const hasBackdrop = Boolean(document.querySelector(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing"));
  throw new Error(
    `SEND_FAILED: 未检测到消息成功发出（boxLen=${boxLen}, sendBtn=${visibleSend ? (isDisabled(visibleSend) ? "disabled" : "enabled") : "missing"}, backdrop=${hasBackdrop ? 1 : 0}）`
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

async function waitForGenerationComplete(jobId, beforeCount, selectors, timeoutMs, activeMode, task) {
  const start = Date.now();
  let started = false;
  let lastText = "";
  let lastChangeAt = Date.now();
  let lastHeartbeatAt = Date.now();

  while (Date.now() - start < timeoutMs) {
    assertNotAborted(task);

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
      lastChangeAt = Date.now();
    }

    if (Date.now() - lastHeartbeatAt >= 15000) {
      lastHeartbeatAt = Date.now();
      const basePhase = !started
        ? "waiting_start"
        : thinkingVisible || (stopVisible && currentText.length === 0)
          ? "thinking"
          : "generating";
      const phase = `${basePhase} [resp=${responses.length}/${beforeCount}, len=${currentText.length}, stop=${stopVisible ? 1 : 0}]`;
      reportProgress(jobId, phase, activeMode);
    }

    if (
      started &&
      latest &&
      !stopVisible &&
      !thinkingVisible &&
      currentText.length > 0 &&
      Date.now() - lastChangeAt >= 3000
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

async function extractMarkdown(latestResponseEl, selectors, task) {
  document.querySelectorAll("[data-gb-copy-target='1']").forEach((el) => {
    el.removeAttribute("data-gb-copy-target");
  });

  const scope = latestResponseEl.closest("model-response") || latestResponseEl;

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
      return res.markdown;
    }
  }

  return getResponseBodyText(latestResponseEl);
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
    await clickSendAndVerify(textbox, selectors, beforeCount, task);

    reportProgress(jobId, "thinking", activeMode);
    const latestEl = await waitForGenerationComplete(
      jobId,
      beforeCount,
      selectors,
      msg.timeoutMs || 900000,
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
