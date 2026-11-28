/** ConstructHUB Social's pricing page (social.<domain>/pricing): the three plans, the line-by-line comparison and the FAQ. */
import { Link } from "wouter";
import { SOCIAL_PRODUCT_NAME, SOCIAL_TRIAL_DAYS } from "@shared/social-plans";
import { SOCIAL_FAQ } from "@shared/social-site";
import { Section, SocialPage, type SocialNavUser } from "./chrome";
import { ComparisonTable, Faq, PlanCards, planButtonClass } from "./plan-cards";

export default function SocialPricingPage({ user, hasAccess, onSignOut }: { user?: SocialNavUser; hasAccess?: boolean; onSignOut?: () => void }) {
  return (
    <SocialPage testId="social-pricing" user={user} hasAccess={hasAccess} onSignOut={onSignOut}>
      <Section className="pt-14 pb-8 sm:pt-20">
        <h1 className="font-display text-[40px] font-semibold leading-[1.08] sm:text-[52px]" data-testid="text-social-pricing-title">{SOCIAL_PRODUCT_NAME} pricing</h1>
        <p className="mt-4 max-w-2xl text-[18px] leading-relaxed text-mkt-ink-soft">
          Three plans, billed monthly. Every plan posts to every supported network and has no limit on scheduled posts.
          {SOCIAL_TRIAL_DAYS > 0 ? ` A new account gets the first ${SOCIAL_TRIAL_DAYS} days free on any plan, and you can cancel before the trial ends without paying.` : " You can cancel any time."}
        </p>
      </Section>
      <Section className="pb-12">
        <PlanCards action={(plan) => (
          <Link href={user ? "/plans" : `/auth?mode=signup&plan=${plan}`} className={planButtonClass(plan)} data-testid={`link-social-plan-${plan}`}>
            {user ? "Choose this plan" : "Start free trial"}
          </Link>
        )} />
      </Section>
      <Section className="pb-14">
        <h2 className="font-display text-[30px] font-semibold leading-tight">Compare the plans</h2>
        <div className="mt-6"><ComparisonTable /></div>
      </Section>
      <section id="faq" className="mx-auto max-w-6xl px-4 pb-16 sm:px-6">
        <h2 className="font-display text-[30px] font-semibold leading-tight">Questions</h2>
        <div className="mt-6"><Faq items={SOCIAL_FAQ} /></div>
      </section>
    </SocialPage>
  );
}
