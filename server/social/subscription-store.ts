/**
 * The ConstructHUB Social subscriptions table — one row per account, its own Stripe subscription, never in
 * `subscriptions` (every platform billing path reads that table by user or by Stripe customer and assumes one row —
 * the CRM's, the Call Assistant's and the à la carte reasoning). A ConstructHUB Social Stripe subscription carries
 * metadata.product = "social" and is made of one social plan price (server/billing/prices.ts socialPlanPriceSpec),
 * which is how the webhook tells it apart (server/social/billing.ts).
 *
 * This module is the table and its readers only — no Stripe, no routes — so server/entitlements.ts can read the
 * row without pulling the billing routes in.
 */
import { pool } from "../db";
import { ACCESS_STATUSES, PAYMENT_NEEDED_STATUSES } from "@shared/plans";
import { isSocialPlanKey, type SocialPlanKey } from "@shared/social-plans";

/** Idempotent, additive. Run once per process before anything reads the table. */
export const SOCIAL_SUBSCRIPTION_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS social_subscriptions (
     id integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
     user_id integer NOT NULL UNIQUE,
     stripe_customer_id text,
     stripe_subscription_id text,
     stripe_price_id text,
     plan text,
     status text NOT NULL DEFAULT 'inactive',
     current_period_end timestamp,
     trial_end timestamp,
     cancel_at_period_end boolean,
     created_at timestamp NOT NULL DEFAULT now(),
     updated_at timestamp NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS social_subscriptions_stripe_sub_idx ON social_subscriptions (stripe_subscription_id)`,
];

let schemaReady: Promise<void> | null = null;
/** The table exists before the first read. A failure is logged, thrown to the caller, and retried on the next call. */
export function socialBillingSchemaReady(): Promise<void> {
  schemaReady ??= (async () => {
    for (const ddl of SOCIAL_SUBSCRIPTION_DDL) await pool.query(ddl);
  })().catch((e: any) => {
    console.error("[social-billing] could not create social_subscriptions:", e?.message || e);
    schemaReady = null;
    throw e;
  });
  return schemaReady;
}

export type SocialSubscriptionRow = {
  id: number;
  user_id: number;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  plan: string | null;
  status: string;
  current_period_end: Date | null;
  trial_end: Date | null;
  cancel_at_period_end: boolean | null;
};

export async function socialSubscriptionRow(userId: number): Promise<SocialSubscriptionRow | undefined> {
  await socialBillingSchemaReady();
  const { rows: [row] } = await pool.query(`SELECT * FROM social_subscriptions WHERE user_id = $1 LIMIT 1`, [userId]);
  return row;
}

/**
 * The column server/entitlements.ts accountSubscriptionRow (and the batch module query) reads beside the platform
 * row: the account's social subscription as one JSON object (null without one). `u` is the users alias of the
 * enclosing query.
 */
export const SOCIAL_JOIN_COLUMN =
  "(SELECT json_build_object('plan', ss.plan, 'status', ss.status) FROM social_subscriptions ss WHERE ss.user_id = u.id LIMIT 1) AS social_subscription";

export type SocialJoinedColumns = { social_subscription?: unknown };

/** What the account's social subscription says, as the entitlements read it. */
export type SocialSubscriptionState = {
  /** The plan in force: the subscription is active or trialing (ACCESS_STATUSES). null otherwise. */
  plan: SocialPlanKey | null;
  /** Bought but waiting on a payment (PAYMENT_NEEDED_STATUSES): shown, never granted. */
  pausedPlan: SocialPlanKey | null;
  status: string | null;
};

export const NO_SOCIAL_SUBSCRIPTION: SocialSubscriptionState = { plan: null, pausedPlan: null, status: null };

/** The state out of the joined JSON column (or a row). An unknown plan key or status grants nothing. */
export function socialSubscriptionStateOf(raw: unknown): SocialSubscriptionState {
  let value: any = raw;
  if (typeof raw === "string") { try { value = JSON.parse(raw); } catch { value = null; } }
  if (!value || typeof value !== "object" || Array.isArray(value)) return NO_SOCIAL_SUBSCRIPTION;
  const status = typeof value.status === "string" ? value.status : null;
  const plan = isSocialPlanKey(value.plan) ? value.plan : null;
  return {
    plan: plan && ACCESS_STATUSES.includes(status ?? "") ? plan : null,
    pausedPlan: plan && PAYMENT_NEEDED_STATUSES.includes(status ?? "") ? plan : null,
    status,
  };
}
