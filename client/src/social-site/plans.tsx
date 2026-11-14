/**
 * The plan picker (social.<domain>/plans): what a signed-in account without ConstructHUB Social sees instead of
 * the app, and where a subscriber changes plan. Picking a plan with no subscription opens Stripe Checkout (with
 * the free trial when the account never had one); with one, it changes the plan in place.
 */
import { useEffect, useState } from "react";
import { useLocation, useSearch } from "wouter";
import { apiRequest, apiErrorMessage } from "@/lib/queryClient";
import { SOCIAL_PLANS, SOCIAL_PRODUCT_NAME, SOCIAL_TRIAL_DAYS, socialPriceLabel, type SocialPlanKey } from "@shared/social-plans";
import { confirmAction } from "@/components/confirm-dialog";
import { Note, Section, SocialPage, type SocialNavUser } from "./chrome";
import { ComparisonTable, PlanCards, planButtonClass } from "./plan-cards";
import { openSocialBillingPortal, refreshSocialAccount, startSocialCheckout, type SocialAccount } from "./use-social-account";
import { rememberPlan, rememberedPlan } from "./auth";

export default function SocialPlansPage({ user, account, onSignOut }: { user: SocialNavUser; account: SocialAccount | undefined; onSignOut: () => void }) {
  const search = useSearch();
  const [, navigate] = useLocation();
  const [busy, setBusy] = useState<SocialPlanKey | "portal" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(new URLSearchParams(search).get("checkout") === "canceled" ? "Checkout was closed before it finished. Nothing was charged." : null);
  const wanted = rememberedPlan();

  useEffect(() => { document.title = `Choose a plan — ${SOCIAL_PRODUCT_NAME}`; }, []);

  const live = account?.hasLiveSubscription === true;
  const trial = !live && account?.trialAvailable === true && SOCIAL_TRIAL_DAYS > 0;

  async function run(plan: SocialPlanKey, change: boolean) {
    if (busy) return;
    setError(null); setNotice(null);
    setBusy(plan);
    try {
      if (change) {
        await apiRequest("POST", "/api/social/billing/change", { plan });
        await refreshSocialAccount();
        setNotice(`You are on ${SOCIAL_PLANS[plan].name} now.`);
      } else {
        rememberPlan(null);
        await startSocialCheckout(plan);
      }
    } catch (err) {
      setError(apiErrorMessage(err, "That did not work. Try again."));
    } finally {
      setBusy(null);
    }
  }
  function choose(plan: SocialPlanKey) {
    if (!live) return void run(plan, false);
    confirmAction({
      id: "social-change-plan",
      title: `Change to ${SOCIAL_PLANS[plan].name}?`,
      description: `Your plan changes now to ${SOCIAL_PLANS[plan].name} at ${socialPriceLabel(plan)} a month. The difference for the rest of this period is charged or credited to your card.`,
      confirmLabel: "Change plan",
      destructive: false,
      onConfirm: () => void run(plan, true),
    });
  }

  const heading = live ? "Change your plan" : account?.access.paused ? "Your payment did not go through" : "Choose a plan";
  return (
    <SocialPage testId="social-plans" user={user} hasAccess={account?.access.active} onSignOut={onSignOut}>
      <Section className="pt-12 pb-8">
        <h1 className="font-display text-[36px] font-semibold leading-tight sm:text-[44px]" data-testid="text-social-plans-title">{heading}</h1>
        <p className="mt-3 max-w-2xl text-[17px] leading-relaxed text-mkt-ink-soft">
          {live ? "Pick the plan you want. The change takes effect right away."
            : account?.access.paused ? "Your plan is paused until the payment goes through. Update your card and it turns back on by itself."
            : trial ? `Pick a plan and enter a card. You are not charged for ${SOCIAL_TRIAL_DAYS} days, and you can cancel before then in Settings.`
            : "Pick a plan and enter a card. You can change or cancel it any time in Settings."}
        </p>
        <div className="mt-5 space-y-3">
          {error && <Note tone="error" testId="note-social-plans-error">{error}</Note>}
          {notice && <Note tone="ok" testId="note-social-plans-notice">{notice}</Note>}
          {account?.access.active && account.access.via === "platform" && !live && (
            <Note testId="note-social-plans-platform">Your ConstructHUB plan already includes social publishing, so you do not need one of these. <button type="button" className="font-semibold underline" onClick={() => navigate("/social-media")}>Open the app</button></Note>
          )}
          {account?.access.paused && (
            <button type="button" className={planButtonClass("pro").replace("w-full", "")} disabled={busy !== null}
              onClick={async () => { setBusy("portal"); setError(null); try { await openSocialBillingPortal(); } catch (err) { setError(apiErrorMessage(err)); setBusy(null); } }}
              data-testid="button-social-update-card">{busy === "portal" ? "Opening…" : "Update your card"}</button>
          )}
        </div>
      </Section>
      <Section className="pb-12">
        <PlanCards current={live ? account?.plan : null} action={(plan) => {
          const isCurrent = live && account?.plan === plan;
          return (
            <button type="button" className={planButtonClass(plan)} disabled={busy !== null || isCurrent || account?.access.paused === true}
              onClick={() => choose(plan)} data-testid={`button-social-choose-${plan}`} data-wanted={wanted === plan ? "true" : undefined}>
              {busy === plan ? "One moment…" : isCurrent ? "Your plan" : live ? `Change to ${SOCIAL_PLANS[plan].name}` : trial ? "Start free trial" : `Choose ${SOCIAL_PLANS[plan].name}`}
            </button>
          );
        }} />
        {!live && wanted && <p className="mt-4 text-[15px] text-mkt-ink-soft" data-testid="text-social-wanted-plan">You picked {SOCIAL_PLANS[wanted as SocialPlanKey].name} earlier. You can choose any plan here.</p>}
      </Section>
      <Section className="pb-16">
        <h2 className="font-display text-[28px] font-semibold leading-tight">Compare the plans</h2>
        <div className="mt-6"><ComparisonTable /></div>
      </Section>
    </SocialPage>
  );
}
