/**
 * Getting started (social.<domain>/welcome), right after checkout: create the first brand, connect accounts,
 * write the first post. A brand is a row in business_locations made with only what a social brand needs — a name,
 * and optionally a website and a sentence about the business (the writing help uses it). No address, no Google
 * listing, no trade.
 */
import { useEffect, useState, type FormEvent } from "react";
import { Link, useSearch } from "wouter";
import { useQuery } from "@tanstack/react-query";
import { Check } from "lucide-react";
import { apiRequest, apiErrorMessage, queryClient } from "@/lib/queryClient";
import { SOCIAL_PRODUCT_NAME } from "@shared/social-plans";
import { BTN_OUTLINE, BTN_PRIMARY, CARD, FIELD, Note, Section, SocialPage, type SocialNavUser } from "./chrome";
import { limitLabel, refreshSocialAccount, type SocialAccount } from "./use-social-account";

export type Brand = { id: number; businessName: string; website: string | null; description: string | null; categories: string[] | null; agencyClientId?: number | null };
export const BRANDS_KEY = ["/api/locations"] as const;
export const useBrands = () => useQuery<Brand[]>({ queryKey: BRANDS_KEY, queryFn: async () => (await apiRequest("GET", "/api/locations")).json() });

/** A website as typed ("acme.com") made into the address we store, or null when it is not one. */
export function cleanWebsite(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
    return url.hostname.includes(".") ? url.toString() : null;
  } catch { return null; }
}

/** The "add a brand" form: used here for the first brand and on the Brands page for the next ones. */
export function BrandForm({ defaultName = "", submitLabel = "Create brand", onCreated }: { defaultName?: string; submitLabel?: string; onCreated: (brand: Brand) => void }) {
  const [name, setName] = useState(defaultName), [website, setWebsite] = useState(""), [kind, setKind] = useState(""), [about, setAbout] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  useEffect(() => { if (defaultName) setName((n) => n || defaultName); }, [defaultName]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const site = cleanWebsite(website);
    if (website.trim() && !site) { setError("That website address does not look right. Enter it like yourbusiness.com, or leave it blank."); return; }
    setBusy(true); setError(null);
    try {
      const brand: Brand = await (await apiRequest("POST", "/api/locations", {
        businessName: name.trim(),
        ...(site ? { website: site } : {}),
        ...(about.trim() ? { description: about.trim() } : {}),
        ...(kind.trim() ? { categories: [kind.trim()] } : {}),
      })).json();
      await Promise.all([queryClient.invalidateQueries({ queryKey: BRANDS_KEY }), queryClient.invalidateQueries({ queryKey: ["/api/social"] }), refreshSocialAccount()]);
      setName(""); setWebsite(""); setKind(""); setAbout("");
      onCreated(brand);
    } catch (err) {
      setError(apiErrorMessage(err, "The brand could not be created. Try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4" data-testid="form-social-brand">
      {error && <Note tone="error" testId="note-social-brand-error">{error}</Note>}
      <label className="block space-y-1.5"><span className="text-[14px] font-semibold">Brand name</span>
        <input className={FIELD} value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} data-testid="input-brand-name" /></label>
      <label className="block space-y-1.5"><span className="text-[14px] font-semibold">Website <span className="font-normal text-mkt-muted">(optional)</span></span>
        <input className={FIELD} value={website} onChange={(e) => setWebsite(e.target.value)} placeholder="yourbusiness.com" inputMode="url" maxLength={300} data-testid="input-brand-website" /></label>
      <label className="block space-y-1.5"><span className="text-[14px] font-semibold">Kind of business <span className="font-normal text-mkt-muted">(optional)</span></span>
        <input className={FIELD} value={kind} onChange={(e) => setKind(e.target.value)} placeholder="Bakery, dental clinic, online shop…" maxLength={80} data-testid="input-brand-kind" /></label>
      <label className="block space-y-1.5"><span className="text-[14px] font-semibold">What the business does <span className="font-normal text-mkt-muted">(optional)</span></span>
        <textarea className={`${FIELD} h-24 py-2.5`} value={about} onChange={(e) => setAbout(e.target.value)} maxLength={750} placeholder="One or two sentences. The writing help uses this when it drafts posts." data-testid="input-brand-about" /></label>
      <button type="submit" className={BTN_PRIMARY} disabled={busy || !name.trim()} data-testid="button-brand-create">{busy ? "Creating…" : submitLabel}</button>
    </form>
  );
}

function Step({ n, title, done, open, children }: { n: number; title: string; done: boolean; open: boolean; children: React.ReactNode }) {
  return (
    <li className={`${CARD} p-6 ${open ? "" : "opacity-70"}`} data-testid={`social-welcome-step-${n}`} data-done={done ? "true" : "false"}>
      <div className="flex items-center gap-3">
        <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[15px] font-bold ${done ? "bg-mkt-orange text-white" : "border-2 border-mkt-ink text-mkt-ink"}`}>
          {done ? <Check className="h-4 w-4" aria-hidden="true" /> : n}
        </span>
        <h2 className="text-[20px] font-bold">{title}{done && <span className="sr-only"> (done)</span>}</h2>
      </div>
      {open && <div className="mt-4 sm:pl-11">{children}</div>}
    </li>
  );
}

export default function SocialWelcomePage({ user, account, onSignOut }: { user: SocialNavUser & { companyName?: string | null }; account: SocialAccount | undefined; onSignOut: () => void }) {
  const search = useSearch();
  const paid = new URLSearchParams(search).get("checkout") === "success";
  const brands = useBrands();
  const first = brands.data?.[0] ?? null;
  const connected = (account?.access.accounts.used ?? 0) > 0;

  useEffect(() => { document.title = `Get started — ${SOCIAL_PRODUCT_NAME}`; }, []);
  // Stripe's webhook can land a moment after the buyer does: look again until the plan shows up.
  useEffect(() => {
    if (!paid || account?.access.active) return;
    const t = window.setInterval(() => void refreshSocialAccount(), 2500);
    return () => window.clearInterval(t);
  }, [paid, account?.access.active]);

  const q = first ? `?business=${first.id}` : "";
  return (
    <SocialPage testId="social-welcome" user={user} hasAccess={account?.access.active} onSignOut={onSignOut}>
      <Section className="max-w-3xl pt-12 pb-16">
        <h1 className="font-display text-[36px] font-semibold leading-tight sm:text-[44px]" data-testid="text-social-welcome-title">Get started</h1>
        <p className="mt-3 text-[17px] leading-relaxed text-mkt-ink-soft">Three steps: create your brand, connect your accounts, write your first post.</p>
        <div className="mt-5 space-y-3">
          {paid && account?.access.active && <Note tone="ok" testId="note-social-paid">Your {account.planName ?? ""} plan is on{account.trialEndsAt ? `. The free trial runs until ${new Date(account.trialEndsAt).toLocaleDateString("en-US", { month: "long", day: "numeric" })}` : ""}.</Note>}
          {paid && !account?.access.active && <Note testId="note-social-paid-pending">We are waiting for the payment confirmation. This page updates by itself, usually within a few seconds.</Note>}
        </div>
        <ol className="mt-8 space-y-4">
          <Step n={1} title="Create your brand" done={!!first} open>
            {first
              ? <p className="text-[15px] text-mkt-ink-soft" data-testid="text-social-first-brand">{first.businessName} is set up. {account ? `Your plan covers ${limitLabel(account.access.brands.limit)} ${account.access.brands.limit === 1 ? "brand" : "brands"}.` : ""}</p>
              : account?.access.active
                ? <BrandForm defaultName={user?.companyName ?? ""} onCreated={() => {}} />
                : <p className="text-[15px] text-mkt-ink-soft">You can create your brand as soon as your plan is on.</p>}
          </Step>
          <Step n={2} title="Connect your accounts" done={connected} open={!!first}>
            <p className="text-[15px] leading-relaxed text-mkt-ink-soft">Sign in to each network you post on. You are sent to the network's own sign-in page and come back here. We never see your password.</p>
            <Link href={`/social-media/accounts${q}`} className={`${connected ? BTN_OUTLINE : BTN_PRIMARY} mt-4`} data-testid="link-social-connect">{connected ? "Connect another account" : "Connect accounts"}</Link>
          </Step>
          <Step n={3} title="Write your first post" done={false} open={!!first && connected}>
            <p className="text-[15px] leading-relaxed text-mkt-ink-soft">Write it once, pick the accounts, and post it now or schedule it.</p>
            <Link href={`/social-media/compose${q}`} className={`${BTN_PRIMARY} mt-4`} data-testid="link-social-first-post">Write a post</Link>
          </Step>
        </ol>
        {first && <p className="mt-6 text-[15px]"><Link href={`/social-media${q}`} className="font-semibold text-mkt-orange-ink underline underline-offset-4" data-testid="link-social-skip">Skip this and open the app</Link></p>}
      </Section>
    </SocialPage>
  );
}
