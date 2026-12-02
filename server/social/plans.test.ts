/**
 * ConstructHUB Social's plans (shared/social-plans.ts) as the entitlements read them (server/entitlements.ts):
 * what each plan switches on, the brands allowance that lets a social-only account create its brands, the cap on
 * connected accounts, and that existing ConstructHUB customers and platform admins keep exactly what they had.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ row: undefined as any, rows: [] as any[], accounts: 0 }));
vi.mock("../db", () => ({
  pool: {
    query: vi.fn(async (text: string) => {
      if (/WHERE u\.id = ANY/.test(text)) return { rows: mocks.rows };
      if (/FROM users u/.test(text)) return { rows: mocks.row ? [mocks.row] : [] };
      if (/to_regclass\('social_native_accounts'\)/.test(text)) return { rows: [{ t: "social_native_accounts" }] };
      if (/FROM social_native_accounts WHERE tenant LIKE/.test(text)) return { rows: [{ n: mocks.accounts }] };
      if (/FROM social_native_accounts WHERE tenant=\$1 AND external_id = ANY/.test(text)) return { rows: [{ n: 2 }] };
      return { rows: [] };
    }),
  },
  db: {},
}));
import { getEntitlements, usersWithModule, sendLocationLimit, ownsAllowances, requirePlan } from "../entitlements";
import { PLANS, UNLIMITED, fitsLimit } from "@shared/plans";
import { STANDALONE_BASE_LIMITS } from "@shared/alacarte";
import {
  SOCIAL_PLANS, SOCIAL_PLAN_KEYS, SOCIAL_TRIAL_DAYS, SOCIAL_COMPARISON, applySocialPlanGrants, socialPlanModules, socialPriceLabel,
  socialPlanBullets, nextSocialPlanFor, isSocialPlanKey,
} from "@shared/social-plans";
import { socialSubscriptionStateOf, SOCIAL_JOIN_COLUMN } from "./subscription-store";
import { accountCapMessage, accountsFit, assertAccountRoom } from "./account-cap";
import { SocialError } from "./client";
import { NO_PLAN_MODULES } from "@shared/plans";

const res = () => { const r: any = { status: vi.fn(() => r), json: vi.fn(() => r) }; return r; };
const account = (extra: Record<string, unknown> = {}) =>
  ({ email: "owner@example.invalid", plan: null, status: null, stripe_subscription_id: null, current_period_end: null, alacarte_items: [], ...extra });
const social = (plan: string, status = "active") => ({ social_subscription: { plan, status } });

beforeEach(() => { mocks.row = undefined; mocks.rows = []; mocks.accounts = 0; });

describe("the price book", () => {
  it("Starter $19, Pro $79, Agency $449 a month, with a 14-day trial", () => {
    expect(SOCIAL_PLAN_KEYS).toEqual(["starter", "pro", "agency"]);
    expect(SOCIAL_PLAN_KEYS.map((k) => SOCIAL_PLANS[k].monthlyCents)).toEqual([1900, 7900, 44900]);
    expect(SOCIAL_PLAN_KEYS.map(socialPriceLabel)).toEqual(["$19", "$79", "$449"]);
    expect(SOCIAL_TRIAL_DAYS).toBe(14);
    expect(isSocialPlanKey("pro")).toBe(true);
    expect(isSocialPlanKey("growth")).toBe(false);
  });

  it("limits: 1 / 5 / unlimited brands, 25 / 100 / unlimited accounts, unlimited posts on every plan", () => {
    expect(SOCIAL_PLAN_KEYS.map((k) => SOCIAL_PLANS[k].limits.brands)).toEqual([1, 5, UNLIMITED]);
    expect(SOCIAL_PLAN_KEYS.map((k) => SOCIAL_PLANS[k].limits.connectedAccounts)).toEqual([25, 100, UNLIMITED]);
    for (const k of SOCIAL_PLAN_KEYS) expect(SOCIAL_PLANS[k].limits.scheduledPosts).toBe(UNLIMITED);
    expect(SOCIAL_PLANS.starter.features).toEqual({ writing: false, bulk: false, queue: false, team: false, api: false, webhooks: false });
    expect(SOCIAL_PLANS.pro.features).toEqual({ writing: true, bulk: true, queue: true, team: false, api: false, webhooks: false });
    expect(SOCIAL_PLANS.agency.features).toEqual({ writing: true, bulk: true, queue: true, team: true, api: true, webhooks: true });
    expect(nextSocialPlanFor("starter", "brands")).toBe("pro");
    expect(nextSocialPlanFor("pro", "connectedAccounts")).toBe("agency");
    expect(nextSocialPlanFor("agency", "brands")).toBeNull();
  });

  it("the comparison table and the plan cards are derived from it, and name no other company", () => {
    const row = (label: string) => SOCIAL_COMPARISON.find((r) => r.label === label)!.values;
    expect(row("Brands")).toEqual({ starter: "1", pro: "5", agency: "Unlimited" });
    expect(row("Connected social accounts")).toEqual({ starter: "Up to 25", pro: "Up to 100", agency: "Unlimited" });
    expect(row("Writing help and auto mode")).toEqual({ starter: false, pro: true, agency: true });
    expect(row("API")).toEqual({ starter: false, pro: false, agency: true });
    // Built and named: the posting schedule and its queue on Pro and Agency, webhooks on Agency.
    expect(row("Posting schedule and queue")).toEqual({ starter: false, pro: true, agency: true });
    expect(row("Webhooks")).toEqual({ starter: false, pro: false, agency: true });
    expect(socialPlanBullets("pro")).toContain("Posting schedule and queue");
    expect(socialPlanBullets("agency")).toContain("Webhooks");
    expect(socialPlanBullets("starter")[0]).toBe("1 brand");
    expect(socialPlanBullets("agency")[0]).toBe("Unlimited brands");
    const copy = JSON.stringify([SOCIAL_PLANS, SOCIAL_COMPARISON, SOCIAL_PLAN_KEYS.map(socialPlanBullets)]);
    for (const name of ["Blotato", "Hootsuite", "Buffer", "Sprout", "AI-generated", "AI-powered"]) expect(copy).not.toContain(name);
  });
});

describe("what a social plan grants", () => {
  it("every plan switches social publishing on; Pro and Agency add AI posts on a schedule; Agency adds the workspace", () => {
    expect(socialPlanModules("starter")).toEqual(["socialPublishing"]);
    expect(socialPlanModules("pro")).toEqual(["socialPublishing", "autoPosts"]);
    expect(socialPlanModules("agency")).toEqual(["socialPublishing", "autoPosts", "agencyWorkspace"]);
  });

  it("a social-only account can create its brands: 1 / 5 / unlimited locations, and nothing else from the platform", async () => {
    for (const [plan, brands] of [["starter", 1], ["pro", 5], ["agency", UNLIMITED]] as const) {
      mocks.row = account(social(plan));
      const ent = await getEntitlements(7);
      expect(ent.plan, plan).toBeNull();
      expect(ent.accessPlan, plan).toBeNull();
      expect(ent.social?.plan, plan).toBe(plan);
      expect(ent.allowances?.locations, plan).toBe(brands);
      expect(ent.modules.socialPublishing, plan).toBe(true);
      expect(ent.modules.autoPosts, plan).toBe(plan !== "starter");
      expect(ent.modules.agencyWorkspace, plan).toBe(plan === "agency");
      // No platform tool comes with it.
      expect(ent.modules.adsManager, plan).toBe(false);
      expect(ent.allowances?.gridCredits, plan).toBe(0);
      expect(ent.allowances?.permitSearches, plan).toBe(0);
      expect(ownsAllowances(ent)).toBe(true);
      // POST /api/locations' two checks: "has allowances" and "fits the limit".
      const r = res();
      expect(await requirePlan(r, 7, "Adding business locations")).not.toBeNull();
      expect(fitsLimit(ent.allowances!.locations, 0)).toBe(true);
      expect(fitsLimit(ent.allowances!.locations, 1)).toBe(plan !== "starter");
    }
  });

  it("Agency adds unlimited client workspaces and team seats, and API units", async () => {
    mocks.row = account(social("agency"));
    const ent = await getEntitlements(7);
    expect(ent.allowances?.clientWorkspaces).toBe(UNLIMITED);
    expect(ent.allowances?.agencySeats).toBe(UNLIMITED);
    expect(ent.allowances?.apiUnitsPerMonth).toBe(SOCIAL_PLANS.agency.limits.apiUnitsPerMonth);
    expect(ent.allowances?.apiUnitsPerMonth).toBeGreaterThan(0);
    mocks.row = account(social("pro"));
    const pro = await getEntitlements(7);
    expect(pro.allowances?.clientWorkspaces).toBe(0);
    expect(pro.allowances?.apiUnitsPerMonth).toBe(0);
  });

  it("only an active or trialing subscription grants anything", async () => {
    mocks.row = account(social("pro", "trialing"));
    expect((await getEntitlements(7)).modules.socialPublishing).toBe(true);
    for (const status of ["past_due", "unpaid", "incomplete", "paused", "canceled", "incomplete_expired", "inactive"]) {
      mocks.row = account(social("pro", status));
      const ent = await getEntitlements(7);
      expect(ent.modules.socialPublishing, status).toBe(false);
      expect(ent.allowances, status).toBeNull();
      expect(ent.socialAccountsLimit, status).toBe(0);
    }
    expect(socialSubscriptionStateOf({ plan: "pro", status: "past_due" })).toEqual({ plan: null, pausedPlan: "pro", status: "past_due" });
    expect(socialSubscriptionStateOf({ plan: "enterprise", status: "active" }).plan).toBeNull();
    expect(socialSubscriptionStateOf(null).plan).toBeNull();
    expect(socialSubscriptionStateOf('{"plan":"starter","status":"active"}').plan).toBe("starter");
    expect(SOCIAL_JOIN_COLUMN).toContain("AS social_subscription");
  });

  it("raises a limit to at least the plan's number, never adds on top and never lowers", () => {
    const base = { ...STANDALONE_BASE_LIMITS, locations: 3 };
    expect(applySocialPlanGrants(base, NO_PLAN_MODULES, "starter").limits.locations).toBe(3);
    expect(applySocialPlanGrants(base, NO_PLAN_MODULES, "pro").limits.locations).toBe(5);
    expect(applySocialPlanGrants({ ...base, locations: UNLIMITED }, NO_PLAN_MODULES, "pro").limits.locations).toBe(UNLIMITED);
    expect(applySocialPlanGrants(base, NO_PLAN_MODULES, "agency").limits.locations).toBe(UNLIMITED);
    expect(base.locations).toBe(3);
  });

  it("the worker's batch check sees a social plan too", async () => {
    mocks.rows = [
      { account_id: 1, email: "a@example.invalid", plan: null, status: null, alacarte_items: [], social_subscription: { plan: "starter", status: "active" } },
      { account_id: 2, email: "b@example.invalid", plan: null, status: null, alacarte_items: [], social_subscription: { plan: "pro", status: "trialing" } },
      { account_id: 3, email: "c@example.invalid", plan: null, status: null, alacarte_items: [], social_subscription: { plan: "pro", status: "past_due" } },
      { account_id: 4, email: "d@example.invalid", plan: null, status: null, alacarte_items: [], social_subscription: null },
    ];
    expect([...(await usersWithModule([1, 2, 3, 4], "socialPublishing"))].sort()).toEqual([1, 2]);
    expect([...(await usersWithModule([1, 2, 3, 4], "autoPosts"))]).toEqual([2]);
    expect([...(await usersWithModule([1, 2, 3, 4], "adsManager"))]).toEqual([]);
  });

  it("the full-allowance message talks about brands and names the next plan", async () => {
    mocks.row = account(social("starter"));
    const r = res();
    sendLocationLimit(r, await getEntitlements(7), 1);
    expect(r.status).toHaveBeenCalledWith(403);
    expect(r.json.mock.calls[0][0]).toMatchObject({
      code: "limit_reached", feature: "locations", limit: 1, used: 1,
      message: "Your Starter plan covers 1 brand and 1 is in use. To add another brand, move to Pro (5 brands).",
    });
  });
});

describe("existing ConstructHUB customers keep exactly what they had", () => {
  it("a platform plan with no social plan is unchanged, and its connected accounts are not capped", async () => {
    for (const key of ["starter", "pro", "agency"] as const) {
      mocks.row = account({ plan: key, status: "active", stripe_subscription_id: "sub_fixture" });
      const ent = await getEntitlements(7);
      expect(ent.modules, key).toEqual(PLANS[key].modules);
      expect(ent.allowances, key).toEqual(PLANS[key].limits);
      expect(ent.social?.plan ?? null, key).toBeNull();
      expect(ent.socialAccountsLimit, key).toBe(PLANS[key].modules.socialPublishing ? UNLIMITED : 0);
    }
  });

  it("the social à la carte item still has no account cap and still grants no locations", async () => {
    mocks.row = account({ alacarte_items: [{ key: "social", tier: "standalone", quantity: 1, status: "active" }] });
    const ent = await getEntitlements(7);
    expect(ent.modules.socialPublishing).toBe(true);
    expect(ent.socialAccountsLimit).toBe(UNLIMITED);
    expect(ent.allowances?.locations).toBe(0);
    // …and with a social plan on top, the brands arrive and the account stays uncapped.
    mocks.row = account({ alacarte_items: [{ key: "social", tier: "standalone", quantity: 1, status: "active" }], ...social("starter") });
    const both = await getEntitlements(7);
    expect(both.allowances?.locations).toBe(1);
    expect(both.socialAccountsLimit).toBe(UNLIMITED);
  });

  it("a platform plan plus a social plan only ever gains: limits stay at least the platform's", async () => {
    mocks.row = account({ plan: "pro", status: "active", stripe_subscription_id: "sub_fixture", ...social("starter") });
    const ent = await getEntitlements(7);
    expect(ent.allowances?.locations).toBe(PLANS.pro.limits.locations);
    expect(ent.allowances?.gridCredits).toBe(PLANS.pro.limits.gridCredits);
    expect(ent.socialAccountsLimit).toBe(UNLIMITED);
    for (const [k, on] of Object.entries(PLANS.pro.modules)) if (on) expect((ent.modules as any)[k], k).toBe(true);
  });

  it("platform admins stay unlimited", async () => {
    mocks.row = account({ email: "support@constructhub.us" });
    const ent = await getEntitlements(7);
    expect(ent.isPlatformAdmin).toBe(true);
    expect(ent.socialAccountsLimit).toBe(UNLIMITED);
    expect(ent.allowances?.locations).toBe(UNLIMITED);
    mocks.accounts = 5000;
    await expect(assertAccountRoom(7, 10)).resolves.toBeUndefined();
  });
});

describe("the API paywall", () => {
  it("a social plan is not platform access; the product's own paths stay open and self-gate (server/platform-access.ts)", async () => {
    const { ownPlatformAccess, isOpenWithoutPlan } = await import("../platform-access");
    const none = { isPlatformAdmin: false, plan: null, accessPlan: null, subscriptionStatus: null, alacarte: { active: [], paused: [], tiers: {} }, addonModules: { callAssistant: false }, addonModulesPaused: { callAssistant: false } } as any;
    expect(ownPlatformAccess(none)).toBe(false);
    // In force or paused, the subscription opens the social suite's paths — never the platform's data tools.
    expect(ownPlatformAccess({ ...none, social: { plan: "starter", pausedPlan: null, status: "trialing" } })).toBe(false);
    expect(ownPlatformAccess({ ...none, social: { plan: null, pausedPlan: "pro", status: "past_due" } })).toBe(false);
    expect(ownPlatformAccess({ ...none, social: { plan: null, pausedPlan: null, status: "canceled" } })).toBe(false);
    for (const p of ["/api/social/billing/plans", "/api/social/billing/subscription", "/api/social/billing/checkout", "/api/social/billing/portal"]) expect(isOpenWithoutPlan(p), p).toBe(true);
    for (const p of ["/api/social", "/api/social/posts", "/api/social/native/connect", "/api/locations", "/api/locations/12"]) expect(isOpenWithoutPlan(p), p).toBe(true);
    // A longer sibling is not under the prefix; an unknown path beneath it simply has no route (404).
    for (const p of ["/api/socialx", "/api/locations/search-google", "/api/databases", "/api/counties", "/api/permits/map"]) expect(isOpenWithoutPlan(p), p).toBe(false);
  });
});

describe("the connected-accounts cap", () => {
  it("is the plan's number for a social-only account: 25, 100, unlimited", async () => {
    for (const [plan, cap] of [["starter", 25], ["pro", 100], ["agency", UNLIMITED]] as const) {
      mocks.row = account(social(plan));
      expect((await getEntitlements(7)).socialAccountsLimit, plan).toBe(cap);
    }
  });

  it("lets an account connect up to the cap and refuses past it with a sentence that says what to do", async () => {
    mocks.row = account(social("starter"));
    mocks.accounts = 24;
    await expect(assertAccountRoom(7, 1)).resolves.toBeUndefined();
    mocks.accounts = 25;
    // Starting a sign-in at the cap is allowed (a reconnect adds nothing); adding one more is not.
    await expect(assertAccountRoom(7, 0)).resolves.toBeUndefined();
    const refused = await assertAccountRoom(7, 1).catch((e) => e);
    expect(refused).toBeInstanceOf(SocialError);
    expect(refused.status).toBe(403);
    expect(refused.message).toBe("Your Starter plan covers 25 connected social accounts and 25 are connected. Remove an account you no longer use, or move to Pro (up to 100 accounts).");
    // Reconnecting pages already held does not count twice (2 of the 3 are already connected).
    mocks.accounts = 24;
    await expect(assertAccountRoom(7, 3, { tenant: "chu7b1", externalIds: ["1", "2", "3"] })).resolves.toBeUndefined();
    await expect(assertAccountRoom(7, 4, { tenant: "chu7b1", externalIds: ["1", "2", "3", "4"] })).rejects.toBeInstanceOf(SocialError);
    mocks.row = account(social("agency"));
    mocks.accounts = 100000;
    await expect(assertAccountRoom(7, 50)).resolves.toBeUndefined();
  });

  it("the sentence, by plan", () => {
    expect(accountsFit(25, 24)).toBe(true);
    expect(accountsFit(25, 25)).toBe(false);
    expect(accountsFit(UNLIMITED, 1e6, 1e6)).toBe(true);
    expect(accountCapMessage(100, 100, "pro")).toBe("Your Pro plan covers 100 connected social accounts and 100 are connected. Remove an account you no longer use, or move to Agency (unlimited accounts).");
    expect(accountCapMessage(25, 1, "starter")).toContain("1 is connected");
  });
});
