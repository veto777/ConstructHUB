/**
 * ConstructHUB Social for a team seat (./team.ts), over real HTTP routing against the local development database:
 * the production order of the pieces — the platform paywall, the agency middleware, the agency routes, the social
 * routes — with only the sign-in replaced (a header names the user; the session is a per-user object that the real
 * POST /api/agency/workspace writes). Nothing touches a provider or the network.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { pool } from "../db";
import { registerSocialRoutes } from "./routes";
import { registerSocialBillingRoutes } from "./billing";
import { registerAgencyAccess } from "../agency/middleware";
import { registerAgencyRoutes } from "../agency/routes";
import { ensureAgencySchema } from "../agency/schema";
import { registerApiKeyRoutes } from "../account/api-key-routes";
import { forgetPlatformAccess, platformAccessFor, platformAccessGate } from "../platform-access";
import { NATIVE_MARK, NativeClient } from "./native";
import { tenantFor } from "./outstand";
import { encryptKey } from "./client";
import { seatRule } from "./team";
vi.mock("../email", () => ({ sendWithFallback: vi.fn(async () => ({})) }));

describe("seatRule (pure): the closed list of what a team member may ask for", () => {
  it("names a role for the suite's brand routes and nothing for the owner's own", () => {
    expect(seatRule("GET", "/api/social")).toBe("read");
    expect(seatRule("GET", "/api/social/")).toBe("read");
    expect(seatRule("get", "/API/Social/Calendar/")).toBe("read");
    expect(seatRule("GET", "/api/social/logs")).toBe("read");
    expect(seatRule("POST", "/api/social/posts")).toBe("write");
    expect(seatRule("POST", "/api/social/posts/abc/action")).toBe("write");
    expect(seatRule("DELETE", "/api/social/posts/abc")).toBe("write");
    expect(seatRule("PUT", "/api/social/settings")).toBe("admin");
    expect(seatRule("PUT", "/api/social/queue")).toBe("admin");
    expect(seatRule("DELETE", "/api/social/native/posts/abc")).toBe("admin");
    expect(seatRule("GET", "/api/social/businesses")).toBe("brands");
    for (const [m, p] of [
      ["POST", "/disconnect"], ["POST", "/outstand/connect"], ["POST", "/outstand/refresh"], ["POST", "/native/connect"], ["POST", "/native/refresh"],
      ["POST", "/native/bluesky/login"], ["POST", "/native/bluesky/connect"], ["POST", "/native/mastodon/connect"],
      ["GET", "/native/pending/abc"], ["POST", "/native/pending/abc/finalize"], ["GET", "/outstand/pending/abc"], ["POST", "/outstand/pending/abc/finalize"],
      ["GET", "/native/callback"], ["GET", "/bluesky/callback"], ["GET", "/accounts"], ["GET", "/accounts/a1/targets"], ["POST", "/accounts/a1/pages"],
      ["DELETE", "/accounts/a1"], ["PUT", "/mapping"], ["GET", "/bulk"], ["POST", "/bulk"],
      ["GET", "/webhooks"], ["POST", "/webhooks"], ["PUT", "/webhooks/x"], ["DELETE", "/webhooks/x"], ["POST", "/webhooks/x/rotate"], ["POST", "/webhooks/x/test"], ["GET", "/webhooks/deliveries"],
      ["GET", "/youtube/status"], ["POST", "/youtube/disconnect"], ["POST", "/posts/abc/action/extra"], ["PATCH", "/posts"], ["GET", "/posts"], ["POST", "/settings"],
    ] as const) expect(seatRule(m, `/api/social${p}`), `${m} ${p}`).toBeNull();
    expect(seatRule("GET", "/api/socialx")).toBeNull();
    expect(seatRule("GET", "/api/locations")).toBeNull();
  });
  it("leaves the member's own billing and upload link to the member (never the owner's identity)", () => {
    for (const p of ["/billing/subscription", "/billing/checkout", "/billing/change", "/billing/portal"]) expect(seatRule("POST", `/api/social${p}`)).toBe("self");
    expect(seatRule("PUT", "/api/social/native/upload/abc")).toBe("self");
    expect(seatRule("GET", "/api/social/native/upload/abc")).toBeNull();
  });
});

describe.skipIf(!process.env.DATABASE_URL)("a team seat in the Social suite (development database)", () => {
  let server: Server, base = "";
  let owner = 0, manager = 0, admin = 0, viewer = 0, scoped = 0, outsider = 0;
  let clientA = 0, clientB = 0, brandA = 0, brandB = 0, brandFree = 0;
  const sessions = new Map<number, any>();
  const fbA = { accountId: "fb_team_a", platform: "facebook", pageId: "pg_team_a" }, fbB = { accountId: "fb_team_b", platform: "facebook", pageId: "pg_team_b" };
  const call = async (method: string, path: string, user: number, body?: unknown) => {
    const r = await fetch(`${base}${path}`, { method, headers: { "Content-Type": "application/json", "x-test-user": String(user) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, body: json };
  };
  const draft = (destinations: unknown[], text = "From the team") => ({ requestId: crypto.randomUUID(), text, destinations, mediaUrls: [], draft: true });
  const postsOf = async (business: number) => (await pool.query("SELECT * FROM social_posts WHERE business_id=$1 ORDER BY created_at,id", [business])).rows;
  const open = (user: number) => call("POST", "/api/agency/workspace", user, { owner });

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/constructhub_dev(?:_[a-z0-9]+)?$/.test(url.pathname)) throw new Error("local development database required");
    process.env.SOCIAL_ENCRYPTION_KEY = "ab".repeat(32);
    const { ensureGrowthSchema } = await import("../growth-schema");
    const { ensureGbpSchema } = await import("../gbp/schema");
    const { ensureSocialSchema } = await import("./schema");
    const { ensureAccountEventsSchema } = await import("../account-events");
    const { socialBillingSchemaReady } = await import("./subscription-store");
    await ensureGrowthSchema(); await ensureGbpSchema(); await ensureSocialSchema(); await ensureAccountEventsSchema(); await ensureAgencySchema(); await socialBillingSchemaReady();
    const ids: number[] = [];
    for (const key of ["owner", "manager", "admin", "viewer", "scoped", "outsider"]) ids.push((await pool.query("INSERT INTO users(email) VALUES($1) RETURNING id", [`social-team-${key}-${crypto.randomUUID()}@example.invalid`])).rows[0].id);
    [owner, manager, admin, viewer, scoped, outsider] = ids;
    // The owner is on ConstructHUB Social Agency and nothing else; nobody else has a plan of any kind.
    await pool.query("INSERT INTO social_subscriptions(user_id,plan,status) VALUES($1,'agency','active')", [owner]);
    await pool.query("INSERT INTO agency_workspaces(user_id,name) VALUES($1,'Team fixture')", [owner]);
    clientA = (await pool.query("INSERT INTO agency_clients(user_id,name) VALUES($1,'Client A') RETURNING id", [owner])).rows[0].id;
    clientB = (await pool.query("INSERT INTO agency_clients(user_id,name) VALUES($1,'Client B') RETURNING id", [owner])).rows[0].id;
    brandA = (await pool.query("INSERT INTO business_locations(user_id,business_name,agency_client_id) VALUES($1,'Brand A',$2) RETURNING id", [owner, clientA])).rows[0].id;
    brandB = (await pool.query("INSERT INTO business_locations(user_id,business_name,agency_client_id) VALUES($1,'Brand B',$2) RETURNING id", [owner, clientB])).rows[0].id;
    brandFree = (await pool.query("INSERT INTO business_locations(user_id,business_name) VALUES($1,'Brand without a client') RETURNING id", [owner])).rows[0].id;
    for (const [m, role, c] of [[manager, "manager", clientA], [admin, "admin", clientA], [viewer, "viewer", clientA], [scoped, "manager", clientB]] as const) {
      await pool.query("INSERT INTO agency_members(user_id,member_id,role,all_clients) VALUES($1,$2,$3,false)", [owner, m, role]);
      await pool.query("INSERT INTO agency_member_clients VALUES($1,$2,$3)", [owner, m, c]);
    }
    // One account-wide connection serving every brand (the hardest case: its account list is not per brand), each
    // brand mapped to its own Page.
    const tenant = tenantFor(owner, null);
    await pool.query("INSERT INTO social_connections(user_id,key_enc,accounts,business_id) VALUES($1,$2,$3,NULL)", [owner, encryptKey(NATIVE_MARK + tenant, owner),
      JSON.stringify([{ id: fbA.accountId, platform: "facebook", name: "Page A", pages: [{ id: fbA.pageId, name: "Page A" }] }, { id: fbB.accountId, platform: "facebook", name: "Page B", pages: [{ id: fbB.pageId, name: "Page B" }] }])]);
    const hash = new NativeClient(tenant).hash;
    for (const [b, d] of [[brandA, fbA], [brandB, fbB], [brandFree, fbB]] as const)
      await pool.query("INSERT INTO social_business_config(user_id,business_id,destinations,connection_hash) VALUES($1,$2,$3,$4)", [owner, b, JSON.stringify([d]), hash]);

    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use((req: any, _res, next) => {
      const id = Number(req.headers["x-test-user"]);
      if (id) { req.user = { id }; if (!sessions.has(id)) sessions.set(id, {}); req.session = sessions.get(id); }
      next();
    });
    // server/routes.ts order: the paywall, billing (server/stripe.ts), then the agency middleware and the routers.
    app.use(platformAccessGate);
    registerSocialBillingRoutes(app, { getOrCreateCustomer: async () => "cus_test", sendStripeError: (res: any) => res.status(500).json({ message: "stripe" }), recentAuthOk: async () => true });
    app.get("/api/counties", (_req, res) => res.json({ platform: "data" }));
    registerAgencyAccess(app);
    registerAgencyRoutes(app);
    // getDevUser of server/routes.ts.
    const auth = (req: any, res: any) => {
      if (req.user) return res.locals.agencyOwner ? { ...req.user, id: res.locals.agencyOwner } : req.user;
      res.status(401).json({ message: "Not authenticated" }); return null;
    };
    registerApiKeyRoutes(app, auth, await import("../account/api-keys"));
    registerSocialRoutes(app, auth);
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server?.close(r));
    const all = [owner, manager, admin, viewer, scoped, outsider].filter(Boolean);
    if (all.length) {
      await pool.query("DELETE FROM growth_budgets WHERE key LIKE ANY($1::text[])", [all.map((id) => `agency-route:${id}%`)]).catch(() => {});
      await pool.query("DELETE FROM social_subscriptions WHERE user_id=ANY($1::int[])", [all]);
      await pool.query("DELETE FROM business_locations WHERE user_id=ANY($1::int[])", [all]);
      await pool.query("DELETE FROM users WHERE id=ANY($1::int[])", [all]);
    }
    await pool.end();
  });

  it("before a workspace is open, a member is only their own account: no plan, nothing of the owner's", async () => {
    expect((await call("GET", `/api/social?businessId=${brandA}`, manager)).status).toBe(402);
    expect((await call("POST", `/api/social/posts?businessId=${brandA}`, manager, draft([fbA]))).status).toBe(402);
    const sub = await call("GET", "/api/social/billing/subscription", manager);
    expect(sub.body.access.active).toBe(false);
    expect(sub.body.team.seats).toEqual([{ owner, name: "Team fixture", role: "manager" }]);
    expect(sub.body.team.acting).toBeNull();
  });

  it("opens the owner's workspace only for a member; anyone else gets 404", async () => {
    expect((await open(outsider)).status).toBe(404);
    for (const m of [manager, admin, viewer, scoped]) expect((await open(m)).status).toBe(200);
    expect(sessions.get(manager).agencyOwner).toBe(owner);
    const sub = await call("GET", "/api/social/billing/subscription", manager);
    expect(sub.body.team.acting).toMatchObject({ owner, role: "manager", brands: 1, features: { writing: true, queue: true } });
    // Still the member's own subscription and limits, never the owner's.
    expect(sub.body.plan).toBeNull();
    expect(sub.body.access).toMatchObject({ active: false, brands: { used: 0 } });
  });

  it("a member reads and works on a brand of a client they are given, as the owner's account", async () => {
    const board = await call("GET", `/api/social?businessId=${brandA}`, manager);
    expect(board.status).toBe(200);
    expect(board.body.business.business_name).toBe("Brand A");
    expect(board.body.accounts.map((a: any) => a.id)).toEqual([fbA.accountId]);
    const made = await call("POST", `/api/social/posts?businessId=${brandA}`, manager, draft([fbA]));
    expect(made.status).toBe(201);
    const rows = await postsOf(brandA);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: owner, business_id: brandA, state: "draft" });
    expect((await pool.query("SELECT count(*)::int n FROM social_posts WHERE user_id=$1", [manager])).rows[0].n).toBe(0);
    // The social log line is the brand's; who did it is in the owner's account activity.
    expect((await pool.query("SELECT user_id FROM social_log WHERE post_id=$1", [rows[0].id])).rows[0].user_id).toBe(owner);
    await vi.waitFor(async () => {
      const { rows: [act] } = await pool.query("SELECT detail FROM account_activity WHERE user_id=$1 AND kind='social.team_action' ORDER BY id DESC LIMIT 1", [owner]);
      expect(act?.detail).toMatchObject({ actorId: manager, role: "manager", businessId: brandA, method: "POST", path: "/api/social/posts" });
    });
    for (const p of ["/calendar", "/logs", "/analytics", "/inbox", "/queue", "/accounts/health", "/sources"])
      expect((await call("GET", `/api/social${p}?businessId=${brandA}`, manager)).status, p).toBe(200);
    const saved = await call("POST", `/api/social/posts/${rows[0].id}/action?businessId=${brandA}`, manager, { action: "save", text: "Edited by the team" });
    expect(saved.status).toBe(200);
  });

  it("refuses every other brand: another client's, one in no client, and the owner's all-brands views", async () => {
    for (const b of [brandB, brandFree]) {
      expect((await call("GET", `/api/social?businessId=${b}`, manager)).status).toBe(404);
      expect((await call("GET", `/api/social/logs?businessId=${b}`, manager)).status).toBe(404);
      expect((await call("POST", `/api/social/posts?businessId=${b}`, manager, draft([fbB]))).status).toBe(404);
      expect(await postsOf(b)).toHaveLength(0);
    }
    for (const p of ["/calendar", "/logs", "/analytics", "/inbox", "/inbox/unread", "/accounts/health"]) expect((await call("GET", `/api/social${p}`, manager)).status, p).toBe(404);
    expect((await call("POST", "/api/social/posts", manager, draft([fbA]))).status).toBe(404);
    expect((await call("GET", `/api/social?businessId=${brandA}%20OR%201=1`, manager)).status).toBe(400);
    // A post of another brand cannot be reached through a brand the member may open.
    const other = (await call("POST", `/api/social/posts?businessId=${brandB}`, owner, draft([fbB], "Owner's post for B"))).body.posts[0];
    expect((await call("POST", `/api/social/posts/${other.id}/action?businessId=${brandA}`, manager, { action: "cancel" })).status).toBe(404);
    expect((await call("DELETE", `/api/social/posts/${other.id}?businessId=${brandA}`, manager)).status).toBe(404);
    expect((await call("POST", `/api/social/posts/bulk-action?businessId=${brandA}`, manager, { ids: [other.id], action: "cancel" })).status).toBe(404);
    expect((await postsOf(brandB))[0].state).toBe("draft");
    // Nor can another brand's account be posted to from this one (the owner's mapping decides).
    expect((await call("POST", `/api/social/posts?businessId=${brandA}`, manager, draft([fbB]))).status).toBe(409);
    expect((await call("GET", `/api/social/native/tiktok/creator-info?businessId=${brandA}&accountId=${fbB.accountId}`, manager)).status).toBe(404);
  });

  it("shows a member only their brands and only the brand's accounts, on a connection that serves every brand", async () => {
    const menu = await call("GET", "/api/social/businesses?search=&offset=0&linked=all", manager);
    expect(menu.status).toBe(200);
    expect(menu.body).toMatchObject({ total: 1, items: [{ id: brandA, business_name: "Brand A" }] });
    expect((await call("GET", "/api/social/businesses", scoped)).body.items.map((b: any) => b.id)).toEqual([brandB]);
    expect((await call("GET", "/api/social/businesses", owner)).body.total).toBe(3);
    const cal = await call("GET", `/api/social/calendar?businessId=${brandA}`, manager);
    expect(cal.body.posts.length).toBeGreaterThan(0);
    expect(cal.body.posts.every((p: any) => p.business_id === brandA)).toBe(true);
    // The owner's calendar is still every brand.
    expect(new Set((await call("GET", `/api/social/calendar?businessId=${brandA}`, owner)).body.posts.map((p: any) => p.business_id))).toEqual(new Set([brandA, brandB]));
    expect((await call("GET", `/api/social/accounts/health?businessId=${brandA}`, manager)).body.accounts.map((a: any) => a.id)).toEqual([fbA.accountId]);
    expect((await call("GET", `/api/social/accounts/health?businessId=${brandA}`, owner)).body.accounts.map((a: any) => a.id).sort()).toEqual([fbA.accountId, fbB.accountId]);
    expect((await call("GET", `/api/social?businessId=${brandB}`, scoped)).status).toBe(200);
    expect((await call("GET", `/api/social?businessId=${brandA}`, scoped)).status).toBe(404);
  });

  it("holds each role to its part: a viewer changes nothing, a manager not the brand's automation, an admin may", async () => {
    expect((await call("GET", `/api/social?businessId=${brandA}`, viewer)).status).toBe(200);
    expect((await call("POST", `/api/social/posts?businessId=${brandA}`, viewer, draft([fbA]))).status).toBe(403);
    expect((await call("POST", `/api/social/uploads?businessId=${brandA}`, viewer, { filename: "a.png" })).status).toBe(403);
    const source = { kind: "offers", text: "Ten percent off this week" };
    expect((await call("POST", `/api/social/sources?businessId=${brandA}`, manager, source)).status).toBe(403);
    expect((await call("PUT", `/api/social/settings?businessId=${brandA}`, manager, {})).status).toBe(403);
    expect((await call("PUT", `/api/social/queue?businessId=${brandA}`, manager, {})).status).toBe(403);
    expect((await call("POST", `/api/social/generate?businessId=${brandA}`, manager, { requestId: crypto.randomUUID() })).status).toBe(403);
    const added = await call("POST", `/api/social/sources?businessId=${brandA}`, admin, source);
    expect(added.status).toBe(201);
    expect(added.body).toMatchObject({ user_id: owner, business_id: brandA });
    expect((await call("POST", `/api/social/sources?businessId=${brandB}`, admin, source)).status).toBe(404);
  });

  it("never gives a member the owner's connections, mapping, cross-brand work, webhooks, billing or API keys", async () => {
    const before = (await pool.query("SELECT accounts FROM social_connections WHERE user_id=$1", [owner])).rows[0].accounts;
    for (const m of [manager, admin]) {
      for (const [method, path, body] of [
        ["POST", "/disconnect", {}], ["POST", "/native/connect", { network: "facebook" }], ["POST", "/outstand/connect", { network: "facebook" }],
        ["POST", "/native/refresh", {}], ["POST", "/outstand/refresh", {}], ["POST", "/native/bluesky/login", { handle: "a.bsky.social", appPassword: "abcd-efgh-ijkl-mnop" }],
        ["DELETE", `/accounts/${fbA.accountId}`, undefined], ["POST", `/accounts/${fbA.accountId}/pages`, {}], ["GET", "/accounts", undefined],
        ["PUT", "/mapping", { destinations: [fbA, fbB] }], ["GET", "/bulk", undefined],
        ["POST", "/bulk", { requestId: crypto.randomUUID(), businessIds: [brandA, brandB], kind: "post", text: "x" }],
        ["GET", "/webhooks", undefined], ["GET", "/webhooks/deliveries", undefined], ["POST", "/webhooks", { url: "https://example.com/hook", events: ["post.published"] }],
        ["GET", "/youtube/status", undefined],
      ] as const) {
        expect((await call(method, `/api/social${path}?businessId=${brandA}`, m, body)).status, `${method} ${path}`).toBe(404);
        expect((await call(method, `/api/social${path}`, m, body)).status, `${method} ${path} (no brand)`).toBe(404);
      }
    }
    expect((await pool.query("SELECT accounts FROM social_connections WHERE user_id=$1", [owner])).rows[0].accounts).toEqual(before);
    expect((await pool.query("SELECT destinations FROM social_business_config WHERE business_id=$1", [brandA])).rows[0].destinations).toEqual([fbA]);
    expect((await pool.query("SELECT count(*)::int n FROM social_webhook_endpoints WHERE user_id=$1", [owner])).rows[0].n).toBe(0);
    // Billing and API keys are answered for the member's own account: the owner's plan and keys never show.
    const { createApiKey } = await import("../account/api-keys");
    await createApiKey(owner, { name: "Owner key", scopes: ["read"] } as any);
    const keys = await call("GET", "/api/account/api-keys", admin);
    expect(keys.status).toBe(200);
    expect(keys.body.keys).toEqual([]);
    expect(keys.body.plan.apiEnabled).toBe(false);
    expect((await call("GET", "/api/account/api-keys", owner)).body.keys).toHaveLength(1);
    const sub = await call("GET", "/api/social/billing/subscription", admin);
    expect(sub.body).toMatchObject({ plan: null, hasLiveSubscription: false });
    expect((await call("POST", "/api/social/billing/change", admin, { plan: "starter" })).status).not.toBe(200);
    expect((await pool.query("SELECT plan,status FROM social_subscriptions WHERE user_id=$1", [owner])).rows[0]).toEqual({ plan: "agency", status: "active" });
    // Team management stays the owner's.
    expect((await call("PUT", "/api/agency/team", admin, { email: "x@example.invalid", role: "admin", allClients: true, clientIds: [] })).status).toBe(403);
    expect((await call("DELETE", `/api/agency/team/${manager}`, admin)).status).toBe(403);
  });

  it("binds an upload link to the member who asked for it", async () => {
    const up = await call("POST", `/api/social/uploads?businessId=${brandA}`, manager, { filename: "photo.png" });
    expect(up.status).toBe(200);
    const token = String(up.body.presignedUrl).split("/").pop();
    expect((await pool.query("SELECT user_id FROM social_native_uploads WHERE token=$1", [token])).rows[0].user_id).toBe(manager);
  });

  it("a seat in a Social-only Agency workspace does not open the platform's paywall", async () => {
    for (const m of [manager, admin, viewer, owner]) {
      forgetPlatformAccess(m);
      expect(await platformAccessFor(m)).toBe(false);
      expect((await call("GET", "/api/counties", m)).status).toBe(402);
    }
  });

  it("the owner assigns a brand to a client, which is what puts it in front of the client's members", async () => {
    expect((await call("GET", `/api/social?businessId=${brandFree}`, manager)).status).toBe(404);
    expect((await call("PUT", `/api/agency/locations/${brandFree}/client`, manager, { clientId: clientA })).status).toBe(403);
    expect((await call("PUT", `/api/agency/locations/${brandFree}/client`, admin, { clientId: clientA })).status).toBe(404); // not a brand this admin can see
    expect((await call("PUT", `/api/agency/locations/${brandA}/client`, admin, { clientId: clientB })).status).toBe(404); // nor a client of theirs
    expect((await call("PUT", `/api/agency/locations/${brandA}/client`, admin, { clientId: null })).status).toBe(403);
    expect((await call("PUT", `/api/agency/locations/${brandFree}/client`, outsider, { clientId: clientA })).status).not.toBe(200);
    expect((await call("PUT", `/api/agency/locations/${brandFree}/client`, owner, { clientId: 2147483000 })).status).toBe(404);
    expect((await call("PUT", `/api/agency/locations/${brandFree}/client`, owner, { clientId: clientA })).status).toBe(200);
    expect((await call("GET", `/api/social?businessId=${brandFree}`, manager)).status).toBe(200);
    expect((await call("PUT", `/api/agency/locations/${brandFree}/client`, owner, { clientId: null })).status).toBe(200);
    expect((await call("GET", `/api/social?businessId=${brandFree}`, manager)).status).toBe(404);
    expect((await pool.query("SELECT agency_client_id FROM business_locations WHERE id=$1", [brandA])).rows[0].agency_client_id).toBe(clientA);
  });

  it("someone who is not a member gets nothing, whatever their session says", async () => {
    sessions.set(outsider, { agencyOwner: owner });
    expect((await call("GET", `/api/social?businessId=${brandA}`, outsider)).status).toBe(402);
    expect(sessions.get(outsider).agencyOwner).toBeUndefined();
    sessions.set(outsider, { agencyOwner: owner });
    expect((await call("POST", `/api/social/posts?businessId=${brandA}`, outsider, draft([fbA]))).status).toBe(402);
    expect((await call("GET", "/api/social/businesses", outsider)).status).toBe(402);
    expect((await call("GET", "/api/social/billing/subscription", outsider)).body.team).toEqual({ seats: [], acting: null });
    expect(await postsOf(brandA)).toHaveLength(1);
  });

  it("a member the owner removes loses the brand on the next request", async () => {
    expect((await call("GET", `/api/social?businessId=${brandB}`, scoped)).status).toBe(200);
    expect((await call("DELETE", `/api/agency/team/${scoped}`, owner)).status).toBe(200);
    expect((await call("GET", `/api/social?businessId=${brandB}`, scoped)).status).toBe(402);
    expect((await call("POST", `/api/social/posts?businessId=${brandB}`, scoped, draft([fbB]))).status).toBe(402);
    expect((await call("GET", "/api/social/businesses", scoped)).status).toBe(402);
    expect(await postsOf(brandB)).toHaveLength(1); // the owner's own, from above
    expect((await call("GET", "/api/social/billing/subscription", scoped)).body.team).toEqual({ seats: [], acting: null });
    // Taking one client away works the same way, at once.
    await pool.query("DELETE FROM agency_member_clients WHERE user_id=$1 AND member_id=$2", [owner, viewer]);
    expect((await call("GET", `/api/social?businessId=${brandA}`, viewer)).status).toBe(404);
  });

  it("the owner's plan is the gate: when it no longer covers the suite, the members' access ends with it", async () => {
    expect((await call("GET", `/api/social?businessId=${brandA}`, manager)).status).toBe(200);
    await pool.query("UPDATE social_subscriptions SET plan='pro' WHERE user_id=$1", [owner]); // no agency workspace, no team seats
    expect((await call("GET", `/api/social?businessId=${brandA}`, manager)).status).not.toBe(200);
    expect((await call("GET", "/api/social/billing/subscription", manager)).body.team).toEqual({ seats: [], acting: null });
    await pool.query("UPDATE social_subscriptions SET plan='agency',status='canceled' WHERE user_id=$1", [owner]);
    sessions.set(manager, { agencyOwner: owner });
    expect((await call("GET", `/api/social?businessId=${brandA}`, manager)).status).not.toBe(200);
    expect((await call("POST", `/api/social/posts?businessId=${brandA}`, manager, draft([fbA]))).status).not.toBe(201);
    await pool.query("UPDATE social_subscriptions SET status='active' WHERE user_id=$1", [owner]);
    sessions.set(manager, { agencyOwner: owner });
    expect((await call("GET", `/api/social?businessId=${brandA}`, manager)).status).toBe(200);
    expect(await postsOf(brandA)).toHaveLength(1);
  });
});
