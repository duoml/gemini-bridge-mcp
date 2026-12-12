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
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== "hidden";
}

function normalizeText(text) {
  return (text || "").replace(/\s+/g, " ").trim();
}

function matchesKeywords(text, keywords) {
  const lower = normalizeText(text).toLowerCase();
  if (!lower) return false;
  return (keywords || []).some((kw) => lower.includes(String(kw).toLowerCase()));
}

function reportProgress(jobId, phase, activeMode) {
  chrome.runtime
    .sendMessage({ type: "TASK_PROGRESS", jobId, phase, activeMode })
    .catch(() => {});
}

function clickVisibleStopButton(selectors) {
  const candidates = queryAll(selectors?.stopButton || []);
  const btn = candidates.find(
    (el) =>
      isVisible(el) &&
      !el.hasAttribute("disabled") &&
      el.getAttribute("aria-disabled") !== "true"
  );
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
  if (!keywords || keywords.length === 0) {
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

  pickerBtn.click();

  let visibleOptions = [];
  for (let i = 0; i < 12; i++) {
    await cancellableSleep(200, task);
    assertNotAborted(task);
    visibleOptions = queryAll(selectors.modelOption).filter((el) => isVisible(el));
    if (visibleOptions.length > 0) break;
  }

  if (visibleOptions.length === 0) {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    throw new Error(
      "SELECTOR_MISS_MODEL_OPTIONS: 已点击模型切换按钮，但未检测到可见菜单项，请检查 selectors.json 中的 modelOption"
    );
  }

  const matched = visibleOptions.find((el) => {
    const disabled = el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";
    if (disabled) return false;
    const text = normalizeText(el.innerText || el.getAttribute("aria-label") || "");
    return matchesKeywords(text, keywords);
  });

  if (!matched) {
    const discovered = visibleOptions
      .map((el) => normalizeText(el.innerText || el.getAttribute("aria-label") || ""))
      .filter(Boolean);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    throw new Error(
      `MODEL_OPTION_NOT_FOUND: 未找到匹配 mode="${targetMode}"（关键词: ${keywords.join("/")}）的可用选项。当前菜单可见项: [${discovered.join(" | ")}]`
    );
  }

  const chosenLabel = normalizeText(matched.innerText || matched.getAttribute("aria-label") || targetMode);
  matched.click();
  await cancellableSleep(600, task);
  assertNotAborted(task);

  const updatedBtn = findVisiblePickerButton(selectors);
  const afterLabel = updatedBtn ? normalizeText(updatedBtn.innerText || "") : "";
  return afterLabel || chosenLabel;
}

async function attachBundleFile(textbox, selectors, bundleName, bundleText, task) {
  assertNotAborted(task);
  const file = new File([bundleText], bundleName || "context-bundle.md", {
    type: "text/markdown",
  });
  const dt = new DataTransfer();
  dt.items.add(file);

  const fileInput = queryFirst(selectors.fileInput);
  if (fileInput instanceof HTMLInputElement) {
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    await cancellableSleep(1500, task);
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
  await cancellableSleep(1800, task);
  assertNotAborted(task);
}

function fillPrompt(textbox, prompt) {
  textbox.focus();
  const ok = document.execCommand("insertText", false, prompt);
  if (!ok || !textbox.textContent?.trim()) {
    textbox.textContent = prompt;
    textbox.dispatchEvent(new InputEvent("input", { bubbles: true, data: prompt }));
  }
}

async function clickSendOrEnter(textbox, selectors, task) {
  await cancellableSleep(350, task);
  assertNotAborted(task);
  const sendBtn = queryFirst(selectors.sendButton);
  if (sendBtn && !sendBtn.hasAttribute("disabled") && sendBtn.getAttribute("aria-disabled") !== "true") {
    sendBtn.click();
    return;
  }
  textbox.focus();
  textbox.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      bubbles: true,
      cancelable: true,
    })
  );
}

async function waitForGenerationComplete(jobId, beforeCount, selectors, timeoutMs, activeMode, task) {
  const start = Date.now();
  let started = false;
  let lastText = "";
  let lastChangeAt = Date.now();
  let lastHeartbeatAt = Date.now();

  while (Date.now() - start < timeoutMs) {
    assertNotAborted(task);

    const stopBtn = queryFirst(selectors.stopButton);
    const stopVisible = Boolean(stopBtn && isVisible(stopBtn));
    const thinkingEl = queryFirst(selectors.thinkingIndicator);
    const thinkingVisible = Boolean(thinkingEl && isVisible(thinkingEl));
    const responses = queryAll(selectors.responseContainer);

    if (stopVisible || thinkingVisible || responses.length > beforeCount) {
      started = true;
    }

    const latest = responses.length > beforeCount ? responses[responses.length - 1] : null;
    const currentText = latest ? (latest.innerText || "").trim() : "";

    if (currentText !== lastText) {
      lastText = currentText;
      lastChangeAt = Date.now();
    }

    if (Date.now() - lastHeartbeatAt >= 15000) {
      lastHeartbeatAt = Date.now();
      const phase = !started
        ? "waiting_start"
        : thinkingVisible || (stopVisible && currentText.length === 0)
          ? "thinking"
          : "generating";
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

async function extractMarkdown(latestResponseEl, selectors) {
  document.querySelectorAll("[data-gb-copy-target='1']").forEach((el) => {
    el.removeAttribute("data-gb-copy-target");
  });

  const scope = latestResponseEl.closest("model-response") || latestResponseEl.parentElement || document;
  let copyBtn = queryFirst(selectors.copyButton, scope);
  if (!copyBtn) {
    const allCopyBtns = queryAll(selectors.copyButton, document);
    copyBtn = allCopyBtns[allCopyBtns.length - 1] || null;
  }

  if (copyBtn) {
    copyBtn.setAttribute("data-gb-copy-target", "1");
    const res = await chrome.runtime.sendMessage({ type: "EXTRACT_COPY" });
    if (res && typeof res.markdown === "string" && res.markdown.trim()) {
      return res.markdown;
    }
  }

  const contentEl = latestResponseEl.matches("message-content")
    ? latestResponseEl
    : latestResponseEl.querySelector("message-content") || latestResponseEl;
  return (contentEl.innerText || "").trim();
}

async function executeTaskAsync(msg, task) {
  const { jobId, selectors } = msg;
  try {
    reportProgress(jobId, "waiting_textbox");
    const textbox = await waitForTextbox(selectors, task);

    reportProgress(jobId, "switching_mode");
    const activeMode = await switchModelMode(msg.mode || "current", selectors, task);
    reportProgress(jobId, "mode_ready", activeMode);

    const beforeCount = queryAll(selectors.responseContainer).length;

    if (msg.bundleText) {
      reportProgress(jobId, "uploading_bundle", activeMode);
      await attachBundleFile(textbox, selectors, msg.bundleName, msg.bundleText, task);
    }

    reportProgress(jobId, "sending_prompt", activeMode);
    assertNotAborted(task);
    fillPrompt(textbox, msg.prompt);
    await clickSendOrEnter(textbox, selectors, task);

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
    const markdown = await extractMarkdown(latestEl, selectors);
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
  }
}

async function handleCancelMessage(msg) {
  const stopClicked = clickVisibleStopButton(msg.selectors);
  const matched = Boolean(currentTask && (!msg.jobId || currentTask.jobId === msg.jobId));

  if (matched) {
    abortTask(currentTask);
    // 短暂等待 executeTaskAsync 的 finally 清理 currentTask，防止下一个任务报 PAGE_BUSY
    for (let i = 0; i < 8; i++) {
      await plainSleep(60);
      if (!currentTask) break;
    }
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
    const task = {
      jobId: msg.jobId,
      aborted: false,
      abortWaiters: [],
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
