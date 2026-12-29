# Nano

Nano 是一个跑在自己 Mac 上的个人智能体。它常驻后台，通过飞书、Telegram 或命令行和你对话；能记住长期信息，把具体工作派给专门的执行 Agent（写代码、操作浏览器、操作桌面应用），并在后台定时整理记忆、提醒和巡检。

所有个人数据都存在本机的 SQLite 里。项目建立在 [`@mariozechner/pi-coding-agent`](https://github.com/badlogic/pi-mono) 之上，运行时只依赖 Node 22 自带的 `node:sqlite`。

> 这是一个个人项目，按作者自己的使用方式设计，目前只在 macOS (Apple Silicon) 上使用和测试。

## 它是怎么工作的

```
  飞书 / Telegram / CLI / 本地 HTTP
                 │
        ┌────────▼────────┐
        │ Channels        │  消息收发、卡片、定时任务、提醒、后台 daemon
        └────────┬────────┘
        ┌────────▼────────┐
        │ Router (Nano)   │  理解请求、召回记忆、决定自己回答还是派发任务
        └───┬─────────┬───┘
   ┌────────▼───┐     │
   │ Supervisor │     │     任务队列、并发、依赖、审批、worktree 隔离、崩溃恢复
   └────────┬───┘     │
   ┌────────▼───┐     │
   │ Workers    │     │     pi / headless / ego·sedna 浏览器 / cua 桌面 / herdr·tern 编码 / dreaming
   └────────┬───┘     │
        ┌───▼─────────▼───┐
        │ Memory          │  L0 身份规则 · L1 事实与偏好 · L1.5 关系图谱 · L2 摘要与经验 · L3 历史与个人资料库
        └─────────────────┘
```

包之间是严格的单向依赖：

```
@pa/protocol → @pa/memory → @pa/supervisor → @pa/workers → @pa/router → @pa/channels
```

## 主要能力

**对话与路由**
- 固定 16 KB 的系统提示词预算，分为 L0 身份规则、Dreaming 快照、运行骨架三个区，工具定义在会话内保持不变，尽量命中 KV 缓存。
- 调用模型前，先用 SQLite 全文检索预取相关记忆（不调用模型），注入到用户消息里。
- 13 个顶层工具；更多能力通过 PTC 获取：模型在 QuickJS 沙箱里写一小段 JS，用 `tools.discover()` / `tools.use()` 一次调用多个工具。
- 可选的三级模型路由（本地 / 云端快速 / 云端旗舰），记录每轮调用的成本与缓存命中情况。

**记忆**
- **L0**：`data/l0/` 下的身份、用户画像、规则，不超过 8 KB，超出直接报错。
- **L1**：单值状态槽、主题索引、叙事流，全文检索 + 向量检索融合排序。
- **L1.5**：带时间版本的实体关系图谱。
- **L2**：滚动摘要和可复用的操作经验（Procedural Recipes），经验验证通过后会自动附带给执行 Agent。
- **L3**：会话历史、文件改动轨迹、失败记录，以及个人资料库 Vault（浏览器历史与书签、QQ 消息、手动记录）。
- **Dreaming**：每晚整理记忆，产出可审阅、可回滚的变更卡片。
- **遗忘**：`forget()` 会级联删除所有层级里的相关内容，并加入黑名单防止被重新采集。

**任务执行**
- Supervisor 通过本地 Unix Socket 推送任务事件，不轮询；支持并发上限、任务依赖、自动重试、校验关卡和分批派发。
- 代码任务在独立的 git worktree 中进行，完成后可以合并或丢弃；本地改动支持快照撤销。
- 遇到登录、验证码、支付等页面时，浏览器任务会暂停并交还给你处理。
- 所有 Worker 返回统一格式的完成回执；失败会自动写入 L3 失败记录。

**后台与主动服务**
- macOS launchd 常驻 daemon、Cron 定时任务、HEARTBEAT 巡检、提醒、晨间检查。
- Mission Control 本地控制台（`/mission`）与快速记录接口（`/api/capture`），只接受本机访问或带令牌的请求。
- 注意力管理：安静时段、每日打扰上限、摘要队列，避免频繁打扰。

## 隐私与安全

- 浏览器、QQ 等资料默认标记为 `local_only_sensitive`：不会被发送给云端 embedding 服务，也不会进入自动预取。
- 不在日志或存储中保存明文密码和 API Key；Gemini 使用 `x-goog-api-key` 请求头，日志中的密钥会被脱敏。
- 执行 Agent 运行在受限环境中：macOS 上使用 Seatbelt 沙箱，禁止写入 `data/l0/`，禁止读取 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.config/gh`。
- 本地 HTTP 服务默认只监听 `127.0.0.1`，并且只有在设置了 `PA_WEBHOOK_SECRET` 时才会启动。

## 快速开始

需要 Node 22+、pnpm 和 macOS。

```bash
pnpm install
cp .env.example .env        # 至少填一个模型的 API Key，例如 GEMINI_API_KEY 或 DEEPSEEK_API_KEY
pnpm build

pnpm dev                    # 命令行对话
```

首次运行时，如果 `data/l0/` 不存在，会自动从 `data.example/l0/` 复制模板。编辑这三个文件，告诉 Nano 它是谁、你是谁、它要遵守什么规则。

后台常驻运行：

```bash
pnpm daemon:install         # 安装并启动 launchd 服务
pnpm daemon:status
pnpm daemon:restart
```

日志在 `~/Library/Logs/nano/`。

### 常用配置

全部配置见 [`.env.example`](.env.example)，其中最常用的有：

| 变量 | 作用 |
|---|---|
| `PA_PROVIDER` / `PA_MODEL` | Router 使用的模型 |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | 接入飞书（WebSocket 长连接，不需要公网地址） |
| `TELEGRAM_BOT_TOKEN` | 接入 Telegram |
| `PA_WEBHOOK_SECRET` | 启动本地 HTTP 服务（Mission Control、`/api/capture`、`/ingest`） |
| `PA_BROWSER_SYNC_ENABLED=1` | 定时把浏览器历史和书签导入个人资料库 |
| `PA_LOCAL_LLM_URL` | 启用本地模型分级路由（可选） |
| `PA_DAILY_BUDGET_USD` | 每日模型花费上限 |

### 常用命令

在 CLI 或飞书里：

| 命令 | 作用 |
|---|---|
| `/help` | 查看全部命令 |
| `/tasks`、`/inspect`、`/cancel-wave` | 查看与管理任务 |
| `/approve`、`/deny` | 审批需要确认的操作 |
| `/worktrees`、`/merge` | 查看、合并代码任务的工作区 |
| `/dream` | 手动整理记忆，审阅或回滚整理结果 |
| `/remind`、`/reminders`、`/cron` | 提醒与定时任务 |
| `/ledger` | 检索历史记录 |
| `/doctor` | 检查运行环境 |

## 开发

```bash
pnpm test         # vitest
pnpm typecheck
pnpm lint         # biome
pnpm check        # 以上全部 + build
```

- 架构细节：[`docs/architecture.md`](docs/architecture.md)
- 开发约束与不变量：[`AGENTS.md`](AGENTS.md)

如果你的 `.env` 里设置了 `PA_WEBHOOK_SECRET`，而 daemon 正在运行，测试会因为端口冲突失败。这时用 `PA_WEBHOOK_SECRET= pnpm test` 运行测试。
