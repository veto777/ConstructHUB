import { expect, test } from "@playwright/test";
import bcrypt from "bcryptjs";
import { q } from "./db";

/**
 * The social lane's session. The mocked suite (social-media.spec.ts) browses the app as the seeded dev
 * account (user 1) — the identity DEV_AUTH_BYPASS_USER1 would give a lane server that has it. This lane's
 * dev server deliberately runs without the bypass (social-product.spec.ts signs real users up on the
 * social host), so the suite signs in for real instead: user 1 gets a known password, a verified email
 * and an Agency social plan (the constructhub_dev_a4 lane DB only — real API calls in the suite need the
 * socialPublishing module), logs in once, and the cookie is shared through the storage state below.
 */
const EMAIL = "dev@constructhub.local";
const PASSWORD = "social-lane-signin-1!";
export const SOCIAL_USER1_STATE = "test-results/social-user1-storage-state.json";

test("sign in as the lane's dev account", async ({ request }) => {
  await q(`UPDATE users SET email_verified = true, password_hash = $1 WHERE id = 1`, [bcrypt.hashSync(PASSWORD, 10)]);
  await q(
    `INSERT INTO social_subscriptions (user_id, plan, status, current_period_end)
     VALUES (1, 'agency', 'active', now() + interval '30 days')
     ON CONFLICT (user_id) DO UPDATE SET plan = 'agency', status = 'active', current_period_end = EXCLUDED.current_period_end`,
  );
  const res = await request.post("/api/auth/login", { data: { email: EMAIL, password: PASSWORD } });
  expect(res.ok(), `lane dev-account sign-in: ${res.status()}`).toBe(true);
  await request.storageState({ path: SOCIAL_USER1_STATE });
});
