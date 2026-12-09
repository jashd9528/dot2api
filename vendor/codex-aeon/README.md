# magpie-codex-aeon (`Codex Aeon`)

[yetone/magpie](https://github.com/yetone/magpie) 的 **Codex Aeon** 供应商插件与可视化测试控制台。

将 Codex Cloud App Server Backend（`https://codex-cloud-backend.chatgpt.com/grpc`）的 `aeon_child` 实时流协议（`ThreadService/Prewarm` → `ThreadService/Attach` (`application/x-ndjson`) → `ThreadService/AddUserMessage`）原生接入 Magpie，同时提供：

- **Magpie 原生 Provider 插件**（Provider ID：`codex-aeon`，显示名：`Codex Aeon`）：
  - 主协议 `@ai-sdk/openai`（**OpenAI Responses**），同时原生声明 `@ai-sdk/openai-compatible`（**OpenAI 兼容**）与 `@ai-sdk/anthropic`（**Anthropic 兼容**）；
  - 实时拉取 `DiscoveryService/ListModels`（支持 `GPT-6.2-Sol`、`GPT-6.2-Astra`、`GPT-6.1 Terra`、`GPT-6.1-Sol`、`GPT-6-Sol`、`GPT-6-Luna`、`GPT-6-Astra`、`GPT-5.6-Luna` 及 `low`/`medium`/`high`/`xhigh`/`max`/`ultra` 思考等级）；
  - 一键导入本机 `~/.codex/auth.json`、手动粘贴 JWT Access Token、文件导入、OAuth 自动续期（`https://auth.openai.com/oauth/token`）与 `ReadAccountRateLimits` 用量卡片；
  - 干净的 `aeon_child` 空闲预热线程池（按模型与 `service_tier` 隔离，零会话串扰）、多轮会话线程复用与 `previous_response_id` 多轮会话链；
  - 原生客户端工具调用闭环（`Prewarm.dynamicTools` + `Attach` `serverRequest.itemToolCall` + `ThreadService/RespondServerRequest`），完整支持 OpenAI Chat Completions `tool_calls`、OpenAI Responses `function_call` 与 Anthropic `tool_use`（含并行工具调用及超时自动降级重放）；
  - 支持 `service_tier` 速度档位（`fast` / `priority` / `flex` / `ultrafast` / `default`，可通过请求体 `service_tier`、请求头 `X-Codex-Service-Tier`、Magpie 供应商选项 `fast_mode` 或界面「速度档位」配置）。
- **内置本地网关 & 测试台 UI**（默认 `http://127.0.0.1:14326`）：
  - 可在 Magpie 侧边栏「Codex Aeon」页面直接打开，也可直接在浏览器访问 `http://127.0.0.1:14326/`；
  - 支持速度档位切换（标准 / Fast / Flex）、协议检测、模型批量逐个检测与密钥管理（`cae_...`）；
  - 暴露标准 `/v1/models`、`/v1/responses`、`/v1/chat/completions`、`/v1/messages` 端点。

## 安装到本地 Magpie

```powershell
& "$env:LOCALAPPDATA\Programs\magpie\magpie.com" plugin add "F:\work\dot proxy\magpie plugins"
& "$env:LOCALAPPDATA\Programs\magpie\magpie.com" plugin login codex-aeon
```

## 独立启动与测试

```powershell
# 运行单元测试（Node 22+ 或 Bun）
node --test test/codex-aeon.test.mjs

# 独立启动本地网关与测试台 UI (http://127.0.0.1:14326/)
node server.mjs
```
