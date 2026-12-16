const DEFAULT_HUB_WS = "ws://127.0.0.1:19222/ws";
const GEMINI_HOME = "https://gemini.google.com/app";
const DEFAULT_PROXY_HOST = "127.0.0.1";
const PROXY_TYPES = ["http", "https", "socks4", "socks5"];
// 仅 Gemini 网页及其运行所需的 Google 登录、静态资源与接口域名走代理，其余流量由 PAC 设为 DIRECT。
const GEMINI_PROXY_HOSTS = [
  "gemini.google.com",
  "accounts.google.com",
  "accounts.youtube.com",
  "apis.google.com",
  "clients6.google.com",
  "ogs.google.com",
  "www.google.com",
  "content-push.googleapis.com",
  ".googleapis.com",
  ".gstatic.com",
  ".googleusercontent.com",
  ".ggpht.com",
];

let ws = null;
let pingTimer = null;
let reconnectTimer = null;
let connectionState = "disconnected";
let proxyState = { applied: false, error: "" };
let proxyApplyChain = Promise.resolve();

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

async function getProxySettings() {
  const res = await chrome.storage.local.get(["proxyEnabled", "proxyType", "proxyHost", "proxyPort"]);
  return {
    enabled: Boolean(res.proxyEnabled),
    type: PROXY_TYPES.includes(res.proxyType) ? res.proxyType : "http",
    host:
      typeof res.proxyHost === "string" && res.proxyHost.trim() ? res.proxyHost.trim() : DEFAULT_PROXY_HOST,
    port: res.proxyPort === undefined || res.proxyPort === null ? "" : String(res.proxyPort).trim(),
  };
}

function validateProxyConfig(config) {
  const type = PROXY_TYPES.includes(config.type) ? config.type : "http";
  const host = String(config.host || "").trim();
  const portText = String(config.port || "").trim();

  if (!host) {
    throw new Error("请填写代理主机，例如 127.0.0.1");
  }
  if (host.includes("://") || /[\s/?#;]/.test(host)) {
    throw new Error("代理主机只填主机名或 IP，不要带协议、路径或分号");
  }
  if (!/^[A-Za-z0-9._:\[\]-]+$/.test(host)) {
    throw new Error("代理主机格式不正确");
  }
  if (!/^\d+$/.test(portText)) {
    throw new Error("代理端口需为 1-65535 的整数");
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("代理端口需为 1-65535 的整数");
  }
  return { type, host, port: String(port) };
}

function buildPacScript(config) {
  const directiveMap = {
    http: "PROXY",
    https: "HTTPS",
    socks4: "SOCKS4",
    socks5: "SOCKS5",
  };
  const directive = directiveMap[config.type] || "PROXY";
  const pacHost = config.host.includes(":") && !config.host.startsWith("[") ? `[${config.host}]` : config.host;
  const proxy = `${directive} ${pacHost}:${config.port}`;

  return [
    `var GB_GEMINI_HOSTS = ${JSON.stringify(GEMINI_PROXY_HOSTS)};`,
    "function gbHostMatches(host, rule) {",
    "  host = String(host || '').toLowerCase();",
    "  rule = String(rule || '').toLowerCase();",
    "  var bare = rule.charAt(0) === '.' ? rule.slice(1) : rule;",
    "  if (!bare) return false;",
    "  return host === bare || (host.length > bare.length && host.slice(host.length - bare.length - 1) === '.' + bare);",
    "}",
    "function FindProxyForURL(url, host) {",
    "  for (var i = 0; i < GB_GEMINI_HOSTS.length; i++) {",
    "    if (gbHostMatches(host, GB_GEMINI_HOSTS[i])) return " + JSON.stringify(proxy) + ";",
    "  }",
    "  return 'DIRECT';",
    "}",
  ].join("\n");
}

async function clearExtensionProxy() {
  try {
    const current = await chrome.proxy.settings.get({ incognito: false });
    if (current && current.levelOfControl === "controlled_by_this_extension") {
      await chrome.proxy.settings.clear({ scope: "regular" });
    }
  } catch {
    // 代理设置可能已被系统策略或其它扩展接管，关闭时尽力清理即可
  }
}

async function applyProxyFromSettings() {
  const cfg = await getProxySettings();
  if (!cfg.enabled) {
    await clearExtensionProxy();
    proxyState = { applied: false, error: "" };
    return { ok: true, applied: false };
  }

  let normalized;
  try {
    normalized = validateProxyConfig(cfg);
  } catch (err) {
    await clearExtensionProxy();
    const error = err instanceof Error ? err.message : String(err);
    proxyState = { applied: false, error };
    return { ok: false, error };
  }

  try {
    const current = await chrome.proxy.settings.get({ incognito: false });
    if (current && current.levelOfControl === "not_controllable") {
      throw new Error("Chrome 代理设置被系统策略锁定，扩展无法接管");
    }
    await chrome.proxy.settings.set({
      value: {
        mode: "pac_script",
        pacScript: { data: buildPacScript(normalized) },
      },
      scope: "regular",
    });
    proxyState = { applied: true, error: "" };
    return { ok: true, applied: true };
  } catch (err) {
    await clearExtensionProxy();
    const error = err instanceof Error ? err.message : String(err);
    proxyState = { applied: false, error };
    return { ok: false, error };
  }
}

function queueProxyApply() {
  proxyApplyChain = proxyApplyChain.catch(() => {}).then(async () => {
    try {
      return await applyProxyFromSettings();
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      proxyState = { applied: false, error };
      return { ok: false, error };
    }
  });
  return proxyApplyChain;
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

function isGeminiHomeUrl(url) {
  if (!url || !url.startsWith("https://gemini.google.com/")) return false;
  try {
    const parsed = new URL(url);
    return parsed.pathname === "/app" || parsed.pathname === "/app/" || /^\/u\/\d+\/app\/?$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

function probeTabReady(tabId, selectors) {
  return chrome.tabs
    .sendMessage(tabId, { type: "CHECK_READY", selectors })
    .then((res) => ({
      ready: Boolean(res && res.ready),
      docId: typeof res?.docId === "string" ? res.docId : null,
      href: typeof res?.href === "string" ? res.href : "",
      readyState: typeof res?.readyState === "string" ? res.readyState : "",
      isCleanHome: Boolean(res?.isCleanHome),
      hasStopButton: Boolean(res?.hasStopButton),
    }))
    .catch(() => ({
      ready: false,
      docId: null,
      href: "",
      readyState: "",
      isCleanHome: false,
      hasStopButton: false,
    }));
}

async function navigateAndWaitComplete(
  tabId,
  actionFn,
  { timeoutMs = 35000, selectors = null, isReload = false, expectedUrl = "" } = {}
) {
  // 在导航/刷新前记录旧文档实例 ID，防止慢代理 TTFB > 5s 时早退探测误命中旧页面的 textbox
  const beforeProbe = await probeTabReady(tabId, selectors);
  const beforeDocId = beforeProbe.docId;
  const expectCleanHome = isGeminiHomeUrl(expectedUrl);
  const matchesTargetUrl = (href) =>
    expectCleanHome ? isGeminiHomeUrl(href) : !expectedUrl || href === expectedUrl;
  const isProbeSwitchReady = (res) => {
    const docChanged = beforeDocId
      ? Boolean(res.docId && res.docId !== beforeDocId)
      : res.readyState === "complete";
    const spaSwitched = Boolean(
      !isReload && expectedUrl && matchesTargetUrl(res.href) && (!expectCleanHome || res.isCleanHome)
    );
    return docChanged || spaSwitched;
  };

  return new Promise((resolve, reject) => {
    let settled = false;
    let sawLoading = false;
    let readyProbeInterval = null;
    let completeCheckTimer = null;
    let probeEpoch = 0;
    let consecutiveReady = 0;
    const clearCompleteCheck = () => {
      if (completeCheckTimer) {
        clearTimeout(completeCheckTimer);
        completeCheckTimer = null;
      }
    };
    const cleanup = () => {
      probeEpoch++;
      clearTimeout(timer);
      clearTimeout(spaFallbackTimer);
      clearTimeout(readyProbeStartTimer);
      clearCompleteCheck();
      if (readyProbeInterval) clearInterval(readyProbeInterval);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      chrome.storage.session.set({ tabNeedsReset: true }).catch(() => {});
      reject(new Error("TAB_LOAD_TIMEOUT: Gemini 页面加载超时"));
    }, timeoutMs);

    // 仅在非重载且目标 URL 与当前同源仅触发 SPA 切换时，4s 后确认 DOM 就绪且 URL/干净首页已切换才放行
    const spaFallbackTimer = setTimeout(() => {
      if (settled || sawLoading || isReload) return;
      const epoch = probeEpoch;
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError || settled || sawLoading || epoch !== probeEpoch) return;
        if (tab && tab.status === "complete") {
          void probeTabReady(tabId, selectors).then((res) => {
            if (settled || sawLoading || epoch !== probeEpoch || !res.ready) return;
            if (!matchesTargetUrl(res.href)) return;
            if (expectCleanHome && !res.isCleanHome) return;
            finishResolve();
          });
        }
      });
    }, 4000);

    // 代理抖动时第三方非关键资源可能挂起导致 tab.status 迟迟不到 complete；
    // 5.5s 起探测页面是否已切换为新文档且连续 2 拍就绪，避免 Angular 尚未水合就抢跑
    const readyProbeStartTimer = setTimeout(() => {
      if (settled) return;
      const probe = () => {
        if (settled) return;
        const epoch = probeEpoch;
        chrome.tabs.get(tabId, (tab) => {
          if (chrome.runtime.lastError || settled || epoch !== probeEpoch || !tab) return;
          if ((tab.url || "").includes("accounts.google.com")) {
            finishResolve();
            return;
          }
          void probeTabReady(tabId, selectors).then((res) => {
            if (settled || epoch !== probeEpoch) return;
            if (!res.ready || !isProbeSwitchReady(res)) {
              consecutiveReady = 0;
              return;
            }
            consecutiveReady++;
            if (consecutiveReady >= 2) {
              finishResolve();
            }
          });
        });
      };
      probe();
      readyProbeInterval = setInterval(probe, 1200);
    }, 5500);

    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId !== tabId) return;
      if (info.status === "loading") {
        sawLoading = true;
        consecutiveReady = 0;
        probeEpoch++;
        clearCompleteCheck();
        return;
      }
      if (info.status === "complete" && sawLoading) {
        // 等待 Angular 微任务与视图绑定落地并核验同 epoch 就绪状态，避免重定向或抢跑
        const epoch = probeEpoch;
        clearCompleteCheck();
        const checkReady = (retryRemaining) => {
          if (settled || epoch !== probeEpoch) return;
          void probeTabReady(tabId, selectors).then((res) => {
            if (settled || epoch !== probeEpoch) return;
            if (res.ready && isProbeSwitchReady(res)) {
              clearCompleteCheck();
              completeCheckTimer = setTimeout(() => {
                if (!settled && epoch === probeEpoch) finishResolve();
              }, 300);
              return;
            }
            if (retryRemaining > 0) {
              clearCompleteCheck();
              completeCheckTimer = setTimeout(() => checkReady(retryRemaining - 1), 600);
            }
          });
        };
        completeCheckTimer = setTimeout(() => checkReady(1), 400);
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

function waitForExistingTabComplete(tabId, { timeoutMs = 35000, selectors = null } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let readyProbeInterval = null;
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(readyProbeStartTimer);
      if (readyProbeInterval) clearInterval(readyProbeInterval);
      chrome.tabs.onUpdated.removeListener(onUpdated);
    };
    const finishResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      chrome.storage.session.set({ tabNeedsReset: true }).catch(() => {});
      reject(new Error("TAB_LOAD_TIMEOUT: Gemini 页面加载超时"));
    }, timeoutMs);

    const readyProbeStartTimer = setTimeout(() => {
      if (settled) return;
      const probe = () => {
        if (settled) return;
        chrome.tabs.get(tabId, (tab) => {
          if (chrome.runtime.lastError || settled || !tab) return;
          if ((tab.url || "").includes("accounts.google.com")) {
            finishResolve();
            return;
          }
          void probeTabReady(tabId, selectors).then((res) => {
            if (res.ready) finishResolve();
          });
        });
      };
      probe();
      readyProbeInterval = setInterval(probe, 1500);
    }, 5000);

    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === "complete") {
        finishResolve();
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError || settled) return;
      if (tab && (tab.discarded || tab.status === "unloaded")) {
        settled = true;
        cleanup();
        reject(new Error("TAB_DISCARDED"));
        return;
      }
      if (tab && tab.status === "complete") {
        finishResolve();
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

async function getOrPrepareDedicatedTab(conversationUrl, selectors = null, onDiag = null) {
  const targetUrl = conversationUrl || GEMINI_HOME;
  const sessionData = await chrome.storage.session.get(["dedicatedTabId", "tabNeedsReset"]);
  const { dedicatedTabId, tabNeedsReset } = sessionData;

  let tab = null;
  let justCreated = false;
  let navigated = false;
  let prepDiag = "unknown";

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
      navigated = true;
    }
    await chrome.storage.session.set({ dedicatedTabId: tab.id });
  }

  // 防止 Chrome Memory Saver 在后台丢弃专用标签页
  chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});

  const currentUrl = tab.url || "";

  if (justCreated) {
    prepDiag = "created_tab";
    onDiag?.(prepDiag);
    try {
      await waitForExistingTabComplete(tab.id, { selectors });
    } catch (err) {
      if (err instanceof Error && err.message === "TAB_DISCARDED") {
        onDiag?.("created_tab_discarded_reload");
        await navigateAndWaitComplete(tab.id, () => chrome.tabs.reload(tab.id), {
          selectors,
          isReload: true,
          expectedUrl: targetUrl,
        });
      } else {
        throw err;
      }
    }
  } else if (!conversationUrl) {
    // 无故障标记且已在 Gemini 页面时，优先复用意图干净的 /app 或通过 SPA“新对话”切换，避免整页刷新引发冷加载失败
    let handledViaSpa = false;
    let spaAttemptNote = tabNeedsReset ? "tab_needs_reset" : "non_gemini_url";
    if (!tabNeedsReset && currentUrl.startsWith("https://gemini.google.com/")) {
      try {
        await waitForExistingTabComplete(tab.id, { selectors, timeoutMs: 8000 });
        const spaRes = await chrome.tabs.sendMessage(tab.id, {
          type: "NEW_CHAT_SPA",
          selectors,
        });
        if (spaRes && spaRes.ok) {
          handledViaSpa = true;
          spaAttemptNote = `ok:${spaRes.mode || "spa"}`;
        } else {
          spaAttemptNote = `miss:${spaRes?.reason || "unknown"}`;
        }
      } catch (err) {
        handledViaSpa = false;
        spaAttemptNote = `err:${err instanceof Error ? err.message.slice(0, 48) : String(err)}`;
      }
    }

    if (!handledViaSpa) {
      navigated = true;
      if (isGeminiHomeUrl(currentUrl)) {
        prepDiag = `reload_home(${spaAttemptNote})`;
        onDiag?.(prepDiag);
        await navigateAndWaitComplete(tab.id, () => chrome.tabs.reload(tab.id), {
          selectors,
          isReload: true,
          expectedUrl: currentUrl || GEMINI_HOME,
        });
      } else {
        prepDiag = `update_home(${spaAttemptNote})`;
        onDiag?.(prepDiag);
        await navigateAndWaitComplete(tab.id, () => chrome.tabs.update(tab.id, { url: GEMINI_HOME }), {
          selectors,
          isReload: false,
          expectedUrl: GEMINI_HOME,
        });
      }
    } else {
      prepDiag = `spa(${spaAttemptNote})`;
      onDiag?.(prepDiag);
    }
  } else if (currentUrl !== conversationUrl) {
    navigated = true;
    prepDiag = "nav_conversation";
    onDiag?.(prepDiag);
    await navigateAndWaitComplete(tab.id, () => chrome.tabs.update(tab.id, { url: conversationUrl }), {
      selectors,
      isReload: false,
      expectedUrl: conversationUrl,
    });
  } else if (tabNeedsReset) {
    navigated = true;
    prepDiag = "reload_conversation_reset";
    onDiag?.(prepDiag);
    await navigateAndWaitComplete(tab.id, () => chrome.tabs.reload(tab.id), {
      selectors,
      isReload: true,
      expectedUrl: conversationUrl,
    });
  } else {
    prepDiag = "reuse_conversation";
    onDiag?.(prepDiag);
    try {
      await waitForExistingTabComplete(tab.id, { selectors });
    } catch (err) {
      if (err instanceof Error && err.message === "TAB_DISCARDED") {
        navigated = true;
        onDiag?.("reuse_conversation_discarded_reload");
        await navigateAndWaitComplete(tab.id, () => chrome.tabs.reload(tab.id), {
          selectors,
          isReload: true,
          expectedUrl: conversationUrl,
        });
      } else {
        throw err;
      }
    }
  }

  if (tabNeedsReset) {
    await chrome.storage.session.set({ tabNeedsReset: false });
  }

  const freshTab = await chrome.tabs.get(tab.id);
  if ((freshTab.url || "").includes("accounts.google.com")) {
    throw new Error("LOGIN_REQUIRED: 专用标签页跳转到了登录页，请在 Chrome 中手动登录 Google 账号后重试");
  }

  await waitForContentScript(tab.id);
  return { tabId: tab.id, navigated, prepDiag };
}

async function handleRunTask(msg) {
  try {
    sendWs({ type: "TASK_PROGRESS", jobId: msg.jobId, phase: "preparing_tab" });
    const { tabId, navigated } = await getOrPrepareDedicatedTab(
      msg.conversationUrl,
      msg.selectors,
      (diag) => {
        sendWs({ type: "TASK_PROGRESS", jobId: msg.jobId, phase: `preparing_tab[${diag}]` });
      }
    );
    activeJobs.set(msg.jobId, tabId);
    syncTaskTicker();

    const ack = await chrome.tabs.sendMessage(tabId, {
      type: "START_TASK",
      jobId: msg.jobId,
      prompt: msg.prompt,
      bundleName: msg.bundleName,
      bundleText: msg.bundleText,
      isFollowUp: Boolean(msg.conversationUrl),
      needsHydrate: Boolean(msg.conversationUrl && navigated),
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
  return text.replace(/\r\n/g, "\n").trim();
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

      // 大体量（50-85KB）回复在后台标签页复制序列化可能接近 1.5s，放宽至 2500ms 避免误回退 DOM 提取
      const fallbackTimer = setTimeout(() => finish(null), 2500);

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
    if (
      typeof msg.error === "string" &&
      /^(SEND_FAILED|ATTACHMENT_UPLOAD_FAILED|ATTACHMENT_UPLOAD_TIMEOUT|STREAM_STALLED|NO_GENERATION_STARTED|GENERATION_TIMEOUT)/.test(
        msg.error
      )
    ) {
      // 发送/上传/流停滞异常后标记下次自动重置标签页；EMPTY_RESPONSE_STALLED 此时 stop=0 已停稳，交由 SPA 新对话处理避免连环重载
      chrome.storage.session.set({ tabNeedsReset: true }).catch(() => {});
    }
    sendWs({
      type: "TASK_RESULT",
      jobId: msg.jobId,
      markdown: msg.markdown,
      partialMarkdown: msg.partialMarkdown,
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

  if (msg.type === "NUDGE_TAB_ACTIVE" && sender.tab?.id) {
    const tabId = sender.tab.id;
    (async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (!tab || tab.active) {
          return { ok: true, nudged: false, prevTabId: null };
        }
        const activeTabs = await chrome.tabs.query({ windowId: tab.windowId, active: true });
        const prevTabId = activeTabs[0]?.id && activeTabs[0].id !== tabId ? activeTabs[0].id : null;
        // 仅在 Chrome 窗口内短切为 active 解除后台标签页 rAF/Angular 节流，绝不调用 windows.update 抢占 OS 焦点
        await chrome.tabs.update(tabId, { active: true });
        return { ok: true, nudged: true, prevTabId };
      } catch {
        return { ok: false, nudged: false, prevTabId: null };
      }
    })().then((res) => sendResponse(res));
    return true;
  }

  if (msg.type === "RESTORE_TAB_ACTIVE") {
    if (typeof msg.prevTabId === "number" && msg.prevTabId !== sender.tab?.id) {
      chrome.tabs.update(msg.prevTabId, { active: true }).catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "POPUP_GET_STATUS") {
    (async () => {
      await proxyApplyChain.catch(() => {});
      const [settings, proxy] = await Promise.all([getSettings(), getProxySettings()]);
      sendResponse({
        state: connectionState,
        extensionId: chrome.runtime.id,
        hubWsUrl: settings.hubWsUrl,
        hasToken: Boolean(settings.token),
        proxy: {
          enabled: proxy.enabled,
          type: proxy.type,
          host: proxy.host,
          port: proxy.port,
          applied: proxyState.applied,
          error: proxyState.error,
        },
      });
    })().catch((err) =>
      sendResponse({
        state: connectionState,
        extensionId: chrome.runtime.id,
        hubWsUrl: DEFAULT_HUB_WS,
        hasToken: false,
        proxy: {
          enabled: false,
          type: "http",
          host: DEFAULT_PROXY_HOST,
          port: "",
          applied: false,
          error: err instanceof Error ? err.message : String(err),
        },
      })
    );
    return true;
  }

  if (msg.type === "POPUP_SAVE_PROXY") {
    (async () => {
      const enabled = Boolean(msg.enabled);
      let type = PROXY_TYPES.includes(msg.proxyType) ? msg.proxyType : "http";
      let host = String(msg.host || "").trim();
      let port = String(msg.port || "").trim();
      if (enabled) {
        const normalized = validateProxyConfig({ type, host, port });
        type = normalized.type;
        host = normalized.host;
        port = normalized.port;
      }
      await chrome.storage.local.set({
        proxyEnabled: enabled,
        proxyType: type,
        proxyHost: host,
        proxyPort: port,
      });
      const res = await queueProxyApply();
      sendResponse(res);
    })().catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }));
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

chrome.runtime.onInstalled.addListener(() => {
  void connectHub();
  void queueProxyApply();
});
chrome.runtime.onStartup.addListener(() => {
  void connectHub();
  void queueProxyApply();
});
void connectHub();
void queueProxyApply();
