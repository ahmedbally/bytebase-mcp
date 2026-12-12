# bytebase-mcp

MCP server for [Bytebase](https://bytebase.io). It offers two tool sets in one server:

- **Native tools** (`bytebase_*`): SQL Editor, schema catalog, query history, and the full change-plan workflow over the Connect-RPC API.
- **Instance tools**: every tool your Bytebase instance's built-in MCP server offers (`query_database`, `get_schema`, `propose_database_change`, `decide_issue`, `call_api`, masking exemptions, just-in-time access, access grants, ...), listed and called as the instance serves them, so they follow your Bytebase version.

Authentication is the **standard MCP OAuth 2.1 flow** (PKCE public client, dynamic registration). No background daemon. No bundled certificates — everything resolves from environment variables.

## Bytebase versions

| Bytebase | Instance tools | Native tools |
|---|---|---|
| < 3.20 | — (no built-in MCP server) | OAuth token |
| 3.20 – 3.21 | 6 (`query_database`, `get_schema`, `propose_database_change`, `call_api`, `search_api`, `get_skill`) | OAuth token |
| ≥ 3.22 | all the instance serves (13 on 3.25) | **need an API token** (below) |

Since 3.22.0 ([bytebase/bytebase#21123](https://github.com/bytebase/bytebase/pull/21123)) Bytebase accepts MCP OAuth tokens only at `/mcp` and refuses them on its general API. The instance tools are unaffected. The native tools need a token the API accepts; without one they are hidden on ≥ 3.22 and explain why if called.

### API token for the native tools (Bytebase ≥ 3.22)

First match wins:

| Source | How |
|---|---|
| Static token | `BYTEBASE_API_TOKEN` (no renewal) |
| Service account | `BYTEBASE_SERVICE_ACCOUNT` + `BYTEBASE_SERVICE_KEY`: logs in, renews on expiry. Bytebase's recommended route |
| Password login | `BYTEBASE_EMAIL` + `BYTEBASE_PASSWORD` (instances that allow password sign-in, no MFA) |
| Browser session | `npm run auth:session`: sign in (SSO and 2FA included) in a dedicated Chrome window; the session is stored next to the OAuth grant and rotated through `/v1/auth/refresh` under the same cross-process lock |

## Authentication model

Implements the MCP SDK's `OAuthClientProvider` + `auth()`:

- **RFC 9728 protected-resource discovery** → authorization-server metadata → **RFC 7591 dynamic client registration** → **PKCE (S256)** authorization-code flow
- **One token file per instance** (`~/.config/bytebase-mcp/<host>.json`, mode 600) is the only credential store
- **Refresh under an atomic `mkdir` lock** — the one filesystem operation that is atomic on both Windows and POSIX — and the file is **re-read after taking the lock**, so a process that loses the race picks up the winner's tokens. This matters: Bytebase's refresh token is **single-use with no reuse grace**, and MCP clients spawn one process per session, all sharing one grant
- **Single-flight within a process**: concurrent 401s share one refresh
- **Access tokens re-mint on demand**; the 1-hour expiry never surfaces
- **401 self-heal**: the client passes the stale token to the refresh path, so cross-process rotation is detected, never double-burned

## Setup

```bash
npm install
cp .env.example .env        # set BYTEBASE_URL
npm run build

npm run auth                # standard MCP OAuth 2.1 login (prints the approval URL)
npm run auth:session        # optional, Bytebase >= 3.22: API token for the native tools
npm run auth:status         # grant + API token health, no secrets
npm run probe               # preflight: TLS, grant, identity, projects
```

The login prints a URL; open it in any browser, approve, and the loopback listener captures the redirect. Re-login is needed roughly every 30 days.

## MCP configuration

```json
{
  "mcpServers": {
    "bytebase": {
      "command": "node",
      "args": ["C:/path/to/bytebase-mcp/dist/index.js"],
      "env": { "BYTEBASE_URL": "https://bytebase.example.com" }
    }
  }
}
```

## Native tools (14)

| Tool | Description |
|------|-------------|
| `bytebase_whoami` | Identity, server version, token life, visible projects — run first when debugging auth |
| `bytebase_list_projects` | Projects the identity can see |
| `bytebase_list_databases` | Databases with instance/engine/environment (the `ref` feeds other tools) |
| `bytebase_search_tables` | Find tables by name/column (~1000-table prod DBs) |
| `bytebase_describe_table` | Columns, indexes, foreign keys |
| `bytebase_query` | SQL through the SQL Editor — read-only by default (SELECT/WITH/SHOW/DESCRIBE/EXPLAIN), routed to the read-only replica when one exists; write SQL requires `BYTEBASE_ALLOW_WRITE=true` |
| `bytebase_query_history` | Recent queries recorded by Bytebase |
| `bytebase_list_issues` | Schema/data change issues with approval status |
| `bytebase_create_plan` | Draft a SQL change plan (Sheet + Plan) — **no SQL runs** until a human approves |
| `bytebase_get_plan` | Plan details incl. decoded SQL |
| `bytebase_update_plan` | Edit title/description/SQL of a draft or in-review plan |
| `bytebase_list_issue_labels` | Labels a project requires on review issues |
| `bytebase_submit_plan_for_review` | Open the review Issue — starts the approval workflow |
| `bytebase_close_plan` | Cancel a draft or its open review issue (refuses after rollout starts) |

**Write safety:** `bytebase_query` blocks writes by default; the plan workflow is the write route — it creates a reviewable proposal that only executes after human approval in the Bytebase UI.

## Instance tools

Listed from the instance at startup (the first `tools/list` waits up to 10 s for it; until then a bundled snapshot, `instance-tools.json`, is listed). The instance's own instructions are passed to the client. Its access policy applies: the workspace's MCP ceiling (*Integration > MCP > Access policy*) and the user's permissions.

- **Confirmations:** tools that change something ask the user through MCP form elicitation; bytebase-mcp relays the form to your client when the client supports it, and otherwise Bytebase asks in chat.
- **`reauthorize`** revokes the OAuth grant on the instance. bytebase-mcp then deletes the shared local tokens, so every session needs `npm run auth` again.

## Environment variables

All configuration is environment-driven — nothing site-specific is bundled.

| Variable | Default | Purpose |
|---|---|---|
| `BYTEBASE_URL` | — | Instance base URL (required) |
| `BYTEBASE_MCP_HOME` | `~/.config/bytebase-mcp` | Token file location |
| `BYTEBASE_CALLBACK_PORT` | `51789` | Loopback OAuth redirect port |
| `BYTEBASE_ALLOW_WRITE` | unset | Allow write SQL in `bytebase_query` |
| `BYTEBASE_TOOLS` | `all` | `all`, `native` or `instance` |
| `BYTEBASE_API_TOKEN`, `BYTEBASE_SERVICE_ACCOUNT` / `BYTEBASE_SERVICE_KEY`, `BYTEBASE_EMAIL` / `BYTEBASE_PASSWORD` | — | API token for the native tools (see above) |
| `BYTEBASE_CHROME_PATH` / `BYTEBASE_CHROME_PROFILE` / `BYTEBASE_CHROME_DEBUG_PORT` | auto / `<home>/chrome-profile` / `9333` | Browser session sign-in |
| `BYTEBASE_DEFAULT_LIMIT` / `BYTEBASE_MAX_LIMIT` | 200 / 5000 | Row caps |
| `BYTEBASE_PROXY` / `HTTPS_PROXY` | — | Outbound proxy |
| `BYTEBASE_CA_FILE` / `NODE_EXTRA_CA_CERTS` | — | Extra CA for servers with an incomplete cert chain |

## Development

```bash
npm run typecheck && npm run build && npm test
npm run probe                                    # live preflight against .env
node test/mcp-e2e.mjs                            # full stdio protocol test (needs auth)
npm run sync-tools                               # refresh instance-tools.json from an instance
```

Against a local Bytebase in Docker:

```bash
docker run --init -d -p 8090:8080 bytebase/bytebase:3.25.1 --port 8080 --external-url http://localhost:8090
# sign up the first (admin) user, add an instance, then:
node test/docker-login.mjs http://localhost:8090 <email> <password> <home>     # real OAuth login, consent scripted
node test/docker-e2e.mjs oauth-new http://localhost:8090 <home>                # >= 3.22, OAuth only
BYTEBASE_EMAIL=... BYTEBASE_PASSWORD=... node test/docker-e2e.mjs api-new http://localhost:8090 <home>
node test/docker-e2e.mjs oauth-old http://localhost:8091 <home320>             # 3.20
```

## Releasing

CI runs on every push and PR (typecheck → build → tests). Publishing is **GitHub-Release-driven** and uses **npm Trusted Publishers** (OIDC — no token secret in CI):

```bash
# 1. Bump "version" in package.json, commit and push to main
# 2. Create a GitHub Release (web UI, or):
gh release create v0.2.1 --generate-notes --repo ahmedbally/bytebase-mcp
```

On publish, the workflow verifies the release tag matches `package.json`, runs the full verification, publishes to npm with a provenance attestation, and appends the published version to the release notes.

**One-time setup** (repo owner): on npmjs.com → `bytebase-mcp` → Settings → *Trusted Publisher*, add `ahmedbally/bytebase-mcp` with workflow `publish.yml` (no environment). Until that's configured, release publishing will fail with 403.

## License

MIT
