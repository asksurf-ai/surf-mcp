# surf-mcp

MCP server for the [Surf](https://ask.surf) crypto data API. Dynamically generates tools from the OpenAPI spec across market data, wallets, social, on-chain queries, and more. It supports stdio for local clients and Streamable HTTP for hosted ChatGPT/Codex integrations.

## Quick start

Add to your MCP client config — no clone or install needed:

```json
{
  "mcpServers": {
    "surf": {
      "type": "http",
      "url": "https://mcp.asksurf.ai/mcp",
      "headers": {
        "Authorization": "Bearer <your-surf-credential>"
      }
    }
  }
}
```

The hosted HTTP endpoint requires caller authentication. MCP clients that support OAuth can omit the header on the first request and follow the `401` challenge to Surf's authorization server. Use the header form with a Surf API key when the client does not support OAuth.

To run the stdio package locally instead:

```json
{
  "mcpServers": {
    "surf": {
      "command": "npx",
      "args": ["-y", "@surf-ai/surf-mcp"],
      "env": {
        "SURF_API_KEY": "your-api-key"
      }
    }
  }
}
```

### Prerequisites

- Node.js 20+ or [Bun](https://bun.sh)
- For local stdio, a Surf API key ([get one here](https://ask.surf)) for account credits and higher limits. Without a key, the local transport uses Surf's anonymous per-IP allowance.

### Config file locations

- **Claude Code**: `.mcp.json` in project root or `~/.claude.json`
- **Claude Desktop**: `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS)
- **Cursor**: MCP settings in the IDE

## Claude Code plugin

This repository is also a Claude Code marketplace. Install the Surf plugin with:

```bash
claude plugin marketplace add asksurf-ai/surf-mcp
claude plugin install surf@surf
```

The plugin connects to the authenticated hosted MCP endpoint. Sign in through Surf OAuth, or configure a Surf API key as the Bearer credential, so calls use that account's quota.

## ChatGPT and Codex plugin

The repository contains a Codex/ChatGPT plugin package under [`plugins/surf`](plugins/surf), a Claude package under [`claude-plugin`](claude-plugin), and repo marketplaces for both hosts. The two thin package directories are separate because the current hosts validate different `.mcp.json` root shapes; both connect to the hosted MCP endpoint. Codex can add its marketplace directly:

```bash
codex plugin marketplace add asksurf-ai/surf-mcp
```

Register `https://mcp.asksurf.ai/mcp/chatgpt` in [ChatGPT Plugins](https://chatgpt.com/plugins), then authorize the dedicated review account through OAuth during connection. This endpoint is OAuth-only; `/mcp` requires a Surf OAuth token or API key. OpenAI review requires reviewer credentials that work without email codes, SMS codes, magic links, or additional MFA. Keep the account address and private sign-in details in the dashboard's **Review details**, never in this repository. See [`docs/chatgpt-plugin-submission.md`](docs/chatgpt-plugin-submission.md) for the submission checklist and live preflight.

## Streamable HTTP deployment

Run the hosted transport locally:

```bash
bun run start:http
```

The server exposes:

- `POST /mcp` — stateless MCP Streamable HTTP endpoint
- `POST /mcp/chatgpt` — the same endpoint with the ChatGPT tool profile, which leaves out third-party news, web, signal, and X content tools (see `src/profiles.ts`)
- `GET /healthz` — deployment health check
- `GET /.well-known/oauth-protected-resource` — OAuth resource metadata (RFC 9728); returns 404 until `SURF_OAUTH_AUTHORIZATION_SERVER` is configured
- `GET /.well-known/oauth-authorization-server` — the authorization server's RFC 8414 metadata, relayed from the issuer
- `GET /.well-known/openid-configuration` — the authorization server's OpenID Connect discovery document, relayed from the issuer; hosts that enforce workspace domain restrictions (ChatGPT Enterprise/Team) read the `userinfo_endpoint` and the `openid`/`email` scopes from here

### Authentication

Every MCP HTTP request must carry a valid `Authorization: Bearer ...` credential. Missing, malformed, or rejected credentials receive `401` plus a `WWW-Authenticate` challenge before `initialize`, `tools/list`, or `tools/call` reaches the MCP transport. MCP verifies the credential with the Surf data API's zero-credit `auth/verify` endpoint (success and auth type are cached for 30 seconds), then forwards the caller's header verbatim to each tool request so usage is billed and rate-limited on their own account. `/mcp/chatgpt` accepts OAuth tokens only; API keys are rejected there.

HTTP mode never uses the deployment's `SURF_API_KEY`. The process environment key is used only by the local stdio command, where it belongs to the person running the client. Do not configure `SURF_API_KEY` on a public HTTP deployment.

Environment variables for OAuth discovery and login:

| Variable | Purpose |
|----------|---------|
| `SURF_OAUTH_AUTHORIZATION_SERVER` | Issuer URL of the Surf OAuth authorization server (e.g. `https://api.asksurf.ai/muninn/v2/oauth`), advertised verbatim as the protected resource's `authorization_servers` entry — it must equal the `issuer` in the server's discovery document, since OpenID Connect clients compare the two by exact string match. Unset (default) keeps the metadata endpoints dark. |
| `SURF_MCP_RESOURCE_URL` | Public URL of this MCP deployment (default `https://mcp.asksurf.ai`). |

Scopes: `data:read` is the base scope of every grant. Requesting `openid` additionally returns an ID token and enables the userinfo endpoint; `email` releases the account's verified email through both. When registering the server with a host that supports domain restrictions, request `openid email` (the data scope is implied).

Build and run the included container:

```bash
docker build -t surf-mcp .
docker run --rm -p 3000:3000 surf-mcp
```

The hosted endpoint is live at `https://mcp.asksurf.ai/mcp`. Every caller supplies their own OAuth token or Surf API key; never configure a deployment-wide `SURF_API_KEY` for the HTTP service or put credentials in plugin manifests.

The included Vercel Functions adapter exposes the same endpoints from `api/mcp.ts`, `api/mcp-chatgpt.ts`, and `api/healthz.ts`. Deploy it to a Vercel project when a serverless beta is preferable to the container image.

## Tools

The server currently exposes 15 tools, one per API domain. Each tool accepts a `command` and optional `params`; the exact commands update automatically with the Surf OpenAPI specification:

| Tool | Commands | Description |
|------|----------|-------------|
| `surf_dex` | `token-price` | DEX-pool-weighted token OHLCV data |
| `surf_market` | `price`, `ranking`, `etf`, `futures`, `options`, `fear-greed`, `liquidation-*`, `onchain-indicator`, `price-indicator` | Market overview, rankings, indicators, ETF flows |
| `surf_exchange` | `depth`, `klines`, `funding-history`, `perp`, `price`, `markets`, `long-short-ratio` | Live exchange data from Binance, OKX, Bybit, etc. |
| `surf_hyperliquid` | `leaderboard`, `positions`, `orders`, `fills`, `trades`, `performance` | Hyperliquid trader, position, order, fill, and P&L data |
| `surf_wallet` | `detail`, `transfers`, `history`, `net-worth`, `protocols`, `labels-batch` | Wallet balances, transfers, DeFi positions |
| `surf_token` | `holders`, `dex-trades`, `transfers`, `tokenomics` | Token holder analysis, DEX trades, unlocks |
| `surf_x` | `tweets` | X post and author details by post ID |
| `surf_project` | `detail`, `defi-metrics`, `defi-ranking` | Project profiles, DeFi TVL/fees/revenue |
| `surf_signal` | `detail`, `projects`, `token-of-the-day`, `token-of-week` | Project signal scores and ranked highlights |
| `surf_onchain` | `sql`, `tx`, `gas-price`, `schema`, `bridge-ranking`, `yield-ranking`, `structured-query` | On-chain SQL queries, tx lookup, gas prices |
| `surf_search` | `project`, `wallet`, `news`, `web`, `fund`, `polymarket`, `kalshi`, `airdrop`, `events`, `social-people`, `social-posts` | Unified search across all data types |
| `surf_prediction_market` | `kalshi-*`, `polymarket-*`, `matching-*`, `category-metrics` | Polymarket and Kalshi prediction markets |
| `surf_fund` | `detail`, `portfolio`, `ranking` | Crypto VC fund profiles and portfolios |
| `surf_news` | `feed`, `detail` | Crypto news from major outlets |
| `surf_web` | `fetch` | Fetch any URL as clean markdown |

## Usage examples

Once configured, your AI assistant can use the tools directly:

```
"What's the BTC price?"        → surf_market({ command: "price", params: { symbol: "BTC" } })
"Check vitalik's wallet"       → surf_wallet({ command: "detail", params: { address: "vitalik.eth" } })
"Search for DeFi projects"     → surf_search({ command: "project", params: { q: "defi lending" } })
"Run an on-chain SQL query"    → surf_onchain({ command: "sql", params: { sql: "SELECT ..." } })
"Surf's token of the day"      → surf_signal({ command: "token-of-the-day" })
```

## How it works

On startup, the server:

1. Fetches the OpenAPI spec from `https://api.asksurf.ai/gateway/openapi.json` (cached for 24h)
2. Groups all operations by their API tag
3. Registers one MCP tool per tag with auto-generated descriptions and command enums
4. Routes tool calls to the Surf API with native HTTP fetch and optional bearer authentication

The server automatically picks up new API endpoints when the spec is updated — just restart.

## Example: AI agent

The repo includes a simple agent that connects Claude to surf-mcp tools in an agentic loop. See [`examples/agent.ts`](examples/agent.ts).

```bash
ANTHROPIC_API_KEY=your-key SURF_API_KEY=your-key bun run examples/agent.ts "What's the BTC price and fear & greed index?"
```

## Development

```bash
git clone https://github.com/asksurf-ai/surf-mcp.git
cd surf-mcp
bun install
bun run start                # Run the server
bun run start:http           # Run Streamable HTTP on :3000
bun run typecheck            # Type check
```

### Releasing

`@surf-ai/surf-mcp` is published by `.github/workflows/publish.yml` through npm trusted publishing: no npm token exists, and each version carries a provenance statement.

1. Bump `version` in `package.json` in a pull request and merge it to `main`.
2. Tag that `main` commit `v<version>` and push the tag. A stable version (for example `v0.2.0`) gets npm's `latest` dist-tag. A prerelease must end in `-alpha`, `-beta` or `-rc`, optionally followed by `.N` (for example `v0.3.0-rc.1`), and gets the matching dist-tag.
3. A maintainer other than the one who pushed the tag approves the `npm-publish` environment deployment.

The workflow refuses a tag that is not on `main`, does not match `package.json`, or has any other prerelease suffix. Before it uploads the tarball, it starts the packed `surf-mcp` bin under Node and checks that it answers an MCP initialize. npm refuses to move `latest` to a version lower than the highest one already published.

## License

MIT
