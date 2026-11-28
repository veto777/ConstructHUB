/**
 * ConstructHUB Social's own site (social.<domain>): its public pages, their titles and descriptions, the paths
 * its app answers, and the networks it names. The server (server/static.ts, server/seo-html.ts), the prerender
 * (script/prerender.ts) and the client (client/src/social-site/) all read this file, so the sitemap, the page
 * heads and the pages themselves cannot disagree. The main site's lists (shared/seo.ts MARKETING_ROUTES,
 * shared/route-meta.ts) are separate and unchanged: these pages do not exist there.
 */
import { SOCIAL_PLANS, SOCIAL_PLAN_KEYS, SOCIAL_PRODUCT_NAME, SOCIAL_TRIAL_DAYS, socialPriceLabel } from "./social-plans";
import type { RouteMeta } from "./route-meta";

export const SOCIAL_SITE_NAME = SOCIAL_PRODUCT_NAME;
/** The product's public address, for links from the main site (the server derives its own from SOCIAL_PREFIX + the primary domain). */
export const SOCIAL_SITE_ORIGIN = "https://social.constructhub.us";

/**
 * The networks the site names. Only what the code connects today (server/social/native.ts nativeNetworks).
 * A network joins this list when its connection ships.
 */
export const SOCIAL_NETWORKS: readonly string[] = [
  "Facebook", "Instagram", "Threads", "TikTok", "X", "LinkedIn", "YouTube", "Pinterest", "Bluesky", "Mastodon", "Tumblr", "Reddit",
];

/** "Facebook, Instagram, … and Reddit". */
export const socialNetworkList = (): string =>
  `${SOCIAL_NETWORKS.slice(0, -1).join(", ")} and ${SOCIAL_NETWORKS[SOCIAL_NETWORKS.length - 1]}`;

/** Public, indexable pages of the social host — prerendered at build and listed in its sitemap. */
export const SOCIAL_PUBLIC_ROUTES: readonly string[] = ["/", "/pricing"];

const fromPrice = socialPriceLabel(SOCIAL_PLAN_KEYS[0]);
// One trial per account, ever (server/social/billing.ts): every public line about it says "new accounts".
const trial = SOCIAL_TRIAL_DAYS > 0 ? ` New accounts get ${SOCIAL_TRIAL_DAYS} days free.` : "";

export const SOCIAL_ROUTE_META: Readonly<Record<string, RouteMeta>> = {
  "/": {
    title: `${SOCIAL_SITE_NAME} — schedule and publish to every social network from one place`,
    description: `Write a post once and publish it to ${socialNetworkList()}. A calendar, an inbox for comments, analytics and a log of every post. From ${fromPrice} a month.${trial}`,
  },
  "/pricing": {
    title: `Pricing — ${SOCIAL_SITE_NAME}`,
    description: `${SOCIAL_PLAN_KEYS.map((k) => `${SOCIAL_PLANS[k].name} ${socialPriceLabel(k)}`).join(", ")} a month. Every plan posts to every supported network with unlimited scheduled posts.${trial}`,
  },
  "/auth": { title: `Sign in — ${SOCIAL_SITE_NAME}`, description: `Sign in to ${SOCIAL_SITE_NAME} or create an account.`, noindex: true },
};

/** The page's title and description on the social host; app pages share one noindex entry. */
export function socialPageMetaFor(path: string): RouteMeta {
  return SOCIAL_ROUTE_META[path] ?? { title: SOCIAL_SITE_NAME, description: SOCIAL_ROUTE_META["/"].description, noindex: true };
}

/** The app's own pages on the social host (signed in). Everything else is sent to the same path on the main site. */
export const SOCIAL_APP_PATHS: readonly string[] = ["/plans", "/welcome", "/settings", "/brands", "/agency"];

/** Does the social host answer this path itself (a public page, the sign-in page, its app)? */
export function isSocialSitePath(path: string): boolean {
  return path in SOCIAL_ROUTE_META || SOCIAL_APP_PATHS.includes(path) || path === "/social-media" || path.startsWith("/social-media/");
}

/** The questions on the landing and pricing pages (and their FAQ structured data). Plain answers, numbers from the price book. */
export const SOCIAL_FAQ: readonly { q: string; a: string }[] = [
  {
    q: "Which networks can I post to?",
    a: `${socialNetworkList()}. Every plan includes all of them.`,
  },
  {
    q: "Is it only for contractors?",
    a: "No. Any business can use it: a shop, a restaurant, a clinic, a creator, a marketing agency.",
  },
  {
    q: "What is a brand?",
    a: `A brand is one business with its own connected accounts, calendar, inbox and posts. ${SOCIAL_PLANS.starter.name} covers one brand, ${SOCIAL_PLANS.pro.name} covers ${SOCIAL_PLANS.pro.limits.brands}, and ${SOCIAL_PLANS.agency.name} has no limit.`,
  },
  {
    q: "How does the free trial work?",
    a: SOCIAL_TRIAL_DAYS > 0
      ? `The trial is for new accounts. Pick a plan and enter a card. You are not charged for ${SOCIAL_TRIAL_DAYS} days. Cancel before then in Settings and you pay nothing. Each account gets one trial: if you had a plan before and come back, you are charged when you choose a plan.`
      : "There is no free trial right now. You can cancel any time in Settings.",
  },
  {
    q: "Is there a limit on posts?",
    a: "No. Every plan includes unlimited scheduled posts. Each network still applies its own daily limits to an account.",
  },
  {
    q: "What does the writing help do?",
    a: `On ${SOCIAL_PLANS.pro.name} and ${SOCIAL_PLANS.agency.name}, it drafts posts from what you tell it about your business and from examples of how you write. In auto mode it drafts on the schedule you set. You can approve every draft before it goes out, or let it post on its own.`,
  },
  {
    q: "Can I change or cancel my plan?",
    a: "Yes. Change plans or cancel any time in Settings. A cancelled plan stays on until the end of the period you paid for.",
  },
  {
    q: "Do you post without asking me?",
    a: "No. Nothing is published unless you post it, schedule it, or turn on auto mode yourself. You can disconnect an account at any time.",
  },
];
