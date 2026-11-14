/**
 * Social Media → Logs: what happened to this workspace's posts and accounts, newest first (table social_log, made in
 * ./schema.ts). Every social action writes one row here — a post created, approved, sent, published or failed, an
 * account connected or asking to be reconnected, a comment answered — with the network's own sentence when it
 * refused something. The writer never throws: a log that cannot be written must never fail the action it describes.
 * It writes on its own pooled connection, so a failed insert cannot poison a transaction the caller has open.
 * Imports nothing but the pool: ./schedule.ts (the AI-free half) may use it.
 */
import { pool } from "../db";

export type SocialLogStatus = "ok" | "error" | "info";
export type SocialLogEntry = {
  userId: number;
  businessId: number | null;
  postId?: string | null;
  /** The account's name as shown, when the caller has it … */
  account?: string | null;
  /** … or its id: the name is then read from the connection's stored account list. */
  accountId?: string | null;
  platform?: string | null;
  /** `post.published`, `account.needs_reconnect`, … — the page has the words (client/src/components/social-logs.tsx). */
  action: string;
  status: SocialLogStatus;
  detail?: string | null;
  /** Skip the row when the same action + post + detail was logged for this workspace within this many minutes
   *  (a poll that fails the same way every minute is one line, not sixty). */
  dedupeMinutes?: number;
};

/** Tests swap the query function (no database needed to prove the writer swallows a failure). */
export const logDeps: {
  query: (text: string, params: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
  /** Told about every line that was really written (not one skipped as a repeat): ./webhooks.ts turns some into events. Must not throw. */
  onWritten?: (e: SocialLogEntry) => void;
} = { query: (text, params) => pool.query(text, params) };

export async function socialLog(e: SocialLogEntry): Promise<void> {
  try {
    const written = await logDeps.query(
      `INSERT INTO social_log(user_id,business_id,post_id,account,platform,action,status,detail)
       SELECT $1,$2,$3::uuid,COALESCE($4::text,(SELECT jsonb_path_query_first(c.accounts,'$[*] ? (@.id == $id)',jsonb_build_object('id',$9::text))->>'name'
         FROM social_connections c WHERE $9::text IS NOT NULL AND c.user_id=$1 AND (c.business_id=$2 OR c.business_id IS NULL) ORDER BY c.business_id NULLS LAST LIMIT 1)),$5,$6,$7,$8
       WHERE $10::int IS NULL OR NOT EXISTS (SELECT 1 FROM social_log l WHERE l.user_id=$1 AND l.business_id IS NOT DISTINCT FROM $2 AND l.action=$6
         AND l.post_id IS NOT DISTINCT FROM $3::uuid AND l.detail IS NOT DISTINCT FROM $8 AND l.created_at>now()-make_interval(mins => $10::int))`,
      [e.userId, e.businessId, e.postId ?? null, e.account?.slice(0, 200) ?? null, e.platform ?? null, e.action.slice(0, 60), e.status,
        e.detail ? String(e.detail).slice(0, 500) : null, e.accountId ?? null, e.dedupeMinutes ?? null],
    );
    if (written?.rowCount) logDeps.onWritten?.(e);
  } catch (err) {
    console.warn("[social] log not written:", (err as Error)?.message);
  }
}

/** A stored post row → its log line (the account's name is looked up from its id). */
export const postLog = (p: any, action: string, status: SocialLogStatus, detail?: string | null, more: Partial<SocialLogEntry> = {}) =>
  socialLog({ userId: p.user_id, businessId: p.business_id ?? null, postId: p.id, accountId: p.payload?.post?.accountId ?? null,
    platform: p.payload?.post?.content?.platform ?? null, action, status, detail, ...more });

/** The start of a post's text, for a log line about a post that may be gone later. */
export const snippet = (text: unknown, max = 120) => { const s = String(text ?? "").replace(/\s+/g, " ").trim(); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };

/** `chu<user>b<business>` (./outstand.ts tenantFor; business 0 = the account-wide connection) → whose log it is. Pure. */
export function tenantOwner(tenant: string): { userId: number; businessId: number | null } | null {
  const m = /^chu(\d{1,10})b(\d{1,10})$/.exec(tenant);
  return m ? { userId: Number(m[1]), businessId: Number(m[2]) || null } : null;
}
/** For the publishing layer, which knows a tenant and not a user. */
export async function socialLogTenant(tenant: string, e: Omit<SocialLogEntry, "userId" | "businessId">): Promise<void> {
  const owner = tenantOwner(tenant);
  if (owner) await socialLog({ ...owner, ...e });
}

export type SocialLogQuery = { status?: string; platform?: string; q?: string; before?: string | null; limit?: number };
/**
 * A page of the log, newest first. `businessId` null = every business of the account. `before` is the id of the last
 * row already shown; `next` is what to send for the page after this one (null at the end). `post_exists` tells the
 * page whether "Open post" still leads somewhere (a deleted draft keeps its log lines).
 */
export async function listSocialLog(userId: number, businessId: number | null, q: SocialLogQuery = {}) {
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 100);
  const { rows } = await logDeps.query(
    `SELECT l.id,l.business_id,l.post_id,l.account,l.platform,l.action,l.status,l.detail,l.created_at,b.business_name,(p.id IS NOT NULL) AS post_exists
     FROM social_log l LEFT JOIN business_locations b ON b.id=l.business_id LEFT JOIN social_posts p ON p.id=l.post_id AND p.user_id=l.user_id
     WHERE l.user_id=$1 AND ($2::int IS NULL OR l.business_id=$2) AND ($3='' OR l.status=$3)
       AND ($4='' OR l.platform=$4 OR ($4='x' AND l.platform='twitter'))
       AND ($5='' OR l.detail ILIKE $6 OR l.action ILIKE $6 OR l.account ILIKE $6)
       AND ($7::bigint IS NULL OR (l.created_at,l.id) < (SELECT c.created_at,c.id FROM social_log c WHERE c.id=$7::bigint AND c.user_id=$1))
     ORDER BY l.created_at DESC,l.id DESC LIMIT $8`,
    [userId, businessId, q.status ?? "", q.platform ?? "", q.q ?? "", `%${q.q ?? ""}%`, q.before ?? null, limit + 1],
  );
  const items = rows.slice(0, limit);
  return { items, next: rows.length > limit ? String(items[items.length - 1].id) : null };
}

export const SOCIAL_LOG_DAYS = 90;
let prunedAt = 0;
/** Retention: rows older than 90 days go. Called from every worker tick; does the work at most once an hour. */
export async function pruneSocialLog(now = Date.now()): Promise<number> {
  if (now - prunedAt < 3_600_000) return 0;
  prunedAt = now;
  try {
    return (await logDeps.query(`DELETE FROM social_log WHERE created_at<now()-make_interval(days => $1::int)`, [SOCIAL_LOG_DAYS])).rowCount ?? 0;
  } catch (err) {
    console.warn("[social] log retention:", (err as Error)?.message);
    return 0;
  }
}
/** Tests only: let the next pruneSocialLog run. */
export const resetSocialLogPrune = () => { prunedAt = 0; };
