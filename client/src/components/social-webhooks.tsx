/**
 * Webhooks (Settings → API → Webhooks; linked from Social Media → Logs): the account's own endpoints that ConstructHUB
 * calls when a post is published, fails or is scheduled, or an account needs reconnecting.
 *
 * Up to 5 HTTPS endpoints, each with its events and its own signing secret — shown once, when the endpoint is added
 * or the secret is rotated. Each endpoint shows whether it is on, why it was switched off (after 10 failed deliveries
 * in a row) and its last success; "Send test event" calls it now. The recent deliveries list shows what was sent
 * where, the answer, how long it took and which attempt it was. Comes with API access (server/social/webhooks.ts).
 */
import { useState } from "react";
import { Link } from "wouter";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Notice } from "@/components/app-ui";
import { GooglePill } from "@/components/google";
import { PlanRequired, planRequiredFrom } from "@/components/plan-required";
import { copyToClipboard } from "@/pages/settings/billing/format";
import { PLANS } from "@shared/plans";
import { API_PLAN_KEYS } from "@/pages/settings/api/api-keys-panel";

export const WEBHOOK_EVENT_LABELS: Record<string, string> = {
  "post.published": "A post was published",
  "post.failed": "A post failed",
  "post.scheduled": "A post was scheduled",
  "account.needs_reconnect": "An account needs reconnecting",
};
type Endpoint = { id: string; url: string; events: string[]; enabled: boolean; disabledReason: string | null; failures: number; lastSuccessAt: string | null; lastFailureAt: string | null; createdAt: string };
type Listing = { endpoints: Endpoint[]; events: string[]; max: number; apiEnabled: boolean };
type Delivery = { id: string; endpointId: string; url: string; event: string; state: string; attempt: number; statusCode: number | null; durationMs: number | null; error: string | null; nextAt: string | null; createdAt: string };
const STATE: Record<string, { label: string; cls: string }> = {
  delivered: { label: "Delivered", cls: "g-open" }, pending: { label: "Waiting", cls: "" }, failed: { label: "Failed", cls: "g-closed" }, cancelled: { label: "Cancelled", cls: "" },
};
const KEY = ["/api/social/webhooks"], DELIVERIES = ["/api/social/webhooks/deliveries"];
const host = (url: string) => { try { return new URL(url).host; } catch { return url; } };
const time = (v: string | null) => (v ? new Date(v).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—");

export function WebhooksPanel({ docsHref = "/developers#webhooks" }: { docsHref?: string } = {}) {
  const list = useQuery<Listing>({ queryKey: KEY, queryFn: async () => (await apiRequest("GET", "/api/social/webhooks")).json(), retry: false });
  const deliveries = useQuery<{ deliveries: Delivery[] }>({ queryKey: DELIVERIES, queryFn: async () => (await apiRequest("GET", "/api/social/webhooks/deliveries")).json(), enabled: !!list.data, refetchInterval: 30_000, retry: false });
  const [url, setUrl] = useState(""), [events, setEvents] = useState<string[]>(["post.published", "post.failed"]);
  const [secret, setSecret] = useState<{ host: string; value: string; copied: boolean } | null>(null);
  const [problem, setProblem] = useState(""), [tested, setTested] = useState<{ id: string; text: string; ok: boolean } | null>(null);
  const [removing, setRemoving] = useState<Endpoint | null>(null), [rotating, setRotating] = useState<Endpoint | null>(null);
  const refresh = () => { void queryClient.invalidateQueries({ queryKey: KEY }); void queryClient.invalidateQueries({ queryKey: DELIVERIES }); };
  const fail = (e: unknown) => setProblem(apiErrorMessage(e));
  const create = useMutation({
    mutationFn: async () => (await apiRequest("POST", "/api/social/webhooks", { url: url.trim(), events })).json() as Promise<{ endpoint: Endpoint; secret: string }>,
    onMutate: () => setProblem(""),
    onSuccess: (r) => { setSecret({ host: host(r.endpoint.url), value: r.secret, copied: false }); setUrl(""); refresh(); },
    onError: fail,
  });
  const change = useMutation({
    mutationFn: async (v: { id: string; body: Record<string, unknown> }) => (await apiRequest("PUT", `/api/social/webhooks/${v.id}`, v.body)).json(),
    onMutate: () => setProblem(""), onSuccess: refresh, onError: fail,
  });
  const rotate = useMutation({
    mutationFn: async (e: Endpoint) => ({ e, r: await (await apiRequest("POST", `/api/social/webhooks/${e.id}/rotate`)).json() as { secret: string } }),
    onMutate: () => setProblem(""),
    onSuccess: ({ e, r }) => { setSecret({ host: host(e.url), value: r.secret, copied: false }); refresh(); },
    onError: fail,
  });
  const remove = useMutation({
    mutationFn: async (id: string) => (await apiRequest("DELETE", `/api/social/webhooks/${id}`)).json(),
    onMutate: () => setProblem(""), onSuccess: refresh, onError: fail,
  });
  const test = useMutation({
    mutationFn: async (id: string) => ({ id, r: await (await apiRequest("POST", `/api/social/webhooks/${id}/test`)).json() as { ok: boolean; statusCode: number | null; durationMs: number; error: string | null } }),
    onMutate: () => { setProblem(""); setTested(null); },
    onSuccess: ({ id, r }) => { setTested({ id, ok: r.ok, text: r.ok ? `Your endpoint answered ${r.statusCode} in ${r.durationMs} ms.` : `The test did not get through. ${r.error ?? ""}` }); refresh(); },
    onError: fail,
  });

  if (list.isLoading) return <div className="space-y-3" aria-busy="true"><Skeleton className="h-24 w-full" /><Skeleton className="h-40 w-full" /></div>;
  if (list.error && planRequiredFrom(list.error)) return <PlanRequired module="socialPublishing" error={list.error} />;
  if (list.isError || !list.data) return <Notice tone="danger" testId="alert-webhooks" action={<GooglePill size="sm" label="Retry" onClick={() => void list.refetch()} />}>Could not load your webhooks: {apiErrorMessage(list.error)}</Notice>;
  const { endpoints, max, apiEnabled } = list.data;
  const eventNames = list.data.events;
  const full = endpoints.length >= max;
  const validUrl = /^https:\/\/[^\s/]+\.[^\s/]+/i.test(url.trim());
  return (
    <div className="space-y-6" data-testid="panel-webhooks">
      {!apiEnabled && (
        <Notice tone="info" testId="notice-webhooks-plan" action={<GooglePill size="sm" label="See plans" href="/pricing" />}>
          Webhooks come with API access{API_PLAN_KEYS[0] ? `, on the ${PLANS[API_PLAN_KEYS[0]].name} plan and above` : ""}. {endpoints.length ? "Your endpoints are kept, but nothing is sent to them on this plan." : ""}
        </Notice>
      )}
      {secret && (
        <Notice tone="warning" title={`Signing secret for ${secret.host}`} testId="notice-webhook-secret"
          action={<span className="flex flex-wrap gap-2">
            <GooglePill size="sm" variant="solid" label={secret.copied ? "Copied" : "Copy"} onClick={async () => { if (await copyToClipboard(secret.value)) setSecret({ ...secret, copied: true }); }} testId="button-webhook-copy-secret" />
            <GooglePill size="sm" label="I’ve saved it" onClick={() => setSecret(null)} testId="button-webhook-secret-done" />
          </span>}>
          <code className="break-all" data-testid="text-webhook-secret">{secret.value}</code>
          <span className="mt-1 block">Copy it now and keep it on your server. We can’t show it again; if you lose it, rotate the secret to get a new one.</span>
        </Notice>
      )}
      {problem && <Notice tone="danger" testId="alert-webhooks-problem">{problem}</Notice>}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Endpoints</CardTitle>
          <CardDescription>
            We send a signed POST to your address when something happens to a social post. {endpoints.length} of {max} used.{" "}
            <Link className="g-link" href={docsHref} data-testid="link-webhooks-docs">How to receive and check a call</Link>
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {!endpoints.length && <p className="text-sm text-muted-foreground" data-testid="text-webhooks-empty">No endpoints yet. Add the address of a page on your server that accepts a POST.</p>}
          {endpoints.map((e) => (
            <div key={e.id} className="space-y-2 rounded-lg border p-3" data-testid={`webhook-endpoint-${e.id}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className={`g-chip g-chip--sm ${e.enabled ? "g-open" : "g-closed"}`} data-testid={`status-webhook-${e.id}`}>{e.enabled ? "On" : "Switched off"}</span>
                <code className="min-w-0 flex-1 break-all text-sm">{e.url}</code>
              </div>
              {!e.enabled && e.disabledReason && <p className="text-sm text-destructive" data-testid={`text-webhook-disabled-${e.id}`}>{e.disabledReason}</p>}
              <p className="text-sm text-muted-foreground">
                {e.events.map((ev) => WEBHOOK_EVENT_LABELS[ev] ?? ev).join(" · ")}
                <span className="block">Last delivered: {time(e.lastSuccessAt)}{e.failures > 0 && e.enabled ? ` · ${e.failures} failed in a row (switched off at 10)` : ""}</span>
              </p>
              <div className="flex flex-wrap gap-2">
                <GooglePill size="sm" label={test.isPending && test.variables === e.id ? "Sending…" : "Send test event"} disabled={test.isPending || !apiEnabled} onClick={() => test.mutate(e.id)} testId={`button-webhook-test-${e.id}`} />
                <GooglePill size="sm" label="Rotate secret" disabled={rotate.isPending || !apiEnabled} onClick={() => setRotating(e)} testId={`button-webhook-rotate-${e.id}`} />
                <GooglePill size="sm" label={e.enabled ? "Switch off" : "Switch on"} disabled={change.isPending || !apiEnabled} onClick={() => change.mutate({ id: e.id, body: { enabled: !e.enabled } })} testId={`button-webhook-toggle-${e.id}`} />
                <GooglePill size="sm" variant="danger" label="Delete" disabled={remove.isPending} onClick={() => setRemoving(e)} testId={`button-webhook-delete-${e.id}`} />
              </div>
              {tested?.id === e.id && <p className={`text-sm ${tested.ok ? "" : "text-destructive"}`} role="status" data-testid={`text-webhook-tested-${e.id}`}>{tested.text}</p>}
            </div>
          ))}
          <form className="space-y-3 border-t pt-4" onSubmit={(ev) => { ev.preventDefault(); if (validUrl && events.length && !full) create.mutate(); }} data-testid="form-webhook-add">
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Add an endpoint</span>
              <Input type="url" inputMode="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://yourserver.com/hooks/constructhub" disabled={full || !apiEnabled} data-testid="input-webhook-url" />
              <span className="block text-xs text-muted-foreground">Must start with https:// and be reachable from the internet. Redirects are not followed.</span>
            </label>
            <fieldset className="space-y-1.5">
              <legend className="text-sm font-medium">Tell me when</legend>
              {eventNames.map((ev) => (
                <label key={ev} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={events.includes(ev)} onChange={(e) => setEvents(e.target.checked ? [...events, ev] : events.filter((x) => x !== ev))} data-testid={`checkbox-webhook-event-${ev}`} />
                  <span>{WEBHOOK_EVENT_LABELS[ev] ?? ev} <code className="text-xs text-muted-foreground">{ev}</code></span>
                </label>
              ))}
            </fieldset>
            <GooglePill type="submit" variant="solid" label={create.isPending ? "Adding…" : "Add endpoint"} disabled={!validUrl || !events.length || full || !apiEnabled || create.isPending} testId="button-webhook-add" />
            {full && <p className="text-sm text-muted-foreground">You have {max} endpoints, the most an account can have. Delete one to add another.</p>}
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Recent deliveries</CardTitle>
          <CardDescription>The last 50 calls we made. A call that fails is tried again after 1 minute, 5 minutes, 30 minutes, 2 hours and 12 hours.</CardDescription>
        </CardHeader>
        <CardContent>
          {deliveries.isError && <p className="text-sm text-destructive">Could not load deliveries: {apiErrorMessage(deliveries.error)}</p>}
          {deliveries.data && !deliveries.data.deliveries.length && <p className="text-sm text-muted-foreground" data-testid="text-deliveries-empty">Nothing sent yet. Use “Send test event” to see one here.</p>}
          {!!deliveries.data?.deliveries.length && (
            <div className="overflow-x-auto">
              <table className="g-table" data-testid="table-webhook-deliveries">
                <thead><tr><th>Time</th><th>Event</th><th>Endpoint</th><th>Result</th><th>Answer</th><th>Took</th><th>Attempt</th></tr></thead>
                <tbody>
                  {deliveries.data.deliveries.map((d) => {
                    const s = STATE[d.state] ?? { label: d.state, cls: "" };
                    return (
                      <tr key={d.id} data-testid={`row-delivery-${d.id}`}>
                        <td className="whitespace-nowrap tabular-nums g-text-2">{time(d.createdAt)}</td>
                        <td className="whitespace-nowrap"><code className="text-xs">{d.event}</code></td>
                        <td className="max-w-[14rem] truncate">{host(d.url)}</td>
                        <td className="whitespace-nowrap"><span className={`g-chip g-chip--sm ${s.cls}`}>{s.label}</span>{d.state === "pending" && d.nextAt && d.attempt > 0 ? <span className="g-text-2"> {time(d.nextAt)}</span> : null}</td>
                        <td className="min-w-[10rem]">{d.statusCode ?? "—"}{d.error ? <span className="g-text-2"> · {d.error}</span> : null}</td>
                        <td className="whitespace-nowrap tabular-nums">{d.durationMs == null ? "—" : `${d.durationMs} ms`}</td>
                        <td className="tabular-nums">{d.attempt || "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <AlertDialog open={!!removing} onOpenChange={(o) => { if (!o) setRemoving(null); }}>
        <AlertDialogContent data-testid="dialog-webhook-delete">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this endpoint?</AlertDialogTitle>
            <AlertDialogDescription>We stop calling {removing ? host(removing.url) : ""} at once, and its delivery history goes with it.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (removing) remove.mutate(removing.id); setRemoving(null); }} data-testid="button-webhook-delete-confirm">Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={!!rotating} onOpenChange={(o) => { if (!o) setRotating(null); }}>
        <AlertDialogContent data-testid="dialog-webhook-rotate">
          <AlertDialogHeader>
            <AlertDialogTitle>Rotate the signing secret?</AlertDialogTitle>
            <AlertDialogDescription>The current secret stops working right away. Calls are signed with the new one, so update your server as soon as you have it.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep the current one</AlertDialogCancel>
            <AlertDialogAction onClick={() => { if (rotating) rotate.mutate(rotating); setRotating(null); }} data-testid="button-webhook-rotate-confirm">Rotate</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
