/**
 * The posting schedule and "Add to queue", the stored post numbers behind Analytics, and the Inbox's unread counts,
 * against the local development database (never production: the same guard as post-actions.test.ts). The pure rules
 * are in queue.test.ts and analytics.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pool } from "../db";
import { NO_SCHEDULE, QUEUE_PRESETS, upcomingSlots, type QueueSchedule } from "../../shared/social-queue";
import { addToQueue, movePost, queueView, saveQueueSchedule } from "./queue";
import { analytics, inbox, inboxSeen, inboxUnread } from "./analytics";
import { METRICS_BATCH, metricsDeps, resetMetricsJob, runMetricsJob } from "./metrics";
import { changePost, nativeRefresh } from "./service";
import { listSocialLog } from "./log";
import { NATIVE_MARK, NativeClient, nativeFinalize, removeNativeAccounts, savePending } from "./native";
import { tenantFor } from "./outstand";
import { encryptKey, SocialError } from "./client";
import type { PostStats } from "./insights";
vi.mock("../email", () => ({ sendWithFallback: vi.fn(async () => ({})) }));

describe.skipIf(!process.env.DATABASE_URL)("queue, stored numbers and inbox (development database)", () => {
  let userId = 0, businessId = 0, tenant = "", fb = "", ig = "";
  const NY = "America/New_York";
  const schedule = (): QueueSchedule => ({ timezone: NY, days: QUEUE_PRESETS[3].days }); // every day 8:00, 12:30 and 18:00
  const fbDest = () => ({ accountId: fb, platform: "facebook", pageId: fb });
  const igDest = () => ({ accountId: ig, platform: "instagram" });
  const photo = "https://constructhub.us/api/files/social/t/photo.jpg";
  const request = (extra: any = {}) => ({ requestId: crypto.randomUUID(), text: "Fixture queue post", destinations: [fbDest()], ...extra });
  const row = async (id: string) => (await pool.query("SELECT * FROM social_posts WHERE id=$1", [id])).rows[0];
  const stat = (s: Partial<PostStats> = {}): PostStats => ({ likes: null, comments: null, shares: null, views: null, reach: null, saves: null, note: null, deleted: false, ...s });
  /** A published post as the worker leaves it, `daysAgo` days old. */
  const published = async (platform: string, daysAgo: number, text: string, more: { state?: string; direct?: boolean } = {}) => {
    const account = platform === "instagram" ? ig : fb;
    const { rows: [p] } = await pool.query(
      `INSERT INTO social_posts(id,user_id,business_id,request_id,destination_key,payload,state,due_at,created_at,submission_id,public_url)
       VALUES(gen_random_uuid(),$1,$2,gen_random_uuid()::text,$3,$4,$5,now(),now()-make_interval(hours => $6::int),$7,$8) RETURNING id`,
      [userId, businessId, `${account}::`, JSON.stringify({ post: { accountId: account, content: { text, mediaUrls: [], platform }, target: { targetType: platform } } }), more.state ?? "published",
        Math.round(daysAgo * 24), `${more.direct === false ? "out" : "nat"}_${crypto.randomUUID()}`, more.state === "failed" ? null : `https://example.com/${platform}/1`]);
    return p.id as string;
  };
  const realStats = metricsDeps.stats;
  afterEach(() => { metricsDeps.stats = realStats; resetMetricsJob(); });

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/constructhub_dev(?:_[a-z0-9]+)?$/.test(url.pathname)) throw new Error("local development database required");
    process.env.SOCIAL_ENCRYPTION_KEY = "ab".repeat(32);
    const { ensureGrowthSchema } = await import("../growth-schema");
    const { ensureGbpSchema } = await import("../gbp/schema");
    const { ensureSocialSchema } = await import("./schema");
    const { ensureAccountEventsSchema } = await import("../account-events");
    await ensureGrowthSchema(); await ensureGbpSchema(); await ensureSocialSchema(); await ensureAccountEventsSchema();
    userId = (await pool.query("INSERT INTO users(email) VALUES('social-suite-'||gen_random_uuid()||'@example.invalid') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO subscriptions(user_id,plan,status) VALUES($1,'pro','active')", [userId]);
    businessId = (await pool.query("INSERT INTO business_locations(user_id,business_name) VALUES($1,'Queue fixture roofing') RETURNING id", [userId])).rows[0].id;
    tenant = tenantFor(userId, null);
    await pool.query("INSERT INTO social_connections(user_id,key_enc,accounts,business_id) VALUES($1,$2,'[]',NULL)", [userId, encryptKey(NATIVE_MARK + tenant, userId)]);
    const session = await savePending(tenant, userId, "facebook", [{ id: "9100001", name: "Queue Page", token: "PAGE_TOKEN", picture: null, ig: { id: "9100002", username: "queuegram", picture: null } }]);
    expect(await nativeFinalize(session, tenant, userId, ["9100001"])).toBe(2);
    const { accounts } = await nativeRefresh(userId, null);
    fb = accounts.find((a) => a.platform === "facebook")!.id; ig = accounts.find((a) => a.platform === "instagram")!.id;
    // The business posts to both accounts of the account-wide connection (what Accounts → Map accounts saves).
    await pool.query("INSERT INTO social_business_config(user_id,business_id,destinations,connection_hash) VALUES($1,$2,$3::jsonb,$4)",
      [userId, businessId, JSON.stringify([fbDest(), igDest()]), new NativeClient(tenant).hash]);
  });
  afterAll(async () => {
    await removeNativeAccounts(tenant);
    await pool.query("DELETE FROM business_locations WHERE id=$1", [businessId]); // its posts, schedule, numbers and seen marks go with it
    await pool.query("DELETE FROM subscriptions WHERE user_id=$1", [userId]);
    await pool.query("DELETE FROM users WHERE id=$1", [userId]);
    await pool.end();
  });

  it("says so when the business has no posting schedule yet", async () => {
    await expect(addToQueue(userId, businessId, request())).rejects.toMatchObject({ status: 409, message: NO_SCHEDULE });
    expect(await queueView(userId, businessId)).toMatchObject({ schedule: null, upcoming: [], next: [] });
    expect((await pool.query("SELECT count(*)::int n FROM social_posts WHERE user_id=$1", [userId])).rows[0].n).toBe(0);
  });

  it("saves the schedule sorted, and refuses another account's business", async () => {
    const saved = await saveQueueSchedule(userId, businessId, { timezone: NY, days: schedule().days.map((d) => d.slice().reverse()) });
    expect(saved.days[0].map((s) => s.time)).toEqual(["08:00", "12:30", "18:00"]);
    await expect(saveQueueSchedule(userId + 1_000_000, businessId, schedule())).rejects.toMatchObject({ status: 404 });
    await expect(saveQueueSchedule(userId, businessId, { timezone: "Nowhere/Land", days: schedule().days })).rejects.toThrow();
    const view = await queueView(userId, businessId, { days: 2 });
    expect(view.schedule).toEqual(saved);
    expect(view.next).toHaveLength(3);
    expect(view.upcoming.every((s) => s.free)).toBe(true);
    expect(view.upcoming.map((s) => s.at)).toEqual(upcomingSlots(saved, Date.now(), 2).map((s) => s.at.toISOString()));
    expect((await listSocialLog(userId, businessId, { limit: 100 })).items.find((l: any) => l.action === "queue.schedule_saved")?.detail).toBe(`21 posting times a week · ${NY}`);
  });

  it("Add to queue gives each post the next time its accounts are free", async () => {
    const slots = upcomingSlots(schedule()).map((s) => s.at.toISOString());
    const first = await addToQueue(userId, businessId, request());
    expect(first.scheduledTime).toBe(slots[0]);
    expect(first.posts).toHaveLength(1);
    expect(first.posts[0]).toMatchObject({ state: "queued", business_id: businessId });
    expect(new Date(first.posts[0].scheduled_at).toISOString()).toBe(slots[0]);
    expect(new Date(first.posts[0].due_at).toISOString()).toBe(slots[0]);           // the worker sends it then, like any scheduled post
    // The same Page again: the next time. Instagram alone: the first time is still free for it. Both: the first time free for both.
    const second = await addToQueue(userId, businessId, request());
    expect(second.scheduledTime).toBe(slots[1]);
    const insta = await addToQueue(userId, businessId, request({ destinations: [igDest()], mediaUrls: [photo] }));
    expect(insta.scheduledTime).toBe(slots[0]);
    const both = await addToQueue(userId, businessId, request({ destinations: [fbDest(), igDest()], mediaUrls: [photo] }));
    expect(both.scheduledTime).toBe(slots[2]);
    expect(both.posts).toHaveLength(2);
    // The Calendar's read: the three taken times are flagged, and "next" starts after them.
    const view = await queueView(userId, businessId, { days: 3 });
    expect(view.upcoming.slice(0, 4).map((s) => s.free)).toEqual([false, false, false, true]);
    expect(view.next[0].at).toBe(slots[3]);
    expect((await listSocialLog(userId, businessId, { limit: 100 })).items.filter((l: any) => l.post_id === first.posts[0].id).map((l: any) => l.action)).toEqual(["post.scheduled"]);
  });

  it("the same request sent again returns the same posts at the same time, never a second slot", async () => {
    const body = request();
    const a = await addToQueue(userId, businessId, body), b = await addToQueue(userId, businessId, body);
    expect(b.scheduledTime).toBe(a.scheduledTime);
    expect(b.posts.map((p: any) => p.id)).toEqual(a.posts.map((p: any) => p.id));
    // The same id with other words is a different post: refused, as New post refuses it.
    await expect(addToQueue(userId, businessId, { ...body, text: "Something else" })).rejects.toMatchObject({ status: 409 });
    await changePost(userId, a.posts[0].id, "cancel", undefined, businessId);
  });

  it("a cancelled post gives its time back", async () => {
    const before = (await queueView(userId, businessId)).next[0].at;
    const { posts: [p], scheduledTime } = await addToQueue(userId, businessId, request());
    expect(scheduledTime).toBe(before);
    expect((await queueView(userId, businessId)).next[0].at).not.toBe(before);
    await changePost(userId, p.id, "cancel", undefined, businessId);
    expect((await queueView(userId, businessId)).next[0].at).toBe(before);
  });

  it("moves a scheduled post to a free slot or any future time, and refuses a time its account already has", async () => {
    const slots = upcomingSlots(schedule()).map((s) => s.at.toISOString());
    const { rows } = await pool.query("SELECT id,scheduled_at FROM social_posts WHERE user_id=$1 AND state='queued' AND payload->'post'->'content'->>'platform'='facebook' ORDER BY scheduled_at,created_at", [userId]);
    const [one, two] = rows;
    await expect(movePost(userId, businessId, two.id, { scheduledTime: new Date(one.scheduled_at).toISOString() })).rejects.toMatchObject({ status: 409 });
    const free = slots[10];
    const moved = await movePost(userId, businessId, two.id, { scheduledTime: free });
    expect(new Date(moved.scheduled_at).toISOString()).toBe(free);
    expect(new Date(moved.due_at).toISOString()).toBe(free);
    expect(moved.state).toBe("queued");
    const custom = new Date(Date.now() + 3 * 86_400_000 + 7 * 60_000).toISOString();
    expect(new Date((await movePost(userId, businessId, two.id, { scheduledTime: custom })).scheduled_at).toISOString()).toBe(custom);
    await expect(movePost(userId, businessId, two.id, { scheduledTime: new Date(Date.now() - 60_000).toISOString() })).rejects.toMatchObject({ status: 400 });
    await expect(movePost(userId, businessId, two.id, { scheduledTime: "tomorrow" })).rejects.toThrow();
    await expect(movePost(userId + 1_000_000, businessId, two.id, { scheduledTime: free })).rejects.toMatchObject({ status: 404 });
    const draft = await published("facebook", 0, "Not scheduled", { state: "draft" });
    await expect(movePost(userId, businessId, draft, { scheduledTime: free })).rejects.toMatchObject({ status: 409 });
    await pool.query("DELETE FROM social_posts WHERE id=$1", [draft]);
    expect((await listSocialLog(userId, businessId, { limit: 100 })).items.filter((l: any) => l.post_id === two.id && l.action === "post.rescheduled")).toHaveLength(2);
  });

  it("stores each published post's numbers once, then leaves the post alone for six hours", async () => {
    await pool.query("DELETE FROM social_posts WHERE user_id=$1", [userId]);
    const a = await published("facebook", 1, "Yesterday's roof"), b = await published("instagram", 3, "Siding before and after");
    const x = await published("x", 2, "On X"), old = await published("facebook", 45, "Six weeks ago"), other = await published("facebook", 2, "Through another provider", { direct: false });
    const asked: string[] = [];
    const numbers: Record<string, PostStats> = { [a]: stat({ likes: 30, comments: 3, shares: 1, reach: 300 }), [b]: stat({ views: 500, likes: 10, comments: 0, saves: 4 }), [old]: stat({ likes: 2, comments: 1 }) };
    const submissions = new Map((await pool.query("SELECT id,submission_id FROM social_posts WHERE user_id=$1", [userId])).rows.map((r) => [r.submission_id, r.id]));
    metricsDeps.stats = async (_client, submissionId) => { const id = submissions.get(submissionId)!; asked.push(id); return numbers[id]; };
    expect(await runMetricsJob(undefined, { onlyUser: userId })).toBe(3);
    expect(asked).toEqual([a, b, old]);                               // newest first; X is never asked, nor a post that is not ours to read
    expect(await runMetricsJob(undefined, { onlyUser: userId })).toBe(0);   // at most once every five minutes
    resetMetricsJob();
    expect(await runMetricsJob(undefined, { onlyUser: userId, force: true })).toBe(0);  // and each post at most every six hours
    expect(asked).toHaveLength(3);
    expect(await row(a)).toMatchObject({ comments_count: 3 });
    expect((await row(a)).comments_at).not.toBeNull();
    expect((await row(b)).comments_at).toBeNull();                    // no comments: nothing happened yet
    expect((await row(x)).metrics_checked_at).toBeNull();
    expect((await row(other)).metrics_checked_at).toBeNull();
    // Six hours on, the recent posts are read again (same day: the row is replaced) and the old one is not.
    await pool.query("UPDATE social_posts SET metrics_checked_at=now()-interval '7 hours' WHERE user_id=$1 AND metrics_checked_at IS NOT NULL", [userId]);
    numbers[a] = stat({ likes: 31, comments: 5, shares: 1, reach: 320 });
    asked.length = 0;
    expect(await runMetricsJob(undefined, { onlyUser: userId, force: true })).toBe(2);
    expect(asked).toEqual([a, b]);
    const { rows: stored } = await pool.query("SELECT post_id,views,likes,comments,reach FROM social_post_metrics WHERE post_id=ANY($1::uuid[]) ORDER BY likes DESC", [[a, b, old]]);
    expect(stored).toEqual([{ post_id: a, views: null, likes: 31, comments: 5, reach: 320 }, { post_id: b, views: 500, likes: 10, comments: 0, reach: null }, { post_id: old, views: null, likes: 2, comments: 1, reach: null }]);
  });

  it("a network that says slow down is left for an hour; any other failure waits six; a deleted post is not asked again", async () => {
    await pool.query("DELETE FROM social_posts WHERE user_id=$1", [userId]);
    const a = await published("facebook", 1, "A"), b = await published("facebook", 2, "B"), c = await published("instagram", 3, "C"), d = await published("instagram", 4, "D");
    const submissions = new Map((await pool.query("SELECT id,submission_id FROM social_posts WHERE user_id=$1", [userId])).rows.map((r) => [r.submission_id, r.id]));
    const asked: string[] = [];
    metricsDeps.stats = async (_client, submissionId) => {
      const id = submissions.get(submissionId)!; asked.push(id);
      if (id === a) throw new SocialError("Facebook is limiting how often we read stats", 429);
      if (id === c) throw new Error("socket hang up");
      return stat({ deleted: true });
    };
    expect(await runMetricsJob(undefined, { onlyUser: userId, force: true })).toBe(1);   // only D answered; the tick never sees an error
    expect(asked).toEqual([a, c, d]);                                 // B is Facebook too: not asked after Facebook said slow down
    const wait = async (id: string) => Math.round((+new Date((await row(id)).metrics_checked_at) + 6 * 3_600_000 - Date.now()) / 3_600_000);
    expect(await wait(a)).toBe(1); expect(await wait(b)).toBe(1); expect(await wait(c)).toBe(6);
    expect(await wait(d)).toBeGreaterThan(24 * 365);
    expect((await pool.query("SELECT count(*)::int n FROM social_post_metrics WHERE post_id=ANY($1::uuid[])", [[a, b, c, d]])).rows[0].n).toBe(0);
  });

  it("reads a small batch per run", async () => {
    await pool.query("DELETE FROM social_posts WHERE user_id=$1", [userId]);
    for (let i = 0; i < METRICS_BATCH + 3; i++) await published("facebook", 1 + i / 10, `Post ${i}`);
    metricsDeps.stats = async () => stat({ likes: 1 });
    expect(await runMetricsJob(undefined, { onlyUser: userId, force: true })).toBe(METRICS_BATCH);
    expect(await runMetricsJob(undefined, { onlyUser: userId, force: true })).toBe(3);
  });

  it("Analytics adds up the stored numbers for the period and the one before, one business or all", async () => {
    await pool.query("DELETE FROM social_posts WHERE user_id=$1", [userId]);
    const a = await published("facebook", 1, "This week"), b = await published("instagram", 3, "Also this week"), c = await published("facebook", 10, "Last week");
    await published("facebook", 2, "Failed", { state: "failed" }); await published("x", 2, "On X");
    const numbers: Record<string, PostStats> = { [a]: stat({ likes: 30, comments: 3, shares: 1, reach: 300 }), [b]: stat({ views: 500, likes: 10, comments: 0, saves: 4 }), [c]: stat({ views: 200, likes: 20, comments: 1, shares: 1 }) };
    const submissions = new Map((await pool.query("SELECT id,submission_id FROM social_posts WHERE user_id=$1", [userId])).rows.map((r) => [r.submission_id, r.id]));
    metricsDeps.stats = async (_client, submissionId) => numbers[submissions.get(submissionId)!];
    expect(await runMetricsJob(undefined, { onlyUser: userId, force: true })).toBe(3);
    const week = await analytics(userId, businessId, 7, NY);
    expect(week.current).toMatchObject({ published: 3, failed: 1, views: 800, likes: 40, comments: 3, shares: 1, successRate: 75, measured: 2 });
    expect(week.previous).toMatchObject({ published: 1, views: 200, likes: 20 });
    expect(week.change).toMatchObject({ published: 200, views: 300, likes: 100, comments: 200, shares: 0 });
    expect(week.byNetwork.map((n) => [n.platform, n.published, n.readable])).toEqual([["instagram", 1, true], ["facebook", 1, true], ["x", 1, false]]);
    expect(week.top.map((t) => [t.id, t.views, t.engagement, t.businessName])).toEqual([[b, 500, 14, "Queue fixture roofing"], [a, 300, 34, "Queue fixture roofing"]]);
    expect(week.refreshedAt).not.toBeNull();
    expect((await analytics(userId, null, 30, NY)).current).toMatchObject({ published: 4, views: 1000 });   // every business of the account
    expect((await analytics(userId + 1_000_000, null, 30, NY)).current).toMatchObject({ published: 0, views: null });
  });

  it("the Inbox lists posts with comments first, counts the unread ones per user, and clears them when opened", async () => {
    // "Last week" got its comment an hour before "This week" got its three.
    await pool.query("UPDATE social_posts SET comments_at=now()-interval '1 hour' WHERE user_id=$1 AND payload->'post'->'content'->>'text'='Last week'", [userId]);
    const { items, unread } = await inbox(userId, businessId);
    // Posts with comments first, the latest new comment on top; then the posts without any, newest first.
    expect(items.map((p: any) => [p.text, p.comments_count, p.unread])).toEqual([["This week", 3, true], ["Last week", 1, true], ["On X", null, false], ["Also this week", 0, false]]);
    expect(unread).toBe(2);
    expect(await inboxUnread(userId, null)).toBe(2);
    expect(items.every((p: any) => p.direct)).toBe(true);
    expect((await inbox(userId, businessId, { platform: "instagram" })).items.map((p: any) => p.text)).toEqual(["Also this week"]);
    expect((await inbox(userId, businessId, { account: fb })).items).toHaveLength(3);
    const top = items[0].id;
    expect(await inboxSeen(userId, businessId, top)).toEqual({ seen: 3, unread: 1 });
    expect((await inbox(userId, businessId)).items[0]).toMatchObject({ id: top, unread: false });
    // Another user of the same account data has not seen it (seen is per user): nothing of theirs is stored yet.
    expect((await pool.query("SELECT count(*)::int n FROM social_inbox_seen WHERE post_id=$1", [top])).rows[0].n).toBe(1);
    // A reply from here counts at once, as seen: the network's count catching up is not "new".
    expect(await inboxSeen(userId, businessId, top, true)).toEqual({ seen: 4, unread: 1 });
    const submissions = new Map((await pool.query("SELECT id,submission_id FROM social_posts WHERE user_id=$1", [userId])).rows.map((r) => [r.submission_id, r.id]));
    await pool.query("UPDATE social_posts SET metrics_checked_at=now()-interval '7 hours' WHERE id=$1", [top]);
    let count = 4;
    metricsDeps.stats = async (_client, submissionId) => (submissions.get(submissionId) === top ? stat({ likes: 30, comments: count }) : stat());
    await runMetricsJob(undefined, { onlyUser: userId, force: true });
    expect((await inbox(userId, businessId)).items[0]).toMatchObject({ id: top, comments_count: 4, unread: false });
    // Somebody else comments: unread again, and the post is the latest activity.
    count = 5; await pool.query("UPDATE social_posts SET metrics_checked_at=now()-interval '7 hours' WHERE id=$1", [top]); resetMetricsJob();
    await runMetricsJob(undefined, { onlyUser: userId, force: true });
    expect((await inbox(userId, businessId)).items[0]).toMatchObject({ id: top, comments_count: 5, unread: true });
    await inboxSeen(userId, businessId, top);
    // Two comments are deleted on the network, then one arrives: it still counts as new.
    count = 3; await pool.query("UPDATE social_posts SET metrics_checked_at=now()-interval '7 hours' WHERE id=$1", [top]); resetMetricsJob();
    await runMetricsJob(undefined, { onlyUser: userId, force: true });
    expect((await inbox(userId, businessId)).items[0]).toMatchObject({ comments_count: 3, unread: false });
    count = 4; await pool.query("UPDATE social_posts SET metrics_checked_at=now()-interval '7 hours' WHERE id=$1", [top]); resetMetricsJob();
    await runMetricsJob(undefined, { onlyUser: userId, force: true });
    expect((await inbox(userId, businessId)).items[0]).toMatchObject({ comments_count: 4, unread: true });
    await expect(inboxSeen(userId + 1_000_000, null, top)).rejects.toMatchObject({ status: 404 });
    // A post deleted on its network leaves the Inbox.
    await pool.query("UPDATE social_posts SET public_url=NULL,error='Deleted on Facebook from ConstructHUB on 11/14/2026.' WHERE id=$1", [top]);
    expect((await inbox(userId, businessId)).items.map((p: any) => p.id)).not.toContain(top);
    expect(await inboxUnread(userId, businessId)).toBe(1);
  });
});
