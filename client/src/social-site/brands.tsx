/** Brands on ConstructHUB Social's host (social.<domain>/brands): the account's brands, and adding one while the plan has room. */
import { useEffect, useState } from "react";
import { Link } from "wouter";
import { SOCIAL_PLANS, SOCIAL_PRODUCT_NAME, nextSocialPlanFor, socialCountLabel } from "@shared/social-plans";
import { BTN_OUTLINE, CARD, Note, Section, SocialPage, TEXT_LINK, type SocialNavUser } from "./chrome";
import { limitLabel, type SocialAccount } from "./use-social-account";
import { BrandForm, useBrands } from "./welcome";

export default function SocialBrandsPage({ user, account, onSignOut }: { user: SocialNavUser; account: SocialAccount | undefined; onSignOut: () => void }) {
  const brands = useBrands();
  const [added, setAdded] = useState<string | null>(null);
  useEffect(() => { document.title = `Brands — ${SOCIAL_PRODUCT_NAME}`; }, []);
  const limit = account?.access.brands.limit ?? 0;
  const used = brands.data?.length ?? account?.access.brands.used ?? 0;
  const room = limit === -1 || used < limit;
  const next = account?.plan ? nextSocialPlanFor(account.plan, "brands") : null;
  return (
    <SocialPage testId="social-brands" user={user} hasAccess={account?.access.active} onSignOut={onSignOut}>
      <Section className="max-w-3xl space-y-5 pt-12 pb-16">
        <h1 className="font-display text-[36px] font-semibold leading-tight sm:text-[44px]" data-testid="text-social-brands-title">Brands</h1>
        <p className="text-[17px] text-mkt-ink-soft" data-testid="text-social-brands-usage">{used} of {limitLabel(limit)} {limit === 1 ? "brand" : "brands"} in use.</p>
        {added && <Note tone="ok" testId="note-social-brand-added">{added} is created. Connect its accounts next.</Note>}
        <ul className="space-y-3" data-testid="list-social-brands">
          {(brands.data ?? []).map((b) => (
            <li key={b.id} className={`${CARD} flex flex-wrap items-center justify-between gap-3 p-5`} data-testid={`social-brand-${b.id}`}>
              <div className="min-w-0">
                <p className="text-[17px] font-bold">{b.businessName}</p>
                {(b.website || b.categories?.[0]) && <p className="truncate text-[14px] text-mkt-muted">{[b.categories?.[0], b.website].filter(Boolean).join(" · ")}</p>}
              </div>
              <div className="flex flex-wrap gap-2">
                <Link href={`/social-media/accounts?business=${b.id}`} className={`${BTN_OUTLINE} h-10 px-4`} data-testid={`link-brand-accounts-${b.id}`}>Accounts</Link>
                <Link href={`/social-media?business=${b.id}`} className={`${BTN_OUTLINE} h-10 px-4`} data-testid={`link-brand-open-${b.id}`}>Open</Link>
              </div>
            </li>
          ))}
          {brands.isLoading && <li className="text-mkt-muted">Loading…</li>}
          {brands.isError && <li><Note tone="error">Your brands could not be loaded. Reload the page.</Note></li>}
        </ul>
        <section className={`${CARD} p-6`} data-testid="social-brand-add">
          <h2 className="text-[20px] font-bold">Add a brand</h2>
          <div className="mt-4">
            {room
              ? <BrandForm submitLabel="Add brand" onCreated={(b) => setAdded(b.businessName)} />
              : <p className="text-[15px] text-mkt-ink-soft" data-testid="text-social-brands-full">
                  Your {account?.planName ?? ""} plan covers {socialCountLabel(limit, "brand").toLowerCase()}.
                  {next ? <> To add another, <Link href="/plans" className={TEXT_LINK}>move to {SOCIAL_PLANS[next].name}</Link> ({socialCountLabel(SOCIAL_PLANS[next].limits.brands, "brand").toLowerCase()}).</> : null}
                </p>}
          </div>
        </section>
      </Section>
    </SocialPage>
  );
}
