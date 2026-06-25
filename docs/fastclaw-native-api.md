# FastClaw 原生 `/api/*` 协议契约(私下契约)

> 本文档记录 shipany 前端依赖的 FastClaw **原生仪表盘接口**(`/api/chat/*`)的请求/响应格式。
>
> ⚠️ 这是 FastClaw 的**私有内部接口**,不是它官方对外的集成契约(那是 `/v1/*`,OpenAI 兼容)。
> 我们选择直接调它,是因为只有它能拿到工具调用 / 思考事件 / 会话历史(详见仓库讨论)。
> 代价:**无稳定性承诺**——升级 FastClaw 后必须按本文档回归测试,格式可能变。
>
> 工程纪律:**所有这里描述的私有格式,只允许在服务端适配层解析**
> (`src/routes/api/chat.ts` 及其转换器),前端 UI 只认我们自己定义的统一结构。
> 将来要换 `/v1` 或换后端,只改适配层。

实测日期:2026-06-21 · FastClaw 部署:Docker(loopback `127.0.0.1:18953`)· 鉴权:`Authorization: Bearer <user 类型 API Key>`

---

## 鉴权

`/api/chat/*` 与 `/v1/*` 共用同一个鉴权器,**user 类型 API Key 可直接调通**(实测全部 HTTP 200)。
浏览器不直接访问 FastClaw——由 shipany 服务端代理转发(server-to-server),因此**不涉及 CORS**。

---

## 1. POST `/api/chat/stream` — 富事件流(核心)

**请求体:**

```jsonc
{
  "agentId": "agt_09cf45f8cc7c7012cbb1", // agent
  "sessionId": "u-<userid>-<convId>", // 会话线程 key(每个对话一个独立值)
  "message": "用户输入文本",
  "images": ["data:image/png;base64,..."], // 可选:图片附件
  "projectId": "", // 可选
}
```

**响应:** `Content-Type: text/event-stream`,每帧 `data: {json}\n\n`。
信封统一为 `{ "seq": <int>, "type": "<事件类型>", "data": {...} }`(部分事件带 `id:` 行)。

**事件类型清单:**

| type                                                      | data 形状                  | 含义                        | 对应特性     |
| --------------------------------------------------------- | -------------------------- | --------------------------- | ------------ |
| `content_delta`                                           | `{delta:"逐字文本"}`       | token 增量                  | 基础流式     |
| `content`                                                 | `{content:"整段定稿文本"}` | 该轮文本定稿                | 基础流式     |
| `tool_call`                                               | (工具名+参数)              | agent 发起工具调用          | #11 工具展示 |
| `tool_result`                                             | (工具输出)                 | 工具返回结果                | #11 工具展示 |
| `thinking`                                                | (推理文本)                 | 模型思考过程                | #12 思考展示 |
| `subagent` / `subagent_progress`                          | (子任务进度)               | delegate_task 子 agent      | #11          |
| `planMode`                                                | —                          | 计划模式(先给计划待批准)    | (高级)       |
| `steer`                                                   | —                          | 流式中插话回显              | (高级)       |
| `iteration` / `iterationCapReached` / `iterationCapValue` | —                          | 迭代计数 / 达到工具预算上限 | (高级)       |
| `error` / `errors`                                        | —                          | 出错                        | 错误处理     |
| `done`                                                    | —                          | 本轮结束                    | 流终止       |

**实测样例(纯聊天,无工具):**

```
data: {"data":{"delta":"我是"},"seq":-1,"type":"content_delta"}
data: {"data":{"delta":" teacher"},"seq":-1,"type":"content_delta"}
...
id: 0
data: {"data":{"content":"我是 teacher,一个专注于帮你把事情搞定的AI助手。"},"seq":0,"type":"content"}
id: 1
data: {"seq":1,"type":"done"}
```

> 注:`content_delta` 的 `seq` 为 -1(高频流不分配序号);定稿的 `content`/`done` 才有正序号。
> `/api/chat/subscribe`(SSE,带 `?since=<seq>`)用于断线重连补发,首次实现可暂不接。

---

## 2. GET `/api/chat/sessions?agentId=<id>` — 某 agent 的会话列表

返回该 agent 下的会话(在 user Key 身份下 = key owner 名下该 agent 的**全部**会话,
即所有 shipany 用户混在一起,**需按 `chatId` 前缀 `u-<userid>-` 过滤出当前用户**)。

```jsonc
{
  "sessions": [
    {
      "id": "s-1781958358107-ya6dnt", // 内部会话ID
      "chatId": "u-<userid>-<convId>", // = 我们传的 sessionId(session-key)
      "channel": "api",
      "title": "用一句话介绍你自己", // 自动取首条消息;可改名
      "preview": "用一句话介绍你自己",
      "createdAt": 1781958365807,
      "updatedAt": 1781958365807,
      "chatterUserId": "api-user",
    },
  ],
}
```

> ⚠️ `id`(`s-...`)与 `chatId`(我们传的 session-key)是**两个不同标识**。
> 取历史用哪个见下;过滤"本用户的会话"用 `chatId` 前缀。

---

## 3. GET `/api/chat/history?agentId=<id>&sessionId=<key>` — 取某会话历史

`sessionId` 传我们发消息时用的 session-key。

```jsonc
{
  "history": [
    { "role": "user", "content": "用一句话介绍你自己" },
    { "role": "assistant", "content": "我是 teacher,..." },
  ],
  "latestEventSeq": 1, // 断线重连游标(给 /api/chat/subscribe 用)
}
```

---

## 4. 会话改名 / 删除

| 方法   | 路径                               | 作用                |
| ------ | ---------------------------------- | ------------------- |
| PUT    | `/api/chat/sessions/{key}`         | 改名(body 带新标题) |
| DELETE | `/api/chat/sessions/{key}`         | 删除会话            |
| PATCH  | `/api/chat/sessions/{key}/project` | 移动到项目(暂不用)  |

---

## 5. 其他相关接口

| 方法 | 路径                         | 作用                                     |
| ---- | ---------------------------- | ---------------------------------------- |
| GET  | `/api/chats?page=&pageSize=` | 跨 agent 的会话分页(带 owner/agent 信息) |
| GET  | `/api/chat/todo`             | 读 agent 维护的 todo.md(长任务进度)      |
| POST | `/api/chat/steer`            | 流式中向运行中的 agent 插话              |

---

## 多会话设计要点(给特性 #1/#2)

当前前端给每个用户用**同一个** session-key(`u-<userid>`),导致一个用户的所有对话挤进一条线程。
改造:**每个对话分配独立 key** `u-<userid>-<convId>`,会话列表按 `u-<userid>-` 前缀过滤。
新建对话 = 生成新 convId。这些都在前端/适配层完成,**后端无需改动**。
