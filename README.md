# agent-mcp

One read-only MCP server for several of our websites, run as a single Coolify app. Each site
gets its own address (`mcp.<site>`), and the app picks the site by the address it was called on.
Built 2026-12-10 (Dejan: q4 a, one app for all sites). Plan:
`hypestudio.org/docs/mcp-server-plan-2026-12-10.md`.

| Site           | Address                           | Reads from                |
| -------------- | --------------------------------- | ------------------------- |
| HYPESTUDIO     | https://mcp.hypestudio.org/mcp    | https://hypestudio.org    |
| Dejan Markovic | https://mcp.dejanmarkovic.com/mcp | https://dejanmarkovic.com |

## What it offers

Five tools, all read only, all reading the live public site (cached for 1 hour per URL):
`list_services` (the site's llms.txt "Services" section), `get_consultation_options` (the offer
pages, with USD prices from each page's own Offer schema), `search_articles` (WordPress REST
search), `get_page` (readable text of one page on the site), `get_company_facts` (home page
Organization schema). The same tools are plain GET routes under `/api/`, described in
`/openapi.json`. The server card is at `/mcp/server-card`.

It never writes to a site, never sends anything and holds no credentials.

## Usage counts

`GET /usage` on each site address returns that site's counts per day for the last 35 days: MCP client names (from `initialize`), tool calls, API calls, A2A messages, server-card and openapi reads, plus the first word of the user agent. No IP addresses. Kept in memory, so a redeploy starts them again. The Sunday Search Console digest prints a 7-day line from it.

## Run and test

```
npm ci
npm test          # starts the server locally and calls every tool on every live site
npm start         # PORT=3000
```

Local call: `curl -H 'Host: mcp.hypestudio.org' localhost:3000/api/services`

## Add a site

1. Add an entry to `src/sites.js` (hosts, origin, name, card name, offer pages, contact page).
2. `npm test`, commit, push (Coolify redeploys).
3. Add the domain `https://mcp.<site>` to the Coolify app's domains.
4. DNS: an A record `mcp` pointing at the Coolify server.
5. On the WordPress site: the shared discovery plugin
   (`utilities/wordpress/mu-plugins/agent-discovery.php`) with its MCP URL setting, and one
   llms.txt line naming the server.

## Limits

60 requests a minute per IP (`RATE_PER_MIN`), request bodies up to 100 KB, page text up to
40,000 characters.
