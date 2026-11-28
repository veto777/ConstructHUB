/**
 * The two daily budgets every piece of writing help in Social Media counts against — auto mode's drafts and the
 * composer's writing help alike: the business's own daily budget (Auto mode → "Daily writing help", 0–20, default 3)
 * and the account's (SOCIAL_AI_OWNER_DAILY_BUDGET, default 20; a platform admin's account is never refused).
 * One generation = one unit of each, taken before the model is called. A business-less (account-wide) connection
 * has only the one budget, as before.
 *
 * On a ConstructHUB Social plan (shared/social-plans.ts) the composer's "Write it for me" counts against its own
 * per-brand daily allowance from the plan instead (takeSocialComposerBudget) — auto mode keeps the shared budget,
 * and the account's owner budget stays the outer limit for both.
 */
import { takeBudget, takeAccountBudget } from "../growth-limits";

const DAY_MS = 86_400_000;
export const budgetDeps = { takeBudget, takeAccountBudget };

/** SOCIAL_AI_OWNER_DAILY_BUDGET when it is a whole number from 0 to 100000, else 20. */
export function ownerDailyBudget(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.SOCIAL_AI_OWNER_DAILY_BUDGET ?? 20);
  return Number.isInteger(n) && n >= 0 && n <= 100000 ? n : 20;
}
export const businessBudgetKey = (userId: number, businessId: number) => `social-ai-business:${userId}:${businessId}`;
export const accountBudgetKey = (userId: number) => `social-ai:${userId}`;
/** The composer's own allowance on a social plan is counted on its own keys, never on the shared business budget. */
export const composerBudgetKey = (userId: number, businessId: number) => `social-ai-composer:${userId}:${businessId}`;

export const composerAccountBudgetKey = (userId: number) => `social-ai-composer-account:${userId}`;
/** An account's daily total on a social plan: the per-brand number for each of its brands, never under the shared default. */
export const socialAccountDaily = (perBrand: number, brands: number, env: NodeJS.ProcessEnv = process.env) =>
  Math.max(ownerDailyBudget(env), perBrand * Math.max(1, Math.floor(brands) || 1));

/** Take one generation from both budgets. "business" / "account" names the one that is used up (nothing is called then). */
export async function takeSocialAiBudget(userId: number, businessId: number | null, businessDaily: number, accountDaily = ownerDailyBudget()): Promise<"ok" | "business" | "account"> {
  if (businessId !== null && !(await budgetDeps.takeBudget(businessBudgetKey(userId, businessId), businessDaily, 1, DAY_MS))) return "business";
  const ok = businessId === null
    ? await budgetDeps.takeBudget(accountBudgetKey(userId), businessDaily, 1, DAY_MS)
    : await budgetDeps.takeAccountBudget(userId, accountBudgetKey(userId), accountDaily, 1, DAY_MS);
  return ok ? "ok" : "account";
}

/**
 * The composer's allowance on a ConstructHUB Social plan: `planDaily` per brand a day (SOCIAL_WRITING_HELP_DAILY),
 * still under the account's owner budget as the outer limit. Same shape as takeSocialAiBudget so the caller's
 * "business" / "account" handling reads the same either way.
 */
export async function takeSocialComposerBudget(userId: number, businessId: number | null, planDaily: number, brands = 1): Promise<"ok" | "business" | "account"> {
  if (businessId !== null && !(await budgetDeps.takeBudget(composerBudgetKey(userId, businessId), planDaily, 1, DAY_MS))) return "business";
  // The account's outer limit is counted on the composer's own key and is never below what the page shows:
  // the plan's number for each brand the account has. (Before 2026-11-28 it was the shared 20 a day, so a Pro
  // account was refused at its 21st use while the page said 30 were left.)
  const ok = businessId === null
    ? await budgetDeps.takeBudget(composerBudgetKey(userId, 0), planDaily, 1, DAY_MS)
    : await budgetDeps.takeAccountBudget(userId, composerAccountBudgetKey(userId), socialAccountDaily(planDaily, brands), 1, DAY_MS);
  return ok ? "ok" : "account";
}
