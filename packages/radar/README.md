# memory-mesh-radar

Memory Mesh 联邦记忆中枢观测舱与设备令牌管理 Worker（Rust 阶段 4，`workers-rs@0.7.4`）。

## 职责与架构
- 承接 `memory-mesh.example.com/radar*` 与 `memory-mesh.example.com/api/radar/*` 两条生产路由。
- 与主站 JS Worker `memory-hub`（`memory-mesh.example.com`）共享同一个 D1 库 `MEM_DB`（`memory-mesh-memory-db`）和完全兼容的 30 天签名 Cookie（`sanyu_radar`），因此 `/radar` 与 `/play` 免重复登录。
- 采用 Fail-closed 鉴权、SHA-256 恒定时间比对、Web Crypto 真随机令牌签发以及仪表板全字段 HTML 转义（防存储型 XSS）。

## 路由表
| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/health` | 公开 | 返回运行时、版本与服务状态 |
| `GET` | `/radar` / `/radar/` | Cookie | 登录页（未登录）或观测舱仪表板（已登录） |
| `POST` | `/api/radar/login` | 公开 | 校验 `HUB_ADMIN_PASSWORD` 并签发 30 天 `HttpOnly; Secure; SameSite=Lax` Cookie |
| `POST` | `/api/radar/logout` | 公开 | 清除 `sanyu_radar` Cookie |
| `GET` | `/api/radar/state` | Cookie | 返回统计、心跳、跨端交接、最近审计与设备 Token 列表 |
| `POST` | `/api/radar/tokens` | Cookie | 签发设备 Token（禁止 `global` / `obsidian` 保留命名空间） |
| `DELETE` | `/api/radar/tokens/:id` | Cookie | 吊销指定设备 Token |

## 绑定与 Secrets
- **D1**：`MEM_DB` → `memory-mesh-memory-db` (`<YOUR_D1_DATABASE_ID>`)
- **Secrets**（均由 Cloudflare Secret 承载，严禁入仓）：
  - `HUB_ADMIN_PASSWORD`
  - `HUB_COOKIE_SECRET`（未设时回退 `HUB_ADMIN_PASSWORD`；两者皆空时拒绝登录与签名）

## 本地构建与部署
```bash
export PATH="$HOME/.cargo/bin:$PATH"
cargo test
worker-build --release
npx wrangler deploy --config wrangler.prod.toml --keep-vars
```

## 历史回滚基线
- 独立建仓前 Cloudflare Dashboard 部署版本（2026-12-14）：`<YOUR_WORKER_VERSION_ID>`（原脚本名 `memory-mesh-radar-rust-test`，UUID `<YOUR_ETAG>`）。
