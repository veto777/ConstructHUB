/**
 * Social Media → the posting schedule and its queue (server/social/queue.ts, shared/social-queue.ts).
 *
 *   PostingSchedulePanel   Calendar: the week's posting times, weekday by weekday — add a time, remove one, start from a preset
 *   MovePostDialog         Calendar: a scheduled post to another free time of the schedule, or to any time
 *   QueueNextSlots         Overview: the next three free times
 *   useSocialQueue         the read all three (and the week's empty slots, and New post's "Add to queue") share
 *
 * A time is on the schedule's own timezone clock; the Calendar around it shows the browser's, so every time here is
 * formatted from its instant, never from the "HH:MM" text, except inside the panel, which says its timezone.
 */
import { isSocialSite } from "@/lib/site";
import { useSocialAccount } from "@/social-site/use-social-account";
import { SOCIAL_PLANS, socialPlanForFeature, socialPriceLabel } from "@shared/social-plans";
import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Plus, X } from "lucide-react";
import { apiErrorMessage, apiRequest } from "@/lib/queryClient";
import { Notice } from "@/components/app-ui";
import { GooglePill, GoogleSectionHeader } from "@/components/google";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { refreshSocial } from "@/components/social-agency";
import { NetworkIcon, networkName } from "@/components/social-week";
import { socialHref } from "@/components/social-tool/nav";
import { businessWord } from "@/lib/site";
import { QUEUE_PRESETS, WEEKDAYS, emptySchedule, queueScheduleSchema, slotCount, type QueueSchedule, type QueueSlot } from "@shared/social-queue";

const selectClass = "h-10 w-full rounded-full border border-input bg-background px-4 text-sm";
export type QueueSlotView = { at: string; time: string; platforms: string[] | null; free: boolean };
export type QueueView = { schedule: QueueSchedule | null; timezone: string | null; upcoming: QueueSlotView[]; next: QueueSlotView[] };

/** "17:30" → "5:30 PM", the way the rest of the page writes a time. */
export const clockLabel = (time: string) => { const [h, m] = time.split(":").map(Number); return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`; };
const whenLabel = (at: string) => new Date(at).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function useSocialQueue(businessId: number | null, opts: { from?: string; days?: number; enabled?: boolean } = {}) {
  return useQuery<QueueView>({
    queryKey: ["/api/social", "queue", businessId, opts.from ?? "", opts.days ?? 7],
    enabled: !!businessId && opts.enabled !== false,
    refetchInterval: 60_000,
    queryFn: async () => (await apiRequest("GET", `/api/social/queue?${new URLSearchParams({ businessId: String(businessId), days: String(opts.days ?? 7), ...(opts.from ? { from: opts.from } : {}) })}`)).json(),
  });
}

/** The posting schedule, or — on a ConstructHUB Social plan without it — what plan it comes with. */
export function PostingSchedulePanel(props: { businessId: number; /** The networks of the connected accounts: what a time can be kept for. */ platforms: string[] }) {
  const account = useSocialAccount();
  if (account.data?.access.features.queue === false) {
    const needed = SOCIAL_PLANS[socialPlanForFeature("queue")];
    return (
      <section className="rounded-lg border border-border bg-card p-4 text-sm" data-testid="social-posting-schedule-plan">
        <h2 className="text-base font-semibold">Posting schedule</h2>
        <p className="mt-1 text-muted-foreground">
          Set the times your posts go out each week and add posts to the queue without picking a time. This comes with the {needed.name} plan ({socialPriceLabel(needed.key)} a month).{" "}
          {isSocialSite() && <a className="font-medium text-primary underline-offset-2 hover:underline" href="/plans" data-testid="link-queue-upgrade">Change plan</a>}
        </p>
      </section>
    );
  }
  return <PostingScheduleEditor {...props} />;
}

function PostingScheduleEditor({ businessId, platforms }: { businessId: number; platforms: string[] }) {
  const { toast } = useToast();
  const queue = useSocialQueue(businessId);
  const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const saved = queue.data?.schedule ?? null;
  // The week being edited; null = showing what is saved. Nothing is stored until Save.
  const [draft, setDraft] = useState<QueueSchedule | null>(null);
  const [adding, setAdding] = useState<{ day: number; time: string; platform: string } | null>(null);
  const current = draft ?? saved ?? emptySchedule(queue.data?.timezone ?? browserZone);
  const edit = (next: QueueSchedule) => setDraft(next);
  const problem = draft ? (() => { const r = queueScheduleSchema.safeParse(draft); return r.success ? "" : r.error.issues[0]?.message || "Check the posting times."; })() : "";
  const save = useMutation({
    mutationFn: async (schedule: QueueSchedule) => (await apiRequest("PUT", `/api/social/queue?businessId=${businessId}`, schedule)).json(),
    onSuccess: () => { setDraft(null); setAdding(null); void refreshSocial(); toast({ title: "Posting schedule saved", description: "Add to queue under New post uses these times." }); },
    onError: (e) => toast({ title: "Couldn’t save the posting schedule", description: apiErrorMessage(e), variant: "destructive" }),
  });
  const addSlot = () => {
    if (!adding || !/^\d{2}:\d{2}$/.test(adding.time)) return;
    const slot: QueueSlot = { time: adding.time, ...(adding.platform ? { platforms: [adding.platform as NonNullable<QueueSlot["platforms"]>[number]] } : {}) };
    edit({ ...current, days: current.days.map((d, i) => (i === adding.day ? [...d, slot].sort((a, b) => a.time.localeCompare(b.time)) : d)) });
    setAdding(null);
  };
  const total = slotCount(current);
  return (
    <section data-testid="social-posting-schedule">
      <GoogleSectionHeader
        title="Posting schedule"
        count={total || undefined}
        description={`The times your queued posts go out each week. Add to queue under New post gives a post the next free one. Times are in ${current.timezone.replace(/_/g, " ")}.`}
      />
      {queue.isLoading ? <div className="space-y-2" aria-busy="true"><Skeleton className="h-10 w-full" /><Skeleton className="h-24 w-full" /></div> : queue.isError ? (
        <Notice tone="danger" testId="alert-social-queue" action={<GooglePill size="sm" label="Retry" onClick={() => void queue.refetch()} />}>
          Could not load the posting schedule: {apiErrorMessage(queue.error)}
        </Notice>
      ) : (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm g-text-2">Start from</span>
            {QUEUE_PRESETS.map((p) => (
              <GooglePill key={p.key} size="sm" label={p.label} onClick={() => edit({ ...current, days: p.days })} testId={`button-queue-preset-${p.key}`} />
            ))}
            {total > 0 && <GooglePill size="sm" variant="quiet" label="Clear all times" onClick={() => edit({ ...current, days: emptySchedule("").days })} testId="button-queue-clear" />}
          </div>
          {!total && !draft && <p className="text-sm g-text-2" data-testid="text-queue-empty">No posting times yet. Pick a starting point above, or add a time under any day.</p>}
          <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-4 lg:grid-cols-7">
            {WEEKDAYS.map((name, day) => (
              <div key={name} className="rounded-xl border border-border p-3" data-testid={`queue-day-${day}`}>
                <div className="text-xs uppercase tracking-wide g-text-2">{name}</div>
                <ul className="mt-2 space-y-1.5">
                  {current.days[day].map((s, i) => (
                    <li key={`${s.time}-${i}`} className="flex items-center gap-1.5 rounded-lg border border-border px-2 py-1 text-sm">
                      <span className="tabular-nums">{clockLabel(s.time)}</span>
                      {s.platforms?.map((p) => <NetworkIcon key={p} platform={p} className="h-3.5 w-3.5" />)}
                      <button type="button" className="ml-auto rounded-full p-0.5 g-text-2 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        aria-label={`Remove ${clockLabel(s.time)} on ${name}`} onClick={() => edit({ ...current, days: current.days.map((d, j) => (j === day ? d.filter((_, k) => k !== i) : d)) })}
                        data-testid={`button-queue-remove-${day}-${i}`}><X className="h-3.5 w-3.5" aria-hidden="true" /></button>
                    </li>
                  ))}
                  {!current.days[day].length && <li className="text-xs g-text-2">No times</li>}
                </ul>
                {adding?.day === day ? (
                  <div className="mt-2 space-y-1.5">
                    <Input type="time" aria-label={`New time on ${name}`} value={adding.time} onChange={(e) => setAdding({ ...adding, time: e.target.value })} data-testid={`input-queue-time-${day}`} />
                    {platforms.length > 1 && (
                      <select aria-label="Which networks use this time" className={`${selectClass} h-9 px-3`} value={adding.platform} onChange={(e) => setAdding({ ...adding, platform: e.target.value })}>
                        <option value="">Every network</option>
                        {platforms.map((p) => <option key={p} value={p}>{networkName(p)} only</option>)}
                      </select>
                    )}
                    <div className="flex gap-1">
                      <GooglePill size="sm" variant="solid" label="Add" disabled={!adding.time} onClick={addSlot} testId={`button-queue-add-confirm-${day}`} />
                      <GooglePill size="sm" variant="quiet" label="Cancel" onClick={() => setAdding(null)} />
                    </div>
                  </div>
                ) : (
                  <GooglePill size="sm" variant="quiet" icon={Plus} label="Add slot" className="mt-2" onClick={() => setAdding({ day, time: "09:00", platform: "" })} testId={`button-queue-add-${day}`} />
                )}
              </div>
            ))}
          </div>
          <label className="block space-y-1.5 sm:max-w-xs">
            <span className="text-sm font-medium">Timezone of these times</span>
            <Input aria-label="Posting schedule timezone" value={current.timezone} onChange={(e) => edit({ ...current, timezone: e.target.value.trim() })} placeholder="America/New_York" data-testid="input-queue-timezone" />
          </label>
          {draft && (
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Save the posting schedule">
              <GooglePill variant="solid" label={save.isPending ? "Saving…" : "Save posting schedule"} disabled={save.isPending || !!problem} title={problem || undefined} onClick={() => save.mutate(draft)} testId="button-queue-save" />
              <GooglePill variant="quiet" label="Discard changes" disabled={save.isPending} onClick={() => { setDraft(null); setAdding(null); }} testId="button-queue-discard" />
              <span className={`text-sm ${problem ? "text-destructive" : "g-text-2"}`}>{problem || "Not saved yet. Posts already scheduled keep their times."}</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** Calendar → "Move" on a scheduled post: the next free times of the schedule, or a time typed in. */
export function MovePostDialog({ post, onClose }: { post: any | null; onClose: () => void }) {
  const { toast } = useToast();
  const businessId: number | null = post?.business_id ?? null;
  const queue = useSocialQueue(businessId, { days: 21, enabled: !!post });
  const [custom, setCustom] = useState("");
  useEffect(() => { setCustom(""); }, [post?.id]);
  const move = useMutation({
    mutationFn: async (scheduledTime: string) => (await apiRequest("POST", `/api/social/posts/${post.id}/move${businessId ? `?businessId=${businessId}` : ""}`, { scheduledTime })).json(),
    onSuccess: (p) => { void refreshSocial(); toast({ title: "Post moved", description: `It goes out ${whenLabel(p.scheduled_at)}.` }); onClose(); },
    onError: (e) => toast({ title: "Couldn’t move the post", description: apiErrorMessage(e), variant: "destructive" }),
  });
  const platform: string = post?.payload?.post?.content?.platform ?? "";
  // Free times this post's network may use, the one it already sits on left out.
  const free = (queue.data?.upcoming ?? []).filter((s) => s.free && (!s.platforms || s.platforms.includes(platform) || (platform === "twitter" && s.platforms.includes("x")))).slice(0, 12);
  const customAt = custom ? new Date(custom) : null;
  return (
    <Dialog open={!!post} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent data-testid="dialog-move-post">
        <DialogHeader>
          <DialogTitle>Move this post</DialogTitle>
          <DialogDescription>
            {post && <>Now set for {whenLabel(post.scheduled_at || post.due_at)} on {networkName(platform)}. Pick a free time from your posting schedule, or set any time.</>}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <p className="mb-2 text-sm font-medium">Free times in your posting schedule</p>
            {queue.isLoading ? <Skeleton className="h-9 w-full" /> : free.length ? (
              <div className="flex flex-wrap gap-2">
                {free.map((s) => <GooglePill key={`${s.at}-${s.time}`} size="sm" label={whenLabel(s.at)} disabled={move.isPending} onClick={() => move.mutate(s.at)} testId={`button-move-slot-${s.at}`} />)}
              </div>
            ) : <p className="text-sm g-text-2">{queue.data?.schedule && slotCount(queue.data.schedule) ? "No free time in the next three weeks." : `This ${businessWord()} has no posting schedule yet. Add your times under Posting schedule on this page.`}</p>}
          </div>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">Or another time (your browser&rsquo;s local time)</span>
            <Input type="datetime-local" aria-label="New time for this post" value={custom} onChange={(e) => setCustom(e.target.value)} data-testid="input-move-custom" />
          </label>
        </div>
        <DialogFooter>
          <GooglePill variant="quiet" label="Keep its time" onClick={onClose} />
          <GooglePill variant="solid" label="Move to this time" disabled={move.isPending || !customAt || Number.isNaN(+customAt) || +customAt < Date.now()} onClick={() => customAt && move.mutate(customAt.toISOString())} testId="button-move-custom" />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Overview: the next three free times of the posting schedule. */
export function QueueNextSlots({ businessId, business }: { businessId: number; business: string }) {
  const queue = useSocialQueue(businessId);
  const next = queue.data?.next ?? [];
  return (
    <section className="rounded-xl border border-border p-4" data-testid="social-queue-next">
      <div className="mb-2 flex items-center gap-2"><h2 className="text-lg font-medium">Next posting times</h2><Link className="g-link ml-auto text-sm" href={socialHref("calendar", business)}>Posting schedule</Link></div>
      {queue.isLoading ? <p className="text-sm g-text-2">Loading…</p> : queue.isError ? <p className="text-sm text-destructive" role="alert">Couldn&rsquo;t load the posting schedule — refresh to try again.</p> : next.length ? (
        <>
          <ul className="space-y-1.5">
            {next.map((s) => (
              <li key={`${s.at}-${s.time}`} className="flex items-center gap-2 text-sm">
                <span className="tabular-nums">{whenLabel(s.at)}</span>
                {s.platforms?.map((p) => <NetworkIcon key={p} platform={p} className="h-3.5 w-3.5" />)}
                <span className="g-text-2">· free</span>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-sm g-text-2"><Link className="g-link" href={socialHref("compose", business)}>Write a post</Link> and choose Add to queue to fill the next one.</p>
        </>
      ) : queue.data?.schedule && slotCount(queue.data.schedule) ? (
        <p className="text-sm g-text-2">Every posting time in the next 60 days has a post. <Link className="g-link" href={socialHref("calendar", business)}>Add more times</Link>.</p>
      ) : (
        <p className="text-sm g-text-2">No posting schedule yet. <Link className="g-link" href={socialHref("calendar", business)}>Set your posting times</Link>, then add posts to the queue without picking a time for each.</p>
      )}
    </section>
  );
}
