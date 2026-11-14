/**
 * Social Media → Accounts: how each connected account is doing, and "Disconnect this account".
 *
 * Health is read, never guessed: ConstructHUB Direct accounts carry their sign-in state in social_native_accounts
 * (needs_reconnect, last_error, token_expires_at, whether a refresh token is stored); an account connected through
 * Outstand has no such record here, so its status is null ("Connected") unless its latest post failed. The last
 * successful publish and the latest failure come from the posts themselves.
 */
import { pool } from "../db";
import { logActivity } from "../account-events";
import { decryptKey, SocialError } from "./client";
import { clientFactory, connection, connectionProvider, userLock, type ClientFactory } from "./schedule";
import { NATIVE_MARK, NativeClient, removeNativeAccount } from "./native";
import { OutstandClient } from "./outstand";
import { postLog, socialLog } from "./log";

export type AccountStatus = "healthy" | "expiring" | "needs_reconnect" | "error";
export type AccountHealth = {
  id: string; platform: string; name: string;
  /** The network's own id for the account (a Page id, an Instagram user id, a DID …), when we hold it. */
  externalId: string | null;
  /** The connected account this one sits under (an Instagram account under its Facebook Page), when that Page is connected too. */
  parentId: string | null; parentName: string | null;
  status: AccountStatus | null;
  lastError: string | null;
  tokenExpiresAt: string | null;
  /** The sign-in renews by itself when ConstructHUB next uses it (Instagram login, Threads): "expiring" then needs no action unless nothing is posted. */
  renewsItself: boolean;
  connectedAt: string | null;
  lastPublishedAt: string | null;
  /** What the Connect buttons call this account's sign-in (POST /native/connect { network }), for "Reconnect". */
  network: string | null;
};

const WEEK = 7 * 86_400_000;
/**
 * One account's status. needs_reconnect wins; then a sign-in that ends within 7 days with no refresh token stored
 * (already ended = needs_reconnect); then `error` when the account's most recent post failed after its last
 * successful one. Pure.
 */
export function accountStatus(a: { needsReconnect: boolean; expiresAt: Date | null; hasRefresh: boolean; lastFailedAt: Date | null; lastPublishedAt: Date | null }, now = Date.now()): AccountStatus {
  if (a.needsReconnect) return "needs_reconnect";
  if (a.expiresAt && !a.hasRefresh) {
    const left = a.expiresAt.getTime() - now;
    if (left <= 0) return "needs_reconnect";
    if (left < WEEK) return "expiring";
  }
  if (a.lastFailedAt && (!a.lastPublishedAt || a.lastFailedAt > a.lastPublishedAt)) return "error";
  return "healthy";
}

const date = (v: unknown) => (v ? new Date(v as any) : null);
const iso = (v: unknown) => (v ? new Date(v as any).toISOString() : null);

export async function accountsHealth(userId: number, businessId: number | null, make: ClientFactory = clientFactory): Promise<{ provider: "native" | "outstand" | null; accounts: AccountHealth[] }> {
  const { rows: [c] } = await pool.query("SELECT key_enc,accounts,business_id FROM social_connections WHERE user_id=$1 AND (business_id=$2 OR business_id IS NULL) ORDER BY business_id NULLS LAST LIMIT 1", [userId, businessId]);
  const provider = connectionProvider(c?.key_enc, userId);
  if (!c || !provider) return { provider: null, accounts: [] };
  const stored: any[] = Array.isArray(c.accounts) ? c.accounts : [];
  // An account-wide connection posts for every business: its accounts' history is every business's posts.
  const { rows: outcomes } = await pool.query(
    `SELECT payload->'post'->>'accountId' AS account_id, max(updated_at) FILTER (WHERE state='published') AS last_published,
       max(updated_at) FILTER (WHERE state='failed') AS last_failed, (array_agg(error ORDER BY updated_at DESC) FILTER (WHERE state='failed'))[1] AS failed_error
     FROM social_posts WHERE user_id=$1 AND ($2::int IS NULL OR business_id=$2) AND state IN ('published','failed') AND payload->'post'->>'accountId'=ANY($3::text[]) GROUP BY 1`,
    [userId, c.business_id, stored.map((a) => String(a.id))]);
  const outcome = new Map(outcomes.map((o) => [o.account_id, o]));
  const native = new Map<string, any>();
  if (provider === "native") {
    const tenant = decryptKey(c.key_enc, userId).slice(NATIVE_MARK.length);
    const { rows } = await pool.query("SELECT id,platform,external_id,name,parent_id,api,needs_reconnect,last_error,token_expires_at,(refresh_enc IS NOT NULL) AS has_refresh,created_at FROM social_native_accounts WHERE tenant=$1", [tenant]);
    for (const r of rows) native.set(r.id, r);
  }
  const accounts = stored.map((a): AccountHealth => {
    const n = native.get(a.id), o = outcome.get(String(a.id));
    const failedLast = !!o?.last_failed && (!o.last_published || new Date(o.last_failed) > new Date(o.last_published));
    const parent = n?.parent_id ? [...native.values()].find((p) => p.platform === "facebook" && p.external_id === n.parent_id) : null;
    const status = n
      ? accountStatus({ needsReconnect: n.needs_reconnect, expiresAt: date(n.token_expires_at), hasRefresh: n.has_refresh, lastFailedAt: date(o?.last_failed), lastPublishedAt: date(o?.last_published) })
      : failedLast ? "error" : null;
    return {
      id: String(a.id), platform: String(a.platform), name: String(a.name ?? a.platform),
      externalId: n?.external_id ?? null, parentId: parent?.id ?? null, parentName: parent?.name ?? null,
      status,
      lastError: status === "needs_reconnect" ? (n?.last_error ?? "This account’s sign-in has ended; reconnect it.") : status === "error" ? (o?.failed_error ?? "The latest post to this account failed.") : null,
      tokenExpiresAt: iso(n?.token_expires_at), renewsItself: !!n && ["ig_login", "threads"].includes(n.api),
      connectedAt: iso(n?.created_at), lastPublishedAt: iso(o?.last_published),
      network: n ? (n.api === "meta" ? n.platform : n.api === "ig_login" ? "instagram_direct" : n.api) : provider === "outstand" ? String(a.platform) : null,
    };
  });
  // A Page first, the accounts under it right after; the rest by network and name.
  const key = (a: AccountHealth) => { const top = a.parentId ? accounts.find((p) => p.id === a.parentId) ?? a : a; return `${top.platform}\u0000${top.name}\u0000${top.id}\u0000${a.parentId ? 1 : 0}\u0000${a.name}`; };
  return { provider, accounts: accounts.sort((x, y) => key(x).localeCompare(key(y))) };
}

/**
 * "Disconnect this account": one account goes, the rest of the connection stays. Its stored sign-in is deleted
 * (and let go of at the network where that exists), it leaves the business's post-to list and auto mode, and each
 * of its scheduled posts is settled on its own: a post that still has other accounts to go to keeps them and only
 * this account's copy is cancelled; a post that was going nowhere else is kept as a draft with a note. Drafts stay
 * drafts, with the same note. Posts already sent are left to finish.
 */
export async function disconnectAccount(userId: number, businessId: number | null, accountId: string, req: any, make: ClientFactory = clientFactory) {
  return userLock(userId, async (c) => {
    const { client, accounts, businessId: scope } = await connection(userId, make, businessId);
    const acct = accounts.find((a) => a.id === accountId);
    if (!acct) throw new SocialError("Account not found", 404);
    const name = String(acct.name ?? acct.platform);
    if (client instanceof NativeClient) await removeNativeAccount(client.tenant, accountId);
    else if (client instanceof OutstandClient) await client.remove(accountId).catch((e) => console.warn("[social] outstand account disconnect:", (e as Error)?.message));
    const gone = `${name} was disconnected`;
    await c.query("BEGIN");
    let posts: any[];
    try {
      await c.query("UPDATE social_connections SET accounts=$3,updated_at=now() WHERE user_id=$1 AND business_id IS NOT DISTINCT FROM $2", [userId, scope, JSON.stringify(accounts.filter((a) => a.id !== accountId))]);
      const has = "jsonb_build_array(jsonb_build_object('accountId',$2::text))";
      await c.query(
        `UPDATE social_business_config SET destinations=COALESCE((SELECT jsonb_agg(d) FROM jsonb_array_elements(destinations) d WHERE d->>'accountId'<>$2),'[]'::jsonb)
         WHERE user_id=$1 AND jsonb_typeof(destinations)='array' AND destinations @> ${has}`, [userId, accountId]);
      // Auto mode stops posting to it; with no account left it is switched off, and says why.
      await c.query(
        `UPDATE social_settings s SET settings=jsonb_set(jsonb_set(s.settings,'{destinations}',n.d),'{enabled}',CASE WHEN n.d='[]'::jsonb THEN 'false'::jsonb ELSE COALESCE(s.settings->'enabled','false'::jsonb) END),
           last_error=CASE WHEN n.d='[]'::jsonb AND s.settings->>'enabled'='true' THEN $3 ELSE s.last_error END
         FROM (SELECT x.ctid AS rid, COALESCE((SELECT jsonb_agg(d) FROM jsonb_array_elements(x.settings->'destinations') d WHERE d->>'accountId'<>$2),'[]'::jsonb) AS d
           FROM social_settings x WHERE x.user_id=$1 AND jsonb_typeof(x.settings->'destinations')='array' AND x.settings->'destinations' @> ${has}) n
         WHERE s.ctid=n.rid`, [userId, accountId, `${gone}, and auto mode has no account left to post to. Choose accounts in Auto mode.`]);
      const others = `EXISTS (SELECT 1 FROM social_posts s WHERE s.user_id=p.user_id AND s.business_id IS NOT DISTINCT FROM p.business_id AND s.request_id=p.request_id
        AND s.id<>p.id AND s.payload->'post'->>'accountId'<>$2 AND s.state<>'cancelled')`;
      ({ rows: posts } = await c.query(
        `UPDATE social_posts p SET
           state=CASE WHEN p.state='queued' AND ${others} THEN 'cancelled' ELSE 'draft' END,
           approved_at=CASE WHEN p.state='queued' AND NOT ${others} THEN NULL ELSE p.approved_at END,
           error=CASE WHEN p.state='queued' AND ${others} THEN $3 WHEN p.state='queued' THEN $4 ELSE $5 END,
           updated_at=now()
         FROM social_posts was WHERE was.id=p.id AND p.user_id=$1 AND p.payload->'post'->>'accountId'=$2 AND p.state IN ('queued','draft')
         RETURNING p.*, was.state AS was_state`,
        [userId, accountId,
          `${gone}, so this account’s copy was cancelled. The post still goes to its other accounts.`,
          `${gone} before this post went out, and it had no other account to go to. It is kept as a draft: use Duplicate to send it to another account.`,
          `${gone}. Use Duplicate to send this draft to another account.`]));
      await c.query("COMMIT");
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    }
    const queued = posts.filter((p) => p.was_state === "queued");
    const cancelled = queued.filter((p) => p.state === "cancelled").length, drafted = queued.length - cancelled;
    for (const p of queued) await postLog(p, p.state === "cancelled" ? "post.cancelled" : "post.to_draft", "info", p.error, { account: name });
    await socialLog({ userId, businessId: scope, action: "account.disconnected", status: "info", account: name, platform: String(acct.platform),
      detail: `Disconnected${cancelled ? ` · ${cancelled} scheduled post${cancelled === 1 ? "" : "s"} cancelled for this account` : ""}${drafted ? ` · ${drafted} scheduled post${drafted === 1 ? "" : "s"} moved to drafts` : ""}.` });
    await logActivity(req, userId, "social.account_disconnected", { platform: acct.platform });
    return { ok: true, name, cancelled, drafted };
  });
}
