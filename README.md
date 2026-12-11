# Dot2API · Bot 工作台

本地 Bot 配置界面 + OpenAI 兼容接口，使用用户提供的 Codex Aeon 协议代码直连 **Codex Cloud ASB**。默认地址：`http://127.0.0.1:14326/`，API Base URL：`http://127.0.0.1:14326/v1`。

## 这一版明确的行为

- **单个 Node 进程直连 ASB**；不启动 Codex CLI、Magpie 或内部 14327 网关。
- 每个 Bot 独立保存接入方式、模型、思考强度和说明；每个客户端会话分别持久绑定账号、`threadId + model + effort`，重启后继续原线程。
- 模型与思考档位从该账号的 `DiscoveryService/ListModels` 读取，目录不可用时返回错误，不拼接其它网关模型。
- 模型一致性默认开启；普通文本请求不匹配或缺少证据时，每秒在**同一线程、同一模型和思考强度**追加尝试，直到本轮两项证据均通过或客户端取消。控制台右上角可关闭并保存此全局设置。
- 不把本地适配器自行填入的 `response.model` 或请求中的 effort 当作实测证据。
- 额度是否计费、账号是否有该模型的执行权限，以平台返回为准；目录可见与生成成功是两件事。

## 接入入口

| 入口 | 保存内容 | 当前行为 |
| --- | --- | --- |
| 本机 Codex | 凭据来源 `local` | 每次从 `CODEX_AUTH_PATH` 或 `CODEX_HOME/auth.json`（默认 `~/.codex/auth.json`）读取；不复制、不刷新另一应用的 rotating refresh token；不读取 Magpie 账号 |
| OpenAI OAuth | OAuth access token、refresh token 和账号元数据 | 使用授权码 + PKCE 在浏览器登录；服务端加密保存凭据并在 access token 到期前续期、保存轮换后的 refresh token；上游请求不依赖浏览器 session cookie |
| 独立凭据 | Access Token，或带 `tokens.access_token` 的认证 JSON | 支持粘贴、选择 JSON 文件；可包含 refresh token/account ID；空白编辑保留旧凭据；生成前使用该 Bot 的凭据，不回退到其它账号 |

三种接入方式互斥：OpenAI OAuth Bot 只接受浏览器授权结果，不接受粘贴 Token。已有 Bot 选中 OpenAI OAuth 后可直接登录，授权成功时才切换接入方式并替换原凭据；手动保存为其它接入方式时，旧方式的加密凭据会被清除。

### 可选：绑定 Dot

任一接入方式的 Bot 都可以在「绑定 Dot 链接」里填 `https://chatgpt.com/dots/<id>`（留空即解绑）。绑定后：

- 生成请求不再走 ASB 模型，而是用该 Bot 的 Bearer 凭据读取 `tbo/<dotId>` 拿到消息房间，向房间发送**一次**消息，然后轮询直到 Dot 的回复稳定后再返回；不带 Cookie，也不带 Sentinel。
- 只转发最后一条用户纯文本，上下文由 Dot 自己保存。不支持持久会话（`X-Dot2api-Conversation`、`previous_response_id`）、工具调用、`json_schema` 和图片/文件内容，遇到这些请求会直接拒绝，不发送。
- Dot 必须属于该凭据的账号，并且处于 active 且未暂停状态；连接检查会验证这两点。
- 返回 chat / responses / anthropic 三种格式（含 SSE），响应头 `x-dot2api-backend: dot`、`x-dot2api-audit: not-applicable`。模型与思考强度核验不适用。
- Dot 运行在 Aeon 上，消耗的是 Codex 额度。
- 轮询间隔和「回复稳定」等待时间可配置：在 `dot2api.config.json` 写 `"dot": {"pollMs": 1500, "settleMs": 4000}`，或用环境变量 `DOT2API_DOT_POLL_MS` / `DOT2API_DOT_SETTLE_MS`。`pollMs` 范围 500–10000，`settleMs` 范围 1000–60000，超出范围启动时报错。Dot 分多条回复、中间停顿较长时，把 `settleMs` 调大可避免后半段被截断，代价是每次请求多等这么久。修改后需重启服务。

> v1–v3 文档曾把 Magpie 渠道、Codex 本地目录及 ASB 混为一谈，并以回填字段作为模型核验证明。本版不沿用那些“全模型可用”“零额度”“所有审核通过”的结论。旧源码备份留在本地 `.state/source-backup-*`，供回溯；主入口只使用新版 Bot 服务。

## 启动

环境：**Node.js 22+**。没有 npm 第三方运行依赖。仅需要 ASB 可访问及该 Bot 的有效凭据；Codex 桌面窗口可以关闭。使用导入 Token 的机器不需要安装 Codex CLI。

```bash
node scripts/dot2api.mjs start
node scripts/dot2api.mjs status
node scripts/dot2api.mjs doctor
node scripts/dot2api.mjs stop
node scripts/dot2api.mjs restart
```

打开 `http://127.0.0.1:14326/`，服务首次创建一个 **My Dot** 本机登录 Bot。关闭页面不停止后台服务；退出桌面应用也不停止服务。默认不安装系统登录自启或定时任务。

前台调试：

```bash
node src/server.js
```

Windows 可使用 `start-dot2api.cmd` / `start-dot2api.ps1` 和对应 stop 文件。

后台操作验证 `.state/runtime.json` 的实例标识、PID 和 `/health`，再调用只属于该实例的退出控制接口。没有按 `node.exe`、`server.js` 或 `server.mjs` 批量终止进程的行为。

## 配置一个 Bot

1. 点“新建 Bot”，取名。
2. 选择接入方式：本机 Codex、独立凭据或 OpenAI OAuth。
3. 选“OpenAI OAuth”时，直接点 OAuth 登录按钮并在浏览器完成授权（新建 Bot 需先保存一次）；选“独立凭据”时，粘贴 `access_token` 或选择认证 JSON 文件。**不要把凭据发到聊天或放进 URL。**
4. 保存，再点连接检查/获取模型。该操作只请求目录，不发生成消息。
5. 选精确模型 ID 和其支持的思考强度，保存。
   如果要把请求发到某个 Dot，在「绑定 Dot 链接」填它的链接并保存；绑定后模型和思考强度不参与生成。
6. 点击发送测试消息才会调用推理；开启一致性时，未通过核验的内容不显示，并持续重试。等待期间可点“取消请求”，也可切换右上角“模型一致性请求”开关。
7. 设为默认 Bot，或通过请求头 `X-Dot2api-Bot` 指定。

纯 Access Token 有有效期。仅导入 Access Token 的 Bot 到期后需重新导入；OAuth 登录或同时导入 Refresh Token 的 Bot 可自动续期，轮换后的凭据仅保存在本 Bot 的加密存储中。OAuth 浏览器回调使用本机 `localhost:1455`，并监听 IPv4 与 IPv6 回环地址。

## 模型核验

请求过程：

```text
解析 Bot → 读取其凭据 → 检查该账号 live 目录/支持档位
→ 创建或读取持久会话绑定 → ASB Prewarm(ephemeral:false) / Resume 原线程
→ 先落盘提交状态 → Attach NDJSON → AddUserMessage
→ 缓冲输出与工具调用 → 收集本次上游身份字段
→ 开启一致性：符合核验策略后放行；不一致/缺少所需证据则间隔 1 秒继续同模型、同强度重试
→ 关闭一致性：完成与工具归属检查通过后放行，不因身份字段重试
```

来源只包括本次上游 NDJSON 的结构化 `configurationUpdate`、`modelRerouted` 和 `rawResponseItemCompleted.configurationUpdate`。模型文字自述、请求回填字段和其他轮次事件均不作为证据。响应区分：

- `requestedModel` / `requestedEffort`：请求值。
- `observedModel` / `observedEffort`：上游实际提供的字段，缺失则 `null`。
- `X-Dot2api-Requested-Service-Tier` 是请求档位；仅当前轮结构化配置明确回报且无冲突时，才输出 `X-Dot2api-Observed-Service-Tier`。没有后者不表示 Fast 已生效。
- `modelVerified` / `effortVerified`：分别展示是否有匹配证据。
- `evidenceSource` / `attempts`：证据来源和最近 20 次结果；`attemptCount` 为总尝试次数。
- `enabled` / `policy`：本轮放行时使用的全局开关和核验策略；关闭时为 `false` / `disabled`，不伪造 `modelVerified` 或 `effortVerified`。

右上角“模型一致性请求”开关默认开启，保存于 `.state/bots.json` 的 `settings.modelConsistencyEnabled`，重启后保留；适用于所有 Bot 和三个生成协议。切换不生成内容，也不修改 Bot 模型配置。生成请求体中的同名字段不改变全局设置。切换会在正在等待的请求下一次完整响应上生效；已丢弃的响应不再放行。

开启时固定使用 `strict-model-and-effort-evidence`：

- **相反证据或缺少所需证据**：当前响应丢弃，普通请求继续同模型重试，不再因固定次数耗尽返回 409。旧 `audit.retries` 不再控制次数。
- **仅提供模型或仅提供 effort**：本轮不放行，继续在原线程追加请求，直到两者均有匹配证据。旧 `audit.requireModelEvidence:false` 不再放宽策略。
- **历史通过**：仅作为诊断元数据，不免除下一轮核验。未通过尝试的输出不交付客户端，但其消息仍留在原上游线程中。

关闭时，跳过模型/强度证据拦截，不做一致性重试；UI 标记“模型核验已关闭”，响应头为 `X-Dot2api-Audit: disabled`，不声称核验通过。鉴权、模型目录/支持档位、上游错误、响应完整性及工具归属检查保持生效。

持续重试没有总次数或总时长上限，但 `requestTimeoutMs`（默认 120 秒，最多 300 秒）仍限制**每一次**上游尝试。鉴权失败、网络错误、单次超时、turn 失败、工具归属不符或未完成不是一致性失败，直接报告错误，不无限重试。客户端断开或取消会中止当前尝试及等待；控制台测试不再有 3 分钟总计时器。使用其他客户端时需相应调整客户端及反向代理的读取超时。

**流式接口仍返回 SSE，但先完整缓冲本轮再交付。** 开启时响应头为 `X-Dot2api-Output-Mode: buffered-until-audit`，关闭时为 `buffered`，均不承诺即时首 token。缓冲上限每次 16 MiB；`previous_response_id` 普通文本续接可在原线程重试。工具调用或工具结果轮次核验失败返回 `409 model_identity_unverified`，不自动重放工具结果。

服务端字段也不是硬件级或密码学上的模型身份证明；这里只验证协议层的一致性。预先发一条 OK、缓存通过十分钟的旧门禁已不在主链路使用。

## API

### 持久会话与模型/强度绑定

1. `POST /v1/dot/conversations`，JSON `{}` 使用当前 Bot 默认值，也可传 `{"model":"精确模型ID","effort":"high"}`。该操作查询目录并保存本地绑定，不生成消息。
2. 保存返回的 `id`，后续三个生成协议都携带 `X-Dot2api-Conversation: <id>`。每轮响应也返回此头；已创建会话的生成错误尽可能返回 `error.conversation_id`。
3. `GET /v1/dot/conversations/:id` 读取绑定、当前状态和 `lastVerified`。Responses 已放行响应的 `previous_response_id` 也能在重启后定位原会话；同时提供头和响应 ID 时必须属于同一会话。
4. 省略模型/强度使用原绑定；显式改变任一值返回 `409 conversation_binding_conflict`，即使核验开关关闭也保持绑定。编辑 Bot 默认值只影响新会话。关闭后重新开启仍逐轮核验。

没有会话头或已知响应/工具关联的独立请求会新建独立会话，不按消息内容自动合并。控制台用 `localStorage` 按 Bot 保存测试会话 ID，刷新、取消、切换 Bot 后继续使用；读取失败保留 ID 并停止发送，不自动换线程。

持久化记录在 `.state/conversations.json`，只含路由、轮次、审计、响应 ID 和工具关联元数据，不含正文、工具参数/结果或凭据。账号与用户绑定不因同账号正常换 Token 或 Bot 改名而改变；更换账号或用户返回 `409 conversation_account_changed`。

上游恢复失败直接报错，不新建替代线程。进程中断时，已确认准入的运行轮次用 `ListTurns` 分页查找并检查终态；仍在运行或状态不明返回 409。准入结果未确认、工具结果处于 `sending` 或工具轮次被核验拦截时保留绑定并阻止重放。工具结果须完整匹配当前会话未提交的调用；重启后仍使用原 request ID。多个会话存在相同工具 call ID 时须显式提供会话选择。

HTTP 连接不跨服务重启保存；客户端在重启后使用原会话 ID 发起新请求。建议在生成前显式创建并保存 ID，避免首个请求断线时丢失继续访问的标识。

```python
import requests

base = 'http://127.0.0.1:14326/v1'
headers = {'X-Dot2api-Bot': 'default'}
# 配置 API Key 时，在 headers 中添加 Authorization: Bearer <本地 API Key>
created = requests.post(base + '/dot/conversations', headers=headers, json={}, timeout=30)
created.raise_for_status()
conversation_id = created.json()['id']  # 持久保存此 ID，重启后继续使用
headers['X-Dot2api-Conversation'] = conversation_id
response = requests.post(base + '/responses', headers=headers,
                         json={'input': '继续上一轮讨论', 'stream': False}, timeout=300)
response.raise_for_status()
print(response.json())
```

### OpenAI 兼容

- `GET /v1/models`：当前 Bot 账号的 live ASB 模型目录。
- `POST /v1/responses`：Responses（JSON / SSE）。
- `POST /v1/chat/completions`：Chat Completions（JSON / SSE）。
- `POST /v1/messages`：Anthropic Messages 兼容。
- `GET /v1/dot/usage`：原始 ASB 用量结构；字段缺失不推导“免费”。
- `GET /v1/dot/trace`：只含核验元数据，不包含正文/凭据。

```python
import requests

r = requests.post(
    'http://127.0.0.1:14326/v1/responses',
    headers={
        'X-Dot2api-Bot': 'default',
        # 配置 API Key 后添加 Authorization: Bearer <本地 API Key>
    },
    json={
        'model': '<该账号目录中的模型 ID>',
        'input': 'Reply with exactly: BOT-OK',
        'reasoning': {'effort': 'high'},
        'stream': False,
    },
    timeout=300,
)
print(r.status_code, r.json())
```

### 本机管理

- `GET /api/system`：本机管理会话 CSRF token/版本/实例信息。
- `PATCH /api/settings`：持久化全局设置，JSON 为 `{"modelConsistencyEnabled":true}` 或 `{"modelConsistencyEnabled":false}`；当前值在 `/api/system` 的 `settings` 中。
- `GET /api/bots`、`POST /api/bots`、`PATCH /api/bots/:id`、`DELETE /api/bots/:id`。
- `POST /api/bots/:id/default`。
- `GET /api/bots/:id/models`。
- `POST /api/bots/:id/check`：只请求目录。
- `POST /api/bots/:id/conversations`、`GET /api/bots/:id/conversations/:id`：创建/恢复控制台会话，沿用 CSRF 校验。
- `POST /api/bots/:id/test`：显式生成测试。

管理 API 仅回环连接，验证 Host、Origin、`X-CSRF-Token`；不支持跨站表单导入或 URL 查询参数中携带 Token。HTTP JSON 请求体有大小上限。

### 子代理派发

`dot2api.config.json` 的 `agents` 是**精确的模型 + effort 映射**，可通过 `POST /v1/dot/dispatch/run`（`role`、`input`）调用。与普通请求共享同样的核验，没有“审核失败就替换成其它模型”。

这里的 Bot 和角色派发是此代理发起的独立 ASB 请求，**不等于已接管网页 Dot 内部的子代理调度系统**。

## 图像和本机诊断

主程序可选提供官方 OpenAI 图像 API，默认关闭。给 dot2api 进程配置独立的
`DOT2API_IMAGE_API_KEY`（OpenAI API 项目密钥）与 `DOT2API_API_KEY`（本机访问密钥），
再调用 `POST /v1/images/generations`（JSON）或 `POST /v1/images/edits`（JSON 或 multipart）。
客户端可以用 `Authorization: Bearer …` 或 `X-API-Key: …` 携带本机密钥；
两个同时提供时必须都匹配。不要在客户端传项目密钥。

图像请求只发往 [OpenAI 官方图像 API](https://developers.openai.com/api/docs/guides/image-generation)。
明确额度不足返回 `429 image_quota_exhausted`；不会自动切换账号或重发。这不是 Codex 额度或 Dot Cloud
回退，也不向 ASB 文字会话声明内联 `image_generation`。

`node scripts/dot2api.mjs doctor` 检查本机监听、运行实例身份、图像配置和 Bot 凭据元数据，
不调用上游。没有监听器与有不明监听器是不同情况；不要仅凭端口号停止其它进程。
主程序的 ASB 模式不会把调用方路径交给本地 Codex 工作区，也不会更改 Windows ACL 或沙箱。
工作区写入故障请从实际 Codex 客户端采集目录、版本和原始错误；服务状态文件写入不等同工作区写入。
Windows 可用 `node scripts/codex-workspace-probe.mjs <codex.exe 的绝对路径>` 实测现有 Codex 的
`:workspace` 沙箱是否能在临时工作区写入。验证沿用受管配置，只写入探测文件并在结束后清理，不调用模型，也不是 dot2api 的远程写入功能。
主程序明确拒绝带本地目录或沙箱设置的请求（`workspace_execution_unsupported`），以及 ASB 无法保留的自定义工具或其回传（`custom_tool_unsupported`），返回 422，不会把 `apply_patch` grammar 静默降级为普通函数。

可选配置 `audit.maxAttempts` 的正整数用于限制**一次请求**中身份证据不匹配导致的普通文本重试，
默认未设置。达到上限时返回 409，保留原会话，不放行错配正文，不重放工具结果。

## 凭据与备份

- `.state/bots.json`：Bot 配置和 AES-256-GCM 加密的导入凭据。
- `.state/conversations.json`：客户端会话绑定、恢复状态、工具关联和审计元数据；迁移时与 Bot 配置一同保存。
- `.state/bot-secrets.key`：当前本地实例的加密密钥。
- `.state/runtime.json`：本次实例的控制信息。
- `logs/`：后台服务日志。

以上都被 `.gitignore` 排除；界面仅返回配置状态与到期时间，不回传 access/refresh token。加密密钥与密文同在本机账号目录，不抵御该系统账号被控制；文件目录权限仍很重要。迁移导入凭据时应保护配置与密钥，或在新机重新导入。不要把 `.state`、日志、真实认证文件包含到分享压缩包里。

API 默认仅回环访问。若显式绑定外部地址，必须配置 `DOT2API_API_KEY`；管理页仍限定回环连接。跨机器对外暴露服务应置于可信的 TLS/网络边界之后。

## 测试与已知状态

```bash
node --test test/*.test.mjs             # 本地回归，不调用真实上游
python test/model-consistency-ui.py      # Playwright/Chromium：开关、持续重试、取消和手机布局
python test/model-picker-ui.py           # 模型列表与实时刷新回归
node scripts/smoke.mjs                   # 服务/管理页冒烟，不生成
node scripts/smoke.mjs --live            # 显式生成并要求实际模型证据
```

测试覆盖加密存储、凭据隔离、接入方式互斥、CSRF/API鉴权、同模型重试、SSE 错误内容不泄漏、字段缺失时拦截等。

2026-12-08 历史实测（旧策略，不代表当前严格双证据通过）：

- 该账号 ASB 目录只有 **`gpt-6-luna`、`gpt-5.6-luna`** 两个模型；`gpt-6.2-astra` 不在目录中，请求被 422 拒绝且未替换模型。
- `gpt-6-luna` 真实生成成功：`BOT-OK`，`policy=effort-evidence-required`，`modelVerified=false`（上游 `configurationUpdate` 只给 effort、不给 model）。
- 当时强制 `requireModelEvidence=true` 会返回 409 `model_identity_unverified`；当前版本已改为原线程持续重试，直到当前轮次模型和强度双证据通过或取消。

当时 `node scripts/smoke.mjs`（7 项控制面）与 `--live`（8 项含真实生成）通过；该历史结果不是当前策略的验收结果。当前版本验证以本次测试和实际日志为准。
