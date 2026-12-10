// Live test: starts the server locally and calls every tool for every site, reading the real
// public websites (GET requests only). Run: npm test
import http from "node:http";
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { handler } from "../src/server.js";
import { SITES } from "../src/sites.js";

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
