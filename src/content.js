// Reads the public website: llms.txt, page HTML and the WordPress REST API.
// Every answer is cached for an hour, so a burst of agent calls reaches the site at most
// once an hour per URL. Only URLs on the site's own origin are ever fetched.

const TTL_MS = 60 * 60 * 1000;
const MAX_ENTRIES = 500;
const cache = new Map();

export class UserError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function cached(key, load) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < TTL_MS) {
    return hit.v;
  }
  const v = await load();
  if (cache.size >= MAX_ENTRIES) {
    cache.delete(cache.keys().next().value);
  }
  cache.set(key, { t: Date.now(), v });
  return v;
}

export function clearCache() {
  cache.clear();
}

// Uncached fetches allowed per site per minute, so a flood of new URLs cannot hammer a site.
const UPSTREAM_PER_MIN = Number(process.env.UPSTREAM_PER_MIN || 120);
const upstream = new Map();
function upstreamAllowed(origin) {
  const now = Date.now();
  const list = (upstream.get(origin) || []).filter((t) => now - t < 60000);
  upstream.set(origin, list);
  if (list.length >= UPSTREAM_PER_MIN) {
    return false; // refused calls are not counted, so the budget frees up after a minute
  }
  list.push(now);
  return true;
}

async function fetchText(url) {
  return cached("GET " + url, async () => {
    const origin = new URL(url).origin;
    if (!upstreamAllowed(origin)) {
      throw new UserError("busy", "The server is busy. Try again in a minute.");
    }
    // Follow redirects by hand (at most 3) and only within the same origin, so a redirect
    // on the site can never make this server fetch another host.
    let current = url;
    let res;
    for (let hop = 0; ; hop++) {
      res = await fetch(current, {
        headers: {
          "User-Agent": "agent-mcp/1.0 (read-only website MCP server)",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      });
      if (res.status < 300 || res.status >= 400) {
        break;
      }
      const next = res.headers.get("location");
      if (!next || hop >= 3) {
        throw new UserError("upstream_error", "Too many redirects for " + url);
      }
      const target = new URL(next, current);
      if (target.origin !== origin) {
        throw new UserError(
          "bad_url",
          "The page redirects off the site: " + url,
        );
      }
      current = target.toString();
    }
    if (res.status === 404) {
      throw new UserError("not_found", "Page not found: " + url);
    }
    if (!res.ok) {
      throw new UserError(
        "upstream_error",
        "The website answered " + res.status + " for " + url,
      );
    }
    return res.text();
  });
}

/** Absolute URL on the site's origin, or a UserError. Accepts a full URL or a path. */
export function siteUrl(site, input) {
  let u;
  try {
    u = new URL(String(input || "/"), site.origin);
  } catch {
    throw new UserError("bad_url", "Not a valid URL or path: " + input);
  }
  if (u.origin !== site.origin) {
    throw new UserError(
      "bad_url",
      "Only pages on " + site.origin + " can be read.",
    );
  }
  // Pages are read without query strings, so callers cannot bust the cache with ?x=1, ?x=2...
  u.hash = "";
  u.search = "";
  return u.toString();
}

const ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
  ndash: "-",
  mdash: "-",
  hellip: "...",
};
export function decode(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCodePoint(parseInt(n, 16)),
    )
    .replace(/&([a-z]+);/gi, (m, n) =>
      n.toLowerCase() in ENTITIES ? ENTITIES[n.toLowerCase()] : m,
    );
}

/** Readable text of a page's main content: headings, paragraphs and list items. */
export function htmlToText(html) {
  let h = String(html);
  const main =
    h.match(/<main\b[\s\S]*?<\/main>/i) ||
    h.match(/<article\b[\s\S]*?<\/article>/i);
  if (main) {
    h = main[0];
  }
  h = h
    .replace(
      /<(script|style|noscript|svg|template|form|nav|footer|header|iframe)\b[\s\S]*?<\/\1>/gi,
      " ",
    )
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(
      /<h([1-6])\b[^>]*>/gi,
      (_, n) => "\n\n" + "#".repeat(Number(n)) + " ",
    )
    .replace(/<\/h[1-6]>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<(br|\/p|\/div|\/section|\/tr|\/ul|\/ol)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decode(h)
    .split("\n")
    .map((l) => l.replace(/[ \t ]+/g, " ").trim())
    .filter((l, i, a) => l || (a[i - 1] && a[i - 1] !== ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function metaDescription(html) {
  const m = String(html).match(/<meta[^>]+name=["']description["'][^>]*>/i);
  const c = m && m[0].match(/content=["']([^"']*)["']/i);
  return c ? decode(c[1]).trim() : "";
}

export function pageTitle(html) {
  const m = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decode(m[1]).trim() : "";
}

/** Every JSON-LD node on the page, with @graph flattened. Invalid blocks are skipped. */
export function jsonLdNodes(html) {
  const out = [];
  const re =
    /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(String(html)))) {
    try {
      const data = JSON.parse(m[1]);
      const stack = Array.isArray(data) ? [...data] : [data];
      while (stack.length) {
        const n = stack.shift();
        if (n && typeof n === "object") {
          if (Array.isArray(n["@graph"])) {
            stack.push(...n["@graph"]);
          }
          out.push(n);
        }
      }
    } catch {
      /* skip invalid JSON-LD */
    }
  }
  return out;
}

const types = (n) => [].concat(n["@type"] || []);

/** Offers in a page's schema: name, price, currency. */
export function offersIn(html) {
  const out = [];
  const visit = (n, owner) => {
    if (!n || typeof n !== "object") {
      return;
    }
    if (types(n).includes("Offer") && n.price !== undefined) {
      out.push({
        name: n.name || owner || "",
        price: Number(n.price),
        currency: n.priceCurrency || "",
      });
    }
    for (const k of [
      "offers",
      "makesOffer",
      "hasOfferCatalog",
      "itemListElement",
      "itemOffered",
    ]) {
      for (const c of [].concat(n[k] || [])) {
        visit(c, n.name || owner);
      }
    }
  };
  jsonLdNodes(html).forEach((n) => visit(n, n.name));
  const seen = new Set();
  return out.filter((o) => {
    const k = o.name + "|" + o.price;
    return seen.has(k) ? false : (seen.add(k), true);
  });
}

/** Links of one "## Section" in llms.txt: [{title, url, description}]. */
export function llmsSection(text, heading) {
  const lines = String(text).split("\n");
  const start = lines.findIndex(
    (l) => l.trim().toLowerCase() === "## " + heading.toLowerCase(),
  );
  if (start === -1) {
    return [];
  }
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (/^#{1,2} /.test(l)) {
      break;
    }
    const m = l.match(/^-\s*\[([^\]]+)\]\(([^)]+)\)\s*:?\s*(.*)$/);
    if (m) {
      out.push({
        title: decode(m[1]).trim(),
        url: m[2].trim(),
        description: decode(m[3]).trim(),
      });
    }
  }
  return out;
}

// ---- the five tools ---------------------------------------------------------------

export async function listServices(site) {
  const text = await fetchText(site.origin + "/llms.txt");
  const services = llmsSection(text, "Services").filter((s) => {
    try {
      return new URL(s.url).origin === site.origin;
    } catch {
      return false;
    }
  });
  return { site: site.name, source: site.origin + "/llms.txt", services };
}

export async function getPage(site, url) {
  const abs = siteUrl(site, url);
  const html = await fetchText(abs);
  let text = htmlToText(html);
  const truncated = text.length > 40000;
  if (truncated) {
    text = text.slice(0, 40000);
  }
  return {
    url: abs,
    title: pageTitle(html),
    description: metaDescription(html),
    text,
    truncated,
  };
}

export async function searchArticles(site, query, limit = 5, cursor = "") {
  const q = String(query || "").trim();
  if (!q) {
    throw new UserError("bad_query", "Give a search query.");
  }
  const n = Math.min(Math.max(Number(limit) || 5, 1), 10);
  // Cursor: opaque base64url of "o:<offset>", returned as next_cursor when more results exist.
  let offset = 0;
  if (cursor) {
    const m = /^o:(\d{1,5})$/.exec(Buffer.from(String(cursor), "base64url").toString("utf8"));
    if (!m) {
      throw new UserError("bad_cursor", "The cursor is not valid. Use next_cursor from the previous result.");
    }
    offset = Number(m[1]);
  }
  const api = `${site.origin}/wp-json/wp/v2/posts?search=${encodeURIComponent(q)}&per_page=${n + 1}&offset=${offset}&_fields=title,link,date,excerpt`;
  let rows = JSON.parse(await fetchText(api));
  rows = Array.isArray(rows) ? rows : [];
  const more = rows.length > n;
  return {
    query: q,
    next_cursor: more ? Buffer.from("o:" + (offset + n)).toString("base64url") : null,
    articles: rows.slice(0, n).map((p) => ({
      title: decode(p.title && p.title.rendered ? p.title.rendered : "").trim(),
      url: p.link,
      date: String(p.date || "").slice(0, 10),
      excerpt: htmlToText(
        p.excerpt && p.excerpt.rendered ? p.excerpt.rendered : "",
      ).slice(0, 400),
    })),
  };
}

export async function consultationOptions(site) {
  const options = [];
  for (const path of site.offers) {
    let html;
    try {
      html = await fetchText(site.origin + path);
    } catch (e) {
      if (e.code === "not_found") {
        continue; // page not published on this site
      }
      throw e;
    }
    options.push({
      title: pageTitle(html),
      description: metaDescription(html),
      url: site.origin + path,
      prices: offersIn(html),
    });
  }
  return { site: site.name, contact_page: site.origin + site.contact, options };
}

export async function companyFacts(site) {
  const html = await fetchText(site.origin + "/");
  const want = [
    "Organization",
    "LocalBusiness",
    "ProfessionalService",
    "Corporation",
    "OnlineBusiness",
  ];
  const node = jsonLdNodes(html).find((n) =>
    types(n).some((t) => want.includes(t)),
  );
  if (!node) {
    return { site: site.name, url: site.origin, facts: null };
  }
  const pick = [
    "name",
    "legalName",
    "description",
    "url",
    "email",
    "telephone",
    "foundingDate",
    "address",
    "areaServed",
    "openingHours",
    "sameAs",
    "founder",
    "priceRange",
  ];
  const facts = {};
  for (const k of pick) {
    if (node[k] !== undefined) {
      facts[k] = node[k];
    }
  }
  facts["@type"] = node["@type"];
  return { site: site.name, url: site.origin, facts };
}
