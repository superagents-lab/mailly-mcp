# mailly-mcp

The MCP server behind [Mailly](https://mailly.site)'s connector, plus the Mailly plugin for Claude and Codex.

- [`src/`](src): the MCP server, a Cloudflare Worker. It offers typed tools for Mailly mail, drafts, sending,
  domains, contacts, templates, campaigns, workflows and webhooks. Every tool calls the
  [Mailly REST API](https://mailly.site/docs) with the caller's Mailly API key, so authentication, billing and
  workspace isolation all stay in the API.
- [`ui/`](ui): the MCP Apps UI (email and draft cards), bundled into `ui://` resources. It is off unless
  `MCP_APPS=1`.
- [`plugins/mailly`](plugins/mailly): the plugin for Claude (claude.ai, Cowork and Claude Code). It
  points at the hosted server and adds a skill for working with email safely.
- [`plugins/openai/mailly`](plugins/openai/mailly): the public ChatGPT/Codex update package, based on the
  published 0.3.1 release, with its existing listing, review cases, demo link, skill, and PNG icon retained.

## Use the hosted server

Add `https://mcp.mailly.site/mcp` as a remote MCP server and sign in with your Mailly account (OAuth). In
ChatGPT, add the published [Mailly plugin](https://chatgpt.com/plugins/plugin_asdk_app_6ad4b5fb74c0819197bc99e0927f15ab).
In Claude Code you can install the plugin instead:

```
/plugin install mailly --marketplace superagents-lab/mailly-mcp
```

This server is an OAuth protected resource. Mailly's API (`https://api.mailly.site/api/auth`) is the authorization
server: clients find it through `/.well-known/oauth-protected-resource`, sign the user in there, and send the
access token here. The server passes the token, or an API key, unchanged to Mailly's REST API, which checks it and
the scopes it carries. The tool list is narrowed to the same scopes (`GET /me`).

### Keep ChatGPT and Codex connections authorized

Mailly issues a refresh token only when `offline_access` is granted; without it, sign-in succeeds but the
connection dies when the one-hour access token expires (ChatGPT then emails "Reconnect your plugin Mailly
for daily MCP scans"). Many clients, ChatGPT included, request exactly the scopes this server advertises, so
the 401 challenge (`WWW-Authenticate: Bearer ..., scope="..."`) and the protected resource metadata
(`scopes_supported`) list `offline_access` next to the Mailly scopes (`REQUESTED_SCOPES` in `src/scopes.ts`).
It grants no Mailly data. The OpenAI plugin configuration (`plugins/openai/mailly/mcp.json`) also requests
it in `extensions.com.openai.auth.baseScopes`.

A connection made before a client could see `offline_access` has no refresh token: reconnect it once after
the Worker is deployed. For manually configured clients, include `offline_access` alongside the desired
Mailly scopes when starting OAuth authorization.

Package the contents of `plugins/openai/mailly` as the upload root. Do not include the repository,
marketplace, or the installed plugin's Portal-generated `.app.json` and `apps` binding in a public
upload. Keep those generated bindings in the installed release; the submission portal owns them.
The package version is 0.3.2. Separately, the Worker declares all three tool annotation booleans
explicitly, including `destructiveHint: false` for read-only tools; that server update requires a
Worker deployment and rescan. The MCP Registry listing is unchanged.

### MCP events

The server offers one [MCP event](https://modelcontextprotocol.io/extensions/events), `email.received`, to
clients on protocol revision `2026-07-28` that declare `io.modelcontextprotocol/events` (Claude Code with
`CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1`, for example). Its arguments are the `mailly_wait_for_mail` filters:
`address`, `sender`, `sender_domain`, `subject` and `folder`. An event carries the message and thread ids,
the inbox, the sender, the subject and the attachment count, never the body, so the agent reads the email with
a tool and its content stays out of the event.

It is offered by poll (`events/poll`), push (`events/stream`) and webhook (`events/subscribe`,
`events/unsubscribe`). Poll and push call `GET /inbox/messages/wait`, whose cursor is the event cursor, so the
Worker keeps no state for them: a poll checks once, and a push stream holds one long-poll at a time and sends a
heartbeat after each quiet one. Webhook subscriptions, the only mode ChatGPT supports, are stored by Mailly's API
(`PUT`/`DELETE /inbox/event-subscriptions`): it verifies the callback with a signed challenge, keeps the
subscription for up to 7 days per refresh, and POSTs each matching email as a Standard Webhooks signed event
(`webhook-id` is the event id, plus `X-MCP-Subscription-Id`), retrying failures for about 20 minutes. Webhook
events have no replay (`cursor: null`). The server also advertises the draft spec's top-level `events`
capability and its `-32015` callback error code, which ChatGPT still uses. Connections whose grant lacks
`mail:read` don't advertise events.

## Run it yourself

```
npm install
npm run dev          # wrangler dev on http://localhost:8787/mcp
```

Call `/mcp` with `Authorization: Bearer <your Mailly API key>` (from https://mailly.site/app/developers).
Without the `MAILLY_API` service binding it calls `MAILLY_API_URL` (default `https://api.mailly.site`) over
the internet. To host your own copy, change the `mcp.mailly.site` route in `wrangler.jsonc`. OAuth sign-in only
works at `https://mcp.mailly.site/mcp`, because Mailly issues tokens for that resource; elsewhere use an API key.

## Develop

```
npm run typecheck
npm test             # builds dist/worker.js and runs it in Miniflare against a stub API
```

The Mailly server repository runs its OAuth and end-to-end tests against `dist/worker.js` from a sibling
checkout of this repository.

## Release the Claude plugin

The Claude plugin directory tracks the `claude-plugin` branch, not `main`, so ordinary pushes to `main` don't
submit a new plugin version. `package.json`'s `version` is the plugin's version. To release, bump it in a PR
(`npm version <x.y.z> --no-git-tag-version`); when that merges, the
[Publish Claude plugin](.github/workflows/publish-claude-plugin.yml) workflow writes the version into
`plugins/mailly/.claude-plugin/plugin.json`, validates the plugin and pushes `main`'s tree as a new commit on
`claude-plugin`, which the directory picks up. You can also run the workflow by hand from the Actions tab.
Never push to `claude-plugin` directly.

`server.json` is the listing in the [MCP Registry](https://registry.modelcontextprotocol.io) as
`site.mailly/mcp`. The `site.mailly` namespace is proven by a DNS TXT record on mailly.site, so publish with
`mcp-publisher login dns --domain mailly.site --private-key <key>` and `mcp-publisher publish` from a machine that
holds the key. Bump `version` for each release.

## License

MIT
