#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const hubEntry = path.join(rootDir, "dist", "hub.js");
const bridgeDir = path.join(os.homedir(), ".gemini-bridge");
const configPath = path.join(bridgeDir, "config.json");
const authPath = path.join(bridgeDir, "auth.json");

function getPort() {
  if (process.env.GEMINI_BRIDGE_PORT) {
    const p = Number(process.env.GEMINI_BRIDGE_PORT);
    if (Number.isInteger(p) && p > 0) return p;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (raw && Number.isInteger(Number(raw.port)) && Number(raw.port) > 0) {
      return Number(raw.port);
    }
  } catch {
    // 使用默认端口
  }
  return 19222;
}

function readToken() {
  try {
    const raw = JSON.parse(fs.readFileSync(authPath, "utf8"));
    return typeof raw?.token === "string" ? raw.token : "";
  } catch {
    return "";
  }
}

function requestHub(port, method, reqPath, body, token = "", timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request(
      { hostname: "127.0.0.1", port, path: reqPath, method, timeout: timeoutMs, headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode || 500, data: text ? JSON.parse(text) : {} });
          } catch {
            resolve({ status: res.statusCode || 500, data: { raw: text } });
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("TIMEOUT")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function getHealth(port) {
  try {
    const res = await requestHub(port, "GET", "/health", undefined, "", 1200);
    if (res.status === 200 && res.data?.ok === true) return res.data;
    return null;
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function printHealth(prefix, health) {
  console.log(
    `[hub] ${prefix}: v${health.version || "unknown"} | pid=${health.pid ?? "?"} | http://127.0.0.1:${health.port ?? getPort()} | extensionConnected=${Boolean(health.extensionConnected)} | queue=${health.queueLength ?? 0}`
  );
}

async function stopHub(port, force) {
  const health = await getHealth(port);
  if (!health) {
    console.log(`[hub] Hub 当前未运行（端口 ${port} 空闲）。`);
    return true;
  }

  const token = readToken();
  if (!token) {
    console.error(`[hub] 未找到有效 Token（${authPath}），无法通过 /shutdown 优雅停止 PID=${health.pid}。`);
    process.exitCode = 1;
    return false;
  }

  let res;
  try {
    res = await requestHub(port, "POST", "/shutdown", { force }, token, 3000);
  } catch (err) {
    console.error(`[hub] 请求 /shutdown 失败：${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return false;
  }

  if (res.status === 409) {
    console.error(
      `[hub] Hub 正在执行任务（currentRunningJobId=${res.data.currentRunningJobId}, queueLength=${res.data.queueLength}）。请先取消任务，或附加 --force 强制停止。`
    );
    process.exitCode = 1;
    return false;
  }

  if (res.status !== 200) {
    console.error(`[hub] 优雅停止失败（HTTP ${res.status}）：${JSON.stringify(res.data)}`);
    process.exitCode = 1;
    return false;
  }

  for (let i = 0; i < 25; i++) {
    await sleep(150);
    if (!(await getHealth(port))) {
      console.log(`[hub] 已彻底退出旧 Hub（原 PID=${health.pid ?? "?"}）。`);
      return true;
    }
  }

  console.error(`[hub] 等待旧 Hub 退出超时（端口 ${port} 仍在响应）。`);
  process.exitCode = 1;
  return false;
}

async function startHub(port) {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor < 20) {
    console.error(`[hub] Node.js 版本过低（当前 ${process.version}），需要 Node.js 20 及以上。`);
    process.exitCode = 1;
    return false;
  }

  if (!fs.existsSync(hubEntry)) {
    console.error(`[hub] 未找到编译产物：${hubEntry}`);
    console.error(`[hub] 请先在项目根目录执行 npm run build（或 ./build.sh）。`);
    process.exitCode = 1;
    return false;
  }

  const existing = await getHealth(port);
  if (existing) {
    printHealth("已在运行（无需重复启动；如需冷重启请使用 restart）", existing);
    return true;
  }

  const child = spawn(process.execPath, [hubEntry], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: rootDir,
    env: process.env,
  });
  child.unref();

  let health = null;
  for (let i = 0; i < 30; i++) {
    await sleep(200);
    health = await getHealth(port);
    if (health) break;
  }

  if (!health) {
    console.error(`[hub] 冷启动失败：127.0.0.1:${port} 在 6 秒内未就绪。可运行 node dist/hub.js 查看前台报错。`);
    process.exitCode = 1;
    return false;
  }

  printHealth("冷启动成功", health);
  console.log(`[hub] Token 文件：${authPath}`);
  if (!health.extensionConnected) {
    console.log(`[hub] 提示：Chrome 扩展通常会在数秒内自动重连；如未连接，请确认 Chrome 已打开并配对 Token。`);
  }
  return true;
}

async function main() {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith("-")));
  const positional = args.filter((a) => !a.startsWith("-"));
  const action = (positional[0] || "start").toLowerCase();
  const force = flags.has("--force") || flags.has("-f");
  const port = getPort();

  if (flags.has("--help") || flags.has("-h") || action === "help") {
    console.log(
      [
        "用法：node scripts/hub.mjs [start|restart|stop|status] [--force]",
        "",
        "  start    （默认）若 Hub 未运行则后台冷启动；若已在运行则打印状态",
        "  restart  先优雅退出运行中的 Hub，再后台冷启动新实例",
        "  stop     优雅退出运行中的 Hub（有运行中任务时需加 --force）",
        "  status   查看 Hub 当前健康状态 JSON",
      ].join("\n")
    );
    return;
  }

  if (action === "status") {
    const health = await getHealth(port);
    if (!health) {
      console.log(`[hub] Hub 未运行（127.0.0.1:${port}）。`);
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(health, null, 2));
    return;
  }

  if (action === "stop") {
    await stopHub(port, force);
    return;
  }

  if (action === "restart") {
    const stopped = await stopHub(port, force);
    if (!stopped) return;
    await startHub(port);
    return;
  }

  if (action === "start") {
    await startHub(port);
    return;
  }

  console.error(`[hub] 未知命令：${action}（支持 start | restart | stop | status）`);
  process.exitCode = 1;
}

await main();
