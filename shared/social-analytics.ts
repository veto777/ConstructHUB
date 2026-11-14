/**
 * Social Media → Analytics: the arithmetic, shared by the server (server/social/analytics.ts reads the posts and their
 * latest stored numbers) and the tests. Pure: rows in, the page's figures out.
 *
 * What a number means here: a post belongs to the period it went out in (its scheduled time, or when it was made for a
 * post sent at once — the same clock the Posts list and the Calendar use), and its views / likes / comments / shares
 * are the latest ones stored for it (social_post_metrics). "Change" compares the posts of this period with the posts
 * of the equal period before it.
 */
import { wallTime } from "./social-queue";

/** Networks whose per-post numbers ConstructHUB cannot read (server/social/insights.ts answers with a note only). */
export const STATS_ON_NETWORK = ["x", "twitter", "bluesky", "pinterest", "reddit", "mastodon", "tumblr", "tiktok"] as const;
export const statsReadable = (platform: string) => !(STATS_ON_NETWORK as readonly string[]).includes(platform);
export const ANALYTICS_RANGES = [7, 30, 90] as const;
export type AnalyticsRange = (typeof ANALYTICS_RANGES)[number];

export type MetricRow = {
  id: string; state: "published" | "failed"; platform: string; at: Date | string; text: string;
  mediaUrl: string | null; publicUrl: string | null; businessId?: number | null; businessName?: string | null;
  views: number | null; likes: number | null; comments: number | null; shares: number | null; saves: number | null; reach: number | null;
};
export type Totals = { published: number; failed: number; measured: number; views: number | null; likes: number | null; comments: number | null; shares: number | null; engagement: number | null; successRate: number | null };

/** "+25" for a quarter more. Nothing to compare with (the period before had none) is null, never a division by zero. */
export function pctChange(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null) return null;
  if (previous === 0) return current === 0 ? 0 : null;
  return Math.round(((current - previous) / previous) * 100);
}
const add = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
/** Views, or the reach when the network gives only that (a Facebook Page post). */
export const viewsOf = (r: Pick<MetricRow, "views" | "reach">) => r.views ?? r.reach;
/** Likes + comments + shares + saves; null when the network gave none of them. */
export const engagementOf = (r: Pick<MetricRow, "likes" | "comments" | "shares" | "saves">) => [r.likes, r.comments, r.shares, r.saves].reduce<number | null>(add, null);
const measured = (r: MetricRow) => viewsOf(r) !== null || engagementOf(r) !== null;
const net = (p: string) => (p === "twitter" ? "x" : p);

export function totals(rows: MetricRow[]): Totals {
  const t: Totals = { published: 0, failed: 0, measured: 0, views: null, likes: null, comments: null, shares: null, engagement: null, successRate: null };
  for (const r of rows) {
    if (r.state === "failed") { t.failed++; continue; }
    t.published++;
    if (measured(r)) t.measured++;
    t.views = add(t.views, viewsOf(r)); t.likes = add(t.likes, r.likes); t.comments = add(t.comments, r.comments); t.shares = add(t.shares, r.shares);
    t.engagement = add(t.engagement, engagementOf(r));
  }
  // Published ÷ (published + failed); no posts at all is no rate, not 0%.
  t.successRate = t.published + t.failed ? Math.round((t.published / (t.published + t.failed)) * 100) : null;
  return t;
}

export type NetworkRow = { platform: string; readable: boolean } & Totals;
export type TopPost = Omit<MetricRow, "state" | "saves" | "reach" | "views"> & { views: number | null; engagement: number | null };
export type HeatCell = { weekday: number; hour: number; posts: number; engagement: number };
export type AnalyticsSummary = {
  days: number; timezone: string; current: Totals; previous: Totals;
  change: Record<"published" | "views" | "likes" | "comments" | "shares", number | null>;
  byNetwork: NetworkRow[]; top: TopPost[]; rankedBy: "views" | "engagement";
  /** Average engagement per post for each weekday × hour that had a post; `heatPosts` says how many posts it rests on. */
  heat: HeatCell[]; heatPosts: number;
};
/** Fewer measured posts than this and "best times" would be reading tea leaves: the page says so instead. */
export const HEAT_MIN_POSTS = 5;

/**
 * `rows` are the published and failed posts of the last 2 × `days` days. The first half is the period on the page,
 * the second the one it is compared with; best times use both (more posts, steadier answer).
 */
export function summarize(rows: MetricRow[], days: number, now: Date | number, timezone: string): AnalyticsSummary {
  const end = +new Date(now), start = end - days * 86_400_000, before = start - days * 86_400_000;
  const cur = rows.filter((r) => +new Date(r.at) > start && +new Date(r.at) <= end);
  const prev = rows.filter((r) => +new Date(r.at) > before && +new Date(r.at) <= start);
  const current = totals(cur), previous = totals(prev);
  const networks = [...new Set(cur.map((r) => net(r.platform)))];
  const byNetwork = networks.map((platform) => ({ platform, readable: statsReadable(platform), ...totals(cur.filter((r) => net(r.platform) === platform)) }))
    .sort((a, b) => b.published - a.published || (b.views ?? -1) - (a.views ?? -1) || a.platform.localeCompare(b.platform));
  const ranked = cur.filter((r) => r.state === "published" && measured(r));
  const rankedBy = ranked.some((r) => viewsOf(r) !== null) ? "views" : "engagement";
  const score = (r: MetricRow) => (rankedBy === "views" ? viewsOf(r) : engagementOf(r)) ?? -1;
  const top = ranked.slice().sort((a, b) => score(b) - score(a) || (engagementOf(b) ?? -1) - (engagementOf(a) ?? -1) || +new Date(b.at) - +new Date(a.at)).slice(0, 10)
    .map(({ state, saves, reach, ...r }) => ({ ...r, platform: net(r.platform), views: viewsOf({ views: r.views, reach }), engagement: engagementOf({ ...r, saves }) }));
  const cells = new Map<string, { weekday: number; hour: number; posts: number; sum: number }>();
  let heatPosts = 0;
  for (const r of [...cur, ...prev]) {
    const e = r.state === "published" ? engagementOf(r) : null;
    if (e === null) continue;
    heatPosts++;
    const w = wallTime(new Date(r.at), timezone), key = `${w.weekday}:${w.hour}`;
    const c = cells.get(key) ?? { weekday: w.weekday, hour: w.hour, posts: 0, sum: 0 };
    c.posts++; c.sum += e; cells.set(key, c);
  }
  const heat = [...cells.values()].map((c) => ({ weekday: c.weekday, hour: c.hour, posts: c.posts, engagement: Math.round((c.sum / c.posts) * 10) / 10 })).sort((a, b) => a.weekday - b.weekday || a.hour - b.hour);
  return {
    days, timezone, current, previous,
    change: { published: pctChange(current.published, previous.published), views: pctChange(current.views, previous.views), likes: pctChange(current.likes, previous.likes),
      comments: pctChange(current.comments, previous.comments), shares: pctChange(current.shares, previous.shares) },
    byNetwork, top, rankedBy, heat, heatPosts,
  };
}
