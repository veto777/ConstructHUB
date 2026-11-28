import { beforeEach, describe, expect, it, vi } from "vitest";
// Selling ConstructHUB Social (server/social/billing.ts): Stripe prices by lookup key, telling its subscription
// apart from every other product's, the order a checkout accepts, and what the webhook writes for each
// subscription state. Pure — the database and Stripe are doubles (the CRM's and the à la carte tests' way).
const db = vi.hoisted(() => ({ calls: [] as { text: string; values: any[] }[], row: undefined as any, bySub: undefined as any, byCustomer: undefined as any, stale: [] as any[], staleError: null as Error | null }));
vi.mock("../db", () => ({
  pool: {
    query: vi.fn(async (text: string, values: any[] = []) => {
      db.calls.push({ text, values });
      if (/SELECT \* FROM social_subscriptions WHERE user_id/.test(text)) return { rows: db.row ? [db.row] : [] };
      if (/SELECT user_id FROM social_subscriptions WHERE stripe_subscription_id/.test(text)) return { rows: db.bySub ? [db.bySub] : [] };
      if (/SELECT user_id FROM subscriptions WHERE stripe_customer_id/.test(text)) return { rows: db.byCustomer ? [db.byCustomer] : [] };
      if (/SELECT user_id, stripe_subscription_id FROM social_subscriptions/.test(text)) { if (db.staleError) throw db.staleError; return { rows: db.stale }; }
      if (/^UPDATE social_subscriptions SET status = 'canceled'/.test(text)) return { rows: db.bySub ? [db.bySub] : [] };
      return { rows: [] };
    }),
  },
  db: {},
}));
vi.mock("../billing/client", () => ({ stripe: {}, stripeConfigured: () => false, stripeTimeoutMs: () => 1000, PaymentsNotConfiguredError: class extends Error {} }));
vi.mock("../dashboard/cache", () => ({ forgetDashboard: vi.fn() }));
vi.mock("../platform-access-cache", () => ({ forgetPlatformAccess: vi.fn() }));
import { socialPlanPriceSpec, roleOfPrice, describeSubscription, planPriceSpec } from "../billing/prices";
import {
  isSocialSubscription, isSocialCheckoutSession, parseSocialOrder, describeSocialSubscription, applySocialSubscription,
  endSocialSubscription, reconcilePaidThrough, PAID_THROUGH_GRACE_DAYS, socialSubscriptionSummary, socialPriceBook, socialPlanInForce, SOCIAL_PRODUCT, SOCIAL_CHECKOUT_TYPE,
} from "./billing";
import { isCrmSubscription } from "../crm/billing";
import { isAlacarteSubscription } from "../billing/alacarte";
import { SOCIAL_SUBSCRIPTION_DDL } from "./subscription-store";
import { BillingRequestError } from "../billing/order";
import { SOCIAL_PLANS, SOCIAL_PLAN_KEYS, SOCIAL_TRIAL_DAYS } from "@shared/social-plans";

const price = (meta: Record<string, string>, interval = "month", id = "price_x") => ({ id, metadata: meta, recurring: { interval } }) as any;
const line = (key: string, id = `si_${key}`) => ({ id, quantity: 1, price: price({ chub_kind: "social_plan", chub_key: key }, "month", `price_social_${key}`) });
const sub = (over: Record<string, unknown> = {}) => ({
  id: "sub_social", customer: "cus_1", status: "trialing", metadata: { product: SOCIAL_PRODUCT, userId: "42" },
  items: { data: [line("pro")] }, trial_end: 1794000000, cancel_at_period_end: false, cancel_at: null, ...over,
}) as any;
const upsert = () => db.calls.find((c) => /INSERT INTO social_subscriptions/.test(c.text));

beforeEach(() => { db.calls = []; db.row = undefined; db.bySub = undefined; db.byCustomer = undefined; db.stale = []; db.staleError = null; });

describe("ConstructHUB Social Stripe prices", () => {
  it("one lookup key per plan and cents — created by lookup key, never by hand", () => {
    expect(socialPlanPriceSpec("starter")).toMatchObject({
      lookupKey: "chub_v1_socialplan_starter_month_1900",
      role: { kind: "social_plan", key: "starter", interval: "month" },
      params: { currency: "usd", unit_amount: 1900, recurring: { interval: "month" }, product_data: { name: "ConstructHUB Social Starter" } },
    });
    expect(socialPlanPriceSpec("pro").lookupKey).toBe("chub_v1_socialplan_pro_month_7900");
    expect(socialPlanPriceSpec("agency").lookupKey).toBe("chub_v1_socialplan_agency_month_44900");
    for (const k of SOCIAL_PLAN_KEYS) expect(socialPlanPriceSpec(k).params.unit_amount).toBe(SOCIAL_PLANS[k].monthlyCents);
    // Never the platform plan of the same key.
    expect(socialPlanPriceSpec("pro").lookupKey).not.toBe(planPriceSpec("pro", "month").lookupKey);
  });

  it("the role round-trips through the Price metadata, and a platform subscription never reads one as its plan", () => {
    expect(roleOfPrice(price({ chub_kind: "social_plan", chub_key: "agency" }))).toEqual({ kind: "social_plan", key: "agency", interval: "month" });
    expect(roleOfPrice(price({ chub_kind: "social_plan", chub_key: "growth" }))).toBeNull();
    expect(roleOfPrice(price({ chub_kind: "social_plan" }))).toBeNull();
    const shape = describeSubscription([line("pro")] as any);
    expect(shape.plan).toBeNull();
    expect(shape.addons).toEqual({});
    expect(shape.otherItems).toHaveLength(1);
  });
});

describe("telling a social subscription apart", () => {
  it("by our product metadata, or by a social plan price among its items — and no other product claims it", () => {
    expect(isSocialSubscription({ metadata: { product: SOCIAL_PRODUCT }, items: { data: [] } } as any)).toBe(true);
    expect(isSocialSubscription({ metadata: {}, items: { data: [line("starter")] } } as any)).toBe(true);
    expect(isSocialSubscription({ metadata: { product: "crm" }, items: { data: [{ id: "si", price: price({ chub_kind: "crm_plan", chub_key: "crm_basic" }) }] } } as any)).toBe(false);
    expect(isSocialSubscription({ metadata: {}, items: { data: [{ id: "si", price: price({ chub_kind: "plan", chub_key: "pro" }) }] } } as any)).toBe(false);
    expect(isSocialSubscription({ metadata: { product: "alacarte" }, items: { data: [{ id: "si", price: price({ chub_kind: "alacarte", chub_key: "social", chub_tier: "standalone" }) }] } } as any)).toBe(false);
    expect(isSocialSubscription(null)).toBe(false);
    expect(isCrmSubscription(sub())).toBe(false);
    expect(isAlacarteSubscription(sub())).toBe(false);
    expect(isSocialCheckoutSession({ metadata: { type: SOCIAL_CHECKOUT_TYPE } })).toBe(true);
    expect(isSocialCheckoutSession({ metadata: { type: "alacarte" } })).toBe(false);
    expect(isSocialCheckoutSession({ metadata: { type: "crm_plan" } })).toBe(false);
    expect(isSocialCheckoutSession(null)).toBe(false);
  });

  it("reads the plan from the subscription's own item, never from metadata", () => {
    expect(describeSocialSubscription(sub())).toMatchObject({ plan: "pro" });
    expect(describeSocialSubscription(sub()).planItem?.id).toBe("si_pro");
    // Metadata that claims Agency over a Starter price is still Starter.
    expect(describeSocialSubscription(sub({ metadata: { product: SOCIAL_PRODUCT, plan: "agency" }, items: { data: [line("starter")] } })).plan).toBe("starter");
    expect(describeSocialSubscription(sub({ items: { data: [{ id: "si_c", price: price({}) }] } }))).toEqual({ plan: null, planItem: null });
  });
});

describe("the checkout order", () => {
  it("one plan by its key, billed monthly; anything else is refused before Stripe is asked", () => {
    for (const k of SOCIAL_PLAN_KEYS) expect(parseSocialOrder({ plan: k })).toEqual({ plan: k });
    expect(parseSocialOrder({ plan: "pro", interval: "month" })).toEqual({ plan: "pro" });
    for (const body of [{}, null, undefined, { plan: "growth" }, { plan: "PRO" }, { plan: ["pro"] }, { plan: 1 }, { plan: "__proto__" }, { plan: "toString" }]) {
      expect(() => parseSocialOrder(body), JSON.stringify(body)).toThrow(/Choose a plan: Starter, Pro, Agency\./);
    }
    const yearly = (() => { try { parseSocialOrder({ plan: "pro", interval: "year" }); } catch (e) { return e; } })();
    expect(yearly).toBeInstanceOf(BillingRequestError);
    expect((yearly as BillingRequestError).status).toBe(400);
    expect((yearly as BillingRequestError).message).toBe("ConstructHUB Social is billed monthly.");
    // A price, an amount or a trial length the browser sends is ignored: the order is the plan key alone.
    expect(parseSocialOrder({ plan: "starter", priceId: "price_evil", amount: 1, trialDays: 365 })).toEqual({ plan: "starter" });
  });

  it("the public price book is the shared file's", () => {
    const book = socialPriceBook();
    expect(book.plans.map((p) => [p.key, p.monthlyCents])).toEqual([["starter", 1900], ["pro", 7900], ["agency", 44900]]);
    expect(book.trialDays).toBe(SOCIAL_TRIAL_DAYS);
    expect(book.plans.every((p) => p.bullets.length >= 4)).toBe(true);
  });
});

describe("the webhook's writes", () => {
  it("records a trialing subscription on the account's own row, with the plan from its item", async () => {
    expect(await applySocialSubscription(sub(), 42)).toBe(42);
    const w = upsert()!;
    expect(w.values.slice(0, 6)).toEqual([42, "cus_1", "sub_social", "price_social_pro", "pro", "trialing"]);
    expect(w.values[7]).toEqual(new Date(1794000000 * 1000));
    // Never the platform's table.
    expect(db.calls.some((c) => /INSERT INTO subscriptions|UPDATE subscriptions/.test(c.text))).toBe(false);
  });

  it("finds the account from our metadata, then the tracked row, then the Stripe customer — or records nothing", async () => {
    expect(await applySocialSubscription(sub())).toBe(42);
    db.calls = [];
    db.bySub = { user_id: 7 };
    expect(await applySocialSubscription(sub({ metadata: { product: SOCIAL_PRODUCT } }))).toBe(7);
    db.calls = []; db.bySub = undefined; db.byCustomer = { user_id: 9 };
    expect(await applySocialSubscription(sub({ metadata: { product: SOCIAL_PRODUCT } }))).toBe(9);
    db.calls = []; db.byCustomer = undefined;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await applySocialSubscription(sub({ metadata: { product: SOCIAL_PRODUCT } }))).toBeNull();
    expect(upsert()).toBeUndefined();
    error.mockRestore();
  });

  it("fails closed: an ended subscription, or one that names no social plan, leaves the row without a plan", async () => {
    for (const status of ["canceled", "incomplete_expired"]) {
      db.calls = [];
      await applySocialSubscription(sub({ status }), 42);
      expect(upsert()!.values[4], status).toBeNull();
      expect(upsert()!.values[5], status).toBe(status);
    }
    db.calls = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await applySocialSubscription(sub({ status: "active", metadata: { product: SOCIAL_PRODUCT, userId: "42", plan: "agency" }, items: { data: [{ id: "si_c", quantity: 1, price: price({}) }] } }), 42);
    expect(upsert()!.values[4]).toBeNull();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
    // A payment-needed status keeps the plan on the row (shown as paused); the entitlements grant nothing for it.
    db.calls = [];
    await applySocialSubscription(sub({ status: "past_due" }), 42);
    expect(upsert()!.values.slice(4, 6)).toEqual(["pro", "past_due"]);
    expect(socialPlanInForce({ plan: "pro", status: "past_due" })).toBeNull();
    expect(socialPlanInForce({ plan: "pro", status: "trialing" })).toBe("pro");
    expect(socialPlanInForce(undefined)).toBeNull();
  });

  it("a late event for an older, ended subscription never overwrites the live one", async () => {
    db.row = { user_id: 42, stripe_subscription_id: "sub_live", status: "active", plan: "pro" };
    expect(await applySocialSubscription(sub({ id: "sub_old", status: "canceled" }), 42)).toBe(42);
    expect(upsert()).toBeUndefined();
    // The live one's own events still apply.
    await applySocialSubscription(sub({ id: "sub_live", status: "active", items: { data: [line("agency")] } }), 42);
    expect(upsert()!.values[4]).toBe("agency");
  });

  it("ending the tracked subscription clears the plan and keeps the row (so there is no second trial)", async () => {
    db.bySub = { user_id: 42 };
    expect(await endSocialSubscription(sub())).toBe(42);
    const w = db.calls.find((c) => /^UPDATE social_subscriptions SET status = 'canceled', plan = NULL/.test(c.text))!;
    expect(w.values).toEqual(["sub_social"]);
    expect(db.calls.some((c) => /DELETE FROM social_subscriptions/.test(c.text))).toBe(false);
    db.bySub = undefined;
    expect(await endSocialSubscription(sub({ id: "sub_unknown" }))).toBeNull();
  });
});

describe("the subscription summary", () => {
  it("offers the trial only to an account that never had a social subscription", () => {
    expect(socialSubscriptionSummary(undefined)).toMatchObject({ plan: null, status: "inactive", hasLiveSubscription: false, hasStripeSubscription: false, trialAvailable: SOCIAL_TRIAL_DAYS > 0 });
    const ended = { stripe_subscription_id: "sub_1", status: "canceled", plan: null } as any;
    expect(socialSubscriptionSummary(ended)).toMatchObject({ plan: null, hasLiveSubscription: false, hasStripeSubscription: true, trialAvailable: false });
    const trialing = { stripe_subscription_id: "sub_1", status: "trialing", plan: "starter", trial_end: new Date("2026-11-21T00:00:00Z"), cancel_at_period_end: false } as any;
    expect(socialSubscriptionSummary(trialing)).toMatchObject({ plan: "starter", planName: "Starter", monthlyCents: 1900, hasLiveSubscription: true, trialEndsAt: trialing.trial_end });
  });

  it("the table is one row per account, apart from the platform's", () => {
    const ddl = SOCIAL_SUBSCRIPTION_DDL.join("\n");
    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS social_subscriptions");
    expect(ddl).toContain("user_id integer NOT NULL UNIQUE");
  });
});

describe("socialPlanFit (a downgrade must fit what the account uses)", () => {
  const access = (brands: number, accounts: number, via: string | null = "social") => ({ via, brands: { used: brands }, accounts: { used: accounts } });
  it("lets a change through when the usage fits, and any change to Agency", async () => {
    const { socialPlanFit } = await import("./billing");
    expect(socialPlanFit("starter", access(1, 25))).toBeNull();
    expect(socialPlanFit("pro", access(5, 100))).toBeNull();
    expect(socialPlanFit("agency", access(400, 9000))).toBeNull();
  });
  it("refuses a smaller plan and says what to remove", async () => {
    const { socialPlanFit } = await import("./billing");
    expect(socialPlanFit("starter", access(40, 300))).toBe("You have 40 brands (Starter covers 1) and 300 connected accounts (Starter covers 25). Remove the extra ones first, then change to Starter.");
    expect(socialPlanFit("pro", access(6, 10))).toBe("You have 6 brands (Pro covers 5). Remove the extra ones first, then change to Pro.");
  });
  it("does not hold an account to the social plan when its access comes from a platform plan or admin", async () => {
    const { socialPlanFit } = await import("./billing");
    expect(socialPlanFit("starter", access(40, 300, "platform"))).toBeNull();
    expect(socialPlanFit("starter", access(40, 300, "admin"))).toBeNull();
  });
});

describe("the paid-through safety net (a missed webhook must not leave a plan on for good)", () => {
  const staleQuery = () => db.calls.find((c) => /SELECT user_id, stripe_subscription_id FROM social_subscriptions/.test(c.text));
  const ended = () => db.calls.find((c) => /^UPDATE social_subscriptions SET status = 'canceled'/.test(c.text));

  it("does nothing, and asks nothing, when Stripe is not configured", async () => {
    const retrieve = vi.fn();
    expect(await reconcilePaidThrough({ configured: () => false, retrieve })).toEqual({ checked: 0, updated: 0, ended: 0, failed: 0 });
    expect(db.calls).toEqual([]);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it("looks only at active or trialing rows with a Stripe subscription whose paid-through date is days past", async () => {
    await reconcilePaidThrough({ configured: () => true, retrieve: vi.fn() });
    const q = staleQuery()!;
    expect(q.text).toMatch(/status IN \('active','trialing'\)/);
    expect(q.text).toMatch(/stripe_subscription_id IS NOT NULL/);   // a plan added by hand is never touched
    expect(q.text).toMatch(/current_period_end IS NOT NULL AND current_period_end < now\(\) - make_interval\(days => \$1\)/);
    expect(q.values[0]).toBe(PAID_THROUGH_GRACE_DAYS);
    expect(PAID_THROUGH_GRACE_DAYS).toBe(3);
  });

  it("a subscription Stripe says is cancelled loses its plan; one that is past due is recorded as such; one still active gets its new date", async () => {
    db.stale = [{ user_id: 42, stripe_subscription_id: "sub_gone" }, { user_id: 43, stripe_subscription_id: "sub_late" }, { user_id: 44, stripe_subscription_id: "sub_ok" }];
    db.bySub = { user_id: 42 };
    const at = { sub_gone: sub({ id: "sub_gone", status: "canceled" }), sub_late: sub({ id: "sub_late", status: "past_due", metadata: { product: SOCIAL_PRODUCT } }), sub_ok: sub({ id: "sub_ok", status: "active", metadata: {}, current_period_end: 1900000000 }) } as Record<string, any>;
    const retrieve = vi.fn(async (id: string) => at[id]);
    expect(await reconcilePaidThrough({ configured: () => true, retrieve })).toEqual({ checked: 3, updated: 2, ended: 1, failed: 0 });
    expect(ended()!.values).toEqual(["sub_gone"]);
    const writes = db.calls.filter((c) => /INSERT INTO social_subscriptions/.test(c.text)).map((c) => c.values);
    expect(writes.map((v) => [v[0], v[2], v[4], v[5]])).toEqual([[43, "sub_late", "pro", "past_due"], [44, "sub_ok", "pro", "active"]]);
  });

  it("never throws and never takes access away on a guess: a failed Stripe read leaves the row alone and the pass goes on", async () => {
    db.stale = [{ user_id: 42, stripe_subscription_id: "sub_missing" }, { user_id: 43, stripe_subscription_id: "sub_other" }, { user_id: 44, stripe_subscription_id: "sub_gone" }];
    db.bySub = { user_id: 44 };
    const retrieve = vi.fn(async (id: string) => {
      if (id === "sub_missing") throw Object.assign(new Error("No such subscription"), { code: "resource_missing" });
      if (id === "sub_other") return sub({ id: "sub_someone_elses", status: "canceled" });
      return sub({ id, status: "canceled" });
    });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await reconcilePaidThrough({ configured: () => true, retrieve })).toEqual({ checked: 3, updated: 0, ended: 1, failed: 2 });
      expect(db.calls.filter((c) => /^(UPDATE|INSERT)/.test(c.text.trim())).map((c) => c.values)).toEqual([["sub_gone"]]);
      // The database itself failing is swallowed too: the worker loop never sees an error.
      db.staleError = new Error("connection terminated");
      await expect(reconcilePaidThrough({ configured: () => true, retrieve })).resolves.toEqual({ checked: 0, updated: 0, ended: 0, failed: 0 });
      await expect(reconcilePaidThrough({ configured: () => { throw new Error("boom"); }, retrieve })).resolves.toEqual({ checked: 0, updated: 0, ended: 0, failed: 0 });
    } finally { quiet.mockRestore(); }
  });
});
