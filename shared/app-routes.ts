/**
 * Every path the app answers on the main site (client/src/App.tsx), so the
 * server can send an honest 404 for any other URL instead of a 200 page that
 * looks like the home page to a search engine (a "soft 404"). The app still
 * renders its own Not Found page on top of the 404 response.
 *
 * Patterns: ":name" matches one path segment, a trailing "/*" matches anything
 * below that path. The vitest (server/marketing-seo.test.ts) reads every
 * `path="…"` in App.tsx and fails if one is missing here, so a new route can't
 * quietly start answering 404.
 */
import { MARKETING_ROUTES } from "./seo";
import { EXTERNAL_FEATURE_PAGES, FEATURE_PAGES, FEATURES_PATH, featurePagePath } from "./feature-pages";
import { DFY_PAGES, dfyPagePath } from "./dfy-pages";

export const APP_ROUTE_PATTERNS: readonly string[] = [
  // Signed-out and signed-in pages (PublicRouter, DashboardRouter).
  "/landing", "/auth", "/search", "/databases", "/property", "/schedules", "/history", "/permit-alerts", "/photos", "/media-library",
  "/gmb-monitor", "/google-profile", "/ranking-grid", "/competitors", "/competitors-landing", "/agency", "/agency/clients", "/agency/team", "/agency/onboarding", "/agency/jobs", "/agency/settings", "/locations", "/domains",
  "/listings", "/admin/listings", "/mail-alerts", "/gbp-content", "/gbp-photos", "/listing-editor", "/directories", "/social-media", "/social-media/calendar", "/social-media/compose", "/social-media/posts", "/social-media/logs", "/social-media/analytics", "/social-media/inbox", "/social-media/accounts", "/social-media/auto", "/social-media/guides", "/guides", "/tutorials", "/cloudflare", "/search-console", "/seo", "/seo/rank-tracker", "/seo/local-grid", "/seo/plan", "/seo/audit", "/seo/alerts", "/seo/mentions", "/seo/usage", "/seo/reports", "/seo/ai", "/seo/batch", "/seo/content", "/seo/explorer", "/seo/keywords", "/seo/backlinks", "/seo/competitors", "/site-scan", "/site-scan/history", "/cloudflare/connections", "/cloudflare/onboarding", "/cloudflare/work-queue", "/cloudflare/edge-audit", "/cloudflare/guide", "/search-console/connections", "/search-console/onboarding", "/search-console/work-queue", "/search-console/guide", "/ip-tracker/visitors", "/ip-tracker/traffic", "/ip-tracker/pages", "/ip-tracker/geo", "/ip-tracker/platforms", "/vpn-shield/flagged", "/vpn-shield/install", "/vpn-shield/settings",
  "/free-site-scan", "/site-scan/report/*", "/reputation", "/reputation/report/:token", "/master-class", "/master-class-landing", "/google-ads", "/ads-manager",
  "/google-ads-landing", "/permits-landing", "/google-ads-guide/:section", "/lsa-leads", "/lsa-account-manager", "/google-ads/traffic", "/google-ads/signals", "/google-ads/tools", "/google-ads/settings", "/google-ads/script", "/ads-manager/accounts", "/ads-manager/invitations", "/ads-manager/previews", "/ads-manager/queue", "/ads-manager/audit", "/ads-manager/landing-door", "/lsa-account-manager/accounts", "/lsa-account-manager/invitations", "/lsa-account-manager/audit",
  "/press-releases", "/admin/press", "/my-reputation",
  "/ip-tracker", "/crm-app", "/admin", "/admin/feature-pages", "/admin/access", "/admin/code-api", "/admin/issues", "/admin/proposals", "/admin/proposals/:id", "/admin/reputation", "/admin/reputation/:id", "/admin/backlinks", "/admin/partnerships", "/admin/directories", "/admin/youtube", "/admin/sales-agents", "/admin/sales-agents/leads", "/admin/sales-agents/leads/:id", "/admin/sales-agents/call-log", "/admin/tickets", "/admin/tickets/:id", "/admin/referrals",
  "/vpn-shield", "/individual-pricing", "/google-reviews", "/yelp", "/google-reviews/reviews", "/google-reviews/profiles", "/google-reviews/settings", "/call-assistant/calls", "/call-assistant/intro", "/call-assistant/numbers", "/call-assistant/studio", "/call-assistant/simulator", "/settings", "/settings/billing", "/settings/api", "/account/delete",
  "/compliance/research/orders/:id", "/developers", "/crm-terms", "/crm-privacy", "/data-deletion", "/invite/:code", "/report-issue",
  // Pages a contractor's own customer opens from a link.
  "/review/:token", "/review/:token/unsubscribe", "/contract/sign/:token", "/e/:token", "/i/:token", "/co/:token",
  "/lead-form/:token", "/portal/:token",
  // A proposal a platform admin sent (server/proposals).
  "/proposal/:token",
  // JobCam share pages (gallery / timeline links; the portal host serves them, the main site must not 404 one).
  "/jc/:token",
  // The CRM's paths (the portal's own host serves them; the main site hands them over).
  "/crm", "/crm/*",
  // Google Ads landing doors (server/ads-landing.ts).
  "/googleads-features", "/googleads-crm", "/googleads-pricing",
  // The CRM's paid-ad landing page (client/src/pages/get-started.tsx).
  "/get-started",
];

function matches(pattern: string, path: string): boolean {
  if (pattern.endsWith("/*")) {
    const base = pattern.slice(0, -2);
    return path.startsWith(`${base}/`) && path.length > base.length + 1;
  }
  const want = pattern.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return false;
  return want.every((seg, i) => (seg.startsWith(":") ? got[i].length > 0 : seg === got[i]));
}

/**
 * /features/<slug> and /done-for-you/<slug>: every page in the catalogues, written or not (a page still being
 * written renders too), and an external page's old slug (/features/call-assistant replaces itself with its page).
 */
const CATALOGUE_PATHS: ReadonlySet<string> = new Set([
  ...FEATURE_PAGES.map(featurePagePath),
  ...EXTERNAL_FEATURE_PAGES.map((e) => `${FEATURES_PATH}${e.path}`),
  ...DFY_PAGES.map(dfyPagePath),
]);

/** Does the app (or a prerendered marketing page) answer this canonical path? */
export function isKnownPath(path: string): boolean {
  return MARKETING_ROUTES.includes(path) || CATALOGUE_PATHS.has(path) || APP_ROUTE_PATTERNS.some((p) => matches(p, path));
}

/**
 * A marketing page asked for in the wrong case ("/FEATURES/GBP" → "/features/gbp"), or null.
 * Only marketing pages: a link's token (/review/<token>) is case-sensitive.
 */
export function marketingRouteForCase(path: string): string | null {
  if (MARKETING_ROUTES.includes(path)) return null;
  const lower = path.toLowerCase();
  return MARKETING_ROUTES.find((r) => r === lower) ?? null;
}
