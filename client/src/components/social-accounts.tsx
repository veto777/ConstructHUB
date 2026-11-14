/**
 * Social Media → Accounts: every connected account with how it is doing (server/social/accounts.ts,
 * GET /api/social/accounts/health) — its network, name and id, the Page it sits under, a status chip, when it last
 * published, and a ⋯ menu: Reconnect (the network's sign-in again), Refresh (read the accounts again) and
 * Disconnect this account (DELETE /api/social/accounts/:id — the others stay). SocialReconnectBanner is the
 * Overview's notice when any account needs reconnecting.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal } from "lucide-react";
import { apiErrorMessage, apiRequest } from "@/lib/queryClient";
import { Notice } from "@/components/app-ui";
import { GooglePill, GoogleSectionHeader } from "@/components/google";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { NetworkIcon, networkName } from "@/components/social-week";
import { socialHref } from "@/components/social-tool/nav";

export type AccountHealth = {
  id: string; platform: string; name: string; externalId: string | null; parentId: string | null; parentName: string | null;
  status: "healthy" | "expiring" | "needs_reconnect" | "error" | null; lastError: string | null; tokenExpiresAt: string | null; renewsItself: boolean;
  connectedAt: string | null; lastPublishedAt: string | null; network: string | null;
};
type Health = { provider: "native" | "outstand" | null; accounts: AccountHealth[] };

const STATUS: Record<string, { label: string; cls: string }> = {
  healthy: { label: "Healthy", cls: "g-open" }, expiring: { label: "Expiring soon", cls: "" },
  needs_reconnect: { label: "Reconnect needed", cls: "g-closed" }, error: { label: "Error", cls: "g-closed" },
};
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : null);

export function useAccountsHealth(businessId: number | null, enabled = true) {
  return useQuery<Health>({
    queryKey: ["/api/social", "accounts-health", businessId], enabled, refetchInterval: 60_000,
    queryFn: async () => (await apiRequest("GET", `/api/social/accounts/health${businessId ? `?businessId=${businessId}` : ""}`)).json(),
  });
}

/** Overview: said once, above everything, when a connected account can no longer post until it is signed in again. */
export function SocialReconnectBanner({ businessId, business }: { businessId: number | null; business: string }) {
  const health = useAccountsHealth(businessId);
  const broken = (health.data?.accounts ?? []).filter((a) => a.status === "needs_reconnect");
  if (!broken.length) return null;
  return (
    <Notice tone="warning" testId="notice-social-reconnect" title={broken.length === 1 ? `${broken[0].name} needs reconnecting` : `${broken.length} accounts need reconnecting`}
      action={<GooglePill size="sm" href={socialHref("accounts", business)} label="Open Accounts" />}>
      <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
        {broken.map((a) => <span key={a.id} className="inline-flex items-center gap-1.5"><NetworkIcon platform={a.platform} />{a.name}</span>)}
      </span>{" "}
      Posts to {broken.length === 1 ? "this account" : "these accounts"} fail until you sign in again.
    </Notice>
  );
}

export function SocialAccountsTable({ businessId, networks }: { businessId: number | null; /** The networks the Connect buttons offer here: Reconnect opens the sign-in only for one of these. */ networks: readonly string[] }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const scope = businessId ? `?businessId=${businessId}` : "";
  const health = useAccountsHealth(businessId);
  const provider = health.data?.provider ?? null;
  const [confirm, setConfirm] = useState<AccountHealth | null>(null);
  const refresh = () => void qc.invalidateQueries({ queryKey: ["/api/social"] });
  const reread = useMutation({
    mutationFn: async () => (await apiRequest("POST", `/api/social/${provider}/refresh${scope}`)).json(),
    onSuccess: () => { refresh(); toast({ title: "Accounts refreshed" }); },
    onError: (e) => toast({ title: "Couldn't read your accounts", description: apiErrorMessage(e), variant: "destructive" }),
  });
  const reconnect = useMutation({
    mutationFn: async (network: string) => (await apiRequest("POST", `/api/social/${provider}/connect${scope}`, { network })).json() as Promise<{ authUrl: string }>,
    onSuccess: (d) => window.location.assign(d.authUrl),
    onError: (e) => toast({ title: "Couldn't start reconnecting", description: apiErrorMessage(e), variant: "destructive" }),
  });
  const disconnect = useMutation({
    mutationFn: async (a: AccountHealth) => (await apiRequest("DELETE", `/api/social/accounts/${encodeURIComponent(a.id)}${scope}`)).json() as Promise<{ name: string; cancelled: number; drafted: number }>,
    onSuccess: (d) => {
      setConfirm(null); refresh();
      const parts = [d.cancelled ? `${d.cancelled} scheduled post${d.cancelled === 1 ? "" : "s"} cancelled for this account` : "", d.drafted ? `${d.drafted} moved to drafts` : ""].filter(Boolean);
      toast({ title: `${d.name} disconnected`, description: parts.length ? `${parts.join(" · ")}.` : undefined });
    },
    onError: (e) => { setConfirm(null); toast({ title: "Couldn't disconnect", description: apiErrorMessage(e), variant: "destructive" }); },
  });
  /** Bluesky and Mastodon sign in through a small form, and a network not offered here has no button: both lead to the Connect section. */
  const startReconnect = (a: AccountHealth) => {
    const form = provider === "native" && (a.network === "bluesky" || a.network === "mastodon");
    if (a.network && networks.includes(a.network) && !form) return reconnect.mutate(a.network);
    document.querySelector(`[data-testid="network-${a.network}"]`)?.scrollIntoView({ block: "center" });
    toast({ title: `Reconnect ${a.name}`, description: `Choose ${networks.includes(a.network ?? "") ? "Add another" : "Connect"} on ${networkName(a.platform)} above and sign in with the same account.` });
  };
  const accounts = health.data?.accounts ?? [];
  if (health.isLoading) return <div className="space-y-2" aria-busy="true" data-testid="social-accounts-loading"><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /></div>;
  if (health.isError && !health.data) return (
    <Notice tone="danger" testId="alert-social-accounts-health" action={<GooglePill size="sm" label="Retry" onClick={() => void health.refetch()} />}>
      Could not load your accounts&rsquo; status: {apiErrorMessage(health.error)}
    </Notice>
  );
  if (!accounts.length) return null;
  const busy = reread.isPending || reconnect.isPending || disconnect.isPending;
  return (
    <section data-testid="social-accounts-health">
      <GoogleSectionHeader title="Your accounts" count={accounts.length} description="How each connected account is doing. Open ⋯ to reconnect, refresh or disconnect one account." />
      <div className="overflow-x-auto">
        <table className="g-table" data-testid="table-social-accounts">
          <thead><tr><th>Account</th><th>Status</th><th>Last published</th><th>Connected</th><th><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>
            {accounts.map((a) => {
              const s = a.status ? STATUS[a.status] : { label: "Connected", cls: "" };
              const expires = day(a.tokenExpiresAt);
              return (
                <tr key={a.id} data-testid={`row-account-${a.id}`}>
                  <td>
                    {/* An account under its Page (Instagram linked to a Facebook Page) is indented beneath it. */}
                    <div className={`flex min-w-0 items-start gap-2.5 ${a.parentId ? "pl-7" : ""}`}>
                      <NetworkIcon platform={a.platform} className="mt-0.5 h-5 w-5" />
                      <div className="min-w-0">
                        <p className="truncate font-medium">{a.name}</p>
                        <p className="truncate text-xs g-text-2">
                          {networkName(a.platform)}{a.externalId ? ` · ID ${a.externalId}` : ""}{a.parentName ? ` · under ${a.parentName}` : ""}
                        </p>
                      </div>
                    </div>
                  </td>
                  <td>
                    <span className={`g-chip g-chip--sm ${s.cls}`} data-testid={`chip-account-status-${a.id}`}>{s.label}</span>
                    {a.lastError && <p className="mt-1 max-w-[22rem] break-words text-xs g-closed" role="alert">{a.lastError}</p>}
                    {a.status === "expiring" && expires && <p className="mt-1 max-w-[22rem] text-xs g-text-2">Sign-in ends {expires}. {a.renewsItself ? "It renews by itself the next time ConstructHUB posts to this account." : "Reconnect before then."}</p>}
                  </td>
                  <td className="whitespace-nowrap">{a.lastPublishedAt ? new Date(a.lastPublishedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : <span className="g-text-2">Never</span>}</td>
                  <td className="whitespace-nowrap g-text-2">{day(a.connectedAt) ?? "—"}</td>
                  <td className="text-right">
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button type="button" className="g-pill g-pill--quiet g-pill--sm" aria-label={`Actions for ${a.name}`} disabled={busy} data-testid={`button-account-menu-${a.id}`}>
                          <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onSelect={() => startReconnect(a)} data-testid={`menu-account-reconnect-${a.id}`}>Reconnect</DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => reread.mutate()} data-testid={`menu-account-refresh-${a.id}`}>Refresh</DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => setConfirm(a)} data-testid={`menu-account-disconnect-${a.id}`}>Disconnect this account</DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <AlertDialog open={!!confirm} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
        <AlertDialogContent data-testid="dialog-disconnect-account">
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect {confirm?.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              ConstructHUB forgets this {confirm ? networkName(confirm.platform) : ""} sign-in; your other accounts stay connected. A scheduled post that also goes to
              other accounts still goes to them. A scheduled post that was only going here is kept as a draft. Posts already published stay on the network.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction disabled={disconnect.isPending} onClick={(e) => { e.preventDefault(); if (confirm) disconnect.mutate(confirm); }} data-testid="button-disconnect-account-confirm">Disconnect</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
