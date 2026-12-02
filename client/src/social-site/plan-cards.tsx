/**
 * The three ConstructHUB Social plans as cards, and the comparison table under them. Every number comes from
 * shared/social-plans.ts — nothing here types a price or a limit.
 */
import type { ReactNode } from "react";
import {
  SOCIAL_COMPARISON, SOCIAL_PLANS, SOCIAL_PLAN_KEYS, SOCIAL_TRIAL_DAYS, socialPlanBullets, socialPriceLabel, type SocialPlanKey,
} from "@shared/social-plans";
import { Check } from "lucide-react";
import { BTN_OUTLINE, BTN_PRIMARY, CARD, YesNo } from "./chrome";

/** "Free for 14 days, then $19 a month." — or just the price when the trial is off or already used. */
export const trialLine = (plan: SocialPlanKey, trial = SOCIAL_TRIAL_DAYS > 0): string =>
  trial ? `Free for ${SOCIAL_TRIAL_DAYS} days, then ${socialPriceLabel(plan)} a month.` : `${socialPriceLabel(plan)} a month.`;

export function PlanCards({ action, current }: {
  /** The button under each plan. */
  action: (plan: SocialPlanKey) => ReactNode;
  /** The plan the account is on, marked on its card. */
  current?: SocialPlanKey | null;
}) {
  return (
    <div className="grid gap-5 md:grid-cols-3" data-testid="social-plan-cards">
      {SOCIAL_PLAN_KEYS.map((key) => {
        const plan = SOCIAL_PLANS[key];
        return (
          <article key={key} className={`${CARD} flex flex-col p-6 ${plan.highlighted ? "border-2 border-mkt-orange" : ""}`} data-testid={`social-plan-${key}`}>
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-display text-[26px] font-semibold leading-tight">{plan.name}</h3>
              {current === key
                ? <span className="rounded-full bg-mkt-paper-2 px-2.5 py-1 text-[12px] font-semibold text-mkt-ink-soft" data-testid={`badge-current-${key}`}>Your plan</span>
                : plan.highlighted && <span className="rounded-full bg-mkt-orange px-2.5 py-1 text-[12px] font-semibold text-white">Most chosen</span>}
            </div>
            <p className="mt-1 text-[15px] text-mkt-ink-soft">{plan.tagline}</p>
            <p className="mt-5 flex items-baseline gap-1.5">
              <span className="font-display text-[44px] font-semibold leading-none" data-testid={`price-${key}`}>{socialPriceLabel(key)}</span>
              <span className="text-[15px] text-mkt-muted">a month</span>
            </p>
            <ul className="mt-5 flex-1 space-y-2.5 text-[15px]">
              {socialPlanBullets(key).map((line) => (
                <li key={line} className="flex gap-2.5"><Check className="mt-0.5 h-4 w-4 shrink-0 text-mkt-orange-ink" aria-hidden="true" /><span>{line}</span></li>
              ))}
            </ul>
            <div className="mt-6">{action(key)}</div>
          </article>
        );
      })}
    </div>
  );
}

/** The button class for a plan's card: the highlighted plan gets the solid one. */
export const planButtonClass = (plan: SocialPlanKey) => `${SOCIAL_PLANS[plan].highlighted ? BTN_PRIMARY : BTN_OUTLINE} w-full`;

export function ComparisonTable() {
  return (
    <div className={`${CARD} relative overflow-x-auto`} data-testid="social-comparison">
      <table className="w-full min-w-[640px] border-collapse text-left text-[15px]">
        <caption className="sr-only">What each plan includes</caption>
        <thead>
          <tr className="border-b border-mkt-rule">
            <th scope="col" className="px-5 py-4 font-semibold text-mkt-muted">What you get</th>
            {SOCIAL_PLAN_KEYS.map((k) => (
              <th key={k} scope="col" className="px-5 py-4">
                <span className="block font-display text-[20px] font-semibold">{SOCIAL_PLANS[k].name}</span>
                <span className="block text-[14px] font-normal text-mkt-muted">{socialPriceLabel(k)} a month</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {SOCIAL_COMPARISON.map((row) => (
            <tr key={row.label} className="border-b border-mkt-rule-soft last:border-0">
              <th scope="row" className="px-5 py-3.5 font-medium">{row.label}</th>
              {SOCIAL_PLAN_KEYS.map((k) => {
                const v = row.values[k];
                return <td key={k} className="px-5 py-3.5">{typeof v === "boolean" ? <YesNo on={v} /> : v}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The FAQ as <details>, inside section#faq so the build's prerender can read it. */
export function Faq({ items }: { items: readonly { q: string; a: string }[] }) {
  return (
    <div className="divide-y divide-mkt-rule border-y border-mkt-rule" data-testid="social-faq">
      {items.map((f) => (
        <details key={f.q} className="group py-4">
          <summary className="cursor-pointer list-none text-[17px] font-semibold marker:hidden [&::-webkit-details-marker]:hidden">
            <span className="flex items-start justify-between gap-4"><span>{f.q}</span><span aria-hidden="true" className="text-mkt-orange-ink transition-transform group-open:rotate-45">+</span></span>
          </summary>
          <p className="mt-2 max-w-3xl text-[15px] leading-relaxed text-mkt-ink-soft">{f.a}</p>
        </details>
      ))}
    </div>
  );
}
