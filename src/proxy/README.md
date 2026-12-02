# Proxy 模块说明

`@ghcp/proxy` 是本仓库中面向客户端的 Copilot API 代理服务。它接收本地/内部客户端的 OpenAI、Anthropic Messages、Responses 兼容请求，按 `identity` 维护 OpenCode Copilot OAuth token，并把请求直接转发到 GitHub Copilot 后端。

## 1. 模块定位

Proxy 位于客户端与 GitHub Copilot 后端之间，负责：

- 对外提供 Copilot 兼容 API：`/chat/completions`、`/v1/messages`、`/responses`、`/v1/models`。
- 转发前把内联 base64 图片上传为 Copilot 附件并改用 URL，绕过网关按端点的请求体上限；另提供透传上传接口 `/copilot/chat/attachments`。
- 用本地 API Key 保护公共代理接口，用内部 Token 保护管理/服务间接口。
- 按用户身份（默认请求头 `X-User-Identity`）维护账号、Token 状态和请求统计。
- 分别连接 SSO 服务与 Login 服务：未知身份会触发 SSO 用户确保、EMU 同步，并由 Proxy 创建 Login 任务；手动重新授权 Copilot OAuth 也会创建 Login 任务。
- 单实例默认通过 SQLite 持久化账号、Copilot OAuth token 与最近请求统计；多实例可切换到共享 MySQL 8。
- 对 Copilot 上游 HTTP、网络和流读取错误保存完整诊断现场，并通过 Console 查看、下载或清空。

## 2. 核心功能

| 能力 | 代码位置 | 说明 |
| --- | --- | --- |
| 公共代理鉴权 | `src/auth/apiKey.ts` | 公共 Copilot 兼容接口必须提供 `Authorization: Bearer <API_KEY>` 或 `x-api-key: <API_KEY>`。 |
| 身份解析 | `src/auth/identityHeader.ts` | 从 `IDENTITY_HEADER` 读取身份；默认必填，关闭后缺省为 `default`。 |
| 内部接口鉴权 | `src/auth/internalAuth.ts` | `/api/*` 与 `/internal/*` 必须提供 `X-Internal-Token`。 |
| 账号初始化 | `src/copilot/copilotAuthManager.ts` | 首次访问未知 `identity` 时异步确保 SSO 用户、同步 GH 登录并分配 Copilot seat、创建账号并排队登录任务；请求先返回 202。 |
| Copilot OAuth 管理 | `src/accounts/copilotOauthTokenImport.ts`、`src/db/accountsRepo.ts` | 支持 `/models` 验证后 CSV 导入、Login 服务写入、失败标记和手动重新授权排队。 |
| 模型与路径校验 | `src/copilot/copilotClient.ts` | 使用 OAuth bearer 读取 `/models`，判断模型是否适用于当前 API 路径；缓存按 identity 隔离 1 小时，失败时可短期使用旧缓存。 |
| 请求转发 | `src/routes/compatible.ts` | 使用 OpenCode headers 转发 JSON/SSE 响应；上游 401 时先用同一 token 调 `GET /models` 复核，确认 token 失效才清除 OAuth token 并要求重新授权。 |
| 图片上传 | `src/routes/imageContent.ts`、`src/copilot/imageAttachments.ts` | 按端点识别内联 base64 图片，上传到 Copilot 附件 API 后替换为 URL；按 identity 缓存，失败时回退内联。 |
| 请求统计 | `src/db/requestStatsRepo.ts` | 记录路径、模型、成功/失败、失败原因、输入/输出/cache token；按账号保留最近 N 条。 |
| 错误诊断 | `src/diagnostics/*` | 保存原始入站请求、实际转发请求和上游错误响应；使用有界轮转的人类可读日志，可选递归脱敏。 |
| Claude Code 优化 | `src/routes/claudeCodeMode.ts`、`src/routes/claudeCodeCompat.ts`、`src/routes/anthropicModelProfiles.ts` | 可选开启，对 `/v1/messages*` 做 Anthropic/Claude Code 兼容处理、模型规范化和 profile 驱动的 thinking/effort 修正；支持请求头覆盖默认模式。 |

当前提供基于 Node test runner 的认证/迁移/路由测试和 `start:prod` 脚本；Dockerfile 未声明 `EXPOSE`/`HEALTHCHECK`。

## 3. 启动方式

以下命令均从仓库根目录执行。

### 3.1 开发运行

```bash
npm install
npm --workspace @ghcp/shared run build
cp src/proxy/.env.example src/proxy/.env
npm --workspace @ghcp/proxy run start
```

`start` 脚本实际执行 `tsx src/index.ts`。由于 `@ghcp/shared` 的运行时入口是 `dist/index.js`，首次运行前需要先构建 shared；Dockerfile 也执行了这一步。

健康检查：

```bash
curl http://localhost:3000/healthz
# {"status":"ok","service":"proxy"}
curl http://localhost:3000/readyz
# {"status":"ok","service":"proxy","storage":"sqlite"}
```

### 3.2 本地构建/运行

```bash
npm --workspace @ghcp/shared run build
npm --workspace @ghcp/proxy run build
(cd src/proxy && node dist/index.js)
```

Package scripts 提供 `start`、`start:prod`、`build`、`typecheck` 和 `test`。构建后直接运行时建议在 `src/proxy` 目录执行，以便 `dotenv` 读取本模块 `.env`；也可以使用 `start:prod` 或显式注入环境变量。

### 3.3 Docker

`src/proxy/Dockerfile` 支持从仓库根目录构建镜像：

```bash
docker build -f src/proxy/Dockerfile -t ghcp-proxy .
docker run --rm -p 3000:3000 --env-file src/proxy/.env ghcp-proxy
```

Dockerfile 会复制根 `package*.json`、`tsconfig.base.json` 和 `src`，执行 `npm install && npm --workspace @ghcp/shared run build`，最后运行 `npm --workspace @ghcp/proxy run start`。

## 4. 配置参数

Proxy 通过 `dotenv/config` 读取环境变量。未设置时使用 `src/config.ts` 的默认值；`src/proxy/.env.example` 是面向本模块的示例。

示例默认使用 SQLite，`MYSQL_*` 列为注释可选项，并非废弃变量。切换为 `STORAGE_DRIVER=mysql` 时取消所需项的注释并填写连接信息；`MYSQL_SSL_MODE` 只能填写 `disabled`、`required`、`verify-ca` 中的一个值，不能把选项列表作为值。

| 变量 | 代码默认值 / 示例值 | 必填 | 用途与关系 |
| --- | --- | --- | --- |
| `PORT` | `3000` / `3000` | 否 | HTTP 监听端口。 |
| `LOG_LEVEL` | `info`（shared logger 默认）/ `info` | 否 | 日志级别：`debug`、`info`、`warn`、`error`；无效值回退 `info`。 |
| `STORAGE_DRIVER` | `sqlite` / `sqlite` | 否 | `sqlite` 或 `mysql`；SQLite 只支持单实例，MySQL 用于多 Pod。 |
| `DB_PATH` | `./data/proxy.sqlite` / 同 | SQLite 模式 | SQLite 文件路径；启动时自动创建目录、开启 WAL。 |
| `MYSQL_URL` | 未设置 / 注释占位值 | MySQL 模式 | 所有 Proxy Pod 共享的 MySQL 8 连接 URL。 |
| `MYSQL_AUTO_MIGRATE` | `true` / `true` | 否 | 仅影响 MySQL；`false` 时跳过自动迁移，仅检查三张必需业务表存在且可读，不访问迁移历史。 |
| `MYSQL_CONNECTION_LIMIT` | `10` / `10` | 否 | 每个 Proxy Pod 的 MySQL 连接池上限。 |
| `MYSQL_SSL_MODE` | `disabled` / `disabled` | 否 | `disabled`、`required`（加密但不验证 CA）或 `verify-ca`；远程生产数据库应优先使用 `verify-ca`。 |
| `MYSQL_SSL_CA_PATH` | 未设置 / 空 | `verify-ca` 模式 | MySQL CA 证书文件路径。 |
| `IDENTITY_INIT_LEASE_SECONDS` | `900` / `900` | 否 | 多 Pod 首次初始化 identity 的数据库租约时间。 |
| `API_KEY` | 空字符串 / `change-me` | 是 | 公共代理接口的本地 API Key；为空时公共接口无法通过鉴权。 |
| `IDENTITY_HEADER` | `X-User-Identity` / 同 | 否 | 公共请求中用于绑定 proxy 账号的请求头名。 |
| `IDENTITY_HEADER_REQUIRED` | `true` / `true` | 否 | 为 `false` 时缺失身份头会使用 `default`。 |
| `CLAUDE_CODE_OPTIMIZED` | `false` / `true` | 否 | Claude Code 兼容优化和 `/v1/messages/count_tokens` 的默认模式；单个请求可用 `X-Claude-Code-Optimized: true|false` 覆盖。 |
| `INTERNAL_API_TOKEN` | 空字符串 / `change-me` | 是 | `/api`、`/internal` 鉴权；同时用于 Proxy 调用 SSO/Login 服务。 |
| `SSO_BASE_URL` | `http://localhost:7001` / 同 | 否 | SSO 服务地址；用于确保用户、读取 SSO 用户、同步 EMU。 |
| `LOGIN_BASE_URL` | `http://localhost:7003` / 同 | 否 | Login 服务地址；用于创建 Copilot OAuth 重新授权任务。 |
| `ENTERPRISE_SHORTCODE` | `octo` / `octo` | 否 | 初始化身份时从规范化 identity 末尾剥离 `_<shortcode>`，生成 SSO 用户名。GHE.com 模式下忽略（GH login 不带后缀）。 |
| `GITHUB_BASE_URL` | `https://github.com` / 同 | 否 | GitHub Web origin；host 以 `.ghe.com` 结尾时为 GHE.com 模式，忽略 `ENTERPRISE_SHORTCODE`。 |
| `REQUEST_STATS_PER_ACCOUNT_LIMIT` | `2` / `2` | 否 | 每个 identity 保留的请求统计条数；必须为正整数。 |
| `PROXY_ERROR_DIAGNOSTICS_ENABLED` | `true` / `true` | 否 | 是否保存 Copilot 上游失败诊断。关闭后控制台错误摘要仍会输出。 |
| `PROXY_ERROR_DIAGNOSTICS_DIR` | `./data/error-diagnostics` / 同 | 否 | 轮转文本日志目录；Compose 使用 `/data/error-diagnostics`。 |
| `PROXY_ERROR_DIAGNOSTICS_REDACT` | `false` / `false` | 否 | 是否脱敏敏感 headers 和 JSON 字段。默认不脱敏，会保存凭据与完整用户内容。 |
| `PROXY_ERROR_DIAGNOSTICS_MAX_FILE_MB` | `50` / `50` | 否 | 单个诊断文件目标上限 MB；必须为正整数。超大单条记录保持完整。 |
| `PROXY_ERROR_DIAGNOSTICS_MAX_FILES` | `5` / `5` | 否 | 包含当前文件在内的最大轮转文件数；必须为正整数。 |
| `PROXY_ERROR_DIAGNOSTICS_SHARED` | `false` / `false` | 否 | 在多 Pod 共用 RWX 根目录时启用实例隔离写入和聚合读取。 |
| `PROXY_INSTANCE_ID` | `HOSTNAME` / 空 | 共享诊断模式 | 当前 Pod 的安全目录标识；Kubernetes 建议通过 Downward API 注入 Pod 名。 |
| `COPILOT_API_BASE_URL` | `https://api.githubcopilot.com` / 同 | 否 | Copilot API base URL；GitHub.com 用默认值，GHE.com 为 `https://copilot-api.<sub>.ghe.com`。 |
| `OPENCODE_VERSION` | `1.0.0` / `1.18.4` | 否 | 生成 `User-Agent: opencode/<version>`。 |
| `OPENCODE_USER_AGENT` | 未设置 / 未设置 | 否 | 显式覆盖完整 User-Agent；非空时优先于 `OPENCODE_VERSION`。 |
| `GITHUB_API_VERSION` | `2026-08-01` / 同 | 否 | `X-GitHub-Api-Version` 请求头。 |
| `PROXY_IMAGE_UPLOAD_MODE` | `always` / `always` | 否 | 内联 base64 图片上传为 Copilot 附件 URL 的策略：`always`、`auto` 或 `off`；非法值启动失败。详见[图片上传](#图片上传)。 |
| `PROXY_MAX_REQUEST_BODY_MB` | `64` / `64` | 否 | Proxy 自身的入站 JSON body 上限（MiB），必须为正整数；原先固定为 20 MB。客户端仍以内联 base64 发图，因此它决定单个请求能携带多少、多大的图片；仅用于保护 Proxy 内存，超限返回 JSON 413。 |
| `PROXY_SAFEGUARDS_MODE` | `classifier` / `classifier` | 否 | Claude Code Auto Mode 服务端 `safeguards` 适配模式：`classifier`（默认，成对剥离并由 Proxy 内置分类器回填 `safeguard_results`）、`strip`（仅成对剥离防 CAPI 400）或 `off`（原样透传 `safeguards` 与 `dangerous-tool-use-*`）；非法值启动失败。 |
| `PROXY_SAFEGUARDS_CLASSIFIER_MODEL` | 未设置 / 未设置 | 否 | 显式指定用于 `safeguards` 评估的 Copilot 模型 ID；未设置时按当前账号 `/models` 自动选择轻量模型（优先 `claude-haiku-5.5` / `claude-haiku-4.5` / `gpt-4.1-mini` / `gpt-4o-mini` / `gpt-5-mini`，最终兜底当前主请求模型）。 |
| `PROXY_SAFEGUARDS_TIMEOUT_SECONDS` | `25` / `25` | 否 | 单次 `safeguards` 分类器评估超时秒数（正整数）；超时时按 fail-closed 标记 `unavailable/timeout`。 |

### `.env` 与 runtime Settings

Proxy 当前没有 runtime settings 表、Settings 页面字段或 `/api/settings/runtime` 接口；上表全部是启动期环境变量，修改后需要重启 Proxy。密钥、服务地址和数据库连接不会写入业务数据库。

`REQUEST_STATS_PER_ACCOUNT_LIMIT` 是 env-only 的数据保留策略：每次写入统计后清理当前 identity 的旧记录，服务启动时还会对所有 identity 清理一次。代码、Compose fallback、根 `.env.example` 和 `src/proxy/.env.example` 均默认为 `2`。该值必须是正整数。

错误诊断同样是 env-only。默认启用并写入 `diagnostics.log`、`diagnostics.1.log` 等轮转文件；Compose 的目录位于现有 `proxy-data` volume，容器重启后仍保留。每条记录直接列出 headers、格式化后的 JSON/text body、入站请求和实际上游请求的 curl 命令。`PROXY_ERROR_DIAGNOSTICS_REDACT=false` 时，文件会原样包含 API Key、Copilot Authorization、用户 prompt、工具参数和响应内容，必须限制 volume、备份和 Console 管理员权限。设置为 `true` 后会脱敏敏感 headers，并递归脱敏可安全解析的 JSON；无法安全脱敏的非 JSON 或不完整 body 不写正文。

根 `.env` 还包含其他服务的变量，但 Proxy 只读取上表项目。Docker Compose 只会把 `docker-compose.yml` 中 Proxy `environment` 明确列出的变量传入容器。

### 日志等级与错误诊断

`LOG_LEVEL` 是最低控制台日志等级：

| 设置 | 控制台输出 | 推荐场景 |
| --- | --- | --- |
| `debug` | debug、info、warn、error | 短时间排障；会额外打印经过常规 logger 脱敏的入站 headers。 |
| `info` | info、warn、error | 生产默认，能看到常规操作、上游 4xx 和严重故障。 |
| `warn` | warn、error | 只关注异常；仍能看到上游 4xx/5xx。 |
| `error` | error | 仅严重故障；上游 4xx 警告会被隐藏，不建议常态使用。 |

无效值和未设置都按 `info` 处理。完整错误现场是否落盘由 `PROXY_ERROR_DIAGNOSTICS_ENABLED` 独立控制，不要求开启 `debug`；脱敏开关也只影响诊断文件，不改变普通 logger 的脱敏。

## 5. 接口与 API 边界

### 5.1 通用鉴权

公共 Copilot 兼容接口需要：

```http
Authorization: Bearer <API_KEY>
# 或 x-api-key: <API_KEY>
X-User-Identity: <identity>
Content-Type: application/json
X-Claude-Code-Optimized: true|false  # 可选；覆盖 CLAUDE_CODE_OPTIMIZED 默认值
```

内部管理/服务间接口需要：

```http
X-Internal-Token: <INTERNAL_API_TOKEN>
```

`GET /healthz` 不需要鉴权。

### 5.2 健康检查

| 方法 | 路径 | 认证 | 响应 |
| --- | --- | --- | --- |
| `GET` | `/healthz` | 无 | `{ status: "ok", service: "proxy" }` |

### 5.3 公共 Copilot 兼容接口

| 方法 | 路径 | 认证 | 请求核心结构 | 响应核心结构 |
| --- | --- | --- | --- | --- |
| `GET` | `/v1/models` | API Key + identity | 可选请求头 `X-Cache: false` 强制绕过当前 identity 的内存缓存并禁止 stale fallback | 非优化模式返回 OpenAI/Copilot 风格 `{ object: "list", data: [...] }`。Claude Code 优化模式下只返回支持 `/v1/messages` 的模型，并返回 Anthropic 风格 `{ data: [{ type: "model", id, display_name, max_input_tokens, max_tokens }], has_more, first_id, last_id }`；`id` 保持 Copilot 原始模型名。 |
| `POST` | `/chat/completions` | API Key + identity | JSON 对象，必须含 `model: string`；其余字段保持上游 Chat Completions 形状 | 直接返回 Copilot 上游状态、`content-type` 和 body；支持 SSE。 |
| `POST` | `/responses` | API Key + identity | JSON 对象，必须含 `model: string`；其余字段保持上游 Responses 形状 | 同上。 |
| `POST` | `/v1/messages` | API Key + identity | JSON 对象，必须含 `model: string`；其余字段保持 Anthropic Messages 形状 | 同上；优化模式会做 Claude Code 兼容预处理。 |
| `POST` | `/v1/messages/count_tokens` | API Key + identity | 仅当前请求解析为优化模式时可用；JSON 对象，必须含 `model: string` | 优先转发到上游；若上游返回 404/405/413/501，则本地估算并返回 `{ input_tokens: number }`。 |
| `POST` | `/copilot/chat/attachments?name=<name>&content_type=<mime>` | API Key + identity | 原始图片字节，`Content-Type: application/octet-stream`，最大 20 MiB（超限返回 JSON 413） | 用当前 identity 的 OAuth token 转发到 Copilot 附件上传地址，原样返回上游状态和 body，例如 `201 {"url": ...}`；网络错误或超时返回 `502 api_error`。不记请求统计；`PROXY_IMAGE_UPLOAD_MODE=off` 时返回 404。其他错误状态见[图片上传](#图片上传)。 |
| 任意 | `/v1/files*` | API Key + identity | 当前未提供 Files API | 优化模式下返回 Anthropic 风格 `not_supported`；非优化模式走统一 404。 |

边界说明：

- Proxy 不在 OpenAI/Anthropic/Responses 之间转换请求体；调用方必须发送目标路径对应的 body；非常简单的透传模式。除 Claude Code 优化模式的预处理外，唯一的改写是在原格式内把内联 base64 图片替换为 Copilot 附件 URL，见[图片上传](#图片上传)。
- 转发前会检查 `body.model` 是否存在、模型是否支持当前路径；不支持时返回 400。
- 上游 401 不一定是 token 失效：Copilot 对部分请求内容也返回 401，例如 Responses 输入中带有其他账号产生的历史条目（`input item ID does not belong to this connection`）。因此 LLM 转发收到 401 时，Proxy 会用同一 token 调一次 `GET /models` 复核（同一 identity + token 的并发复核在进程内合并，结果不缓存）：
  - 复核返回 401：清除当前 identity 的 OAuth token 并标记为 `expired`，原样返回上游 401；管理员需要重新授权或导入新 token。
  - 复核成功：保留 token，向客户端返回 `400 invalid_request_error`，消息附带上游错误并提示开启新会话或移除相关历史条目（`/v1/messages*` 使用 Anthropic 错误形状）。
  - 复核因网络错误、5xx 等无法判定：保留 token，原样返回上游 401。
  - 以上情况的诊断记录与请求统计仍记为上游 `HTTP 401`。`GET /v1/models` 及转发前的模型路径检查本身就是 `/models` 调用，返回 401 时直接清除 token。
- 403 作为 seat/组织策略错误透传，不清除 token。附件上传（自动上传或透传接口）返回的 401 不清除 token。
- 未知 identity 会触发初始化并返回 202：`{ error: { code: "account_initializing", ... } }`。
- 不支持的路径返回 404，并列出当前支持路径。
- 所有 POST 转发都会向 Copilot 发送 `x-initiator`、`X-Interaction-Id` 和 `X-Interaction-Type`（同时保持 `X-Request-Id` 为每次请求独立的随机 UUID）：
  - `x-initiator`：若入站 `x-initiator` 去除首尾空白并忽略大小写后为 `user` 或 `agent`，Proxy 会优先采用并规范为小写；其他值不会透传，而是回退到请求内容与子代理头判断。无合法 header 时，subagent 请求（含 `x-claude-code-agent-id` / `x-opencode-parent-session-id` / `x-parent-session-id`）、Anthropic Messages 的末条 `tool_result`、compact/summary 和自动 `Please continue.`，Chat Completions 的末条 `role:"tool"`，以及 Responses 的末条 `*_call_output` 输入会判为 `agent`，其余请求判为 `user`。
  - `X-Interaction-Id`：无状态分层解析会话级 ID——优先读取入站会话头（`x-interaction-id`、`x-claude-code-session-id`、`x-session-affinity`、`x-opencode-session`、`x-opencode-parent-session-id`、`x-parent-session-id`、`x-opencode-session-id`、`x-session-id`、`session_id`；subagent 复用主会话/父会话 ID 共享缓存亲和），其次读取请求体 `prompt_cache_key` 或 `metadata.user_id` 中的会话 ID，最后回退到 `(system/instructions, 首条 user 消息)` 的内容指纹（完全无首条 user 内容时回退随机 UUID）；所有确定性来源一律结合 `identity` 经 RFC 4122 UUIDv5 归一为标准 UUID，保证多账号隔离与水平扩展一致性。
  - `X-Interaction-Type`：合法入站 `x-interaction-type` 优先透传并规范为小写；否则 compact 请求发送 `conversation-compaction`，命中 subagent 头发送 `conversation-subagent`，其余常规请求发送 `conversation-agent`。
  - 以上规则同时适用于直接转发和 Claude Code 优化模式（覆盖 `/chat/completions`、`/responses`、`/v1/messages`、`/v1/messages/count_tokens`）。

#### 图片上传

Copilot 网关按端点限制请求体字节数，与模型无关：

| 端点 | 请求体上限 | 影响 |
| --- | --- | --- |
| `/chat/completions` | 5 MiB（5,242,880 字节） | Gemini 只能走该端点，单张内联 base64 图片的原图只能到约 3.75 MiB。 |
| `/responses` | 32 MiB（33,554,432 字节） | 整个请求（含全部内联图片）合计受限。 |
| `/v1/messages` | 32 MiB（33,554,432 字节） | 同上。 |

Proxy 参照 VS Code Copilot Chat：转发前把每张内联 base64 图片上传到 Copilot 附件 API，再用返回的 URL 替换请求中的图片。改用 URL 后，网关逐个拉取附件，只限制单图（原图约 ≤ 15 MiB），不限制单个请求的总量；每张图片在请求体中只占几百字节。上传使用当前 identity 自己的 OpenCode OAuth token，即调用 Copilot API 的同一凭据，不需要新凭据：

```http
POST https://uploads.github.com/copilot/chat/attachments?name=<name>&content_type=<mime>
Authorization: Bearer <OAuth token>
Content-Type: application/octet-stream

<图片二进制字节>
```

成功时返回 `201 {"url":"https://github.com/github-copilot/chat/attachments/<uuid>"}`。

处理方式只由请求路径决定，因此覆盖所有模型：走 chat 的 Gemini / GPT-4.x / Claude、走 responses 的 GPT-5+ / codex、走 messages 的 Claude，以及这些端点上的其他模型。

| 端点 | 识别的内联图片 | 改写为 |
| --- | --- | --- |
| `/chat/completions` | `messages[].content[]` 中 `type:"image_url"`，且 `image_url.url`（或字符串形式的 `image_url`）为 `data:image/*;base64,...` | `image_url: { url, media_type, ...其他字段（如 detail） }`；Copilot 要求 URL 图片带 `media_type`。 |
| `/responses` | `input[]` 项的 `content[]`，以及 `function_call_output` 列表输出 `output[]` 中 `type:"input_image"`，且 `image_url` 为 data URL | `image_url: "<url>"`，保留 `detail`。其他项的 `output[]`（如 Codex exec 的 `custom_tool_call_output`）保持内联：Copilot 不解析其中的附件 URL，会原样交给模型而无法下载。 |
| `/v1/messages` | `messages[].content[]` 及 `tool_result.content[]` 中 `type:"image"`、`source.type:"base64"` 的 block | `source: { type: "url", url }`，保留 `cache_control`。 |

已经是 http(s) URL 的图片、`file_id`、非图片 data URL（如 PDF），以及 `/v1/messages/count_tokens` 的 body 都原样透传。

**Vision header**：只要请求包含图片（内联或 URL），三个端点都会发送 `Copilot-Vision-Request: true`，判断规则与 OpenCode 相同：chat 看是否有 `image_url` part；responses 看 `content` 或 `output` 中是否有 `input_image`；messages 看是否有 `image` block（含 `tool_result` 内）。此前只有 Claude Code 优化模式会发送。

**上传模式**（`PROXY_IMAGE_UPLOAD_MODE`）：

| 值 | 行为 |
| --- | --- |
| `always`（默认） | 上传所有符合条件的内联图片，与 VS Code 一致；每张新图片增加一次上传往返。 |
| `auto` | 先替换缓存中已有的图片；序列化后的上游 body 仍超过端点上限（chat 5 MiB，responses/messages 32 MiB）时，才上传其余内联图片。 |
| `off` | 不上传，透传上传接口返回 404；仍会发送 vision header。 |

**大小限制**：

- 入站上限 `PROXY_MAX_REQUEST_BODY_MB`（默认 64 MiB）：客户端仍以内联 base64 把图片发给 Proxy，该值决定单个请求能携带多少、多大的图片。上传后上游 body 很小，Copilot 只限制单图（原图约 15 MiB）；原先固定的 20 MB 连一张接近上限的图片都放不下（15 MiB 原图 ≈ 20 MiB base64）。该上限只用于保护 Proxy 内存，单个请求的内存峰值约为 body 的 3 倍；超限返回 JSON 413。
- 单图：解码后超过 15 MiB − 4 KiB 的图片不上传，保持内联；`/responses` 内联仍可携带约 24 MiB，chat 会被上游 413。上传文件名是确定性的短名 `img-<sha256 前 16 位 hex>.<ext>`，因为文件名等元数据也计入单图 20 MiB 额度。
- `/v1/messages` 的单图上限更低：网关只解析 base64 不超过 5,000,000 字节（原图 ≤ 3,750,000 字节）的附件 URL，超过时返回纯文本 `413 Request Entity Too Large`（实测 3,750,000 字节通过、3,760,000 字节 413；同一张图走 `/chat/completions` 不受此限制）。而内联 base64 在 `/v1/messages` 上单图可到约 7.5 MiB，所以该端点只上传原图 ≤ 3,750,000 字节的图片，更大的保持内联；即使同一张图已在其他端点上传过，也不会复用其 URL。
- 透传上传接口：body 最大 20 MiB，超限返回 JSON 413。

**缓存与多实例**：

- 进程内缓存按 identity 隔离，用某个用户 token 上传的附件不会给其他用户复用。
- key 为媒体类型 + base64 的 sha256；TTL 为上传后 1 小时，LRU 最多 5000 条；同一张图片的并发上传会合并为一次。
- 缓存只在单个 Proxy 实例内。多实例时每个实例可能各上传同一张图片一次，确定性文件名保证结果一致。
- 使用了附件 URL 的请求收到上游 400/404/422 时，会淘汰这些缓存条目，失效 URL 在下一次请求时自愈；Proxy 不自动重试。

**失败回退**：

- 上传失败不会让客户端请求失败：该图片按原样内联发送。
- 上传返回 401/403/404、网络错误或超时（60 秒）：该 identity 暂停上传 5 分钟。
- 返回 400/413/415/422：该图片 1 小时内不再重试。
- 返回 429/5xx：不缓存失败结果。
- 单个请求最多 4 个并发上传。
- 上传失败只写一行 WARN 日志，不生成错误诊断记录，也不记入请求统计；不会使 identity 的 OAuth token 失效。

**上传地址与 GHE.com**：上传地址由 `GITHUB_BASE_URL` 自动推导，无需配置：`https://github.com`（及其他非 `*.ghe.com` host）为 `https://uploads.github.com/copilot/chat/attachments`；`https://<subdomain>.ghe.com` 为 `https://uploads.<subdomain>.ghe.com/copilot/chat/attachments`。GHE.com 地址已实测：上传返回 `201`，URL 形如 `https://<subdomain>.ghe.com/github-copilot/chat/attachments/<uuid>`，并可在请求中正常使用。上传失败只会让图片回退为内联 base64。Proxy 需要能出网访问该地址（GitHub.com 为 `uploads.github.com:443`）。

**透传上传接口**：供已经自行按 VS Code 方式上传图片的客户端使用。

```bash
curl "http://localhost:3000/copilot/chat/attachments?name=screenshot.png&content_type=image/png" \
  -H "Authorization: Bearer $API_KEY" \
  -H "X-User-Identity: alice" \
  -H "Content-Type: application/octet-stream" \
  --data-binary @screenshot.png
# 201 {"url":"https://github.com/github-copilot/chat/attachments/<uuid>"}
```

- 鉴权与其他公共接口相同（API Key + identity header）；body 为原始图片字节。
- Proxy 用当前 identity 的 OAuth token 转发到上传地址，`name` 清洗为只含 `[A-Za-z0-9._-]` 的字符。
- 不记入请求统计。`PROXY_IMAGE_UPLOAD_MODE` 不为 `off` 时，404 响应的支持路径提示中会列出该路径。
- 客户端随后在 `/chat/completions` 中使用该 URL 时，必须自己带上 `media_type`，例如 `{"type":"image_url","image_url":{"url":"<url>","media_type":"image/png"}}`。

| 情况 | 返回 |
| --- | --- |
| `PROXY_IMAGE_UPLOAD_MODE=off` | 统一的不支持路径 `404`。 |
| `Content-Type` 不是 `application/octet-stream` | `415 invalid_request_error`（OpenAI 形状）。 |
| body 为空；`content_type` 缺失或格式不对（应形如 `image/png`） | `400`。 |
| body 超过 20 MiB | JSON `413 request_too_large`。 |
| 账号未就绪 | 与其他接口相同：`202` / `409` / `503`。 |
| 访问上传地址时网络错误或超时 | `502 api_error`。 |
| 其他 | 原样返回上传地址的状态和 body，包括 4xx（成功为 `201 {"url": ...}`）；上传地址返回 401 不会使 identity 的 OAuth token 失效。 |

#### Claude Code 优化模式

当请求解析为 Claude Code 优化模式时，Proxy 将 `/v1/messages` 和 `/v1/messages/count_tokens` 视为 Claude Code 入口，但仍然转发到 Copilot 原生 Anthropic Messages API，不做 Anthropic/OpenAI 大模型协议转换。默认值来自 `CLAUDE_CODE_OPTIMIZED`，单个请求可用 `X-Claude-Code-Optimized: true|false` 覆盖。当前优化逻辑包括：

- **模型与路径**：`GET /v1/models` 只暴露 Copilot `/models` 中支持 `/v1/messages` 的模型；请求体中的 Claude 日期后缀模型名会先规范化，例如 `claude-sonnet-4-5-20250929` -> `claude-sonnet-4.5`，再做路径校验和上游转发。
- **模型 profile**：`anthropicModelProfiles.ts` 维护 Claude 模型的 thinking/effort 能力。enabled-only 模型会去掉不支持的 `output_config.effort`，并把 `thinking.type=adaptive` 改成合法的 enabled 形态；adaptive-only 模型会把 `thinking.type=enabled` 改成 `adaptive`；预算会限制到 profile 上限并保持 `< max_tokens`，thinking 打开时会把强制工具选择 `any/tool` 改成 `auto`。
- **请求体清理**：递归移除 `cache_control.scope`；删除 Claude Code 注入的易变 `# currentDate` 块；过滤无签名、占位或签名含 `@` 的历史 assistant `thinking` 块；去掉 `"Tool loaded."` 边界消息；合并普通 user message 内的 `tool_result + text`，但含 `tool_reference` 的 ToolSearch result 保持独立 content，避免构造 Copilot 不接受的混合 block；末尾 assistant message 后追加 `Please continue.`；非 `defer_loading` 的 `mcp__ide__executeCode` 会被移除。
- **mid-conversation system**：对多数模型，历史中间位置的 `role:"system"` 会改成 `role:"user"`，并给首个 text block 加 `[Claude Code injected]\n` 前缀；仅 profile 标记可接受且位置合法的模型会保留原 system message。
- **Headers / beta**：转发时使用 OpenCode 风格 header：OAuth `Authorization: Bearer`、`User-Agent: opencode/<version>`、`X-GitHub-Api-Version: 2026-08-01`、`Openai-Intent: conversation-edits`、`X-Interaction-Id`、`X-Interaction-Type` 和 `x-initiator`。`anthropic-version` 默认 `2023-06-01`；`anthropic-beta` 只保留允许的 token，并按请求内容派生 `interleaved-thinking-2025-05-14`、`context-management-2025-06-27`、`advanced-tool-use-2025-11-20`、`token-counting-2024-11-01`；会丢弃 `claude-code-*`、陈旧 prompt-caching 和已知 Copilot 不接受的全局 beta。
- **请求意图与会话标识**：沿用公共 POST 转发的 `x-initiator`、`X-Interaction-Id`（内容指纹兜底基于已剥离 `# currentDate` 的预处理请求体）与 `X-Interaction-Type` 规则；compact 无论 initiator 是否由 header 覆盖，都会发送 `X-Interaction-Type: conversation-compaction`（除非入站显式传入合法 `x-interaction-type`）。
- **视觉与不支持能力**：请求中出现 image content block（含 `tool_result` 内）时设置 `Copilot-Vision-Request: true`；该规则现已适用于所有端点和非优化模式，见[图片上传](#图片上传)。`/v1/files*` 返回 Anthropic 风格 `not_supported`；`web_search` / `web_search_*` server tool 会在本地前置拒绝，提示改用支持的模型/账号或 MCP 搜索工具。
- **token count**：`/v1/messages/count_tokens` 复用同一套 body 预处理和前置错误检查，但不做图片上传改写，优先转发 Copilot；若上游返回 404/405/413/501，则用本地 JSON 长度估算 `{ input_tokens }`，其中每个 image block 固定按 1600 tokens 计、不计 base64 长度（旧估算会严重高估，可能过早触发 compact）。
- **SSE**：`/v1/messages` 的 SSE 基本透传，保留 Copilot 扩展字段；仅过滤 Copilot 末尾的 OpenAI 风格 `[DONE]` 事件，避免 Claude Code 按 Anthropic SSE 解析时报错。
- **Auto Mode Safeguards 适配**：Copilot API 当前会剥离 `dangerous-tool-use-*` beta 并在请求体含 `safeguards` 时返回 400。默认 `PROXY_SAFEGUARDS_MODE=classifier` 下，Proxy 会在 `/v1/messages` 与 `/v1/messages/count_tokens` 成对剥离 `safeguards` 与 `dangerous-tool-use-*`，并在 `/v1/messages` 成功响应中回填标准 `safeguard_results`（非流式写入顶层，流式仅暂存末尾 `message_delta` 与 `message_stop` 并在 `delta.safeguard_results` 注入后放出）：无 `tool_use` 零额外调用直接回 `available` + `{}`；有 `tool_use` 时统一打包发 1 次非流式分类器评估，异常/超时/漏评均严格 fail-closed 标为 `unavailable`。若上游已返回 `safeguard_results` 则原样透传；`strip` 模式仅做剥离，`off` 模式成对透传。

当请求解析为非优化模式时，Proxy 不会因为请求来自 Claude Code 就拒绝；`POST /v1/messages` 仍会按 Anthropic Messages 形状直接转发，但不会做 Claude Code body 预处理，也不会开放 `/v1/messages/count_tokens`。

公共兼容接口的主要拒绝/错误返回逻辑：

| 场景 | 返回 |
| --- | --- |
| 缺 API Key | `401 missing_api_key`，提示使用 `Authorization: Bearer` 或 `x-api-key`。 |
| API Key 不匹配 | `401 invalid_api_key`。 |
| 缺 identity header，且 `IDENTITY_HEADER_REQUIRED=true` | `400 missing_identity_header`。 |
| `X-Claude-Code-Optimized` 不是合法布尔值 | `400 invalid_request_error`。 |
| 请求 body 超过 `PROXY_MAX_REQUEST_BODY_MB`，或不是合法 JSON | 返回 JSON 而不再是 Express 的 HTML 错误页（`/api`、`/internal` 不变）。超限为 `413`：`/v1/messages*` 返回 `{"type":"error","error":{"type":"request_too_large","message":"Request body exceeds the proxy limit of <N> MiB."}}`，其他路径返回 `{"error":{"message":"...","type":"invalid_request_error","code":"request_too_large"}}`。非法 JSON 为 `400`，消息为 `Request body is not valid JSON.`，按路径使用同样两种形状，类型为 `invalid_request_error`。 |
| 请求 body 不是 JSON 对象 | `400 invalid_request_error`。 |
| 请求 body 缺少字符串类型 `model` | `400 invalid_request_error`。 |
| `model` 不存在，或不支持当前路径 | `400 invalid_request_error`。 |
| 当前请求解析为非优化模式时请求 `/v1/messages/count_tokens` | `404 invalid_request_error`，并列出当前支持路径。 |
| 请求未支持路径，例如 `/v1/files*` | `404 invalid_request_error`；优化模式下 `/v1/files*` 返回 Anthropic 风格 `not_supported`。 |
| 上游 Copilot 返回 401/403 | 返回对应 `401` / `403`；例外：上游 401 但 `GET /models` 复核 token 有效时，返回 `400 invalid_request_error`（见上文边界说明）。 |
| 其他上游或转发错误 | 通常返回 `502 api_error`。 |

当 Copilot 上游失败时，Proxy 只在常规控制台输出一行摘要，并提供 `diagnosticId` 与诊断文件关联：

- 上游 HTTP 4xx 使用 `WARN upstream-http-error`。
- 上游 HTTP 5xx、fetch/network/abort 和响应流读取失败使用 `ERROR`。
- 摘要包含 identity、path、model、状态码、上游 URL 和 body 字节数，不输出完整正文。
- 诊断文件记录原始入站 method/URL/raw headers/raw body、转换后实际发送的 URL/headers/body，以及上游 status/headers/body 或异常 stack。
- `/v1/messages/count_tokens` 遇到 404/405/413/501 后即使成功使用本地估算，也会记录该次上游失败。
- 响应诊断最多捕获 20 MB 并标记截断；入站原始 body 最多捕获 `PROXY_MAX_REQUEST_BODY_MB`（默认 64 MiB），压缩请求保存解压前原始字节，`application/octet-stream` 上传请求不捕获 body。
- 入站和实际上游**请求** body（未编码的 JSON）中超过 4096 字符的 base64 内容会替换为摘要，与是否脱敏无关：data URL 记为 `[elided base64 data URL: <mime>, <bytes> bytes, sha256=<16 hex>]`，`{type:"base64", data}` 的 `data` 记为 `[elided base64: <media_type>, <bytes> bytes, sha256=<16 hex>]`。响应 body 不变；代价是诊断中的 curl 无法再重放原图。

### 5.4 管理接口 `/api/*`

全部要求 `X-Internal-Token`。

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| `GET` | `/api/accounts?q=&page=&pageSize=&sort=&dir=` | 查询参数可选；`sort` 支持 `identity`、`ssoUser`、`ghLogin`、`copilotOauthStatus`、`createdAt`、`updatedAt`；`dir` 支持 `asc`/`desc` | `PageResponse<ProxyAccountDto>`，不返回原始 Token。 |
| `GET` | `/api/accounts/:identity` | 路径参数 identity | `ProxyAccountDto`；不存在返回 404。 |
| `DELETE` | `/api/accounts/:identity` | 路径参数 identity | 删除该 Proxy account、OAuth credential 和 request stats；不删除 SSO/GH 用户。返回 `DeleteProxyAccountResult`。 |
| `POST` | `/api/accounts/copilot-oauth-token/import` | `{ csvText: string }`；CSV 头必须是 `name,copilotOauthToken`，name 不可重复 | `BatchResult<ImportCopilotOauthTokenRow>`；每个 token 通过 `/models` 验证后才写入。 |
| `GET` | `/api/accounts/:identity/request-stats?limit=` | `limit` 默认 100，最大 1000 | `ProxyRequestStatDto[]`。 |
| `GET` | `/api/request-stats?limit=` | 同上 | 跨账号最近请求统计。 |
| `POST` | `/api/accounts/:identity/copilot-oauth/reauthorize` | `{ credentialMode: "default", ssoType? }` 或 `{ credentialMode: "override", ssoPassword, ssoType? }`；兼容旧的非空密码请求 | 标记 OAuth `refreshing` 并创建 Login 任务，返回 `ProxyAccountDto`；提交后账号被删除则明确返回冲突。 |
| `GET` | `/api/error-diagnostics?page=&pageSize=` | 分页参数可选，`pageSize` 最大 100 | `ProxyErrorDiagnosticsListResponse`，只返回摘要并指明功能是否开启、是否脱敏。 |
| `GET` | `/api/error-diagnostics/:id` | 诊断 UUID | `ProxyErrorDiagnosticDetailDto`，包含摘要字段和完整人类可读日志；不存在返回 404，功能关闭返回 503。 |
| `GET` | `/api/error-diagnostics/:id/download` | 诊断 UUID | 以 `Content-Disposition: attachment` 下载 `.log` 文本。 |
| `DELETE` | `/api/error-diagnostics` | `{ confirm: true }` | 原子清空全部轮转文件；未确认返回 400。 |

### 5.5 服务间接口 `/internal/*`

全部要求 `X-Internal-Token`，主要供 Login 回写 Copilot OAuth token/失败状态，以及 SSO 删除用户时清理账号。

| 方法 | 路径 | 请求 | 响应 |
| --- | --- | --- | --- |
| `PUT` | `/internal/accounts/:identity/copilot-oauth-token` | `{ oauthAttemptId: string, copilotOauthToken: string, ghLogin?: string }`；授权代次和 token 必填 | 仅当前授权代次匹配时保存 token；过期任务返回 409。 |
| `DELETE` | `/internal/accounts/by-sso-user/:ssoUser` | 路径参数 ssoUser | `{ ssoUser, matchedAccounts, deletedAccounts, deletedRequestStats }`。 |
| `POST` | `/internal/accounts/:identity/mark-copilot-oauth-failed` | `{ oauthAttemptId: string }` | 仅当前授权代次匹配时将 OAuth 状态置为 `failed`；过期失败回写被忽略。 |

## 6. 数据结构

### 6.1 SQLite / MySQL 表

`src/db/connection.ts` 根据 `STORAGE_DRIVER` 创建 SQLite provider 或 MySQL 连接池。SQLite 会按 `DB_PATH` 创建目录、启用 WAL 和外键；MySQL 要求 8.x/InnoDB，默认自动迁移，并通过 advisory lock 保证多个 Pod 并发启动时只有一个实例执行 schema migration。两种 provider 暴露相同的异步账号、统计和初始化租约语义。

#### MySQL 低权限运行

当运行账号没有 `CREATE`、`ALTER` 权限时，由管理员提前准备好与当前版本匹配的业务表，并向 Proxy 容器实际注入以下环境变量：

```dotenv
STORAGE_DRIVER=mysql
MYSQL_URL=mysql://proxy_runtime:change-me@mysql:3306/proxy
MYSQL_AUTO_MIGRATE=false
```

关闭自动迁移后，启动只通过 `SELECT 1 FROM <table> LIMIT 0` 检查 `proxy_accounts`、`proxy_request_stats`、`proxy_identity_initializations` 三张表存在且当前账号可读；空表可以通过。不会执行建表、改表、迁移锁或任何 `schema_migrations` 访问。`schema_migrations` 只记录自动迁移历史，新环境直接建好业务表即可，不要求有该表或迁移完成记录，也不要求运行账号拥有它的权限。

缺少任一业务表或无读取权限时，Proxy 会在监听 HTTP 端口之前报错，提示管理员处理，不自动修复。检查不核对字段、类型、索引或写权限；管理员需要保证实际表结构与当前应用版本匹配，可按当前版本建表，也可使用 `src/db/mysqlMigrations.ts` 中的 `runMysqlMigrations` 完成初始化或升级。

运行账号仍需对三张业务表具备 `SELECT`、`INSERT`、`UPDATE`、`DELETE` 权限；启动时仍会清理请求统计，因此该开关不是只读模式。表检查在存储初始化时完成并缓存，之后 `/readyz` 继续检查连接，不持续检查表结构。配置修改后需要重启 Proxy；未设置或为 `true` 时保持自动迁移，SQLite 不受此开关影响。手工部署使用当前 `scripts/proxy-mysql-initial.sql`。

#### `proxy_accounts`

| 字段 | 含义 |
| --- | --- |
| `identity` | Proxy 账号主键，来自身份头。 |
| `sso_user` | SSO 用户名，账号初始化/导入时写入。 |
| `gh_login` | GitHub 登录名，可为空。 |
| `copilot_oauth_token` | OpenCode OAuth client 获取的 OAuth token，DTO 不会返回该字段。 |
| `copilot_oauth_status` | `valid`、`expired`、`missing`、`refreshing`、`failed`。 |
| `copilot_oauth_updated_at` | OAuth token 更新时间。 |
| `copilot_oauth_attempt_id` | 当前/最近一次授权代次，用于防止旧任务覆盖新 token。 |
| `created_at` / `updated_at` | ISO 时间戳。 |

#### `proxy_request_stats`

| 字段 | 含义 |
| --- | --- |
| `id` | UUID。 |
| `identity` / `gh_login` | 请求归属账号。 |
| `requested_at` | 请求时间。 |
| `path` | `/chat/completions`、`/v1/messages`、`/v1/messages/count_tokens`、`/responses`、`/v1/models`。 |
| `model` | 请求中的模型名，可为空。 |
| `success` | 1/0。 |
| `failure_reason` | 失败原因或上游 HTTP 状态。 |
| `input_tokens` / `output_tokens` | 从 JSON/SSE usage 字段解析。 |
| `cache_tokens` / `cache_input_tokens` / `cache_write_tokens` | cache token 统计。 |

索引：`idx_proxy_request_stats_identity_time(identity, requested_at DESC)`。每次写入后会按 `REQUEST_STATS_PER_ACCOUNT_LIMIT` 清理该账号旧记录；服务启动时也会清理一次。

`proxy_identity_initializations` 保存带过期时间和唯一 claim ID 的初始化租约。未知 identity 在调用 SSO、SCIM/seat 和 Login 之前必须先取得租约，因此多个 Proxy Pod 不会重复执行外部副作用；旧 Pod 也不能释放新 Pod 的 claim。

授权栅栏只有 `proxy_accounts.copilot_oauth_attempt_id` 一列，不再有单独的回执表：`begin` 把账号切到新 attempt（Login 重试必须带 `previousAttemptId`，与账号当前 attempt 不一致时返回 `409 authorization_conflict`；Console 的手动/批量重新授权则强制切换，作为账号卡在 `refreshing` 时的恢复入口）；token 写回和失败上报都只在账号仍指向该 attempt 时生效，写回还要求状态仍为 `refreshing`，因此"先取消/失败则拒绝迟到写回，先写回则保持成功"。创建 Login 任务的响应丢失时按 attempt 到 Login 核对；核对不了就把该 attempt 标为失败并返回 `502 login_submission_unconfirmed`，已写回的 token 因 attempt 已清空而不受影响。这些都是单条 UPDATE，不需要事务；删除账号仍在事务中进行，事务遇到 `ER_LOCK_DEADLOCK` / `ER_LOCK_WAIT_TIMEOUT` 会回滚并最多重试 2 次。账号批量操作（`/api/accounts/operations`）的预览与结果只保存在 Proxy 进程内存中，多实例部署下预览与确认需要落到同一实例，否则确认会返回 `404 operation_not_found` 并提示重新预览。

管理查询补充 `GET /api/accounts/summary`、完整分页 `GET /api/request-stats?page=&pageSize=&identity=&model=&success=&from=&to=`，旧的仅 `limit` 请求仍返回数组。账号支持 OAuth 状态和更新时间筛选；`q`/`model` 中的 `%`、`_` 按字面匹配。Request Stats 的范围始终受 retention 限制。账号 `/api/accounts/operations` 使用 preview / execute / history / export 处理删除与重新授权，复用单项业务及缓存失效；其错误同样经过 `managementErrorHandler`，与其他管理路由返回一致的错误结构。`reauthorize` 必须显式传 `ssoType`（`custom` 或 `azure`），缺省返回 `400 sso_type_required`。Console 的单账号和批量重新授权对话框默认选择 Custom 并显式传入 `custom`；Proxy 不保存账号所属 SSO 提供方，Azure 账号仍需切换为 Azure 并提供覆盖密码，API 不推断提供方。

Accounts、Request Stats、Error Diagnostics 均有 `GET/POST <资源>/export`：全部匹配、`scope=page` 或 POST 已选范围。SQLite 使用独立只读快照连接，MySQL 使用独立 repeatable-read 事务；按页流式输出，下载断开会释放读取资源。诊断导出仅含摘要，在本地/共享模式下先捕获保留摘要，再一致筛选分页，保留共享 clear cutoff 语义。长下载会延长数据库读快照寿命，应避免同时发起大量全量导出。

服务间新增 `POST /internal/accounts/:identity/oauth-attempts/:attemptId/prepare`。prepare 校验映射、活动授权及密码模式；默认密码经 SSO 内部只读入口解析，Console 公共 API 无法调用该入口。

SQLite 是默认的单 Pod 模式，不能把同一个 SQLite 文件以 RWX 方式提供给多个 Proxy Pod。MySQL 模式不包含 identity/token 缓存，每个请求直接按主键读取共享数据库。已有 SQLite 数据切换到 MySQL 使用仓库根目录 `upgrade/sqlite-to-mysql` 的显式工具。

### 6.2 错误诊断文本日志

诊断不写入 SQLite/MySQL。单 Pod 模式由 `ErrorDiagnosticsStore` 串行化 append/rotate/clear。共享模式要求所有 Proxy Pod 挂载同一个 RWX 根目录，每个 `PROXY_INSTANCE_ID` 只写自己的子目录，列表与详情跨实例聚合，并使用共享 clear marker 避免删除其他 Pod 正在写入的文件。两种模式都会忽略进程异常退出留下的不完整记录。每条记录使用明确的 BEGIN/END 标记，正文包含：

- `failureKind`: `http`、`fetch` 或 `stream`；
- identity、兼容 API path、model 和时间；
- 客户端原始 method、URL、按顺序保留并逐行显示的 headers、格式化 body 和 curl；
- 实际发送给 Copilot 的 method、URL、生成后的 headers、格式化 body 和 curl；
- 上游 status、headers、完整或截断的 body；
- transport/stream 异常的 name、message、stack 和 cause。

普通 JSON、text、SSE 等 body 直接以 UTF-8 明文保存，可解析 JSON 会缩进格式化；请求 body 中的大段 base64 数据（如图片）会替换为摘要（见 5.3 节）。只有压缩或二进制 body 才标记编码并使用 base64。管理页面直接预览同一文本记录，下载文件与磁盘 `.log` 内容一致。

### 6.3 主要领域对象

| 对象 | 来源 | 用途 |
| --- | --- | --- |
| `ProxyAccountRecord` | `src/db/accountsRepo.ts` | 数据库内部账号记录，包含原始 Token。 |
| `ProxyAccountDto` | `@ghcp/shared` | 对外账号状态 DTO，不包含 `copilot_oauth_token`。 |
| `CopilotAuthContext` | `src/copilot/copilotAuth.ts` | identity、OAuth access token 和 Copilot API endpoint。 |
| `ModelInfo` | `src/copilot/copilotClient.ts` | Copilot `/models` 返回的模型对象，保留额外元数据。 |
| `ProxyRequestStatDto` | `@ghcp/shared` | 请求统计返回结构。 |
| `ProxyErrorDiagnosticRecordDto` | `@ghcp/shared` | 完整错误现场；summary/list DTO 用于 Console 分页。 |
| `BatchResult<T>` / `ImportCopilotOauthTokenRow` | `@ghcp/shared` | CSV 验证并导入 Copilot OAuth token 的批处理结果。 |
| `EnsureSsoUserRequest/Response`、`SsoUserDto` | `@ghcp/shared` | Proxy 调 SSO 服务初始化/查询用户。 |
| `CreateLoginTaskRequest`、`LoginTaskDto` | `@ghcp/shared` | Proxy 调 Login 服务创建登录/刷新任务。 |
| `ApiErrorResponse` | `@ghcp/shared` | 管理/鉴权错误的统一 `{ error: { code, message } }` 结构。 |

## 7. 代码结构

```text
src/proxy/
├── package.json                 # workspace 名称与 scripts
├── Dockerfile                   # Proxy 镜像构建入口
├── .env.example                 # 本模块环境变量示例
├── tsconfig.json                # TS 编译到 dist/
└── src/
    ├── index.ts                 # 进程入口，调用 startServer()
    ├── server.ts                # Express app、路由挂载顺序、404 与启动逻辑
    ├── config.ts                # 环境变量读取、默认值、类型校验
    ├── logger.ts                # proxy scope logger
    ├── auth/                    # API Key、identity header、internal token 中间件
    ├── routes/
    │   ├── compatible.ts        # 公共 Copilot 兼容 API、转发、统计
    │   ├── claudeCodeCompat.ts  # Claude Code 请求预处理与错误适配
    │   ├── anthropicModelProfiles.ts # Claude 模型规范化与 profile
    │   ├── imageContent.ts      # 各端点内联图片识别、URL 替换与 vision 判断
    │   ├── adminApi.ts          # /api 管理接口
    │   └── internalApi.ts       # /internal 服务间接口
    ├── copilot/
    │   ├── copilotAuth.ts       # Copilot OAuth auth context
    │   ├── copilotAuthManager.ts # 账号初始化、OAuth 状态与重新授权
    │   ├── copilotClient.ts     # Copilot 模型列表、路径校验、转发 headers
    │   └── imageAttachments.ts  # 附件上传、按 identity 的缓存与失败退避
    ├── clients/                 # SSO/Login 服务 JSON client，响应丢失时按 attempt 到 Login 核对任务是否已接受
    ├── accounts/                # Copilot OAuth token 验证与 CSV 导入
    ├── diagnostics/             # 错误现场构造、人类可读格式、轮转文本 store 与测试
    └── db/                      # SQLite/MySQL provider、迁移、accounts/stats repo
```

`src/packages/shared/src/contracts.ts` 和 `api.ts` 定义 Proxy 与其他服务共享的 DTO、分页、批处理和错误结构。

SQLite/MySQL 的管理列表筛选和稳定排序共用 `src/db/managementQueries.ts` 的 `managementSql()`，存储实现不再各自维护排序字段映射。Login 提交响应不确定时，客户端仍通过 `getLoginTaskByAttempt()` 核对是否已接受任务；移除未使用的按任务 ID 查询包装不影响服务端查询接口。

## 8. 开发提示

- 看入口：从 `src/index.ts` -> `src/server.ts` 开始，先理解路由挂载顺序：`/healthz` 无鉴权，`/api` 和 `/internal` 走内部鉴权，其余公共请求先 API Key 再 identity。
- 排查账号初始化：看 `copilotAuthManager.getAuth()`；未知 identity 的第一次请求通常返回 202，同时后台创建 SSO/Login 流程。
- 排查转发失败：先从控制台错误摘要取得 `diagnosticId`，在 Console **Error Diagnostics** 查看/下载现场，再看 `compatible.ts` 的 `handleForward()`、`forwardAuthenticated()` 和 `copilotClient.assertModelSupportsPath()`。
- 排查 Claude Code：确认 `CLAUDE_CODE_OPTIMIZED=true`，再看 `claudeCodeCompat.ts` 的 body 预处理、token count fallback 和 Files/WebSearch 错误适配。
- 排查数据：优先查看管理接口 `/api/accounts`、`/api/request-stats`；不要在响应中暴露数据库内的原始 Token。
- 扩展新 Copilot 路径时，至少同步更新 `COPILOT_FORWARD_PATHS`、`compatible.ts` 路由、模型路径推断、`ProxyRequestStatDto.path`、SQLite/MySQL 统计语义和本文档。
- 新增配置时，同时更新 `config.ts`、`src/proxy/.env.example` 和本 README；若配置影响其他服务，也要检查 shared contracts 或调用客户端。
- 本模块提供 `test` 脚本；改代码后运行 `npm --workspace @ghcp/proxy run test` 和 `npm --workspace @ghcp/proxy run typecheck`，涉及 shared 类型时也运行 shared typecheck。
- MySQL 集成测试使用 `MYSQL_TEST_URL` 并通过 `npm --workspace @ghcp/proxy run test:mysql` 执行；该账号需要迁移权限。可额外设置 `MYSQL_TEST_RUNTIME_URL`，指向同一测试库的低权限账号，仅授予三张业务表的读写权限、不授予 `CREATE`、`ALTER` 或迁移历史表权限，以验证关闭迁移后的初始化和业务操作。测试会清理三张业务表，必须使用专用测试库，不能连接业务数据库。
