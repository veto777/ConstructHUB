/**
 * Social Media → Inbox, in two panes (server/social/analytics.ts inbox, GET /api/social/inbox).
 * Left: the published posts, the ones with comments first (latest new comment on top), each with its network, the
 * start of its text, its comment count and a dot while it has comments this user has not opened. Right: the chosen
 * post's comments, read live from the network, with reply / hide / delete / add (the same thread a post shows under
 * Posts: components/social-insights.tsx PostComments). Opening a post marks its comments seen.
 * Comment counts come from the stored numbers (server/social/metrics.ts), so a brand-new comment can take a few hours
 * to show in the list; the thread itself is always live.
 */
import { useEffect, useState } from "react";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, MessageSquare } from "lucide-react";
import { apiErrorMessage, apiRequest } from "@/lib/queryClient";
import { Notice } from "@/components/app-ui";
import { GooglePill, GoogleSectionHeader } from "@/components/google";
import { Skeleton } from "@/components/ui/skeleton";
import { NetworkBadge, NetworkIcon, networkName } from "@/components/social-week";
import { PostComments } from "@/components/social-insights";
import { socialHref } from "@/components/social-tool/nav";
import { socialLimits } from "@shared/social";
import { statsReadable } from "@shared/social-analytics";

const selectClass = "h-10 w-full rounded-full border border-input bg-background px-4 text-sm";
const PLATFORMS = Object.keys(socialLimits).filter((p) => p !== "twitter");
type InboxPost = { id: string; business_id: number | null; business_name: string | null; platform: string; account_id: string; text: string; media_url: string | null; public_url: string | null;
  posted_at: string; comments_count: number | null; comments_at: string | null; direct: boolean; unread: boolean };
type InboxPage = { items: InboxPost[]; hasMore: boolean; unread: number };

export function SocialInbox({ businessId, business, all, accounts }: { businessId: number | null; business: string; all: boolean; accounts: { id: string; platform: string; name: string }[] }) {
  const qc = useQueryClient();
  const [platform, setPlatform] = useState(""), [account, setAccount] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const list = useInfiniteQuery<InboxPage>({
    queryKey: ["/api/social", "inbox", businessId, platform, account],
    initialPageParam: 0, refetchInterval: 60_000,
    getNextPageParam: (last, pages) => (last.hasMore ? pages.reduce((n, p) => n + p.items.length, 0) : undefined),
    queryFn: async ({ pageParam }) => (await apiRequest("GET", `/api/social/inbox?${new URLSearchParams({ ...(businessId ? { businessId: String(businessId) } : {}), platform, account, offset: String(pageParam) })}`)).json(),
  });
  const posts = (list.data?.pages ?? []).flatMap((p) => p.items);
  const unread = list.data?.pages[0]?.unread ?? 0;
  const open = posts.find((p) => p.id === openId) ?? null;
  // Opening a post marks its comments seen; `own` also counts the comment or reply the user just sent from here.
  const seen = useMutation({
    mutationFn: async ({ post, own }: { post: InboxPost; own: boolean }) => (await apiRequest("POST", `/api/social/inbox/${post.id}/seen${post.business_id ? `?businessId=${post.business_id}` : ""}`, { own })).json(),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["/api/social", "inbox"] }); void qc.invalidateQueries({ queryKey: ["/api/social", "inbox-unread"] }); },
  });
  const choose = (p: InboxPost) => { setOpenId(p.id); if (p.unread) seen.mutate({ post: p, own: false }); };
  // Wide screens always show a thread: the first post opens by itself (a phone shows the list first).
  useEffect(() => {
    if (openId || !posts.length || typeof window === "undefined" || !window.matchMedia?.("(min-width: 1024px)").matches) return;
    choose(posts[0]);
  }, [posts.length, openId]); // eslint-disable-line react-hooks/exhaustive-deps
  const nameOf = (p: InboxPost) => accounts.find((a) => a.id === p.account_id)?.name ?? null;
  const filtered = !!(platform || account);
  return (
    <section data-testid="social-inbox">
      <GoogleSectionHeader title={all ? "All clients" : "Comments"} count={unread || undefined}
        description={unread ? `${unread} post${unread === 1 ? " has" : "s have"} comments you have not opened.` : "Comments on your published posts. Pick a post to read and answer them."} />
      <div className="mb-4 grid gap-3 sm:grid-cols-2 sm:max-w-xl">
        <label className="block space-y-1.5">
          <span className="text-sm font-medium">Network</span>
          <select aria-label="Inbox network filter" className={selectClass} value={platform} onChange={(e) => { setPlatform(e.target.value); setOpenId(null); }} data-testid="select-inbox-platform">
            {["", ...PLATFORMS].map((p) => <option key={p} value={p}>{p === "x" ? "X (Twitter)" : p ? networkName(p) : "All networks"}</option>)}
          </select>
        </label>
        {accounts.length > 1 && (
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">Account</span>
            <select aria-label="Inbox account filter" className={selectClass} value={account} onChange={(e) => { setAccount(e.target.value); setOpenId(null); }} data-testid="select-inbox-account">
              <option value="">All accounts</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name} · {networkName(a.platform)}</option>)}
            </select>
          </label>
        )}
      </div>
      {list.isLoading && <div className="space-y-2" aria-busy="true" data-testid="social-inbox-loading"><Skeleton className="h-16 w-full" /><Skeleton className="h-16 w-full" /><Skeleton className="h-16 w-full" /></div>}
      {list.isError && (
        <Notice tone="danger" testId="alert-social-inbox" action={<GooglePill size="sm" label="Retry" onClick={() => void list.refetch()} />}>
          Could not load the Inbox: {apiErrorMessage(list.error)}
        </Notice>
      )}
      {!list.isLoading && !list.isError && !posts.length && (
        <p className="text-sm text-muted-foreground" data-testid="text-social-inbox-empty">
          {filtered ? "No published posts match these filters." : "No published posts yet, so there are no comments to answer. Comments on your published posts show up here."}
        </p>
      )}
      {posts.length > 0 && (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
          <div className={open ? "hidden lg:block" : ""}>
            <ul className="divide-y divide-border rounded-xl border border-border" data-testid="list-inbox-posts">
              {posts.map((p) => (
                <li key={p.id}>
                  <button type="button" onClick={() => choose(p)} aria-current={p.id === openId ? "true" : undefined} data-testid={`button-inbox-post-${p.id}`}
                    className={`flex w-full items-start gap-2 p-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${p.id === openId ? "bg-primary/5" : "hover:bg-[var(--g-hover)]"}`}>
                    <NetworkIcon platform={p.platform} className="mt-0.5 h-4 w-4" />
                    <span className="min-w-0 flex-1">
                      <span className={`line-clamp-2 break-words text-sm ${p.unread ? "font-medium" : ""}`}>{p.text}</span>
                      <span className="mt-0.5 block truncate text-xs g-text-2">
                        {[all ? p.business_name : nameOf(p), new Date(p.comments_at ?? p.posted_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1 text-xs tabular-nums g-text-2" title={p.comments_count === null ? "Comment count not available for this post" : `${p.comments_count} comment${p.comments_count === 1 ? "" : "s"}`}>
                      {p.unread && <span className="h-2 w-2 rounded-full bg-primary" role="img" aria-label="New comments" data-testid={`dot-inbox-unread-${p.id}`} />}
                      <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />{p.comments_count ?? "—"}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {list.hasNextPage && <GooglePill className="mt-3" label={list.isFetchingNextPage ? "Loading…" : "Load more posts"} disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()} testId="button-inbox-more" />}
          </div>
          <div className={open ? "min-w-0" : "hidden min-w-0 lg:block"} data-testid="inbox-thread">
            {!open ? <p className="text-sm g-text-2">Pick a post on the left to read its comments.</p> : (
              <div className="space-y-3">
                <GooglePill size="sm" variant="quiet" className="lg:hidden" label="Back to posts" onClick={() => setOpenId(null)} testId="button-inbox-back" />
                <div className="rounded-xl border border-border p-3">
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs g-text-2">
                    <NetworkBadge platform={open.platform} iconClassName="h-3.5 w-3.5" />
                    {nameOf(open) && <span>{nameOf(open)}</span>}
                    {all && open.business_name && <span>· {open.business_name}</span>}
                    <span>· {new Date(open.posted_at).toLocaleString()}</span>
                  </p>
                  <p className="mt-1 whitespace-pre-wrap break-words text-sm">{open.text}{open.text.length >= 240 ? "…" : ""}</p>
                  <p className="mt-2 flex flex-wrap gap-3 text-sm">
                    {open.public_url && <a className="g-link inline-flex items-center gap-1" href={open.public_url} target="_blank" rel="noopener noreferrer">View on {networkName(open.platform)} <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" /></a>}
                    <a className="g-link" href={socialHref("posts", open.business_id ? String(open.business_id) : business, { post: open.id })}>Open in Posts</a>
                  </p>
                </div>
                {!statsReadable(open.platform) ? (
                  <p className="text-sm g-text-2" data-testid="text-inbox-on-network">Comments for {networkName(open.platform)} are managed on {networkName(open.platform)}.{open.public_url ? " Open the post there to read and answer them." : ""}</p>
                ) : !open.direct ? (
                  <p className="text-sm g-text-2" data-testid="text-inbox-not-direct">This post went out through a connection that cannot read comments. Read and answer them on {networkName(open.platform)}.</p>
                ) : (
                  <PostComments key={open.id} base={`/api/social/native/posts/${open.id}`} scope={open.business_id ? `?businessId=${open.business_id}` : ""} postId={open.id}
                    onOwnComment={() => seen.mutate({ post: open, own: true })} />
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
