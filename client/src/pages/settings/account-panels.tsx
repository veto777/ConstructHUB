import { useEffect, useRef } from "react";
import { useUrlParam } from "@/hooks/use-url-param";
import { WebhooksPanel } from "@/components/social-webhooks";
import { BillingPanel, BILLING_TABS, type BillingTab } from "./billing";
import { ApiKeysPanel, ApiUsagePanel } from "./api";
import { PlanBillingSection } from "./plan-billing";
import type { SettingsSectionProps } from "./types";

/**
 * The Workspace panels of the settings shell, wired to the section registry
 * (sections.tsx):
 *
 *   billing    Subscriptions / Invoices / Payment methods / Purchases tabs. The
 *              open tab is the shell's `?view=` (deep links ?tab=invoices…), or
 *              `?billing=` for the older /settings/billing links. The
 *              Subscriptions tab is the subscription statement followed by the
 *              plan cards (current plan, usage, add-ons) with their controls.
 *   api-keys   the key console (generate with step-up, rename, limit, revoke), then Webhooks — the account's
 *              endpoints for Social Media events (?tab=webhooks)
 *   api-usage  units and requests per day, by key
 */

const isBillingTab = (v: unknown): v is BillingTab => BILLING_TABS.some((t) => t.id === v);

export function BillingSection({ view, go }: SettingsSectionProps) {
  const [legacyParam] = useUrlParam("billing");
  const tab: BillingTab = isBillingTab(view) ? view : isBillingTab(legacyParam) ? legacyParam : "subscriptions";
  return (
    <BillingPanel
      tab={tab}
      onTabChange={(next) => go("billing", next === "subscriptions" ? null : next)}
      subscriptions={{ showActions: false }}
      subscriptionsExtra={<PlanBillingSection view={view} go={go} section="billing" user={undefined} />}
    />
  );
}

/** The key console, then Webhooks (components/social-webhooks.tsx): ?tab=webhooks opens the section scrolled to them. */
export function ApiKeysSection({ view }: SettingsSectionProps) {
  const webhooks = useRef<HTMLElement>(null);
  useEffect(() => { if (view === "webhooks") webhooks.current?.scrollIntoView({ block: "start" }); }, [view]);
  return (
    <div className="space-y-10">
      <ApiKeysPanel />
      <section ref={webhooks} id="webhooks" className="scroll-mt-24 space-y-4" data-testid="section-webhooks">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Webhooks</h2>
          <p className="text-sm text-muted-foreground">Have ConstructHUB call your server when a social post is published, fails or is scheduled, or when an account needs reconnecting.</p>
        </div>
        <WebhooksPanel />
      </section>
    </div>
  );
}

export function ApiUsageSection(_props: SettingsSectionProps) {
  return <ApiUsagePanel />;
}
