# Dot2API · Bot 工作台

本地 Bot 配置界面 + OpenAI 兼容接口，使用用户提供的 Codex Aeon 协议代码直连 **Codex Cloud ASB**。默认地址：`http://127.0.0.1:14326/`，API Base URL：`http://127.0.0.1:14326/v1`。

## 这一版明确的行为

- **单个 Node 进程直连 ASB**；不启动 Codex CLI、Magpie 或内部 14327 网关。
- 每个 Bot 独立保存凭据来源、模型、思考强度、说明和链接；线程/工具状态按 Bot 和凭据隔离。
- 模型与思考档位从该账号的 `DiscoveryService/ListModels` 读取，目录不可用时返回错误，不拼接其它网关模型。
- 指定的模型不匹配时只重试**同一模型**，最多重试一次（可配置 0–2 次）；没有跨模型兜底。
- 不把本地适配器自行填入的 `response.model` 或请求中的 effort 当作实测证据。
- 额度是否计费、账号是否有该模型的执行权限，以平台返回为准；目录可见与生成成功是两件事。

## 三个接入入口

| 入口 | 保存内容 | 当前行为 |
| --- | --- | --- |
| 本机 Codex | 凭据来源 `local` | 每次从 `CODEX_AUTH_PATH` 或 `CODEX_HOME/auth.json`（默认 `~/.codex/auth.json`）读取；不复制、不刷新另一应用的 rotating refresh token；不读取 Magpie 账号 |
| 手动导入 | Access Token，或带 `tokens.access_token` 的认证 JSON | 支持粘贴、选择 JSON 文件；可包含 refresh token/account ID；空白编辑保留旧凭据；生成前使用该 Bot 的凭据，不回退到其它账号 |
| Dots 链接 | 完整 `https://chatgpt.com/dots/...` 和独立凭据来源 | **支持保存和配置，执行绑定暂未开放**：完整 id 是不透明定位符，尚未证实对应的 ASB thread resolver；生成返回 `409 dot_binding_unverified`，不偷偷建立无关会话 |

**第三项不是第三种免登录鉴权方式。** 链接用来定位 Dot；访问仍需有效账号凭据。`~` 后缀既不截断，也不转换成 UUID。没有将“唯一且永不变化”当作保证；删除、分享权限及平台路由变化都可能影响后续访问。

已核查的 Codex 发布包把 Dot 深链接解析为 `{id, messageId?}`，保留完整 id，并转换到 `/dots/<encoded id>`。这不足以证明它等于 ASB `threadId`。获得确切 resolver 后才可把链接模式升级为可执行绑定。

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
2. 选择本机登录、手动导入或链接绑定入口。
3. Token 模式粘贴 `access_token`，或选择认证 JSON 文件。**不要把凭据发到聊天或放进 URL。**
4. 保存，再点连接检查/获取模型。该操作只请求目录，不发生成消息。
5. 选精确模型 ID 和其支持的思考强度，保存。
6. 点击发送测试消息才会调用推理；错误原样按状态展示，未通过核验不显示模型内容。
7. 设为默认 Bot，或通过请求头 `X-Dot2api-Bot` 指定。

纯 Access Token 有有效期。仅导入 Access Token 的 Bot 到期后需重新导入；同时导入 Refresh Token 的 Bot 可自动续期，其新凭据仅保存在本 Bot 的加密存储中。

## 模型核验

请求过程：

```text
解析 Bot → 读取其凭据 → 检查该账号 live 目录/支持档位
→ ASB Prewarm → Attach NDJSON → AddUserMessage
→ 缓冲输出与工具调用 → 收集本次上游身份字段
→ 一致：放行；不一致/无证据：同模型重试，仍失败返回 409
```

来源包括真实 NDJSON 的结构化 `configurationUpdate`、`modelRerouted` 和系统/开发者 `model_instructions` 条目。响应区分：

- `requestedModel` / `requestedEffort`：请求值。
- `observedModel` / `observedEffort`：上游实际提供的字段，缺失则 `null`。
- `modelVerified` / `effortVerified`：分别展示是否有匹配证据。
- `evidenceSource` / `attempts`：证据来源和逐次结果。

策略由 `audit.requireModelEvidence` 决定，默认 `false`：

- **任何相反证据都拦截**：上游给出 `modelRerouted`/`configurationUpdate` 且与请求不符，或 turn 失败、工具归属不符、缺少终止事件 → 拒绝（409/502），不交付任何内容。
- **上游完全不给模型字段**（本机账号即如此）：默认策略按“effort 已实测 + 终止成功”放行，但 `modelVerified:false`、`policy:"effort-evidence-required"`，不声称模型身份已证实。设为 `true` 则这种请求一律 409。

所以“请求与返回不一致就拒绝”仍然成立；区别只是**上游没有可比较字段**时，是显式标记为未证实，还是直接拒绝。

**流式接口仍返回 SSE，但先完整缓冲本轮再审核和交付。** 这是为了防止已经发出错误模型的正文/工具调用后再发现不一致。响应头 `X-Dot2api-Output-Mode: buffered-until-audit` 明确标识，不承诺即时首 token。审查上限每次 16 MiB；续接前轮/工具结果的请求不自动重试，避免重复副作用。

服务端字段也不是硬件级或密码学上的模型身份证明；这里只验证协议层的一致性。预先发一条 OK、缓存通过十分钟的旧门禁已不在主链路使用。

## API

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
- `GET /api/bots`、`POST /api/bots`、`PATCH /api/bots/:id`、`DELETE /api/bots/:id`。
- `POST /api/bots/:id/default`。
- `GET /api/bots/:id/models`。
- `POST /api/bots/:id/check`：只请求目录。
- `POST /api/bots/:id/test`：显式生成测试。

管理 API 仅回环连接，验证 Host、Origin、`X-CSRF-Token`；不支持跨站表单导入或 URL 查询参数中携带 Token。HTTP JSON 请求体有大小上限。

### 子代理派发

`dot2api.config.json` 的 `agents` 是**精确的模型 + effort 映射**，可通过 `POST /v1/dot/dispatch/run`（`role`、`input`）调用。与普通请求共享同样的核验，没有“审核失败就替换成其它模型”。

这里的 Bot 和角色派发是此代理发起的独立 ASB 请求，**不等于已接管网页 Dot 内部的子代理调度系统**。特定网页 Dot 的控制仍等待链接映射协议。

## 凭据与备份

- `.state/bots.json`：Bot 配置和 AES-256-GCM 加密的导入凭据。
- `.state/bot-secrets.key`：当前本地实例的加密密钥。
- `.state/runtime.json`：本次实例的控制信息。
- `logs/`：后台服务日志。

以上都被 `.gitignore` 排除；界面仅返回配置状态与到期时间，不回传 access/refresh token。加密密钥与密文同在本机账号目录，不抵御该系统账号被控制；文件目录权限仍很重要。迁移导入凭据时应保护配置与密钥，或在新机重新导入。不要把 `.state`、日志、真实认证文件包含到分享压缩包里。

API 默认仅回环访问。若显式绑定外部地址，必须配置 `DOT2API_API_KEY`；管理页仍限定回环连接。跨机器对外暴露服务应置于可信的 TLS/网络边界之后。

## 测试与已知状态

```bash
node --test test/bot-system.test.mjs     # 本地 mock 回归，不调用上游
node scripts/smoke.mjs                   # 服务/管理页冒烟，不生成
node scripts/smoke.mjs --live            # 显式生成并要求实际模型证据
```

测试覆盖加密存储、凭据隔离、CSRF/API鉴权、Dots pending 阻止执行、同模型重试、SSE 错误内容不泄漏、字段缺失时拦截等。

2026-12-08 本轮实测（本机 Codex 凭据）：

- 该账号 ASB 目录只有 **`gpt-6-luna`、`gpt-5.6-luna`** 两个模型；`gpt-6.2-astra` 不在目录中，请求被 422 拒绝且未替换模型。
- `gpt-6-luna` 真实生成成功：`BOT-OK`，`policy=effort-evidence-required`，`modelVerified=false`（上游 `configurationUpdate` 只给 effort、不给 model）。
- 强制 `requireModelEvidence=true` 时同一请求 409 `model_identity_unverified`，这是预期行为。

`node scripts/smoke.mjs`（7 项控制面）与 `--live`（8 项含真实生成）均通过。
