/**
 * The routes of the posting schedule / queue (./queue.ts), Analytics and the Inbox (./analytics.ts). Registered from
 * ./routes.ts with its own `route` wrapper, so each one is signed in, on a plan with Social Media, rate limited and
 * scoped to a business the account owns like every other /api/social route.
 */
import type { Request, Response } from "express";
import { z } from "zod";
import { ANALYTICS_RANGES, type AnalyticsRange } from "../../shared/social-analytics";
import { SocialError } from "./client";
import { addToQueue, movePost, queueView, saveQueueSchedule } from "./queue";
import { analytics, inbox, inboxSeen, inboxUnread } from "./analytics";

type Route = (method: "get" | "post" | "put" | "delete", path: string, fn: (req: Request, res: Response, id: number, businessId: number | null) => Promise<any>) => void;
import { requireSocialFeature } from "./plan-features";
const one = (v: unknown) => (typeof v === "string" ? v : undefined);
const zone = z.string().max(80).refine((v) => { try { new Intl.DateTimeFormat("en", { timeZone: v }); return true; } catch { return false; } }).catch("UTC");

export function registerSuiteRoutes(route: Route, publicPost: (post: any) => any) {
  const business = (businessId: number | null) => { if (!businessId) throw new SocialError("Choose one to work on first"); return businessId; };
  // Calendar → Posting schedule: the weekly times, the slots of the days asked for, and the next free ones.
  route("get", "/queue", async (req, res, id, businessId) => {
    const q = z.object({ from: z.string().datetime({ offset: true }).optional(), days: z.coerce.number().int().min(1).max(60).default(7) }).parse({ from: one(req.query.from), days: one(req.query.days) });
    res.json(await queueView(id, business(businessId), { from: q.from ? new Date(q.from) : undefined, days: q.days }));
  });
  route("put", "/queue", async (req, res, id, businessId) => { await requireSocialFeature(id, "queue"); res.json({ schedule: await saveQueueSchedule(id, business(businessId), req.body) }); });
  // New post → "Add to queue": the post takes the next free time of the schedule.
  route("post", "/queue/add", async (req, res, id, businessId) => {
    await requireSocialFeature(id, "queue");
    const out = await addToQueue(id, business(businessId), req.body);
    res.status(201).json({ posts: out.posts.map(publicPost), scheduledTime: out.scheduledTime });
  });
  // Calendar → "Move" on a scheduled post: another free slot, or any future time.
  route("post", "/posts/:id/move", async (req, res, id, businessId) => res.json(publicPost(await movePost(id, businessId, z.string().uuid().parse(req.params.id), req.body))));
  // Analytics: the last 7 / 30 / 90 days against the same number of days before them, from our stored numbers.
  route("get", "/analytics", async (req, res, id, businessId) => {
    const days = z.coerce.number().refine((n): n is AnalyticsRange => (ANALYTICS_RANGES as readonly number[]).includes(n)).catch(30).parse(one(req.query.days)) as AnalyticsRange;
    res.json(await analytics(id, businessId, days, zone.parse(one(req.query.timezone))));
  });
  // Inbox: published posts, the ones with comments first; what this user has seen; the count for the menu.
  route("get", "/inbox", async (req, res, id, businessId) => {
    const q = z.object({ platform: z.string().max(30).default(""), account: z.string().max(200).default(""), offset: z.coerce.number().int().min(0).max(100_000).default(0) })
      .parse({ platform: one(req.query.platform), account: one(req.query.account), offset: one(req.query.offset) });
    res.json(await inbox(id, businessId, q));
  });
  route("get", "/inbox/unread", async (_req, res, id, businessId) => res.json({ unread: await inboxUnread(id, businessId) }));
  route("post", "/inbox/:postId/seen", async (req, res, id, businessId) => {
    const { own } = z.object({ own: z.boolean().default(false) }).strict().parse(req.body ?? {});
    res.json(await inboxSeen(id, businessId, z.string().uuid().parse(req.params.postId), own));
  });
}
