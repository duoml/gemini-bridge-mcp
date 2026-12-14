const DEFAULT_HUB_WS = "ws://127.0.0.1:19222/ws";
const GEMINI_HOME = "https://gemini.google.com/app";

let ws = null;
let pingTimer = null;
let reconnectTimer = null;
let connectionState = "disconnected";

const activeJobs = new Map();
let taskTickTimer = null;
let pendingBindResolver = null;

function syncTaskTicker() {
  if (activeJobs.size > 0 && !taskTickTimer) {
    // 由 Service Worker 主动发送轻心跳，绕过 Chrome 后台标签页对内容脚本 setTimeout 的降频节流
    taskTickTimer = setInterval(() => {
      if (activeJobs.size === 0) {
        clearInterval(taskTickTimer);
        taskTickTimer = null;
        return;
      }
      const tabIds = new Set(activeJobs.values());
      for (const tabId of tabIds) {
        chrome.tabs.sendMessage(tabId, { type: "TASK_TICK", now: Date.now() }).catch(() => {});
      }
    }, 400);
  } else if (activeJobs.size === 0 && taskTickTimer) {
    clearInterval(taskTickTimer);
    taskTickTimer = null;
  }
}

async function getSettings() {
  const res = await chrome.storage.local.get(["hubWsUrl", "token"]);
  return {
    hubWsUrl: res.hubWsUrl || DEFAULT_HUB_WS,
    token: (res.token || "").trim(),
  };
}

function sendWs(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function stopTimers() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(delayMs = 5000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectHub();
  }, delayMs);
}

async function connectHub() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  const { hubWsUrl, token } = await getSettings();
  if (!token) {
    connectionState = "missing_token";
    return;
  }

  connectionState = "connecting";
  const extVersion = chrome.runtime.getManifest?.().version || "";
  const url = `${hubWsUrl}?token=${encodeURIComponent(token)}${extVersion ? `&extVersion=${encodeURIComponent(extVersion)}` : ""}`;
  const socket = new WebSocket(url);
  ws = socket;

  socket.onopen = () => {
    connectionState = "connected";
    stopTimers();
    pingTimer = setInterval(() => {
      sendWs({ type: "ping" });
    }, 20000);
  };

  socket.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === "pong") return;
      if (msg.type === "BIND_EXTENSION_ACK") {
        if (pendingBindResolver) {
          const resolve = pendingBindResolver;
          pendingBindResolver = null;
          resolve(msg);
        }
        return;
      }
      if (msg.type === "RUN_TASK") {
        void handleRunTask(msg);
      } else if (msg.type === "CANCEL_TASK") {
        void handleCancelTask(msg);
      }
    } catch {
      // 忽略异常消息
    }
  };

  socket.onclose = () => {
    if (ws === socket) ws = null;
    connectionState = "disconnected";
    activeJobs.clear();
    syncTaskTicker();
    if (pendingBindResolver) {
      const resolve = pendingBindResolver;
      pendingBindResolver = null;
      resolve({ ok: false, error: "EXTENSION_DISCONNECTED" });
    }
    stopTimers();
    scheduleReconnect(3000);
  };

  socket.onerror = () => {
    connectionState = "error";
  };
}

function navigateAndWaitComplete(tabId, actionFn, timeoutMs = 35000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let sawLoading = false;
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(spaFallbackTimer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("TAB_LOAD_TIMEOUT: Gemini 页面加载超时"));
    }, timeoutMs);

    // 若目标 URL 与当前同源仅触发 SPA 切换未产生 loading 事件，3.5s 后检查若已 complete 则放行
    const spaFallbackTimer = setTimeout(() => {
      if (settled || sawLoading) return;
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError || settled || sawLoading) return;
        if (tab && tab.status === "complete") {
          settled = true;
          cleanup();
          resolve();
        }
      });
    }, 3500);

    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId !== tabId) return;
      if (info.status === "loading") {
        sawLoading = true;
        return;
      }
      if (info.status === "complete" && sawLoading) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    Promise.resolve()
      .then(() => actionFn())
      .catch((err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
  });
}

function waitForExistingTabComplete(tabId, timeoutMs = 35000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("TAB_LOAD_TIMEOUT: Gemini 页面加载超时"));
    }, timeoutMs);

    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === "complete") {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError || settled) return;
      if (tab && tab.status === "complete") {
        settled = true;
        cleanup();
        resolve();
      }
    });
  });
}

async function waitForContentScript(tabId, retries = 20) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: "PING" });
      if (res && res.ok) return;
    } catch {
      // 内容脚本可能尚未就绪
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error("CONTENT_SCRIPT_UNREACHABLE: 请确认专用标签页停留在 https://gemini.google.com 且已登录");
}

async function getOrPrepareDedicatedTab(conversationUrl) {
  const targetUrl = conversationUrl || GEMINI_HOME;
  const sessionData = await chrome.storage.session.get(["dedicatedTabId", "tabNeedsReset"]);
  const { dedicatedTabId, tabNeedsReset } = sessionData;

  let tab = null;
  let justCreated = false;

  if (dedicatedTabId) {
    try {
      tab = await chrome.tabs.get(dedicatedTabId);
    } catch {
      tab = null;
    }
  }

  if (!tab) {
    const existing = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
    if (existing.length > 0 && existing[0].id) {
      tab = existing[0];
    } else {
      tab = await chrome.tabs.create({ url: targetUrl, active: false });
      justCreated = true;
    }
    await chrome.storage.session.set({ dedicatedTabId: tab.id });
  }

  // 防止 Chrome Memory Saver 在后台丢弃专用标签页
  chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});

  const currentUrl = tab.url || "";

  if (justCreated) {
    await waitForExistingTabComplete(tab.id);
  } else if (!conversationUrl) {
    // 新对话任务强制重置到干净的 GEMINI_HOME，彻底避免残留生成/串台
    if (currentUrl === GEMINI_HOME) {
      await navigateAndWaitComplete(tab.id, () => chrome.tabs.reload(tab.id));
    } else {
      await navigateAndWaitComplete(tab.id, () => chrome.tabs.update(tab.id, { url: GEMINI_HOME }));
    }
  } else if (currentUrl !== conversationUrl) {
    await navigateAndWaitComplete(tab.id, () => chrome.tabs.update(tab.id, { url: conversationUrl }));
  } else if (tabNeedsReset) {
    await navigateAndWaitComplete(tab.id, () => chrome.tabs.reload(tab.id));
  } else {
    await waitForExistingTabComplete(tab.id);
  }

  if (tabNeedsReset) {
    await chrome.storage.session.set({ tabNeedsReset: false });
  }

  const freshTab = await chrome.tabs.get(tab.id);
  if ((freshTab.url || "").includes("accounts.google.com")) {
    throw new Error("LOGIN_REQUIRED: 专用标签页跳转到了登录页，请在 Chrome 中手动登录 Google 账号后重试");
  }

  await waitForContentScript(tab.id);
  return tab.id;
}

async function handleRunTask(msg) {
  try {
    sendWs({ type: "TASK_PROGRESS", jobId: msg.jobId, phase: "preparing_tab" });
    const tabId = await getOrPrepareDedicatedTab(msg.conversationUrl);
    activeJobs.set(msg.jobId, tabId);
    syncTaskTicker();

    const ack = await chrome.tabs.sendMessage(tabId, {
      type: "START_TASK",
      jobId: msg.jobId,
      prompt: msg.prompt,
      bundleName: msg.bundleName,
      bundleText: msg.bundleText,
      isFollowUp: Boolean(msg.conversationUrl),
      mode: msg.mode || "current",
      selectors: msg.selectors,
      timeoutMs: msg.timeoutMs || 900000,
      stallTimeoutMs: msg.stallTimeoutMs || 120000,
    });

    if (!ack || !ack.accepted) {
      activeJobs.delete(msg.jobId);
      syncTaskTicker();
      sendWs({
        type: "TASK_RESULT",
        jobId: msg.jobId,
        error: ack?.error || "TASK_REJECTED: 内容脚本未接受任务",
      });
    }
  } catch (err) {
    activeJobs.delete(msg.jobId);
    syncTaskTicker();
    sendWs({
      type: "TASK_RESULT",
      jobId: msg.jobId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function handleCancelTask(msg) {
  const jobId = msg.jobId;
  let tabId = activeJobs.get(jobId);
  activeJobs.delete(jobId);
  syncTaskTicker();

  if (!tabId) {
    const { dedicatedTabId } = await chrome.storage.session.get("dedicatedTabId");
    tabId = dedicatedTabId;
  }

  if (!tabId) {
    sendWs({
      type: "CANCEL_ACK",
      jobId,
      stopClicked: false,
      note: "NO_ACTIVE_TAB",
    });
    return;
  }

  try {
    const res = await chrome.tabs.sendMessage(tabId, {
      type: "CANCEL_TASK",
      jobId,
      selectors: msg.selectors,
    });
    const stopClicked = Boolean(res?.stopClicked);
    if (!stopClicked) {
      // 未命中网页停止按钮时标记并强制刷新标签页，物理中断失控生成，防止后续任务串台
      await chrome.storage.session.set({ tabNeedsReset: true });
      sendWs({
        type: "CANCEL_ACK",
        jobId,
        stopClicked: false,
        note: `${res?.note || "ABORTED_NO_STOP_BUTTON"}_TAB_RELOADED`,
      });
      chrome.tabs.reload(tabId).catch(() => {});
      return;
    }

    sendWs({
      type: "CANCEL_ACK",
      jobId,
      stopClicked: true,
      note: res?.note,
    });
  } catch (err) {
    await chrome.storage.session.set({ tabNeedsReset: true });
    sendWs({
      type: "CANCEL_ACK",
      jobId,
      stopClicked: false,
      note: err instanceof Error ? err.message : String(err),
    });
    chrome.tabs.reload(tabId).catch(() => {});
  }
}

function normalizeExtractedMarkdown(text) {
  if (typeof text !== "string") return null;
  return text
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function extractMarkdownFromMainWorld(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: async () => {
      const btn = document.querySelector("[data-gb-copy-target='1']");
      if (!btn || !(btn instanceof HTMLElement)) return null;

      const origWriteText = navigator.clipboard?.writeText?.bind(navigator.clipboard);
      const origWrite = navigator.clipboard?.write?.bind(navigator.clipboard);
      const origExecCommand = document.execCommand?.bind(document);

      let resolveCaptured = null;
      const capturedPromise = new Promise((resolve) => {
        resolveCaptured = resolve;
      });
      const finish = (val) => {
        if (resolveCaptured) {
          const fn = resolveCaptured;
          resolveCaptured = null;
          fn(val);
        }
      };

      const onCopy = (e) => {
        try {
          if (e.clipboardData && typeof e.clipboardData.setData === "function") {
            const origSetData = e.clipboardData.setData.bind(e.clipboardData);
            e.clipboardData.setData = (format, data) => {
              if (format === "text/plain" && typeof data === "string" && data.trim()) {
                finish(data);
              }
              return origSetData(format, data);
            };
          }
          const selText = window.getSelection?.()?.toString();
          if (selText && selText.trim()) {
            setTimeout(() => finish(selText), 0);
          }
        } catch {
          // 忽略剪贴板事件拦截异常
        }
      };
      document.addEventListener("copy", onCopy, true);

      if (navigator.clipboard) {
        navigator.clipboard.writeText = async (text) => {
          finish(typeof text === "string" ? text : String(text || ""));
        };
        navigator.clipboard.write = async (items) => {
          for (const item of items) {
            if (item.types.includes("text/plain")) {
              const blob = await item.getType("text/plain");
              finish(await blob.text());
              return;
            }
          }
          finish(null);
        };
      }

      if (origExecCommand) {
        document.execCommand = (cmd, ...args) => {
          if (String(cmd).toLowerCase() === "copy") {
            const selText = window.getSelection?.()?.toString();
            if (selText && selText.trim()) {
              finish(selText);
              return true;
            }
          }
          return origExecCommand(cmd, ...args);
        };
      }

      const fallbackTimer = setTimeout(() => finish(null), 1500);

      try {
        btn.click();
        return await capturedPromise;
      } finally {
        clearTimeout(fallbackTimer);
        document.removeEventListener("copy", onCopy, true);
        btn.removeAttribute("data-gb-copy-target");
        if (origExecCommand) document.execCommand = origExecCommand;
        if (navigator.clipboard) {
          if (origWriteText) navigator.clipboard.writeText = origWriteText;
          if (origWrite) navigator.clipboard.write = origWrite;
        }
      }
    },
  });
  return normalizeExtractedMarkdown(results?.[0]?.result ?? null);
}

chrome.tabs.onRemoved.addListener((removedTabId) => {
  for (const [jobId, tabId] of activeJobs.entries()) {
    if (tabId === removedTabId) {
      activeJobs.delete(jobId);
      syncTaskTicker();
      sendWs({
        type: "TASK_RESULT",
        jobId,
        error: "TAB_CLOSED: 任务执行期间 Gemini 专用标签页被关闭",
      });
    }
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "TASK_PROGRESS" && msg.jobId) {
    sendWs({
      type: "TASK_PROGRESS",
      jobId: msg.jobId,
      phase: msg.phase,
      activeMode: msg.activeMode,
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "TASK_RESULT" && msg.jobId) {
    activeJobs.delete(msg.jobId);
    syncTaskTicker();
    sendWs({
      type: "TASK_RESULT",
      jobId: msg.jobId,
      markdown: msg.markdown,
      conversationUrl: msg.conversationUrl,
      activeMode: msg.activeMode,
      error: msg.error,
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "EXTRACT_COPY" && sender.tab?.id) {
    extractMarkdownFromMainWorld(sender.tab.id)
      .then((markdown) => sendResponse({ markdown }))
      .catch(() => sendResponse({ markdown: null }));
    return true;
  }

  if (msg.type === "POPUP_GET_STATUS") {
    getSettings().then((settings) => {
      sendResponse({
        state: connectionState,
        extensionId: chrome.runtime.id,
        hubWsUrl: settings.hubWsUrl,
        hasToken: Boolean(settings.token),
      });
    });
    return true;
  }

  if (msg.type === "POPUP_BIND_EXTENSION") {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      sendResponse({ ok: false, error: "扩展尚未连接到 Hub，请先保存 Token 并建立连接" });
      return false;
    }
    if (pendingBindResolver) {
      sendResponse({ ok: false, error: "已有绑定请求正在处理，请稍候" });
      return false;
    }
    const timer = setTimeout(() => {
      if (pendingBindResolver) {
        pendingBindResolver = null;
        sendResponse({ ok: false, error: "绑定超时，请确认 Hub 为 0.5.0+" });
      }
    }, 3000);
    pendingBindResolver = (ack) => {
      clearTimeout(timer);
      sendResponse(ack);
    };
    sendWs({ type: "BIND_EXTENSION_ID" });
    return true;
  }

  if (msg.type === "POPUP_SAVE_CONFIG") {
    chrome.storage.local
      .set({ hubWsUrl: msg.hubWsUrl || DEFAULT_HUB_WS, token: (msg.token || "").trim() })
      .then(() => {
        if (ws) ws.close();
        ws = null;
        return connectHub();
      })
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }
});

chrome.alarms.create("hub-keepalive", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "hub-keepalive") {
    void connectHub();
  }
});

chrome.runtime.onInstalled.addListener(() => void connectHub());
chrome.runtime.onStartup.addListener(() => void connectHub());
void connectHub();
