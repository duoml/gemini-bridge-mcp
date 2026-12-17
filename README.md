# Gemini Bridge MCP

通过本地 MCP 服务把 Gemini 接入 Agent IDE（如 Antigravity），把架构设计、代码分析、长文档推理等任务交给 Gemini 完成。任务交给 Gemini 网页端处理，使用网页端的订阅额度，支持深度思考等长耗时任务，并且可以随时中止。

## 特性

- **零重依赖**：服务端只有 3 个运行时依赖，不需要 Playwright，也没有需要原生编译的包。
- **macOS / Windows 通用**：两端使用同一套代码，运行数据统一保存在 `~/.gemini-bridge/`。
- **选择器可热修**：内置主流 Gemini 网页控件选择器（含“思考等级”二级子菜单）；网页改版时只需修改 `selectors.json`，不用改代码或重新编译。
- **扩展端免打包**：Chrome 扩展使用原生 JS，修改后重新加载扩展即可生效。
- **可选 Gemini 专属代理**：Chrome 扩展内置按域名分流的代理开关（HTTP / HTTPS / SOCKS5 / SOCKS4），仅 Gemini 网页及其必要 Google 域名走代理，其他网站直连；无需开启系统或全局代理。
- **自动版本对齐与冷启动脚本**：MCP 端检测到空闲旧版 Hub 会自动平滑重启；同时提供跨平台 Hub 启停脚本，支持彻底退出后一键冷启动。

## 工作方式

```
MCP 客户端（Antigravity 等）
  │ stdio
  ▼
mcp-stdio.js ──HTTP──▶ 本地 Hub（127.0.0.1:19222，FIFO 串行队列）
                            │ WebSocket
                            ▼
                      Chrome 扩展 ──▶ Gemini 网页标签页
```

- 调用工具时，MCP 进程会先检测本地 Hub，Hub 未运行则在后台自动拉起；若检测到 Hub 版本与当前 MCP 不一致且处于空闲态，会自动调用 `/shutdown` 平滑重启到新版本。Hub 是单实例，多个客户端共用同一个。
- 任务在 Hub 中排队，按先后顺序逐个交给扩展处理。同一时间只有一个任务占用 Gemini 标签页。
- 扩展复用或新建一个 Gemini 标签页（每次新对话都会优先通过页面内 SPA “新对话”或零刷新复用干净 `/app` 状态，仅在异常兜底时强制重载，既防串台又避免冷加载失败），把本地文件打包成 Markdown 上传，填入提示词并发送，等回复结束后通过对应回复容器内的 Copy 按钮取出原生 Markdown。
- 执行过程中，扩展会定期上报任务阶段（例如准备标签页、生成状态 `[resp=1/0, len=..., stop=1]`），`gemini_poll` 返回进度时带有当前阶段、已用时间和打包摘要。
- 回复的开头会标注使用的模式、已用时间、对话 URL 和文件打包摘要（`[bundled: ...]`，跨 `gemini_poll` 轮询保留），其中对话 URL 可以作为 `conversation_url` 参数续接这段对话。
- 同步等待超过 `wait_seconds` 时，工具会先返回 `job_id`，之后用 `gemini_poll` 获取结果。
- 任务执行过程中可以调用 `gemini_cancel` 中止。中止运行中的任务时，扩展会点击网页上的停止按钮（未命中停止按钮时强制刷新标签页兜底），确保页面锁释放后再执行队列中的下一个任务。

## 目录结构

```
gemini-bridge-mcp/
├── build.sh                  # 一键同步依赖并编译（macOS / Linux / Git Bash）
├── start-hub.sh              # 本地 Hub 启动/重启/停止脚本（macOS / Linux / Git Bash）
├── start-hub.cmd             # 本地 Hub 启动/重启/停止脚本（Windows CMD / PowerShell）
├── package.json
├── tsconfig.json
├── scripts/
│   └── hub.mjs               # 跨平台 Hub 管理脚本（start / restart / stop / status）
├── skills/
│   └── gemini-bridge-thinking/
│       └── SKILL.md          # Antigravity 配套路由与使用规范 Skill
├── src/
│   ├── config.ts             # 跨平台配置目录、Token、默认选择器与热加载
│   ├── bundler.ts            # 目录打包、防 OOM/二进制过滤、密钥脱敏、git diff 采集与截断
│   ├── hub.ts                # 单实例本地 Hub（HTTP + WS + FIFO 队列 + Job 管理 + /shutdown）
│   └── mcp-stdio.ts          # 薄 stdio MCP 入口（自动拉起/版本对齐 Hub，暴露 5 个工具）
└── extension/
    ├── manifest.json
    ├── background.js         # WS 保活重连、专用标签页管理、MAIN 世界剪贴板拦截、白名单绑定
    ├── content.js            # 文件粘贴上传、状态机判稳、DOM 驱动与二级模式切换
    ├── popup.html            # Token 填写、可选代理设置、状态展示、Extension ID 一键绑定白名单
    └── popup.js
```

## 快速开始

### 1. 环境要求

- Node.js 20 及以上
- Chrome，并在其中登录 Gemini 网页版

### 2. 构建项目

macOS / Linux / Git Bash：

```bash
git clone https://github.com/duoml/gemini-bridge-mcp.git
cd gemini-bridge-mcp
./build.sh
```

Windows（PowerShell / CMD，若系统策略限制 `npm.ps1` 请使用 `npm.cmd`）：

```powershell
git clone https://github.com/duoml/gemini-bridge-mcp.git
cd gemini-bridge-mcp
npm.cmd install
npm.cmd run build
```

编译产物输出到 `dist/`。

### 3. 启动 Hub 并查看 Token（含彻底退出后冷启动脚本）

运行数据保存在 `~/.gemini-bridge/` 下，缺少的文件会在用到时自动生成：

| 文件 | 内容 | 生成时机 |
| --- | --- | --- |
| `auth.json` | Hub 的访问 Token | 首次启动 Hub |
| `config.json` | 端口、扩展白名单、请求间隔、任务超时、空闲退出 | 首次启动 Hub |
| `selectors.json` | Gemini 网页的 CSS 选择器 | 首次向扩展下发任务 |

使用内置的 Hub 管理脚本完成冷启动、重启、停止或状态查看：

macOS / Linux / Git Bash：

```bash
./start-hub.sh            # 冷启动后台 Hub（若已在运行则仅输出状态）
./start-hub.sh restart    # 彻底退出旧 Hub 后重新冷启动（升级代码后常用）
./start-hub.sh stop       # 优雅退出 Hub（有运行中任务时加 --force）
./start-hub.sh status     # 查看 Hub 健康状态 JSON
cat ~/.gemini-bridge/auth.json
```

Windows（PowerShell / CMD）：

```powershell
.\start-hub.cmd           # 冷启动后台 Hub（若已在运行则仅输出状态）
.\start-hub.cmd restart   # 彻底退出旧 Hub 后重新冷启动
.\start-hub.cmd stop      # 优雅退出 Hub（有运行中任务时加 --force）
.\start-hub.cmd status    # 查看 Hub 健康状态 JSON
Get-Content "$env:USERPROFILE\.gemini-bridge\auth.json"
```

也可以通过 npm 脚本或直接用 node 调用：

```bash
node scripts/hub.mjs start     # 等价于 npm run hub:start
node scripts/hub.mjs restart   # 等价于 npm run hub:restart
node scripts/hub.mjs stop      # 等价于 npm run hub:stop
node scripts/hub.mjs status    # 等价于 npm run hub:status
```

> 说明：平时即使手动 `stop` 彻底退出 Hub（或系统重启后），下次 MCP 客户端调用任意工具时也会自动冷拉起 Hub；但**首次配对 Chrome 扩展**、**系统重启后希望扩展提前在线**、或**编译升级后希望立刻切换新 Hub** 时，直接执行上述脚本即可。

### 4. 在 Chrome 中加载扩展并配对

1. 打开 `chrome://extensions/`，开启右上角的“开发者模式”。
2. 点击“加载已解压的扩展程序”，选择本项目的 `extension/` 目录。
3. 点击工具栏中的 Gemini Bridge 图标，把 `auth.json` 中的 `token` 粘贴到输入框，点击“保存并重连”。状态显示 `connected` 即配对成功。
4. （推荐）配对成功后，在扩展弹窗中直接点击 **“绑定 ID 到白名单”**，自动将当前 Extension ID 写入 `~/.gemini-bridge/config.json` 的 `allowedExtensionIds`（也可手动编辑该文件）。

#### 可选：为 Gemini 配置专属代理

如果访问 Gemini 网页需要代理，但不想开启系统全局代理或 TUN：

1. 在扩展弹窗底部勾选 **“启用代理”**，选择本地代理类型（HTTP / HTTPS / SOCKS5 / SOCKS4），填写本地代理主机和端口，点击 **“保存代理设置”**。
2. 扩展会通过 Chrome 的 PAC 代理设置，只让 Gemini 相关域名走代理，包括 `gemini.google.com`、Google 登录、静态资源（`gstatic.com` / `googleusercontent.com`）及接口（`googleapis.com` 等）；其他网站保持直连。
3. 关闭开关并保存后会清除扩展设置的代理，恢复 Chrome 默认/系统代理。

注意：

- 这是 Chrome 内的按域名分流，不是系统级代理；Chrome 关闭或扩展被禁用时不会生效。
- 如果本地 VPN 客户端开启了全局 TUN/系统代理，仍可能接管全部流量；请关闭全局模式或 TUN，改用客户端提供的本地 HTTP / SOCKS 端口（例如 Clash 的 mixed-port）。
- 仅支持无认证的本地代理端口；如果代理需要用户名密码，请使用客户端提供的无认证本地端口。
- 开启后会接管当前 Chrome 配置的代理设置（非 Gemini 域名由 PAC 设为直连），若同时使用其他代理扩展可能发生冲突；不需要时请关闭此开关。

### 5. 接入 MCP 客户端（及可选配套 Skill）

以 Antigravity 为例，在全局 `mcp_config.json` 中添加服务：

- macOS / Linux：`~/.gemini/config/mcp_config.json`
- Windows：`%USERPROFILE%\.gemini\config\mcp_config.json`（保存为无 BOM 的 UTF-8）

macOS / Linux：

```json
{
  "mcpServers": {
    "gemini-bridge": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/gemini-bridge-mcp/dist/mcp-stdio.js"]
    }
  }
}
```

`command` 需要填 node 的绝对路径，可以用 `which node` 查看。

Windows：

```json
{
  "mcpServers": {
    "gemini-bridge": {
      "command": "node",
      "args": ["C:\\path\\to\\gemini-bridge-mcp\\dist\\mcp-stdio.js"]
    }
  }
}
```

**（可选）安装 Antigravity Skill**：将 `skills/gemini-bridge-thinking/SKILL.md` 复制到 `~/.gemini/config/skills/gemini-bridge-thinking/SKILL.md`，即可启用智能路由、零预读传文件与异步轮询规范。

其他支持 stdio 的 MCP 客户端按相同的方式配置即可。

### 6. 验收测试

在 MCP 客户端中刷新 MCP Servers，然后依次执行：

1. 调用 `gemini_health`，确认 `ok: true`、`extensionConnected: true`、`versionMatch: true`。
2. 调用 `gemini_ask`，传入项目里的 1 个文件，观察 Chrome 后台标签页自动完成上传与回复，并返回 `[bundled: ...]` 摘要。
3. 发送一个耗时较长的任务，在它返回 `job_id` 后调用 `gemini_cancel`，确认 Gemini 标签页的生成立即停止。再发送一个新任务，确认可以正常执行且无串台。

## 工具说明

| 工具 | 用途 |
| --- | --- |
| `gemini_ask` | 把任务发给 Gemini，可以附带本地文件或目录作为上下文，也可以续接已有的网页对话 |
| `gemini_review` | 采集 Git 仓库的 diff 交给 Gemini 做代码审查，可以附加参考文件 |
| `gemini_poll` | 查询任务的最新进度或最终结果 |
| `gemini_cancel` | 中止正在网页端执行的任务，也可以同时取消队列中排队的任务 |
| `gemini_health` | 查看本地 Hub 版本、进程 PID、当前运行任务、队列长度和 Chrome 扩展的连接状态 |

### gemini_ask

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `prompt` | 是 | 发给 Gemini 的完整任务指令 |
| `files` | 否 | 需要打包上传的本地文件或目录，填绝对路径 |
| `mode` | 否 | 网页端的模式：`current`（默认，保持当前模式）、`thinking`（深度思考）、`pro`（Pro 模式）、`fast`（快速模式） |
| `conversation_url` | 否 | 要续接的 Gemini 网页对话 URL |
| `wait_seconds` | 否 | 本次同步等待的秒数，范围 5–600，默认 165（收到回复立即返回）。超时后转为异步任务 |
| `timeout_seconds` | 否 | 任务的总超时上限，范围 60–1800，默认 900 秒（15 分钟） |
| `save_to` | 否 | 单文件代码直出落盘绝对路径（强制单代码块协议，直接写入目标源码文件并仅返回回执） |
| `save_raw_to` | 否 | 长回答完整 Markdown 原文直出落盘绝对路径（不加代码块约束，直接把完整分析/报告写入该文件并仅返回回执与带行号标题大纲；未传时超长回复由 Hub 自动落盘到 `~/.gemini-bridge/responses/`） |
| `save_dir` | 否 | 多文件代码直出落盘根目录绝对路径（附加 `=== FILE: ... ===` 协议，校验路径后批量落盘） |

`thinking`、`pro` 和 `fast` 三种模式已内置默认选择器与关键词（兼容 Gemini 一级模型菜单及“思考等级”二级子菜单）；如果遇到账号 UI 差异，可通过 `~/.gemini-bridge/selectors.json` 热修。

### gemini_review

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `repo_path` | 是 | Git 仓库的本地绝对路径 |
| `diff_range` | 否 | `git diff` 的范围，例如 `main...HEAD`，默认对比 `HEAD` |
| `focus` | 否 | 审查侧重点，默认检查逻辑缺陷、边界条件、性能风险与并发安全问题 |
| `extra_files` | 否 | 补充上下文的文件或目录 |
| `mode` | 否 | 与 `gemini_ask` 相同 |
| `conversation_url` | 否 | 要复用的讨论对话 URL |
| `wait_seconds` | 否 | 本次同步等待的秒数，范围 5–600，默认 165（收到回复立即返回）。超时后转为异步任务 |
| `timeout_seconds` | 否 | 任务的总超时上限，范围 60–1800，默认 900 秒 |
| `save_raw_to` | 否 | 长篇代码审查报告完整 Markdown 原文直出落盘绝对路径（仅返回简短回执与带行号标题大纲；未传时超长报告由 Hub 自动落盘） |

没有检测到 diff 时，`gemini_review` 会直接返回“未检测到 git diff 变更，无需审查”。单个 diff 超过 512 KB 时会自动按行安全截断，并在返回的 `[bundled: diff: ...]` 摘要中标注 `(truncated)`。

### gemini_poll

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `job_id` | 是 | `gemini_ask` 或 `gemini_review` 返回的任务 ID |
| `wait_seconds` | 否 | 本次查询等待的秒数，范围 1–600，默认 165（收到回复立即返回） |

### gemini_cancel

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `job_id` | 否 | 要取消的任务 ID。不传时，取消当前正在执行的任务 |
| `clear_queue` | 否 | 设为 `true` 时，同时取消队列中所有等待执行的任务，默认 `false` |

取消运行中的任务时，Hub 会先等扩展点击网页上的停止按钮（若未命中停止按钮，扩展会强制重载专用标签页兜底），再处理队列中的下一个任务，避免下一个任务遇到尚未释放的页面。如果扩展在 8 秒内没有确认，任务同样会被标记为已取消，返回结果中会注明 `CANCEL_ACK_TIMEOUT`。

### gemini_health

不需要参数，返回以下状态：

| 字段 | 含义 |
| --- | --- |
| `ok` | Hub 是否正常运行 |
| `version` | 当前运行中的 Hub 版本 |
| `mcpVersion` | 当前 MCP 进程版本 |
| `versionMatch` | Hub 与 MCP 版本是否一致 |
| `pid` | Hub 进程 PID |
| `port` | Hub 监听端口 |
| `startedAt` | Hub 启动时间（ISO 8601） |
| `extensionConnected` | Chrome 扩展是否已连接到 Hub |
| `connectedExtensionId` | 当前已连接的 Chrome 扩展 ID（未连接时为 `null`） |
| `allowedExtensionIdsCount` | 已配置的扩展白名单数量 |
| `currentRunningJobId` | 正在执行的任务 ID，没有时为 `null` |
| `queueLength` | 正在排队等待的任务数 |
| `defaultTaskTimeoutSeconds` | 任务的默认超时上限（秒） |
| `autoSaveRawThresholdChars` | 未传落盘参数时的自动落盘字符阈值（`0` 全量强制，`-1` 关闭） |
| `idleShutdownSeconds` | 空闲自动退出时长（秒，`0` 表示关闭） |

## 配置说明

### config.json

`~/.gemini-bridge/config.json` 的默认内容：

```json
{
  "port": 19222,
  "allowedExtensionIds": [],
  "minIntervalMs": 3000,
  "taskTimeoutMs": 900000,
  "autoSaveRawThresholdChars": 10000,
  "idleShutdownMs": 0
}
```

| 字段 | 说明 |
| --- | --- |
| `port` | Hub 的监听端口，只绑定 `127.0.0.1`。可以用环境变量 `GEMINI_BRIDGE_PORT` 覆盖 |
| `allowedExtensionIds` | 允许连接 Hub 的 Chrome 扩展 ID，留空表示不校验扩展 ID；可在扩展弹窗中一键绑定 |
| `minIntervalMs` | 两次网页请求之间的最小间隔，用于降低网页端风控的触发概率 |
| `taskTimeoutMs` | 任务的默认超时上限（毫秒），默认 `900000`（15 分钟）。单个任务可以通过 `timeout_seconds` 参数覆盖 |
| `autoSaveRawThresholdChars` | 未传 `save_to` / `save_dir` / `save_raw_to` 时，回复超过该字符数由 Hub 自动落盘至 `~/.gemini-bridge/responses/` 并仅返回路径与带行号标题大纲；默认 `10000`，设为 `0` 表示强制所有回答落盘，设为 `-1` 关闭自动落盘 |
| `idleShutdownMs` | 空闲自动退出时长（毫秒），默认 `0`（不自动退出）。设为正数（例如 `1800000`）时，Hub 在无 HTTP 活动且队列为空超过该时长后会自动退出，下次调用 MCP 时再自动冷启动 |

已有的 `config.json` 中缺少新增字段时，会自动回退到默认值。

### selectors.json

`~/.gemini-bridge/selectors.json` 保存 Gemini 网页各个控件的 CSS 选择器，每一项都是数组，按顺序取第一个匹配到的元素。

| 键 | 对应的页面元素 |
| --- | --- |
| `textbox` | 输入框 |
| `sendButton` | 发送按钮 |
| `stopButton` | 停止生成按钮 |
| `userQuery` | 用户提问气泡容器（用于隔离 Copy 按钮，避免误复制提示词） |
| `responseContainer` | 回复内容的容器（优先 `model-response`） |
| `copyButton` | 回复容器内的 Copy 按钮 |
| `fileInput` | 文件上传使用的 `input[type="file"]` |
| `attachmentChip` | 附件上传完成后的预览芯片/移除按钮 |
| `modelPickerButton` | 输入框附近的模型切换按钮 |
| `modelOption` | 切换菜单中的选项 |
| `thinkingIndicator` | 网页端处于思考状态时的指示元素（默认留空 `[]`，改由 `stopButton` 与正文判稳共同判断） |
| `modelKeywords` | 各模式在一级菜单中的匹配关键词，分为 `thinking`、`pro`、`fast` 三组 |
| `modelSubmenuKeywords` | 各模式在“思考等级”二级子菜单中的匹配关键词，分为 `thinking`、`pro`、`fast` 三组 |

默认值定义在 `src/config.ts` 的 `DEFAULT_SELECTORS` 中。Hub 每次下发任务时都会重新读取这个文件，修改后在下一次请求立即生效。

## 本地文件的处理

`files` 和 `extra_files` 会先在本机打包成一份 Markdown，再随提示词一起发送。打包时会：

- 自动跳过符号链接、二进制文件（仅读取前 4 KB 探测，避免大文件占内存），以及 `.git`、`node_modules`、`dist`、`build` 等常见构建目录。
- 跳过 `.env*`、证书和私钥文件、`auth.json` 等敏感文件。
- 读盘前先校验文件体积：单个超出剩余预算的大文件会被单独跳过，不会阻断后续小文件的打包。
- 对 Google API Key、`sk-` / `sk-proj-` / `sk-ant-` Key、GitHub Token（`ghp_` / `gho_` / `github_pat_`）、AWS Access Key（`AKIA...`）、Slack Token（`xox*-`）、Bearer JWT、数据库 DSN 密码及 PEM 私钥块做正则脱敏。
- 受大小上限约束：`gemini_ask` 附件上限 512 KB，`gemini_review` 的 diff 上限 512 KB、附加文件上限 300 KB。

脱敏基于有限的正则规则，无法识别所有密钥，请只传入任务需要的文件或目录。

## 常见错误

| 返回内容中的标识 | 含义 | 处理方式 |
| --- | --- | --- |
| `EXTENSION_OFFLINE` | 扩展没有连接到 Hub | 确认 Chrome 正在运行、已粘贴 Token，并且扩展弹窗显示 `connected` |
| `EXTENSION_DISCONNECTED` | 任务执行期间扩展 WebSocket 断开 | 确认 Chrome 未关闭或重载扩展，稍后重试 |
| `PAGE_BUSY` / `PAGE_STILL_GENERATING` | Gemini 标签页上的上一个任务尚未完全停止 | 调用 `gemini_cancel` 或稍后重试；持续出现时刷新专用标签页 |
| `LOGIN_REQUIRED` | 专用标签页跳转到了 Google 登录页 | 在 Chrome 中登录 Google 账号后重试 |
| `CONTENT_SCRIPT_UNREACHABLE` | 无法与 Gemini 页面通信 | 确认专用标签页停留在 `https://gemini.google.com` |
| `SELECTOR_MISS_TEXTBOX` | 找不到输入框 | 可能是未登录或网页改版，检查 `selectors.json` |
| `MODEL_QUOTA_EXHAUSTED` | 网页端对应模型订阅配额已用尽 | 菜单中已出现配额重置时间；请勿重复重试，等重置后继续或征求用户确认切换其他 `mode` |
| `MODEL_OPTION_NOT_FOUND` | 切换菜单中未命中目标模式关键词 | 查看报错中列出的菜单项文本，更新 `selectors.json` 的 `modelKeywords` / `modelSubmenuKeywords`，或先用 `mode="current"` |
| `SEND_FAILED` | 点击发送后未检测到消息发出 | 检查报错中的 `boxLen` / `sendBtn` / `backdrop` 诊断信息，通常是菜单遮罩未关或输入框未聚焦 |
| `WEB_TIMEOUT`、`GENERATION_TIMEOUT` | 网页端在超时上限内没有返回结果 | 调大 `timeout_seconds` 后重试 |

## 使用注意

- **需要保持 Chrome 运行**：任务通过 Chrome 扩展执行。Chrome 关闭或扩展未连接时，任务会以 `EXTENSION_OFFLINE` 失败。
- **代理只在 Chrome 内按域名生效**：扩展内置代理不使用系统全局代理，只对 Gemini 相关域名生效；修改代理配置后刷新 Gemini 标签页或重试任务即可。
- **DOM 改版后的热修**：如果 Gemini 网页改版导致找不到输入框或按钮，在 Gemini 页面打开 DevTools 查看对应控件的新属性，修改 `~/.gemini-bridge/selectors.json` 即可，不需要改代码或重新编译。
- **后台标签页节流**：Chrome 会把非激活标签页的定时器降频到约 1 秒一次，回复收尾可能多等 1–2 秒。如果开启了“内存节省程序”，建议把 `gemini.google.com` 加入白名单，避免专用标签页被休眠丢弃。
- **文件上传兼容性**：不同版本的 Gemini 网页前端对粘贴上传文件的支持可能存在差异。如果附件没有挂上，把页面上传按钮或隐藏的 `input[type="file"]` 的选择器补进 `selectors.json` 的 `fileInput`。
- **超时设置**：任务的默认超时上限是 15 分钟，可以通过 `timeout_seconds` 调整，最长 30 分钟。

## 安全说明

- Hub 只监听 `127.0.0.1`，HTTP 管理接口（除只读 `/health` 外）必须携带 Bearer Token。
- 扩展通过 WebSocket 连接 Hub 时，需要同时通过 Token 校验和 Chrome 扩展来源校验；配置 `allowedExtensionIds` 后，还会进一步限定为指定的扩展 ID。
- Token 保存在本机的 `~/.gemini-bridge/auth.json` 中，不要提交到代码仓库或分享给他人。
