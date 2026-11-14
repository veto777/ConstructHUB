/**
 * The two daily budgets every piece of writing help in Social Media counts against — auto mode's drafts and the
 * composer's writing help alike: the business's own daily budget (Auto mode → "Daily writing help", 0–20, default 3)
 * and the account's (SOCIAL_AI_OWNER_DAILY_BUDGET, default 20; a platform admin's account is never refused).
 * One generation = one unit of each, taken before the model is called. A business-less (account-wide) connection
 * has only the one budget, as before.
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

/** Take one generation from both budgets. "business" / "account" names the one that is used up (nothing is called then). */
export async function takeSocialAiBudget(userId: number, businessId: number | null, businessDaily: number): Promise<"ok" | "business" | "account"> {
  if (businessId !== null && !(await budgetDeps.takeBudget(businessBudgetKey(userId, businessId), businessDaily, 1, DAY_MS))) return "business";
  const ok = businessId === null
    ? await budgetDeps.takeBudget(accountBudgetKey(userId), businessDaily, 1, DAY_MS)
    : await budgetDeps.takeAccountBudget(userId, accountBudgetKey(userId), ownerDailyBudget(), 1, DAY_MS);
  return ok ? "ok" : "account";
}
