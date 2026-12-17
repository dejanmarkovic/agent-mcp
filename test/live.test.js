// Live test: starts the server locally and calls every tool for every site, reading the real
// public websites (GET requests only). Run: npm test
import http from "node:http";
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { handler } from "../src/server.js";
import { SITES } from "../src/sites.js";
import { getPage } from "../src/content.js";

// Each test request sends its own X-Forwarded-For so the rate limit stays out of the way;
// that only counts with TRUST_PROXY=1, as in production behind Traefik.
process.env.TRUST_PROXY = "1";

let server;
let port;
before(async () => {
  server = http.createServer(handler());
  await new Promise((r) => server.listen(0, r));
  port = server.address().port;
});
after(() => server.close());

function call(host, method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        port,
        method,
        path,
        headers: {
          Host: host,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
          "X-Forwarded-For": "test-" + Math.random(), // keep the rate limit out of the test
        },
      },
      (res) => {
        let t = "";
        res.on("data", (c) => (t += c));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(t);
          } catch {
            /* not JSON */
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            json,
            text: t,
          });
        });
      },
    );
    req.on("error", reject);
    if (data) {
      req.write(data);
    }
    req.end();
  });
}

const rpc = (host, method, params, id = 1) =>
  call(host, "POST", "/mcp", { jsonrpc: "2.0", id, method, params });
const tool = async (host, name, args = {}) => {
  const r = await rpc(host, "tools/call", { name, arguments: args });
  const res = r.json.result;
  return {
    isError: !!res.isError,
    data: res.isError ? res.content[0].text : JSON.parse(res.content[0].text),
  };
};

for (const site of SITES) {
  const host = site.hosts[0];

  test(`${site.id}: initialize names the site and gives instructions`, async () => {
    const r = await rpc(host, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.result.serverInfo.name, site.cardName);
    assert.ok(r.json.result.instructions.length >= 100);
    assert.equal(
      r.json.result.capabilities.resources,
      undefined,
      "no empty resources capability",
    );
  });

  test(`${site.id}: five read-only tools`, async () => {
    const r = await rpc(host, "tools/list", {});
    const tools = r.json.result.tools;
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      "get_company_facts",
      "get_consultation_options",
      "get_page",
      "list_services",
      "search_articles",
    ]);
    for (const t of tools) {
      assert.equal(t.annotations.readOnlyHint, true, t.name);
      assert.ok(t.description.length >= 80, t.name + " description length");
    }
  });

  test(`${site.id}: list_services reads llms.txt`, async () => {
    const { isError, data } = await tool(host, "list_services");
    assert.equal(isError, false);
    assert.ok(data.services.length >= 3, "services: " + data.services.length);
    assert.ok(data.services.every((s) => s.url.startsWith(site.origin)));
  });

  test(`${site.id}: consultation options exist`, async () => {
    const { data } = await tool(host, "get_consultation_options");
    assert.ok(data.options.length >= 1);
    console.log(
      `  ${site.id} options:`,
      data.options
        .map(
          (o) =>
            o.url.replace(site.origin, "") +
            (o.prices.length
              ? " " + o.prices.map((p) => p.price + p.currency).join("/")
              : ""),
        )
        .join(", "),
    );
  });

  test(`${site.id}: search_articles and get_page`, async () => {
    const s = await tool(host, "search_articles", {
      query: "WordPress",
      limit: 3,
    });
    assert.equal(s.isError, false);
    const p = await tool(host, "get_page", { url: site.contact });
    assert.equal(p.isError, false);
    assert.ok(p.data.text.length > 100, "contact page text");
    const outside = await tool(host, "get_page", {
      url: "https://example.com/",
    });
    assert.equal(outside.isError, true, "other domains are refused");
  });

  test(`${site.id}: company facts from home page schema`, async () => {
    const { data } = await tool(host, "get_company_facts");
    assert.ok(
      data.facts && data.facts.name,
      "facts: " + JSON.stringify(data.facts),
    );
  });

  test(`${site.id}: server card, OpenAPI and REST routes`, async () => {
    const card = await call(host, "GET", "/mcp/server-card");
    assert.equal(card.status, 200);
    assert.match(
      card.headers["content-type"],
      /application\/mcp-server-card\+json/,
    );
    assert.equal(card.json.remotes[0].url, `https://${host}/mcp`);
    const again = await new Promise((resolve) => {
      http.get(
        {
          port,
          path: "/mcp/server-card",
          headers: {
            Host: host,
            "If-None-Match": card.headers.etag,
            "X-Forwarded-For": "x" + Math.random(),
          },
        },
        (r) => resolve(r.statusCode),
      );
    });
    assert.equal(again, 304);
    const spec = await call(host, "GET", "/openapi.json");
    assert.equal(Object.keys(spec.json.paths).length, 5);
    const svc = await call(host, "GET", "/api/services");
    assert.equal(svc.status, 200);
    const missing = await call(host, "GET", "/api/page");
    assert.equal(missing.status, 400);
    assert.equal(missing.json.error.code, "missing_parameter");
    const none = await call(host, "GET", "/nope");
    assert.equal(none.status, 404);
    assert.equal(none.json.error.code, "not_found");
    const get = await call(host, "GET", "/mcp");
    assert.equal(get.status, 405);
  });
}

test("unknown host is refused", async () => {
  const r = await call("evil.example", "GET", "/api/services");
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "unknown_site");
});

test("a redirect to another host is never followed", async () => {
  const fake = http.createServer((req, res) => {
    if (req.url === "/same") {
      res.writeHead(301, { Location: "/final" });
      return res.end();
    }
    if (req.url === "/final") {
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end("<main><h1>Final</h1><p>reached on the same host</p></main>");
    }
    res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
    res.end();
  });
  await new Promise((r) => fake.listen(0, "127.0.0.1", r));
  const site = { origin: `http://127.0.0.1:${fake.address().port}` };
  try {
    const ok = await getPage(site, "/same");
    assert.match(ok.text, /reached on the same host/);
    await assert.rejects(getPage(site, "/away"), (e) => e.code === "bad_url");
  } finally {
    fake.close();
  }
});

test("without TRUST_PROXY a forged X-Forwarded-For does not reset the limit", async () => {
  process.env.TRUST_PROXY = "0";
  let last = 0;
  for (let i = 0; i < 65; i++) {
    const r = await new Promise((resolve) => {
      http.get({ port, path: "/nope", headers: { Host: SITES[0].hosts[0], "X-Forwarded-For": "1.2.3." + i } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
    });
    last = r;
  }
  process.env.TRUST_PROXY = "1";
  assert.equal(last, 429);
});

test("A2A message/send answers from a read-only tool on every site", async () => {
  for (const site of Object.values(SITES)) {
    const send = (text) =>
      call(site.hosts[0], "POST", "/a2a", {
        jsonrpc: "2.0",
        id: 1,
        method: "message/send",
        params: { message: { role: "user", messageId: "m1", parts: [{ kind: "text", text }] } },
      });
    const price = await send("How much does a consultation cost?");
    assert.equal(price.status, 200);
    assert.equal(price.json.result.kind, "message");
    assert.match(price.json.result.parts[0].text, /get_consultation_options/);
    assert.ok(price.json.result.parts[1].data);
    const other = await send("What do you do?");
    assert.match(other.json.result.parts[0].text, /list_services/);
    const bad = await call(site.hosts[0], "POST", "/a2a", { jsonrpc: "2.0", id: 2, method: "tasks/get" });
    assert.equal(bad.json.error.code, -32601);
    const get = await call(site.hosts[0], "GET", "/a2a");
    assert.equal(get.status, 405);
  }
});

test("Ora items: v1 paths, rate-limit headers, typed results, unknown tool error, cursor, card icon", async () => {
  for (const site of Object.values(SITES)) {
    const host = site.hosts[0];
    const v1 = await call(host, "GET", "/api/v1/services");
    assert.equal(v1.status, 200);
    assert.ok(v1.headers["ratelimit"] && v1.headers["ratelimit-policy"]);
    assert.equal(v1.headers["api-version"], "1");
    const rpc = (body) => call(host, "POST", "/mcp", { jsonrpc: "2.0", id: 1, ...body });
    const list = await rpc({ method: "tools/list" });
    assert.ok(list.json.result.tools.every((t) => t.outputSchema && t.outputSchema.type === "object"));
    const callRes = await rpc({ method: "tools/call", params: { name: "list_services", arguments: {} } });
    assert.ok(Array.isArray(callRes.json.result.structuredContent.services));
    const unknown = await rpc({ method: "tools/call", params: { name: "nope", arguments: {} } });
    assert.equal(unknown.json.error.code, -32602);
    const page1 = await rpc({ method: "tools/call", params: { name: "search_articles", arguments: { query: "wordpress", limit: 1 } } });
    const sc = page1.json.result.structuredContent;
    assert.equal(sc.articles.length, 1);
    assert.ok(sc.next_cursor, "expected a next page for 'wordpress'");
    const page2 = await rpc({ method: "tools/call", params: { name: "search_articles", arguments: { query: "wordpress", limit: 1, cursor: sc.next_cursor } } });
    assert.notEqual(page2.json.result.structuredContent.articles[0].url, sc.articles[0].url);
    const card = await call(host, "GET", "/mcp/server-card");
    assert.ok(card.json.icons[0].src.startsWith(site.origin));
    const spec = await call(host, "GET", "/openapi.json");
    assert.ok(spec.json.paths["/api/v1/services"]);
  }
});

test("usage counts: MCP client, tool and API calls are counted per site, no IPs", async () => {
  const h = "mcp.hypestudio.org";
  await rpc(h, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "usage-test-client", version: "1" },
  });
  await tool(h, "get_company_facts");
  await call(h, "GET", "/api/company");
  const r = await call(h, "GET", "/usage");
  assert.equal(r.status, 200);
  const has = (kind, name) =>
    r.json.rows.some((x) => x.kind === kind && x.name === name && x.count >= 1);
  assert.ok(has("mcp_client", "usage-test-client"));
  assert.ok(has("mcp_tool", "get_company_facts"));
  assert.ok(has("api", "get_company_facts"));
  assert.ok(!JSON.stringify(r.json).includes("test-0."), "no forwarded IPs in the report");
  const other = await call("mcp.dejanmarkovic.com", "GET", "/usage");
  assert.ok(!other.json.rows.some((x) => x.name === "usage-test-client"), "sites kept apart");
});
