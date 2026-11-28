/**
 * Which face of ConstructHUB is this browser tab?
 *
 * portal.constructhub.us / portal.constructhub.app / demo.constructhub.us
 *   → ConstructHub CRM (its own product, its own identity)
 * everything else → the marketing site
 *
 * Kept in lockstep with server/site-context.ts (PORTAL_PREFIX env; the demo
 * instance runs PORTAL_PREFIX=demo). The server also enforces noindex/robots
 * on CRM hosts; this is purely what the SPA renders.
 */
const CRM_HOST_PREFIXES = ["portal.", "demo."];

/** The product identity every CRM surface carries. */
export const CRM_NAME = "ConstructHub CRM";

/** Local dev: ?portal=1 or VITE_FORCE_PORTAL=true renders the CRM on localhost.
 *  ?portal=0 switches the force off for that URL — it is how marketingUrl()
 *  reaches the marketing pages from a forced portal on the same bare host. */
function forcedPortal(): boolean {
  if (typeof window === "undefined") return false;
  let q: string | null = null;
  try {
    q = new URLSearchParams(window.location.search).get("portal");
  } catch { /* no usable query — fall through to the build flag */ }
  if (q === "0") return false;
  if (import.meta.env?.VITE_FORCE_PORTAL === "true") return true;
  return q === "1";
}

export function isPortal(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname.toLowerCase();
  return CRM_HOST_PREFIXES.some((p) => host.startsWith(p)) || forcedPortal();
}

/**
 * The homeowner client portal (client.constructhub.*) — magic-link sign-in,
 * estimates/invoices/contracts in one place. A separate product face from both
 * marketing and the CRM. Kept in lockstep with server/site-context.ts
 * (CLIENT_PREFIX env).
 *
 * Local dev: ?client=1 or VITE_FORCE_CLIENT=true renders it on localhost
 * (takes precedence over the portal force flags).
 */
export function isClientPortal(): boolean {
  if (typeof window === "undefined") return false;
  if (import.meta.env?.VITE_FORCE_CLIENT === "true") return true;
  const host = window.location.hostname.toLowerCase();
  if (host.startsWith("client.")) return true;
  try {
    return new URLSearchParams(window.location.search).get("client") === "1";
  } catch {
    return false;
  }
}

/**
 * The CRM origin for the domain currently being browsed. Built from
 * location.host (hostname + port) so local testing on e.g. localhost:8215
 * keeps its port; production hosts carry no port, so nothing changes there.
 */
export function portalUrl(path = "/"): string {
  if (typeof window === "undefined") return path;
  const host = window.location.host.toLowerCase();
  const prefix = CRM_HOST_PREFIXES.find((p) => host.startsWith(p));
  if (prefix) return path;
  return `${window.location.protocol}//${CRM_HOST_PREFIXES[0]}${host}${path}`;
}

/** The marketing origin for the domain currently being browsed (port kept —
 *  portal.localhost:8215 → localhost:8215, not localhost). */
export function marketingUrl(path = "/"): string {
  if (typeof window === "undefined") return path;
  const host = window.location.host.toLowerCase();
  const prefix = CRM_HOST_PREFIXES.find((p) => host.startsWith(p));
  if (prefix) return `${window.location.protocol}//${host.slice(prefix.length)}${path}`;
  // A portal forced onto a bare host (local dev) has no marketing routes of
  // its own — a bare /pricing would fall into the portal's catch-all and land
  // on the CRM dashboard. The marketing face is this host with the force off.
  if (forcedPortal()) return `${path}${path.includes("?") ? "&" : "?"}portal=0`;
  return path;
}

/**
 * ConstructHUB Social (social.constructhub.*) — the social media suite as its own product: its own public pages,
 * its own sign-in session and, signed in, nothing but the Social suite. Kept in lockstep with
 * server/site-context.ts (SOCIAL_PREFIX env) and shared/social-site.ts.
 *
 * Local dev and the build's prerender have no social.<domain> to open, so on a local host only (localhost,
 * 127.0.0.1, *.localhost) the social site can be forced: `?site=social` turns it on and remembers it for the tab's
 * later navigations (localStorage `ch_site`), `?site=main` turns it off; VITE_FORCE_SOCIAL=true forces it for a
 * whole dev build. A real host is never switched by a query string.
 */
const SOCIAL_HOST_PREFIX = "social.";
const SITE_OVERRIDE_KEY = "ch_site";

function localHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost");
}

function forcedSocial(): boolean {
  if (import.meta.env?.VITE_FORCE_SOCIAL === "true") return true;
  if (!localHost(window.location.hostname.toLowerCase())) return false;
  let q: string | null = null;
  try { q = new URLSearchParams(window.location.search).get("site"); } catch { /* no usable query */ }
  try {
    if (q === "social") window.localStorage.setItem(SITE_OVERRIDE_KEY, "social");
    else if (q === "main") window.localStorage.removeItem(SITE_OVERRIDE_KEY);
    return q === "social" || (q !== "main" && window.localStorage.getItem(SITE_OVERRIDE_KEY) === "social");
  } catch {
    return q === "social";
  }
}

/** `path` with its `site` query parameter set (replacing one already there), the hash kept. */
function withSiteParam(path: string, site: "main" | "social"): string {
  const [rest, hash = ""] = path.split("#");
  const [pathname, query = ""] = rest.split("?");
  const params = new URLSearchParams(query);
  params.set("site", site);
  return `${pathname}?${params}${hash ? `#${hash}` : ""}`;
}

export function isSocialSite(): boolean {
  const host = typeof window === "undefined" ? undefined : window.location?.hostname; // a server render or a bare window stub has no address
  if (typeof host !== "string") return false;
  return host.toLowerCase().startsWith(SOCIAL_HOST_PREFIX) || forcedSocial();
}

/** The main site's address for a path, from the social site: social.constructhub.us → constructhub.us (port kept). */
export function mainSiteUrl(path = "/"): string {
  if (typeof window === "undefined") return path;
  const host = window.location.host.toLowerCase();
  if (host.startsWith(SOCIAL_HOST_PREFIX)) return `${window.location.protocol}//${host.slice(SOCIAL_HOST_PREFIX.length)}${path}`;
  // A social site forced onto a local host: the main site is this host with the force off.
  if (forcedSocial()) return withSiteParam(path, "main");
  return path;
}

/** ConstructHUB Social's address for a path, from the main site: constructhub.us → social.constructhub.us. */
export function socialSiteUrl(path = "/"): string {
  if (typeof window === "undefined") return `https://social.constructhub.us${path}`;
  const host = window.location.host.toLowerCase();
  if (host.startsWith(SOCIAL_HOST_PREFIX)) return path;
  if (localHost(window.location.hostname.toLowerCase())) return withSiteParam(path, "social");
  const bare = host.replace(/^www\./, "");
  const prefix = CRM_HOST_PREFIXES.find((p) => bare.startsWith(p));
  return `${window.location.protocol}//${SOCIAL_HOST_PREFIX}${prefix ? bare.slice(prefix.length) : bare}${path}`;
}

/**
 * The Social suite's word for what an account posts for: a "brand" on ConstructHUB Social (a customer there runs
 * any kind of business), a "business" (a Locations record) on the main site. This is the ONE helper the whole
 * suite uses — a component never branches on the host by itself.
 *
 *  - `suiteTerms()` names the slots a sentence is built from (one/many, capitalized) plus where another one is
 *    added (Brands here, Locations on the main site).
 *  - `suiteWords()` rewrites a finished main-site sentence for the social host and returns it UNCHANGED on the
 *    main site — for static text the components don't own (help entries, the guides). The networks' own names
 *    ("Google Business Profile", "Google Business → Posts") and the bulk-post `{business}` variable are kept.
 */
export function suiteTerms() {
  const social = isSocialSite();
  return {
    one: social ? "brand" : "business",
    oneCap: social ? "Brand" : "Business",
    many: social ? "brands" : "businesses",
    manyCap: social ? "Brands" : "Businesses",
    /** Where another one is added. */
    addHref: social ? "/brands" : "/locations",
    addLabel: social ? "Add a brand" : "Add a location",
  };
}

/** What the Social suite calls a business: a "brand" on ConstructHUB Social (any business), a "business" on the main site. Wording only. */
export function businessWord(form: "one" | "many" = "one", capital = false): string {
  const t = suiteTerms();
  return capital ? (form === "one" ? t.oneCap : t.manyCap) : form === "one" ? t.one : t.many;
}

export function suiteWords(text: string): string {
  if (!isSocialSite()) return text;
  // One pass, longest alternatives first: a protected phrase wins over the plain word it contains.
  // "Locations" (the main site's page, which the social host doesn't have) reads "Brands" there.
  return text.replace(
    /Google Business Profile|Google Business|\{business\}|\bBusinesses\b|\bbusinesses\b|\bBusiness\b|\bbusiness\b|\bLocations\b/g,
    (m) => m === "Businesses" ? "Brands" : m === "businesses" ? "brands" : m === "Business" ? "Brand" : m === "business" ? "brand" : m === "Locations" ? "Brands" : m,
  );
}
