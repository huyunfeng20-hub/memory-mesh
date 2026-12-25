# Memory Mesh — Memory Hub (`packages/memory-hub`)

Cloudflare Worker implementing the Federated Memory Hub over Remote MCP (`/mcp`), OAuth 2.1 Discovery (`/.well-known/*`), Brain Ops (`memory_inbox` & `select_compute`), and read-only SMS bridge ingestion.

## Features
- **Remote MCP Endpoint (`/mcp`)**: Shared context retrieval (`get_shared_context`), per-namespace memory read/write (`write_my_memory`, `query_my_memory`), asynchronous cross-node handoffs (`post_handoff`, `pop_handoffs`), heartbeats (`ping_heartbeat`), and skill hosting (`list_skills`, `get_skill`).
- **OAuth 2.1 + Legacy Bearer Compatibility**: Supports RFC 9728 / RFC 8414 discovery metadata, dynamic client registration, PKCE, and optional legacy device tokens.
- **Brain Ops (`brain-ops.js`)**: Append-only memory inbox (`submit_memory`) and compute quota router (`select_compute`).
- **SMS Read-Only Tools (`sms.js`)**: `sms_get_recent` and `sms_search` (OTP masked) plus `sms_get_otp` (scoped to `sms:read` / curator / authorized OAuth namespaces).

## Quick Start
1. Copy configuration examples:
   ```bash
   cp wrangler.example.toml wrangler.toml
   cp .dev.vars.example .dev.vars
   ```
2. Create a Cloudflare D1 database and fill `<YOUR_D1_DATABASE_ID>` in `wrangler.toml`, then run migrations:
   ```bash
   npx wrangler d1 migrations apply MEM_DB --remote
   ```
3. Configure secrets (never commit secrets):
   ```bash
   npx wrangler secret put HUB_ADMIN_TOKEN
   npx wrangler secret put OAUTH_JWT_SECRET
   npx wrangler secret put OAUTH_ADMIN_PASSCODE
   ```
4. Run unit tests (Node.js 18+):
   ```bash
   npm test
   ```
5. Deploy:
   ```bash
   npx wrangler deploy
   ```

## License
Apache-2.0 — see root [`LICENSE`](../../LICENSE).
