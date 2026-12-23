# Memory Mesh · 记忆织网

> 把分散在各处的智能体织成一张网，记忆互通、任务交接、状态可见。
>
> Weave your scattered agents into one mesh — shared memory, task handoffs, visible state.

[English](#english) · [中文](#中文)

---

## 中文

### 这是什么

你大概已经有好几个 AI 在替你干活了：一台电脑上一个、云端一个、手机里还有一个。它们各自聪明，但互不相识——这个刚学到的事，那个不知道；这个做了一半的活，那个接不上；你成了它们之间唯一的信息中转站。

Memory Mesh 解决的就是这件事。它是一套给个人用的联邦记忆中枢：所有智能体连到同一个中枢上，共享一份记忆、一个任务队列、一个状态面板。智能体负责干活和记住，人只做物理世界里必须由人做的事——扫码、授权、判断。人是物理节点，不是中转站。

### 它怎么工作

```
        ┌─────────────┐   ┌─────────────┐   ┌─────────────┐
        │  桌面智能体  │   │  云端智能体  │   │  移动智能体  │
        │  namespace: │   │  namespace: │   │  namespace: │
        │   desktop   │   │    cloud    │   │   mobile    │
        └──────┬──────┘   └──────┬──────┘   └──────┬──────┘
               │    MCP / OAuth   │                 │
               └────────────┬─────┴─────────────────┘
                            ▼
                 ┌────────────────────┐
                 │     Memory Mesh    │
                 │  联邦记忆 · 交接队列 │
                 │  命名空间 · 状态雷达 │
                 └────────────────────┘
                            ▲
                     人：物理节点
                  （扫码 / 授权 / 判断）
```

四个核心概念：

- **联邦记忆（Federated Memory）**：记忆不属于某一个智能体，属于整张网。任何一个节点写入的事实、决定和状态，其他节点读得到。记忆分层：共享层所有人可读，命名空间层只有属主可写。
- **命名空间（Namespaces）**：每个智能体、每台机器有自己的命名空间和令牌，权限按 scope 切分（只读共享、读写自己、交接队列）。一个节点出问题，吊销它的令牌就行，不影响整张网。
- **交接队列（Handoff Queue）**：任务不在聊天窗口里口头传递，而是写进队列：谁派的、给谁、做到哪一步、回执是什么。派发、落地、完成是三个分开的状态，查得到、对得上。
- **状态雷达（Status Radar）**：每个节点定期上报心跳和状态，一块面板看清谁在线、谁在干活、谁卡住了。不用逐个去问。

### 组件

| 组件 | 作用 |
|---|---|
| `packages/memory-hub` | 核心：联邦记忆 MCP 服务 + OAuth 层。任何支持 MCP 的客户端（桌面应用、云端助手、IDE）都能连进来读写记忆、领交接任务 |
| `packages/radar` | 状态雷达与令牌管理：节点心跳、在线状态、令牌签发与吊销 |
| `packages/mp-publisher` | 微信公众号内容生产 MCP：选题、成稿、入草稿箱、定时发布一条龙。同一份代码多套配置，管多个公众号 |
| `packages/sms-bridge` | 短信桥：把一部插卡设备的短信接进网里——白名单号码的短信可触发本地任务，其余只转发通知。让物理世界的短信成为智能体的输入 |

组件可以单独用，也可以拼成整张网。只想要共享记忆，部署 memory-hub 就够了。

### 快速开始

> 部署细节见 `docs/deploy.md`。以下为示意流程，仓库发布后补全命令。

1. 准备一个 Cloudflare 账号（免费档够用）。Memory Mesh 的服务端组件跑在 Cloudflare Workers + D1/KV 上，零服务器运维。
2. 按 `deploy/` 里的示例配置创建 D1 数据库和 KV，填好 `wrangler.toml`（从 `wrangler.example.toml` 复制），密钥用 `wrangler secret` 注入，不写进代码。
3. 部署 memory-hub，跑 migrations 建表，用种子数据建第一个命名空间。
4. 在你的 MCP 客户端里添加这个服务（支持 OAuth 的客户端走授权流程，不支持的用命名空间令牌），让第一个智能体连进来。
5. 给第二台机器、第二个智能体各建一个命名空间。它们从此共享记忆、可以互相交接任务。

### 设计原则

- **记忆只存事实和决定，不存指令**。中枢是账本，不是遥控器；执行权在各节点自己手里。
- **权限最小化**。每个令牌只给够用的 scope；读共享层和写自己命名空间是两把不同的钥匙。
- **状态分开说**。派发了、落地了、完成了是三件事，系统里分开记录，不许含糊。
- **人是物理节点**。扫码、授权、付款、判断归人；其余全部自动。人出现得越少，网织得越好。
- **配置外置**。域名、品牌、命名空间、邮箱全部走配置，clone 下来改配置就能部署你自己的网。

### 路线图

- [ ] radar 首发：跑通脱敏导入与发布流水线
- [ ] memory-hub + OAuth：核心组件发布，附 MCP 客户端接入示例
- [ ] mp-publisher：公众号组件通用化发布
- [ ] sms-bridge：短信桥发布
- [ ] 方法论文档：影子判断、PDCA 存档等协作方法脱敏公开

### 许可证

Apache-2.0，见 [LICENSE](LICENSE)。项目名称与标识不随代码授权。

---

## English

### What is this

You probably already have several AIs working for you: one on your desktop, one in the cloud, one on your phone. Each is smart on its own, but they don't know each other — what one just learned, another has never heard of; work one started, another cannot pick up. You end up as the only message relay between them.

Memory Mesh fixes that. It is a federated memory hub for individuals: every agent connects to one hub and shares one memory, one task queue, and one status board. Agents do the work and remember it; the human only does what must be done in the physical world — scanning codes, granting authorization, making judgments. The human is a physical node, not a relay station.

### How it works

Four core ideas:

- **Federated memory** — Memory belongs to the mesh, not to any single agent. Facts, decisions, and state written by one node are readable by the rest. Memory is layered: a shared layer everyone can read, and per-namespace layers only their owner can write.
- **Namespaces** — Each agent and each machine gets its own namespace and token, with permissions split by scope (read shared, read/write own, handoff queue). If a node misbehaves, revoke its token; the mesh keeps running.
- **Handoff queue** — Tasks are not passed verbally in chat windows. They go into a queue: who assigned it, to whom, how far it got, and what the receipt says. Dispatched, landed, and finished are three separate states — checkable, reconcilable.
- **Status radar** — Every node reports heartbeat and status; one board shows who is online, who is working, and who is stuck. No need to ask each one.

### Components

| Component | What it does |
|---|---|
| `packages/memory-hub` | Core: federated-memory MCP server + OAuth layer. Any MCP-capable client (desktop app, cloud assistant, IDE) can connect to read/write memory and pick up handoff tasks |
| `packages/radar` | Status radar and token management: node heartbeats, online state, token issuing and revocation |
| `packages/mp-publisher` | WeChat Official Account content MCP: topic selection, drafting, draft-box delivery, scheduled publishing. One codebase, multiple configs, multiple accounts |
| `packages/sms-bridge` | SMS bridge: brings text messages from a SIM device into the mesh — messages from an allowlisted number can trigger local tasks, everything else is forwarded as notification. Physical-world SMS becomes agent input |

Components work standalone or as a mesh. If all you want is shared memory, deploying memory-hub alone is enough.

### Quick start

> See `docs/deploy.md` for details. Outline below; exact commands land with the first release.

1. Get a Cloudflare account (free tier is enough). Server components run on Cloudflare Workers + D1/KV — no servers to babysit.
2. Create the D1 database and KV namespace following `deploy/`, fill in `wrangler.toml` (copied from `wrangler.example.toml`), and inject secrets with `wrangler secret` — never in code.
3. Deploy memory-hub, run migrations, and seed your first namespace.
4. Add the service to your MCP client (OAuth where supported, namespace token otherwise) and connect your first agent.
5. Create a namespace for your second machine or agent. From now on they share memory and can hand tasks to each other.

### Design principles

- **Memory stores facts and decisions, not commands.** The hub is a ledger, not a remote control; execution stays with each node.
- **Least privilege.** Every token gets only the scopes it needs; reading the shared layer and writing your own namespace are different keys.
- **States are kept separate.** Dispatched, landed, and finished are three different things, recorded separately, never blurred.
- **The human is a physical node.** Scanning, authorizing, paying, judging — that's the human's job. Everything else is automatic. The less the human has to appear, the better the mesh.
- **Configuration is external.** Domains, branding, namespaces, and email all live in config. Clone it, change the config, deploy your own mesh.

### Roadmap

- [ ] radar first: prove the sanitized-import and release pipeline
- [ ] memory-hub + OAuth: the core, with MCP client connection examples
- [ ] mp-publisher: generalized Official Account component
- [ ] sms-bridge release
- [ ] Methodology docs: shadow judgment, PDCA archiving, and other collaboration practices, sanitized

### License

Apache-2.0, see [LICENSE](LICENSE). The project name and marks are not licensed with the code.
