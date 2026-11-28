/** Social Media → Analytics: the page's figures from posts and their stored numbers (shared/social-analytics.ts). Pure. */
import { describe, expect, it } from "vitest";
import { HEAT_MIN_POSTS, engagementOf, pctChange, statsReadable, summarize, totals, viewsOf, type MetricRow } from "../../shared/social-analytics";

const now = new Date("2026-11-14T12:00:00Z"), day = 86_400_000;
let n = 0;
const post = (daysAgo: number, more: Partial<MetricRow> = {}): MetricRow => ({ id: `p${++n}`, state: "published", platform: "facebook", at: new Date(+now - daysAgo * day), text: "Post", mediaUrl: null, publicUrl: "https://example.com/p",
  views: null, likes: null, comments: null, shares: null, saves: null, reach: null, ...more });

describe("percent change", () => {
  it("is the change against the period before", () => {
    expect(pctChange(150, 100)).toBe(50);
    expect(pctChange(50, 100)).toBe(-50);
    expect(pctChange(100, 100)).toBe(0);
    expect(pctChange(1, 3)).toBe(-67);
  });
  it("never divides by zero: nothing before is no percentage, nothing in both is no change", () => {
    expect(pctChange(12, 0)).toBeNull();
    expect(pctChange(0, 0)).toBe(0);
    expect(pctChange(0, 40)).toBe(-100);
  });
  it("is unknown when either side is unknown", () => {
    expect(pctChange(null, 10)).toBeNull();
    expect(pctChange(10, null)).toBeNull();
  });
});

describe("one post's numbers", () => {
  it("views fall back to reach; engagement adds what the network gave", () => {
    expect(viewsOf({ views: 40, reach: 90 })).toBe(40);
    expect(viewsOf({ views: null, reach: 90 })).toBe(90);
    expect(viewsOf({ views: null, reach: null })).toBeNull();
    expect(engagementOf({ likes: 3, comments: null, shares: 2, saves: 1 })).toBe(6);
    expect(engagementOf({ likes: 0, comments: 0, shares: 0, saves: null })).toBe(0);
    expect(engagementOf({ likes: null, comments: null, shares: null, saves: null })).toBeNull();
  });
  it("knows which networks give no per-post numbers", () => {
    for (const p of ["x", "twitter", "bluesky", "tiktok", "reddit", "mastodon", "tumblr", "pinterest"]) expect(statsReadable(p)).toBe(false);
    for (const p of ["facebook", "instagram", "threads", "linkedin", "youtube"]) expect(statsReadable(p)).toBe(true);
  });
});

describe("totals", () => {
  it("counts published and failed, and the success rate between them", () => {
    const t = totals([post(1), post(2), post(3), post(1, { state: "failed" })]);
    expect(t).toMatchObject({ published: 3, failed: 1, successRate: 75, measured: 0 });
    expect(totals([]).successRate).toBeNull();                       // no posts is no rate, not 0%
    expect(totals([post(1, { state: "failed" })]).successRate).toBe(0);
    expect(totals([post(1)]).successRate).toBe(100);
  });
  it("adds numbers and keeps unknown apart from zero", () => {
    const t = totals([post(1, { views: 100, likes: 5, comments: 0 }), post(2, { reach: 50, likes: 2 }), post(3)]);
    expect(t).toMatchObject({ views: 150, likes: 7, comments: 0, shares: null, engagement: 7, measured: 2 });
    expect(totals([post(1)])).toMatchObject({ views: null, likes: null, engagement: null });
    expect(totals([post(1, { state: "failed", views: 999 })]).views).toBeNull(); // a failed post has no audience
  });
});

describe("the page", () => {
  const rows = [
    post(1, { views: 300, likes: 30, comments: 3, shares: 1 }),
    post(3, { platform: "instagram", views: 500, likes: 10, comments: 0, saves: 4 }),
    post(5, { platform: "twitter" }),
    post(6, { state: "failed" }),
    post(7.5, { views: 100, likes: 10, comments: 1, shares: 0 }),   // just outside 7 days: the period before
    post(13, { views: 100, likes: 10, comments: 1, shares: 0 }),
    post(20, { views: 9999 }),                                      // outside both
  ];
  const s = summarize(rows, 7, now, "America/New_York");
  it("splits this period from the one before it", () => {
    expect(s.current).toMatchObject({ published: 3, failed: 1, views: 800, likes: 40, comments: 3, shares: 1, successRate: 75 });
    expect(s.previous).toMatchObject({ published: 2, failed: 0, views: 200, likes: 20, comments: 2, shares: 0 });
    expect(s.change).toEqual({ published: 50, views: 300, likes: 100, comments: 50, shares: null });
  });
  it("breaks this period down by network, X and twitter as one, unreadable networks marked", () => {
    expect(s.byNetwork.map((x) => [x.platform, x.published, x.failed, x.views, x.engagement, x.readable])).toEqual([
      ["instagram", 1, 0, 500, 14, true], ["facebook", 1, 1, 300, 34, true], ["x", 1, 0, null, null, false],
    ]);
  });
  it("ranks the top posts by views, and leaves out posts with no numbers", () => {
    expect(s.rankedBy).toBe("views");
    expect(s.top.map((t) => [t.platform, t.views, t.engagement])).toEqual([["instagram", 500, 14], ["facebook", 300, 34]]);
  });
  it("falls back to engagement when no network gave views", () => {
    const e = summarize([post(1, { likes: 2 }), post(2, { likes: 9, comments: 1 }), post(3, { platform: "instagram", likes: 4 })], 30, now, "UTC");
    expect(e.rankedBy).toBe("engagement");
    expect(e.top.map((t) => t.engagement)).toEqual([10, 4, 2]);
  });
  it("puts a post with reach only among the posts ranked by views", () => {
    const e = summarize([post(1, { reach: 70, likes: 1 }), post(2, { views: 50, likes: 99 })], 7, now, "UTC");
    expect(e.top.map((t) => t.views)).toEqual([70, 50]);
  });
  it("averages engagement per weekday and hour in the page's timezone, from both periods", () => {
    // 2026-11-13 12:00Z is Friday 07:00 in New York; two posts at that hour, a week apart.
    const h = summarize([post(1, { likes: 10 }), post(8, { likes: 20 }), post(2, { likes: 1 }), post(3)], 7, now, "America/New_York");
    expect(h.heatPosts).toBe(3);
    expect(h.heat).toContainEqual({ weekday: 5, hour: 7, posts: 2, engagement: 15 });
    expect(h.heat).toContainEqual({ weekday: 4, hour: 7, posts: 1, engagement: 1 });
    expect(h.heat.length).toBe(2);
    expect(summarize([post(1, { likes: 10 })], 7, now, "UTC").heat[0]).toMatchObject({ weekday: 5, hour: 12 });
    expect(HEAT_MIN_POSTS).toBeGreaterThan(h.heatPosts); // the page would say there is too little to go on
  });
  it("an account with no posts gets zeros and unknowns, not errors", () => {
    const e = summarize([], 30, now, "UTC");
    expect(e.current).toMatchObject({ published: 0, failed: 0, views: null, successRate: null });
    expect(e.change).toEqual({ published: 0, views: null, likes: null, comments: null, shares: null });
    expect(e.byNetwork).toEqual([]); expect(e.top).toEqual([]); expect(e.heat).toEqual([]);
  });
});
