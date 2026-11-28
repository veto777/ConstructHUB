/**
 * The numbers behind Social Media → Analytics and the Inbox's comment counts, kept in our own database so those pages
 * open at once instead of asking every network on every visit.
 *
 * runMetricsJob is called from the social worker's tick and reads a few published posts' numbers through the same
 * code a post's own stats use (./insights.ts postStats), storing one row per post per day (social_post_metrics) and
 * the comment count on the post (social_posts.comments_count / comments_at — what the Inbox sorts and counts by).
 * It is gentle on purpose:
 *   - it does its work at most once every 5 minutes, 8 posts at a time, newest first;
 *   - a post is read at most every 6 hours, and only for 30 days after it went out (a post from before this job
 *     existed is read once, up to 180 days back, so Analytics has something to compare with);
 *   - networks that only answer "see it on the network" (shared/social-analytics.ts STATS_ON_NETWORK) are never asked;
 *   - a network that says "slow down" is left alone for an hour; any other failure waits the usual 6 hours;
 *   - nothing here ever throws into the worker's tick.
 */
import { pool } from "../db";
import { STATS_ON_NETWORK } from "../../shared/social-analytics";
import { usersWithModule } from "../entitlements";
import { SocialError } from "./client";
import { NativeClient } from "./native";
import { postStats, type PostStats } from "./insights";
import { clientFactory, connection, type ClientFactory } from "./schedule";

export const METRICS_EVERY_HOURS = 6, METRICS_BATCH = 8, METRICS_PAUSE_MS = 5 * 60_000, METRICS_DAYS = 30, METRICS_BACKFILL_DAYS = 180;
/** Tests swap the reader (no network needed) and the clock. */
export const metricsDeps = { stats: postStats as (client: NativeClient, submissionId: string) => Promise<PostStats>, now: () => Date.now() };
let lastRun = 0, running = false;
/** Tests only: let the next runMetricsJob run. */
export const resetMetricsJob = () => { lastRun = 0; running = false; };

const int = (v: number | null) => (v === null ? null : Math.max(0, Math.min(Math.round(v), 2_147_483_647)));
const posted = "COALESCE(p.scheduled_at,p.created_at)";
/** The posts whose numbers are due: never-read first, then the one read longest ago (every post gets its turn however many there are), newest first among equals. */
export const METRICS_DUE_SQL = `SELECT p.id,p.user_id,p.business_id,p.submission_id,p.payload->'post'->'content'->>'platform' AS platform FROM social_posts p
  WHERE p.state='published' AND p.submission_id LIKE 'nat\\_%' AND NOT (p.payload->'post'->'content'->>'platform' = ANY($1::text[]))
    AND (p.metrics_checked_at IS NULL OR p.metrics_checked_at<now()-make_interval(hours => $2::int))
    AND (${posted}>now()-make_interval(days => $3::int) OR (p.metrics_checked_at IS NULL AND ${posted}>now()-make_interval(days => $4::int)))
    AND ($6::int IS NULL OR p.user_id=$6)
  ORDER BY p.metrics_checked_at ASC NULLS FIRST, ${posted} DESC LIMIT $5`;

/** Store what a network answered for one post: today's row, and the comment count the Inbox reads. */
export async function saveMetrics(postId: string, s: PostStats) {
  // A post deleted on its network has no numbers to come: it is not asked again.
  if (s.deleted) { await pool.query("UPDATE social_posts SET metrics_checked_at=now()+interval '100 years' WHERE id=$1", [postId]); return; }
  await pool.query(
    `INSERT INTO social_post_metrics(post_id,captured_on,views,likes,comments,shares,saves,reach,note) VALUES($1,(now() AT TIME ZONE 'UTC')::date,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT(post_id,captured_on) DO UPDATE SET views=$2,likes=$3,comments=$4,shares=$5,saves=$6,reach=$7,note=$8,captured_at=now()`,
    [postId, int(s.views), int(s.likes), int(s.comments), int(s.shares), int(s.saves), int(s.reach), s.note?.slice(0, 300) ?? null]);
  const comments = int(s.comments);
  // comments_at moves only when the count goes up: that is the Inbox's "latest activity".
  await pool.query(
    `UPDATE social_posts SET metrics_checked_at=now(),comments_count=COALESCE($2::int,comments_count),
       comments_at=CASE WHEN $2::int>COALESCE(comments_count,0) THEN now() ELSE comments_at END WHERE id=$1`, [postId, comments]);
  // Comments were deleted on the network: nobody has "seen" more comments than there are, or the next one would not count as new.
  if (comments !== null) await pool.query("UPDATE social_inbox_seen SET seen_comments=$2 WHERE post_id=$1 AND seen_comments>$2", [postId, comments]);
}

/** Returns how many posts were read. Never throws. */
export async function runMetricsJob(make: ClientFactory = clientFactory, opts: { force?: boolean; /** Tests: one account's posts only. */ onlyUser?: number } = {}): Promise<number> {
  const now = metricsDeps.now();
  if (running || (!opts.force && now - lastRun < METRICS_PAUSE_MS)) return 0;
  running = true; lastRun = now;
  let read = 0;
  try {
    const { rows } = await pool.query(METRICS_DUE_SQL, [[...STATS_ON_NETWORK], METRICS_EVERY_HOURS, METRICS_DAYS, METRICS_BACKFILL_DAYS, METRICS_BATCH, opts.onlyUser ?? null]);
    if (!rows.length) return 0;
    const entitled = await usersWithModule([...new Set(rows.map((r) => r.user_id as number))], "socialPublishing");
    const later = (id: string, hours = METRICS_EVERY_HOURS) => pool.query("UPDATE social_posts SET metrics_checked_at=now()-make_interval(hours => $2::int) WHERE id=$1", [id, METRICS_EVERY_HOURS - hours]);
    const clients = new Map<string, NativeClient | null>();
    const limited = new Set<string>();
    for (const p of rows) {
      const scope = `${p.user_id}:${p.business_id ?? 0}`;
      try {
        // A paused plan, a connection that is gone or not ours: nothing to read now; look again in 6 hours.
        if (!entitled.has(p.user_id)) { await later(p.id); continue; }
        if (!clients.has(scope)) clients.set(scope, await connection(p.user_id, make, p.business_id).then((c) => (c.client instanceof NativeClient ? c.client : null), () => null));
        const client = clients.get(scope);
        if (!client) { await later(p.id); continue; }
        // The network asked us to slow down on an earlier post of this run: its other posts wait an hour too.
        if (limited.has(`${scope}:${p.platform}`)) { await later(p.id, 1); continue; }
        await saveMetrics(p.id, await metricsDeps.stats(client, p.submission_id));
        read++;
      } catch (e) {
        const rate = e instanceof SocialError && e.status === 429;
        if (rate) limited.add(`${scope}:${p.platform}`);
        await later(p.id, rate ? 1 : METRICS_EVERY_HOURS).catch(() => {});
      }
    }
  } catch (e) {
    console.warn("[social] metrics refresh:", (e as Error)?.message);
  } finally {
    running = false;
  }
  return read;
}
