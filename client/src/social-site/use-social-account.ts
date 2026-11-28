/** The signed-in account's ConstructHUB Social subscription and what it may use (GET /api/social/billing/subscription). */
import { useQuery } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import type { SocialPlanKey } from "@shared/social-plans";

export type SocialAccount = {
  plan: SocialPlanKey | null;
  planName: string | null;
  status: string;
  monthlyCents: number | null;
  currentPeriodEnd: string | null;
  trialEndsAt: string | null;
  cancelAtPeriodEnd: boolean;
  hasLiveSubscription: boolean;
  hasStripeSubscription: boolean;
  trialAvailable: boolean;
  access: {
    active: boolean;
    via: "admin" | "platform" | "social" | null;
    paused: boolean;
    brands: { used: number; limit: number };
    accounts: { used: number; limit: number };
    features: { writing: boolean; team: boolean; api: boolean; queue?: boolean; bulk?: boolean };
  };
  /** Agency workspaces this account has a seat in (server/social/team.ts), and the one open in this session. */
  team?: {
    seats: { owner: number; name: string; role: string }[];
    acting: { owner: number; name: string; role: string; brands: number; features: { writing: boolean; queue: boolean } } | null;
  };
};

export const SOCIAL_ACCOUNT_KEY = ["/api/social/billing/subscription"] as const;

export function useSocialAccount(enabled = true) {
  return useQuery<SocialAccount>({
    queryKey: SOCIAL_ACCOUNT_KEY,
    queryFn: async () => (await apiRequest("GET", "/api/social/billing/subscription")).json(),
    enabled,
    staleTime: 30_000,
  });
}

export const refreshSocialAccount = () => queryClient.invalidateQueries({ queryKey: SOCIAL_ACCOUNT_KEY });

/** Start Stripe Checkout for a plan and send the browser there. Throws with the server's sentence when it is refused. */
export async function startSocialCheckout(plan: SocialPlanKey): Promise<void> {
  const { url } = await (await apiRequest("POST", "/api/social/billing/checkout", { plan })).json();
  if (typeof url !== "string" || !url) throw new Error("Checkout could not be opened. Try again.");
  window.location.assign(url);
}

/** Stripe's customer portal: card, invoices, cancel. */
export async function openSocialBillingPortal(): Promise<void> {
  const { url } = await (await apiRequest("POST", "/api/social/billing/portal")).json();
  if (typeof url !== "string" || !url) throw new Error("Billing could not be opened. Try again.");
  window.location.assign(url);
}

/** "-1" is unlimited (shared/plans.ts). */
export const limitLabel = (n: number) => (n === -1 ? "unlimited" : n.toLocaleString("en-US"));
