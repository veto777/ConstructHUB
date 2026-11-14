/**
 * The cap on connected social accounts (shared/social-plans.ts connectedAccounts: Starter 25, Pro 100, Agency
 * unlimited). It applies only to an account whose social publishing comes from a ConstructHUB Social plan alone:
 * platform admins, platform plans and the `social` à la carte item stay unlimited, as before
 * (server/entitlements.ts socialAccountsLimit).
 *
 * Counted: BOTH ways an account connects — ConstructHUB's own apps (social_native_accounts rows) and Outstand
 * (the accounts list of each Outstand connection in social_connections) — across every brand of the account.
 * A Page and the Instagram account attached to it are two accounts, as they are on the Accounts tab.
 */
import { pool } from "../db";
import { getEntitlements } from "../entitlements";
import { UNLIMITED } from "@shared/plans";
import { SOCIAL_PLANS, nextSocialPlanFor } from "@shared/social-plans";
import { decryptKey, SocialError } from "./client";
import { OUTSTAND_MARK, OutstandClient } from "./outstand";

/** Every tenant of one account: chu<user>b<business> (./outstand tenantFor). */
const tenantPattern = (userId: number) => `chu${userId}b%`;

/** The tenant a connection's stored secret names when the connection is Outstand's, else null. */
const outstandTenant = (keyEnc: string | null | undefined, userId: number): string | null => {
  if (!keyEnc) return null;
  try {
    const k = decryptKey(keyEnc, userId);
    return k.startsWith(OUTSTAND_MARK) ? k.slice(OUTSTAND_MARK.length) : null;
  } catch {
    return null;
  }
};

type OutstandConnection = { tenant: string; businessId: number | null; updatedAt: unknown; accounts: any[] };

/** The account's Outstand connections (one per brand at most) with the accounts stored on each. */
async function outstandConnections(userId: number): Promise<OutstandConnection[]> {
  const { rows } = await pool.query("SELECT key_enc,accounts,business_id,updated_at FROM social_connections WHERE user_id=$1", [userId]);
  const out: OutstandConnection[] = [];
  for (const r of rows) {
    const tenant = outstandTenant(r.key_enc, userId);
    if (tenant) out.push({ tenant, businessId: r.business_id ?? null, updatedAt: r.updated_at, accounts: Array.isArray(r.accounts) ? r.accounts : [] });
  }
  return out;
}

export async function connectedAccountCount(userId: number): Promise<number> {
  let n = 0;
  if ((await pool.query("SELECT to_regclass('social_native_accounts') AS t")).rows[0]?.t) {
    const { rows: [r] } = await pool.query("SELECT count(*)::int n FROM social_native_accounts WHERE tenant LIKE $1", [tenantPattern(userId)]);
    n = r?.n ?? 0;
  }
  for (const c of await outstandConnections(userId)) n += c.accounts.length;
  return n;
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
 * `replacing` names accounts the connect would overwrite rather than add (a reconnect): native rows by tenant
 * and external id, or Outstand accounts already held, by id.
 */
export async function assertAccountRoom(
  userId: number,
  adding = 1,
  replacing?: { tenant: string; externalIds: readonly string[] } | { heldIds: readonly string[] },
): Promise<void> {
  const ent = await getEntitlements(userId);
  const limit = ent.socialAccountsLimit ?? UNLIMITED;
  if (limit === UNLIMITED) return;
  const used = await connectedAccountCount(userId);
  let fresh = adding;
  if (replacing) {
    let held = 0;
    if ("heldIds" in replacing) held = replacing.heldIds.length;
    else if (replacing.externalIds.length) {
      const { rows: [r] } = await pool.query("SELECT count(*)::int n FROM social_native_accounts WHERE tenant=$1 AND external_id = ANY($2::text[])", [replacing.tenant, replacing.externalIds]);
      held = r?.n ?? 0;
    }
    fresh = Math.max(0, adding - held);
  }
  if (!accountsFit(limit, used, fresh)) throw new SocialError(accountCapMessage(limit, used, ent.social?.plan ?? null), 403);
}

/**
 * After a sign-in connected an account: if that put the account over its cap, the newest ones are removed again.
 * Native rows go first (a native sign-in's excess is always its own newest rows), then Outstand accounts — let
 * go at Outstand too, or the next refresh would bring them back. Returns how many.
 */
export async function trimOverCap(userId: number): Promise<number> {
  const ent = await getEntitlements(userId);
  const limit = ent.socialAccountsLimit ?? UNLIMITED;
  if (limit === UNLIMITED) return 0;
  const used = await connectedAccountCount(userId);
  if (used <= limit) return 0;
  let over = used - limit;
  let removed = 0;
  // The native table may not exist yet (a fresh schema): then every counted account is Outstand's below.
  if ((await pool.query("SELECT to_regclass('social_native_accounts') AS t")).rows[0]?.t) {
    const { rowCount } = await pool.query(
      `DELETE FROM social_native_accounts WHERE id IN (
         SELECT id FROM social_native_accounts WHERE tenant LIKE $1 ORDER BY created_at DESC, id DESC LIMIT $2)`,
      [tenantPattern(userId), over]);
    removed = rowCount ?? 0;
    over -= removed;
  }
  // Outstand accounts carry no connected-at: the end of the most recently refreshed connection's list is the
  // newest we can name.
  const conns = (await outstandConnections(userId)).sort((a, b) => +new Date(b.updatedAt as any) - +new Date(a.updatedAt as any));
  for (const c of conns) {
    if (over <= 0) break;
    const dropping = c.accounts.slice(-over);
    if (!dropping.length) continue;
    const client = new OutstandClient(c.tenant);
    for (const a of dropping) await client.remove(a.id).catch((e) => console.warn("[social] outstand over-cap trim:", e?.message));
    const gone = new Set(dropping.map((a) => a.id));
    await pool.query("UPDATE social_connections SET accounts=$3,updated_at=now() WHERE user_id=$1 AND business_id IS NOT DISTINCT FROM $2", [userId, c.businessId, JSON.stringify(c.accounts.filter((a) => !gone.has(a.id)))]);
    removed += dropping.length;
    over -= dropping.length;
  }
  return removed;
}
