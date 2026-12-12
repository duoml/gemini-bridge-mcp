# Gemini Bridge MCP

通过本地 MCP 服务把 Gemini 接入 Agent IDE（如 Antigravity），把架构设计、代码分析、长文档推理等任务交给 Gemini 完成。任务默认交给 Gemini 网页端处理，使用网页端的订阅额度；网页通道不可用时自动降级到 Gemini API。

## 特性

- **零重依赖**：服务端只有 4 个运行时依赖，不需要 Playwright，也没有需要原生编译的包。
- **macOS / Windows 通用**：两端使用同一套代码，运行数据统一保存在 `~/.gemini-bridge/`。
- **选择器可热修**：Gemini 网页改版时只需修改 `selectors.json`，不用改代码或重新编译。
- **扩展端免打包**：Chrome 扩展使用原生 JS，修改后重新加载扩展即可生效。

## 工作方式

```
MCP 客户端（Antigravity 等）
  │ stdio
  ▼
mcp-stdio.js ──HTTP──▶ 本地 Hub（127.0.0.1:19222，FIFO 串行队列）
                            │ WebSocket
                            ▼
                      Chrome 扩展 ──▶ Gemini 网页标签页
                            │ 网页通道失败（channel 为 "auto"）
                            ▼
                      Gemini API（兜底）
```

- 调用工具时，MCP 进程会先检测本地 Hub，Hub 未运行则在后台自动拉起。Hub 是单实例，多个客户端共用同一个。
- 任务在 Hub 中排队，按先后顺序逐个交给扩展处理。
- 扩展复用或新建一个 Gemini 标签页，把本地文件打包成 Markdown 上传，填入提示词并发送，等回复结束后通过 Copy 按钮取出原生 Markdown。
- 通过网页通道完成的回复，开头会标注 `[channel: web]` 和对话 URL，可以把该 URL 作为 `conversation_url` 续接对话。
- `channel` 为 `auto` 且配置了 API Key 时，网页通道失败会自动转交 API 处理，回复开头会用 `[note: ...]` 注明降级原因。
- 同步等待超过 `wait_seconds` 时，工具会先返回 `job_id`，之后用 `gemini_poll` 获取结果。

## 目录结构

```
gemini-bridge-mcp/
├── build.sh              # 一键同步依赖并编译
├── package.json
├── tsconfig.json
├── src/
│   ├── config.ts         # 跨平台配置目录、Token、选择器热加载
│   ├── bundler.ts        # 目录打包、基础过滤、密钥脱敏、git diff 采集
│   ├── api-fallback.ts   # Gemini API 兜底通道
│   ├── hub.ts            # 单实例本地 Hub（HTTP + WS + FIFO 队列 + Job 管理）
│   └── mcp-stdio.ts      # 薄 stdio MCP 入口（自动拉起/复用 Hub，暴露 4 个工具）
└── extension/
    ├── manifest.json
    ├── background.js     # WS 保活重连、专用标签页管理、MAIN 世界剪贴板拦截
    ├── content.js        # 文件粘贴上传、状态机判稳、DOM 驱动
    ├── popup.html        # Token 填写、状态展示、Extension ID 展示
    └── popup.js
```

## 快速开始

### 1. 环境要求

- Node.js 20 及以上
- Chrome，并在其中登录 Gemini 网页版
- Gemini API Key（可选，用于兜底通道）

### 2. 构建项目

```bash
git clone https://github.com/duoml/gemini-bridge-mcp.git
cd gemini-bridge-mcp
./build.sh
```

`build.sh` 会依次执行 `npm install` 和 `npm run build`，编译结果输出到 `dist/`。Windows 上如果没有 bash 环境（Git Bash 或 WSL），可以直接运行这两条命令。

### 3. 生成配置和 Token

运行数据保存在 `~/.gemini-bridge/` 下，缺少的文件会在用到时自动生成：

| 文件 | 内容 | 生成时机 |
| --- | --- | --- |
| `auth.json` | Hub 的访问 Token | 首次启动 Hub |
| `config.json` | 端口、扩展白名单、请求间隔、API Key、默认模型 | 首次启动 Hub |
| `selectors.json` | Gemini 网页的 CSS 选择器 | 首次向扩展下发任务 |

启动一次 Hub 并查看 Token。

macOS / Linux：

```bash
node dist/hub.js &
cat ~/.gemini-bridge/auth.json
```

Windows（PowerShell）：

```powershell
Start-Process node -ArgumentList "dist\hub.js" -WindowStyle Hidden
Get-Content "$env:USERPROFILE\.gemini-bridge\auth.json"
```

这个 Hub 可以保持运行，也可以直接结束，MCP 进程调用工具时会自动重新拉起。

### 4. 在 Chrome 中加载扩展并配对

1. 打开 `chrome://extensions/`，开启右上角的“开发者模式”。
2. 点击“加载已解压的扩展程序”，选择本项目的 `extension/` 目录。
3. 点击工具栏中的 Gemini Bridge 图标，把 `auth.json` 中的 `token` 粘贴到输入框，点击“保存并重连”。状态显示 `connected` 即配对成功。
4. （推荐）把弹窗中显示的 Extension ID 填入 `~/.gemini-bridge/config.json` 的 `allowedExtensionIds` 数组，只允许这个扩展连接 Hub。如果使用 API 兜底通道，可以把 Gemini API Key 写入 `apiKey` 字段。

### 5. 接入 MCP 客户端

以 Antigravity 为例，在全局 `mcp_config.json` 中添加服务：

- macOS / Linux：`~/.gemini/config/mcp_config.json`
- Windows：`%USERPROFILE%\.gemini\config\mcp_config.json`（保存为无 BOM 的 UTF-8）

macOS / Linux：

```json
{
  "mcpServers": {
    "gemini-bridge": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/gemini-bridge-mcp/dist/mcp-stdio.js"],
      "env": {
        "GEMINI_API_KEY": "你的_API_KEY"
      }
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
      "args": ["C:\\path\\to\\gemini-bridge-mcp\\dist\\mcp-stdio.js"],
      "env": {
        "GEMINI_API_KEY": "你的_API_KEY"
      }
    }
  }
}
```

`GEMINI_API_KEY` 是可选项。不配置时无法使用 API 兜底通道，`channel` 为 `"api"` 的请求会失败。

其他支持 stdio 的 MCP 客户端按相同的方式配置即可。

### 6. 验收测试

在 MCP 客户端中刷新 MCP Servers，然后依次执行：

1. 调用 `gemini_health`，确认 `ok: true`、`extensionConnected: true`。配置了 API Key 时，`apiFallbackReady` 也应为 `true`。
2. 调用 `gemini_ask`，传入项目里的 1 个文件并指定 `channel: "web"`，观察 Chrome 后台标签页自动完成上传与回复。
3. 关闭 Chrome 后再调用一次 `gemini_ask`（`channel: "auto"`），确认请求自动降级到 Gemini API。

## 工具说明

| 工具 | 用途 |
| --- | --- |
| `gemini_ask` | 把任务发给 Gemini，可以附带本地文件或目录作为上下文，也可以续接已有的网页对话 |
| `gemini_review` | 采集 Git 仓库的 diff 交给 Gemini 做代码审查，可以附加参考文件 |
| `gemini_poll` | 轮询尚未完成的任务，获取最终结果 |
| `gemini_health` | 查看 Hub、扩展连接和 API 兜底通道的状态 |

### gemini_ask

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `prompt` | 是 | 发给 Gemini 的完整任务指令 |
| `files` | 否 | 需要打包上传的本地文件或目录，填绝对路径 |
| `conversation_url` | 否 | 要续接的 Gemini 网页对话 URL |
| `channel` | 否 | `auto`（默认，优先网页端，失败后降级到 API）、`web`、`api` |
| `model` | 否 | 仅 API 通道使用的模型名，默认取 `config.json` 中的 `defaultApiModel` |
| `wait_seconds` | 否 | 同步等待的秒数，范围 5–60，默认 45。超时后转为异步任务 |

### gemini_review

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `repo_path` | 是 | Git 仓库的本地绝对路径 |
| `diff_range` | 否 | `git diff` 的范围，例如 `main...HEAD`，默认对比 `HEAD` |
| `focus` | 否 | 审查侧重点，默认检查逻辑缺陷、边界条件、性能风险与并发安全问题 |
| `extra_files` | 否 | 补充上下文的文件或目录 |
| `conversation_url` | 否 | 要复用的讨论对话 URL |
| `channel` | 否 | 与 `gemini_ask` 相同 |

没有检测到 diff 时，`gemini_review` 会直接返回“未检测到 git diff 变更，无需审查”。

### gemini_poll

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `job_id` | 是 | `gemini_ask` 或 `gemini_review` 返回的任务 ID |
| `wait_seconds` | 否 | 本次轮询等待的秒数，范围 1–60，默认 30 |

### gemini_health

不需要参数，返回以下状态：

| 字段 | 含义 |
| --- | --- |
| `ok` | Hub 是否正常运行 |
| `extensionConnected` | Chrome 扩展是否已连接到 Hub |
| `apiFallbackReady` | 是否已配置 Gemini API Key |
| `queueLength` | 正在排队等待的任务数 |

## 配置说明

### config.json

`~/.gemini-bridge/config.json` 的默认内容：

```json
{
  "port": 19222,
  "allowedExtensionIds": [],
  "minIntervalMs": 3000,
  "defaultApiModel": "gemini-2.5-pro"
}
```

| 字段 | 说明 |
| --- | --- |
| `port` | Hub 的监听端口，只绑定 `127.0.0.1`。可以用环境变量 `GEMINI_BRIDGE_PORT` 覆盖，在 `config.json` 已存在时生效 |
| `allowedExtensionIds` | 允许连接 Hub 的 Chrome 扩展 ID，留空表示不校验扩展 ID |
| `minIntervalMs` | 两次网页请求之间的最小间隔，用于降低网页端风控的触发概率 |
| `apiKey` | 可选，Gemini API Key。也可以通过环境变量 `GEMINI_API_KEY` 提供，环境变量优先 |
| `defaultApiModel` | API 通道使用的默认模型 |

### selectors.json

`~/.gemini-bridge/selectors.json` 保存 Gemini 网页各个控件的 CSS 选择器，每一项都是数组，按顺序取第一个匹配到的元素。

| 键 | 对应的页面元素 |
| --- | --- |
| `textbox` | 输入框 |
| `sendButton` | 发送按钮 |
| `stopButton` | 停止生成按钮 |
| `responseContainer` | 回复内容的容器 |
| `copyButton` | 回复下方的 Copy 按钮 |
| `fileInput` | 文件上传使用的 `input[type="file"]` |

默认值定义在 `src/config.ts` 的 `DEFAULT_SELECTORS` 中。Hub 每次下发任务时都会重新读取这个文件，修改后在下一次请求立即生效。

## 本地文件的处理

`files` 和 `extra_files` 会先在本机打包成一份 Markdown，再随提示词一起发送。打包时会：

- 跳过二进制文件，以及 `.git`、`node_modules`、`dist`、`build` 等常见构建目录。
- 跳过 `.env*`、证书和私钥文件、`auth.json` 等敏感文件。
- 对 Google API Key、`sk-` 开头的 Key、GitHub Token、私钥块等常见格式做脱敏。
- 受大小上限约束，超出上限的文件不会被发送：`gemini_ask` 为 512 KB，`gemini_review` 的附加文件为 300 KB。

脱敏基于有限的正则规则，无法识别所有密钥，请只传入任务需要的文件或目录。

## 常见错误

| 返回内容中的标识 | 含义 | 处理方式 |
| --- | --- | --- |
| `EXTENSION_OFFLINE` | 扩展没有连接到 Hub | 确认已粘贴 Token，并且扩展弹窗显示 `connected` |
| `LOGIN_REQUIRED` | 专用标签页跳转到了 Google 登录页 | 在 Chrome 中登录 Google 账号后重试 |
| `CONTENT_SCRIPT_UNREACHABLE` | 无法与 Gemini 页面通信 | 确认专用标签页停留在 `https://gemini.google.com` |
| `SELECTOR_MISS_TEXTBOX` | 找不到输入框 | 可能是未登录或网页改版，检查 `selectors.json` |
| `WEB_TIMEOUT` | 网页端在 300 秒内没有返回 | 稍后重试，或改用 `channel: "api"` |
| `未配置 GEMINI_API_KEY` | 没有配置 API Key，无法使用 API 通道 | 设置环境变量或在 `config.json` 中填写 `apiKey` |

## 使用注意

- **DOM 改版后的热修**：如果 Gemini 网页改版导致找不到输入框或按钮，在 Gemini 页面打开 DevTools 查看对应控件的新属性，修改 `~/.gemini-bridge/selectors.json` 即可，不需要改代码或重新编译。
- **后台标签页节流**：Chrome 会把非激活标签页的定时器降频到约 1 秒一次，回复收尾可能多等 1–2 秒。如果开启了“内存节省程序”，建议把 `gemini.google.com` 加入白名单，避免专用标签页被休眠丢弃。
- **文件上传兼容性**：不同版本的 Gemini 网页前端对粘贴上传文件的支持可能存在差异。如果附件没有挂上，把页面上传按钮或隐藏的 `input[type="file"]` 的选择器补进 `selectors.json` 的 `fileInput`。
- **超时设置**：单个网页任务最长等待 300 秒，超时后按失败处理；`channel` 为 `"auto"` 且配置了 API Key 时会自动转交 API。

## 安全说明

- Hub 只监听 `127.0.0.1`，HTTP 请求必须携带 Bearer Token。
- 扩展通过 WebSocket 连接 Hub 时，需要同时通过 Token 校验和 Chrome 扩展来源校验；配置 `allowedExtensionIds` 后，还会进一步限定为指定的扩展 ID。
- Token 保存在本机的 `~/.gemini-bridge/auth.json` 中，不要提交到代码仓库或分享给他人。
