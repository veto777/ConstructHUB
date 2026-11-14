/**
 * Social Media → Analytics (server/social/analytics.ts, GET /api/social/analytics; the arithmetic is
 * shared/social-analytics.ts). Everything is read from numbers ConstructHUB already stored (server/social/metrics.ts
 * refreshes them a few times a day), so the page opens at once.
 *
 *   SocialAnalytics            7 / 30 / 90 days: the totals with their change, success rate and failed posts, a
 *                              breakdown by network, the top posts and the best posting times
 *   SocialNetworkPerformance   Overview: the last 7 days by network, as small bars
 *
 * Bars and the heat table are one colour (the page's accent) from light to strong: the network is named by its icon
 * and label, never by a colour of its own.
 */
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { ExternalLink, Film, ImageIcon } from "lucide-react";
import { apiErrorMessage, apiRequest } from "@/lib/queryClient";
import { Notice } from "@/components/app-ui";
import { GooglePill, GoogleSectionHeader, GoogleStat } from "@/components/google";
import { Skeleton } from "@/components/ui/skeleton";
import { NetworkBadge, NetworkIcon, networkName } from "@/components/social-week";
import { socialHref } from "@/components/social-tool/nav";
import { ANALYTICS_RANGES, HEAT_MIN_POSTS, type AnalyticsRange, type AnalyticsSummary } from "@shared/social-analytics";
import { WEEKDAYS } from "@shared/social-queue";

type Analytics = AnalyticsSummary & { refreshedAt: string | null };
const fmt = (n: number | null | undefined) => (n == null ? "—" : n >= 10_000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}K` : n.toLocaleString());
const hourLabel = (h: number) => `${h % 12 || 12}${h < 12 ? "a" : "p"}`;

export function useSocialAnalytics(businessId: number | null, days: AnalyticsRange) {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return useQuery<Analytics>({
    queryKey: ["/api/social", "analytics", businessId, days],
    staleTime: 60_000,
    queryFn: async () => (await apiRequest("GET", `/api/social/analytics?${new URLSearchParams({ days: String(days), timezone, ...(businessId ? { businessId: String(businessId) } : {}) })}`)).json(),
  });
}

/** "▲ 25% vs the 7 days before" under a number; nothing to compare with says so instead of a made-up percentage. */
function Change({ value, days, had }: { value: number | null; days: number; had: boolean }) {
  if (value === null) return <>{had ? "Not counted in" : "Nothing in"} the {days} days before</>;
  if (value === 0) return <>Same as the {days} days before</>;
  return <><span className={value > 0 ? "g-open" : "g-closed"}>{value > 0 ? "▲" : "▼"} {Math.abs(value)}%</span> vs the {days} days before</>;
}

export function SocialAnalytics({ businessId, business, all }: { businessId: number | null; business: string; all: boolean }) {
  const [days, setDays] = useState<AnalyticsRange>(30);
  const q = useSocialAnalytics(businessId, days);
  const a = q.data;
  const maxViews = Math.max(1, ...(a?.byNetwork ?? []).map((n) => n.views ?? 0));
  const unreadable = (a?.byNetwork ?? []).filter((n) => !n.readable).map((n) => networkName(n.platform));
  const hours = a?.heat.length ? Array.from({ length: Math.max(...a.heat.map((c) => c.hour)) - Math.min(...a.heat.map((c) => c.hour)) + 1 }, (_, i) => Math.min(...a.heat.map((c) => c.hour)) + i) : [];
  const maxHeat = Math.max(1, ...(a?.heat ?? []).map((c) => c.engagement));
  const best = (a?.heat ?? []).slice().sort((x, y) => y.engagement - x.engagement || y.posts - x.posts).slice(0, 3);
  return (
    <section data-testid="social-analytics">
      <GoogleSectionHeader
        title={all ? "All clients" : "How your posts did"}
        description="Posts that went out in this period, with the latest numbers each network gave for them."
        actions={
          <span className="flex gap-1" role="group" aria-label="Period">
            {ANALYTICS_RANGES.map((d) => (
              <GooglePill key={d} size="sm" variant={days === d ? "solid" : "outline"} selected={days === d} ariaPressed={days === d} label={`${d} days`} onClick={() => setDays(d)} testId={`button-analytics-${d}`} />
            ))}
          </span>
        }
      />
      {q.isLoading && <div className="space-y-3" aria-busy="true" data-testid="social-analytics-loading"><Skeleton className="h-20 w-full" /><Skeleton className="h-40 w-full" /></div>}
      {q.isError && (
        <Notice tone="danger" testId="alert-social-analytics" action={<GooglePill size="sm" label="Retry" onClick={() => void q.refetch()} />}>
          Could not load Analytics: {apiErrorMessage(q.error)}
        </Notice>
      )}
      {a && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            <GoogleStat label="Posts published" value={fmt(a.current.published)} hint={<Change value={a.change.published} days={days} had={false} />} testId="stat-analytics-published" />
            <GoogleStat label="Views" value={fmt(a.current.views)} hint={a.current.views === null ? "No numbers yet" : <Change value={a.change.views} days={days} had={a.previous.published > 0} />} testId="stat-analytics-views" />
            <GoogleStat label="Likes and reactions" value={fmt(a.current.likes)} hint={a.current.likes === null ? "No numbers yet" : <Change value={a.change.likes} days={days} had={a.previous.published > 0} />} testId="stat-analytics-likes" />
            <GoogleStat label="Comments" value={fmt(a.current.comments)} hint={a.current.comments === null ? "No numbers yet" : <Change value={a.change.comments} days={days} had={a.previous.published > 0} />} testId="stat-analytics-comments" />
            <GoogleStat label="Shares" value={fmt(a.current.shares)} hint={a.current.shares === null ? "No numbers yet" : <Change value={a.change.shares} days={days} had={a.previous.published > 0} />} testId="stat-analytics-shares" />
            <GoogleStat label="Success rate" value={a.current.successRate === null ? "—" : `${a.current.successRate}%`}
              hint={a.current.successRate === null ? "No posts went out in this period" : `${a.current.published} published of ${a.current.published + a.current.failed} sent`} testId="stat-analytics-success" />
            <GoogleStat label="Failed posts" value={fmt(a.current.failed)} tone={a.current.failed ? "bad" : "default"} href={a.current.failed ? socialHref("posts", business, { state: "failed" }) : undefined}
              hint={a.current.failed ? "Open them to retry" : "Nothing failed"} testId="stat-analytics-failed" />
          </div>
          {a.current.published > 0 && a.current.measured < a.current.published && (
            <p className="text-sm g-text-2" data-testid="text-analytics-coverage">
              Numbers cover {a.current.measured} of {a.current.published} published post{a.current.published === 1 ? "" : "s"}.
              {unreadable.length > 0 && ` ${unreadable.join(", ")} ${unreadable.length === 1 ? "does" : "do"} not share post numbers with other apps, so see those on the network.`}
              {" "}A new post gets its first numbers within a few hours.
            </p>
          )}

          <div>
            <h3 className="mb-2 text-base font-medium">By network</h3>
            {a.byNetwork.length ? (
              <div className="overflow-x-auto">
                <table className="g-table" data-testid="table-analytics-networks">
                  <thead><tr><th>Network</th><th className="text-right">Posts</th><th className="text-right">Failed</th><th className="w-2/5">Views</th><th className="text-right">Likes</th><th className="text-right">Comments</th><th className="text-right">Shares</th></tr></thead>
                  <tbody>
                    {a.byNetwork.map((n) => (
                      <tr key={n.platform} data-testid={`row-analytics-network-${n.platform}`}>
                        <td className="whitespace-nowrap"><NetworkBadge platform={n.platform} /></td>
                        <td className="text-right tabular-nums">{n.published}</td>
                        <td className={`text-right tabular-nums ${n.failed ? "g-closed" : ""}`}>{n.failed}</td>
                        <td>
                          {n.views === null ? <span className="g-text-2">{n.readable ? "—" : `— see ${networkName(n.platform)} for its numbers`}</span> : (
                            <span className="flex items-center gap-2" title={`${n.views.toLocaleString()} views on ${networkName(n.platform)}`}>
                              <span className="h-2 min-w-[2px] rounded-r" style={{ width: `${Math.max(1, (n.views / maxViews) * 70)}%`, background: "var(--g-accent, hsl(var(--primary)))" }} aria-hidden="true" />
                              <span className="tabular-nums">{fmt(n.views)}</span>
                            </span>
                          )}
                        </td>
                        <td className="text-right tabular-nums">{fmt(n.likes)}</td>
                        <td className="text-right tabular-nums">{fmt(n.comments)}</td>
                        <td className="text-right tabular-nums">{fmt(n.shares)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : <p className="text-sm g-text-2" data-testid="text-analytics-empty">No posts went out in the last {days} days. {!all && <Link className="g-link" href={socialHref("compose", business)}>Write a post</Link>}</p>}
          </div>

          <div>
            <h3 className="mb-2 text-base font-medium">Top posts <span className="text-sm font-normal g-text-2">· by {a.rankedBy === "views" ? "views" : "likes, comments and shares"}</span></h3>
            {a.top.length ? (
              <ol className="divide-y divide-border rounded-xl border border-border" data-testid="list-analytics-top">
                {a.top.map((p, i) => (
                  <li key={p.id} className="flex items-start gap-3 p-3" data-testid={`row-analytics-top-${p.id}`}>
                    <span className="w-5 shrink-0 pt-1 text-right text-sm tabular-nums g-text-2">{i + 1}</span>
                    {p.mediaUrl && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(p.mediaUrl)
                      ? <img src={p.mediaUrl} alt="" loading="lazy" className="h-12 w-12 shrink-0 rounded-lg border border-border object-cover" />
                      : <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-lg border border-border g-text-2" aria-hidden="true">{p.mediaUrl ? <Film className="h-5 w-5" /> : <ImageIcon className="h-5 w-5" />}</span>}
                    <div className="min-w-0 flex-1">
                      <p className="flex flex-wrap items-center gap-x-2 text-xs g-text-2">
                        <NetworkBadge platform={p.platform} iconClassName="h-3.5 w-3.5" />
                        <span>{new Date(p.at).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}</span>
                        {all && p.businessName && <span className="truncate">· {p.businessName}</span>}
                      </p>
                      <p className="line-clamp-2 break-words text-sm">{p.text}</p>
                      <p className="mt-1 flex flex-wrap gap-x-3 text-sm tabular-nums">
                        {([["views", p.views], ["likes", p.likes], ["comments", p.comments], ["shares", p.shares]] as [string, number | null][]).filter(([, v]) => v !== null)
                          .map(([label, v]) => <span key={label}><strong>{fmt(v)}</strong> <span className="g-text-2">{label}</span></span>)}
                      </p>
                    </div>
                    {p.publicUrl && <a className="g-link inline-flex shrink-0 items-center gap-1 text-sm" href={p.publicUrl} target="_blank" rel="noopener noreferrer" data-testid={`link-analytics-top-${p.id}`}>View post <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" /></a>}
                  </li>
                ))}
              </ol>
            ) : <p className="text-sm g-text-2">{a.current.published ? "No numbers for this period’s posts yet." : "Your best posts show here once some have gone out."}</p>}
          </div>

          <div>
            <h3 className="mb-2 text-base font-medium">Best times to post</h3>
            {a.heatPosts < HEAT_MIN_POSTS ? (
              <p className="text-sm g-text-2" data-testid="text-analytics-heat-thin">
                {a.heatPosts ? `Only ${a.heatPosts} post${a.heatPosts === 1 ? " has" : "s have"} numbers so far.` : "No posts with numbers yet."} This fills in once at least {HEAT_MIN_POSTS} of your posts have likes, comments or shares to compare.
              </p>
            ) : (
              <div className="space-y-2">
                <p className="text-sm g-text-2">
                  Average likes, comments and shares per post, by the day and hour it went out ({a.timezone.replace(/_/g, " ")}), from {a.heatPosts} posts in the last {days * 2} days.
                  {best.length > 0 && <> Your strongest so far: {best.map((c) => `${WEEKDAYS[c.weekday]} ${hourLabel(c.hour)}m`).join(", ")}.</>}
                </p>
                <div className="overflow-x-auto">
                  <table className="border-separate text-xs" style={{ borderSpacing: 2 }} data-testid="table-analytics-heat">
                    <thead><tr><th className="sr-only">Day</th>{hours.map((h) => <th key={h} className="w-8 font-normal g-text-2">{hourLabel(h)}</th>)}</tr></thead>
                    <tbody>
                      {WEEKDAYS.map((name, weekday) => (
                        <tr key={name}>
                          <th scope="row" className="pr-2 text-left font-normal g-text-2">{name.slice(0, 3)}</th>
                          {hours.map((h) => {
                            const c = a.heat.find((x) => x.weekday === weekday && x.hour === h);
                            return (
                              <td key={h} className="h-7 w-8 rounded text-center tabular-nums"
                                title={c ? `${name} ${hourLabel(h)}m: ${c.engagement} per post on average, from ${c.posts} post${c.posts === 1 ? "" : "s"}` : `${name} ${hourLabel(h)}m: no posts`}
                                style={{ background: c ? `color-mix(in srgb, var(--g-accent, hsl(var(--primary))) ${Math.round(12 + (c.engagement / maxHeat) * 68)}%, transparent)` : "var(--g-surface-2)" }}>
                                {c ? Math.round(c.engagement) : ""}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
          <p className="text-xs g-text-2" data-testid="text-analytics-refreshed">
            {a.refreshedAt ? `Numbers last refreshed ${new Date(a.refreshedAt).toLocaleString()}.` : "No numbers stored yet."} Each post is refreshed a few times a day for its first 30 days. Dates are in your browser&rsquo;s timezone.
          </p>
        </div>
      )}
    </section>
  );
}

/** Overview: how each network did in the last 7 days. Views where the network gives them, otherwise likes, comments and shares. */
export function SocialNetworkPerformance({ businessId, business }: { businessId: number | null; business: string }) {
  const q = useSocialAnalytics(businessId, 7);
  const rows = q.data?.byNetwork ?? [];
  const byViews = rows.some((n) => n.views !== null);
  const value = (n: (typeof rows)[number]) => (byViews ? n.views : n.engagement);
  const max = Math.max(1, ...rows.map((n) => value(n) ?? 0));
  return (
    <section className="rounded-xl border border-border p-4" data-testid="social-network-performance">
      <div className="mb-2 flex items-center gap-2">
        <h2 className="text-lg font-medium">Performance by network</h2>
        <span className="text-sm g-text-2">· last 7 days</span>
        <Link className="g-link ml-auto text-sm" href={socialHref("analytics", business)}>Analytics</Link>
      </div>
      {q.isLoading ? <p className="text-sm g-text-2">Loading…</p> : q.isError ? <p className="text-sm text-destructive" role="alert">Couldn&rsquo;t load the numbers — refresh to try again.</p> : rows.length ? (
        <>
          <ul className="space-y-2">
            {rows.map((n) => {
              const v = value(n);
              return (
                <li key={n.platform} className="grid grid-cols-[7.5rem_1fr_auto] items-center gap-2 text-sm" title={v === null ? undefined : `${v.toLocaleString()} ${byViews ? "views" : "likes, comments and shares"} from ${n.published} post${n.published === 1 ? "" : "s"}`}>
                  <span className="flex min-w-0 items-center gap-1.5"><NetworkIcon platform={n.platform} /><span className="truncate">{networkName(n.platform)}</span></span>
                  <span className="h-2 rounded-r" style={v === null ? undefined : { width: `${Math.max(1, (v / max) * 100)}%`, minWidth: 2, background: "var(--g-accent, hsl(var(--primary)))" }} aria-hidden="true" />
                  <span className="whitespace-nowrap tabular-nums">{v === null ? <span className="g-text-2">{n.published} post{n.published === 1 ? "" : "s"} · —</span> : <>{fmt(v)} <span className="g-text-2">· {n.published} post{n.published === 1 ? "" : "s"}</span></>}</span>
                </li>
              );
            })}
          </ul>
          <p className="mt-3 text-xs g-text-2">{byViews ? "Views" : "Likes, comments and shares"} of the posts that went out this week. A dash means the network keeps its numbers to itself.</p>
        </>
      ) : <p className="text-sm g-text-2">No posts went out in the last 7 days.</p>}
    </section>
  );
}
