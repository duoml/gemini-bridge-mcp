function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function queryFirst(selectors, root = document) {
  for (const sel of selectors || []) {
    const el = root.querySelector(sel);
    if (el) return el;
  }
  return null;
}

function queryAll(selectors, root = document) {
  for (const sel of selectors || []) {
    const list = Array.from(root.querySelectorAll(sel));
    if (list.length > 0) return list;
  }
  return [];
}

function isVisible(el) {
  if (!el) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== "hidden";
}

async function waitForTextbox(selectors, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const el = queryFirst(selectors.textbox);
    if (el && isVisible(el)) return el;
    await sleep(300);
  }
  throw new Error(
    "SELECTOR_MISS_TEXTBOX: 未找到 Gemini 输入框（可能未登录或网页 DOM 改版，请检查 ~/.gemini-bridge/selectors.json）"
  );
}

async function attachBundleFile(textbox, selectors, bundleName, bundleText) {
  const file = new File([bundleText], bundleName || "context-bundle.md", {
    type: "text/markdown",
  });
  const dt = new DataTransfer();
  dt.items.add(file);

  // 优先走原生 file input（若当前 DOM 已挂载）
  const fileInput = queryFirst(selectors.fileInput);
  if (fileInput instanceof HTMLInputElement) {
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(1500);
    return;
  }

  // 回退：向富文本编辑区派发 paste 事件，由 Gemini 前端接管上传
  textbox.focus();
  const pasteEvent = new ClipboardEvent("paste", {
    bubbles: true,
    cancelable: true,
    clipboardData: dt,
  });
  textbox.dispatchEvent(pasteEvent);
  await sleep(1800);
}

function fillPrompt(textbox, prompt) {
  textbox.focus();
  const ok = document.execCommand("insertText", false, prompt);
  if (!ok || !textbox.textContent?.trim()) {
    textbox.textContent = prompt;
    textbox.dispatchEvent(new InputEvent("input", { bubbles: true, data: prompt }));
  }
}

async function clickSendOrEnter(textbox, selectors) {
  await sleep(300);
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

async function waitForGenerationComplete(beforeCount, selectors, timeoutMs) {
  const start = Date.now();
  let started = false;
  let lastText = "";
  let lastChangeAt = Date.now();

  while (Date.now() - start < timeoutMs) {
    const stopBtn = queryFirst(selectors.stopButton);
    const stopVisible = Boolean(stopBtn && isVisible(stopBtn));
    const responses = queryAll(selectors.responseContainer);

    if (stopVisible || responses.length > beforeCount) {
      started = true;
    }

    if (started) {
      const latest = responses[responses.length - 1];
      const currentText = latest ? (latest.innerText || "").trim() : "";

      if (currentText !== lastText) {
        lastText = currentText;
        lastChangeAt = Date.now();
      }

      // 双信号判稳：停止按钮消失 + 存在有效文本 + 连续 1.8 秒无文本增量
      if (!stopVisible && currentText.length > 0 && Date.now() - lastChangeAt >= 1800) {
        return latest;
      }
    }

    await sleep(600);
  }

  throw new Error("GENERATION_TIMEOUT: 等待 Gemini 回复完成超时");
}

async function extractMarkdown(latestResponseEl, selectors) {
  // 先清除旧标记
  document.querySelectorAll("[data-gb-copy-target='1']").forEach((el) => {
    el.removeAttribute("data-gb-copy-target");
  });

  // 优先在最新回复块（或其父级 model-response 容器）内查找 Copy 按钮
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

  // 兜底：若主世界 Copy 拦截未命中，回退到 DOM 文本
  return (latestResponseEl.innerText || "").trim();
}

async function runTask(msg) {
  const selectors = msg.selectors;
  const textbox = await waitForTextbox(selectors);
  const beforeCount = queryAll(selectors.responseContainer).length;

  if (msg.bundleText) {
    await attachBundleFile(textbox, selectors, msg.bundleName, msg.bundleText);
  }

  fillPrompt(textbox, msg.prompt);
  await clickSendOrEnter(textbox, selectors);

  const latestEl = await waitForGenerationComplete(
    beforeCount,
    selectors,
    msg.timeoutMs || 280000
  );
  const markdown = await extractMarkdown(latestEl, selectors);

  return {
    markdown,
    conversationUrl: window.location.href,
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type === "PING") {
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "RUN_TASK") {
    runTask(msg)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ error: err instanceof Error ? err.message : String(err) }));
    return true;
  }
});
