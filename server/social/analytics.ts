/**
 * Social Media → Analytics and → Inbox, read from our own tables (never a network call, so both open at once):
 * the published and failed posts (social_posts), each post's latest stored numbers (social_post_metrics, kept fresh by
 * ./metrics.ts) and what each user has already seen of a post's comments (social_inbox_seen).
 * `businessId` null = every business of the account, as in ./log.ts.
 */
import { pool } from "../db";
import { summarize, type AnalyticsRange, type MetricRow } from "../../shared/social-analytics";
import { SocialError } from "./client";

const posted = "COALESCE(p.scheduled_at,p.created_at)";
const text = "p.payload->'post'->'content'->>'text'", platform = "p.payload->'post'->'content'->>'platform'", media = "p.payload->'post'->'content'->'mediaUrls'->>0";
// A post deleted on its network keeps its row without a link (routes.ts DELETE /native/posts/:postId); it has no comments to answer.
const live = "NOT (p.public_url IS NULL AND COALESCE(p.error,'') LIKE 'Deleted on %')";

/** The page's figures for the last `days` days, compared with the `days` before them. Best times are in `timezone`. */
export async function analytics(userId: number, businessId: number | null, days: AnalyticsRange, timezone: string, now = new Date()) {
  const { rows } = await pool.query(
    `SELECT p.id,p.state,p.business_id,l.business_name,${posted} AS posted_at,${platform} AS platform,left(${text},200) AS text,${media} AS media_url,p.public_url,
       m.views,m.likes,m.comments,m.shares,m.saves,m.reach,m.captured_at
     FROM social_posts p LEFT JOIN business_locations l ON l.id=p.business_id AND l.user_id=p.user_id
     LEFT JOIN LATERAL (SELECT * FROM social_post_metrics m WHERE m.post_id=p.id ORDER BY m.captured_on DESC LIMIT 1) m ON true
     WHERE p.user_id=$1 AND ($2::int IS NULL OR p.business_id=$2) AND p.state IN ('published','failed') AND ${posted}>$3::timestamptz-make_interval(days => $4::int)
     ORDER BY posted_at DESC LIMIT 5000`, [userId, businessId, now, days * 2]);
  const metricRows: MetricRow[] = rows.map((r) => ({ id: r.id, state: r.state, platform: r.platform ?? "", at: r.posted_at, text: r.text ?? "", mediaUrl: r.media_url ?? null, publicUrl: r.public_url ?? null,
    businessId: r.business_id, businessName: r.business_name ?? null, views: r.views, likes: r.likes, comments: r.comments, shares: r.shares, saves: r.saves, reach: r.reach }));
  const refreshed = rows.reduce<number>((t, r) => (r.captured_at ? Math.max(t, +new Date(r.captured_at)) : t), 0);
  return { ...summarize(metricRows, days, now, timezone), refreshedAt: refreshed ? new Date(refreshed).toISOString() : null };
}

export type InboxQuery = { platform?: string; account?: string; offset?: number; limit?: number };
/**
 * The Inbox's left pane: published posts, the ones with comments first (latest new comment first), then the rest by
 * date. `unread` = the post has more comments than this user had seen when they last opened it.
 */
export async function inbox(userId: number, businessId: number | null, q: InboxQuery = {}) {
  const limit = Math.min(Math.max(q.limit ?? 30, 1), 100), offset = Math.max(q.offset ?? 0, 0);
  const where = `p.user_id=$1 AND ($2::int IS NULL OR p.business_id=$2) AND p.state='published' AND ${live}
    AND ($3='' OR ${platform}=$3 OR ($3='x' AND ${platform}='twitter')) AND ($4='' OR p.payload->'post'->>'accountId'=$4)`;
  const params = [userId, businessId, q.platform ?? "", q.account ?? ""];
  const { rows } = await pool.query(
    `SELECT p.id,p.business_id,l.business_name,${platform} AS platform,p.payload->'post'->>'accountId' AS account_id,left(${text},240) AS text,${media} AS media_url,p.public_url,
       ${posted} AS posted_at,p.comments_count,p.comments_at,(p.submission_id LIKE 'nat\\_%') AS direct,(COALESCE(p.comments_count,0)>COALESCE(s.seen_comments,0)) AS unread
     FROM social_posts p LEFT JOIN business_locations l ON l.id=p.business_id AND l.user_id=p.user_id
     LEFT JOIN social_inbox_seen s ON s.post_id=p.id AND s.user_id=$1
     WHERE ${where} ORDER BY (COALESCE(p.comments_count,0)>0) DESC,COALESCE(p.comments_at,${posted}) DESC,p.id LIMIT $5 OFFSET $6`, [...params, limit + 1, offset]);
  return { items: rows.slice(0, limit), hasMore: rows.length > limit, unread: await inboxUnread(userId, businessId) };
}
/** How many published posts have comments this user has not seen (the number beside Inbox in the menu). */
export async function inboxUnread(userId: number, businessId: number | null): Promise<number> {
  const { rows: [r] } = await pool.query(
    `SELECT count(*)::int AS n FROM social_posts p LEFT JOIN social_inbox_seen s ON s.post_id=p.id AND s.user_id=$1
     WHERE p.user_id=$1 AND ($2::int IS NULL OR p.business_id=$2) AND p.state='published' AND ${live} AND p.comments_count>COALESCE(s.seen_comments,0)`, [userId, businessId]);
  return r?.n ?? 0;
}
/**
 * Opening a post's comments marks them seen. `own` is sent after the user commented or replied from here: their own
 * comment is counted now, as seen, so it does not come back as "new" when the network's count catches up.
 */
export async function inboxSeen(userId: number, businessId: number | null, postId: string, own = false) {
  const { rows: [r] } = await pool.query(
    `WITH p AS (UPDATE social_posts SET comments_count=CASE WHEN $4 THEN COALESCE(comments_count,0)+1 ELSE comments_count END
       WHERE id=$1 AND user_id=$2 AND ($3::int IS NULL OR business_id=$3) AND state='published' RETURNING id,COALESCE(comments_count,0) AS n)
     INSERT INTO social_inbox_seen(user_id,post_id,seen_comments) SELECT $2,id,n FROM p
     ON CONFLICT(user_id,post_id) DO UPDATE SET seen_comments=EXCLUDED.seen_comments,seen_at=now() RETURNING seen_comments`, [postId, userId, businessId, own]);
  if (!r) throw new SocialError("Post not found", 404);
  return { seen: r.seen_comments as number, unread: await inboxUnread(userId, businessId) };
}
