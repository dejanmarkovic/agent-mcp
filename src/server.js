// Read-only website MCP server for several sites in one app (Coolify).
//   POST /mcp              MCP over Streamable HTTP (stateless, JSON responses)
//   GET  /mcp/server-card  MCP Server Card (SEP-2127)
//   GET  /openapi.json     OpenAPI 3.1 description of the same tools as plain GET routes
//   GET  /api/...          the same tools as JSON (services, page, articles, consultation, company)
//   GET  /health           liveness for Coolify
// The site is chosen by the Host header (see sites.js). Nothing here writes to any website.
import http from "node:http";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { siteForHost, instructions } from "./sites.js";
import { count, report, uaWord } from "./usage.js";
import {
  UserError,
  listServices,
  getPage,
  searchArticles,
  consultationOptions,
  companyFacts,
} from "./content.js";

export const VERSION = "1.0.0";
const PORT = Number(process.env.PORT || 3000);
const RATE_PER_MIN = Number(process.env.RATE_PER_MIN || 60);

// ---- output schemas (MCP outputSchema + structuredContent) ---------------------------

const str = z.string().nullable();
const OUT = {
  list_services: {
    site: z.string(),
    source: z.string(),
    services: z.array(
      z.object({ title: z.string(), url: z.string(), description: z.string() }),
    ),
  },
  get_consultation_options: {
    site: z.string(),
    contact_page: z.string(),
    options: z.array(
      z.object({
        title: str,
        description: str,
        url: z.string(),
        prices: z.array(
          z.object({
            name: z.string(),
            price: z.number(),
            currency: z.string(),
          }),
        ),
      }),
    ),
  },
  search_articles: {
    query: z.string(),
    next_cursor: str.describe(
      "Pass as cursor to get the next page; null when there are no more results.",
    ),
    articles: z.array(
      z.object({
        title: z.string(),
        url: z.string(),
        date: z.string(),
        excerpt: z.string(),
      }),
    ),
  },
  get_page: {
    url: z.string(),
    title: str,
    description: str,
    text: z.string(),
    truncated: z.boolean(),
  },
  get_company_facts: {
    site: z.string(),
    url: z.string(),
    facts: z.record(z.string(), z.any()).nullable(),
  },
};

// ---- tools, shared by MCP and the REST routes ---------------------------------------

const TOOLS = [
  {
    name: "list_services",
    route: "/api/services",
    title: "List services",
    description:
      "Lists every service this business offers, each with its page title, URL and one-line description, read from the site's llms.txt. Use it first to see what the business does.",
    input: {},
    run: (site) => listServices(site),
  },
  {
    name: "get_consultation_options",
    route: "/api/consultation",
    title: "Consultation options and prices",
    description:
      "Lists the ways to start working with this business (free call, paid sessions, pricing page), each with its URL, description and the USD prices published in the page's own schema. Use it when the user asks about cost or booking.",
    input: {},
    run: (site) => consultationOptions(site),
  },
  {
    name: "search_articles",
    route: "/api/articles",
    title: "Search articles",
    description:
      "Searches the site's blog posts and returns title, URL, date and excerpt for each match (at most 10). Use get_page on a result URL for the full text.",
    input: {
      query: z
        .string()
        .min(1)
        .max(200)
        .describe("Words to search for, for example 'n8n automation'."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe("How many results, 1 to 10 (default 5)."),
      cursor: z
        .string()
        .max(100)
        .optional()
        .describe(
          "next_cursor from the previous result, to get the next page.",
        ),
    },
    params: [
      { name: "query", required: true, type: "string" },
      { name: "limit", required: false, type: "integer" },
      { name: "cursor", required: false, type: "string" },
    ],
    run: (site, a) => searchArticles(site, a.query, a.limit, a.cursor),
  },
  {
    name: "get_page",
    route: "/api/page",
    title: "Read a page",
    description:
      "Returns the title, meta description and readable text of one page or post on this site, given its full URL or path. Only pages on this site's own domain can be read.",
    input: {
      url: z
        .string()
        .min(1)
        .max(500)
        .describe(
          "Full URL or path of a page on this site, for example /contact/.",
        ),
    },
    params: [{ name: "url", required: true, type: "string" }],
    run: (site, a) => getPage(site, a.url),
  },
  {
    name: "get_company_facts",
    route: "/api/company",
    title: "Company facts",
    description:
      "Returns the business facts the site publishes in its home page schema: name, description, address, phone, email, founding date and profile links. Use it to describe or contact the business correctly.",
    input: {},
    run: (site) => companyFacts(site),
  },
];

function mcpServerFor(site) {
  const server = new McpServer(
    { name: site.cardName, title: site.name + " website", version: VERSION },
    { instructions: instructions(site) },
  );
  for (const t of TOOLS) {
    server.registerTool(
      t.name,
      {
        title: t.title,
        description: t.description,
        inputSchema: t.input,
        outputSchema: OUT[t.name],
        annotations: {
          title: t.title,
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async (args) => {
        try {
          const result = await t.run(site, args || {});
          return {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            structuredContent: result,
          };
        } catch (e) {
          const msg =
            e instanceof UserError
              ? e.message
              : "The website could not be read right now. Try again later.";
          if (!(e instanceof UserError)) {
            console.error(t.name, e);
          }
          return { isError: true, content: [{ type: "text", text: msg }] };
        }
      },
    );
  }
  return server;
}

// ---- documents --------------------------------------------------------------------

function serverCard(site, host) {
  return {
    $schema:
      "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: site.cardName,
    title: site.name + " website",
    description: instructions(site),
    version: VERSION,
    websiteUrl: site.origin,
    icons: [{ src: site.icon }],
    remotes: [{ type: "streamable-http", url: `https://${host}/mcp` }],
  };
}

const RATE_HEADERS = {
  RateLimit: {
    description:
      "Remaining requests and seconds to reset (IETF RateLimit header).",
    schema: { type: "string" },
  },
  "RateLimit-Policy": {
    description: "Quota policy: 60 requests per 60 seconds.",
    schema: { type: "string" },
  },
  "API-Version": {
    description: "API version of this response.",
    schema: { type: "string" },
  },
};

function openApi(site, host) {
  const paths = {};
  for (const t of TOOLS) {
    paths[t.route.replace(/^\/api\//, "/api/v1/")] = {
      get: {
        operationId: t.name,
        summary: t.title,
        description: t.description,
        parameters: (t.params || []).map((p) => ({
          name: p.name,
          in: "query",
          required: p.required,
          schema: { type: p.type },
        })),
        responses: {
          200: {
            description: "JSON result",
            headers: RATE_HEADERS,
            content: {
              "application/json": {
                schema: z.toJSONSchema(z.object(OUT[t.name])),
              },
            },
          },
          400: {
            description: "Bad input",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
              },
            },
          },
          404: {
            description: "Not found",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
              },
            },
          },
          429: {
            description: "Too many requests",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
              },
            },
          },
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: site.name + " website API",
      version: VERSION,
      description:
        "Read-only. " +
        instructions(site) +
        " Versioning: the version is in the path (/api/v1/). Breaking changes get a new path (/api/v2/); " +
        "an old version keeps working for at least 6 months and its responses carry Deprecation and Sunset headers before it is removed. " +
        "Every response carries API-Version and RateLimit headers (60 requests a minute per IP). " +
        "Lists use cursor pagination: pass next_cursor back as cursor.",
    },
    "x-api-versioning": {
      strategy: "url-path",
      current: "v1",
      deprecationNotice: "Deprecation and Sunset headers, 6 months",
    },
    servers: [{ url: `https://${host}` }],
    paths,
    components: {
      schemas: {
        Error: {
          type: "object",
          properties: {
            error: {
              type: "object",
              properties: {
                code: { type: "string" },
                message: { type: "string" },
              },
              required: ["code", "message"],
            },
          },
        },
      },
    },
  };
}

// ---- HTTP -------------------------------------------------------------------------

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, If-None-Match, Mcp-Protocol-Version, Mcp-Session-Id",
  "Access-Control-Expose-Headers": "ETag, Mcp-Session-Id",
};

function send(res, status, body, extra = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...CORS,
    ...extra,
  });
  res.end(text);
}
const fail = (res, status, code, message, extra) =>
  send(res, status, { error: { code, message } }, extra);

function sendDoc(req, res, doc, type) {
  const text = JSON.stringify(doc, null, 2);
  const etag =
    '"' +
    crypto.createHash("sha256").update(text).digest("hex").slice(0, 32) +
    '"';
  const headers = {
    ...CORS,
    "Content-Type": type,
    "Cache-Control": "public, max-age=3600",
    ETag: etag,
  };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, headers);
  res.end(text);
}

// Simple per-IP limit: RATE_PER_MIN requests in any one-minute window, across all sites.
// The client address is the socket's, unless TRUST_PROXY=1 (behind Coolify's Traefik): then the
// right-most X-Forwarded-For entry, which the proxy itself added, so a caller cannot fake it.
const hits = new Map();
function clientIp(req) {
  if (process.env.TRUST_PROXY === "1" && req.headers["x-forwarded-for"]) {
    const parts = String(req.headers["x-forwarded-for"])
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length) {
      return parts[parts.length - 1];
    }
  }
  return String(req.socket.remoteAddress || "");
}
function limited(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < 60000);
  list.push(now);
  hits.delete(ip); // re-insert so the map stays in least-recently-used order
  hits.set(ip, list);
  if (hits.size > 10000) {
    for (const [k, v] of hits) {
      if (hits.size <= 9000) {
        break;
      }
      if (!v.length || now - v[v.length - 1] >= 60000 || hits.size > 10000) {
        hits.delete(k); // oldest first: idle callers go before active ones
      }
    }
  }
  const reset = Math.max(1, Math.ceil((list[0] + 60000 - now) / 1000));
  return {
    over: list.length > RATE_PER_MIN,
    remaining: Math.max(0, RATE_PER_MIN - list.length),
    reset,
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 100000) {
        reject(new UserError("too_large", "Request body too large."));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// ---- A2A (Agent2Agent) endpoint, JSON-RPC message/send only, stateless --------------
// Answers a text question by picking one read-only tool; the site's agent card points here.

async function a2aAnswer(site, text) {
  const q = String(text || "").toLowerCase();
  if (/(price|cost|book|consult|call|session|hire|quote|contact)/.test(q)) {
    return {
      tool: "get_consultation_options",
      data: await consultationOptions(site),
    };
  }
  if (/(article|blog|post|guide|read about|write about)/.test(q)) {
    const query =
      String(text)
        .replace(/\b(find|search|articles?|blog|posts?|about|for|on)\b/gi, " ")
        .trim() || String(text);
    return {
      tool: "search_articles",
      data: await searchArticles(site, {
        query: query.slice(0, 200),
        limit: 5,
      }),
    };
  }
  if (/(who|company|business|address|founded|about you|team)/.test(q)) {
    return { tool: "get_company_facts", data: await companyFacts(site) };
  }
  return { tool: "list_services", data: await listServices(site) };
}

async function a2aHandle(site, msg) {
  const rpcErr = (code, message) => ({
    jsonrpc: "2.0",
    id: msg?.id ?? null,
    error: { code, message },
  });
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return rpcErr(-32600, "Invalid Request");
  }
  if (!["message/send", "SendMessage"].includes(msg.method)) {
    return rpcErr(
      -32601,
      "Method not found. This agent supports message/send only.",
    );
  }
  const parts = msg.params?.message?.parts || [];
  const text = parts
    .filter((p) => (p.kind || p.type) === "text" || typeof p.text === "string")
    .map((p) => p.text)
    .join(" ")
    .trim();
  if (!text) {
    return rpcErr(-32602, "Send a message with at least one text part.");
  }
  const { tool, data } = await a2aAnswer(site, text.slice(0, 1000));
  return {
    jsonrpc: "2.0",
    id: msg.id ?? null,
    result: {
      kind: "message",
      role: "agent",
      messageId: crypto.randomUUID(),
      contextId: msg.params?.message?.contextId || crypto.randomUUID(),
      parts: [
        {
          kind: "text",
          text: `Answer from ${site.name} (${tool}). Full details are in the data part.`,
        },
        { kind: "data", data },
      ],
    },
  };
}

export function handler() {
  return async (req, res) => {
    const url = new URL(req.url, "http://local");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/health") {
        return send(res, 200, { ok: true, version: VERSION });
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204, CORS);
        return res.end();
      }
      const site = siteForHost(req.headers.host);
      if (!site) {
        return fail(
          res,
          404,
          "unknown_site",
          "No website is configured for this address.",
        );
      }
      // Square listing icon (MCP Registry server.json "icons"), when the site has a file in static/.
      if (path === "/icon.png" && site.iconFile) {
        const png = await readFile(
          new URL(`../static/${site.iconFile}`, import.meta.url),
        );
        res.writeHead(200, {
          ...CORS,
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=86400",
        });
        return res.end(png);
      }
      const rl = limited(req);
      // IETF RateLimit headers (draft-ietf-httpapi-ratelimit-headers) plus the common X-style trio.
      res.setHeader("RateLimit-Policy", `"default";q=${RATE_PER_MIN};w=60`);
      res.setHeader("RateLimit", `"default";r=${rl.remaining};t=${rl.reset}`);
      res.setHeader("RateLimit-Limit", String(RATE_PER_MIN));
      res.setHeader("RateLimit-Remaining", String(rl.remaining));
      res.setHeader("RateLimit-Reset", String(rl.reset));
      res.setHeader("API-Version", "1");
      if (rl.over) {
        return fail(
          res,
          429,
          "rate_limited",
          "Too many requests. Try again in a minute.",
          { "Retry-After": "60" },
        );
      }
      const host = String(req.headers.host).toLowerCase().replace(/:\d+$/, "");
      const siteId = site.hosts[0];
      const who = uaWord(req.headers["user-agent"]);

      // Usage counts for this site (see src/usage.js; no IPs kept anywhere).
      if (path === "/usage" && req.method === "GET") {
        return send(res, 200, report(siteId), { "Cache-Control": "no-store" });
      }

      if (path === "/mcp") {
        if (req.method !== "POST") {
          return fail(
            res,
            405,
            "method_not_allowed",
            "Send MCP messages with POST. This server is stateless.",
            { Allow: "POST" },
          );
        }
        const raw = await readBody(req);
        let body;
        try {
          body = JSON.parse(raw);
        } catch {
          return send(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          });
        }
        const unknown = (m) =>
          m &&
          m.method === "tools/call" &&
          !TOOLS.some((t) => t.name === m.params?.name);
        if (!Array.isArray(body) && unknown(body)) {
          return send(res, 200, {
            jsonrpc: "2.0",
            id: body.id ?? null,
            error: {
              code: -32602,
              message: `Unknown tool: ${String(body.params?.name).slice(0, 60)}. Call tools/list for the ${TOOLS.length} tools.`,
            },
          });
        }
        for (const m of Array.isArray(body) ? body : [body]) {
          if (m?.method === "initialize") {
            count(siteId, "mcp_client", m.params?.clientInfo?.name || who);
          } else if (m?.method === "tools/call") {
            count(siteId, "mcp_tool", m.params?.name);
          } else if (
            m?.method &&
            !String(m.method).startsWith("notifications/")
          ) {
            count(siteId, "mcp_method", m.method);
          }
        }
        const server = mcpServerFor(site);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        res.on("close", () => {
          transport.close();
          server.close();
        });
        for (const [k, v] of Object.entries(CORS)) {
          res.setHeader(k, v);
        }
        await server.connect(transport);
        return transport.handleRequest(req, res, body);
      }
      if (path === "/a2a") {
        if (req.method !== "POST") {
          return fail(
            res,
            405,
            "method_not_allowed",
            "Send A2A JSON-RPC messages with POST.",
            { Allow: "POST" },
          );
        }
        let msg;
        try {
          msg = JSON.parse(await readBody(req));
        } catch {
          return send(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          });
        }
        count(siteId, "a2a", msg?.method);
        count(siteId, "a2a_client", who);
        return send(res, 200, await a2aHandle(site, msg));
      }
      if (path === "/mcp/server-card" && req.method === "GET") {
        count(siteId, "doc", "server-card");
        count(siteId, "doc_client", who);
        return sendDoc(
          req,
          res,
          serverCard(site, host),
          "application/mcp-server-card+json",
        );
      }
      if (path === "/openapi.json" && req.method === "GET") {
        count(siteId, "doc", "openapi");
        count(siteId, "doc_client", who);
        return sendDoc(req, res, openApi(site, host), "application/json");
      }
      // Versioned REST paths: /api/v1/<name> is canonical; the unversioned /api/<name> stays as an alias.
      const apiPath = path.startsWith("/api/v1/")
        ? "/api/" + path.slice(8)
        : path;
      const tool = TOOLS.find((t) => t.route === apiPath);
      if (tool && req.method === "GET") {
        const args = Object.fromEntries(url.searchParams);
        count(siteId, "api", tool.name);
        count(siteId, "api_client", who);
        for (const p of tool.params || []) {
          if (p.required && !args[p.name]) {
            return fail(
              res,
              400,
              "missing_parameter",
              "Missing query parameter: " + p.name,
            );
          }
        }
        return send(res, 200, await tool.run(site, args), {
          "Cache-Control": "public, max-age=600",
        });
      }
      return fail(
        res,
        404,
        "not_found",
        "No such endpoint. See /openapi.json or connect to /mcp.",
      );
    } catch (e) {
      if (res.headersSent) {
        return res.end();
      }
      if (e instanceof UserError) {
        const status =
          e.code === "not_found"
            ? 404
            : e.code === "upstream_error"
              ? 502
              : e.code === "busy"
                ? 503
                : 400;
        return fail(res, status, e.code, e.message);
      }
      console.error(e);
      return fail(res, 500, "server_error", "Something went wrong.");
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  http
    .createServer(handler())
    .listen(PORT, () =>
      console.log(`agent-mcp ${VERSION} listening on ${PORT}`),
    );
}
