async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: "POPUP_GET_STATUS" });
  document.getElementById("state").textContent = res.state;
  document.getElementById("extId").textContent = res.extensionId;
  document.getElementById("hubWsUrl").value = res.hubWsUrl;
  if (res.hasToken) {
    document.getElementById("token").placeholder = "已保存（留空或重填均可）";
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

void refresh();
