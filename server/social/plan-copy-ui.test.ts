/**
 * Plan names and prices on shared screens: on ConstructHUB Social's host the composer's upgrade hint
 * (client/src/components/social-writer.tsx) and the plan-required card (client/src/components/plan-required.tsx,
 * shown on /agency) read the social price book (shared/social-plans.ts) and link to /plans. On the main site both
 * are what they were. Rendered to markup; no browser, no database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const site = vi.hoisted(() => ({ social: false, ent: undefined as any }));
vi.mock("@/lib/site", async (real) => ({ ...(await real<typeof import("@/lib/site")>()), isSocialSite: () => site.social }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: (o: any) => ({ data: String(o?.queryKey?.[0]) === "/api/entitlements" ? site.ent : undefined }),
  useQueries: () => [],
  useMutation: () => ({ isPending: false, mutate: vi.fn() }),
}));
vi.mock("@/lib/queryClient", () => ({ apiRequest: vi.fn(), apiErrorMessage: String, queryClient: { invalidateQueries: vi.fn() } }));
vi.mock("wouter", () => ({ Link: ({ href, children, ...rest }: any) => createElement("a", { href, ...rest }, children), useLocation: () => ["/", vi.fn()] }));
vi.mock("@/lib/app-shell", async (real) => ({ ...(await real<typeof import("@/lib/app-shell")>()), inNativeApp: () => false }));

import { WritingPlanHint } from "@/components/social-writer";
import { PlanRequired } from "@/components/plan-required";
import { PLANS, planForModule } from "@shared/plans";
import { SOCIAL_PLANS, socialPlanForFeature, socialPlanForModule, socialPriceLabel } from "@shared/social-plans";

const hint = () => renderToStaticMarkup(createElement(WritingPlanHint));
const card = (module: any) => renderToStaticMarkup(createElement(PlanRequired, { module }));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
beforeEach(() => { site.social = false; site.ent = undefined; });

describe("socialPlanForModule", () => {
  it("is the cheapest social plan that switches the module on, or null", () => {
    expect(socialPlanForModule("socialPublishing")).toBe("starter");
    expect(socialPlanForModule("autoPosts")).toBe(socialPlanForFeature("writing"));
    expect(socialPlanForModule("agencyWorkspace")).toBe(socialPlanForFeature("team"));
    expect(socialPlanForModule("permitAlerts")).toBeNull();
  });
});

describe("the composer's upgrade hint", () => {
  it("on the social host names the social plan with writing help and links to /plans", () => {
    site.social = true;
    const html = hint();
    expect(text(html)).toContain(`come with the ${SOCIAL_PLANS[socialPlanForFeature("writing")].name} plan and above`);
    expect(html).toContain('href="/plans"');
    expect(html).not.toContain('href="/pricing"');
  });
  it("on the main site is unchanged: the platform plan, /pricing", () => {
    const html = hint();
    expect(text(html)).toContain(`come with the ${PLANS[planForModule("autoPosts")].name} plan and above`);
    expect(html).toContain('href="/pricing"');
  });
});

describe("the plan-required card (as /agency shows it)", () => {
  it("on the social host shows the social plan's name and price and links to /plans", () => {
    site.social = true;
    const key = socialPlanForFeature("team");
    const html = card("agencyWorkspace"), said = text(html);
    expect(key).toBe("agency");
    expect(said).toContain(`Team members and client workspaces come with the ${SOCIAL_PLANS[key].name} plan.`);
    expect(said).toContain(`${SOCIAL_PLANS[key].name} plan: ${socialPriceLabel(key)} a month, unlimited brands and unlimited connected accounts.`);
    expect(said).toContain("$449 a month");
    expect(html).toContain('href="/plans"');
    expect(html).not.toContain('href="/pricing"');
    // Nothing from the platform price book.
    const platform = PLANS[planForModule("agencyWorkspace")];
    expect(said).not.toContain(`$${platform.monthlyCents / 100} `);
    expect(said).not.toMatch(/\d+ locations? included/);
    expect(said).not.toContain("Google");
  });
  it("on the social host a failed payment sends the customer to Settings, not to a plan", () => {
    site.social = true; site.ent = { paymentNeeded: true };
    const html = card("agencyWorkspace");
    expect(text(html)).toContain("Update your card in Settings");
    expect(html).toContain('href="/settings"');
    expect(html).not.toContain('href="/plans"');
  });
  it("on the social host a module no social plan sells falls back to the platform card", () => {
    site.social = true;
    expect(card("permitAlerts")).toContain('href="/pricing"');
  });
  it("on the main site is unchanged: the platform plan, its price and /pricing", () => {
    const platform = PLANS[planForModule("agencyWorkspace")];
    const html = card("agencyWorkspace"), said = text(html);
    expect(said).toContain(`Agency workspace is included with the ${platform.name} plan.`);
    expect(said).toContain(`${platform.name} plan: $${(platform.monthlyCents / 100).toLocaleString("en-US")} a month, ${platform.limits.locations} locations included.`);
    expect(html).toContain('href="/pricing"');
    expect(html).not.toContain('href="/plans"');
  });
});
