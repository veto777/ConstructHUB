/**
 * Writing help in the composer (Social Media → New post):
 *
 *  - WriteForMe — "Write it for me": say what the post is about, or start from a web page, pasted text or an earlier
 *    post; pick how it should sound and how long. One post fills the composer (the main text and each chosen network's
 *    own version); several are saved as drafts to review. Text the customer already typed is never replaced without
 *    asking. "About this brand" (what it does, who reads it, how it sounds, words to avoid, example posts) is kept per
 *    business and used every time.
 *  - TextActions — the buttons under a text box: Rewrite, Shorter, Longer, Fix spelling and grammar, Add hashtags, and
 *    "Fit to <network>" when that network's text is over its limit. Each change can be undone.
 *
 * The server does the work (server/social/writer.ts); every use counts against the business's daily allowance — the
 * plan's own number on a ConstructHUB Social plan, the shared daily budget (Auto mode) everywhere else. The
 * allowance line under the buttons reads both from the server.
 * A plan without auto posts sees what this is and where the plans are, in the composer's own style.
 */
import { useState } from "react";
import { Link } from "wouter";
import { useMutation, useQuery } from "@tanstack/react-query";
import { apiErrorMessage, apiRequest, queryClient } from "@/lib/queryClient";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Notice } from "@/components/app-ui";
import { GooglePill } from "@/components/google";
import { networkName } from "@/components/social-week";
import { socialLimits, publicMediaUrl, type Destination } from "@shared/social";
import { xSplitText, xWeightedLength } from "@shared/social-x";
import { PLANS, planForModule } from "@shared/plans";
import { SOCIAL_PLANS, socialPlanForFeature } from "@shared/social-plans";
import { businessWord, isSocialSite } from "@/lib/site";
import { PenLine, Undo2 } from "lucide-react";

const selectClass = "h-10 w-full rounded-full border border-input bg-background px-4 text-sm";
export type BrandVoice = { about: string; audience: string; tone: string; avoid: string; examples: string[] };
type VoiceState = { voice: BrandVoice; hasVoice: boolean; today: { limit: number; used: number } };
const voiceKey = (businessId: number | null) => ["/api/social", "brand-voice", businessId];
/** After any use: the allowance line reads the new count. */
const refreshAllowance = (businessId: number | null) => void queryClient.invalidateQueries({ queryKey: voiceKey(businessId) });

/** Is this network's text over its limit? Counted the way the server counts (X: weighted, links moved to a reply). */
export function overNetworkLimit(platform: string, text: string): boolean {
  const limit = socialLimits[platform];
  if (!limit) return false;
  return (platform === "x" ? xWeightedLength(xSplitText(text).main) : [...text].length) > limit;
}

/** The composer's plan hint, for a plan without writing help. */
export function WritingPlanHint() {
  // The social host sells its own plans (shared/social-plans.ts) and its plan picker is /plans; the main site is unchanged.
  const social = isSocialSite();
  const planName = social ? SOCIAL_PLANS[socialPlanForFeature("writing")].name : PLANS[planForModule("autoPosts")].name;
  return (
    <p className="text-sm text-muted-foreground" data-testid="text-writing-needs-plan">
      Write it for me, Rewrite, Shorter and the other writing buttons come with the {planName} plan and above.{" "}
      <Link className="g-link" href={social ? "/plans" : "/pricing"} data-testid="link-writing-plan">See plans</Link>
    </p>
  );
}

// ── The buttons under a text box ───────────────────────────────────────────────────────────────────────────────
const ACTIONS: [string, string][] = [["rewrite", "Rewrite"], ["shorter", "Shorter"], ["longer", "Longer"], ["fix", "Fix spelling and grammar"], ["hashtags", "Add hashtags"]];
export function TextActions({ businessId, text, platform, onText, enabled, disabled }: {
  businessId: number | null;
  text: string;
  /** The network whose box this is; none for the main text. */
  platform?: string;
  onText: (next: string) => void;
  /** false: the plan has no writing help — nothing is shown here (the panel above says why). */
  enabled: boolean;
  disabled?: boolean;
}) {
  const [before, setBefore] = useState<{ was: string; now: string } | null>(null);
  const [problem, setProblem] = useState("");
  const edit = useMutation({
    mutationFn: async (action: string) => (await apiRequest("POST", `/api/social/write/edit?businessId=${businessId}`, { action, text, ...(platform && socialLimits[platform] ? { platform } : {}) })).json() as Promise<{ text: string }>,
    onMutate: () => setProblem(""),
    onSuccess: (out) => { setBefore({ was: text, now: out.text }); onText(out.text); refreshAllowance(businessId); },
    onError: (e) => setProblem(apiErrorMessage(e)),
  });
  if (!enabled) return null;
  const id = platform ?? "main";
  const over = !!platform && overNetworkLimit(platform, text);
  const busy = edit.isPending || !!disabled;
  // Undo is offered only while the box still holds exactly what we put there.
  const canUndo = !!before && before.now === text;
  return (
    <div className="space-y-1.5" data-testid={`text-actions-${id}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        {over && <GooglePill size="sm" variant="solid" label={`Fit to ${networkName(platform!)}`} disabled={busy} onClick={() => edit.mutate("fit")} testId={`button-write-fit-${id}`} />}
        {ACTIONS.filter(([a]) => !(a === "hashtags" && platform === "reddit")).map(([action, label]) => (
          <GooglePill key={action} size="sm" variant="quiet" label={label} disabled={busy || !text.trim()} onClick={() => edit.mutate(action)} testId={`button-write-${action}-${id}`} />
        ))}
        {canUndo && <GooglePill size="sm" variant="quiet" icon={Undo2} label="Undo" disabled={busy} onClick={() => { onText(before!.was); setBefore(null); }} testId={`button-write-undo-${id}`} />}
        {edit.isPending && <span className="text-xs text-muted-foreground" role="status">Working on it…</span>}
      </div>
      {problem && <p className="text-sm text-destructive" role="alert" data-testid={`text-write-problem-${id}`}>{problem}</p>}
    </div>
  );
}

// ── "About this brand" ─────────────────────────────────────────────────────────────────────────────────────────
function BrandVoiceDialog({ businessId, open, onOpenChange, state }: { businessId: number | null; open: boolean; onOpenChange: (v: boolean) => void; state?: VoiceState }) {
  const [form, setForm] = useState<BrandVoice | null>(null);
  const v = form ?? state?.voice ?? { about: "", audience: "", tone: "", avoid: "", examples: [] };
  const set = (patch: Partial<BrandVoice>) => setForm({ ...v, ...patch });
  const save = useMutation({
    mutationFn: async () => (await apiRequest("PUT", `/api/social/brand-voice?businessId=${businessId}`, { ...v, examples: v.examples.map((e) => e.trim()).filter(Boolean) })).json(),
    onSuccess: () => { refreshAllowance(businessId); setForm(null); onOpenChange(false); },
  });
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) setForm(null); onOpenChange(o); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl" data-testid="dialog-brand-voice">
        <DialogHeader>
          <DialogTitle>About this brand</DialogTitle>
          <DialogDescription>Posts written for this {businessWord()} follow what you put here. Everything is optional; fill in what helps.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">What the brand does</span>
            <Textarea rows={3} maxLength={1500} value={v.about} onChange={(e) => set({ about: e.target.value })} placeholder="A family bakery in Tampa. We sell sourdough, cakes and coffee." data-testid="input-brand-about" />
          </label>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">Who reads your posts</span>
            <Input maxLength={500} value={v.audience} onChange={(e) => set({ audience: e.target.value })} placeholder="People who live or work nearby" data-testid="input-brand-audience" />
          </label>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">How it should sound</span>
            <Input maxLength={300} value={v.tone} onChange={(e) => set({ tone: e.target.value })} placeholder="Warm and a little funny. Short sentences." data-testid="input-brand-tone" />
          </label>
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">Words to avoid</span>
            <Input maxLength={500} value={v.avoid} onChange={(e) => set({ avoid: e.target.value })} placeholder="cheap, yummy, artisanal" data-testid="input-brand-avoid" />
          </label>
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Posts you like (up to 5)</legend>
            <p className="text-xs text-muted-foreground">Paste posts you’ve written that sound right. New posts copy how they sound, not what they say.</p>
            {v.examples.map((e, i) => (
              <div key={i} className="flex items-start gap-2">
                <Textarea rows={2} maxLength={1000} aria-label={`Example post ${i + 1}`} value={e} onChange={(ev) => set({ examples: v.examples.map((x, j) => (j === i ? ev.target.value : x)) })} data-testid={`input-brand-example-${i}`} />
                <GooglePill size="sm" variant="quiet" label="Remove" onClick={() => set({ examples: v.examples.filter((_, j) => j !== i) })} />
              </div>
            ))}
            {v.examples.length < 5 && <GooglePill size="sm" label="Add a post" onClick={() => set({ examples: [...v.examples, ""] })} testId="button-brand-add-example" />}
          </fieldset>
          {save.isError && <p className="text-sm text-destructive" role="alert">{apiErrorMessage(save.error)}</p>}
        </div>
        <DialogFooter>
          <GooglePill label="Cancel" onClick={() => { setForm(null); onOpenChange(false); }} />
          <GooglePill variant="solid" label={save.isPending ? "Saving…" : "Save"} disabled={save.isPending} onClick={() => save.mutate()} testId="button-brand-save" />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── "Write it for me" ──────────────────────────────────────────────────────────────────────────────────────────
type Start = "notes" | "url" | "text" | "post";
const STARTS: [Start, string][] = [["notes", "My notes"], ["url", "A web page"], ["text", "Pasted text"], ["post", "An earlier post"]];
const TONES: [string, string][] = [["usual", "Our usual voice"], ["friendly", "Friendly"], ["professional", "Professional"], ["excited", "Excited"], ["direct", "Straight to the point"]];
const LENGTHS: [string, string][] = [["short", "Short"], ["medium", "Medium"], ["long", "Long"]];
type Written = { text: string; tweaks: Record<string, string>; source: { title: string | null; image: string | null } };
type DraftsResult = { drafts: number; rows: number; asked: number; skipped: { platform: string; reason: string }[] };

export function WriteForMe({ businessId, enabled, destinations, hasText, mediaUrls, onFill, onAddMedia, draftsHref, disabled }: {
  businessId: number | null;
  /** false: the plan has no writing help — the plan hint is shown instead. */
  enabled: boolean;
  /** The accounts ticked in "Post to": their networks get their own versions; drafts are made for them. */
  destinations: Destination[];
  /** The composer already holds text: filling it asks first. */
  hasText: boolean;
  /** The media already on the post (drafts carry it too). */
  mediaUrls: string[];
  onFill: (text: string, tweaks: Record<string, string>) => void;
  onAddMedia: (url: string) => void;
  draftsHref: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false), [brandOpen, setBrandOpen] = useState(false);
  const [start, setStart] = useState<Start>("notes");
  const [topic, setTopic] = useState(""), [url, setUrl] = useState(""), [pasted, setPasted] = useState(""), [postId, setPostId] = useState("");
  const [tone, setTone] = useState("usual"), [length, setLength] = useState("medium"), [count, setCount] = useState(3);
  const [useImage, setUseImage] = useState(false);
  const [pending, setPending] = useState<Written | null>(null);
  const [done, setDone] = useState<DraftsResult | null>(null);
  const [problem, setProblem] = useState("");
  const scope = `businessId=${businessId}`;
  const voice = useQuery<VoiceState>({ queryKey: voiceKey(businessId), enabled: enabled && open && !!businessId, queryFn: async () => (await apiRequest("GET", `/api/social/brand-voice?${scope}`)).json() });
  const earlier = useQuery<{ posts: any[] }>({ queryKey: ["/api/social", "earlier-posts", businessId], enabled: enabled && open && start === "post" && !!businessId,
    queryFn: async () => (await apiRequest("GET", `/api/social?${scope}&state=published&limit=30`)).json() });
  const page = useMutation({
    mutationFn: async () => (await apiRequest("POST", `/api/social/write/source?${scope}`, { url })).json() as Promise<{ url: string; title: string | null; image: string | null }>,
    onMutate: () => { setProblem(""); setUseImage(false); },
    onError: (e) => setProblem(apiErrorMessage(e)),
  });
  const platforms = [...new Set(destinations.map((d) => d.platform))];
  const source = start === "url" ? { kind: "url", url } : start === "text" ? { kind: "text", text: pasted } : start === "post" ? { kind: "post", postId } : { kind: "none" };
  const body = { topic, source, tone, length };
  const image = start === "url" && useImage && page.data?.image && publicMediaUrl.safeParse(page.data.image).success ? page.data.image : null;
  const fill = (w: Written) => { onFill(w.text, w.tweaks); if (image) onAddMedia(image); setPending(null); setOpen(false); };
  const write = useMutation({
    mutationFn: async () => (await apiRequest("POST", `/api/social/write?${scope}`, { ...body, platforms })).json() as Promise<Written>,
    onMutate: () => { setProblem(""); setDone(null); },
    // Text the customer typed is theirs: ask before it is replaced.
    onSuccess: (w) => { refreshAllowance(businessId); if (hasText) setPending(w); else fill(w); },
    onError: (e) => { setProblem(apiErrorMessage(e)); refreshAllowance(businessId); },
  });
  const drafts = useMutation({
    mutationFn: async () => (await apiRequest("POST", `/api/social/write/drafts?${scope}`, { ...body, count, destinations, mediaUrls: [...mediaUrls, ...(image ? [image] : [])].slice(0, 10) })).json() as Promise<DraftsResult>,
    onMutate: () => { setProblem(""); setDone(null); },
    onSuccess: (r) => { setDone(r); refreshAllowance(businessId); void queryClient.invalidateQueries({ queryKey: ["/api/social"] }); },
    onError: (e) => { setProblem(apiErrorMessage(e)); refreshAllowance(businessId); },
  });
  if (!enabled) return <WritingPlanHint />;
  const busy = write.isPending || drafts.isPending || !!disabled;
  const ready = start === "notes" ? topic.trim().length > 0 : start === "url" ? /^https?:\/\/\S+\.\S+/i.test(url.trim()) : start === "text" ? pasted.trim().length > 0 : !!postId;
  const left = voice.data ? Math.max(0, voice.data.today.limit - voice.data.today.used) : null;
  return (
    <div className="space-y-3" data-testid="social-write-for-me">
      <div className="flex flex-wrap items-center gap-2">
        <GooglePill icon={PenLine} label="Write it for me" selected={open} ariaPressed={open} disabled={!!disabled} onClick={() => setOpen(!open)} testId="button-write-for-me" />
        {!open && <span className="text-sm text-muted-foreground">Say what the post is about and get a draft for every account you picked.</span>}
      </div>
      {open && (
        <div className="space-y-4 rounded-lg border p-3" data-testid="panel-write-for-me">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Start from">
            {STARTS.map(([k, label]) => <GooglePill key={k} size="sm" label={label} selected={start === k} ariaPressed={start === k} onClick={() => { setStart(k); setProblem(""); setDone(null); }} testId={`button-write-start-${k}`} />)}
          </div>
          {start === "url" && (
            <div className="space-y-2">
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">Page address</span>
                <span className="flex flex-wrap gap-2">
                  <Input className="min-w-0 flex-1" type="url" inputMode="url" value={url} onChange={(e) => { setUrl(e.target.value); page.reset(); }} placeholder="https://yoursite.com/blog/your-article" data-testid="input-write-url" />
                  <GooglePill label={page.isPending ? "Reading…" : "Read page"} disabled={!ready || page.isPending} onClick={() => page.mutate()} testId="button-write-read-page" />
                </span>
              </label>
              <p className="text-xs text-muted-foreground">An article, a blog post or a product page. We read its title, text and picture.</p>
              {page.data && (
                <div className="flex flex-wrap items-center gap-3 rounded-md bg-muted/50 p-2 text-sm" data-testid="text-write-page">
                  {page.data.image && <img src={page.data.image} alt="" className="h-14 w-14 rounded object-cover" loading="lazy" referrerPolicy="no-referrer" />}
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="truncate font-medium">{page.data.title || "Page read"}</p>
                    {page.data.image && (
                      <label className="flex items-center gap-2">
                        <input type="checkbox" checked={useImage} onChange={(e) => setUseImage(e.target.checked)} data-testid="checkbox-write-use-image" />
                        <span>Add the page’s picture to the post</span>
                      </label>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
          {start === "text" && (
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Text to write from</span>
              <Textarea rows={6} maxLength={20000} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder="Paste an article, a newsletter, notes from a job…" data-testid="input-write-pasted" />
            </label>
          )}
          {start === "post" && (
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Use an earlier post</span>
              <select className={selectClass} aria-label="Earlier post" value={postId} onChange={(e) => setPostId(e.target.value)} disabled={earlier.isLoading} data-testid="select-write-earlier">
                <option value="">{earlier.isLoading ? "Loading your posts…" : earlier.isError ? "Your posts could not be loaded" : earlier.data?.posts.length ? "Choose a published post" : "No published posts yet"}</option>
                {(earlier.data?.posts ?? []).map((p: any) => {
                  const t = String(p.payload?.post?.content?.text ?? "").replace(/\s+/g, " ");
                  return <option key={p.id} value={p.id}>{networkName(p.payload?.post?.content?.platform ?? "")} · {new Date(p.updated_at).toLocaleDateString()} · {t.length > 70 ? `${t.slice(0, 69)}…` : t}</option>;
                })}
              </select>
            </label>
          )}
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">{start === "notes" ? "What is the post about?" : "Anything to point out? (optional)"}</span>
            <Textarea rows={start === "notes" ? 3 : 2} maxLength={2000} value={topic} onChange={(e) => setTopic(e.target.value)}
              placeholder={start === "notes" ? "We open Saturday at 9. Free coffee for the first 20 people." : "Lead with the part about the new opening hours."} data-testid="input-write-topic" />
          </label>
          <p className="text-xs text-muted-foreground">Only what you give us is used. Prices, phone numbers and other details are never made up, so put them in if you want them in the post.</p>
          <div className="grid gap-3 sm:grid-cols-3">
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">How it sounds</span>
              <select className={selectClass} value={tone} onChange={(e) => setTone(e.target.value)} data-testid="select-write-tone">{TONES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
            </label>
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Length</span>
              <select className={selectClass} value={length} onChange={(e) => setLength(e.target.value)} data-testid="select-write-length">{LENGTHS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
            </label>
            {start !== "notes" && (
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">How many posts</span>
                <select className={selectClass} value={count} onChange={(e) => setCount(Number(e.target.value))} data-testid="select-write-count">{Array.from({ length: 10 }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}</select>
              </label>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {start === "notes"
              ? <GooglePill variant="solid" label={write.isPending ? "Writing…" : "Write it"} disabled={busy || !ready} onClick={() => write.mutate()} testId="button-write-go" />
              : <>
                <GooglePill variant="solid" label={drafts.isPending ? "Writing…" : `Write ${count} draft${count === 1 ? "" : "s"}`} disabled={busy || !ready || !destinations.length} onClick={() => drafts.mutate()} testId="button-write-drafts" />
                <GooglePill label={write.isPending ? "Writing…" : "Write one here instead"} disabled={busy || !ready} onClick={() => write.mutate()} testId="button-write-go" />
              </>}
            <GooglePill variant="quiet" label={voice.data?.hasVoice ? "About this brand" : "Tell us about this brand"} onClick={() => setBrandOpen(true)} testId="button-brand-voice" />
          </div>
          {start !== "notes" && !destinations.length && <p className="text-sm text-muted-foreground">Tick the accounts to post to above, and the drafts are made for them.</p>}
          {start !== "notes" && destinations.length > 0 && <p className="text-xs text-muted-foreground">Drafts are saved for the accounts ticked above. Nothing is posted until you approve it.</p>}
          {left !== null && <p className="text-xs text-muted-foreground" data-testid="text-write-allowance">{left} of {voice.data!.today.limit} uses left today for this {businessWord()}. Each button press counts as one.</p>}
          {problem && <Notice tone="danger" testId="alert-write-problem">{problem}</Notice>}
          {done && (
            <Notice tone={done.drafts ? "success" : "warning"} testId="notice-write-drafts" action={done.drafts ? <GooglePill size="sm" label="Open drafts" href={draftsHref} /> : undefined}>
              {done.drafts
                ? `${done.drafts} draft${done.drafts === 1 ? " is" : "s are"} waiting in Drafts${done.drafts < done.asked ? ` (the source had enough for ${done.drafts}, not ${done.asked})` : ""}. Read each one, change what you like, then approve it.`
                : "No draft could be saved for the accounts you picked."}
              {done.skipped.map((s) => <span key={s.platform} className="block">{networkName(s.platform)} was left out: {s.reason.replace(/^[a-z]+:\s*/i, "")}.</span>)}
            </Notice>
          )}
        </div>
      )}
      <BrandVoiceDialog businessId={businessId} open={brandOpen} onOpenChange={setBrandOpen} state={voice.data} />
      <AlertDialog open={!!pending} onOpenChange={(o) => { if (!o) setPending(null); }}>
        <AlertDialogContent data-testid="dialog-write-replace">
          <AlertDialogHeader>
            <AlertDialogTitle>Replace what you’ve written?</AlertDialogTitle>
            <AlertDialogDescription>The new text would replace the post text and the per-network versions you have now.</AlertDialogDescription>
          </AlertDialogHeader>
          {pending && <p className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted/50 p-3 text-sm" data-testid="text-write-preview">{pending.text}</p>}
          <AlertDialogFooter>
            <AlertDialogCancel data-testid="button-write-keep">Keep mine</AlertDialogCancel>
            <AlertDialogAction onClick={() => pending && fill(pending)} data-testid="button-write-replace">Replace</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
