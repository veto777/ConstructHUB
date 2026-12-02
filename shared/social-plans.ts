/**
 * ConstructHUB Social — the price book for the social media suite as a SEPARATE product
 * (docs/social-product/README.md). It is sold on its own host (social.<domain>) to any business,
 * on its own Stripe subscription, apart from the platform plan, the CRM and the Call Assistant.
 *
 * This file is the ONE place the plan numbers live: prices, brands, connected accounts, the trial.
 * The checkout (server/social/billing.ts), the entitlements (server/entitlements.ts), the account
 * cap (server/social/account-cap.ts), the pricing page and the landing page all read it; nothing
 * types a number twice. To change a price or a limit, change it here.
 *
 * Owner, 2026-11-14: Starter $19, Pro $79, Agency $449 a month. Free trial on every plan: 14 days since 2026-12-02 (owner; was 7).
 * Plan keys never change.
 *
 * Existing ConstructHUB customers are not touched: a platform plan that includes social publishing
 * (Pro and up) or the `social` à la carte item keeps its access with no connected-account cap.
 *
 * Money is in cents.
 */
import { UNLIMITED, type CountLimitKey, type ModuleKey, type PlanLimits, type PlanModules } from "./plans";

export const SOCIAL_PRODUCT_NAME = "ConstructHUB Social";

export type SocialPlanKey = "starter" | "pro" | "agency";
export const SOCIAL_PLAN_KEYS: readonly SocialPlanKey[] = ["starter", "pro", "agency"];

/** Free trial on every plan, in days — one per account. 0 switches the trial off. */
export const SOCIAL_TRIAL_DAYS = 14;

/** Billing is monthly. */
export type SocialBillingInterval = "month";

export type SocialPlanLimits = {
  /** Brands (a brand is one business with its own accounts, calendar and inbox). -1 = unlimited. */
  brands: number;
  /** Social accounts connected across every brand. -1 = unlimited. */
  connectedAccounts: number;
  /** Scheduled posts a month. -1 = unlimited. */
  scheduledPosts: number;
  /** Team members who can sign in to the workspace. -1 = unlimited. */
  teamSeats: number;
  /** Public API units a month (0 = no API). -1 = unlimited. */
  apiUnitsPerMonth: number;
};

export type SocialPlanFeatures = {
  /** Writing help and auto mode: posts drafted from what the brand says about itself, on a schedule. */
  writing: boolean;
  /** Posting to many brands at once. */
  bulk: boolean;
  /** The weekly posting schedule and its queue (Calendar → Posting schedule, "Add to queue" under New post). */
  queue: boolean;
  /** Team members and client workspaces. */
  team: boolean;
  /** Public API (keys in Settings; posts can be read and created through it). */
  api: boolean;
  /** Outbound webhooks (server/social/webhooks.ts). They ride on the API allowance, which only Agency has. */
  webhooks: boolean;
};

export type SocialPlan = {
  key: SocialPlanKey;
  name: string;
  /** One sentence under the name. */
  tagline: string;
  monthlyCents: number;
  limits: SocialPlanLimits;
  features: SocialPlanFeatures;
  /** The plan the pricing page marks as the usual choice. */
  highlighted?: boolean;
};

// ── The price book ───────────────────────────────────────────────────────────
export const SOCIAL_PLANS: Record<SocialPlanKey, SocialPlan> = {
  starter: {
    key: "starter",
    name: "Starter",
    tagline: "One brand, every network.",
    monthlyCents: 1900,
    limits: { brands: 1, connectedAccounts: 25, scheduledPosts: UNLIMITED, teamSeats: 1, apiUnitsPerMonth: 0 },
    features: { writing: false, bulk: false, queue: false, team: false, api: false, webhooks: false },
  },
  pro: {
    key: "pro",
    name: "Pro",
    tagline: "Several brands, with writing help and auto mode.",
    monthlyCents: 7900,
    limits: { brands: 5, connectedAccounts: 100, scheduledPosts: UNLIMITED, teamSeats: 1, apiUnitsPerMonth: 0 },
    features: { writing: true, bulk: true, queue: true, team: false, api: false, webhooks: false },
    highlighted: true,
  },
  agency: {
    key: "agency",
    name: "Agency",
    tagline: "For marketing agencies: every client in one place.",
    monthlyCents: 44900,
    limits: { brands: UNLIMITED, connectedAccounts: UNLIMITED, scheduledPosts: UNLIMITED, teamSeats: UNLIMITED, apiUnitsPerMonth: 250_000 },
    features: { writing: true, bulk: true, queue: true, team: true, api: true, webhooks: true },
  },
};

/**
 * "Write it for me" in the composer has its OWN daily allowance per brand on a social plan
 * (server/social/ai-budget.ts), apart from the shared daily budget auto mode counts (default 3).
 * Starter's plan has no writing help (features.writing stays false, so the composer never opens it there); its
 * number is the floor everyone has today, so nothing would change for a Starter account if that ever changed.
 */
export const SOCIAL_WRITING_HELP_DAILY: Record<SocialPlanKey, number> = { starter: 3, pro: 50, agency: 200 };

export const isSocialPlanKey = (value: unknown): value is SocialPlanKey =>
  typeof value === "string" && (SOCIAL_PLAN_KEYS as readonly string[]).includes(value);

export const socialPlanPriceCents = (plan: SocialPlanKey): number => SOCIAL_PLANS[plan].monthlyCents;

/** "$19" / "$449" — whole dollars, the way the pages print a monthly price. */
export const socialPriceLabel = (plan: SocialPlanKey): string => {
  const cents = SOCIAL_PLANS[plan].monthlyCents;
  return `$${cents % 100 === 0 ? (cents / 100).toLocaleString("en-US") : (cents / 100).toFixed(2)}`;
};

/** "1 brand" / "5 brands" / "Unlimited brands". */
export const socialCountLabel = (n: number, one: string, many = `${one}s`): string =>
  n === UNLIMITED ? `Unlimited ${many}` : `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** The cheapest plan with a feature, for "this needs the X plan" messages. */
export const socialPlanForFeature = (feature: keyof SocialPlanFeatures): SocialPlanKey =>
  SOCIAL_PLAN_KEYS.find((k) => SOCIAL_PLANS[k].features[feature]) ?? "agency";

/** The next plan up with more room for a limit, or null on the top plan. */
export function nextSocialPlanFor(plan: SocialPlanKey, limit: keyof SocialPlanLimits): SocialPlanKey | null {
  const own = SOCIAL_PLANS[plan].limits[limit];
  if (own === UNLIMITED) return null;
  return SOCIAL_PLAN_KEYS.slice(SOCIAL_PLAN_KEYS.indexOf(plan) + 1)
    .find((k) => SOCIAL_PLANS[k].limits[limit] === UNLIMITED || SOCIAL_PLANS[k].limits[limit] > own) ?? null;
}

/** The platform modules a social plan switches on (shared/plans.ts PlanModules). */
export function socialPlanModules(plan: SocialPlanKey): ModuleKey[] {
  const f = SOCIAL_PLANS[plan].features;
  return ["socialPublishing", ...(f.writing ? ["autoPosts" as const] : []), ...(f.team ? ["agencyWorkspace" as const] : [])];
}

/** The cheapest social plan that switches a platform module on (for "this needs the X plan" on the social host), or null when none does. */
export const socialPlanForModule = (module: ModuleKey): SocialPlanKey | null =>
  SOCIAL_PLAN_KEYS.find((k) => socialPlanModules(k).includes(module)) ?? null;

/** The platform allowances a social plan raises: brands are business locations; Agency adds workspaces, seats and API units. */
export function socialPlanLimitFloors(plan: SocialPlanKey): Partial<Record<CountLimitKey, number>> {
  const { limits, features } = SOCIAL_PLANS[plan];
  return {
    locations: limits.brands,
    ...(features.team ? { clientWorkspaces: UNLIMITED, agencySeats: limits.teamSeats } : {}),
    ...(features.api ? { apiUnitsPerMonth: limits.apiUnitsPerMonth } : {}),
  };
}

/**
 * The allowances and modules an account has once its social plan is laid over `base` (a platform plan's
 * allowances, à la carte items, or the stand-alone base without either). Each limit is raised to AT LEAST
 * the plan's number — never added on top, never lowered; unlimited stays unlimited; a module never turns off.
 * Pure.
 */
export function applySocialPlanGrants(base: PlanLimits, modules: PlanModules, plan: SocialPlanKey): { limits: PlanLimits; modules: PlanModules } {
  const limits: PlanLimits = { ...base };
  const out: PlanModules = { ...modules };
  for (const m of socialPlanModules(plan)) out[m] = true;
  for (const [key, floor] of Object.entries(socialPlanLimitFloors(plan)) as [CountLimitKey, number][]) {
    if (limits[key] === UNLIMITED) continue;
    limits[key] = floor === UNLIMITED ? UNLIMITED : Math.max(limits[key], floor);
  }
  return { limits, modules: out };
}

/** One row of the plan comparison table: a label and what each plan gets (text, or yes/no). */
export type SocialComparisonRow = { label: string; values: Record<SocialPlanKey, string | boolean> };

const perPlan = (fn: (p: SocialPlan) => string | boolean): Record<SocialPlanKey, string | boolean> =>
  Object.fromEntries(SOCIAL_PLAN_KEYS.map((k) => [k, fn(SOCIAL_PLANS[k])])) as Record<SocialPlanKey, string | boolean>;

/** The comparison table, derived from the price book so the page can never disagree with the limits. */
export const SOCIAL_COMPARISON: readonly SocialComparisonRow[] = [
  { label: "Brands", values: perPlan((p) => (p.limits.brands === UNLIMITED ? "Unlimited" : String(p.limits.brands))) },
  { label: "Connected social accounts", values: perPlan((p) => (p.limits.connectedAccounts === UNLIMITED ? "Unlimited" : `Up to ${p.limits.connectedAccounts}`)) },
  { label: "Scheduled posts", values: perPlan((p) => (p.limits.scheduledPosts === UNLIMITED ? "Unlimited" : `${p.limits.scheduledPosts} a month`)) },
  { label: "Every supported network", values: perPlan(() => true) },
  { label: "Calendar", values: perPlan(() => true) },
  { label: "Inbox for comments", values: perPlan(() => true) },
  { label: "Analytics", values: perPlan(() => true) },
  { label: "Log of every post", values: perPlan(() => true) },
  { label: "Writing help and auto mode", values: perPlan((p) => p.features.writing) },
  { label: "Post to many brands at once", values: perPlan((p) => p.features.bulk) },
  { label: "Posting schedule and queue", values: perPlan((p) => p.features.queue) },
  { label: "Team members", values: perPlan((p) => (p.features.team ? (p.limits.teamSeats === UNLIMITED ? "Unlimited" : String(p.limits.teamSeats)) : false)) },
  { label: "Client workspaces", values: perPlan((p) => p.features.team) },
  { label: "API", values: perPlan((p) => p.features.api) },
  { label: "Webhooks", values: perPlan((p) => p.features.webhooks) },
];

/** The short list under each plan card. */
export function socialPlanBullets(plan: SocialPlanKey): string[] {
  const p = SOCIAL_PLANS[plan];
  const base = [
    socialCountLabel(p.limits.brands, "brand"),
    p.limits.connectedAccounts === UNLIMITED ? "Unlimited connected accounts" : `Up to ${p.limits.connectedAccounts} connected accounts`,
    "Unlimited scheduled posts",
  ];
  if (plan === "starter") return [...base, "Every supported network", "Calendar, inbox, analytics and logs"];
  if (plan === "pro") return [...base, "Everything in Starter", "Writing help and auto mode", "Post to many brands at once", "Posting schedule and queue"];
  return [...base, "Everything in Pro", "Team members and client workspaces", "API", "Webhooks"];
}
