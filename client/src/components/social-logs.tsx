/**
 * Social Media → Logs: everything that happened to this business's posts and accounts, newest first
 * (server/social/log.ts, GET /api/social/logs). One line per action — a post created, approved, sent, published or
 * failed with the network's own sentence, an account connected or asking to be reconnected, a comment answered.
 * Filters for status and network, a search, and "Load more" for older lines (kept 90 days).
 */
import { isSocialSite } from "@/lib/site";
import { useEffect, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { apiErrorMessage, apiRequest } from "@/lib/queryClient";
import { Notice, Toolbar } from "@/components/app-ui";
import { GooglePill, GoogleSectionHeader } from "@/components/google";
import { Skeleton } from "@/components/ui/skeleton";
import { NetworkIcon, networkName } from "@/components/social-week";
import { socialHref } from "@/components/social-tool/nav";
import { businessWord } from "@/lib/site";
import { socialLimits } from "@shared/social";

const selectClass = "h-10 w-full rounded-full border border-input bg-background px-4 text-sm";
const PLATFORMS = Object.keys(socialLimits).filter((p) => p !== "twitter");

/** The server's action tokens in words. An action this page does not know yet is shown as written. */
export const LOG_ACTIONS: Record<string, string> = {
  "post.created": "Draft saved", "post.scheduled": "Post scheduled", "post.queued": "Post queued", "post.approved": "Draft approved",
  "post.cancelled": "Post cancelled", "post.edited": "Draft edited", "post.duplicated": "Post duplicated", "post.to_draft": "Moved to drafts",
  "post.retried": "Retry", "post.deleted": "Post deleted", "post.submit": "Sent to the network", "post.published": "Published",
  "post.failed": "Failed", "post.uncertain": "Unconfirmed", "post.deferred": "Held back", "post.status_check": "Status check",
  "post.deleted_on_network": "Deleted on the network",
  "post.rescheduled": "Post moved", "queue.schedule_saved": "Posting schedule saved",
  "account.connected": "Account connected", "account.disconnected": "Account disconnected", "account.needs_reconnect": "Needs reconnecting",
  "account.token_refresh_failed": "Sign-in refresh failed",
  "comment.added": "Comment added", "comment.replied": "Comment replied", "comment.hidden": "Comment hidden", "comment.unhidden": "Comment shown again",
  "comment.deleted": "Comment deleted", "ai.draft_generated": "Draft written for you",
  "import.finished": "Posts imported", "webhook.created": "Webhook added", "webhook.deleted": "Webhook deleted", "webhook.secret_rotated": "Webhook secret rotated",
  "webhook.disabled": "Webhook switched off",
};
const STATUS: Record<string, { label: string; cls: string }> = {
  ok: { label: "Success", cls: "g-open" }, error: { label: "Error", cls: "g-closed" }, info: { label: "Info", cls: "" },
};

type LogLine = { id: string; business_id: number | null; business_name: string | null; post_id: string | null; post_exists: boolean; account: string | null; platform: string | null; action: string; status: string; detail: string | null; created_at: string };

export function SocialLogs({ businessId, all }: { businessId: number | null; all: boolean }) {
  const [status, setStatus] = useState(""), [platform, setPlatform] = useState(""), [search, setSearch] = useState("");
  // The search asks the server once typing pauses, not on every key.
  const [q, setQ] = useState("");
  useEffect(() => { const t = setTimeout(() => setQ(search.trim()), 300); return () => clearTimeout(t); }, [search]);
  const logs = useInfiniteQuery<{ items: LogLine[]; next: string | null }>({
    queryKey: ["/api/social", "logs", businessId, all, status, platform, q],
    initialPageParam: "",
    refetchInterval: 30_000,
    getNextPageParam: (last) => last.next ?? undefined,
    queryFn: async ({ pageParam }) => (await apiRequest("GET", `/api/social/logs?${new URLSearchParams({
      ...(businessId ? { businessId: String(businessId) } : {}), status, platform, q, ...(pageParam ? { before: String(pageParam) } : {}),
    })}`)).json(),
  });
  const lines = (logs.data?.pages ?? []).flatMap((p) => p.items);
  const filtered = !!(status || platform || q);
  const last = logs.data?.pages[logs.data.pages.length - 1];
  return (
    <section data-testid="social-logs">
      <GoogleSectionHeader title={all ? "All clients" : "Activity"} description="Times are shown in your browser&rsquo;s timezone. Lines are kept for 90 days." />
      <div className="space-y-4">
        <Toolbar
          search={{ value: search, onChange: setSearch, placeholder: "Search logs", testId: "input-logs-search" }}
          activeFilters={(status ? 1 : 0) + (platform ? 1 : 0)}
          filters={<>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Status</span>
              <select aria-label="Log status filter" className={selectClass} value={status} onChange={(e) => setStatus(e.target.value)} data-testid="select-logs-status">
                <option value="">All statuses</option>
                {Object.entries(STATUS).map(([k, s]) => <option key={k} value={k}>{s.label}</option>)}
              </select>
            </label>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Platform</span>
              <select aria-label="Log platform filter" className={selectClass} value={platform} onChange={(e) => setPlatform(e.target.value)} data-testid="select-logs-platform">
                {["", ...PLATFORMS].map((p) => <option key={p} value={p}>{p === "x" ? "X (Twitter)" : p ? networkName(p) : "All platforms"}</option>)}
              </select>
            </label>
          </>}
        />
        {logs.isLoading && <div className="space-y-2" aria-busy="true" data-testid="social-logs-loading"><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /></div>}
        {logs.isError && (
          <Notice tone="danger" testId="alert-social-logs" action={<GooglePill size="sm" label="Retry" onClick={() => void logs.refetch()} />}>
            Could not load the logs: {apiErrorMessage(logs.error)}
          </Notice>
        )}
        {!logs.isLoading && !logs.isError && !lines.length && (
          <p className="text-sm text-muted-foreground" data-testid="text-social-logs-empty">
            {filtered ? "No log lines match your search or filters." : "Nothing has happened yet. Connecting an account, writing a post and everything a network answers will show up here."}
          </p>
        )}
        {lines.length > 0 && (
          <div className="overflow-x-auto">
            <table className="g-table" data-testid="table-social-logs">
              <thead>
                <tr><th>Time</th><th>Status</th><th>Action</th><th>Account</th>{all && <th>{businessWord("one", true)}</th>}<th>Detail</th><th><span className="sr-only">Post</span></th></tr>
              </thead>
              <tbody>
                {lines.map((l) => {
                  const s = STATUS[l.status] ?? STATUS.info;
                  const link = /^https:\/\//.test(l.detail ?? "");
                  return (
                    <tr key={l.id} data-testid={`row-log-${l.id}`}>
                      <td className="whitespace-nowrap tabular-nums g-text-2">{new Date(l.created_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td>
                      <td><span className={`g-chip g-chip--sm ${s.cls}`}>{s.label}</span></td>
                      <td className="whitespace-nowrap">{LOG_ACTIONS[l.action] ?? l.action}</td>
                      <td>
                        {l.platform || l.account
                          ? <span className="inline-flex items-center gap-1.5">{l.platform && <NetworkIcon platform={l.platform} />}<span className="max-w-[14rem] truncate">{l.account ?? networkName(l.platform ?? "")}</span></span>
                          : <span className="g-text-2">—</span>}
                      </td>
                      {all && <td className="g-text-2">{l.business_name ?? "—"}</td>}
                      <td className="min-w-[16rem] break-words">
                        {link ? <a className="g-link break-all" href={l.detail!} target="_blank" rel="noopener noreferrer">{l.detail}</a> : l.detail}
                      </td>
                      <td className="whitespace-nowrap">
                        {l.post_id && l.post_exists
                          ? <a className="g-link" href={socialHref("posts", l.business_id ? String(l.business_id) : "all", { post: l.post_id })} data-testid={`link-log-post-${l.id}`}>Open post</a>
                          : l.post_id && !l.post_exists ? <span className="g-text-2">Post deleted</span> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {last?.next && (
          <GooglePill label={logs.isFetchingNextPage ? "Loading…" : "Load more"} disabled={logs.isFetchingNextPage} onClick={() => void logs.fetchNextPage()} testId="button-logs-more" />
        )}
        {/* For developers: the same events, sent to their own server (Settings → API → Webhooks). */}
        <p className="text-sm text-muted-foreground" data-testid="text-logs-webhooks">
          Want your own system told when a post is published or fails? <a className="g-link" href={isSocialSite() ? "/settings#webhooks" : "/settings/api?api=webhooks"} data-testid="link-logs-webhooks">Set up webhooks</a>
        </p>
      </div>
    </section>
  );
}
