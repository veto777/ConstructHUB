/**
 * Writing help, "Import posts" and webhooks over real HTTP routing (registerSocialRoutes on an Express app, the
 * session replaced by a header) against the local development database. The model is faked; the daily budget, the
 * posts queue (createPosts / insertPosts), the brand voice and the webhook tables are the real ones. Nothing touches
 * a provider or the network.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { pool } from "../db";
import { registerSocialRoutes } from "./routes";
import { NATIVE_MARK, NativeClient } from "./native";
import { tenantFor } from "./outstand";
import { encryptKey } from "./client";
import { writerDeps } from "./writer";
import { webhookDeps } from "./webhooks";
import { logDeps } from "./log";
import { businessBudgetKey } from "./ai-budget";
import { autoSchema } from "../../shared/social";
vi.mock("../email", () => ({ sendWithFallback: vi.fn(async () => ({})) }));

describe.skipIf(!process.env.DATABASE_URL)("writing help, import and webhooks routes (development database)", () => {
  let server: Server, base = "", pro = 0, solo = 0, business = 0, soloBusiness = 0;
  const realWriter = { ...writerDeps }, realHooks = { ...webhookDeps };
  const fb = { accountId: "fb_fixture", platform: "facebook", pageId: "pg_fixture" }, ig = { accountId: "ig_fixture", platform: "instagram" };
  const modelCalls: any[] = [];
  let modelAnswer = "";
  const call = async (method: string, path: string, user?: number, body?: unknown) => {
    const r = await fetch(`${base}/api/social${path}`, { method, headers: { "Content-Type": "application/json", ...(user ? { "x-test-user": String(user) } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* the CSV template is not JSON */ }
    return { status: r.status, body: json, text, headers: r.headers };
  };
  const posts = async () => (await pool.query("SELECT * FROM social_posts WHERE user_id=$1 ORDER BY created_at,id", [pro])).rows;

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/constructhub_dev(?:_[a-z0-9]+)?$/.test(url.pathname)) throw new Error("local development database required");
    process.env.SOCIAL_ENCRYPTION_KEY = "ab".repeat(32);
    const { ensureGrowthSchema } = await import("../growth-schema");
    const { ensureGbpSchema } = await import("../gbp/schema");
    const { ensureSocialSchema } = await import("./schema");
    const { ensureAccountEventsSchema } = await import("../account-events");
    await ensureGrowthSchema(); await ensureGbpSchema(); await ensureSocialSchema(); await ensureAccountEventsSchema();
    const { rows } = await pool.query("INSERT INTO users(email) VALUES('social-extras-'||gen_random_uuid()||'@example.invalid'),('social-extras-'||gen_random_uuid()||'@example.invalid') RETURNING id");
    [pro, solo] = rows.map((r) => r.id);
    await pool.query("INSERT INTO subscriptions(user_id,plan,status) VALUES($1,'pro','active'),($2,'starter','active')", [pro, solo]);
    business = (await pool.query("INSERT INTO business_locations(user_id,business_name,city,state) VALUES($1,'Flour & Salt','Tampa','FL') RETURNING id", [pro])).rows[0].id;
    soloBusiness = (await pool.query("INSERT INTO business_locations(user_id,business_name) VALUES($1,'Solo shop') RETURNING id", [solo])).rows[0].id;
    // A ConstructHUB Direct connection for the business with a Facebook Page and an Instagram account, both mapped to it.
    const tenant = tenantFor(pro, business);
    await pool.query("INSERT INTO social_connections(user_id,key_enc,accounts,business_id) VALUES($1,$2,$3,$4)", [pro, encryptKey(NATIVE_MARK + tenant, pro),
      JSON.stringify([{ id: fb.accountId, platform: "facebook", name: "Flour & Salt", pages: [{ id: fb.pageId, name: "Flour & Salt" }] }, { id: ig.accountId, platform: "instagram", name: "@flourandsalt" }]), business]);
    await pool.query("INSERT INTO social_business_config(user_id,business_id,destinations,connection_hash) VALUES($1,$2,$3,$4)", [pro, business, JSON.stringify([fb, ig]), new NativeClient(tenant).hash]);
    await pool.query("INSERT INTO social_settings(user_id,business_id,settings) VALUES($1,$2,$3)", [pro, business, JSON.stringify({ ...autoSchema.parse({}), aiDailyBudget: 4, timezone: "America/Chicago" })]);
    const app = express();
    app.use(express.json({ limit: "5mb" }));
    registerSocialRoutes(app, (req: any, res: any) => {
      const id = Number(req.headers["x-test-user"]);
      if (!id) { res.status(401).json({ message: "Not authenticated" }); return null; }
      req.user = { id };
      return req.user;
    });
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    base = `http://127.0.0.1:${(server.address() as any).port}`;
    writerDeps.configured = () => true;
    writerDeps.client = () => ({ chat: { completions: { create: async (params: any) => { modelCalls.push(params); return { choices: [{ finish_reason: "stop", message: { content: modelAnswer } }] }; } } } });
    writerDeps.fetchPage = async (u) => ({ url: u, title: "Our new oven", text: "We installed a new stone oven this week. It bakes forty loaves at once, and the crust is better than ever.", image: "https://cdn.example.com/oven.jpg" });
    webhookDeps.resolve = async () => [{ address: "93.184.216.34", family: 4 }];
    webhookDeps.send = async () => 200;
  });
  afterEach(() => { modelCalls.length = 0; });
  afterAll(async () => {
    Object.assign(writerDeps, realWriter); Object.assign(webhookDeps, realHooks); logDeps.onWritten = undefined;
    await new Promise((r) => server?.close(r));
    if (pro) {
      await pool.query("DELETE FROM growth_budgets WHERE key=ANY($1::text[])", [[businessBudgetKey(pro, business), `social-ai:${pro}`]]);
      await pool.query("DELETE FROM users WHERE id=ANY($1::int[])", [[pro, solo]]);
    }
  });

  it("every new route needs a signed-in user", async () => {
    for (const [method, path] of [["GET", "/brand-voice"], ["PUT", "/brand-voice"], ["POST", "/write"], ["POST", "/write/edit"], ["POST", "/write/source"], ["POST", "/write/drafts"],
      ["GET", "/import/template"], ["POST", "/import/preview"], ["POST", "/import"], ["GET", "/webhooks"], ["POST", "/webhooks"], ["GET", "/webhooks/deliveries"],
      ["PUT", "/webhooks/6f1c1f0e-2c40-4d7a-9a55-0f3f5a1f0c11"], ["DELETE", "/webhooks/6f1c1f0e-2c40-4d7a-9a55-0f3f5a1f0c11"], ["POST", "/webhooks/6f1c1f0e-2c40-4d7a-9a55-0f3f5a1f0c11/rotate"], ["POST", "/webhooks/6f1c1f0e-2c40-4d7a-9a55-0f3f5a1f0c11/test"]])
      expect((await call(method, `${path}?businessId=${business}`, undefined, method === "GET" ? undefined : {})).status, `${method} ${path}`).toBe(401);
  });
  it("a plan without the Social Media tool gets the plan answer, and nothing is written", async () => {
    for (const [method, path] of [["GET", "/brand-voice"], ["POST", "/write"], ["POST", "/write/edit"], ["POST", "/write/drafts"], ["POST", "/import"], ["POST", "/webhooks"]]) {
      const r = await call(method, `${path}?businessId=${soloBusiness}`, solo, method === "GET" ? undefined : {});
      expect(r.status, `${method} ${path}`).toBe(402);
      expect(r.body.code).toBe("plan_required");
    }
    expect(modelCalls).toHaveLength(0);
  });
  it("never reads another account's business", async () => {
    expect((await call("GET", `/brand-voice?businessId=${soloBusiness}`, pro)).status).toBe(404);
    expect((await call("POST", `/import?businessId=${soloBusiness}`, pro, {})).status).toBe(404);
  });

  it("saves About this brand with the brand's settings, and auto mode's settings survive it", async () => {
    const empty = await call("GET", `/brand-voice?businessId=${business}`, pro);
    expect(empty.body).toMatchObject({ hasVoice: false, today: { limit: 4, used: 0 } });
    const saved = await call("PUT", `/brand-voice?businessId=${business}`, pro, { about: "A family bakery that sells sourdough and cakes", audience: "Neighbors", tone: "Warm", avoid: "yummy", examples: ["Fresh loaves at 7."] });
    expect(saved.status).toBe(200);
    expect((await call("GET", `/brand-voice?businessId=${business}`, pro)).body).toMatchObject({ hasVoice: true, voice: { about: "A family bakery that sells sourdough and cakes", examples: ["Fresh loaves at 7."] } });
    const { rows: [s] } = await pool.query("SELECT settings,brand_voice FROM social_settings WHERE user_id=$1 AND business_id=$2", [pro, business]);
    expect(s.settings).toMatchObject({ aiDailyBudget: 4, timezone: "America/Chicago" });
    expect(s.brand_voice.avoid).toBe("yummy");
    expect((await call("PUT", `/brand-voice?businessId=${business}`, pro, { about: "x", examples: Array(6).fill("p") })).status).toBe(400);
  });
  it("writes a post with the brand's voice and counts it against the real daily budget until it runs out", async () => {
    modelAnswer = "=== POST 1 ===\nWe open at 7 on Saturday with warm sourdough.\n=== FOR instagram ===\nSaturday, 7 sharp: warm sourdough. #bread";
    const first = await call("POST", `/write?businessId=${business}`, pro, { topic: "We open at 7 on Saturday, warm sourdough", platforms: ["facebook", "instagram"], tone: "friendly", length: "short" });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ text: "We open at 7 on Saturday with warm sourdough.", tweaks: { instagram: "Saturday, 7 sharp: warm sourdough. #bread" } });
    expect(modelCalls[0].messages[0].content).toContain("A family bakery that sells sourdough and cakes");
    expect(modelCalls[0].messages[0].content).not.toMatch(/contractor/i);
    expect((await call("GET", `/brand-voice?businessId=${business}`, pro)).body.today).toEqual({ limit: 4, used: 1 });
    modelAnswer = "We open at 7 on Saturday. Warm sourdough.";
    for (let n = 2; n <= 4; n++) expect((await call("POST", `/write/edit?businessId=${business}`, pro, { action: "rewrite", text: "We open at 7 on Saturday with warm sourdough." })).status).toBe(200);
    const calls = modelCalls.length;
    const over = await call("POST", `/write/edit?businessId=${business}`, pro, { action: "shorter", text: "We open at 7 on Saturday with warm sourdough." });
    expect(over.status).toBe(429);
    expect(over.body.message).toMatch(/used all of today’s writing help for this one.*raise the daily limit in Auto mode/);   // a main-site account: the shared daily budget's own answer
    expect((await call("POST", `/write?businessId=${business}`, pro, { topic: "We open at 7 on Saturday, warm sourdough", platforms: [] })).status).toBe(429);
    expect(modelCalls.length).toBe(calls);                                     // the model is never called past the budget
    expect((await call("GET", `/brand-voice?businessId=${business}`, pro)).body.today).toEqual({ limit: 4, used: 4 });
    await pool.query("DELETE FROM growth_budgets WHERE key=$1", [businessBudgetKey(pro, business)]);
  });
  it("turns a page into drafts for the chosen accounts, and leaves out a network that cannot take them", async () => {
    modelAnswer = "=== POST 1 ===\nOur new stone oven is in. It bakes forty loaves at once.\n=== POST 2 ===\nThe crust is better than ever, thanks to the new stone oven.\n=== POST 3 ===\nForty loaves at once: the new oven keeps up with Saturday mornings.";
    const before = (await posts()).length;
    const out = await call("POST", `/write/drafts?businessId=${business}`, pro, { source: { kind: "url", url: "https://example.com/blog/oven" }, count: 3, destinations: [fb, ig], tone: "usual", length: "short" });
    expect(out.status).toBe(201);
    expect(out.body).toMatchObject({ drafts: 3, rows: 3, asked: 3, source: { title: "Our new oven", image: "https://cdn.example.com/oven.jpg" } });
    expect(out.body.skipped).toEqual([{ platform: "instagram", reason: "instagram requires media" }]);   // no picture was sent: Instagram is named, not guessed around
    const made = (await posts()).slice(before);
    expect(made.map((p) => [p.state, p.ai_generated, p.auto_generated, p.payload.post.content.platform])).toEqual(Array(3).fill(["draft", true, false, "facebook"]));
    expect(new Set(made.map((p) => p.payload.post.content.text)).size).toBe(3);
    expect(made[0].source).toBe("Written from a web page (example.com)");
    // With the page's picture, Instagram gets its drafts too.
    const withPicture = await call("POST", `/write/drafts?businessId=${business}`, pro, { source: { kind: "text", text: "We installed a new stone oven this week. It bakes forty loaves at once." }, count: 1, destinations: [fb, ig], mediaUrls: ["https://cdn.example.com/oven.jpg"] });
    expect(withPicture.body).toMatchObject({ drafts: 1, rows: 2, skipped: [] });
    expect((await pool.query("SELECT count(*)::int n FROM social_posts WHERE user_id=$1 AND state<>'draft'", [pro])).rows[0].n).toBe(0);   // nothing is queued or published
    expect((await call("POST", `/write/drafts?businessId=${business}`, pro, { source: { kind: "text", text: "Some text to write from, long enough." }, count: 11, destinations: [fb] })).status).toBe(400);
    expect((await call("POST", `/write/drafts?businessId=${business}`, pro, { source: { kind: "text", text: "Some text to write from, long enough." }, count: 2, destinations: [{ accountId: "someone-elses", platform: "facebook", pageId: "x" }] })).status).toBe(409);
    await pool.query("DELETE FROM growth_budgets WHERE key=$1", [businessBudgetKey(pro, business)]);
  });
  it("uses an earlier published post as the source, and only the caller's own", async () => {
    const id = crypto.randomUUID();
    await pool.query("INSERT INTO social_posts(id,user_id,request_id,destination_key,payload,state,due_at,business_id) VALUES($1,$2,$3,'k',$4,'published',now(),$5)",
      [id, pro, crypto.randomUUID(), JSON.stringify({ post: { accountId: fb.accountId, content: { platform: "facebook", text: "Our stone oven bakes forty loaves at once.", mediaUrls: [] }, target: {} } }), business]);
    modelAnswer = "=== POST 1 ===\nForty loaves at once, straight from the stone oven.";
    const ok = await call("POST", `/write?businessId=${business}`, pro, { source: { kind: "post", postId: id }, platforms: ["facebook"] });
    expect(ok.body.text).toBe("Forty loaves at once, straight from the stone oven.");
    expect(JSON.parse(modelCalls[0].messages[1].content).material.text).toBe("Our stone oven bakes forty loaves at once.");
    expect((await call("POST", `/write?businessId=${business}`, pro, { source: { kind: "post", postId: crypto.randomUUID() }, platforms: [] })).status).toBe(404);
    await pool.query("DELETE FROM growth_budgets WHERE key=$1", [businessBudgetKey(pro, business)]);
  });

  it("serves the template, previews a file in the brand's timezone and imports it through the real queue", async () => {
    const template = await call("GET", `/import/template?businessId=${business}`, pro);
    expect(template.headers.get("content-type")).toMatch(/text\/csv/);
    expect(template.text.split("\n")[0]).toBe("text,scheduled_at,media_urls,networks");
    const year = new Date().getUTCFullYear() + 1;
    const csv = [
      "text,scheduled_at,media_urls,networks",
      `"Open Saturday, 9 to 2",${year}-06-01 09:00,,facebook`,
      "No date draft,,,facebook",
      "Picture post for Instagram,,https://example.com/a.jpg,instagram",
      "Instagram without a picture,,,instagram",
      `Bad date,${year}-13-40 09:00,,`,
      "LinkedIn only,,,linkedin",
    ].join("\n");
    const preview = await call("POST", `/import/preview?businessId=${business}`, pro, { csv });
    expect(preview.body).toMatchObject({ timezone: "America/Chicago", valid: 5, invalid: 1 });
    expect(preview.body.rows[0].scheduledAt).toBe(`${year}-06-01T14:00:00.000Z`);                 // 9:00 in Chicago (CDT)
    const before = (await posts()).length, requestId = crypto.randomUUID();
    const body = { csv, mode: "schedule", destinations: [fb, ig], requestId };
    const out = await call("POST", `/import?businessId=${business}`, pro, body);
    expect(out.status).toBe(201);
    expect(out.body).toMatchObject({ created: 3, failed: 3, timezone: "America/Chicago" });
    expect(out.body.results).toEqual([
      { row: 2, ok: true, state: "scheduled" }, { row: 3, ok: true, state: "draft" }, { row: 4, ok: true, state: "draft" },
      { row: 5, ok: false, error: "instagram requires media" },                                  // the composer's own rule, by row
      { row: 6, ok: false, error: expect.stringMatching(/isn’t a date and time we can read/) },
      { row: 7, ok: false, error: "None of the accounts you chose is on linkedin." },
    ]);
    const made = (await posts()).slice(before);
    expect(made.map((p) => [p.payload.post.content.text, p.state, p.payload.post.content.platform, p.ai_generated])).toEqual([
      ["Open Saturday, 9 to 2", "queued", "facebook", false], ["No date draft", "draft", "facebook", false], ["Picture post for Instagram", "draft", "instagram", false]]);
    expect(new Date(made[0].scheduled_at).toISOString()).toBe(`${year}-06-01T14:00:00.000Z`);
    expect(made[2].payload.post.content.mediaUrls).toEqual(["https://example.com/a.jpg"]);
    // The same import sent again creates nothing twice.
    expect((await call("POST", `/import?businessId=${business}`, pro, body)).body.created).toBe(3);
    expect((await posts()).length).toBe(before + 3);
    expect((await call("POST", `/import?businessId=${business}`, pro, { ...body, csv: `text\n${Array.from({ length: 501 }, (_, i) => `P${i}`).join("\n")}` })).status).toBe(400);
    const { rows: [log] } = await pool.query("SELECT detail FROM social_log WHERE user_id=$1 AND action='import.finished' ORDER BY id LIMIT 1", [pro]);
    expect(log.detail).toBe("3 posts imported from a file (scheduled where the row had a date) · 3 rows skipped");
  });

  it("webhooks: registered over HTTP by an account with API access, and a scheduled import row was announced", async () => {
    const made = await call("POST", "/webhooks", pro, { url: "https://hooks.example.com/ch", events: ["post.scheduled", "post.published"] });
    expect(made.status).toBe(201);
    expect(made.body.secret).toMatch(/^whsec_/);
    const list = await call("GET", "/webhooks", pro);
    expect(list.body).toMatchObject({ max: 5, apiEnabled: true, events: ["post.published", "post.failed", "post.scheduled", "account.needs_reconnect"] });
    expect(JSON.stringify(list.body)).not.toContain(made.body.secret);
    // Scheduling a post from the composer's own endpoint emits post.scheduled through the log.
    const when = new Date(Date.now() + 86_400_000).toISOString();
    const created = await call("POST", `/posts?businessId=${business}`, pro, { requestId: crypto.randomUUID(), text: "Scheduled from the composer", destinations: [fb], scheduledTime: when });
    expect(created.status).toBe(201);
    await vi.waitFor(async () => expect((await call("GET", "/webhooks/deliveries", pro)).body.deliveries.map((d: any) => d.event)).toEqual(["post.scheduled"]));
    const test = await call("POST", `/webhooks/${made.body.endpoint.id}/test`, pro);
    expect(test.body).toMatchObject({ ok: true, statusCode: 200 });
    expect((await call("POST", `/webhooks/${made.body.endpoint.id}/rotate`, pro)).body.secret).toMatch(/^whsec_/);
    expect((await call("PUT", `/webhooks/${made.body.endpoint.id}`, pro, { enabled: false })).body.endpoint).toMatchObject({ enabled: false, disabledReason: "Switched off by you" });
    expect((await call("DELETE", `/webhooks/${made.body.endpoint.id}`, pro)).status).toBe(200);
    expect((await call("POST", "/webhooks", pro, { url: "https://10.0.0.5/hook", events: ["post.published"] })).status).toBe(400);
  });
});
