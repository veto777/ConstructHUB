/**
 * Host routing for ConstructHUB.
 *
 * One app, one database, two faces:
 *   - marketing  — constructhub.us / constructhub.app (+ www)
 *   - portal     — portal.constructhub.us / portal.constructhub.app  ← the CRM
 *   - social     — social.constructhub.us  ← ConstructHUB Social (public site + app, its own product)
 *
 * Both domains serve the same Express app and the same Postgres. Marketing
 * traffic on a non-primary domain is 301'd to the primary so Google sees one
 * canonical origin; the portal is never redirected and is always noindex.
 *
 * Hosts are matched against an allowlist, never trusted from the Host header,
 * because getBaseUrl() output ends up in invitation links and OAuth callbacks.
 */

/**
 * Registrable domains this deployment answers for.
 *
 * NOTE the spelling: we own **constructionhub.app** (Namecheap veto7777, in the
 * same Cloudflare account as constructhub.us). The shorter "constructhub.app"
 * is registered to someone else at GoDaddy — do not add it.
 */
export const SITE_DOMAINS: string[] = (process.env.SITE_DOMAINS ||
  "constructhub.us,constructionhub.app")
  .split(",")
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean);

/** The one marketing origin everything else canonicalizes to. */
export const PRIMARY_DOMAIN = (process.env.PRIMARY_DOMAIN || SITE_DOMAINS[0] || "constructhub.us").toLowerCase();

/** Subdomain that serves the CRM. */
export const PORTAL_PREFIX = (process.env.PORTAL_PREFIX || "portal").toLowerCase();

export const PORTAL_HOSTS: string[] = SITE_DOMAINS.map((d) => `${PORTAL_PREFIX}.${d}`);

/** Subdomain that serves the homeowner client portal (magic-link sign-in). */
export const CLIENT_PREFIX = (process.env.CLIENT_PREFIX || "client").toLowerCase();

export const CLIENT_HOSTS: string[] = SITE_DOMAINS.map((d) => `${CLIENT_PREFIX}.${d}`);

/**
 * Subdomain that serves ConstructHUB Social — the social media suite sold as its own product
 * (docs/social-product/README.md). A public, indexable site with its own sign-in session.
 */
export const SOCIAL_PREFIX = (process.env.SOCIAL_PREFIX || "social").toLowerCase();

export const SOCIAL_HOSTS: string[] = SITE_DOMAINS.map((d) => `${SOCIAL_PREFIX}.${d}`);

/** The one social origin the others canonicalize to: the social host of the primary domain. */
export const SOCIAL_HOST = `${SOCIAL_PREFIX}.${PRIMARY_DOMAIN}`;

/** backlink.<domain> (and the retired backlinks.<domain> preview) open the admin Backlinks page on the main site. */
export const BACKLINKS_HOSTS: string[] = SITE_DOMAINS.flatMap((d) => [`backlink.${d}`, `backlinks.${d}`]);
export function isBacklinksHost(host: string): boolean {
  return BACKLINKS_HOSTS.includes(normalizeHost(host));
}

/** Every hostname we will echo back in an absolute URL. */
const ALLOWED_HOSTS = new Set<string>([
  ...SITE_DOMAINS,
  ...SITE_DOMAINS.map((d) => `www.${d}`),
  ...PORTAL_HOSTS,
  ...CLIENT_HOSTS,
  ...SOCIAL_HOSTS,
]);

export function normalizeHost(raw: unknown): string {
  return String(raw || "").toLowerCase().split(":")[0].trim();
}

/** The hostname of this request, honouring the tunnel's forwarded header. */
export function requestHost(req: any): string {
  return normalizeHost(req?.headers?.["x-forwarded-host"] || req?.headers?.host);
}

export function isPortalHost(host: string): boolean {
  return PORTAL_HOSTS.includes(normalizeHost(host));
}

export function isClientHost(host: string): boolean {
  return CLIENT_HOSTS.includes(normalizeHost(host));
}

/** Is this ConstructHUB Social's host? Takes a hostname or the request. */
export function isSocialHost(hostOrReq: unknown): boolean {
  const host = typeof hostOrReq === "string" ? normalizeHost(hostOrReq) : requestHost(hostOrReq);
  return SOCIAL_HOSTS.includes(host);
}

/**
 * ConstructHUB Social's origin. In production it is the social host the request is on, else SOCIAL_URL, else the
 * social host of the caller's domain — never an unrecognised Host header. In dev it is the request origin.
 */
export function socialBaseUrl(req: any): string {
  if (process.env.NODE_ENV !== "production" && !process.env.REPLIT_DEPLOYMENT) {
    return siteBaseUrl(req);
  }
  const host = requestHost(req);
  if (isSocialHost(host)) return `https://${host}`;
  const env = envUrl("SOCIAL_URL");
  if (env) return env;
  return `https://${SOCIAL_PREFIX}.${siteDomainOf(host)}`;
}

/**
 * Origin the magic-link email points at. Always the client host of the
 * caller's own domain in production; the request origin in dev.
 */
export function clientPortalBaseUrl(req: any): string {
  if (process.env.NODE_ENV !== "production" && !process.env.REPLIT_DEPLOYMENT) {
    return siteBaseUrl(req);
  }
  const env = envUrl("CLIENT_URL");
  if (env) return env;
  return `https://${CLIENT_PREFIX}.${siteDomainOf(requestHost(req))}`;
}

/**
 * Origin for contractor-facing CRM links (/crm/…) — used in notify emails
 * triggered by the CLIENT's public request, whose Host is the client portal
 * (or even the apex), never the portal. So this never trusts requestHost:
 * PORTAL_URL wins, otherwise the portal subdomain of the caller's domain.
 */
export function portalBaseUrl(req: any): string {
  if (process.env.NODE_ENV !== "production" && !process.env.REPLIT_DEPLOYMENT) {
    return siteBaseUrl(req);
  }
  const env = envUrl("PORTAL_URL");
  if (env) return env;
  return `https://${PORTAL_PREFIX}.${siteDomainOf(requestHost(req))}`;
}

export function isKnownHost(host: string): boolean {
  return ALLOWED_HOSTS.has(normalizeHost(host));
}

/**
 * Canonical absolute origins, set per deployment. When present (non-empty)
 * they win over Host-header derivation in production, so a link generated
 * from a request that arrived on an unexpected host still points at the
 * right face of the app:
 *   PORTAL_URL — the CRM (invite/reset/estimate/invoice links, notify emails)
 *   CLIENT_URL — the homeowner client portal (magic links)
 *   APP_URL    — the marketing apex (last-resort fallback)
 *   SOCIAL_URL — ConstructHUB Social (links back to the product from another host)
 * Unset = derive from the (allowlisted) Host header, exactly as before.
 */
function envUrl(name: "PORTAL_URL" | "CLIENT_URL" | "APP_URL" | "SOCIAL_URL"): string {
  return (process.env[name] || "").trim().replace(/\/+$/, "");
}

/** Registrable domain for a known host ("portal.constructhub.app" → "constructhub.app"). */
export function siteDomainOf(host: string): string {
  const h = normalizeHost(host);
  return SITE_DOMAINS.find((d) => h === d || h.endsWith(`.${d}`)) || PRIMARY_DOMAIN;
}

/**
 * Absolute origin to use in emails, invite links and OAuth callbacks.
 *
 * Stays on the caller's own domain when it is one we recognise — so an invite
 * sent from portal.constructhub.app links back to .app, not .us — and falls
 * back to the primary domain for anything unrecognised. That fallback is the
 * security-relevant part: it stops a spoofed Host header from planting an
 * attacker's origin in an outgoing email.
 */
/**
 * Origin to use for the Google OAuth redirect_uri.
 *
 * Google rejects any redirect_uri that is not registered verbatim in the Cloud
 * Console ("Error 400: redirect_uri_mismatch"), so this is deliberately
 * stricter than siteBaseUrl():
 *   - "www." is stripped, so www and apex share ONE registered callback
 *   - the host must appear in OAUTH_HOSTS, otherwise we fall back to the
 *     primary domain rather than emit a URI Google will reject
 *
 * Every host listed here must also be registered as an Authorized redirect URI
 * (as `https://<host>/api/auth/google/callback`) in the Google Cloud Console.
 */
export const OAUTH_HOSTS: string[] = (
  process.env.OAUTH_HOSTS || [...SITE_DOMAINS, ...PORTAL_HOSTS, ...SOCIAL_HOSTS].join(",")
)
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

export function oauthBaseUrl(req: any): string {
  if (process.env.NODE_ENV !== "production" && !process.env.REPLIT_DEPLOYMENT) {
    return siteBaseUrl(req);
  }
  let host = requestHost(req);
  if (host.startsWith("www.")) host = host.slice(4); // www + apex share one callback
  if (OAUTH_HOSTS.includes(host)) return `https://${host}`;
  return `https://${PRIMARY_DOMAIN}`;
}

/**
 * Where Stripe sends a buyer back to (checkout success / cancel, the billing
 * portal's return): the APP origin — Pricing, Settings and the tools live
 * there. siteBaseUrl() must NOT be used for this: in production it is the CRM
 * portal's origin (PORTAL_URL), which has no /pricing page and keeps its own
 * sign-in session, so a buyer landed on the CRM, possibly as a different
 * account (2026-10-07). A request made on one of our marketing hosts returns
 * to that same host, where the buyer is signed in; anything else gets APP_URL.
 */
export function appReturnBaseUrl(req: any): string {
  if (process.env.NODE_ENV !== "production" && !process.env.REPLIT_DEPLOYMENT) return siteBaseUrl(req);
  let host = requestHost(req);
  if (host.startsWith("www.")) host = host.slice(4);
  if (isKnownHost(host) && !isPortalHost(host) && !isClientHost(host)) return `https://${host}`;
  return envUrl("APP_URL") || `https://${PRIMARY_DOMAIN}`;
}

/** The CRM portal's origin for a buyer who started inside the CRM app: the portal host they are on, else PORTAL_URL. */
export function portalReturnBaseUrl(req: any): string {
  if (process.env.NODE_ENV !== "production" && !process.env.REPLIT_DEPLOYMENT) return siteBaseUrl(req);
  const host = requestHost(req);
  if (isKnownHost(host) && isPortalHost(host)) return `https://${host}`;
  return portalBaseUrl(req);
}

export function siteBaseUrl(req: any): string {
  if (process.env.NODE_ENV !== "production" && !process.env.REPLIT_DEPLOYMENT) {
    const proto = req?.headers?.["x-forwarded-proto"] || req?.protocol || "http";
    const host = requestHost(req) || "localhost:5000";
    const port = String(req?.headers?.host || "").split(":")[1];
    return `${proto}://${host}${port ? `:${port}` : ""}`;
  }
  // Canonical portal origin wins over the Host header: every consumer of
  // siteBaseUrl (invite/beta/reset/estimate/invoice links) belongs on the
  // portal host, and an unexpected Host must not reroute them to the apex.
  const env = envUrl("PORTAL_URL");
  if (env) return env;
  const host = requestHost(req);
  if (isKnownHost(host)) return `https://${host}`;
  return envUrl("APP_URL") || `https://${PRIMARY_DOMAIN}`;
}
