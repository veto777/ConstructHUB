import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Toolbar } from "@/components/app-ui";
import { GoogleSectionHeader, GoogleList, GoogleListRow, GooglePill } from "@/components/google";
import { useToast } from "@/hooks/use-toast";
import { NetworkIcon, networkName } from "@/components/social-week";
import { destinationSchema, platforms, type Destination } from "@shared/social";
import { businessWord, suiteTerms, suiteWords } from "@/lib/site";

// Google's rounded field shape for the native selects (the surface supplies the hairline colour).
const selectClass = "h-10 w-full rounded-full border border-input bg-background px-4 text-sm";

export const refreshSocial = () => queryClient.invalidateQueries({ queryKey: ["/api/social"] });

export function Pager({ offset, setOffset, more, label }: { offset: number; setOffset: (n: number) => void; more: boolean; label: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm g-text-2">
      <GooglePill size="sm" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 25))} label={`Previous ${label}`} />
      <span className="tabular-nums">Page {offset / 25 + 1}</span>
      <GooglePill size="sm" disabled={!more} onClick={() => setOffset(offset + 25)} label={`Next ${label}`} />
    </div>
  );
}

export function BusinessSelector({ value, onChange, accountTotal }: { value: string | null; onChange: (v: string) => void; /** Businesses in the whole account (unfiltered), so the empty state can tell "account is empty" apart from "this search matched nothing". */ accountTotal?: number | null }) {
  const [expanded, setExpanded] = useState(false);
  const choose = (next: string) => { onChange(next); setExpanded(false); };
  const [search, setSearch] = useState(""), [offset, setOffset] = useState(0), [linked, setLinked] = useState("all");
  const [selected, setSelected] = useState<Record<number, { name: string; cadence: number; period: string }>>({});
  const [bulk, setBulk] = useState(false), [text, setText] = useState(""), [bulkMedia, setBulkMedia] = useState(""), [schedule, setSchedule] = useState(""), [mode, setMode] = useState("approval"), [jobOffset, setJobOffset] = useState(0), [jobSearch, setJobSearch] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const { toast } = useToast();
  const { data, error } = useQuery<any>({ queryKey: ["/api/social", "businesses", search, offset, linked], queryFn: async () => (await apiRequest("GET", `/api/social/businesses?${new URLSearchParams({ search, offset: String(offset), linked })}`)).json() });
  const { data: jobs } = useQuery<any>({ queryKey: ["/api/social", "bulk", jobOffset, jobSearch], enabled: bulk, refetchInterval: 15000, queryFn: async () => (await apiRequest("GET", `/api/social/bulk?offset=${jobOffset}&search=${encodeURIComponent(jobSearch)}`)).json() });
  const mutation = useMutation({ mutationFn: async (body: any) => (await apiRequest("POST", "/api/social/bulk", body)).json(), onSuccess: () => { refreshSocial(); setRequestId(crypto.randomUUID()); toast({ title: "Bulk work queued", description: `Review each ${businessWord()} result below.` }); }, onError: (e: Error) => toast({ title: "Bulk action failed", description: e.message, variant: "destructive" }) });
  const ids = Object.keys(selected).map(Number);
  // Owner, 2026-10-12: "i did not know you can select a company". An account with one business opens it at once;
  // with more, each row has a visible Open button and the hint above the list says what to do.
  // ?pick=1 is "show me the list" (the bar's "All businesses and bulk actions"): no automatic opening then.
  const picking = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("pick") === "1";
  const only = !picking && !search && linked === "all" && offset === 0 && data?.total === 1 && data?.items?.length === 1 ? String(data.items[0].id) : null;
  useEffect(() => { if (!value && only) onChange(only); }, [value, only]); // eslint-disable-line react-hooks/exhaustive-deps
  function enqueue(kind: string, draft = true, enabled = true) {
    mutation.mutate({ requestId, businessIds: ids, kind, ...(kind === "post" ? { text, draft, mediaUrls: bulkMedia.split("\n").map(v => v.trim()).filter(Boolean), ...(schedule ? { scheduledTime: new Date(schedule).toISOString() } : {}) } : {}), ...(kind === "settings" ? { enabled, mode, cadences: ids.map(businessId => ({ businessId, cadence: selected[businessId].cadence, period: selected[businessId].period })) } : {}) });
  }
  if (value && !expanded) return (
    <section className="flex min-w-0 flex-wrap items-center justify-between gap-2" aria-label={`Selected ${businessWord()}`}>
      <p className="min-w-0 break-words text-sm font-medium">{value === "all" ? "All-clients calendar" : data?.items?.find((b: any) => String(b.id) === value)?.business_name || `Selected ${businessWord()}`}</p>
      <GooglePill size="sm" onClick={() => setExpanded(true)} label={`Change ${businessWord()} / bulk actions`} testId="button-change-business" />
    </section>
  );
  return (
    <section>
      <GoogleSectionHeader
        title={businessWord("one", true)}
        description={suiteWords(error ? "Businesses unavailable." : data ? (data.total === 0 ? "No businesses yet. Add one in Locations, then come back here." : data.total === 1 ? "Your business. Open it to connect accounts, write posts and set auto mode." : `${data.total} businesses. Click Open on the one you want to work on.`) : "Loading businesses…")}
        actions={<>
          {value && <GooglePill size="sm" onClick={() => setExpanded(false)} label="Close switcher" />}
          {/* Account total, not the search-filtered page total: a search narrowed to one match must not hide the all-clients view. */}
          {(accountTotal ?? data?.total ?? 0) > 1 && <GooglePill size="sm" onClick={() => choose("all")} label="All-clients calendar" />}
          <GooglePill size="sm" selected={bulk} ariaPressed={bulk} onClick={() => setBulk(!bulk)} testId="button-bulk-actions" label={`Bulk actions (${ids.length})`} />
        </>}
      />
      <div className="space-y-4">
        <Toolbar
          search={{ value: search, onChange: (v) => { setSearch(v); setOffset(0); }, placeholder: `Search ${businessWord("many")}` }}
          filters={
            <select aria-label="Google linkage filter" className={selectClass} value={linked} onChange={e => { setLinked(e.target.value); setOffset(0); }}>
              <option value="all">All {businessWord("many")}</option>
              <option value="linked">Google linked</option>
              <option value="unlinked">Not linked</option>
            </select>
          }
        />
        {error && <p role="alert" className="text-sm text-destructive">Could not load {businessWord("many")}.</p>}
        {/* The account-total call decides which empty state applies: an empty account says so (and
            points at where one is added) even mid-search; a live search/filter with businesses in the account
            says nothing matched. The page result's own total can't tell those apart — it is already
            filtered, so a zero-match search reports total 0. */}
        {!error && data && (data.items || []).length === 0 && accountTotal === 0 && (
          <div className="rounded-xl border bg-card py-12 text-center" data-testid="empty-social-businesses">
            <p className="text-sm font-medium">No {businessWord("many")} yet</p>
            <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
              {suiteTerms().addLabel} to start posting — it appears here as a {businessWord()} you can connect to Google and the social platforms.
            </p>
            <GooglePill className="mt-4" href={suiteTerms().addHref} label={suiteTerms().addLabel} testId="link-add-location" />
          </div>
        )}
        {!error && data && (data.items || []).length === 0 && accountTotal != null && accountTotal > 0 && (
          <p className="text-sm text-muted-foreground" data-testid="text-no-business-match">No {businessWord("many")} match your search or filter.</p>
        )}
        {(data?.items || []).length > 0 && (
          <GoogleList testId="list-social-businesses">
            {(data?.items || []).map((b: any) => (
              <GoogleListRow
                key={b.id}
                size="md"
                className={value === String(b.id) ? "bg-[color:var(--g-hover)] -mx-4 px-4 sm:-mx-0 sm:px-0" : undefined}
                title={<span className="inline-flex items-center gap-3">
                  {bulk && <input type="checkbox" aria-label={`Select ${b.business_name} for bulk`} checked={!!selected[b.id]} onChange={e => setSelected(old => { const next = { ...old }; if (e.target.checked) next[b.id] = { name: b.business_name, cadence: 1, period: "week" }; else delete next[b.id]; return next; })} />}
                  <button type="button" className="g-link min-h-10 rounded px-1 text-left font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => choose(String(b.id))} aria-current={value === String(b.id) ? "true" : undefined}>{b.business_name}</button>
                </span>}
                meta={[b.city, b.gbp_location_name ? <span key="g" className="g-open">Google linked</span> : null]}
                trailing={<GooglePill size="sm" variant={value === String(b.id) ? "outline" : "solid"} label={value === String(b.id) ? "Open now" : "Open"} onClick={() => choose(String(b.id))} testId={`button-open-business-${b.id}`} />}
              />
            ))}
          </GoogleList>
        )}
        <Pager offset={offset} setOffset={setOffset} more={offset + 25 < (data?.total || 0)} label={businessWord("many")} />
        {bulk && <div className="space-y-3 g-divider pt-4">
          <h3 className="g-card__title g-card__title--md">Bulk actions for {ids.length} selected {businessWord("many")}</h3>
          <div className="flex flex-wrap gap-2">
            <GooglePill size="sm" onClick={() => setSelected(old => ({ ...old, ...Object.fromEntries((data?.items || []).map((b: any) => [b.id, old[b.id] || { name: b.business_name, cadence: 1, period: "week" }])) }))} label="Select this page" />
            <GooglePill size="sm" onClick={() => setSelected({})} label="Clear selection" />
          </div>
          <p className="text-sm text-muted-foreground">Selection is retained across search pages, up to 1,000 {businessWord("many")}. Each {businessWord()} uses its saved destination mapping.</p>
          <Textarea aria-label="Bulk post text" placeholder="Update for {business} in {city}. Call {phone}." value={text} onChange={e => { setText(e.target.value); setRequestId(crypto.randomUUID()); }} />
          <p className="text-xs text-muted-foreground">Variables: {"{business}, {city}, {phone}"}. Missing facts fail that {businessWord()} with a visible error. Attachments are shared across selected {businessWord("many")}; each destination must satisfy its platform requirements.</p>
          <Textarea aria-label="Bulk media URLs" placeholder="Public HTTPS media URLs, one per line (optional)" value={bulkMedia} onChange={e => { setBulkMedia(e.target.value); setRequestId(crypto.randomUUID()); }} />
          <Input aria-label="Bulk schedule time" type="datetime-local" value={schedule} onChange={e => setSchedule(e.target.value)} />
          <div className="flex flex-wrap gap-2">
            <GooglePill variant="solid" disabled={!ids.length || !text.trim() || mutation.isPending} onClick={() => enqueue("post")} label="Create bulk drafts" />
            <GooglePill disabled={!ids.length || !text.trim() || mutation.isPending} onClick={() => enqueue("post", false)} label="Queue bulk posts" />
          </div>
          <details>
            <summary className="cursor-pointer text-sm font-medium g-accent">Per-{businessWord()} cadence (defaults to once a week)</summary>
            <div className="mt-2 max-h-64 space-y-2 overflow-auto">
              {ids.map(id => (
                <div key={id} className="flex items-center gap-2">
                  <span className="flex-1 truncate text-sm">{selected[id].name}</span>
                  <Input className="w-20" type="number" min={1} max={7} aria-label={`Cadence for ${selected[id].name}`} value={selected[id].cadence} onChange={e => setSelected({ ...selected, [id]: { ...selected[id], cadence: Number(e.target.value) } })} />
                  <select className={selectClass + " w-auto"} aria-label={`Period for ${selected[id].name}`} value={selected[id].period} onChange={e => setSelected({ ...selected, [id]: { ...selected[id], period: e.target.value } })}>
                    <option value="week">per week</option>
                    <option value="day">per day</option>
                  </select>
                </div>
              ))}
            </div>
          </details>
          <div className="max-w-sm space-y-1.5">
            <label className="text-sm font-medium">Bulk publishing mode</label>
            <select aria-label="Bulk publishing mode" className={selectClass} value={mode} onChange={e => setMode(e.target.value)}>
              <option value="approval">Approval drafts</option>
              <option value="automatic">Automatically publish without review</option>
            </select>
          </div>
          <div className="flex flex-wrap gap-2">
            {[["settings", "Enable selected auto modes"], ["disable", "Disable selected auto modes"], ["sync", "Refresh selected GBP sources"], ["generate", "Generate selected drafts"]].map(([kind, label]) => <GooglePill key={kind} disabled={!ids.length || mutation.isPending} onClick={() => enqueue(kind === "disable" ? "settings" : kind, true, kind !== "disable")} label={label} />)}
          </div>
          <p className="text-xs text-muted-foreground">{`Enabling uses each ${businessWord()}’s existing content mix and daily writing limit. Automatic publishing is explicit permission for every selected ${businessWord()}. The account-wide daily writing limit still applies.`}</p>
          <h3 className="g-card__title g-card__title--md">Bulk results</h3>
          <Input aria-label="Search bulk results" type="search" value={jobSearch} onChange={e => { setJobSearch(e.target.value); setJobOffset(0); }} placeholder={`Search ${businessWord()} or status`} />
          {(jobs?.items || []).length > 0 && <GoogleList>{(jobs?.items || []).map((j: any) => <p key={j.id} className="g-card text-sm">{j.business_name} · {j.kind} · {j.state}{j.error ? <span className="g-closed"> — {j.error}</span> : ""}</p>)}</GoogleList>}
          <Pager offset={jobOffset} setOffset={setJobOffset} more={jobs?.hasMore || false} label="results" />
        </div>}
      </div>
    </section>
  );
}

export function MappingEditor({ businessId, defaults }: { businessId: number; defaults: Destination[] }) {
  const [search, setSearch] = useState(""), [offset, setOffset] = useState(0), [draft, setDraft] = useState<Destination[] | null>(null);
  const choices = draft ?? defaults;
  const { toast } = useToast();
  const { data } = useQuery<any>({ queryKey: ["/api/social", "accounts", businessId, search, offset], queryFn: async () => (await apiRequest("GET", `/api/social/accounts?businessId=${businessId}&search=${encodeURIComponent(search)}&offset=${offset}`)).json() });
  const mutation = useMutation({ mutationFn: async ({ path, body }: { path: string; body?: any }) => (await apiRequest(path === "/mapping" ? "PUT" : "POST", `/api/social${path}?businessId=${businessId}`, body)).json(), onSuccess: () => { refreshSocial(); toast({ title: `${businessWord("one", true)} account configuration saved` }); }, onError: (e: Error) => toast({ title: "Account mapping", description: e.message, variant: "destructive" }) });
  const patch = (id: string, values: Partial<Destination>) => setDraft(choices.map(d => d.accountId === id ? { ...d, ...values } : d));
  return (
    <details className="g-card border-t">
      <summary className="cursor-pointer g-card__title g-card__title--md">Map accounts and pages to this {businessWord()}</summary>
      <div className="space-y-3 pt-3">
        <p className="text-sm text-muted-foreground">{`Choose up to 20 destinations. These become composer defaults and bulk destinations. Saving a mapping pauses this ${businessWord()}’s auto mode for review.`}</p>
        <Input aria-label="Search social accounts" type="search" value={search} onChange={e => { setSearch(e.target.value); setOffset(0); }} placeholder="Search account or platform" />
        {(data?.items || []).map((a: any) => {
          const d = choices.find(d => d.accountId === a.id);
          return (
            <div key={a.id} className="space-y-2 rounded-lg border p-3">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" aria-label={`Map: ${a.name} · ${a.platform}`} className="focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" disabled={!platforms.includes(a.platform)} checked={!!d} onChange={e => setDraft(e.target.checked ? [...choices, destinationSchema.parse({ accountId: a.id, platform: a.platform })] : choices.filter(d => d.accountId !== a.id))} />
                Map <NetworkIcon platform={a.platform} /> {a.name} · {networkName(a.platform)}
              </label>
              {d && ["facebook", "linkedin", "pinterest", "reddit", "tumblr"].includes(a.platform) && <><GooglePill size="sm" disabled={mutation.isPending} onClick={() => mutation.mutate({ path: `/accounts/${a.id}/pages` })} label={`Discover pages for ${a.name}`} /><TargetPicker businessId={businessId} account={a} destination={d} onChange={value => patch(a.id, ["pinterest", "reddit", "tumblr"].includes(a.platform) ? { boardId: value || undefined } : { pageId: value || undefined })} /></>}
              {d && ["youtube", "pinterest", "reddit"].includes(a.platform) && <Input aria-label={`Default title for ${a.name}`} value={d.title || ""} onChange={e => patch(a.id, { title: e.target.value })} />}
            </div>
          );
        })}
        <Pager offset={offset} setOffset={setOffset} more={data?.hasMore || false} label="accounts" />
        <p className="text-sm text-muted-foreground">{choices.length} destinations selected across pages.</p>
        <GooglePill disabled={mutation.isPending || choices.length > 20} onClick={() => mutation.mutate({ path: "/mapping", body: { destinations: choices } })} label={`Save ${businessWord()} mapping`} />
      </div>
    </details>
  );
}

function TargetPicker({ businessId, account, destination, onChange }: { businessId: number; account: any; destination: Destination; onChange: (id: string) => void }) {
  const [search, setSearch] = useState(""), [offset, setOffset] = useState(0);
  const { data } = useQuery<any>({ queryKey: ["/api/social", "targets", businessId, account.id, search, offset], queryFn: async () => (await apiRequest("GET", `/api/social/accounts/${account.id}/targets?businessId=${businessId}&offset=${offset}&search=${encodeURIComponent(search)}`)).json() });
  const selected = destination.pageId || destination.boardId || "";
  return (
    <div className="space-y-2">
      <Input aria-label={`Search pages for ${account.name}`} type="search" placeholder="Search page or board" value={search} onChange={e => { setSearch(e.target.value); setOffset(0); }} />
      <select className={selectClass} aria-label={`Map page for ${account.name}`} value={selected} onChange={e => onChange(e.target.value)}>
        <option value="">{account.platform === "linkedin" ? "Personal profile" : "Choose page / board"}</option>
        {selected && !(data?.items || []).some((p: any) => p.id === selected) && <option value={selected}>{selected} (saved selection)</option>}
        {(data?.items || []).map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
      <Pager offset={offset} setOffset={setOffset} more={data?.hasMore || false} label="pages" />
    </div>
  );
}
