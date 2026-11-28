/**
 * Selling ConstructHUB Social — its own Stripe subscription, apart from the platform plan
 * (the CRM's pattern, server/crm/billing.ts; docs/social-product/README.md).
 *
 *   GET  /api/social/billing/plans         the price book (public)
 *   GET  /api/social/billing/subscription  this account's social subscription and what it may use
 *   POST /api/social/billing/checkout      start one (Stripe Checkout, one free trial of SOCIAL_TRIAL_DAYS)
 *   POST /api/social/billing/change        change plan in place
 *   POST /api/social/billing/portal        Stripe's customer portal (card, invoices, cancel)
 *
 * One account, one Stripe customer, several subscriptions: the platform plan (server/stripe.ts, table
 * `subscriptions`), the CRM, the Call Assistant, à la carte items and the social plan (here, table
 * `social_subscriptions`, ./subscription-store). A social subscription is marked metadata.product = "social"
 * and is made of ONE social plan price; the platform webhook hands every event for one to the handlers below
 * and never writes it to `subscriptions`.
 *
 * The plan is read from the subscription's items (prices we created by lookup key from shared/social-plans.ts),
 * never from anything the browser sent. A subscription that names no social plan grants nothing.
 */
import { socialSeats } from "./team";
import type Stripe from "stripe";
import type { Express, Request, Response } from "express";
import { pool } from "../db";
import { stripe, stripeConfigured } from "../billing/client";
import { BillingRequestError } from "../billing/order";
import { LIVE_STATUSES, subscriptionPeriodEnd, withBillingLock } from "../billing/sync";
import { resolvePriceId, roleOfPrice, socialPlanPriceSpec } from "../billing/prices";
import { appReturnBaseUrl } from "../site-context";
import { getEntitlements } from "../entitlements";
import { forgetDashboard } from "../dashboard/cache";
import { forgetPlatformAccess } from "../platform-access-cache";
import { ACCESS_STATUSES, PLANS, UNLIMITED } from "@shared/plans";
import {
  SOCIAL_PLANS, SOCIAL_PLAN_KEYS, SOCIAL_TRIAL_DAYS, SOCIAL_COMPARISON, SOCIAL_PRODUCT_NAME, isSocialPlanKey, socialPlanBullets,
  type SocialPlanKey,
} from "@shared/social-plans";
import { socialBillingSchemaReady, socialSubscriptionRow, type SocialSubscriptionRow } from "./subscription-store";
import { connectedAccountCount } from "./account-cap";
import { socialFeatureRefusal, socialOnlyPlan } from "./plan-features";
import { workerInterval } from "../workers";

export const SOCIAL_PRODUCT = "social";
export const SOCIAL_CHECKOUT_TYPE = "social";

/** A Stripe subscription that is ConstructHUB Social (ours to handle, never the platform's). */
export function isSocialSubscription(sub: Pick<Stripe.Subscription, "metadata" | "items"> | null | undefined): boolean {
  if (!sub) return false;
  if (sub.metadata?.product === SOCIAL_PRODUCT) return true;
  return (sub.items?.data ?? []).some((item) => roleOfPrice(item.price)?.kind === "social_plan");
}

export const isSocialCheckoutSession = (session: Pick<Stripe.Checkout.Session, "metadata"> | null | undefined) =>
  session?.metadata?.type === SOCIAL_CHECKOUT_TYPE;

export type SocialOrder = { plan: SocialPlanKey };

/** The order a request asks for: one plan, by its key. Billing is monthly; anything else is refused. */
export function parseSocialOrder(body: any): SocialOrder {
  const plan = body?.plan;
  if (!isSocialPlanKey(plan)) {
    throw new BillingRequestError(400, `Choose a plan: ${SOCIAL_PLAN_KEYS.map((k) => SOCIAL_PLANS[k].name).join(", ")}.`, "unknown_plan");
  }
  const interval = body?.interval ?? "month";
  if (interval !== "month") {
    throw new BillingRequestError(400, `${SOCIAL_PRODUCT_NAME} is billed monthly.`, "unknown_interval");
  }
  return { plan };
}

/** What a social Stripe subscription says: the plan and the item that carries it. Only our own price names a plan. */
export function describeSocialSubscription(sub: Pick<Stripe.Subscription, "items">) {
  let plan: SocialPlanKey | null = null;
  let planItem: Stripe.SubscriptionItem | null = null;
  for (const item of sub.items?.data ?? []) {
    const role = roleOfPrice(item.price);
    if (role?.kind === "social_plan" && !planItem) { plan = role.key; planItem = item; }
  }
  return { plan, planItem };
}

const customerIdOf = (sub: Pick<Stripe.Subscription, "customer">): string | null =>
  typeof sub.customer === "string" ? sub.customer : sub.customer?.id ?? null;

function forget(userId: number | null | undefined) {
  if (!userId) return;
  forgetDashboard(userId);
  forgetPlatformAccess(userId);
}

/**
 * Record a social Stripe subscription on the account's row (insert or update). `userId` comes from our own
 * metadata; an event without it is matched by the subscription id, then by the Stripe customer. The row tracks
 * ONE subscription: a late event for an older, ended one never overwrites the live one. An ended subscription,
 * or one that names no social plan, leaves the row without a plan. Returns the account, or null when the
 * subscription can't be tied to one.
 */
export async function applySocialSubscription(sub: Stripe.Subscription, hintUserId?: number | null): Promise<number | null> {
  await socialBillingSchemaReady();
  const customerId = customerIdOf(sub);
  let userId = hintUserId || parseInt(sub.metadata?.userId || "0") || null;
  if (!userId) {
    const { rows: [bySub] } = await pool.query(`SELECT user_id FROM social_subscriptions WHERE stripe_subscription_id = $1 LIMIT 1`, [sub.id]);
    userId = bySub?.user_id ?? null;
  }
  if (!userId && customerId) {
    const { rows: [byCustomer] } = await pool.query(`SELECT user_id FROM subscriptions WHERE stripe_customer_id = $1 LIMIT 1`, [customerId]);
    userId = byCustomer?.user_id ?? null;
  }
  if (!userId) {
    console.error(`[social-billing] subscription ${sub.id} has no account (no userId metadata, unknown customer ${customerId}).`);
    return null;
  }

  const existing = await socialSubscriptionRow(userId);
  if (existing?.stripe_subscription_id && existing.stripe_subscription_id !== sub.id
      && LIVE_STATUSES.has(existing.status) && !LIVE_STATUSES.has(sub.status)) {
    return userId;
  }

  const shape = describeSocialSubscription(sub);
  const ended = !LIVE_STATUSES.has(sub.status);
  if (!ended && !shape.plan) {
    console.error(`[social-billing] subscription ${sub.id} (user ${userId}) names no social plan; recorded without one — it grants nothing.`);
  }
  const trialEnd = typeof sub.trial_end === "number" ? new Date(sub.trial_end * 1000) : null;
  await pool.query(
    `INSERT INTO social_subscriptions
       (user_id, stripe_customer_id, stripe_subscription_id, stripe_price_id, plan, status,
        current_period_end, trial_end, cancel_at_period_end, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, now())
     ON CONFLICT (user_id) DO UPDATE SET
       stripe_customer_id = EXCLUDED.stripe_customer_id,
       stripe_subscription_id = EXCLUDED.stripe_subscription_id,
       stripe_price_id = EXCLUDED.stripe_price_id,
       plan = EXCLUDED.plan,
       status = EXCLUDED.status,
       current_period_end = EXCLUDED.current_period_end,
       trial_end = EXCLUDED.trial_end,
       cancel_at_period_end = EXCLUDED.cancel_at_period_end,
       updated_at = now()`,
    [
      userId, customerId, sub.id, shape.planItem?.price.id ?? null,
      ended ? null : shape.plan, sub.status, subscriptionPeriodEnd(sub), trialEnd,
      Boolean(sub.cancel_at_period_end || sub.cancel_at),
    ],
  );
  forget(userId);
  return userId;
}

/** The tracked social subscription ended: the row keeps its history (so no second trial) and loses the plan. */
export async function endSocialSubscription(sub: Stripe.Subscription): Promise<number | null> {
  await socialBillingSchemaReady();
  const { rows: [row] } = await pool.query(
    `UPDATE social_subscriptions SET status = 'canceled', plan = NULL, cancel_at_period_end = NULL, updated_at = now()
      WHERE stripe_subscription_id = $1 RETURNING user_id`, [sub.id]);
  forget(row?.user_id);
  return row?.user_id ?? null;
}

export function socialSubscriptionSummary(row: SocialSubscriptionRow | undefined) {
  const plan = row && isSocialPlanKey(row.plan) ? row.plan : null;
  return {
    plan,
    planName: plan ? SOCIAL_PLANS[plan].name : null,
    status: row?.status ?? "inactive",
    monthlyCents: plan ? SOCIAL_PLANS[plan].monthlyCents : null,
    currentPeriodEnd: row?.current_period_end ?? null,
    trialEndsAt: row?.status === "trialing" ? row?.trial_end ?? null : null,
    cancelAtPeriodEnd: Boolean(row?.cancel_at_period_end),
    hasLiveSubscription: Boolean(row?.stripe_subscription_id && LIVE_STATUSES.has(row.status)),
    /** A social subscription was ever started in Stripe (live or ended), so the billing portal can open. */
    hasStripeSubscription: Boolean(row?.stripe_subscription_id),
    /** No social subscription was ever started: the first checkout gets the free trial. */
    trialAvailable: SOCIAL_TRIAL_DAYS > 0 && !row?.stripe_subscription_id,
  };
}

/** GET /api/social/billing/plans — the price book, straight from shared/social-plans.ts. */
export function socialPriceBook() {
  return {
    currency: "usd",
    product: SOCIAL_PRODUCT_NAME,
    plans: SOCIAL_PLAN_KEYS.map((key) => ({ ...SOCIAL_PLANS[key], bullets: socialPlanBullets(key) })),
    comparison: SOCIAL_COMPARISON,
    trialDays: SOCIAL_TRIAL_DAYS,
  };
}

export type SocialBillingDeps = {
  /** The account's Stripe customer (created once; shared with every product). */
  getOrCreateCustomer: (userId: number, email: string) => Promise<string>;
  sendStripeError: (res: Response, err: any) => unknown;
  /** Step-up before a change that charges the saved card. */
  recentAuthOk: (req: Request, res: Response) => Promise<boolean>;
};

const orderMetadata = (userId: number, order: SocialOrder) => ({
  userId: String(userId), type: SOCIAL_CHECKOUT_TYPE, product: SOCIAL_PRODUCT, plan: order.plan, interval: "month",
});

/**
 * What the account may use right now, for the product's own pages: where its social publishing comes from, the
 * brands and connected accounts it has and may have, and which plan features are on.
 */
export async function socialAccess(userId: number) {
  const ent = await getEntitlements(userId);
  const active = ent.modules.socialPublishing;
  // Where it comes from: a platform plan or the à la carte item (no account cap), else the social plan.
  const fromPlatform = (!!ent.plan && PLANS[ent.plan].modules.socialPublishing) || ent.alacarte.active.some((h) => h.key === "social");
  const via = !active ? null : ent.isPlatformAdmin ? "admin" as const : fromPlatform ? "platform" as const : "social" as const;
  const [{ rows: [brands] }, accounts] = await Promise.all([
    pool.query("SELECT count(*)::int n FROM business_locations WHERE user_id=$1", [userId]),
    active ? connectedAccountCount(userId) : Promise.resolve(0),
  ]);
  return {
    active,
    via,
    /** A social plan is bought but its payment didn't go through. */
    paused: !active && !!ent.social?.pausedPlan,
    brands: { used: brands?.n ?? 0, limit: ent.allowances?.locations ?? 0 },
    accounts: { used: accounts, limit: ent.socialAccountsLimit ?? 0 },
    features: {
      writing: ent.modules.autoPosts,
      team: ent.modules.agencyWorkspace,
      api: (ent.allowances?.apiUnitsPerMonth ?? 0) !== 0,
      /** The posting schedule and queue, and posting to many brands at once (off only on a social plan without them). */
      queue: !socialFeatureRefusal(socialOnlyPlan(ent), "queue"),
      bulk: !socialFeatureRefusal(socialOnlyPlan(ent), "bulk"),
    },
  };
}

/**
 * Why the account cannot move to `plan` right now (it uses more brands or connected accounts than that plan
 * covers), or null when it fits. Only an account whose social publishing comes from its social plan is held to it.
 */
export function socialPlanFit(plan: SocialPlanKey, access: { via: string | null; brands: { used: number }; accounts: { used: number } }): string | null {
  if (access.via !== "social") return null;
  const { limits, name } = SOCIAL_PLANS[plan];
  const over: string[] = [];
  if (limits.brands !== UNLIMITED && access.brands.used > limits.brands) {
    over.push(`${access.brands.used} brands (${name} covers ${limits.brands})`);
  }
  if (limits.connectedAccounts !== UNLIMITED && access.accounts.used > limits.connectedAccounts) {
    over.push(`${access.accounts.used} connected accounts (${name} covers ${limits.connectedAccounts})`);
  }
  if (!over.length) return null;
  return `You have ${over.join(" and ")}. Remove the extra ones first, then change to ${name}.`;
}

export function registerSocialBillingRoutes(app: Express, deps: SocialBillingDeps) {
  void socialBillingSchemaReady().catch(() => {});
  startSocialPaidThroughWorker();

  app.get("/api/social/billing/plans", (_req, res) => res.json(socialPriceBook()));

  app.get("/api/social/billing/subscription", async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      res.setHeader("Cache-Control", "no-store");
      if (!user) return res.status(401).json({ message: "Login required" });
      const [row, access, team] = await Promise.all([socialSubscriptionRow(user.id), socialAccess(user.id), socialSeats(user.id, (req as any).session?.agencyOwner)]);
      // `team`: the agency workspaces this account has a seat in (./team.ts) — the router lets a member in on the
      // owner's plan. It describes; the access itself is decided per request by the agency middleware.
      res.json({ ...socialSubscriptionSummary(row), access, team });
    } catch (err: any) {
      deps.sendStripeError(res, err);
    }
  });

  app.post("/api/social/billing/checkout", async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      if (!user) return res.status(401).json({ message: "Login required" });
      const order = parseSocialOrder(req.body ?? {});
      const ent = await getEntitlements(user.id);
      if (ent.isPlatformAdmin) {
        return res.status(400).json({ message: `Your account already includes ${SOCIAL_PRODUCT_NAME} — no payment needed.` });
      }
      const already = () => new BillingRequestError(409,
        `You already have a ${SOCIAL_PRODUCT_NAME} subscription. Change its plan in Settings — that updates it in place instead of starting a second one.`,
        "has_social_subscription");

      const url = await withBillingLock(user.id, async () => {
        const row = await socialSubscriptionRow(user.id);
        if (row?.stripe_subscription_id && LIVE_STATUSES.has(row.status)) throw already();

        const customerId = await deps.getOrCreateCustomer(user.id, user.email);
        // Ask Stripe too: the row can lag the webhook. Only social subscriptions count — the platform plan,
        // the CRM and the rest are different subscriptions on this customer.
        const history = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 100 });
        const socialHistory = history.data.filter((s) => isSocialSubscription(s));
        const live = socialHistory.find((s) => LIVE_STATUSES.has(s.status));
        if (live) {
          await applySocialSubscription(live, user.id);
          throw already();
        }
        // One trial per account: only someone who never had a social subscription.
        const trial = SOCIAL_TRIAL_DAYS > 0 && !row?.stripe_subscription_id && socialHistory.length === 0;

        const open = await stripe.checkout.sessions.list({ customer: customerId, status: "open", limit: 10 });
        for (const stale of open.data) {
          if (stale.mode === "subscription" && isSocialCheckoutSession(stale)) await stripe.checkout.sessions.expire(stale.id);
        }

        const metadata = orderMetadata(user.id, order);
        // Back to the host the buyer is on (the social host, or the main site), where they are signed in.
        const base = appReturnBaseUrl(req);
        const session = await stripe.checkout.sessions.create({
          customer: customerId,
          mode: "subscription",
          line_items: [{ price: await resolvePriceId(stripe, socialPlanPriceSpec(order.plan)), quantity: 1 }],
          subscription_data: { ...(trial ? { trial_period_days: SOCIAL_TRIAL_DAYS } : {}), metadata },
          success_url: `${base}/welcome?checkout=success`,
          cancel_url: `${base}/plans?checkout=canceled`,
          metadata,
        });
        return session.url;
      });
      res.json({ url });
    } catch (err: any) {
      deps.sendStripeError(res, err);
    }
  });

  app.post("/api/social/billing/change", async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      if (!user) return res.status(401).json({ message: "Login required" });
      const order = parseSocialOrder(req.body ?? {});
      if (!(await deps.recentAuthOk(req, res))) return;

      const result = await withBillingLock(user.id, async () => {
        const row = await socialSubscriptionRow(user.id);
        if (!row?.stripe_subscription_id || !LIVE_STATUSES.has(row.status)) {
          throw new BillingRequestError(409, `You don't have a ${SOCIAL_PRODUCT_NAME} subscription to change. Choose a plan to start one.`, "no_social_subscription");
        }
        const sub = await stripe.subscriptions.retrieve(row.stripe_subscription_id);
        if (!LIVE_STATUSES.has(sub.status)) {
          await applySocialSubscription(sub, user.id);
          throw new BillingRequestError(409, `Your ${SOCIAL_PRODUCT_NAME} subscription has ended. Choose a plan to start a new one.`, "no_social_subscription");
        }
        const current = describeSocialSubscription(sub);
        if (current.plan === order.plan) return { changed: false, subscription: socialSubscriptionSummary(row) };

        // A smaller plan must fit what the account already uses: limits are checked when something is added, so
        // without this a downgrade would keep every brand and account running at the lower price.
        // A subscription waiting on a payment grants nothing right now (via is null and its accounts are not
        // counted), but it is still a social plan being changed: hold it to the same limits.
        const access = await socialAccess(user.id);
        const fit = socialPlanFit(order.plan, access.via === null
          ? { via: "social", brands: access.brands, accounts: { used: await connectedAccountCount(user.id) } }
          : access);
        if (fit) throw new BillingRequestError(409, fit, "over_plan_limits");

        const price = await resolvePriceId(stripe, socialPlanPriceSpec(order.plan));
        const updated = await stripe.subscriptions.update(sub.id, {
          items: current.planItem ? [{ id: current.planItem.id, price, quantity: 1 }] : [{ price, quantity: 1 }],
          proration_behavior: "always_invoice",
          payment_behavior: "error_if_incomplete",
          metadata: orderMetadata(user.id, order),
        });
        await applySocialSubscription(updated, user.id);
        return { changed: true, subscription: socialSubscriptionSummary(await socialSubscriptionRow(user.id)) };
      });
      res.json(result);
    } catch (err: any) {
      deps.sendStripeError(res, err);
    }
  });

  // "Manage billing": Stripe's customer portal for the card, the invoices and cancelling.
  app.post("/api/social/billing/portal", async (req: Request, res: Response) => {
    try {
      const user = (req as any).user;
      if (!user) return res.status(401).json({ message: "Login required" });
      const row = await socialSubscriptionRow(user.id);
      if (!row?.stripe_customer_id) return res.status(400).json({ message: "No subscription found" });
      const session = await stripe.billingPortal.sessions.create({
        customer: row.stripe_customer_id,
        return_url: `${appReturnBaseUrl(req)}/settings`,
      });
      res.json({ url: session.url });
    } catch (err: any) {
      deps.sendStripeError(res, err);
    }
  });
}

/** Statuses that count as "has the product", for callers outside the entitlements. */
export const socialPlanInForce = (row: Pick<SocialSubscriptionRow, "plan" | "status"> | undefined): SocialPlanKey | null =>
  row && isSocialPlanKey(row.plan) && ACCESS_STATUSES.includes(row.status) ? row.plan : null;

/* ── The paid-through safety net ──────────────────────────────────────────────────────────────────────────────
 * A social plan is in force while its row says active or trialing, and the row changes only when a Stripe
 * webhook arrives. If the event that ends or pauses a subscription is never delivered, the row would grant the
 * plan for good. So, a few times a day and away from any request: a row that is active or trialing but whose
 * paid-through date passed more than PAID_THROUGH_GRACE_DAYS ago is read from Stripe and written the way the
 * webhook would have written it. A healthy subscription never qualifies — Stripe renews it and the webhook moves
 * the date on within minutes. A plan added by hand has no Stripe subscription and is never looked at.
 */
export const PAID_THROUGH_GRACE_DAYS = 3;
const PAID_THROUGH_BATCH = 50;
const PAID_THROUGH_EVERY_MS = 6 * 60 * 60_000;
const PAID_THROUGH_FIRST_DELAY_MS = 3 * 60_000;
/** Stripe statuses with nothing left to run: the webhook's `customer.subscription.deleted` case. */
const GONE_STATUSES: ReadonlySet<string> = new Set(["canceled", "incomplete_expired"]);

export type PaidThroughDeps = {
  configured: () => boolean;
  retrieve: (subscriptionId: string) => Promise<Stripe.Subscription>;
};
const paidThroughDefaults: PaidThroughDeps = {
  configured: stripeConfigured,
  retrieve: (id) => stripe.subscriptions.retrieve(id),
};

/**
 * One pass. Never throws: a row Stripe cannot be asked about (network, an id this key cannot see) is left exactly
 * as it is and counted in `failed` — access is never taken away on a guess.
 */
export async function reconcilePaidThrough(deps: PaidThroughDeps = paidThroughDefaults): Promise<{ checked: number; updated: number; ended: number; failed: number }> {
  const out = { checked: 0, updated: 0, ended: 0, failed: 0 };
  try {
    if (!deps.configured()) return out;
    await socialBillingSchemaReady();
    const { rows } = await pool.query(
      `SELECT user_id, stripe_subscription_id FROM social_subscriptions
        WHERE status IN ('active','trialing') AND stripe_subscription_id IS NOT NULL AND stripe_subscription_id <> ''
          AND current_period_end IS NOT NULL AND current_period_end < now() - make_interval(days => $1)
        ORDER BY updated_at LIMIT $2`, [PAID_THROUGH_GRACE_DAYS, PAID_THROUGH_BATCH]);
    for (const row of rows as { user_id: number; stripe_subscription_id: string }[]) {
      out.checked++;
      try {
        const sub = await deps.retrieve(row.stripe_subscription_id);
        if (!sub || sub.id !== row.stripe_subscription_id || typeof sub.status !== "string") throw new Error("Stripe returned no subscription");
        if (GONE_STATUSES.has(sub.status)) { await endSocialSubscription(sub); out.ended++; }
        else { await applySocialSubscription(sub, row.user_id); out.updated++; }
        console.log(`[social-billing] paid-through check: subscription ${sub.id} (user ${row.user_id}) is ${sub.status} at Stripe; row brought up to date.`);
      } catch (e: any) {
        out.failed++;
        console.error(`[social-billing] paid-through check could not read subscription ${row.stripe_subscription_id} (user ${row.user_id}); row left as it is:`, e?.message || e);
      }
    }
  } catch (e: any) {
    console.error("[social-billing] paid-through check failed:", e?.message || e);
  }
  return out;
}

let paidThroughStarted = false;
/** A few minutes after boot and every six hours. Off in tests and without Stripe. */
export function startSocialPaidThroughWorker(): void {
  if (paidThroughStarted || process.env.NODE_ENV === "test" || process.env.VITEST || !stripeConfigured()) return;
  paidThroughStarted = true;
  workerInterval("Social paid-through check", () => reconcilePaidThrough(), PAID_THROUGH_EVERY_MS, { firstAfterMs: PAID_THROUGH_FIRST_DELAY_MS });
}
