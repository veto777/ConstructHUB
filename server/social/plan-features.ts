/**
 * What a ConstructHUB Social plan sells beyond publishing, enforced on the server: the posting schedule and queue
 * and posting to many brands at once are Pro and Agency (shared/social-plans.ts `features`). Only an account whose
 * social publishing comes from its social plan alone is held to that plan: a platform plan, the à la carte item and
 * a platform admin have everything, as before.
 */
import { getEntitlements } from "../entitlements";
import { PLANS } from "@shared/plans";
import { SOCIAL_PLANS, socialPlanForFeature, type SocialPlanFeatures, type SocialPlanKey } from "@shared/social-plans";
import { SocialError } from "./client";

const FEATURE_WORDS: Partial<Record<keyof SocialPlanFeatures, string>> = {
  queue: "The posting schedule and queue come",
  bulk: "Posting to many brands at once comes",
};

type Ent = Awaited<ReturnType<typeof getEntitlements>>;
/** The social plan the account is held to, or null when its publishing comes from somewhere with no such limits. */
export function socialOnlyPlan(ent: Pick<Ent, "isPlatformAdmin" | "plan" | "alacarte" | "social">): SocialPlanKey | null {
  if (ent.isPlatformAdmin) return null;
  if (ent.plan && PLANS[ent.plan].modules.socialPublishing) return null;
  if (ent.alacarte?.active?.some((h) => h.key === "social")) return null;
  return ent.social?.plan ?? null;
}

/** Why the plan does not include `feature`, in the customer's words, or null when it does. Pure. */
export function socialFeatureRefusal(plan: SocialPlanKey | null, feature: keyof SocialPlanFeatures): string | null {
  if (!plan || SOCIAL_PLANS[plan].features[feature]) return null;
  const needed = SOCIAL_PLANS[socialPlanForFeature(feature)].name;
  return `${FEATURE_WORDS[feature] ?? "This comes"} with the ${needed} plan. You are on ${SOCIAL_PLANS[plan].name}. Change your plan in Settings.`;
}

export const planFeatureDeps = { entitlements: getEntitlements as (userId: number) => Promise<Pick<Ent, "isPlatformAdmin" | "plan" | "alacarte" | "social">> };

/** Throws the refusal (403) when the account's social plan does not include `feature`. */
export async function requireSocialFeature(userId: number, feature: keyof SocialPlanFeatures): Promise<void> {
  const refusal = socialFeatureRefusal(socialOnlyPlan(await planFeatureDeps.entitlements(userId)), feature);
  if (refusal) throw new SocialError(refusal, 403);
}

/**
 * Which product a notification about this account's posts speaks for: "social" when its social publishing comes
 * only from a ConstructHUB Social plan (it bought and signs in on the social host), otherwise undefined — the
 * main site, as before. Never throws: a notification is not lost over a failed lookup.
 */
export async function socialNotificationSite(userId: number): Promise<"social" | undefined> {
  try { return socialOnlyPlan(await planFeatureDeps.entitlements(userId)) ? "social" : undefined; }
  catch { return undefined; }
}
