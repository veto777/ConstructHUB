import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { pool } from "./db";
import { ensureAccountEventsSchema, notifyUser, notificationEmail, logActivity, channelsFor, registerAccountEventRoutes, KIND_DEFAULTS } from "./account-events";
import { SOCIAL_PRODUCT_NAME } from "@shared/social-plans";
import { socialNotificationSite, planFeatureDeps } from "./social/plan-features";
let userId: number;
beforeAll(async () => {
  const target = new URL(process.env.DATABASE_URL!);
  if (!["127.0.0.1", "localhost"].includes(target.hostname) || !/^\/constructhub_dev(?:_[a-z0-9]+)?$/.test(target.pathname)) throw new Error("requires a local development DB");
  await ensureAccountEventsSchema();
  ({ rows: [{ id: userId }] } = await pool.query("INSERT INTO users(email) VALUES('acct-events-'||gen_random_uuid()::text||'@example.invalid') RETURNING id"));
});
afterAll(async () => { await pool.query("DELETE FROM users WHERE id=$1", [userId]); await pool.end(); });
describe("account events", () => {
  it("security kinds always email; ordinary kinds follow preferences", async () => {
    await pool.query("INSERT INTO user_notification_prefs(user_id,kind,in_app,email) VALUES($1,'google.connected',false,false),($1,'gbp.new_review',false,false)", [userId]);
    expect(await channelsFor(userId, "google.connected")).toEqual({ inApp: false, email: true });
    expect(await channelsFor(userId, "gbp.new_review")).toEqual({ inApp: false, email: false });
    await notifyUser(userId, "gbp.new_review", { title: "muted" });
    await notifyUser(userId, "gbp.profile_change", { title: "Profile changed", severity: "warning" });
    const { rows } = await pool.query("SELECT kind,title FROM user_notifications WHERE user_id=$1", [userId]);
    expect(rows).toEqual([{ kind: "gbp.profile_change", title: "Profile changed" }]);
  });
  it("records who, what and from where", async () => {
    await logActivity({ ip: "10.0.0.1", headers: { "cf-connecting-ip": "203.0.113.9", "user-agent": "UA" } }, userId, "google.connected", { email: "a@example.invalid" });
    const { rows: [a] } = await pool.query("SELECT kind,detail,ip,user_agent FROM account_activity WHERE user_id=$1", [userId]);
    expect(a).toMatchObject({ kind: "google.connected", detail: { email: "a@example.invalid" }, ip: "203.0.113.9", user_agent: "UA" });
  });
  it("lists and persists every registered kind, including content and Site Scan delivery", async () => {
    const handlers = new Map<string, any>();
    const app: any = {};
    for (const method of ['get', 'post', 'put']) {
      app[method] = (path: string, handler: any) => handlers.set(`${method} ${path}`, handler);
    }
    registerAccountEventRoutes(app, req => req.user);
    const req: any = { user: { id: userId } };
    const response = () => ({ json: vi.fn(), status: vi.fn().mockReturnThis() });
    const listed = response();
    await handlers.get('get /api/notification-prefs')(req, listed);
    expect(listed.json.mock.calls[0][0].prefs.map((p: any) => p.kind).sort()).toEqual(Object.keys(KIND_DEFAULTS).sort());
    for (const kind of ['gbp.post_failed', 'sitescan.completed', 'sitescan.regressed'] as const) {
      expect(listed.json.mock.calls[0][0].prefs).toContainEqual(expect.objectContaining({ kind, inApp: true, email: false }));
      const saved = response();
      await handlers.get('put /api/notification-prefs')({ ...req, body: { prefs: [{ kind, inApp: false, email: false }] } }, saved);
      expect(saved.json).toHaveBeenCalledWith({ ok: true });
      await notifyUser(userId, kind, { title: 'Muted fixture' });
      expect((await pool.query('SELECT id FROM user_notifications WHERE user_id=$1 AND kind=$2', [userId, kind])).rowCount).toBe(0);
      await handlers.get('put /api/notification-prefs')({ ...req, body: { prefs: [{ kind, inApp: true, email: false }] } }, response());
      await notifyUser(userId, kind, { title: 'Enabled fixture' });
      expect((await pool.query('SELECT id FROM user_notifications WHERE user_id=$1 AND kind=$2', [userId, kind])).rowCount).toBe(1);
    }
    const invalid = response();
    await handlers.get('put /api/notification-prefs')({ ...req, body: { prefs: [{ kind: 'unknown', inApp: true, email: false }] } }, invalid);
    expect(invalid.status).toHaveBeenCalledWith(400);
  });
  it("a failed-post email for a ConstructHUB Social account carries the product's name and links to the social host", () => {
    const saved = { app: process.env.APP_URL, social: process.env.SOCIAL_URL };
    process.env.APP_URL = "https://main.example.test"; process.env.SOCIAL_URL = "https://social.example.test/";
    try {
      const msg = { title: "Social post needs attention", body: "It was rejected", link: "/social-media/posts?business=7" };
      const social = notificationEmail(msg, "social");
      expect(social.subject).toBe(`${SOCIAL_PRODUCT_NAME}: Social post needs attention`);
      expect(social.text).toContain("Open your posts: https://social.example.test/social-media/posts?business=7");
      expect(social.text).toContain("Turn these emails on or off: https://social.example.test/settings");
      expect(social.html).toContain('href="https://social.example.test/social-media/posts?business=7"');
      expect(social.html).toContain('href="https://social.example.test/settings"');
      expect(social.text + social.html).not.toContain("main.example.test");
      expect(social.html).not.toContain("Review in ConstructHUB");
      // Everyone else: the email is what it was.
      const main = notificationEmail(msg);
      expect(main.subject).toBe("ConstructHUB: Social post needs attention");
      expect(main.text).toBe("Social post needs attention\n\nIt was rejected\n\nManage notifications: https://main.example.test/settings?tab=notifications");
      expect(main.html).toBe('<div style="font-family:system-ui,sans-serif;max-width:560px"><h2 style="font-size:18px">Social post needs attention</h2><p>It was rejected</p><p style="color:#6b7280;font-size:12px">Manage notifications: <a href="https://main.example.test/settings?tab=notifications">https://main.example.test/settings</a></p></div>');
      const withAction = notificationEmail({ title: "T", actionUrl: "/x", actionLabel: "Go" });
      expect(withAction.text).toContain("Go: https://main.example.test/x");
      expect(withAction.html).toContain('<a href="https://main.example.test/x"');
    } finally {
      for (const [k, v] of [["APP_URL", saved.app], ["SOCIAL_URL", saved.social]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
  it("only an account whose publishing comes from a social plan alone gets the social email", async () => {
    const real = planFeatureDeps.entitlements;
    const as = (ent: any) => { planFeatureDeps.entitlements = async () => ent; return socialNotificationSite(1); };
    try {
      expect(await as({ isPlatformAdmin: false, plan: null, alacarte: { active: [] }, social: { plan: "starter" } })).toBe("social");
      expect(await as({ isPlatformAdmin: false, plan: "pro", alacarte: { active: [] }, social: { plan: "starter" } })).toBeUndefined();
      expect(await as({ isPlatformAdmin: false, plan: null, alacarte: { active: [{ key: "social" }] }, social: { plan: "starter" } })).toBeUndefined();
      expect(await as({ isPlatformAdmin: true, plan: null, alacarte: { active: [] }, social: { plan: "agency" } })).toBeUndefined();
      expect(await as({ isPlatformAdmin: false, plan: null, alacarte: { active: [] }, social: { plan: null } })).toBeUndefined();
      planFeatureDeps.entitlements = async () => { throw new Error("db down"); };
      expect(await socialNotificationSite(1)).toBeUndefined();
    } finally { planFeatureDeps.entitlements = real; }
  });

});
