# My Publication · 内容生产 Web MCP 中枢（Cloudflare Worker）

将「公众号长文、小绿书、小红书」的写作技能、规范预检、封面/图卡渲染、AI 无人物生图、KV 草稿队列与发布能力全部封装为 **Cloudflare Worker 网页控制台 + 标准远程 MCP（Streamable HTTP / JSON-RPC 2.0）服务**。

## 核心能力一览
- **网页控制台（`GET /`）**：在线查看密钥状态、阅读技能手册、实时渲染并导出 `1175×500` 封面图与 `1242×1660` 小绿书/小红书 JPG 图卡、查看 KV 待发布队列。
- **标准 MCP 端点（`POST /mcp`）**：
  - **4 份内置技能资源（Resources）**：`skill://jiangwei/longform-v2`、`skill://jiangwei/xiaolvshu-v2`、`skill://jiangwei/xiaohongshu-v2`、`skill://jiangwei/pipeline-sop`——任何 Agent 接入即知道全部写作与排版红线。
  - **3 套工作流提示词（Prompts）**：`write_longform_wechat`、`write_xiaolvshu_cards`、`write_xiaohongshu_post`。
  - **24 个全链路工具（Tools）**：
    - 开工与规范：`start_mission`、`get_skill_playbook`、`update_skill_playbook`、`check_secrets_status`、`preflight_check_whitelist`。
    - 检索与创作：`search_hot_topics`（代理统一网关 `/v1/search`，先搜后写）、`format_wechat_html`、`generate_image_ai`、`render_cover_svg`、`render_cards_svg`、`get_free_love_quote`。
    - 草稿队列与发布：`save_draft_job`（入队契约校验 + 生图临时链接自动转存 R2 持久地址）、`list_draft_jobs`（状态读 D1 生命周期）、`get_draft_job`（`view="text"` 紧凑文本视图）、`resolve_draft_job`（待核实处置：确认已发布/放行重推/作废）、`mark_job_published`、`publish_wechat_draft`、`publish_ima_note`、`publish_morning_brief`。
    - 远程运维总线：`ops_list_nodes`、`ops_enqueue_task`、`ops_dispatch_parallel`、`ops_list_tasks`、`ops_get_task`。
- **密钥安全隔离**：所有微信、硅基流动生图、IMA 凭证全部存于 Cloudflare Secrets，仅在 Worker 服务端调用，绝不向任何 Agent 或前端暴露明文。

## 生图与配图说明（2026-11-23 实测结论）
- `generate_image_ai` 付费/免费开关（`provider` 参数）：默认 `auto` 走硅基流动免费模型 `Kwai-Kolors/Kolors`（`SILICONFLOW_API_KEY`；生图分类唯一免费模型，不扣预付费）；`paid` 走付费 `Tongyi-MAI/Z-Image-Turbo`（0.10 元/张，失败时降级到免费 Kolors 并记录 `paid_model_error`）；`free` 强制 Pollinations 免费通道（可能带水印）。原 FLUX.1-schnell 已于 2025-03-06 被硅基流动下线。调用失败时**记录失败原因（`siliconflow_error`）再降级**到免费 Pollinations 通道，不再静默降级。
- 免费通道图片右下角可能带有 `pollinations.ai` 水印（`nologo=true` 无法完全去除），发布前请确认；修好硅基流动密钥是根本解。
- 长文 `save_draft_job` 的 `payload` 字段：正文配图用 `inline_images` 数组；AI 封面照片 URL 用 `cover_image_url`，SVG 兜底封面用 `cover_svg`（两者可同时提供，推稿端优先使用照片）。

## 快速部署（本地 Agent / 终端 4 步上线）

### 1. 解压并安装依赖
```bash
unzip jiangwei-content-mcp-hub.zip -d ~/jiangwei-content-mcp-hub
cd ~/jiangwei-content-mcp-hub
npm install
npm test
```

### 2. 创建 Cloudflare KV 命名空间并填入 ID
```bash
npx wrangler whoami   # 确认 account_id 为 b25c8891f8519a12439b8c30688498f8
npx wrangler kv namespace create CONTENT_HUB
```
将命令行返回的 `id` 替换到 `wrangler.jsonc` 中的 `REPLACE_WITH_YOUR_KV_NAMESPACE_ID`。

### 3. 写入 Cloudflare Secrets（绝不写入代码或 Git）
```bash
npx wrangler secret put MCP_ACCESS_TOKEN       # 自行生成高强度随机串，供各 Agent 接入
npx wrangler secret put WECHAT_APP_ID          # wx9d7b72960804078f
npx wrangler secret put WECHAT_APP_SECRET      # 今晚轮换后的新 AppSecret
npx wrangler secret put SILICONFLOW_API_KEY    # 硅基流动 FLUX 生图密钥（可选）
npx wrangler secret put IMA_CLIENT_ID          # IMA 凭证（可选）
npx wrangler secret put IMA_API_KEY            # IMA 凭证（可选）
# 若有固定出口 IP 的微信 API 代理，再配置：
# npx wrangler secret put WECHAT_PROXY_URL
# npx wrangler secret put WECHAT_PROXY_KEY
```

### 4. 部署上线与推送 GitHub
```bash
npx wrangler deploy
```
部署完成后，即可将仓库代码推送到你的私人 GitHub 仓库（`.gitignore` 已屏蔽 `.dev.vars` 与密钥文件）。

## 任意 Agent 接入方式
将下面配置填入支持远程 MCP 的客户端（Claude / Cursor / Codex / Hermes / OpenCode）：
```json
{
  "mcpServers": {
    "jiangwei-content-hub": {
      "url": "https://<你的Worker域名>/mcp",
      "headers": {
        "Authorization": "Bearer <你的 MCP_ACCESS_TOKEN>"
      }
    }
  }
}
```

## 关于微信 IP 白名单的长期闭环
- **推荐零成本方案**：各 Agent 通过本 MCP 写稿并调用 `save_draft_job` 存入 Cloudflare KV；你本地固定 IP 的麒麟主控机或 Surface 定时运行 `scripts/local_agent_pull_and_push.py`（或浏览器 MCP）拉取 `pending` 任务推送草稿箱并回写 `published`。
- **纯云端方案**：在轻量固定 IP 节点部署极简微信反向代理，并将地址写入 Cloudflare Secret `WECHAT_PROXY_URL`，即可由 Worker 直接推草稿箱。
