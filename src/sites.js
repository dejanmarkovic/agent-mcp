// One entry per website. The server picks the entry by the Host header of each request,
// so every site gets its own address (mcp.<site>) while one app serves them all.
// To add a site: add an entry here, add its domain to the Coolify app, add a DNS record.
export const SITES = [
  {
    id: "hypestudio",
    hosts: ["mcp.hypestudio.org"],
    origin: "https://hypestudio.org",
    // Square astronaut mark cut from the live header logo (2026/10/HypeStudio-Astronaut-Logo), served at /icon.png.
    icon: "https://mcp.hypestudio.org/icon.png",
    iconFile: "hypestudio-icon-256.png",
    name: "HYPESTUDIO",
    cardName: "org.hypestudio/website",
    // Consultation pages, by path; prices come from each page's own Offer schema.
    offers: [
      "/contact/",
      "/ai-consultation/",
      "/ai-workflow-readiness-session/",
      "/pricing/",
    ],
    contact: "/contact/",
  },
  {
    id: "dejanmarkovic",
    hosts: ["mcp.dejanmarkovic.com"],
    origin: "https://dejanmarkovic.com",
    icon: "https://dejanmarkovic.com/wp-content/uploads/2016/11/cropped-logo-black-192x192.jpg",
    name: "Dejan Markovic",
    cardName: "com.dejanmarkovic/website",
    offers: ["/contact/", "/lets-talk/"],
    contact: "/contact/",
  },
];

export function siteForHost(host) {
  const h = String(host || "")
    .toLowerCase()
    .replace(/:\d+$/, "");
  return SITES.find((s) => s.hosts.includes(h)) || null;
}

export function instructions(site) {
  return (
    `Read-only access to the public website of ${site.name} (${site.origin}): its services, ` +
    `articles, consultation options with prices, and company facts, read live from the site. ` +
    `Start with list_services or get_consultation_options; use search_articles to find posts and ` +
    `get_page for the full text of any page on ${site.origin}. Nothing here sends messages or books ` +
    `anything: to get in touch, give the user the contact page ${site.origin}${site.contact}.`
  );
}
