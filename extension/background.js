const DEFAULT_HUB_WS = "ws://127.0.0.1:19222/ws";
const GEMINI_HOME = "https://gemini.google.com/app";

let ws = null;
let pingTimer = null;
let reconnectTimer = null;
let connectionState = "disconnected";

async function getSettings() {
  const res = await chrome.storage.local.get(["hubWsUrl", "token"]);
  return {
    hubWsUrl: res.hubWsUrl || DEFAULT_HUB_WS,
    token: (res.token || "").trim(),
  };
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
  const url = `${hubWsUrl}?token=${encodeURIComponent(token)}`;
  const socket = new WebSocket(url);
  ws = socket;

  socket.onopen = () => {
    connectionState = "connected";
    stopTimers();
    pingTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "ping" }));
      }
    }, 20000);
  };

  socket.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === "pong") return;
      if (msg.type === "RUN_TASK") {
        void handleRunTask(msg);
      }
    } catch {
      // 忽略无法解析的消息
    }
  };

  socket.onclose = () => {
    if (ws === socket) ws = null;
    connectionState = "disconnected";
    stopTimers();
    scheduleReconnect(5000);
  };

  socket.onerror = () => {
    connectionState = "error";
  };
}

function waitForTabComplete(tabId, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error("TAB_LOAD_TIMEOUT: Gemini 页面加载超时"));
    }, timeoutMs);

    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) return;
      if (tab && tab.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    });
  });
}

async function waitForContentScript(tabId, retries = 15) {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: "PING" });
      if (res && res.ok) return;
    } catch {
      // 内容脚本可能尚未就绪
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error("CONTENT_SCRIPT_UNREACHABLE: 请确认专用标签页停留在 https://gemini.google.com 且已登录");
}

async function getOrPrepareDedicatedTab(conversationUrl) {
  const targetUrl = conversationUrl || GEMINI_HOME;
  const { dedicatedTabId } = await chrome.storage.session.get("dedicatedTabId");

  let tab = null;
  if (dedicatedTabId) {
    try {
      tab = await chrome.tabs.get(dedicatedTabId);
    } catch {
      tab = null;
    }
  }

  if (!tab) {
    // 优先复用已打开的 Gemini 标签页，避免反复多开；否则在后台静默新建
    const existing = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
    if (existing.length > 0 && existing[0].id) {
      tab = existing[0];
    } else {
      tab = await chrome.tabs.create({ url: targetUrl, active: false });
    }
    await chrome.storage.session.set({ dedicatedTabId: tab.id });
  }

  const currentUrl = tab.url || "";
  const needNavigate = conversationUrl
    ? currentUrl !== conversationUrl
    : !currentUrl.startsWith(GEMINI_HOME) || currentUrl !== GEMINI_HOME;

  if (needNavigate) {
    await chrome.tabs.update(tab.id, { url: targetUrl });
    await waitForTabComplete(tab.id);
  } else {
    await waitForTabComplete(tab.id);
  }

  const freshTab = await chrome.tabs.get(tab.id);
  if ((freshTab.url || "").includes("accounts.google.com")) {
    throw new Error("LOGIN_REQUIRED: 专用标签页跳转到了登录页，请在 Chrome 中手动登录 Google 账号后重试");
  }

  await waitForContentScript(tab.id);
  return tab.id;
}

async function handleRunTask(msg) {
  const sendBack = (payload) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "TASK_RESULT", jobId: msg.jobId, ...payload }));
    }
  };

  try {
    const tabId = await getOrPrepareDedicatedTab(msg.conversationUrl);
    const result = await chrome.tabs.sendMessage(tabId, {
      type: "RUN_TASK",
      prompt: msg.prompt,
      bundleName: msg.bundleName,
      bundleText: msg.bundleText,
      selectors: msg.selectors,
      timeoutMs: msg.timeoutMs || 280000,
    });

    if (!result || result.error) {
      sendBack({ error: result?.error || "UNKNOWN_CONTENT_ERROR" });
    } else {
      sendBack({
        markdown: result.markdown,
        conversationUrl: result.conversationUrl,
      });
    }
  } catch (err) {
    sendBack({ error: err instanceof Error ? err.message : String(err) });
  }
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
      let captured = null;

      if (navigator.clipboard) {
        navigator.clipboard.writeText = async (text) => {
          captured = text;
        };
        navigator.clipboard.write = async (items) => {
          for (const item of items) {
            if (item.types.includes("text/plain")) {
              const blob = await item.getType("text/plain");
              captured = await blob.text();
            }
          }
        };
      }

      try {
        btn.click();
        await new Promise((r) => setTimeout(r, 250));
        return captured;
      } finally {
        btn.removeAttribute("data-gb-copy-target");
        if (navigator.clipboard) {
          if (origWriteText) navigator.clipboard.writeText = origWriteText;
          if (origWrite) navigator.clipboard.write = origWrite;
        }
      }
    },
  });
  return results?.[0]?.result ?? null;
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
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
