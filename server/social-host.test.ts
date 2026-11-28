/**
 * ConstructHUB Social's host (social.<domain>, server/site-context.ts): which hosts are it, where its links point,
 * where Stripe sends a buyer back to, and what its robots.txt and sitemap say (server/static.ts). Pure — no
 * server, no database.
 */
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  PRIMARY_DOMAIN, SOCIAL_HOST, SOCIAL_HOSTS, SOCIAL_PREFIX, OAUTH_HOSTS,
  appReturnBaseUrl, isKnownHost, isPortalHost, isClientHost, isSocialHost, oauthBaseUrl, socialBaseUrl,
} from "./site-context";
import { buildSocialSitemap, socialRobotsTxt, SOCIAL_BASE, PUBLIC_ROUTES } from "./static";
import { withSocialSeoHead, socialJsonLd } from "./seo-html";
import { classifyRequest } from "./bot-firewall";
import { SOCIAL_SITE_ORIGIN, SOCIAL_PUBLIC_ROUTES, SOCIAL_ROUTE_META, SOCIAL_NETWORKS, SOCIAL_FAQ, isSocialSitePath } from "@shared/social-site";
import { SOCIAL_PLANS } from "@shared/social-plans";

const req = (host: string, extra: Record<string, string> = {}) => ({ headers: { host, ...extra } });
const TOUCHED = ["NODE_ENV", "REPLIT_DEPLOYMENT", "SOCIAL_URL", "APP_URL", "PORTAL_URL"] as const;
const saved = Object.fromEntries(TOUCHED.map((k) => [k, process.env[k]]));
const setEnv = (patch: Record<string, string | undefined>) => { for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
afterEach(() => setEnv(saved));
const prod = { NODE_ENV: "production", REPLIT_DEPLOYMENT: undefined, SOCIAL_URL: undefined, APP_URL: undefined, PORTAL_URL: undefined };

describe("the social host", () => {
  it("is social.<domain> for every domain we answer for, and nothing else", () => {
    expect(SOCIAL_PREFIX).toBe("social");
    expect(SOCIAL_HOST).toBe(`social.${PRIMARY_DOMAIN}`);
    expect(SOCIAL_HOSTS).toContain(SOCIAL_HOST);
    expect(isSocialHost(SOCIAL_HOST)).toBe(true);
    expect(isSocialHost(`SOCIAL.${PRIMARY_DOMAIN}:443`)).toBe(true);
    expect(isSocialHost(PRIMARY_DOMAIN)).toBe(false);
    expect(isSocialHost(`portal.${PRIMARY_DOMAIN}`)).toBe(false);
    expect(isSocialHost(`social.${PRIMARY_DOMAIN}.evil.example`)).toBe(false);
    expect(isSocialHost(`evil-social.${PRIMARY_DOMAIN}`)).toBe(false);
    expect(isSocialHost("")).toBe(false);
  });

  it("is read from the request too, honouring the tunnel's forwarded host", () => {
    expect(isSocialHost(req(SOCIAL_HOST))).toBe(true);
    expect(isSocialHost(req("127.0.0.1:8110", { "x-forwarded-host": SOCIAL_HOST }))).toBe(true);
    expect(isSocialHost(req(PRIMARY_DOMAIN))).toBe(false);
    expect(isSocialHost(undefined)).toBe(false);
  });

  it("is a known host, apart from the CRM portal and the client portal", () => {
    expect(isKnownHost(SOCIAL_HOST)).toBe(true);
    expect(isPortalHost(SOCIAL_HOST)).toBe(false);
    expect(isClientHost(SOCIAL_HOST)).toBe(false);
  });

  it("links point at the social host the request is on, never at an unrecognised host", () => {
    setEnv(prod);
    expect(socialBaseUrl(req(SOCIAL_HOST))).toBe(`https://${SOCIAL_HOST}`);
    expect(socialBaseUrl(req(PRIMARY_DOMAIN))).toBe(`https://${SOCIAL_HOST}`);
    expect(socialBaseUrl(req("evil.example.com"))).toBe(`https://${SOCIAL_HOST}`);
    setEnv({ SOCIAL_URL: "https://social.example.test/" });
    expect(socialBaseUrl(req(PRIMARY_DOMAIN))).toBe("https://social.example.test");
    // On the social host itself the host wins over the env.
    expect(socialBaseUrl(req(SOCIAL_HOST))).toBe(`https://${SOCIAL_HOST}`);
  });

  it("Stripe sends a buyer back to the social host they bought on", () => {
    setEnv(prod);
    expect(appReturnBaseUrl(req(SOCIAL_HOST))).toBe(`https://${SOCIAL_HOST}`);
    expect(appReturnBaseUrl(req(`portal.${PRIMARY_DOMAIN}`))).toBe(`https://${PRIMARY_DOMAIN}`);
  });

  it("signs in with Google on its own host (its callback must be registered in Google Cloud)", () => {
    setEnv(prod);
    if (!process.env.OAUTH_HOSTS) expect(OAUTH_HOSTS).toContain(SOCIAL_HOST);
    if (OAUTH_HOSTS.includes(SOCIAL_HOST)) expect(oauthBaseUrl(req(SOCIAL_HOST))).toBe(`https://${SOCIAL_HOST}`);
    expect(oauthBaseUrl(req("evil.example.com"))).toBe(`https://${PRIMARY_DOMAIN}`);
  });
});

describe("the social site's SEO plumbing", () => {
  it("has its own sitemap and robots.txt on its own origin", () => {
    expect(SOCIAL_BASE).toBe(`https://${SOCIAL_HOST}`);
    // The main site's link to the product (shared/social-site.ts) is the same address.
    if (!process.env.SOCIAL_PREFIX && !process.env.PRIMARY_DOMAIN && !process.env.SITE_DOMAINS) expect(SOCIAL_SITE_ORIGIN).toBe(SOCIAL_BASE);
    const sitemap = buildSocialSitemap("2026-11-14");
    for (const r of SOCIAL_PUBLIC_ROUTES) expect(sitemap).toContain(`<loc>${SOCIAL_BASE}${r}</loc><lastmod>2026-11-14</lastmod>`);
    expect(sitemap).not.toContain(`https://${PRIMARY_DOMAIN}/`);
  });

  it("robots.txt says what the bot firewall does: every crawler while BOT_PAGES_OPEN=1, otherwise Google only", () => {
    const open = socialRobotsTxt(true);
    expect(open).toContain("User-agent: *\nAllow: /\nDisallow: /api/\n");
    expect(open).not.toContain("Disallow: /\n");
    const closed = socialRobotsTxt(false);
    expect(closed).toMatch(/User-agent: Googlebot\n(User-agent: [\w-]+\n)*Allow: \/\nDisallow: \/api\/\n/);
    expect(closed).toMatch(/User-agent: AdsBot-Google\nUser-agent: AdsBot-Google-Mobile\nAllow: \/\nDisallow: \/api\/\n/);
    expect(closed).toContain("\nUser-agent: *\nDisallow: /\n");
    expect(closed).not.toContain("User-agent: *\nAllow");
    for (const robots of [open, closed]) {
      for (const p of ["/api/", "/social-media", "/settings", "/welcome", "/plans", "/brands", "/agency"]) expect(robots).toContain(`Disallow: ${p}\n`);
      expect(robots).toContain(`Sitemap: ${SOCIAL_BASE}/sitemap.xml`);
    }
    // The default follows the environment, and agrees with the firewall's verdict for a crawler that is not Google's.
    const savedFlag = process.env.BOT_PAGES_OPEN;
    try {
      const bing = "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)";
      process.env.BOT_PAGES_OPEN = "1";
      expect(socialRobotsTxt()).toBe(open);
      expect(classifyRequest("/pricing", bing, { pagesOpen: true })).not.toBe("bot");
      delete process.env.BOT_PAGES_OPEN;
      expect(socialRobotsTxt()).toBe(closed);
      expect(classifyRequest("/pricing", bing, { pagesOpen: false })).toBe("bot");
      expect(classifyRequest("/pricing", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", { pagesOpen: false })).toBe("google");
    } finally { if (savedFlag === undefined) delete process.env.BOT_PAGES_OPEN; else process.env.BOT_PAGES_OPEN = savedFlag; }
  });

  it("every public page has a title and description, and names the social host as its canonical", () => {
    const shell = `<html><head><title>ConstructHUB</title><meta name="description" content="x" /></head><body><div id="root"></div></body></html>`;
    for (const r of SOCIAL_PUBLIC_ROUTES) {
      expect(SOCIAL_ROUTE_META[r]?.title, r).toBeTruthy();
      expect(SOCIAL_ROUTE_META[r]?.noindex, r).toBeUndefined();
      const html = withSocialSeoHead(shell, r, SOCIAL_BASE);
      expect(html).toContain(`<link rel="canonical" href="${SOCIAL_BASE}${r}" />`);
      expect(html).toContain(`<title>${SOCIAL_ROUTE_META[r].title.replace(/&/g, "&amp;")}</title>`);
      expect(html).not.toContain(`name="robots"`);
      expect(html).toContain("application/ld+json");
    }
    // The sign-in page and the app are not indexed.
    expect(withSocialSeoHead(shell, "/auth", SOCIAL_BASE)).toContain(`<meta name="robots" content="noindex" />`);
    expect(withSocialSeoHead(shell, "/social-media/accounts", SOCIAL_BASE)).toContain(`<meta name="robots" content="noindex" />`);
    expect(socialJsonLd("/settings", SOCIAL_BASE)).toEqual([]);
  });

  it("the structured data carries the three plans at the price book's prices", () => {
    const [app] = socialJsonLd("/", SOCIAL_BASE) as any[];
    expect(app.offers.map((o: any) => o.price)).toEqual(["19.00", "79.00", "449.00"]);
    expect(app.offers.map((o: any) => o.price)).toEqual(Object.values(SOCIAL_PLANS).map((p) => (p.monthlyCents / 100).toFixed(2)));
  });

  it("answers only its own paths; the main site's lists are untouched", () => {
    for (const p of ["/", "/pricing", "/auth", "/plans", "/welcome", "/settings", "/brands", "/social-media", "/social-media/accounts"]) expect(isSocialSitePath(p), p).toBe(true);
    for (const p of ["/locations", "/crm", "/features/social", "/privacy", "/social-mediax", "/google-ads"]) expect(isSocialSitePath(p), p).toBe(false);
    expect(PUBLIC_ROUTES).toContain("/pricing");
    expect(PUBLIC_ROUTES).not.toContain("/plans");
  });

  it("names no other company, and only networks the code connects", () => {
    const copy = JSON.stringify([SOCIAL_ROUTE_META, SOCIAL_FAQ]);
    for (const name of ["Blotato", "Hootsuite", "Buffer", "Later", "Sprout"]) expect(copy).not.toContain(name);
    expect(SOCIAL_NETWORKS).toEqual(expect.arrayContaining(["Facebook", "Instagram", "Threads", "TikTok", "X", "LinkedIn", "YouTube", "Pinterest", "Bluesky", "Mastodon", "Tumblr", "Reddit"]));
  });
  it("promises the free trial to new accounts only (one trial per account, server/social/billing.ts)", () => {
    const trialFaq = SOCIAL_FAQ.find((f) => f.q.includes("free trial"))!;
    expect(trialFaq.a).toMatch(/new accounts/);
    expect(trialFaq.a).toMatch(/one trial/);
    for (const path of ["/", "/pricing"] as const) expect(SOCIAL_ROUTE_META[path].description, path).toMatch(/New accounts get \d+ days free/);
    // The pages' own sentences: none says a plan is free for N days without saying for whom.
    for (const file of ["client/src/social-site/landing.tsx", "client/src/social-site/pricing.tsx", "shared/social-site.ts"]) {
      const src = readFileSync(resolve(process.cwd(), file), "utf8");
      expect(src, file).not.toMatch(/free for \$\{SOCIAL_TRIAL_DAYS\}/i);
      expect(src, file).toMatch(/new accounts? gets?/i);
    }
  });
});
