/**
 * The posting schedule and its queue (Social Media → Calendar → Posting schedule, and "Add to queue" under New post).
 * A business keeps one weekly schedule (table social_slots, made in ./schema.ts; the shape and the time math are
 * shared/social-queue.ts). "Add to queue" gives a post the next time in that schedule that none of its destinations
 * already has a scheduled post on, up to 60 days ahead, and then schedules it the ordinary way (./schedule.ts
 * createPosts) — so a queued post is a scheduled post like any other: the worker, Posts and the Calendar need nothing new.
 * Imports no AI module (like ./schedule.ts).
 */
import { z } from "zod";
import { pool } from "../db";
import { postSchema } from "../../shared/social";
import { NO_SCHEDULE, QUEUE_FULL, QUEUE_LOOKAHEAD_DAYS, nextFreeSlot, queueProblem, queueScheduleSchema, slotCount, upcomingSlots, type QueueSchedule, type TakenSlot } from "../../shared/social-queue";
import { SocialError } from "./client";
import { createPosts, createPostsLocked, ownedBusiness, userLock } from "./schedule";
import { postLog, snippet, socialLog } from "./log";

/** What "the same destination" means for a slot: the network, the account and its Page (a board or subreddit is not told apart). */
export const slotDestination = (d: { platform: string; accountId: string; pageId?: string | null }) => [d.platform === "twitter" ? "x" : d.platform, d.accountId, d.pageId || ""].join(":");
const payloadDestination = (payload: any) => slotDestination({ platform: payload?.post?.content?.platform ?? "", accountId: payload?.post?.accountId ?? "", pageId: payload?.post?.target?.pageId });

export async function queueSchedule(userId: number, businessId: number): Promise<QueueSchedule | null> {
  const { rows: [r] } = await pool.query("SELECT schedule FROM social_slots WHERE user_id=$1 AND business_id=$2", [userId, businessId]);
  const parsed = r ? queueScheduleSchema.safeParse(r.schedule) : null;
  return parsed?.success ? parsed.data : null;
}
/** The scheduled posts of a business still to go out, as taken times. */
async function takenSlots(userId: number, businessId: number, except?: string): Promise<TakenSlot[]> {
  const { rows } = await pool.query(
    "SELECT id,scheduled_at,payload FROM social_posts WHERE user_id=$1 AND business_id=$2 AND state='queued' AND scheduled_at IS NOT NULL AND scheduled_at>now()-interval '1 minute' LIMIT 5000", [userId, businessId]);
  return rows.filter((p) => p.id !== except).map((p) => ({ at: +new Date(p.scheduled_at), destination: payloadDestination(p.payload) }));
}

/**
 * The Calendar's and the Overview's read: the schedule (null until one is saved), the timezone a new one starts with
 * (the business's auto-mode timezone when it has one), every slot from `from` for `days` days with whether a scheduled
 * post already sits on it, and the next three free ones in the whole look-ahead.
 */
export async function queueView(userId: number, businessId: number, opts: { from?: Date; days?: number } = {}) {
  const schedule = await queueSchedule(userId, businessId);
  const { rows: [auto] } = await pool.query("SELECT settings->>'timezone' AS timezone FROM social_settings WHERE user_id=$1 AND business_id=$2", [userId, businessId]);
  if (!schedule || !slotCount(schedule)) return { schedule, timezone: auto?.timezone ?? null, upcoming: [], next: [] };
  const now = Date.now(), from = Math.max(+(opts.from ?? now), now);
  const at = new Set((await takenSlots(userId, businessId)).map((t) => t.at));
  const flag = (s: ReturnType<typeof upcomingSlots>[number]) => ({ at: s.at.toISOString(), time: s.time, platforms: s.platforms ?? null, free: !at.has(+s.at) });
  return {
    schedule, timezone: auto?.timezone ?? null,
    upcoming: upcomingSlots(schedule, from, Math.min(Math.max(opts.days ?? 7, 1), QUEUE_LOOKAHEAD_DAYS)).slice(0, 400).map(flag),
    next: upcomingSlots(schedule, now).filter((s) => !at.has(+s.at)).slice(0, 3).map(flag),
  };
}

export async function saveQueueSchedule(userId: number, businessId: number, raw: unknown): Promise<QueueSchedule> {
  await ownedBusiness(userId, businessId);
  const input = queueScheduleSchema.parse(raw);
  const schedule: QueueSchedule = { timezone: input.timezone, days: input.days.map((d) => d.slice().sort((a, b) => a.time.localeCompare(b.time))) };
  await pool.query(`INSERT INTO social_slots(business_id,user_id,schedule) VALUES($1,$2,$3)
    ON CONFLICT(business_id) DO UPDATE SET schedule=$3,user_id=$2,updated_at=now()`, [businessId, userId, JSON.stringify(schedule)]);
  const n = slotCount(schedule);
  await socialLog({ userId, businessId, action: "queue.schedule_saved", status: "info", detail: n ? `${n} posting time${n === 1 ? "" : "s"} a week · ${schedule.timezone}` : "The posting schedule was cleared." });
  return schedule;
}

/** The composer's post without a time or a draft flag: the queue picks the time. */
export const queueAddSchema = postSchema.omit({ scheduledTime: true, draft: true });
/**
 * "Add to queue". The same request id sent again (a retry after a lost answer) returns the posts it made the first
 * time, at the time they were given then — never a second slot.
 */
export async function addToQueue(userId: number, businessId: number, raw: unknown) {
  const input = queueAddSchema.parse(raw);
  await ownedBusiness(userId, businessId);
  const { rows: [again] } = await pool.query("SELECT scheduled_at FROM social_posts WHERE user_id=$1 AND business_id=$2 AND request_id=$3 LIMIT 1", [userId, businessId, input.requestId]);
  if (again) {
    const scheduledTime = again.scheduled_at ? new Date(again.scheduled_at).toISOString() : undefined;
    return { posts: await createPosts(userId, { ...input, ...(scheduledTime ? { scheduledTime } : {}) }, businessId), scheduledTime: scheduledTime ?? null };
  }
  const schedule = await queueSchedule(userId, businessId);
  const problem = queueProblem(schedule, input.destinations);
  if (problem) throw new SocialError(problem, 409);
  // Slot lookup and insert under one hold of the user lock: without that, two concurrent adds can both read the
  // same slot as free and then both insert at it. createPostsLocked never takes the lock itself (no nesting).
  return userLock(userId, async (c) => {
    const slot = nextFreeSlot(schedule!, input.destinations.map((d) => ({ platform: d.platform, key: slotDestination(d) })), await takenSlots(userId, businessId));
    if (!slot) throw new SocialError(QUEUE_FULL, 409);
    const scheduledTime = slot.at.toISOString();
    return { posts: await createPostsLocked(c, userId, { ...input, scheduledTime, draft: false }, businessId), scheduledTime };
  });
}

export const moveBody = z.object({ scheduledTime: z.string().datetime({ offset: true }) }).strict();
/**
 * The Calendar's "Move": a scheduled post goes to another free slot or to any future time. A time one of the post's
 * destinations already has a scheduled post on is refused — two posts to one account in the same minute is never
 * what was meant.
 */
export async function movePost(userId: number, businessId: number | null, id: string, raw: unknown) {
  const at = new Date(moveBody.parse(raw).scheduledTime);
  return userLock(userId, async () => {
    const { rows: [p] } = await pool.query("SELECT * FROM social_posts WHERE id=$1 AND user_id=$2 AND business_id IS NOT DISTINCT FROM $3", [id, userId, businessId]);
    if (!p) throw new SocialError("Post not found", 404);
    if (p.state !== "queued") throw new SocialError("Only a scheduled post can be moved. Move it to drafts or duplicate it instead.", 409);
    if (+at < Date.now() + 60_000) throw new SocialError("Choose a time at least a minute from now.");
    if (p.business_id !== null && (await takenSlots(userId, p.business_id, p.id)).some((t) => t.at === +at && t.destination === payloadDestination(p.payload)))
      throw new SocialError("This account already has a post scheduled for that exact time. Pick another time.", 409);
    const { rows: [r] } = await pool.query("UPDATE social_posts SET scheduled_at=$3,due_at=$3,updated_at=now() WHERE id=$1 AND user_id=$2 AND state='queued' RETURNING *", [id, userId, at]);
    if (!r) throw new SocialError("This post is already being sent.", 409);
    await postLog(r, "post.rescheduled", "ok", `Moved to ${at.toISOString()}${p.scheduled_at ? ` · was ${new Date(p.scheduled_at).toISOString()}` : ""} · ${snippet(r.payload?.post?.content?.text, 80)}`);
    return r;
  });
}
export { NO_SCHEDULE };
