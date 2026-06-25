# 智能助教 (Teaching Assistant)

一个 **AI 智能助教 Web 应用**：随问随答、分步讲解、批改作业、生成讲义与课件。前端是一套自定义聊天界面，通过服务端代理对接**自托管的 FastClaw 智能体后端**，界面风格对齐 FastClaw dashboard（暖橙主色、暗色优先、Figtree / Nunito Sans 字体）。

## 架构

```
浏览器
  │
  ▼
智能助教前端 (TanStack Start)
  │  服务端代理（API key 只在服务端，不进浏览器）
  ▼
FastClaw 智能体后端（自托管，原生 /api/*）
```

- 前端只在**服务端**持有 `FASTCLAW_API_KEY`，浏览器永远拿不到。
- 会话 key 由服务端按登录用户派生，用户之间的会话/记忆/文件互相隔离。
- 聊天走 FastClaw 原生接口（流式 SSE），非 OpenAI 兼容层。

## 主要功能

- **对话** — 多会话切换、新建/重命名/删除、历史持久化（刷新不丢）
- **流式回复** — 实时 token 流、停止生成、重新生成
- **工具与推理** — 工具调用展示、思考过程折叠卡片
- **附件** — 图片/文件上传；产物文件可从侧栏「文件」区下载（单个或打包 zip）
- **多智能体** — Agent 切换器 + 对外白名单
- **消息操作** — 复制、时间戳、代码高亮 + 一键复制
- **账号体系** — 邮箱/OAuth 登录（better-auth）、RBAC、API Key
- **国际化** — 中 / 英（Paraglide JS），暗色优先主题

## 快速开始

```bash
pnpm install
cp .env.example .env.development   # 填入 AUTH_SECRET、FASTCLAW_* 等
pnpm db:push
pnpm rbac:init --admin-email=admin@example.com --admin-password=your-password
pnpm dev                           # 开发服务器，端口 3003
```

> 本地环境变量放在 `.env.development`（已 gitignore，含 FastClaw API key，切勿提交）。
> Vite 和 `db:*` 脚本都会加载它。启动至少需要 `VITE_APP_URL`、`VITE_APP_NAME`、
> `DATABASE_PROVIDER`、`DATABASE_URL`、`AUTH_SECRET`，以及下方的 `FASTCLAW_*`。

## 环境变量

```env
# 应用（公开变量用 VITE_ 前缀；密钥仅服务端）
VITE_APP_URL=http://localhost:3003
VITE_APP_NAME=智能助教
DATABASE_PROVIDER=sqlite
DATABASE_URL=file:data/local.db
AUTH_SECRET=用 openssl rand -base64 32 生成

# FastClaw 后端（同主机 loopback；API key 只在服务端）
FASTCLAW_BASE_URL=http://localhost:18953
FASTCLAW_API_KEY=fc_...                       # 切勿提交
FASTCLAW_AGENT_ID=agt_...                      # 默认智能体
FASTCLAW_PUBLIC_AGENTS=agt_xxx:教学助手        # 切换器白名单（id:名称，逗号分隔）
```

## 技术栈

- **TanStack Start**（Vite 8 + Nitro，React 19，TypeScript）
- TanStack Query / Form / Table
- shadcn/ui（Tailwind CSS 4）+ base-ui
- better-auth + Drizzle ORM（SQLite / PostgreSQL / MySQL）
- Paraglide JS 国际化
- 自托管字体：Figtree（标题）/ Nunito Sans（正文）/ Geist Mono（代码）

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 开发服务器（端口 3003） |
| `pnpm build` | 生产构建 |
| `pnpm start` | 运行生产服务器 |
| `pnpm db:push` | 推送 schema 到数据库（开发） |
| `pnpm db:migrate` | 运行迁移（生产） |
| `pnpm rbac:init` | 创建角色/权限 + 可选管理员 |

## 项目结构

```
src/
├── core/           # 基础设施（db、auth、i18n…）
├── routes/
│   ├── chat.tsx    # 聊天主界面
│   ├── api/chat/   # FastClaw 服务端代理（流式、历史、文件、下载）
│   └── *.tsx       # 落地页、登录、设置、管理后台
├── components/     # 共享 UI（聊天、侧栏、markdown 渲染…）
├── lib/            # fastclaw-server 适配器、api-client 等
└── config/         # 环境、DB schema、locale
messages/{en,zh}.json   # 翻译源（扁平点分键）
```

## 部署

前端可部署到 Cloudflare Workers（`pnpm cf:deploy`，需先把 FastClaw 通过 Cloudflare Tunnel 暴露成公网域名）；FastClaw 后端自托管不变。

## License

本仓库基于 ShipAny 模板二次开发，业务代码自包含。模板部分版权见 [LICENSE](./LICENSE) — [shipany.ai](https://shipany.ai)。
