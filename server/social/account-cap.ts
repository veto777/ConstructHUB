/**
 * The cap on connected social accounts (shared/social-plans.ts connectedAccounts: Starter 25, Pro 100, Agency
 * unlimited). It applies only to an account whose social publishing comes from a ConstructHUB Social plan alone:
 * platform admins, platform plans and the `social` à la carte item stay unlimited, as before
 * (server/entitlements.ts socialAccountsLimit).
 *
 * Counted: the accounts connected through ConstructHUB's own apps (social_native_accounts), across every brand of
 * the account. A Page and the Instagram account attached to it are two accounts, as they are on the Accounts tab.
 */
import { pool } from "../db";
import { getEntitlements } from "../entitlements";
import { UNLIMITED } from "@shared/plans";
import { SOCIAL_PLANS, nextSocialPlanFor } from "@shared/social-plans";
import { SocialError } from "./client";

/** Every tenant of one account: chu<user>b<business> (./outstand tenantFor). */
const tenantPattern = (userId: number) => `chu${userId}b%`;

export async function connectedAccountCount(userId: number): Promise<number> {
  if (!(await pool.query("SELECT to_regclass('social_native_accounts') AS t")).rows[0]?.t) return 0;
  const { rows: [r] } = await pool.query("SELECT count(*)::int n FROM social_native_accounts WHERE tenant LIKE $1", [tenantPattern(userId)]);
  return r?.n ?? 0;
}

/** The sentence a customer reads when the plan's accounts are all in use. Pure. */
export function accountCapMessage(limit: number, used: number, planKey: keyof typeof SOCIAL_PLANS | null): string {
  const plan = planKey ? SOCIAL_PLANS[planKey].name : "current";
  const next = planKey ? nextSocialPlanFor(planKey, "connectedAccounts") : null;
  const theirs = next ? SOCIAL_PLANS[next].limits.connectedAccounts : 0;
  const raise = next
    ? ` Remove an account you no longer use, or move to ${SOCIAL_PLANS[next].name} (${theirs === UNLIMITED ? "unlimited accounts" : `up to ${theirs} accounts`}).`
    : " Remove an account you no longer use.";
  return `Your ${plan} plan covers ${limit} connected social accounts and ${used} ${used === 1 ? "is" : "are"} connected.${raise}`;
}

/** Would `adding` more accounts fit? Pure. */
export const accountsFit = (limit: number, used: number, adding = 1): boolean => limit === UNLIMITED || used + adding <= limit;

/**
 * Refuse (403, with the sentence above) when the account has no room for `adding` more connected accounts.
 * `replacing` names accounts of one tenant that the connect would overwrite rather than add (a reconnect).
 */
export async function assertAccountRoom(userId: number, adding = 1, replacing?: { tenant: string; externalIds: readonly string[] }): Promise<void> {
  const ent = await getEntitlements(userId);
  const limit = ent.socialAccountsLimit ?? UNLIMITED;
  if (limit === UNLIMITED) return;
  let used = await connectedAccountCount(userId);
  let fresh = adding;
  if (replacing?.externalIds.length) {
    const { rows: [r] } = await pool.query("SELECT count(*)::int n FROM social_native_accounts WHERE tenant=$1 AND external_id = ANY($2::text[])", [replacing.tenant, replacing.externalIds]);
    fresh = Math.max(0, adding - (r?.n ?? 0));
  }
  if (!accountsFit(limit, used, fresh)) throw new SocialError(accountCapMessage(limit, used, ent.social?.plan ?? null), 403);
}

/** After a sign-in connected an account: if that put the account over its cap, the newest ones are removed again. Returns how many. */
export async function trimOverCap(userId: number): Promise<number> {
  const ent = await getEntitlements(userId);
  const limit = ent.socialAccountsLimit ?? UNLIMITED;
  if (limit === UNLIMITED) return 0;
  const used = await connectedAccountCount(userId);
  if (used <= limit) return 0;
  const { rowCount } = await pool.query(
    `DELETE FROM social_native_accounts WHERE id IN (
       SELECT id FROM social_native_accounts WHERE tenant LIKE $1 ORDER BY created_at DESC, id DESC LIMIT $2)`,
    [tenantPattern(userId), used - limit]);
  return rowCount ?? 0;
}
