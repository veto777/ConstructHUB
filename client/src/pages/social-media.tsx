import { BusinessSelector, MappingEditor, Pager, refreshSocial } from "@/components/social-agency";
import { characterCount, latestPostsFirst, destinationLabel, loadComposerDraft, loadRowEdits, saveComposerDraft, saveRowEdits, type ComposerSubmission } from "@/components/social-drafts";
import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiErrorMessage, apiRequest } from "@/lib/queryClient";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Skeleton } from "@/components/ui/skeleton";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { AppPage, Notice, Toolbar } from "@/components/app-ui";
import { PlanRequired, planRequiredFrom } from "@/components/plan-required";
import { GoogleSectionHeader, GoogleList, GoogleListRow, GooglePill } from "@/components/google";
import { AlertTriangle, ExternalLink, Search } from "lucide-react";
import { SamplePreview, showSample } from "@/components/sample-preview";
import { useToast } from "@/hooks/use-toast";
import type { EntitlementsInfo } from "@/lib/pricing-display";
import {
  autoSchema,
  postSchema,
  publicMediaUrl,
  socialLimits,
  mixTypes,
  type AutoSettings,
  type Destination,
} from "@shared/social";
import { GuidesContent } from "@/pages/guides";
import { useUrlParam } from "@/hooks/use-url-param";
import { businessWord, isSocialSite } from "@/lib/site";
import { SocialYoutube } from "@/components/social-youtube";
import { YouTubePostPanel, youtubeProblem } from "@/components/social-youtube-post";
import { SocialConnect } from "@/components/social-connect";
import { SocialAccountStats, SocialPostInsights } from "@/components/social-insights";
import { SocialLogs } from "@/components/social-logs";
import { PostingSchedulePanel, QueueNextSlots } from "@/components/social-queue";
import { SocialAnalytics, SocialNetworkPerformance } from "@/components/social-analytics";
import { SocialInbox } from "@/components/social-inbox";
import { SocialAccountsTable, SocialReconnectBanner } from "@/components/social-accounts";
import { useLocation } from "wouter";
import { ToolBarSlot } from "@/components/tool/shell";
import { socialHref, socialViewOf, type SocialView } from "@/components/social-tool/nav";
import { NetworkBadge, NetworkIcon, SocialWeek, networkName } from "@/components/social-week";
import { XPreview } from "@/components/social-x";
import { TikTokDeclaration, TikTokPanel } from "@/components/social-tiktok";
import { TextActions, WriteForMe } from "@/components/social-writer";
import { ImportPosts } from "@/components/social-import";

// Google's rounded field shape for the native selects (the surface supplies the hairline colour).
const selectClass = "h-10 w-full rounded-full border border-input bg-background px-4 text-sm";

/** Post states in words (the server's tokens stay the filter values). */
const POST_STATE_LABELS: Record<string, string> = {
  draft: "Draft", queued: "Scheduled", submitting: "Sending", submitted: "Sent, waiting for the network",
  published: "Published", failed: "Failed", uncertain: "Unconfirmed", cancelled: "Cancelled",
};
const postStateLabel = (state: string) => POST_STATE_LABELS[state] ?? state;
/** One entry per network for the platform filter: "x" and the legacy "twitter" are one network (the server matches both). */
const PLATFORM_FILTERS = Object.keys(socialLimits).filter((p) => p !== "twitter");
/** The sample posts shown while a business has none (SamplePreview rules: obviously made up, never stored or sent).
 *  The social host samples a neutral trade — a customer there runs any kind of business; the main site keeps the roofer. */
const SAMPLE_POSTS = isSocialSite() ? [
  { id: "s1", platform: "facebook", state: "Scheduled", when: "Mon 9:00 AM", text: "Sample Coffee Co. just roasted a new batch of beans — bags are on the shelf this week." },
  { id: "s2", platform: "gbp", state: "Scheduled", when: "Wed 10:00 AM", text: "Sample Coffee Co. is open Saturdays this spring. Order ahead online." },
  { id: "s3", platform: "instagram", state: "Published", when: "Last Fri 4:30 PM", text: "Latte art of the week at 123 Example St." },
] as const : [
  { id: "s1", platform: "facebook", state: "Scheduled", when: "Mon 9:00 AM", text: "Sample Roofing Co. finished a full roof replacement on Example St this week — call for a free estimate." },
  { id: "s2", platform: "gbp", state: "Scheduled", when: "Wed 10:00 AM", text: "Sample Roofing Co. is open Saturdays this spring. Book your inspection online." },
  { id: "s3", platform: "instagram", state: "Published", when: "Last Fri 4:30 PM", text: "Before and after: new siding at 123 Example St." },
] as const;
/** What each account picks a destination from, when it isn't a page. */
const PICK_NOUN: Record<string, string> = { pinterest: "boards", reddit: "subreddits", tumblr: "blogs" };

// Mirrors the server's curated messages so a bad field is named before saving.
const settingsMessages: Record<string, string> = {
  cadence: "Posts per period must be a whole number from 1 to 7.",
  blackoutStart: "Blackout start must be an hour from 0 to 23.",
  blackoutEnd: "Blackout end must be an hour from 0 to 23.",
  aiDailyBudget: "Daily writing help must be a whole number from 0 to 20.",
  timezone: "Enter a valid timezone, for example America/New_York.",
  mix: "Choose at least one content type.",
  instructions: `${businessWord("one", true)} instructions must be 4,000 characters or fewer.`,
  examples: "Writing examples must be 4,000 characters or fewer.",
  destinations: "Choose valid accounts and pages (up to 20).",
};
function settingsProblem(settings: unknown): string {
  const r = autoSchema.safeParse(settings);
  if (r.success) return "";
  const issue = r.error.issues[0];
  return (
    settingsMessages[String(issue.path[0] ?? "")] ??
    (issue.message || "Check the auto mode settings.")
  );
}
/**
 * TikTok's old "Publish publicly" checkbox (tiktokPublic) is not carried into the composer: TikTok requires the
 * customer to choose who can view each post, with no default. Stored settings still honour it server-side.
 */
function withoutLegacyTikTok(ds: Destination[]): Destination[] {
  return ds.map(({ tiktokPublic, ...d }) => ({ ...d, tiktokPrivacy: d.tiktokPrivacy ?? "", allowComment: !!d.allowComment, allowDuet: !!d.allowDuet, allowStitch: !!d.allowStitch }) as Destination);
}
// Number inputs keep "" while cleared instead of turning into 0.
const numberInput = (value: string) =>
  value === "" ? "" : Number(value);

type Account = {
  id: string;
  platform: Destination["platform"];
  name: string;
  pages?: { id: string; name: string }[];
  boards?: { id: string; name: string }[];
};

/** Each view's title and line (the views: components/social-tool/nav.ts). */
const VIEW_HEAD: Record<SocialView, [string, string]> = {
  overview: ["Overview", "This week, what is coming up, and how your accounts are doing."],
  calendar: ["Calendar", "Every post by day, and the times your queued posts go out. The week is in your browser's timezone."],
  compose: ["New post", "Write once — every chosen account gets its own version."],
  posts: ["Posts", "Drafts, scheduled, published and failed posts, newest first."],
  logs: ["Logs", "Everything that happened to your posts and accounts, newest first."],
  analytics: ["Analytics", "How your posts did: views, likes, comments and shares, by network and by post."],
  inbox: ["Inbox", "Comments on your published posts. Pick a post to reply, hide or delete."],
  accounts: ["Accounts", "Connect your social accounts and choose where posts go."],
  auto: ["Auto mode", "Let ConstructHUB write posts for you on a schedule, as drafts or straight to your accounts."],
  guides: ["Guides", "Step-by-step help for Social Media."],
};

/** Is this session working in someone else's agency workspace (GET /api/agency/me: owner ≠ the signed-in account)? */
function useAgencySeat(): boolean {
  const { data } = useQuery<any>({ queryKey: ["/api/agency/me"], staleTime: 60_000 });
  return !!data && typeof data.owner === "number" && data.owner !== data.actor;
}

export default function SocialMediaPage() {
  const [business, setBusiness] = useUrlParam("business");
  const [tab] = useUrlParam("tab");
  const [, setPick] = useUrlParam("pick");
  const [path, navigate] = useLocation();
  const view = socialViewOf(path, tab);
  // The old one-page links (?tab=queue from notifications, ?tab=guides) open their own view now.
  const signInResult = path === "/social-media" && view === "accounts";
  useEffect(() => {
    if (!tab && !signInResult) return;
    const rest = new URLSearchParams(window.location.search);
    rest.delete("tab");
    const b = rest.get("business"); rest.delete("business");
    navigate(socialHref(view, b, Object.fromEntries(rest)), { replace: true });
  }, [tab, signInResult]); // eslint-disable-line react-hooks/exhaustive-deps
  // Drafts are scoped to the signed-in account (the router resolves /api/auth/me before any page
  // renders, so the id is available synchronously here).
  const me = useQuery<any>({ queryKey: ["/api/auth/me"] });
  const accountId = me.data?.id ?? null;
  // Edited draft text keyed by post id, hoisted above the workbench: a row's textarea state used to
  // die with the row (filter/tab round trip, paging, switching businesses), silently discarding the
  // edit. Keyed here it survives every unmount and remount until it is saved, discarded or approved,
  // and it is persisted per account so leaving the page (How it works, browser Back) keeps it too.
  const [draftEdits, setDraftEdits] = useState<Record<string, string>>(() => loadRowEdits(accountId));
  const [editsFor, setEditsFor] = useState(accountId);
  // Late auth (or an account switch in this tab): load that account's edits before persisting, so
  // one account's drafts never bleed into another's stash.
  useEffect(() => {
    if (accountId === null || editsFor === accountId) return;
    setDraftEdits(loadRowEdits(accountId));
    setEditsFor(accountId);
  }, [accountId, editsFor]);
  useEffect(() => {
    if (accountId === null || editsFor !== accountId) return;
    saveRowEdits(accountId, draftEdits);
  }, [accountId, editsFor, draftEdits]);
  const editDraft = (id: string, value: string | undefined) =>
    setDraftEdits((old) => {
      if (value === undefined) {
        if (!(id in old)) return old;
        const next = { ...old };
        delete next[id];
        return next;
      }
      return { ...old, [id]: value };
    });
  const valid = business === "all" || (!!business && /^[1-9]\d*$/.test(business) && Number.isSafeInteger(Number(business)));
  // The same query (same key, same fetch) BusinessSelector starts with, so this costs no extra request:
  // it tells the page whether the account has the tool at all (every /api/social route is the
  // socialPublishing module — a 402 here means the plan lacks it) and whether there is any business yet.
  const businesses = useQuery<any>({
    queryKey: ["/api/social", "businesses", "", 0, "all"],
    queryFn: async () => (await apiRequest("GET", `/api/social/businesses?${new URLSearchParams({ search: "", offset: "0", linked: "all" })}`)).json(),
  });
  const planRequired = planRequiredFrom(businesses.error);
  const noBusinesses = !businesses.isError && !!businesses.data && (businesses.data.total ?? 0) === 0 && !(businesses.data.items ?? []).length;
  const chosen = business && valid;
  // One business only: there is no "All clients" to be in (the menu has no such row), so ?business=all opens that business
  // instead of a page that asks for a choice it cannot show (owner, 2026-10-13: "doesnt let you choose anything").
  const onlyId = businesses.data?.total === 1 && businesses.data?.items?.length === 1 ? String(businesses.data.items[0].id) : null;
  useEffect(() => { if (business === "all" && onlyId) setBusiness(onlyId, true); }, [business, onlyId]); // eslint-disable-line react-hooks/exhaustive-deps
  // A team member in an agency owner's workspace works on one brand at a time (the server delegates per brand,
  // never the owner's all-brands views): "all" opens the first brand the member may see.
  const seat = useAgencySeat();
  const firstId = businesses.data?.items?.[0] ? String(businesses.data.items[0].id) : null;
  useEffect(() => { if (seat && business === "all" && firstId) setBusiness(firstId, true); }, [seat, business, firstId]); // eslint-disable-line react-hooks/exhaustive-deps
  // The "i" beside the title explains the view that is open (shared/help/entries/tools/social-media.<view>.ts);
  // the overview and the guides carry the feature's own entry.
  const helpKey = view === "overview" || view === "guides" ? "social-media" : `social-media.${view}`;
  return (
    <AppPage>
      {!planRequired && <ToolBarSlot><BusinessSwitch business={chosen ? business : null} items={businesses.data?.items ?? []} total={businesses.data?.total ?? 0} onChange={(v) => { if (v) { setBusiness(v, true); return; } const p = new URLSearchParams(window.location.search); p.delete("business"); p.set("pick", "1"); navigate(`${path}?${p}`); }} /></ToolBarSlot>}
      {/* Google's format (owner, 2026-10-07): quiet titles with a hairline, pills, hairline rows. */}
      <GoogleSectionHeader
        as="h1"
        helpKey={helpKey}
        title={VIEW_HEAD[view][0]}
        description={VIEW_HEAD[view][1]}
        flush
        actions={<GooglePill href={isSocialSite() ? "/social-media/guides" : "/guides?topic=social"} label="How it works" testId="link-how-it-works" />}
      />
      {planRequired ? (
        // The plan doesn't include social publishing: the standard plan card, in the page, instead of
        // a "could not load" notice (the sidebar and ToolRouteGate already send most such accounts to the landing).
        <>
          <PlanRequired module="socialPublishing" error={businesses.error} />
          {view === "guides" && <GuidesContent />}
        </>
      ) : (
        <>
          {/* No business open yet: the full list to pick from (one business opens by itself). */}
          {!chosen && view !== "guides" && <BusinessSelector value={business} onChange={v => { setPick(null); setBusiness(v, true); }} accountTotal={!businesses.isError && businesses.data ? (businesses.data.total ?? 0) : null} />}
          {chosen ? <SocialWorkbench key={JSON.stringify([accountId, business])} view={view} accountId={accountId} businessId={business === "all" ? null : Number(business)} all={business === "all"} draftEdits={editsFor === accountId ? draftEdits : {}} onEditDraft={editDraft} /> : <>
            {/* The guides don't depend on a business: /guides lands here. */}
            {view === "guides" && <GuidesContent />}
            {!business && !noBusinesses && view !== "guides" && <p className="text-sm g-text-2">{isSocialSite() ? <>Click Open on a brand above. Add a brand in <a className="g-link" href="/brands">Brands</a>.</> : <>Click Open on a business above. Add or import businesses in <a className="g-link" href="/locations">Locations</a>.</>}</p>}
          </>}
        </>
      )}
      {/* The YouTube channel belongs to the account, not to one business: it is shown with the business's other
          connection (inside the workbench) and here whenever no single business is open. Main site only — on the
          social host YouTube is a normal native network (components/social-connect.tsx), so this panel would
          offer the same channel twice. */}
      {view === "accounts" && !isSocialSite() && !(chosen && business !== "all") && <SocialYoutube />}
    </AppPage>
  );
}

function SocialWorkbench({ view, accountId, businessId, all, draftEdits, onEditDraft }: { view: SocialView; accountId: number | string | null; businessId: number | null; all: boolean; draftEdits: Record<string, string>; onEditDraft: (id: string, value: string | undefined) => void }) {
  const { toast } = useToast();
  // Selected post ids keyed to their business names (for the bulk-cancel dialog), so the names
  // survive paging and refetches even when the selected row is not on the current page.
  const [selected, setSelected] = useState<Record<string, string>>({});
  // Ids the latest bulk action failed on: kept selected (and exempt from the stale-selection prune)
  // so the user sees exactly what went wrong and can retry or uncheck them — no re-selecting 100 rows.
  const [bulkFailed, setBulkFailed] = useState<string[]>([]);
  const [bulkErrors, setBulkErrors] = useState<string[]>([]);
  const [confirmBulkCancel, setConfirmBulkCancel] = useState(false);
  const [latestPosts, setLatestPosts] = useState<any[]>([]);
  const [offset, setOffset] = useState(0), [postSearch, setPostSearch] = useState(""), [postState, setPostState] = useState(""), [postPlatform, setPostPlatform] = useState("");
  const [calendarDate, setCalendarDate] = useState("");
  const [sourceOffset, setSourceOffset] = useState(0), [sourceSearch, setSourceSearch] = useState("");
  const [mediaOffset, setMediaOffset] = useState(0), [mediaSearch, setMediaSearch] = useState("");
  const seat = useAgencySeat();
  const scope = businessId ? `businessId=${businessId}` : "";
  // ?post=<id>: one post, where a Logs line's "Open post" lands (Posts view only).
  const [postParam, setPostParam] = useUrlParam("post");
  const onePost = view === "posts" && postParam && /^[0-9a-f-]{36}$/i.test(postParam) ? postParam : "";
  const qs = new URLSearchParams({ offset: String(offset), search: postSearch, state: postState, platform: postPlatform, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, ...(businessId ? { businessId: String(businessId) } : {}), ...(calendarDate ? { day: calendarDate } : {}), ...(onePost ? { post: onePost } : {}) });
  const { data, error, isLoading, dataUpdatedAt, refetch } = useQuery<any>({ queryKey: ["/api/social", accountId, businessId, all, qs.toString()], refetchInterval: 15000, queryFn: async () => (await apiRequest("GET", `/api/social${all ? "/calendar" : ""}?${qs}`)).json() });
  // Prune the bulk selection against post state on every refetch (mirrors the draftEdits release
  // effect on the row): once a post leaves draft/queued its checkbox vanishes, so keeping it selected
  // overcounts, names a business for an uncancellable post in the dialog, and confirming spams 409s.
  // Ids the latest bulk just failed on are exempt — they are the visible "what went wrong" set.
  const posts: any[] = data?.posts || [];
  useEffect(() => {
    if (!posts.length) return;
    const stateById = new Map(posts.map((p: any) => [p.id, p.state]));
    setSelected((old) => {
      const next = Object.fromEntries(
        Object.entries(old).filter(([id]) => {
          const state = stateById.get(id);
          return state === undefined || ["draft", "queued"].includes(state) || bulkFailed.includes(id);
        }),
      );
      return Object.keys(next).length === Object.keys(old).length ? old : next;
    });
  }, [posts, bulkFailed]);
  // Synced business photos and the saved content sources: each keeps its loading and error state, so a
  // failed request reads as a failure with a retry, never as "no photos" / "no sources".
  const mediaQuery = useQuery<any[]>({ queryKey: ["/api/social", "media", businessId, mediaOffset, mediaSearch], enabled: !all, queryFn: async () => (await apiRequest("GET", `/api/social/media?${scope}&offset=${mediaOffset}&search=${encodeURIComponent(mediaSearch)}`)).json() });
  const sourcesQuery = useQuery<any[]>({ queryKey: ["/api/social", "sources", businessId, sourceOffset, sourceSearch], enabled: !all, queryFn: async () => (await apiRequest("GET", `/api/social/sources?${scope}&offset=${sourceOffset}&search=${encodeURIComponent(sourceSearch)}`)).json() });
  const media: any[] = mediaQuery.data ?? [];
  const sources: any[] = sourcesQuery.data ?? [];
  // Drafts with an edit still not saved or discarded, keyed by post id at the page level: bulk
  // approval would publish the saved version, so it waits until they are saved or discarded. An edit
  // made on another page/filter still counts — the map outlives the row.
  const selectedPosts = Object.keys(selected);
  const selectedDirty = selectedPosts.filter((id) => draftEdits[id] !== undefined).length;
  // The unsaved-edit gate names the affected businesses (same pattern as businessSummary below),
  // so the user can find the edits — and offers one escape hatch instead of row-by-row discards.
  const dirtyCounts = new Map<string, number>();
  for (const id of selectedPosts) {
    if (draftEdits[id] === undefined) continue;
    const name = selected[id];
    dirtyCounts.set(name, (dirtyCounts.get(name) ?? 0) + 1);
  }
  const dirtySummary = [...dirtyCounts.entries()].map(([name, n]) => `${name} (${n})`).join(", ");
  const discardAllEdits = () => {
    for (const id of selectedPosts) if (draftEdits[id] !== undefined) onEditDraft(id, undefined);
  };
  // For the bulk-cancel confirmation: how many posts per business, names included.
  const businessCounts = new Map<string, number>();
  for (const name of Object.values(selected)) businessCounts.set(name, (businessCounts.get(name) ?? 0) + 1);
  const businessSummary = [...businessCounts.entries()].map(([name, n]) => `${name} (${n})`).join(", ");
  // Which section the view shows; the all-clients view has only the calendar and the posts.
  const [, navigate] = useLocation();
  const VIEW_TAB: Record<SocialView, string> = { overview: "overview", calendar: "calendar", compose: "compose", posts: "queue", logs: "logs", analytics: "analytics", inbox: "inbox", accounts: "accounts", auto: "auto", guides: "guides" };
  // All clients: the calendar, posts, logs, inbox and analytics lists and the guides cover every business; the rest need one.
  const tab = all ? (view === "calendar" ? "calendar" : view === "guides" ? "guides" : view === "logs" ? "logs" : view === "posts" ? "queue" : view === "inbox" || view === "analytics" ? view : "one-business") : VIEW_TAB[view];
  const setTab = (v: string) => navigate(socialHref(v === "queue" ? "posts" : (v as SocialView), all ? "all" : String(businessId)));
  // Posts: the menu's All / Drafts / Scheduled / Published / Failed is ?state=; Inbox and Analytics list published posts.
  const [stateParam] = useUrlParam("state");
  const publishedView = view === "inbox" || view === "analytics";
  useEffect(() => {
    const want = view === "inbox" || view === "analytics" ? "published" : view === "posts" ? (stateParam ?? "") : null;
    if (want !== null) { setPostState(want); setOffset(0); }
  }, [view, stateParam]);
  const queueTop = useRef<HTMLElement>(null);
  const queuePosts = latestPostsFirst(data?.posts || [], offset === 0 && !postSearch && !postState && !postPlatform && !calendarDate && !onePost ? latestPosts : []);
  useEffect(() => {
    if (tab === "queue") queueTop.current?.scrollIntoView({ block: "start" });
  }, [tab, isLoading]);
  // The composition is a per-business, per-account draft: it survives leaving the page (How it
  // works, browser Back) and switching businesses, so unsaved work never silently disappears.
  // Loaded once per mount, keyed by account AND business, before any defaults land.
  const businessKey = businessId === null ? "all" : String(businessId);
  const [initialDraft] = useState(() => loadComposerDraft(accountId, businessKey));
  const [text, setText] = useState(initialDraft?.text ?? ""),
    [tweaks, setTweaks] = useState<Record<string, string>>(initialDraft?.tweaks ?? {});
  const [destinations, setDestinations] = useState<Destination[]>(() => withoutLegacyTikTok(initialDraft?.destinations ?? [])),
    [mediaText, setMediaText] = useState(initialDraft?.mediaText ?? ""),
    [schedule, setSchedule] = useState(initialDraft?.schedule ?? "");
  // Set when a stored draft (or a user pick) is in play: the saved mapping must not clobber it.
  const restoredRef = useRef(!!initialDraft);
  const [submission, setSubmission] = useState<ComposerSubmission | undefined>(initialDraft?.submission);
  const submittingRef = useRef(false);
  // Save on every change — business switch, tab round trip and page leave all remount this
  // component. Posting clears the fields, which clears the stored draft for a clean next visit.
  useEffect(() => {
    saveComposerDraft(accountId, businessKey, { text, tweaks, destinations, mediaText, schedule, submission });
  }, [accountId, businessKey, text, tweaks, destinations, mediaText, schedule, submission]);
  const [settings, setSettings] = useState<AutoSettings | null>(null);
  const [sourceKind, setSourceKind] = useState("offers"),
    [sourceText, setSourceText] = useState("");
  const [uploading, setUploading] = useState(false);
  useEffect(() => { if (restoredRef.current) return; setDestinations(withoutLegacyTikTok(data?.defaults || [])); }, [JSON.stringify(data?.defaults)]);
  // What each TikTok panel says still stops posting (components/social-tiktok.tsx), by account id.
  const [tiktokProblems, setTiktokProblems] = useState<Record<string, string>>({});
  // Google Business Profile as a channel (owner, 2026-10-15: "make sure Google Posts is also in the social media posts
  // area … next to Meta/TikTok"). It is not a social destination: a ticked Google channel sends the same post to the
  // EXISTING Google posts queue the Posts page uses (POST /api/gbp/content/:location/queue, server/gbp/content.ts) —
  // one post for this linked location, an optional Media Library photo, at the composer's schedule time. The queue has
  // no draft state, so "Save draft" keeps the Google copy in this composer only. The request key is kept until the
  // post is accepted, so a retry replays instead of queuing twice.
  const gbpLinked = !!data?.business?.gbp_location_name;
  // The Google posts queue needs the autoPosts module (server/gbp/content.ts requireAutoPosts → 402, Pro and above):
  // a plan without it is told so in place of the checkbox (review w3-r2 L1). While /api/entitlements is loading or
  // failed the checkbox stays offered and the server's own refusal is shown.
  const entitlements = useQuery<EntitlementsInfo>({ queryKey: ["/api/entitlements"] });
  const gbpPlanBlocked = !!entitlements.data && entitlements.data.modules?.autoPosts !== true;
  // Writing help in the composer is the same module; while /api/entitlements is loading it stays offered (the server refuses with its own words).
  const canWrite = !gbpPlanBlocked;
  const [gbpChecked, setGbpOn] = useState(false), [gbpPhotoId, setGbpPhotoId] = useState("");
  const gbpOn = gbpChecked && !gbpPlanBlocked;
  const [gbpRequestKey, setGbpRequestKey] = useState(() => crypto.randomUUID());
  const gbpPhotos = useQuery<{ id: number; name: string; url: string }[]>({ queryKey: [`/api/gbp/content/${businessId}/photos`], enabled: !all && !!businessId && gbpLinked && gbpOn });
  const gbpText = tweaks.gbp ?? text;
  const mutation = useMutation({
    mutationFn: async ({
      path,
      body,
      method = "POST",
    }: {
      path: string;
      body?: unknown;
      method?: string;
      /** Toast title on success; false when the caller reports the outcome itself. */
      success?: string | false;
    }) => {
      const url = path.includes("?") ? `/api/social${path}` : `/api/social${path}?${scope}`;
      return (await apiRequest(method, url, body)).json();
    },
    onSuccess: (result, vars) => {
      let title = vars.success ?? "Saved";
      if (result.results) {
        const failed = result.results.filter((r: any) => !r.ok);
        setBulkErrors(failed.map((r: any) => r.error));
        // A partial failure keeps the failed posts selected (names preserved from the current
        // selection) so one glance shows what went wrong and a retry takes one click — instead of
        // re-selecting up to 100 rows to find the failures again.
        setSelected((old) => Object.fromEntries(failed.map((r: any) => [r.id, old[r.id] ?? ""])));
        setBulkFailed(failed.map((r: any) => r.id));
        setConfirmBulkCancel(false);
        if (failed.length) title = `${result.results.length - failed.length} of ${result.results.length} posts updated`;
      }
      refreshSocial();
      if (title !== false) toast({ title });
    },
    onError: (e: Error) =>
      toast({
        title: "Social Media",
        description: apiErrorMessage(e),
        variant: "destructive",
      }),
  });
  const accounts: Account[] = data?.accounts || [];
  // A saved pick for an account that is no longer connected (e.g. after a reconnect gave it a new id) is never sent.
  const liveDestinations = destinations.filter((d) => accounts.some((x) => x.id === d.accountId));
  const current: AutoSettings =
    settings || data?.settings || autoSchema.parse({});
  const update = (key: keyof AutoSettings, value: unknown) =>
    setSettings({ ...current, [key]: value });
  const urls = () =>
    mediaText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
  const badMedia = urls().filter((u) => !publicMediaUrl.safeParse(u).success);
  const mediaProblem = badMedia.length
    ? `Media URLs must be public HTTPS links. Fix or remove: ${badMedia[0]}`
    : "";
  // Why Post now / Save draft are disabled, in the order the user can fix it.
  const setupProblem = data?.setupProblem as string | null | undefined;
  // A post that goes to Google only needs no social connection: the provider's setup problem and "connect your
  // accounts" apply when a social account is chosen.
  const socialChosen = liveDestinations.length > 0;
  const socialProblem = socialChosen || !gbpOn ? (setupProblem || (!data?.connected ? "Connect your social accounts above to post." : "")) : "";
  const draftBlocker = error ? "Refresh Social Media to check whether posting is available." : socialProblem || (!socialChosen && !gbpOn
    ? "Choose at least one account or Google Business Profile above."
    : !text.trim()
      ? "Write the post text."
      : gbpOn && [...gbpText].length > 1500
        ? "Google posts are limited to 1,500 characters: shorten the Google text tweak."
        : uploading
          ? "Wait for the upload to finish."
          : mediaProblem);
  // TikTok's own rules (who can view, disclosure, the creator's limits) stop Post / Schedule; a draft can wait for them.
  const tiktokShown = destinations.filter((d) => d.platform === "tiktok" && accounts.some((a) => a.id === d.accountId));
  const tiktokBlocker = tiktokShown.map((d) => tiktokProblems[d.accountId] ?? "TikTok: loading your account details…").find(Boolean) ?? "";
  // YouTube through ConstructHUB's own sign-in: one video, a title, and the uploader's two answers (a draft can wait for them).
  const youtubeBlocker = data?.provider === "native" && !badMedia.length
    ? liveDestinations.filter((d) => d.platform === "youtube").map((d) => youtubeProblem(d, urls())).find(Boolean) ?? "" : "";
  const postBlocker = draftBlocker || tiktokBlocker || youtubeBlocker;
  // The Google posts queue holds approved posts only: a draft needs a social account to live in.
  const draftOnlyBlocker = draftBlocker || (!socialChosen ? "Google Business Profile has no drafts here — use Post now or Schedule post." : "");
  function choose(a: Account, checked: boolean) {
    restoredRef.current = true;
    setDestinations((ds) =>
      checked
        ? [
            ...ds,
            {
              accountId: a.id,
              platform: a.platform,
              ...(a.pages?.length === 1 ? { pageId: a.pages[0].id } : {}),
              privacy: "private",
              // TikTok: nothing pre-chosen (Content Sharing Guidelines) — the panel asks for each.
              tiktokPrivacy: "",
              allowComment: false,
              allowDuet: false,
              allowStitch: false,
              isBrandedContent: false,
              isYourBrand: false,
            },
          ]
        : ds.filter((d) => d.accountId !== a.id),
    );
  }
  function patchDestination(id: string, patch: Partial<Destination>) {
    restoredRef.current = true;
    setDestinations((ds) =>
      ds.map((d) => (d.accountId === id ? { ...d, ...patch } : d)),
    );
  }
  // "Duplicate" (any post, any state): its text, media, destinations and per-network wording open in the composer
  // as a new draft; saving or posting from there makes the new post. A composition already in progress for that
  // business is only replaced after a yes, and one still awaiting confirmation is never replaced.
  type DuplicateSource = { text: string; tweaks: Record<string, string>; destinations: Destination[]; mediaUrls: string[] };
  const [pendingDuplicate, setPendingDuplicate] = useState<{ source: DuplicateSource; business: string } | null>(null);
  function openDuplicate(source: DuplicateSource, business: string) {
    const draft = { text: source.text, tweaks: source.tweaks, destinations: withoutLegacyTikTok(source.destinations), mediaText: source.mediaUrls.join("\n"), schedule: "" };
    setPendingDuplicate(null);
    if (business === businessKey) {
      restoredRef.current = true;
      setText(draft.text); setTweaks(draft.tweaks); setDestinations(draft.destinations); setMediaText(draft.mediaText); setSchedule("");
    } else saveComposerDraft(accountId, business, draft);
    toast({ title: "Copied into New post", description: "Edit it, then save it as a draft, schedule it or post it." });
    navigate(socialHref("compose", business));
  }
  async function duplicate(p: any) {
    if (!p.business_id) { toast({ title: "Can’t duplicate this post", description: `It isn’t assigned to a ${businessWord()}, and posts are written for one ${businessWord()}.`, variant: "destructive" }); return; }
    const business = String(p.business_id);
    const inProgress = business === businessKey ? { text, submission } : loadComposerDraft(accountId, business);
    if (inProgress?.submission) { toast({ title: "Finish the post in New post first", description: "A submission there is still awaiting confirmation. Retry it, then duplicate.", variant: "destructive" }); return; }
    try {
      const source: DuplicateSource = await mutation.mutateAsync({ path: `/posts/${p.id}/duplicate?businessId=${p.business_id}`, success: false });
      if (inProgress?.text?.trim()) setPendingDuplicate({ source, business });
      else openDuplicate(source, business);
    } catch { /* the mutation already said why */ }
  }
  async function retryAllFailed() {
    try {
      const { results } = await mutation.mutateAsync({ path: "/posts/retry-failed", success: false });
      const ok = results.filter((r: any) => r.ok).length;
      toast({ title: !results.length ? "No failed posts to retry" : ok === results.length ? `${ok} failed post${ok === 1 ? "" : "s"} queued again` : `${ok} of ${results.length} failed posts queued again` });
    } catch { /* the mutation already said why */ }
  }
  /** The Google copy of the post, as the Posts page queues it (server/gbp/content.ts enqueue): one standard post for
   *  this location, the Media Library photo if one was picked, first publish at the schedule time or now. */
  const gbpQueueBody = (scheduledTime?: string) => ({
    requestKey: gbpRequestKey,
    items: [{ kind: "post", photoIds: gbpPhotoId ? [Number(gbpPhotoId)] : [], summary: gbpText.trim(), topicType: "STANDARD" }],
    schedule: { start: scheduledTime ?? new Date().toISOString(), everyMinutes: 1440, businessHours: false, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, openHour: 9, closeHour: 17, weekdays: [1, 2, 3, 4, 5] },
  });
  async function submit(draft: boolean) {
    if (submittingRef.current || accountId === null || error) return;
    const toSocial = liveDestinations.length > 0, toGoogle = gbpOn && gbpLinked && !draft && !!businessId;
    if (toSocial && setupProblem) return;
    if (!toSocial && !toGoogle) return;
    submittingRef.current = true;
    let dispatched = false;
    try {
      const scheduledTime = schedule ? new Date(schedule).toISOString() : undefined;
      // Google only: nothing goes through the social queue, so there is no submission to keep for a retry.
      const body: ComposerSubmission | null = toSocial ? (submission ?? postSchema.parse({
        requestId: crypto.randomUUID(), text, tweaks, destinations: liveDestinations, mediaUrls: urls(),
        ...(scheduledTime ? { scheduledTime } : {}), draft,
      })) : null;
      // Persist synchronously BEFORE dispatch: even an immediate navigation must restore
      // the exact request, including its action, time and per-destination payload.
      restoredRef.current = true;
      if (body) {
        saveComposerDraft(accountId, businessKey, { text, tweaks, destinations, mediaText, schedule, submission: body });
        setSubmission(body);
      }
      dispatched = true;
      const result = body ? await mutation.mutateAsync({
        path: "/posts",
        success: false,
        body,
      }) : { posts: [] };
      // The Google copy goes to the Google posts queue after the social queue accepted its part (the social request
      // is idempotent by its id, the Google one by its key, so a failure here leaves a retry safe either way).
      let gbpQueued = false;
      if (toGoogle) {
        try {
          await (await apiRequest("POST", `/api/gbp/content/${businessId}/queue`, gbpQueueBody(scheduledTime))).json();
          gbpQueued = true;
        } catch (e) {
          // Social went out but Google did not: the composer keeps the text, the Google tick, its photo, the request
          // key and the saved social submission, so pressing Post again replays — the social post by its id (never
          // twice) and the Google copy by its key (review w3-r2 L1). Nothing is cleared on this path.
          toast({
            title: body ? "Posted to social, but not to Google" : "Could not queue the Google post",
            description: `${apiErrorMessage(e)}${body ? " Your text is kept here: post again to retry Google — the social post will not go out twice." : ""}`,
            variant: "destructive",
          });
          if (body) { setLatestPosts(result.posts || []); setOffset(0); }
          return;
        }
      }
      setGbpRequestKey(crypto.randomUUID());
      setGbpOn(false);
      setGbpPhotoId("");
      // The composer starts the next post clean: text, tweaks, media and the schedule time all go.
      // Only the destinations stay, and they return to the business's saved mapping (not the last post's picks).
      saveComposerDraft(accountId, businessKey, { text: "", tweaks: {}, mediaText: "", schedule: "", destinations: [] });
      setSubmission(undefined);
      restoredRef.current = false;
      setText("");
      setTweaks({});
      setMediaText("");
      setSchedule("");
      setDestinations(withoutLegacyTikTok(data?.defaults || []));
      const count = (body?.destinations.length ?? 0) + (gbpQueued ? 1 : 0);
      const when = scheduledTime ? new Date(scheduledTime) : null;
      toast({
        title: body?.draft ? "Draft saved" : when ? "Post scheduled" : "Post queued for publishing",
        description: `${count} destination${count === 1 ? "" : "s"}${gbpQueued ? " (Google Business Profile included — its status is under Google Business → Posts)" : ""}${when ? ` · ${when.toLocaleString()}` : ""}${body?.mediaUrls.length ? ` · ${body.mediaUrls.length} media` : ""}. The composer is clear for the next post.`,
      });
      setLatestPosts(result.posts || []);
      setOffset(0);
      setPostSearch("");
      setPostState("");
      setPostPlatform("");
      setCalendarDate("");
      setTab("queue");
    } catch (error) {
      if (!dispatched) toast({ title: "Check your post", description: "Check the post text, destinations, media links and schedule time before submitting.", variant: "destructive" });
      // createPosts returns an existing request before destination/platform validation;
      // an explicit validation rejection means this payload was not accepted.
      if (error instanceof Error && /^(400|422):/.test(error.message)) {
        setSubmission(undefined);
        saveComposerDraft(accountId, businessKey, { text, tweaks, destinations, mediaText, schedule });
      }
    } finally {
      submittingRef.current = false;
    }
  }
  // "Add to queue": the post takes the next free time of the business's posting schedule (Calendar → Posting schedule;
  // server/social/queue.ts). The request id is kept while the composition is unchanged, so pressing again after a lost
  // answer returns the same queued posts instead of taking a second time. Google's copy follows at the same time.
  const queueRequest = useRef({ sig: "", id: "" });
  const [queueProblem, setQueueProblem] = useState("");
  async function addToQueue() {
    if (submittingRef.current || accountId === null || error || !businessId || !liveDestinations.length || setupProblem) return;
    submittingRef.current = true;
    setQueueProblem("");
    try {
      const content = { text, tweaks, destinations: liveDestinations, mediaUrls: urls() };
      const sig = JSON.stringify(content);
      if (queueRequest.current.sig !== sig) queueRequest.current = { sig, id: crypto.randomUUID() };
      const result = await mutation.mutateAsync({ path: "/queue/add", success: false, body: { requestId: queueRequest.current.id, ...content } });
      let gbpQueued = false;
      if (gbpOn && gbpLinked && result.scheduledTime) {
        try { await (await apiRequest("POST", `/api/gbp/content/${businessId}/queue`, gbpQueueBody(result.scheduledTime))).json(); gbpQueued = true; }
        catch (e) { toast({ title: "Queued for social, but not for Google", description: `${apiErrorMessage(e)} Schedule the Google post yourself for the same time.`, variant: "destructive" }); }
      }
      queueRequest.current = { sig: "", id: "" };
      setGbpRequestKey(crypto.randomUUID()); setGbpOn(false); setGbpPhotoId("");
      saveComposerDraft(accountId, businessKey, { text: "", tweaks: {}, mediaText: "", schedule: "", destinations: [] });
      restoredRef.current = false;
      setText(""); setTweaks({}); setMediaText(""); setSchedule("");
      setDestinations(withoutLegacyTikTok(data?.defaults || []));
      const count = content.destinations.length + (gbpQueued ? 1 : 0);
      toast({
        title: "Added to the queue",
        description: `Goes out ${new Date(result.scheduledTime).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} · ${count} destination${count === 1 ? "" : "s"}. Move it in Calendar if you want another time.`,
      });
      setLatestPosts(result.posts || []);
      setOffset(0); setPostSearch(""); setPostState(""); setPostPlatform(""); setCalendarDate("");
      setTab("queue");
    } catch (e) {
      // No posting schedule, or no free time in it: said next to the button, with the way to fix it.
      if (e instanceof Error && /^409:/.test(e.message) && /posting schedule/i.test(e.message)) setQueueProblem(apiErrorMessage(e));
    } finally {
      submittingRef.current = false;
    }
  }
  const queueBlocker = postBlocker || (!socialChosen ? "The queue is for social accounts: choose at least one above." : schedule ? "You set a time above. Clear it to use the queue, or choose Schedule post." : "");
  async function attachLibraryPhoto(url: string) {
    setUploading(true);
    try {
      const blob = await (await fetch(url)).blob();
      await upload(new File([blob], "library-photo." + blob.type.split("/")[1], { type: blob.type }));
    } catch {
      toast({ title: "Could not read this library photo. Try again.", variant: "destructive" });
    } finally {
      setUploading(false);
    }
  }
  async function upload(file: File) {
    if (file.size > 100 * 1024 * 1024) {
      toast({ title: "Choose a file under 100 MB", variant: "destructive" });
      return;
    }
    setUploading(true);
    try {
      const r = await mutation.mutateAsync({
        path: "/uploads",
        body: { filename: file.name },
        success: false,
      });
      // Our own upload route is served by every host of the app: use it on the host the page is on. On
      // social.<domain> the address the server gives (the primary host) is another origin, where the browser
      // sends no session and the PUT is refused.
      const given = new URL(r.presignedUrl, window.location.origin);
      const uploadUrl = given.pathname.startsWith("/api/social/native/upload/") ? `${given.pathname}${given.search}` : r.presignedUrl;
      const put = await fetch(uploadUrl, {
        method: "PUT",
        body: file,
        headers: { "Content-Type": r.contentType || file.type || "application/octet-stream" },
      });
      if (!put.ok) throw new Error("Media upload failed");
      const publicUrl = r.publicUrl ?? (r.uploadId ? (await mutation.mutateAsync({ path: `/uploads/${encodeURIComponent(r.uploadId)}/confirm`, success: false })).publicUrl : null);
      if (!publicUrl) throw new Error("Media upload failed");
      setMediaText((v) => [v, publicUrl].filter(Boolean).join("\n"));
      toast({ title: "Media uploaded and attached" });
    } catch {
      toast({ title: "Upload failed. Try again.", variant: "destructive" });
    } finally {
      setUploading(false);
    }
  }
  // The plan doesn't include social publishing: the standard plan card, never a generic "could not load".
  if (error && !data && planRequiredFrom(error)) return <PlanRequired module="socialPublishing" error={error} />;
  // Nothing loaded (e.g. a stale or foreign ?business=): say why instead of an empty workbench.
  if (error && !data) return (
    <Notice tone="danger" testId="alert-social-load" action={<GooglePill size="sm" label="Retry" onClick={() => void refreshSocial()} />}>
      Could not load Social Media: {apiErrorMessage(error)}. Choose another {businessWord()} above, or refresh the page.
    </Notice>
  );
  if (isLoading && !data) return (
    <div className="space-y-4" aria-busy="true" data-testid="social-loading">
      <Skeleton className="h-7 w-56" />
      <Skeleton className="h-24 w-full" />
      <Skeleton className="h-10 w-80" />
      <Skeleton className="h-40 w-full" />
    </div>
  );
  return (
    <div className="space-y-5 sm:space-y-6">
      {!all && (
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="g-header__title">{data?.business?.business_name || `${businessWord("one", true)} workspace`}</h2>
          {isLoading && <span className="text-sm g-text-2">Loading…</span>}
        </div>
      )}
      {/* A failed background refresh keeps the last-good data underneath: flag it with a timestamp
          and a Retry above the calendar — in both the single-business and all-clients views. */}
      {error && data && (
        <div
          role="status"
          data-testid="strip-social-saved-data"
          className="flex items-start gap-3 rounded-xl border border-orange-200 bg-orange-50 px-4 py-3 text-sm text-orange-950 dark:border-orange-900/60 dark:bg-orange-950/30 dark:text-orange-100"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <div className="min-w-0 flex-1 opacity-90">
            Refresh failed — showing saved data from{" "}
            {dataUpdatedAt ? new Date(dataUpdatedAt).toLocaleString() : "an earlier visit"}.{" "}
            {apiErrorMessage(error)}
          </div>
          <GooglePill size="sm" label="Retry" onClick={() => void refetch()} />
        </div>
      )}

      {!all && !seat && tab === "overview" && <SocialReconnectBanner businessId={businessId} business={String(businessId)} />}
      {!all && tab === "overview" && <SocialOverview business={String(businessId)} businessId={businessId} accounts={accounts} />}
      {!all && tab === "overview" && <SocialWeek businessId={businessId} all={false} business={String(businessId)} />}
      {/* Overview: the last 7 days by network (components/social-analytics.tsx) and the next free posting times (components/social-queue.tsx). */}
      {!all && tab === "overview" && businessId && (
        <div className="grid gap-4 lg:grid-cols-2">
          <SocialNetworkPerformance businessId={businessId} business={String(businessId)} />
          <QueueNextSlots businessId={businessId} business={String(businessId)} />
        </div>
      )}
      {tab === "one-business" && (
        <Notice tone="info" title={`Choose one ${businessWord()}`} testId="notice-social-one-business" action={<OpenOneBusiness view={view} />}>
          {view === "compose" ? `Posts are written for one ${businessWord()} at a time.` : view === "auto" ? `Auto mode is set for each ${businessWord()}.` : view === "accounts" ? `Accounts are connected for each ${businessWord()}.` : `This view is for one ${businessWord()} at a time.`} Pick it in the {businessWord("one", true)} menu above.
        </Notice>
      )}
      {tab === "calendar" && <SocialWeek full businessId={businessId} all={all} business={all ? "all" : String(businessId)} />}
      {tab === "calendar" && !all && businessId && <PostingSchedulePanel businessId={businessId} platforms={Array.from(new Set(accounts.map((a) => (a.platform === "twitter" ? "x" : a.platform))))} />}
      {tab === "analytics" && <SocialAnalytics businessId={businessId} business={all ? "all" : String(businessId)} all={all} />}
      {tab === "analytics" && <p className="text-sm g-text-2">Every published post&rsquo;s own numbers, and deleting a post from its network, are under <Link className="g-link" href={socialHref("posts", all ? "all" : String(businessId), { state: "published" })}>Posts → Published</Link>.</p>}
      {tab === "inbox" && <SocialInbox businessId={businessId} business={all ? "all" : String(businessId)} all={all} accounts={all ? [] : accounts} />}
      {!all && tab === "accounts" && seat && (
        <Notice tone="info" title="Accounts" testId="notice-social-seat-accounts">
          The workspace owner connects the accounts and chooses where this brand posts. You can see how each one is doing here.
        </Notice>
      )}
      {!all && tab === "accounts" && !seat && data?.native && (
        <SocialConnect via="native" blueskyAuth={data.native.blueskyAuth} businessId={businessId} networks={data.native.networks} accounts={data?.provider === "native" ? accounts : []} connected={data?.provider === "native" && !!data?.connected} />
      )}
      {!all && (tab === "overview" || view === "analytics") && data?.native && data?.provider === "native" && accounts.length > 0 && <SocialAccountStats businessId={businessId} />}
      {!all && tab === "accounts" && !seat && !data?.native && data?.outstand && (
        <SocialConnect businessId={businessId} networks={data.outstand.networks} accounts={data?.provider === "outstand" ? accounts : []} connected={data?.provider === "outstand" && !!data?.connected} />
      )}

      {/* Each connected account's health, with Reconnect / Refresh / Disconnect this account (components/social-accounts.tsx). */}
      {!all && tab === "accounts" && !!data?.connected && (data?.native || data?.outstand) && (
        <SocialAccountsTable businessId={businessId} networks={(data.provider === "native" ? data.native?.networks : data.outstand?.networks) ?? []} />
      )}

      {!all && tab === "accounts" && data && !data.outstand && !data.native && (
        <Notice tone="info" title="Social accounts" testId="notice-social-unavailable">
          Connecting social accounts through ConstructHUB isn&rsquo;t switched on for this account yet.
        </Notice>
      )}

      {/* The old per-channel YouTube upload panel: main site only (on the social host YouTube connects as a
          native network like the others, so this panel would offer the same channel twice). */}
      {!all && tab === "accounts" && !isSocialSite() && <SocialYoutube businessId={businessId} />}

      {!all && tab === "accounts" && businessId && <MappingEditor businessId={businessId} defaults={data?.defaults || []} />}


      {tab === "compose" && (
        <section>
          {setupProblem && <Notice tone="danger" testId="alert-social-setup"><span id="social-setup-reason">{setupProblem} Posting to social accounts and saving drafts are unavailable until this is fixed{gbpLinked ? "; a post to your Google Business Profile still goes out." : "."}</span></Notice>}
          <GoogleSectionHeader title="Compose" description={all ? undefined : "Write once — every chosen account gets its own version."} />
          {submission && <div role="status" className="mb-4 space-y-2 rounded-lg border p-3 text-sm">
            <p>Submission awaiting confirmation. Your original post is saved. Retry it to confirm the result without creating duplicate posts.</p>
            <GooglePill className="focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2" label="Retry saved submission" disabled={mutation.isPending || !!setupProblem || !!error} onClick={() => void submit(submission.draft)} />
          </div>}
          <fieldset disabled={!!submission || mutation.isPending} className="min-w-0 space-y-5">
            <legend className="sr-only">Compose post</legend>
            <fieldset className="space-y-3">
              <legend className="mb-2 text-sm font-medium">Post to</legend>
              {!data?.connected ? (
                <p className="text-sm text-muted-foreground">
                  Connect your social accounts under Accounts to choose them here.
                </p>
              ) : (
                !accounts.length && (
                  <p className="text-sm text-muted-foreground">
                    No social accounts are available for this {businessWord()}.
                    Connect accounts through ConstructHUB under Accounts, then add them
                    under Map accounts and pages to this {businessWord()}.
                  </p>
                )
              )}
              {/* Google Business Profile: the same post to the linked Google listing, through the Google posts queue. */}
              {!all && !isSocialSite() && (
                <div className="space-y-3 rounded-lg border p-3" data-testid="composer-gbp" data-linked={gbpLinked ? "true" : "false"}>
                  {gbpLinked && gbpPlanBlocked ? (
                    <p className="flex flex-wrap items-center gap-2 text-sm" data-testid="text-gbp-needs-plan">
                      <NetworkIcon platform="gbp" />
                      <span>Google Business Profile — posting to Google from here needs the Pro plan or above. <Link className="g-link" href="/pricing" data-testid="link-gbp-plan">See plans</Link></span>
                    </p>
                  ) : gbpLinked ? (
                    <label className="flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={gbpChecked} onChange={(e) => setGbpOn(e.target.checked)} data-testid="checkbox-gbp" />
                      <NetworkIcon platform="gbp" />
                      {data?.business?.business_name} · Google Business Profile
                    </label>
                  ) : (
                    <p className="flex flex-wrap items-center gap-2 text-sm">
                      <NetworkIcon platform="gbp" />
                      <span>Google Business Profile — <Link className="g-link" href="/locations" data-testid="link-gbp-link-first">Link a Google Business Profile first</Link></span>
                    </p>
                  )}
                  {gbpOn && (
                    <div className="space-y-2 text-sm">
                      <p className="g-text-2">Goes to your Google listing as a standard update at the schedule time below (now when blank), 1,500 characters at most. A draft stays here; Google posts are queued when you post or schedule. Track it under <Link className="g-link" href={`/gbp-content?location=${businessId}`}>Google Business → Posts</Link>.</p>
                      <label className="block space-y-1.5 sm:max-w-md">
                        <span className="text-sm font-medium">Photo on the Google post (optional, from your Media Library)</span>
                        <select aria-label="Google post photo" className={selectClass} value={gbpPhotoId} onChange={(e) => setGbpPhotoId(e.target.value)} disabled={gbpPhotos.isLoading} data-testid="select-gbp-photo">
                          <option value="">{gbpPhotos.isLoading ? "Loading your library…" : gbpPhotos.isError ? "Library unavailable — no photo" : gbpPhotos.data?.length ? "No photo" : "No photos in your Media Library yet"}</option>
                          {(gbpPhotos.data ?? []).map((p) => <option key={p.id} value={String(p.id)}>{p.name}</option>)}
                        </select>
                      </label>
                    </div>
                  )}
                </div>
              )}
              {accounts.map((a) => {
                const d = destinations.find((d) => d.accountId === a.id);
                return (
                  <div key={a.id} className="space-y-3 rounded-lg border p-3">
                    <label className="flex items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={!!d}
                        onChange={(e) => choose(a, e.target.checked)}
                      />
                      <NetworkIcon platform={a.platform} />
                      {a.name} · {networkName(a.platform)}
                    </label>
                    {d && (
                      <div className="space-y-2">
                        {["facebook", "linkedin", "pinterest", "reddit", "tumblr"].includes(
                          a.platform,
                        ) && (
                          <>
                            <GooglePill
                              size="sm"
                              disabled={mutation.isPending}
                              onClick={() =>
                                mutation.mutate({
                                  path: `/accounts/${a.id}/pages`,
                                  success: `${PICK_NOUN[a.platform] ? PICK_NOUN[a.platform][0].toUpperCase() + PICK_NOUN[a.platform].slice(1) : "Pages"} refreshed`,
                                })
                              }
                              label={`Refresh ${PICK_NOUN[a.platform] ?? "pages"} for ${a.name}`}
                            />
                            <select
                              aria-label={`${a.name} page or board`}
                              className={selectClass}
                              value={d.pageId || d.boardId || ""}
                              onChange={(e) =>
                                patchDestination(
                                  a.id,
                                  ["pinterest", "reddit", "tumblr"].includes(a.platform)
                                    ? { boardId: e.target.value || undefined }
                                    : { pageId: e.target.value || undefined },
                                )
                              }
                            >
                              <option value="">
                                {a.platform === "linkedin"
                                  ? "Personal profile"
                                  : "Choose a destination"}
                              </option>
                              {(a.boards || a.pages || []).map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name}
                                </option>
                              ))}
                            </select>
                          </>
                        )}
                        {["youtube", "pinterest", "reddit"].includes(a.platform) && (
                          <Input
                            aria-label={`${a.platform} title`}
                            placeholder="Title"
                            value={d.title || ""}
                            onChange={(e) =>
                              patchDestination(a.id, {
                                title: e.target.value,
                              })
                            }
                          />
                        )}
                        {a.platform === "youtube" && data?.provider === "native" && (
                          <YouTubePostPanel accountId={a.id} d={d} onChange={(patch) => patchDestination(a.id, patch)} />
                        )}
                        {a.platform === "youtube" && data?.provider !== "native" && (
                          <label className="block space-y-1.5">
                            <span className="text-sm font-medium">Video privacy</span>
                            <select
                              className={selectClass}
                              value={d.privacy}
                              onChange={(e) =>
                                patchDestination(a.id, {
                                  privacy: e.target.value as any,
                                })
                              }
                            >
                              <option>private</option>
                              <option>public</option>
                              <option>unlisted</option>
                            </select>
                          </label>
                        )}
                        {a.platform === "tiktok" && (
                          <TikTokPanel
                            accountId={a.id}
                            accountName={a.name}
                            d={d}
                            media={badMedia.length ? [] : urls()}
                            native={data?.provider === "native"}
                            businessId={businessId}
                            onChange={(patch) => patchDestination(a.id, patch)}
                            onProblem={(problem) => setTiktokProblems((old) => (old[a.id] === problem ? old : { ...old, [a.id]: problem }))}
                          />
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </fieldset>
            {/* Writing help (components/social-writer.tsx): fills the text below; what is already typed is never replaced without asking. */}
            <WriteForMe businessId={businessId} enabled={canWrite} destinations={liveDestinations} hasText={!!text.trim() || Object.values(tweaks).some((t) => t.trim())}
              mediaUrls={urls()} disabled={!!submission || mutation.isPending} draftsHref={socialHref("posts", String(businessId), { state: "draft" })}
              onFill={(next, nextTweaks) => { setText(next); setTweaks(nextTweaks); }}
              onAddMedia={(url) => setMediaText((v) => (v.split("\n").map((u) => u.trim()).includes(url) ? v : [v.trim(), url].filter(Boolean).join("\n")))} />
            <div className="space-y-2">
            <label className="block space-y-2">
              <span className="text-sm font-medium">Post text</span>
              <Textarea
                aria-label="Post text"
                rows={5}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={`Share an update from your ${businessWord()}…`}
              />
            </label>
            <TextActions businessId={businessId} enabled={canWrite} text={text} onText={setText} />
            </div>
            {[...new Set([...destinations.map((d) => d.platform), ...(gbpOn && gbpLinked ? ["gbp"] : [])])].map((p) => (
              <div className="space-y-1.5" key={p}>
              <label className="block space-y-1">
                <span className="flex items-center gap-1.5 text-sm">
                  <NetworkIcon platform={p} /> {p === "gbp" ? "Google Business Profile" : networkName(p)} text tweak · {p === "gbp" ? `${[...(tweaks[p] ?? text)].length}/1500 characters` : characterCount(p, tweaks[p] ?? text)}
                </span>
                <Textarea
                  aria-label={`${networkName(p)} text tweak`}
                  value={tweaks[p] ?? text}
                  onChange={(e) =>
                    setTweaks({ ...tweaks, [p]: e.target.value })
                  }
                />
                {p === "x" && <XPreview text={tweaks[p] ?? text} />}
              </label>
              <TextActions businessId={businessId} enabled={canWrite} platform={p === "gbp" ? undefined : p} text={tweaks[p] ?? text} onText={(next) => setTweaks((old) => ({ ...old, [p]: next }))} />
              </div>
            ))}
            <label className="block space-y-2">
              <span className="text-sm font-medium">Public media URLs (one per line, up to 10)</span>
              <Textarea
                aria-label="Public media URLs"
                value={mediaText}
                onChange={(e) => setMediaText(e.target.value)}
                placeholder="https://your-public-media-host/photo.jpg"
              />
            </label>
            <div className="g-search sm:max-w-md" role="search">
              <Search aria-hidden="true" />
              <input type="search" aria-label={`Search ${businessWord()} photos`} value={mediaSearch} onChange={e => { setMediaSearch(e.target.value); setMediaOffset(0); }} placeholder={`Search synced ${businessWord()} photos`} />
            </div>
            <Pager offset={mediaOffset} setOffset={setMediaOffset} more={media.length === 25} label="photos" />
            {mediaQuery.isError && (
              <Notice tone="danger" testId="alert-social-media" action={<GooglePill size="sm" label="Retry" onClick={() => void mediaQuery.refetch()} />}>
                Could not load your synced {businessWord()} photos: {apiErrorMessage(mediaQuery.error)}
              </Notice>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Media library</span>
                {mediaQuery.isLoading ? (
                  <Skeleton className="h-10 w-full rounded-full" aria-label="Loading synced photos" />
                ) : (
                  <select
                    aria-label="Media Library"
                    className={selectClass}
                    value=""
                    disabled={mediaQuery.isError || uploading}
                    onChange={(e) => {
                      const photo = media.find(p => p.url === e.target.value);
                      if (photo?.requiresUpload) {
                        void attachLibraryPhoto(photo.url);
                      } else if (e.target.value)
                        setMediaText((v) =>
                          [v, e.target.value].filter(Boolean).join("\n"),
                        );
                    }}
                  >
                    <option value="">
                      {mediaQuery.isError ? "Photos unavailable" : media.length ? "Attach a saved photo" : mediaSearch ? "No synced photo matches" : `No synced ${businessWord()} photos yet`}
                    </option>
                    {media.map((p) => (
                      <option key={p.id} value={p.url}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                )}
                {!mediaQuery.isLoading && !mediaQuery.isError && !media.length && !mediaSearch && (
                  <span className="block text-xs text-muted-foreground">{`Photos sync from the ${businessWord()}’s linked Google profile; upload below or paste a public link instead.`}</span>
                )}
              </label>
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Upload a photo or video (up to 100 MB)</span>
                <Input
                  aria-label="Upload media"
                  type="file"
                  accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime"
                  disabled={uploading || !data?.connected}
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void upload(file);
                    e.target.value = "";
                  }}
                />
              </label>
            </div>
            <p className="text-xs text-muted-foreground">
              Only attach media you have permission to publish. Instagram,
              TikTok, Pinterest and YouTube require media. YouTube requires
              video; provider format requirements still apply.
            </p>
            <label className="block space-y-2">
              <span className="text-sm font-medium">Schedule time (your browser&rsquo;s local time; blank means now)</span>
              <Input
                aria-label="Schedule time"
                type="datetime-local"
                value={schedule}
                onChange={(e) => setSchedule(e.target.value)}
              />
            </label>
            {tiktokShown.length > 0 && <TikTokDeclaration branded={tiktokShown.some((d) => d.isBrandedContent)} />}
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Save or publish post" aria-describedby={setupProblem ? "social-setup-reason" : undefined}>
              <GooglePill
                variant="solid"
                testId="button-post-now"
                disabled={!!postBlocker || mutation.isPending}
                title={postBlocker || undefined}
                onClick={() => void submit(false)}
                label={schedule ? "Schedule post" : "Post now"}
              />
              {/* The next free time of the posting schedule (Calendar → Posting schedule), without picking one here. */}
              {!all && (
                <GooglePill
                  testId="button-add-to-queue"
                  disabled={!!queueBlocker || mutation.isPending}
                  title={queueBlocker || "Send this post at the next free time in your posting schedule"}
                  onClick={() => void addToQueue()}
                  label="Add to queue"
                />
              )}
              <GooglePill
                disabled={!!draftOnlyBlocker || mutation.isPending}
                title={draftOnlyBlocker || undefined}
                onClick={() => void submit(true)}
                label="Save draft"
              />
              {postBlocker && !setupProblem && (
                <span className="text-sm g-text-2 break-all">
                  {postBlocker}
                </span>
              )}
              {queueProblem && !postBlocker && (
                <span className="basis-full text-sm text-destructive" role="alert" data-testid="text-queue-problem">
                  {queueProblem} <Link className="g-link" href={socialHref("calendar", String(businessId))} data-testid="link-queue-set-schedule">Open the posting schedule</Link>
                </span>
              )}
            </div>
          </fieldset>
        </section>
      )}

      {tab === "queue" && (
        <section ref={queueTop} className="scroll-mt-4">
          <GoogleSectionHeader
            title={all ? "All clients" : view === "inbox" ? "Published posts" : view === "analytics" ? "Published posts" : ({ draft: "Drafts", queued: "Scheduled", published: "Published", failed: "Failed" } as Record<string, string>)[postState] ?? "All posts"}
            count={error ? undefined : data?.total}
            description="Times are shown in your browser&rsquo;s timezone. Status refreshes every 15 seconds — published means the network confirmed publication; queued means it is still in ConstructHUB."
          />
          <div className="space-y-4">
            <Toolbar
              search={{ value: postSearch, onChange: v => { setPostSearch(v); setOffset(0); }, placeholder: "Search calendar" }}
              filters={<>
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">Calendar day (blank shows all)</span>
                  <Input
                    aria-label="Calendar day"
                    type="date"
                    value={calendarDate}
                    onChange={(e) => { setCalendarDate(e.target.value); setOffset(0); }}
                  />
                </label>
                {/* Analytics and Inbox list published posts only, so a status filter has nothing to choose. */}
                {!publishedView && <label className="block space-y-1.5">
                  <span className="text-sm font-medium">Status</span>
                  <select aria-label="Post status filter" className={selectClass} value={postState} onChange={e => { setPostState(e.target.value); setOffset(0); }}>{["", "draft", "queued", "submitting", "submitted", "published", "failed", "uncertain", "cancelled"].map(s => <option key={s} value={s}>{s ? postStateLabel(s) : "All statuses"}</option>)}</select>
                </label>}
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">Platform</span>
                  <select aria-label="Post platform filter" className={selectClass} value={postPlatform} onChange={e => { setPostPlatform(e.target.value); setOffset(0); }}>{["", ...PLATFORM_FILTERS].map(p => <option key={p} value={p}>{p === "x" ? "X (Twitter)" : p ? networkName(p) : "All platforms"}</option>)}</select>
                </label>
              </>}
            />
            {onePost && (
              <Notice tone="info" testId="notice-social-one-post" action={<GooglePill size="sm" label="Show all posts" onClick={() => setPostParam(null)} />}>
                Showing the one post you opened from Logs.
              </Notice>
            )}
            {!error && !queuePosts.length && (
              <p className="text-sm text-muted-foreground" data-testid="text-social-posts-empty">
                {onePost ? "That post is no longer in the list (it may have been deleted)." : postSearch || (postState && !publishedView) || postPlatform || calendarDate
                  ? "No posts match your search or filters."
                  : view === "inbox" ? "No published posts yet, so there are no comments to answer. Comments on your published posts show up here."
                  : view === "analytics" ? "No published posts yet. Once a post is published, it shows here next to your accounts’ reach and engagement."
                  : "No posts yet. Compose your first update, or let ConstructHUB write a draft for you."}
              </p>
            )}
            {showSample({ isLoading, isError: !!error, total: queuePosts.length, filtered: !!(postSearch || postState || postPlatform || calendarDate || onePost), page: offset }) && (
              <SamplePreview what="what your posts list looks like" testId="sample-social-posts"
                cta={!all && <GooglePill size="sm" variant="solid" href={socialHref("compose", String(businessId))} label="Write a post" />}>
                <GoogleList>
                  {SAMPLE_POSTS.map((p) => (
                    <GoogleListRow key={p.id} size="md" title={<span className="inline-flex items-center gap-1.5"><NetworkIcon platform={p.platform} />{networkName(p.platform)} · <span className={p.state === "Published" ? "g-open" : "g-text-2"}>{p.state}</span></span>}
                      meta={`${p.when} · ${p.text}`} />
                  ))}
                </GoogleList>
              </SamplePreview>
            )}
            <p className="text-sm text-muted-foreground">{error ? "Post count unavailable" : `${data?.total ?? 0} matching posts`}</p>
            {/* Approve / cancel act on drafts and scheduled posts; Analytics and Inbox list published posts only. */}
            {!publishedView && <>
            <div className="flex flex-wrap gap-2">
              {!all && view === "posts" && <ImportPosts businessId={businessId} destinations={withoutLegacyTikTok(data?.defaults || [])} accounts={accounts} disabled={!!setupProblem} onDone={() => void refetch()} />}
              <GooglePill size="sm" onClick={() => setSelected((old) => ({ ...old, ...Object.fromEntries(queuePosts.filter((p: any) => ["draft", "queued"].includes(p.state)).map((p: any) => [p.id, p.business_name || "Legacy / unassigned"])) }))} label="Select this page of posts" />
              <GooglePill size="sm" disabled={!selectedPosts.length} onClick={() => { setSelected({}); setBulkFailed([]); }} label="Clear selection" testId="button-clear-selection" />
              <GooglePill size="sm" disabled={!selectedPosts.length || selectedPosts.length > 100 || mutation.isPending || selectedDirty > 0} onClick={() => mutation.mutate({ path: "/posts/bulk-action", body: { ids: selectedPosts, action: "approve" }, success: "Selected drafts approved" })} label="Approve selected drafts" />
              <GooglePill size="sm" disabled={!selectedPosts.length || selectedPosts.length > 100 || mutation.isPending} onClick={() => setConfirmBulkCancel(true)} label="Cancel selected posts" />
              {/* Failed posts go back in the queue together, up to 100 (never the unconfirmed ones: those are confirmed one by one). */}
              {!all && (postState === "failed" || queuePosts.some((p: any) => p.state === "failed")) && (
                <GooglePill size="sm" disabled={mutation.isPending} onClick={() => void retryAllFailed()} label="Retry all failed" testId="button-retry-all-failed" />
              )}
            </div>
            <p className="text-xs text-muted-foreground">{selectedPosts.length} selected (up to 100 per action). Approve publishes each saved draft as written.</p>
            {selectedDirty > 0 && (
              <div className="flex flex-wrap items-center gap-2" role="status" data-testid="text-social-unsaved-edits">
                <p className="text-sm g-text-2">
                  {selectedDirty} selected draft{selectedDirty === 1 ? " has" : "s have"} unsaved edits ({dirtySummary}). Save or discard them first, so approval publishes what you see.
                </p>
                <GooglePill size="sm" variant="quiet" label="Discard all edits" testId="button-discard-all-edits" onClick={discardAllEdits} />
              </div>
            )}
            </>}
            {bulkErrors.map((error, i) => <p role="alert" key={i} className="text-sm text-destructive">{error}</p>)}
            <Pager offset={offset} setOffset={setOffset} more={offset + 25 < (data?.total || 0)} label="posts" />
            {queuePosts.length > 0 && <GoogleList testId="list-social-posts">
            {queuePosts
              .map((p: any) => (
                <PostRow
                  key={p.id}
                  post={p}
                  selected={selectedPosts.includes(p.id)}
                  onSelect={checked => setSelected((old) => { const next = { ...old }; if (checked) next[p.id] = p.business_name || "Legacy / unassigned"; else delete next[p.id]; return next; })}
                  pending={mutation.isPending}
                  draft={draftEdits[p.id]}
                  onEdit={(value) => onEditDraft(p.id, value)}
                  action={(action, text, confirmDuplicate) =>
                    mutation.mutate({
                      path: `/posts/${p.id}/action${p.business_id ? `?businessId=${p.business_id}` : "?"}`,
                      success: action === "approve" ? "Draft approved and queued" : action === "save" ? "Draft saved" : action === "retry" ? "Post queued again" : action === "to_draft" ? "Moved to drafts" : "Post cancelled",
                      body: { action, ...(text ? { text } : {}), ...(confirmDuplicate ? { confirmDuplicate: true } : {}) },
                    })
                  }
                  /* Retry / Move to drafts / Duplicate / Delete belong to the Posts list; Analytics and Inbox only read published posts. */
                  more={publishedView ? undefined : {
                    duplicate: () => void duplicate(p),
                    remove: () => {
                      onEditDraft(p.id, undefined);
                      mutation.mutate(
                        { path: `/posts/${p.id}${p.business_id ? `?businessId=${p.business_id}` : "?"}`, method: "DELETE", success: "Post deleted" },
                        // latestPostsFirst keeps a freshly-made post from the local list until the server list
                        // catches up; once the deletion lands the server list will never carry it again.
                        { onSuccess: () => setLatestPosts((ls) => ls.filter((x) => x.id !== p.id)) },
                      );
                    },
                  }}
                />
              ))}
            </GoogleList>}
            <AlertDialog open={!!pendingDuplicate} onOpenChange={(open) => { if (!open) setPendingDuplicate(null); }}>
              <AlertDialogContent data-testid="dialog-duplicate-replace">
                <AlertDialogHeader>
                  <AlertDialogTitle>Replace the post you are writing?</AlertDialogTitle>
                  <AlertDialogDescription>
                    New post already has text in it for this {businessWord()}. Duplicating replaces that text, its media and its chosen accounts with a copy of this post.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep what I wrote</AlertDialogCancel>
                  <AlertDialogAction onClick={() => { if (pendingDuplicate) openDuplicate(pendingDuplicate.source, pendingDuplicate.business); }} data-testid="button-duplicate-replace-confirm">Replace with the copy</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
            <AlertDialog open={confirmBulkCancel} onOpenChange={setConfirmBulkCancel}>
              <AlertDialogContent data-testid="dialog-bulk-cancel-posts">
                <AlertDialogHeader>
                  <AlertDialogTitle>Cancel {selectedPosts.length} selected posts?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This cancels drafts and queued posts across {businessCounts.size} {businessWord(businessCounts.size === 1 ? "one" : "many")}: {businessSummary}.
                    Queued posts won&rsquo;t be published and drafts leave the queue. Anything already submitted to a platform can&rsquo;t be cancelled and stays as it is, with its error shown below. This can&rsquo;t be undone.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep them</AlertDialogCancel>
                  <AlertDialogAction onClick={() => mutation.mutate({ path: "/posts/bulk-action", body: { ids: selectedPosts, action: "cancel" }, success: "Selected posts cancelled" })} data-testid="button-bulk-cancel-confirm">Cancel posts</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        </section>
      )}

      {tab === "auto" && (
        <>
          <section>
            <GoogleSectionHeader
              title="Auto mode"
              description="Posts written for you stay drafts until you approve them. Fully automatic mode is your explicit permission to publish them to the saved destinations."
            />
            <div className="space-y-4">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={current.enabled}
                  onChange={(e) => update("enabled", e.target.checked)}
                />
                Enable auto mode
              </label>
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Publishing mode</span>
                <select
                  aria-label="Publishing mode"
                  className={selectClass}
                  value={current.mode}
                  onChange={(e) => update("mode", e.target.value)}
                >
                  <option value="approval">
                    Approval queue (recommended)
                  </option>
                  <option value="automatic">
                    Fully automatic — publish without review
                  </option>
                </select>
              </label>
              <p className="text-sm">
                Saved destinations:{" "}
                {current.destinations.length
                  ? current.destinations
                      .map(
                        (d) =>
                          destinationLabel(d, accounts),
                      )
                      .join(" · ")
                  : "None"}
              </p>
              <GooglePill
                disabled={!destinations.length}
                onClick={() => update("destinations", destinations)}
                label="Use accounts selected in Compose"
              />
              <div className="grid gap-4 sm:grid-cols-2 sm:max-w-2xl">
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">Posts per period</span>
                  <Input
                    aria-label="Posts per period"
                    type="number"
                    min={1}
                    max={7}
                    value={current.cadence}
                    onChange={(e) =>
                      update("cadence", numberInput(e.target.value))
                    }
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">Cadence period</span>
                  <select
                    aria-label="Cadence period"
                    className={selectClass}
                    value={current.period}
                    onChange={(e) => update("period", e.target.value)}
                  >
                    <option value="week">Week</option>
                    <option value="day">Day</option>
                  </select>
                </label>
              </div>
              <fieldset>
                <legend className="mb-2 text-sm font-medium">Content mix (rotates evenly)</legend>
                <div className="flex flex-wrap gap-4">
                  {mixTypes.map((k) => (
                    <label key={k} className="flex items-center gap-1.5 text-sm">
                      <input
                        type="checkbox"
                        checked={current.mix.includes(k)}
                        onChange={(e) =>
                          update(
                            "mix",
                            e.target.checked
                              ? [...current.mix, k]
                              : current.mix.filter((v) => v !== k),
                          )
                        }
                      />{" "}
                      {
                        {
                          project: "Project photos",
                          tips: "Tips",
                          reviews: "Review highlights",
                          offers: "Offers",
                          gbp: "Recent GBP updates",
                        }[k]
                      }
                    </label>
                  ))}
                </div>
              </fieldset>
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">{businessWord("one", true)} instructions</span>
                <Textarea
                  aria-label={`${businessWord("one", true)} instructions`}
                  value={current.instructions}
                  onChange={(e) => update("instructions", e.target.value)}
                  placeholder={`Tone, topics and factual ${businessWord()} context`}
                />
              </label>
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Writing examples</span>
                <Textarea
                  aria-label="Writing examples"
                  value={current.examples}
                  onChange={(e) => update("examples", e.target.value)}
                />
              </label>
              <div className="grid gap-3 sm:grid-cols-3 sm:max-w-3xl">
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">Timezone</span>
                  <Input
                    aria-label="Timezone"
                    value={current.timezone}
                    onChange={(e) => update("timezone", e.target.value)}
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">Blackout starts (hour 0–23)</span>
                  <Input
                    aria-label="Blackout starts"
                    type="number"
                    min={0}
                    max={23}
                    value={current.blackoutStart}
                    onChange={(e) =>
                      update("blackoutStart", numberInput(e.target.value))
                    }
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="text-sm font-medium">Blackout ends (hour 0–23)</span>
                  <Input
                    aria-label="Blackout ends"
                    type="number"
                    min={0}
                    max={23}
                    value={current.blackoutEnd}
                    onChange={(e) =>
                      update("blackoutEnd", numberInput(e.target.value))
                    }
                  />
                </label>
              </div>
              <label className="block space-y-1.5 sm:max-w-xs">
                <span className="text-sm font-medium">Daily writing help (0–20 uses, resets at UTC midnight)</span>
                <Input
                  aria-label="Daily writing help"
                  type="number"
                  min={0}
                  max={20}
                  value={current.aiDailyBudget}
                  onChange={(e) =>
                    update("aiDailyBudget", numberInput(e.target.value))
                  }
                />
              </label>
              <p className="text-xs text-muted-foreground">
                Cadence is evenly spaced, with no catch-up burst after
                downtime. Equal blackout hours disable blackout. Missing media
                or sources pause that generation with an error. Manual posts
                follow their chosen time.
              </p>
              {data?.lastError && (
                <p role="alert" className="text-sm text-destructive">
                  {data.lastError}
                </p>
              )}
              {/* Only a connected, enabled auto mode has a real next run. */}
              {data?.connected && data?.settings?.enabled && data?.nextAt && (
                <p className="text-sm">
                  Next generation:{" "}
                  {Date.parse(data.nextAt) <= Date.now()
                    ? "on the next scheduler run"
                    : new Date(data.nextAt).toLocaleString()}
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <GooglePill
                  variant="solid"
                  label="Save auto settings"
                  disabled={mutation.isPending}
                  onClick={async () => {
                    const problem = settingsProblem(current);
                    if (problem) {
                      toast({
                        title: "Check auto settings",
                        description: problem,
                        variant: "destructive",
                      });
                      return;
                    }
                    try {
                      await mutation.mutateAsync({
                        path: "/settings",
                        method: "PUT",
                        body: current,
                        success: "Auto settings saved",
                      });
                      setSettings(null);
                    } catch {}
                  }}
                />
                <GooglePill
                  disabled={mutation.isPending || !data?.connected}
                  onClick={() => mutation.mutate({ path: "/generate", body: { requestId: crypto.randomUUID() }, success: "Draft generation queued" })}
                  label="Generate draft from saved settings"
                />
              </div>
            </div>
          </section>
          <section>
            <GoogleSectionHeader
              title="Content sources"
              description="Project photos come from Media Library; review highlights use synced Google reviews. Auto mode refreshes GBP updates before generating a cross-post."
            />
            <div className="space-y-3">
              <GooglePill
                disabled={mutation.isPending}
                onClick={() => mutation.mutate({ path: "/sources/sync-gbp", success: "GBP refresh queued" })}
                label="Sync recent GBP updates"
              />
              <label className="block space-y-1.5 sm:max-w-xs">
                <span className="text-sm font-medium">Source kind</span>
                <select
                  aria-label="Source kind"
                  className={selectClass}
                  value={sourceKind}
                  onChange={(e) => setSourceKind(e.target.value)}
                >
                  <option value="offers">Offer</option>
                  <option value="gbp">Published GBP update</option>
                </select>
              </label>
              <Textarea
                aria-label="Source text"
                value={sourceText}
                onChange={(e) => setSourceText(e.target.value)}
                placeholder="Factual source text; offers should include conditions and expiry"
              />
              <div className="space-y-1 text-sm">
                {urls().length ? (
                  <>
                    <p>Media attached to this source (from Compose):</p>
                    <ul className="list-disc pl-5 break-all">
                      {urls().map((u, i) => (
                        <li
                          key={i}
                          className={
                            publicMediaUrl.safeParse(u).success
                              ? ""
                              : "text-destructive"
                          }
                        >
                          {u}
                        </li>
                      ))}
                    </ul>
                    <GooglePill
                      size="sm"
                      onClick={() => setMediaText("")}
                      label="Clear attached media (also clears Compose)"
                    />
                  </>
                ) : (
                  <p className="text-muted-foreground">
                    No media attached. Media URLs entered in Compose are
                    attached to the next source you add.
                  </p>
                )}
                {mediaProblem && (
                  <p role="alert" className="break-all text-destructive">
                    {mediaProblem}
                  </p>
                )}
              </div>
              <GooglePill
                label="Add content source"
                disabled={
                  mutation.isPending || !sourceText.trim() || !!mediaProblem
                }
                onClick={async () => {
                  try {
                    await mutation.mutateAsync({
                      path: "/sources",
                      body: {
                        kind: sourceKind,
                        text: sourceText,
                        mediaUrls: urls(),
                      },
                      success: "Source added",
                    });
                    setSourceText("");
                  } catch {}
                }}
              />
              <p className="text-xs text-muted-foreground">
                Sources expire from generation after 30 days; remove offers
                when they end.
              </p>
              <p className="text-sm">GBP refresh: {data?.sourcesSync?.sync_requested ? "Queued" : data?.sourcesSync?.synced_at ? new Date(data.sourcesSync.synced_at).toLocaleString() : "Not yet requested"}{data?.sourcesSync?.sync_error ? ` — ${data.sourcesSync.sync_error}` : ""}</p>
              <div className="g-search sm:max-w-md" role="search">
                <Search aria-hidden="true" />
                <input type="search" aria-label="Search content sources" value={sourceSearch} onChange={e => { setSourceSearch(e.target.value); setSourceOffset(0); }} placeholder="Search sources" />
              </div>
              <Pager offset={sourceOffset} setOffset={setSourceOffset} more={sources.length === 25} label="sources" />
              {sourcesQuery.isLoading && (
                <div className="space-y-2" aria-busy="true" data-testid="social-sources-loading"><Skeleton className="h-12 w-full" /><Skeleton className="h-12 w-full" /></div>
              )}
              {sourcesQuery.isError && (
                <Notice tone="danger" testId="alert-social-sources" action={<GooglePill size="sm" label="Retry" onClick={() => void sourcesQuery.refetch()} />}>
                  Could not load your content sources: {apiErrorMessage(sourcesQuery.error)}
                </Notice>
              )}
              {!sourcesQuery.isLoading && !sourcesQuery.isError && !sources.length && (
                <p className="text-sm text-muted-foreground" data-testid="text-social-sources-empty">
                  {sourceSearch ? "No source matches that search." : "No content sources yet. Add an offer above, or sync recent GBP updates, and auto mode will draw on them."}
                </p>
              )}
              {sources.length > 0 && (
                <GoogleList testId="list-social-sources">
                  {sources.map((s) => (
                    <GoogleListRow
                      key={s.id}
                      size="md"
                      title={<span className="capitalize">{s.kind}</span>}
                      meta={s.text}
                      trailing={
                        <GooglePill
                          variant="quiet"
                          size="sm"
                          disabled={mutation.isPending}
                          onClick={() =>
                            mutation.mutate({
                              path: `/sources/${s.id}`,
                              success: "Source removed",
                              method: "DELETE",
                            })
                          }
                          label="Remove"
                        />
                      }
                    />
                  ))}
                </GoogleList>
              )}
            </div>
          </section>
        </>
      )}

      {tab === "logs" && <SocialLogs businessId={businessId} all={all} />}

      {tab === "guides" && <GuidesContent />}
    </div>
  );
}

function PostRow({
  post: p,
  selected,
  onSelect,
  pending,
  action,
  more,
  draft,
  onEdit,
}: {
  post: any;
  selected: boolean;
  onSelect: (checked: boolean) => void;
  pending: boolean;
  action: (a: "approve" | "cancel" | "save" | "retry" | "to_draft", text?: string, confirmDuplicate?: boolean) => void;
  /** Duplicate and Delete (with Retry and Move to drafts) — the Posts list only. */
  more?: { duplicate: () => void; remove: () => void };
  /** The draft's text edited but not saved yet, hoisted above the row so it survives unmounting. */
  draft?: string;
  onEdit: (value: string | undefined) => void;
}) {
  const saved: string = p.payload.post.content.text;
  // Derived, not local state: with no local edit the textarea follows the saved text (including a
  // save's refetch, from this device or another); a local edit wins until it is saved or discarded.
  const text = draft ?? saved;
  const dirty = p.state === "draft" && text !== saved;
  // Release the hoisted edit once it is moot: the post left draft (approved/cancelled) or the saved
  // text caught up with the edit (the save landed, here or elsewhere). A failed save keeps the edit.
  useEffect(() => {
    if (draft !== undefined && (p.state !== "draft" || draft === saved)) onEdit(undefined);
  }, [draft, saved, p.state, onEdit]);
  const [confirmCancel, setConfirmCancel] = useState(false);
  // Sending an unconfirmed post again (it may already be live) and deleting a post both ask first.
  const [confirm, setConfirm] = useState<"retry" | "to_draft" | "delete" | null>(null);
  const platformName = networkName(p.payload.post.content.platform);
  const when = new Date(p.scheduled_at || p.created_at || p.due_at);
  return (
    <article className="g-card space-y-2" data-testid={`card-post-${p.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        {["draft", "queued"].includes(p.state) && <input type="checkbox" aria-label={`Select post ${p.id}`} checked={selected} onChange={e => onSelect(e.target.checked)} />}
        <span className={`g-chip g-chip--sm ${p.state === "failed" ? "g-closed" : p.state === "published" ? "g-open" : ""}`}>{postStateLabel(p.state)}</span>
        <span className="g-card__title g-card__title--md">{p.business_name || "Legacy / unassigned"}</span>
        <NetworkBadge platform={p.payload.post.content.platform} className="text-sm g-text-2" />
        <span className="text-sm g-text-2">
          · {when.toLocaleString()}
        </span>
        {p.ai_generated && (
          <span className="g-chip g-chip--sm">
            {p.state === "draft" ? "Draft written for you" : "Written for you"}
          </span>
        )}
        {dirty && <span className="g-chip g-chip--sm" data-testid={`chip-post-unsaved-${p.id}`}>Unsaved edit</span>}
      </div>
      {p.state === "draft" ? (
        <Textarea
          aria-label={`Edit draft for ${p.business_name || "Legacy / unassigned"} · ${p.payload.post.content.platform}`}
          value={text}
          onChange={(e) => onEdit(e.target.value)}
        />
      ) : (
        <p className="whitespace-pre-wrap text-sm">{p.payload.post.content.text}</p>
      )}
      {p.source && (
        <p className="g-card__meta">Source: {p.source}</p>
      )}
      {/* Published through ConstructHUB's own connection: likes, comments, views, and the post's comments. */}
      {p.state === "published" && typeof p.submission_id === "string" && p.submission_id.startsWith("nat_") && (
        <SocialPostInsights post={p} />
      )}
      {p.error && (
        <p role="alert" className="text-sm g-closed">
          {p.error}
        </p>
      )}
      <div className="g-card__actions items-center">
        {p.state === "draft" && (
          <>
            <GooglePill
              variant="solid"
              disabled={pending || !text.trim()}
              onClick={() => action("approve", dirty ? text : undefined)}
              label="Approve & queue"
            />
            {/* Save keeps the edit without queueing anything; Discard returns to the saved text. */}
            <GooglePill
              disabled={pending || !dirty || !text.trim()}
              onClick={() => action("save", text)}
              label="Save edit"
              testId={`button-post-save-${p.id}`}
            />
            {dirty && (
              <GooglePill
                variant="quiet"
                disabled={pending}
                onClick={() => onEdit(undefined)}
                label="Discard edit"
                testId={`button-post-discard-${p.id}`}
              />
            )}
          </>
        )}
        {["draft", "queued"].includes(p.state) && (
          <GooglePill
            variant="quiet"
            disabled={pending}
            onClick={() => setConfirmCancel(true)}
            label="Cancel post"
            testId={`button-post-cancel-${p.id}`}
          />
        )}
        {more && ["failed", "uncertain"].includes(p.state) && (
          <GooglePill
            variant="solid"
            disabled={pending}
            onClick={() => (p.state === "uncertain" ? setConfirm("retry") : action("retry"))}
            label="Retry"
            testId={`button-post-retry-${p.id}`}
          />
        )}
        {more && ["queued", "failed", "uncertain", "cancelled"].includes(p.state) && (
          <GooglePill
            disabled={pending}
            onClick={() => (p.state === "uncertain" ? setConfirm("to_draft") : action("to_draft"))}
            label="Move to drafts"
            testId={`button-post-to-draft-${p.id}`}
          />
        )}
        {more && (
          <GooglePill
            disabled={pending || !p.business_id}
            title={p.business_id ? "Open a copy of this post in New post" : `This post isn’t assigned to a ${businessWord()}`}
            onClick={more.duplicate}
            label="Duplicate"
            testId={`button-post-duplicate-${p.id}`}
          />
        )}
        {more && ["draft", "cancelled", "failed"].includes(p.state) && (
          <GooglePill
            variant="quiet"
            disabled={pending}
            onClick={() => setConfirm("delete")}
            label="Delete"
            testId={`button-post-delete-${p.id}`}
          />
        )}
        {p.public_url && (
          <GooglePill icon={ExternalLink} href={p.public_url} external label="View published post" />
        )}
        {/* The submission reference only matters while a submission is still open (pending, uncertain or
            failed) and there is no live link: it is what support looks up. A published post shows its
            link, or nothing, never a raw id. */}
        {["submitted", "failed", "uncertain"].includes(p.state) && p.submission_id && !p.public_url && (
          <span className="break-all text-xs g-text-2" data-testid={`text-post-submission-${p.id}`}>
            Reference {p.submission_id}
          </span>
        )}
      </div>
      <AlertDialog open={confirmCancel} onOpenChange={setConfirmCancel}>
        <AlertDialogContent data-testid={`dialog-cancel-post-${p.id}`}>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel this {p.state === "draft" ? "draft" : "post"}?</AlertDialogTitle>
            <AlertDialogDescription>
              {p.state === "queued"
                ? `It is queued for ${when.toLocaleString()} on ${networkName(p.payload.post.content.platform)} and won't be published.`
                : `The draft for ${networkName(p.payload.post.content.platform)} is removed from the queue.`}{" "}
              This can't be undone; compose a new post if you change your mind.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction onClick={() => { setConfirmCancel(false); action("cancel"); }} data-testid={`button-post-cancel-confirm-${p.id}`}>Cancel post</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
        <AlertDialogContent data-testid={`dialog-post-${confirm ?? "confirm"}-${p.id}`}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm === "delete" ? `Delete this ${p.state === "draft" ? "draft" : p.state === "failed" ? "failed post" : "cancelled post"}?` : confirm === "retry" ? "Send this post again?" : "Move this post back to drafts?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm === "delete"
                ? `It is removed from your posts for good. Nothing changes on ${platformName}. This can't be undone.`
                : <>
                  We don&rsquo;t know whether {platformName} received this post. <strong>Check the account first</strong>: if it is already there,
                  {confirm === "retry" ? " sending it again publishes it a second time." : " approving the draft later publishes it a second time."}
                </>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{confirm === "delete" ? "Keep it" : "Not yet"}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => { const what = confirm; setConfirm(null); if (what === "delete") more?.remove(); else if (what) action(what, undefined, true); }}
              data-testid={`button-post-confirm-${p.id}`}
            >
              {confirm === "delete" ? "Delete" : confirm === "retry" ? "I checked — send it again" : "I checked — move to drafts"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </article>
  );
}

/** Open buttons for the "Choose one business" notice: the first businesses by name, then the full list (owner, 2026-10-13). */
function OpenOneBusiness({ view }: { view: SocialView }) {
  const [, navigate] = useLocation();
  const businesses = useQuery<any>({
    queryKey: ["/api/social", "businesses", "", 0, "all"],
    queryFn: async () => (await apiRequest("GET", `/api/social/businesses?${new URLSearchParams({ search: "", offset: "0", linked: "all" })}`)).json(),
  });
  const items: any[] = (businesses.data?.items ?? []).slice(0, 6);
  const total: number = businesses.data?.total ?? 0;
  return (
    <span className="flex flex-wrap items-center gap-2">
      {items.map((b) => <GooglePill key={b.id} size="sm" label={`Open ${b.business_name}${b.city ? ` · ${b.city}` : ""}`} onClick={() => navigate(socialHref(view, String(b.id)))} testId={`button-open-business-${b.id}`} />)}
      {total > items.length && <GooglePill size="sm" variant="outline" label={`All ${total} ${businessWord("many")}…`} onClick={() => navigate(socialHref(view, null, { pick: "1" }))} />}
    </span>
  );
}

/** The tool bar's business switcher: which business every view is about (owner, 2026-10-12). */
function BusinessSwitch({ business, items, total, onChange }: { business: string | null; items: any[]; total: number; onChange: (v: string) => void }) {
  if (!total) return null;
  const listed = items.some((b) => String(b.id) === business) || business === "all" || !business;
  return (
    <label className="flex min-w-0 items-center gap-2 text-sm" data-testid="social-business-switch">
      <span className="g-text-2 shrink-0">{businessWord("one", true)}</span>
      <select aria-label={businessWord("one", true)} className={`${selectClass} max-w-[22rem]`} value={business ?? ""} onChange={(e) => onChange(e.target.value === "__pick" ? "" : e.target.value)}>
        {!business && <option value="">Choose a {businessWord()}…</option>}
        {!listed && <option value={business!}>This {businessWord()}</option>}
        {items.map((b) => <option key={b.id} value={String(b.id)}>{b.business_name}{b.city ? ` · ${b.city}` : ""}</option>)}
        {(total > 1 || business === "all") && <option value="all">{isSocialSite() ? "All brands (calendar and posts)" : "All clients (calendar and posts)"}</option>}
        <option value="__pick">{total > 1 ? `All ${total} ${businessWord("many")} and bulk actions…` : `${businessWord("one", true)} list…`}</option>
      </select>
    </label>
  );
}

/** Overview: the connected accounts at a glance and what is coming up next. */
function SocialOverview({ business, businessId, accounts }: { business: string; businessId: number | null; accounts: Account[] }) {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const next = useQuery<any>({
    queryKey: ["/api/social", "upcoming", businessId],
    refetchInterval: 60_000,
    queryFn: async () => (await apiRequest("GET", `/api/social?${new URLSearchParams({ state: "queued", order: "asc", offset: "0", timezone, ...(businessId ? { businessId: String(businessId) } : {}) })}`)).json(),
  });
  const failed = useQuery<any>({
    queryKey: ["/api/social", "failed-count", businessId],
    refetchInterval: 60_000,
    queryFn: async () => (await apiRequest("GET", `/api/social?${new URLSearchParams({ state: "failed", offset: "0", timezone, ...(businessId ? { businessId: String(businessId) } : {}) })}`)).json(),
  });
  const upcoming: any[] = (next.data?.posts ?? []).slice().sort((a: any, b: any) => +new Date(a.scheduled_at || a.created_at) - +new Date(b.scheduled_at || b.created_at)).slice(0, 5);
  return (
    <div className="grid gap-4 lg:grid-cols-2" data-testid="social-overview">
      <section className="rounded-xl border border-border p-4">
        <div className="mb-2 flex items-center gap-2"><h2 className="text-lg font-medium">Accounts</h2><a className="g-link ml-auto text-sm" href={socialHref("accounts", business)}>{accounts.length ? "Manage" : "Connect"}</a></div>
        {accounts.length ? (
          <ul className="space-y-1.5">{accounts.map((a) => <li key={a.id} className="flex items-center gap-2 text-sm"><NetworkIcon platform={a.platform} /><span className="truncate">{a.name}</span></li>)}</ul>
        ) : <p className="text-sm g-text-2">No accounts connected yet. <a className="g-link" href={socialHref("accounts", business)}>Connect Facebook, Instagram and more</a> to start posting.</p>}
        {(failed.data?.total ?? 0) > 0 && <p className="mt-3 text-sm text-destructive"><a className="underline" href={socialHref("posts", business, { state: "failed" })}>{failed.data.total} failed post{failed.data.total === 1 ? "" : "s"}</a> {failed.data.total === 1 ? "needs" : "need"} a look.</p>}
      </section>
      <section className="rounded-xl border border-border p-4">
        <div className="mb-2 flex items-center gap-2"><h2 className="text-lg font-medium">Upcoming posts</h2><a className="g-link ml-auto text-sm" href={socialHref("calendar", business)}>Calendar</a></div>
        {next.isLoading ? <p className="text-sm g-text-2">Loading…</p> : next.isError && !next.data ? <p className="text-sm text-destructive" role="alert" data-testid="text-social-upcoming-error">Couldn't load upcoming posts — refresh to try again.</p> : upcoming.length ? (
          <ul className="space-y-2">{upcoming.map((p) => (
            <li key={p.id} className="flex items-start gap-2 text-sm">
              <NetworkIcon platform={p.payload?.post?.content?.platform ?? ""} className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="shrink-0 tabular-nums g-text-2">{new Date(p.scheduled_at || p.created_at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}</span>
              <span className="line-clamp-1 break-words">{p.payload?.post?.content?.text}</span>
            </li>))}
          </ul>
        ) : <>
          <p className="text-sm g-text-2">Nothing scheduled. <a className="g-link" href={socialHref("compose", business)}>Write a post</a>.</p>
          {showSample({ isLoading: next.isLoading, isError: next.isError && !next.data, total: next.data ? upcoming.length : undefined }) && <SamplePreview what="what upcoming posts look like" className="mt-3" testId="sample-social-upcoming">
            <ul className="space-y-2">{SAMPLE_POSTS.filter((p) => p.state === "Scheduled").map((p) => (
              <li key={p.id} className="flex items-start gap-2 text-sm">
                <NetworkIcon platform={p.platform} className="mt-0.5 h-4 w-4 shrink-0" />
                <span className="shrink-0 tabular-nums g-text-2">{p.when}</span>
                <span className="line-clamp-1 break-words">{p.text}</span>
              </li>))}
            </ul>
          </SamplePreview>}
        </>}
      </section>
    </div>
  );
}
