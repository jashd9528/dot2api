# codex app-server 协议要点（本轮实测）

来源：本机 `codex-cli 0.173.0-alpha.4.1`
（`%LOCALAPPDATA%\OpenAI\Codex\bin\45e749ac65b97f3a\codex.exe`）与
`codex app-server generate-json-schema` / `generate-ts` 的产物。

## 1. 传输

```bash
codex app-server --listen stdio://      # 默认；stdin/stdout 换行分隔 JSON（JSONL）
codex app-server --listen ws://IP:PORT  # WebSocket
codex app-server --listen unix://PATH   # 控制 socket（桌面端同款）
codex app-server proxy                  # stdio → 已运行的控制 socket
codex app-server daemon ...             # 守护进程
```

握手：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{
  "clientInfo":{"name":"dot2api","version":"1.0.0"},
  "capabilities":{"experimentalApi":true}}}
{"jsonrpc":"2.0","method":"initialized"}
```

`initialize` 返回 `{userAgent, codexHome, platformFamily, platformOs}`。

## 2. 主要方法（v2）

`thread/start` · `thread/resume` · `thread/read` · `thread/list` · `thread/fork` · `thread/archive` ·
`thread/inject_items` · `thread/shellCommand` · `turn/start` · `turn/steer` · `turn/interrupt` ·
`model/list` · `modelProvider/list` · `account/read` · `config/read` · `plugin/list` · `skills/list` ·
`command/exec` · `fs/*` · `review/start` · `windowsSandbox/readiness`

### `thread/start`（关键字段）

| 字段 | 说明 |
| --- | --- |
| `model` | 模型 slug，如 `gpt-6.2-astra` 或渠道 id `auto/gpt-6.2-astra` |
| `modelProvider` | `openai`（ChatGPT/额度）· `custom`（config.toml 里任何网关）· `magpie` |
| `baseInstructions` | 覆盖基础系统提示（`dot2api` 的 chat 模式用它） |
| `config` | 线程级配置覆盖（实测对 `features.*` 生效，对 `mcp_servers` 无效） |
| `sandbox` | `read-only` / `workspace-write` / `danger-full-access` |
| `approvalPolicy` | `untrusted` / `on-request` / `never` |
| `ephemeral` | `true` 则不落历史（代理每请求一线程，建议 true） |
| `cwd` / `developerInstructions` / `serviceTier` / `personality` | 其余可选项 |

返回 `{thread:{id,…}, model, modelProvider, serviceTier, cwd, approvalPolicy, sandbox, reasoningEffort}`。

### `turn/start`

```json
{"threadId":"01a2…","input":[{"type":"text","text":"…","text_elements":[]}],"effort":"xhigh"}
```

`input` 元素类型：`text` / `image` / `localImage` / `audio` / `localAudio` / `skill` / `mention`。
其它字段：`model`、`cwd`、`sandboxPolicy`、`approvalPolicy`、`outputSchema`、`summary`、
`parentTurnId` / `rootTurnId`、`disabledPluginIds`、`serviceTierForTurn`。

返回 `{turn:{id, rootTurnId, status:"inProgress", …}}`。

## 3. 通知（流式真相）

| method | 用途 |
| --- | --- |
| `turn/started` / `thread/started` / `thread/status/changed` | 生命周期 |
| `item/started` / `item/completed` | 条目（`userMessage`、`agentMessage`、`reasoning`、`commandExecution`…） |
| `item/agentMessage/delta` | **正文增量** `{itemId, delta}` |
| `item/reasoning/summaryTextDelta` · `item/reasoning/textDelta` | 思考增量 |
| `thread/tokenUsage/updated` | 用量（`total/last`，含 cached、reasoning） |
| `rawResponseItem/completed` · `rawResponse/completed` | 上游 Responses 原始条目/用量（含 `<model_instructions>`，可抓到“真实模型 + 真实 effort”） |
| `model/rerouted` | 服务端改道 `{fromModel,toModel,reason}` |
| `warning` | 含 `recorded with model 'X' but is resuming with 'Y'` 这类硬证据 |
| `account/rateLimits/updated` · `account/updated` | 额度/账号快照 |
| `turn/completed` | 结束；`turn.status` 非 `completed` 时带 `turn.error`（如 `usageLimitExceeded`、`modelNotFound`） |
| `error` | 流内错误，`willRetry:false` 即终止 |

## 4. 逆向到的额外事实

- 二进制里自带 gRPC 客户端：`oaiproto.codex_app_server_backend.ThreadService/{Attach,AddUserMessage,Turn…,InterruptTurn,Prewarm,ListThreads,ListTurns,ListItems,UpdateConfig,SetThreadName,ArchiveThread,…}`，即桌面端“云线程”走的是 gRPC 而不是 stdio。
- `openai` provider = ChatGPT 账号额度（实测 `gpt-6.2-astra` 直接 `usageLimitExceeded`）；
  `magpie` provider = 本地 `127.0.0.1:3425` 的 dot 通道，**不动 Plus 计数器**。
- 线程级 `config.features.hooks=false` 不能拦 hook；要移到进程参数
  `codex -c features.hooks=false app-server …`，可省 ~10s 启动时间。
- `mcp_servers` 无法用 `-c mcp_servers={}` / `-c mcp_servers.X.enabled=false` 清掉（插件与配置层会重新注入），
  但它只是异步噪声，不阻塞模型请求。
- `effort` 是自由字符串，**服务端原样记录**：实测 `low / high / xhigh / max / ultra` 五个值经
  `thread/read` 回读完全一致（`ultra` 仍是 `ultra`，不会被折算成 `xhigh`）。所以代理应透传，
  只在模型 `supportedReasoningEfforts` 不含该档位时才 clamp。
- `model/list` 每个模型给出 `supportedReasoningEfforts`（实测为 `low,medium,high,xhigh,max,ultra`，
  `gpt-6-luna` / `gpt-5.6-luna` 只到 `max`）与 `defaultReasoningEffort`。
- 网关侧可达性可以离线判定：magpie 对一个没有 provider 的模型返回 404，正文里带
  `no longer serves "group/…" … (nearest now: aa/gpt-6.2-sol, chatflowsai/gpt-6.1-sol, …)`，
  这个 hint 就是自动改道的依据；另外它偶尔会 504（`held this request for 35s without routing`），
  这种没有 hint，只能超时后重试或换渠道。
- provider 表来自 `modelProvider/list`：`{id, name, baseUrl, settings:{type: 'openai'|'customGateway',
  auth:{mode, envKey}}}`。`type:"openai"` 就是 ChatGPT 额度通道；`customGateway` + `baseUrl` 的
  网关可以直接 `GET <baseUrl>/models` 拉目录（本机 magpie :3425 有 107 个渠道 id）。

## 5. 重新生成协议定义

```powershell
& "$env:LOCALAPPDATA\OpenAI\Codex\bin\<hash>\codex.exe" app-server generate-json-schema --out .\_schema
& "$env:LOCALAPPDATA\OpenAI\Codex\bin\<hash>\codex.exe" app-server generate-ts --out .\_ts
```

## 6. 最小可复现探针

```powershell
python tools\appserver_probe.py "gpt-6.2-astra" "high" "Reply with exactly: DOT-OK"
# 环境变量：MODEL_PROVIDER=magpie  CODEX_ARGS="-c features.hooks=false"
```