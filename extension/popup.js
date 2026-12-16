const PROXY_TYPE_LABELS = {
  http: "HTTP",
  https: "HTTPS",
  socks4: "SOCKS4",
  socks5: "SOCKS5",
};

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: "POPUP_GET_STATUS" });
  document.getElementById("state").textContent = res.state;
  document.getElementById("extId").textContent = res.extensionId;
  document.getElementById("hubWsUrl").value = res.hubWsUrl;
  if (res.hasToken) {
    document.getElementById("token").placeholder = "已保存（留空或重填均可）";
  }

  const proxy = res.proxy || {};
  document.getElementById("proxyEnabled").checked = Boolean(proxy.enabled);
  document.getElementById("proxyType").value = proxy.type || "http";
  document.getElementById("proxyHost").value = proxy.host || "127.0.0.1";
  document.getElementById("proxyPort").value = proxy.port || "";

  const proxyStateEl = document.getElementById("proxyState");
  if (!proxy.enabled) {
    proxyStateEl.textContent = "未启用（直连）";
    proxyStateEl.className = "muted";
  } else if (proxy.error) {
    proxyStateEl.textContent = `应用失败：${proxy.error}`;
    proxyStateEl.className = "err";
  } else if (proxy.applied) {
    proxyStateEl.textContent = `已启用：${PROXY_TYPE_LABELS[proxy.type] || proxy.type} ${proxy.host}:${proxy.port}（仅 Gemini 域名）`;
    proxyStateEl.className = "ok";
  } else {
    proxyStateEl.textContent = "已保存，等待应用...";
    proxyStateEl.className = "muted";
  }
}

document.getElementById("saveBtn").addEventListener("click", async () => {
  const hubWsUrl = document.getElementById("hubWsUrl").value.trim();
  const token = document.getElementById("token").value.trim();
  const tip = document.getElementById("tip");
  if (!token) {
    tip.style.color = "#dc2626";
    tip.textContent = "请先粘贴 auth.json 中的 token";
    return;
  }
  await chrome.runtime.sendMessage({ type: "POPUP_SAVE_CONFIG", hubWsUrl, token });
  tip.style.color = "#059669";
  tip.textContent = "已保存，正在重连...";
  setTimeout(refresh, 800);
});

document.getElementById("bindBtn").addEventListener("click", async () => {
  const tip = document.getElementById("tip");
  tip.style.color = "#374151";
  tip.textContent = "正在写入 allowedExtensionIds 白名单...";
  const res = await chrome.runtime.sendMessage({ type: "POPUP_BIND_EXTENSION" });
  if (res && res.ok) {
    tip.style.color = "#059669";
    tip.textContent = `已绑定到白名单（共 ${res.allowedExtensionIds?.length || 1} 个）`;
  } else {
    tip.style.color = "#dc2626";
    tip.textContent = `绑定失败：${res?.error || "未知错误"}`;
  }
});

document.getElementById("saveProxyBtn").addEventListener("click", async () => {
  const tip = document.getElementById("proxyTip");
  const payload = {
    enabled: document.getElementById("proxyEnabled").checked,
    proxyType: document.getElementById("proxyType").value,
    host: document.getElementById("proxyHost").value.trim(),
    port: document.getElementById("proxyPort").value.trim(),
  };
  tip.style.color = "#374151";
  tip.textContent = "正在保存并应用...";
  const res = await chrome.runtime.sendMessage({ type: "POPUP_SAVE_PROXY", ...payload });
  if (res && res.ok) {
    tip.style.color = "#059669";
    tip.textContent = payload.enabled ? "代理已启用" : "代理已关闭";
    await refresh();
  } else {
    tip.style.color = "#dc2626";
    tip.textContent = `保存失败：${res?.error || "未知错误"}`;
  }
});

void refresh();
