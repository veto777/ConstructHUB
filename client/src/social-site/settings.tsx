/**
 * Settings on ConstructHUB Social's host (social.<domain>/settings): the profile, the plan and billing (the social
 * plan and Stripe's customer portal), brands, and — on Agency — the team and API keys.
 */
import { Suspense, useEffect, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { apiRequest, apiErrorMessage, queryClient } from "@/lib/queryClient";
import { lazyPage } from "@/lib/lazy-page";
import { mainSiteUrl } from "@/lib/site";
import { SOCIAL_PLANS, SOCIAL_PRODUCT_NAME, socialPriceLabel } from "@shared/social-plans";
import { BTN_OUTLINE, BTN_PRIMARY, CARD, FIELD, Note, Section, SocialPage, TEXT_LINK, type SocialNavUser } from "./chrome";
import { limitLabel, openSocialBillingPortal, type SocialAccount } from "./use-social-account";

const ApiKeysPanel = lazyPage(() => import("@/pages/settings/api/api-keys-panel"));
const WebhooksPanel = lazyPage(() => import("@/components/social-webhooks").then((m) => ({ default: m.WebhooksPanel })));

type Me = SocialNavUser & { companyName?: string | null };
const day = (d: string | null | undefined) => (d ? new Date(d).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }) : "");

function Block({ title, children, testId }: { title: string; children: React.ReactNode; testId: string }) {
  return <section className={`${CARD} p-6`} data-testid={testId}><h2 className="text-[20px] font-bold">{title}</h2><div className="mt-4 space-y-4 text-[15px]">{children}</div></section>;
}

function Profile({ user }: { user: Me }) {
  const [name, setName] = useState(user?.displayName ?? ""), [company, setCompany] = useState(user?.companyName ?? "");
  const [busy, setBusy] = useState(false), [note, setNote] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setNote(null);
    try {
      await apiRequest("PATCH", "/api/auth/profile", { displayName: name, companyName: company });
      await queryClient.invalidateQueries({ queryKey: ["/api/auth/me"] });
      setNote({ tone: "ok", text: "Saved." });
    } catch (err) { setNote({ tone: "error", text: apiErrorMessage(err, "Your profile could not be saved. Try again.") }); }
    finally { setBusy(false); }
  }
  return (
    <Block title="Profile" testId="social-settings-profile">
      <form onSubmit={save} className="space-y-4">
        {note && <Note tone={note.tone} testId="note-social-profile">{note.text}</Note>}
        <p className="text-mkt-ink-soft">Signed in as <strong className="text-mkt-ink">{user?.email}</strong></p>
        <label className="block space-y-1.5"><span className="text-[14px] font-semibold">Your name</span>
          <input className={FIELD} value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} data-testid="input-social-profile-name" /></label>
        <label className="block space-y-1.5"><span className="text-[14px] font-semibold">Business name</span>
          <input className={FIELD} value={company} onChange={(e) => setCompany(e.target.value)} maxLength={200} data-testid="input-social-profile-company" /></label>
        <button type="submit" className={BTN_PRIMARY} disabled={busy} data-testid="button-social-profile-save">{busy ? "Saving…" : "Save"}</button>
      </form>
    </Block>
  );
}

function Billing({ account }: { account: SocialAccount | undefined }) {
  const [busy, setBusy] = useState(false), [error, setError] = useState<string | null>(null);
  const plan = account?.plan ? SOCIAL_PLANS[account.plan] : null;
  const portal = async () => { setBusy(true); setError(null); try { await openSocialBillingPortal(); } catch (err) { setError(apiErrorMessage(err, "Billing could not be opened. Try again.")); setBusy(false); } };
  return (
    <Block title="Plan and billing" testId="social-settings-billing">
      {error && <Note tone="error" testId="note-social-billing-error">{error}</Note>}
      {!account ? <p className="text-mkt-muted">Loading…</p> : plan && account.hasLiveSubscription ? (
        <>
          <p data-testid="text-social-current-plan"><strong>{plan.name}</strong>, {socialPriceLabel(plan.key)} a month.</p>
          {account.access.paused && <Note tone="error" testId="note-social-paused">Your last payment did not go through, so posting is paused. Update your card and it turns back on by itself.</Note>}
          {account.trialEndsAt && <p className="text-mkt-ink-soft" data-testid="text-social-trial-end">Your free trial ends on {day(account.trialEndsAt)}. Your card is charged {socialPriceLabel(plan.key)} that day unless you cancel first.</p>}
          {!account.trialEndsAt && account.currentPeriodEnd && <p className="text-mkt-ink-soft">{account.cancelAtPeriodEnd ? `Your plan is cancelled and stays on until ${day(account.currentPeriodEnd)}.` : `Next payment on ${day(account.currentPeriodEnd)}.`}</p>}
          <ul className="space-y-1 text-mkt-ink-soft" data-testid="list-social-usage">
            <li>Brands: {account.access.brands.used} of {limitLabel(account.access.brands.limit)}</li>
            <li>Connected accounts: {account.access.accounts.used} of {limitLabel(account.access.accounts.limit)}</li>
          </ul>
          <div className="flex flex-wrap gap-3">
            <Link href="/plans" className={BTN_OUTLINE} data-testid="link-social-change-plan">Change plan</Link>
            <button type="button" className={BTN_OUTLINE} onClick={portal} disabled={busy} data-testid="button-social-billing-portal">{busy ? "Opening…" : "Card, invoices and cancelling"}</button>
          </div>
        </>
      ) : plan && account.access.active && account.access.via === "social" ? (
        <>
          <p data-testid="text-social-comp-plan"><strong>{plan.name}</strong> plan, added to your account by ConstructHUB. There is no card on file and nothing is charged.</p>
          <ul className="space-y-1 text-mkt-ink-soft" data-testid="list-social-usage">
            <li>Brands: {account.access.brands.used} of {limitLabel(account.access.brands.limit)}</li>
            <li>Connected accounts: {account.access.accounts.used} of {limitLabel(account.access.accounts.limit)}</li>
          </ul>
        </>
      ) : account.access.active && account.access.via !== "social" ? (
        <p className="text-mkt-ink-soft" data-testid="text-social-via-platform">
          {account.access.via === "admin" ? "This is an administrator account. It has everything, with no plan." : <>Social publishing comes with your ConstructHUB plan. Manage that plan on <a className={TEXT_LINK} href={mainSiteUrl("/settings?tab=billing")}>constructhub.us</a>.</>}
        </p>
      ) : (
        <>
          <p className="text-mkt-ink-soft">You do not have a plan right now.</p>
          <div className="flex flex-wrap gap-3">
            <Link href="/plans" className={BTN_PRIMARY} data-testid="link-social-pick-plan">Choose a plan</Link>
            {account.hasStripeSubscription && <button type="button" className={BTN_OUTLINE} onClick={portal} disabled={busy} data-testid="button-social-billing-portal">{busy ? "Opening…" : "Past invoices"}</button>}
          </div>
        </>
      )}
    </Block>
  );
}

/** The two emails about posts (server/notification-kinds.ts). The failed-post email links here to be switched off. */
const POST_EMAILS: { kind: string; label: string }[] = [
  { kind: "social.post_failed", label: "Email me when a post fails or needs a look" },
  { kind: "social.post_published", label: "Email me when a post is published" },
];
type Pref = { kind: string; inApp: boolean; email: boolean };

function Emails() {
  const { data, error } = useQuery<{ prefs: Pref[] }>({ queryKey: ["/api/notification-prefs"] });
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState<string | null>(null);
  async function set(pref: Pref, email: boolean) {
    setBusy(true); setFailed(null);
    try {
      await apiRequest("PUT", "/api/notification-prefs", { prefs: [{ kind: pref.kind, inApp: pref.inApp, email }] });
      await queryClient.invalidateQueries({ queryKey: ["/api/notification-prefs"] });
    } catch (err) { setFailed(apiErrorMessage(err, "That could not be saved. Try again.")); }
    finally { setBusy(false); }
  }
  return (
    <Block title="Emails" testId="social-settings-emails">
      {(failed || error) && <Note tone="error" testId="note-social-emails-error">{failed ?? apiErrorMessage(error, "Your email settings could not be loaded.")}</Note>}
      {!data ? !error && <p className="text-mkt-muted">Loading…</p> : POST_EMAILS.map(({ kind, label }) => {
        const pref = data.prefs.find((p) => p.kind === kind);
        return pref && (
          <label key={kind} className="flex items-center gap-3">
            <input type="checkbox" className="h-5 w-5 accent-mkt-orange" checked={pref.email} disabled={busy} onChange={(e) => set(pref, e.target.checked)} data-testid={`checkbox-social-email-${kind}`} />
            <span>{label}</span>
          </label>
        );
      })}
    </Block>
  );
}

export default function SocialSettingsPage({ user, account, onSignOut }: { user: Me; account: SocialAccount | undefined; onSignOut: () => void }) {
  useEffect(() => { document.title = `Settings — ${SOCIAL_PRODUCT_NAME}`; }, []);
  return (
    <SocialPage testId="social-settings" user={user} hasAccess={account?.access.active} onSignOut={onSignOut}>
      <Section className="max-w-3xl space-y-5 pt-12 pb-16">
        <h1 className="font-display text-[36px] font-semibold leading-tight sm:text-[44px]" data-testid="text-social-settings-title">Settings</h1>
        <Profile user={user} />
        <Billing account={account} />
        {account?.access.active && (
          <Block title="Brands" testId="social-settings-brands">
            <p className="text-mkt-ink-soft">Each brand has its own accounts, calendar, inbox and posts.</p>
            <Link href="/brands" className={BTN_OUTLINE} data-testid="link-social-brands">Manage brands</Link>
          </Block>
        )}
        {account?.access.active && <Emails />}
        {account?.access.features.team && (
          <Block title="Team and clients" testId="social-settings-team">
            <p className="text-mkt-ink-soft">Add team members, group brands into client workspaces, and choose which clients each person works on.</p>
            <Link href="/agency" className={BTN_OUTLINE} data-testid="link-social-team">Open team and clients</Link>
          </Block>
        )}
        {account?.access.features.api && (
          <Block title="API keys" testId="social-settings-api">
            <div className="g-surface app-surface text-foreground"><Suspense fallback={<p className="text-mkt-muted">Loading…</p>}><ApiKeysPanel docsHref={mainSiteUrl("/developers")} /></Suspense></div>
          </Block>
        )}
        {account?.access.features.api && (
          <Block title="Webhooks" testId="social-settings-webhooks">
            <p className="text-mkt-ink-soft">Have your own system told when a post is published, fails or is scheduled, or when an account needs reconnecting.</p>
            <div className="g-surface app-surface text-foreground" id="webhooks"><Suspense fallback={<p className="text-mkt-muted">Loading…</p>}><WebhooksPanel docsHref={mainSiteUrl("/developers#webhooks")} /></Suspense></div>
          </Block>
        )}
      </Section>
    </SocialPage>
  );
}
