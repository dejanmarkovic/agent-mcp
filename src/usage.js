// Usage counts: how often agents use each site's MCP server and API.
// Kept in memory per UTC day for the last 35 days (a redeploy starts them again).
// Never stores IP addresses or full user agents: only a tool name, an MCP client name
// (from the MCP initialize message) or the first word of the user agent.
const DAYS = 35;
const MAX_KEYS = 5000; // a flood of made-up client names cannot grow memory past this
const counts = new Map(); // "day|site|kind|name" -> number
export const STARTED = new Date().toISOString();

const clean = (s) =>
  String(s || "")
    .replace(/[^A-Za-z0-9._ /-]/g, "")
    .trim()
    .slice(0, 40) || "unknown";

// "ChatGPT-User/1.0 (+https://openai.com/bot)" -> "ChatGPT-User"
export const uaWord = (ua) =>
  clean((String(ua || "").match(/^[A-Za-z0-9._-]+/) || ["unknown"])[0]);

const cutoff = () =>
  new Date(Date.now() - DAYS * 86400000).toISOString().slice(0, 10);

let lastDay = "";
export function count(site, kind, name) {
  const day = new Date().toISOString().slice(0, 10);
  if (day !== lastDay) {
    lastDay = day;
    const old = cutoff();
    for (const k of counts.keys()) {
      if (k.slice(0, 10) < old) {
        counts.delete(k);
      }
    }
  }
  let key = [day, site, kind, clean(name)].join("|");
  if (!counts.has(key) && counts.size >= MAX_KEYS) {
    key = [day, site, kind, "other"].join("|");
  }
  counts.set(key, (counts.get(key) || 0) + 1);
  console.log(
    JSON.stringify({ ev: "usage", day, site, kind, name: clean(name) }),
  );
}

// Counts for one site, newest day first.
export function report(site) {
  const old = cutoff();
  const rows = [];
  for (const [k, n] of counts) {
    const [day, s, kind, name] = k.split("|");
    if (s === site && day >= old) {
      rows.push({ day, kind, name, count: n });
    }
  }
  rows.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  return { site, since: STARTED, days: DAYS, rows };
}
