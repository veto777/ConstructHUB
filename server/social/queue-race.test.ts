/**
 * "Add to queue" under concurrency: two adds for the same account at the same moment must land on two DIFFERENT
 * slots. ./queue.ts holds the per-user lock (./schedule.ts userLock) from the free-slot lookup to the insert, so a
 * second add either waits on the lock (a 409 "busy", retried here as the caller is told to) and then sees the first
 * add's post — or, without that, reads the same slot as free and takes it too. The pool spy below only staggers
 * timing: both taken-slot lookups run before either insert (the second one answers with what it read, held until
 * the first add's log row shows its insert committed). It changes no logic, so without the lock-held lookup this
 * test fails with both posts on one slot. Runs against the local development database, like suite-db.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { pool } from "../db";
import { QUEUE_PRESETS, upcomingSlots, type QueueSchedule } from "../../shared/social-queue";
import { addToQueue, saveQueueSchedule } from "./queue";
import { SocialError, encryptKey } from "./client";
import { NATIVE_MARK, NativeClient } from "./native";
import { tenantFor } from "./outstand";

describe.skipIf(!process.env.DATABASE_URL)("Add to queue holds the user lock from slot lookup to insert (development database)", () => {
  let userId = 0, businessId = 0;
  const ig = { accountId: "queue-race-ig", platform: "instagram" };
  const schedule = (): QueueSchedule => ({ timezone: "UTC", days: QUEUE_PRESETS[3].days }); // every day 8:00, 12:30 and 18:00
  const request = () => ({ requestId: crypto.randomUUID(), text: "Race fixture post", destinations: [ig], mediaUrls: ["https://constructhub.us/api/files/social/t/photo.jpg"] });

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/constructhub_dev(?:_[a-z0-9]+)?$/.test(url.pathname)) throw new Error("local development database required");
    process.env.SOCIAL_ENCRYPTION_KEY = "ab".repeat(32);
    const { ensureGrowthSchema } = await import("../growth-schema");
    const { ensureGbpSchema } = await import("../gbp/schema");
    const { ensureSocialSchema } = await import("./schema");
    const { ensureAccountEventsSchema } = await import("../account-events");
    await ensureGrowthSchema(); await ensureGbpSchema(); await ensureSocialSchema(); await ensureAccountEventsSchema();
    userId = (await pool.query("INSERT INTO users(email) VALUES('queue-race-'||gen_random_uuid()||'@example.invalid') RETURNING id")).rows[0].id;
    businessId = (await pool.query("INSERT INTO business_locations(user_id,business_name) VALUES($1,'Queue race fixture') RETURNING id", [userId])).rows[0].id;
    const tenant = tenantFor(userId, businessId);
    await pool.query("INSERT INTO social_connections(user_id,business_id,key_enc,accounts) VALUES($1,$2,$3,$4::jsonb)",
      [userId, businessId, encryptKey(NATIVE_MARK + tenant, userId), JSON.stringify([{ id: ig.accountId, platform: ig.platform }])]);
    await pool.query("INSERT INTO social_business_config(user_id,business_id,destinations,connection_hash) VALUES($1,$2,$3::jsonb,$4)",
      [userId, businessId, JSON.stringify([ig]), new NativeClient(tenant).hash]);
    await saveQueueSchedule(userId, businessId, schedule());
  });
  afterAll(async () => {
    await pool.query("DELETE FROM business_locations WHERE id=$1", [businessId]); // its posts and schedule go with it
    await pool.query("DELETE FROM users WHERE id=$1", [userId]);
    await pool.end();
  });

  it("two concurrent adds land on two different slots", async () => {
    // Both taken-slot lookups run before either insert: the first waits for the second (a second and a half is
    // enough when the second add is instead waiting on the user lock), and the second answers with what it read
    // once the first add's log row says its insert committed, plus a moment for it to release the lock.
    const realQuery = pool.query.bind(pool);
    let seen = 0;
    let markSecond!: () => void, markLogged!: () => void;
    const secondLookup = new Promise<void>((r) => (markSecond = r));
    const firstLogged = new Promise<void>((r) => (markLogged = r));
    const spy = vi.spyOn(pool, "query").mockImplementation((async (text: any, params?: any) => {
      const run = () => (realQuery as any)(text, params);
      if (typeof text !== "string") return run();
      if (text.includes("INSERT INTO social_log")) { const out = await run(); markLogged(); return out; }
      if (!text.includes("state='queued'")) return run();
      const mine = ++seen; // re-reading `seen` after the await could take the other request's branch
      const result = await run();
      if (mine === 1) await Promise.race([secondLookup, new Promise((r) => setTimeout(r, 1500))]);
      if (mine === 2) { markSecond(); await Promise.race([firstLogged, new Promise((r) => setTimeout(r, 2000))]); await new Promise((r) => setTimeout(r, 150)); }
      return result;
    }) as any);
    try {
      // A 409 "busy" is the lock doing its job; the caller is told to retry shortly, and so does this.
      const add = async (): Promise<{ posts: any[]; scheduledTime: string | null }> => {
        for (let tries = 0; ; tries++) {
          try { return await addToQueue(userId, businessId, request()); }
          catch (e) {
            if (e instanceof SocialError && e.status === 409 && /busy/.test(e.message) && tries < 30) { await new Promise((r) => setTimeout(r, 100)); continue; }
            throw e;
          }
        }
      };
      const [a, b] = await Promise.all([add(), add()]);
      expect(a.posts).toHaveLength(1);
      expect(b.posts).toHaveLength(1);
      expect(a.scheduledTime).not.toBeNull();
      expect(a.scheduledTime).not.toBe(b.scheduledTime);
      const slots = upcomingSlots(schedule()).map((s) => s.at.toISOString());
      expect(slots).toContain(a.scheduledTime);
      expect(slots).toContain(b.scheduledTime);
      const { rows } = await pool.query("SELECT scheduled_at FROM social_posts WHERE user_id=$1 AND business_id=$2 AND state='queued'", [userId, businessId]);
      expect(rows.map((r) => new Date(r.scheduled_at).toISOString()).sort()).toEqual([a.scheduledTime, b.scheduledTime].sort());
    } finally {
      spy.mockRestore();
    }
  });
});
