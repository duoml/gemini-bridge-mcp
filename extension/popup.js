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
  if (!token) {
    document.getElementById("tip").textContent = "请先粘贴 auth.json 中的 token";
    return;
  }
  await chrome.runtime.sendMessage({ type: "POPUP_SAVE_CONFIG", hubWsUrl, token });
  document.getElementById("tip").textContent = "已保存，正在重连...";
  setTimeout(refresh, 800);
});

void refresh();
