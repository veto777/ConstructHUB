/**
 * Outbound webhooks: the signature and how a receiver checks it, which addresses we refuse to call, the retry
 * schedule, and — against the local development database, with the resolver and the transport faked (nothing is ever
 * really sent) — events queued from the Social Media log, delivery, retries, switching a failing endpoint off, the
 * test event, the five-endpoint ceiling and the API-access gate.
 */
import { createHmac } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { pool } from "../db";
import {
  WEBHOOK_DISABLE_AFTER, WEBHOOK_EVENTS, WEBHOOK_MAX_ATTEMPTS, WEBHOOK_MAX_ENDPOINTS, WEBHOOK_RETRY_MS, WebhookPlanRequired, createEndpoint, deleteEndpoint,
  deliverDueWebhooks, emitFromLog, eventOfLog, installWebhookEmitter, listDeliveries, listEndpoints, newSigningSecret, nextRetryAt, postEventData, rotateSecret,
  sendTestEvent, sendWebhook, signWebhook, updateEndpoint, verifyWebhookSignature, webhookDeps, webhookUrl,
} from "./webhooks";
import { logDeps, socialLog } from "./log";
import { SocialError } from "./client";
vi.mock("../email", () => ({ sendWithFallback: vi.fn(async () => ({})) }));

const real = { ...webhookDeps };
afterEach(() => { Object.assign(webhookDeps, real); logDeps.onWritten = undefined; });
const PUBLIC = [{ address: "93.184.216.34", family: 4 }];

describe("signing", () => {
  const secret = "whsec_test", body = JSON.stringify({ id: "e1", event: "post.published" }), t = 1_794_000_000;
  it("is HMAC-SHA256 over the timestamp, a dot and the raw body — the CRM webhooks' header", () => {
    expect(signWebhook(secret, t, body)).toBe(`t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`);
    expect(newSigningSecret()).toMatch(/^whsec_[\w-]{43}$/);
    expect(newSigningSecret()).not.toBe(newSigningSecret());
  });
  it("verifies its own signature and nothing else", () => {
    const sig = signWebhook(secret, t, body), now = t * 1000 + 2000;
    expect(verifyWebhookSignature(secret, body, sig, now)).toBe(true);
    expect(verifyWebhookSignature("whsec_other", body, sig, now)).toBe(false);             // another secret (e.g. before a rotation)
    expect(verifyWebhookSignature(secret, body + " ", sig, now)).toBe(false);              // a changed body
    expect(verifyWebhookSignature(secret, body, sig.replace(`t=${t}`, `t=${t + 1}`), now)).toBe(false);  // a changed timestamp
    expect(verifyWebhookSignature(secret, body, sig.replace("v1=", "v2="), now)).toBe(false);
    expect(verifyWebhookSignature(secret, body, sig.slice(0, -1), now)).toBe(false);
    expect(verifyWebhookSignature(secret, body, undefined, now)).toBe(false);
    expect(verifyWebhookSignature(secret, body, "t=soon,v1=abc", now)).toBe(false);
  });
  it("refuses a replay older than five minutes", () => {
    const sig = signWebhook(secret, t, body);
    expect(verifyWebhookSignature(secret, body, sig, (t + 299) * 1000)).toBe(true);
    expect(verifyWebhookSignature(secret, body, sig, (t + 301) * 1000)).toBe(false);
    expect(verifyWebhookSignature(secret, body, sig, (t - 301) * 1000)).toBe(false);
  });
});

describe("the retry schedule", () => {
  it("is 1 min, 5 min, 30 min, 2 h, 12 h, then nothing", () => {
    expect(WEBHOOK_RETRY_MS).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 43_200_000]);
    expect(WEBHOOK_MAX_ATTEMPTS).toBe(6);
    const now = Date.parse("2026-11-14T12:00:00Z");
    expect([1, 2, 3, 4, 5].map((a) => nextRetryAt(a, now)!.toISOString())).toEqual([
      "2026-11-14T12:01:00.000Z", "2026-11-14T12:05:00.000Z", "2026-11-14T12:30:00.000Z", "2026-11-14T14:00:00.000Z", "2026-11-15T00:00:00.000Z"]);
    expect(nextRetryAt(6, now)).toBeNull();
  });
});

describe("addresses we refuse", () => {
  it("only takes public-looking HTTPS on 443 without credentials", () => {
    expect(webhookUrl(" https://hooks.example.com/ch?x=1#frag ").href).toBe("https://hooks.example.com/ch?x=1");
    for (const bad of ["http://hooks.example.com/", "ftp://hooks.example.com/", "https://user:pw@hooks.example.com/", "https://hooks.example.com:8443/", "hooks.example.com", "",
      "https://localhost/", "https://127.0.0.1/", "https://10.0.0.8/hook", "https://192.168.1.20/", "https://172.16.4.4/", "https://169.254.169.254/latest/meta-data/",
      "https://[::1]/", "https://[fd00::1]/", "https://[::ffff:127.0.0.1]/", "https://intranet/", "https://printer.local/", "https://db.internal/", "https://metadata.google.internal/", "https://0.0.0.0/"])
      expect(() => webhookUrl(bad), bad).toThrow(SocialError);
  });
  it("never sends to a host that resolves to a private address — even one of several", async () => {
    const sent: string[] = [];
    webhookDeps.send = async (url) => { sent.push(url.href); return 200; };
    for (const addresses of [[{ address: "10.0.0.5", family: 4 }], [...PUBLIC, { address: "127.0.0.1", family: 4 }], [{ address: "169.254.169.254", family: 4 }], [{ address: "fe80::1", family: 6 }], []]) {
      webhookDeps.resolve = async () => addresses;
      const r = await sendWebhook("https://rebind.example.com/hook", "whsec_x", "d1", "post.published", "{}");
      expect(r).toMatchObject({ ok: false, status: null });
      expect(r.error).toMatch(/private network/);
    }
    expect(sent).toEqual([]);
  });
  it("signs what it sends, pins the checked address and treats a redirect as a failure", async () => {
    const seen: any[] = [];
    webhookDeps.resolve = async () => PUBLIC;
    webhookDeps.now = () => 1_794_000_000_000;
    webhookDeps.send = async (url, address, headers, body) => { seen.push({ url: url.href, address, headers, body }); return 204; };
    const body = JSON.stringify({ id: "e1" });
    expect(await sendWebhook("https://hooks.example.com/ch", "whsec_x", "d-1", "post.failed", body)).toMatchObject({ ok: true, status: 204, error: null });
    expect(seen[0].address).toEqual(PUBLIC[0]);
    expect(seen[0].headers).toMatchObject({ "Content-Type": "application/json", "ConstructHUB-Event": "post.failed", "ConstructHUB-Delivery": "d-1" });
    expect(seen[0].headers["ConstructHUB-Signature"]).toMatch(/^t=1794000000,v1=[0-9a-f]{64}$/);
    expect(verifyWebhookSignature("whsec_x", seen[0].body, seen[0].headers["ConstructHUB-Signature"], 1_794_000_000_000)).toBe(true);
    expect(JSON.stringify(seen[0].headers)).not.toContain("whsec_x");
    webhookDeps.send = async () => 302;
    expect(await sendWebhook("https://hooks.example.com/ch", "whsec_x", "d-1", "post.failed", body)).toMatchObject({ ok: false, status: 302, error: "Answered 302 (a redirect); redirects are not followed." });
    webhookDeps.send = async () => { throw new Error("timeout"); };
    expect(await sendWebhook("https://hooks.example.com/ch", "whsec_x", "d-1", "post.failed", body)).toMatchObject({ ok: false, status: null, error: "No answer within 10 seconds." });
    webhookDeps.send = async () => 500;
    expect((await sendWebhook("https://hooks.example.com/ch", "whsec_x", "d-1", "post.failed", body)).error).toBe("Answered 500.");
  });
});

describe("which log lines are events", () => {
  it("maps the logged actions, and an approved draft with a later time is scheduled", () => {
    const now = Date.parse("2026-11-14T12:00:00Z");
    expect(WEBHOOK_EVENTS).toEqual(["post.published", "post.failed", "post.scheduled", "account.needs_reconnect"]);
    for (const e of WEBHOOK_EVENTS) expect(eventOfLog(e)).toBe(e);
    expect(eventOfLog("post.approved", { state: "queued", scheduled_at: "2026-11-15T12:00:00Z" }, now)).toBe("post.scheduled");
    expect(eventOfLog("post.approved", { state: "queued", scheduled_at: "2026-11-13T12:00:00Z" }, now)).toBeNull();
    expect(eventOfLog("post.approved", { state: "queued", scheduled_at: null }, now)).toBeNull();
    for (const a of ["post.created", "post.queued", "post.submit", "post.uncertain", "post.deferred", "comment.added", "webhook.disabled"]) expect(eventOfLog(a)).toBeNull();
  });
  it("carries the post without target ids or tokens", () => {
    const data = postEventData({ id: "p1", business_id: 3, request_id: "r1", state: "published", public_url: "https://fb.example/p/1", error: null, scheduled_at: null, source: "api", created_at: "c", updated_at: "u", connection_hash: "secret-hash",
      payload: { post: { accountId: "a1", content: { platform: "facebook", text: "Hello", mediaUrls: ["https://example.com/a.jpg"] }, target: { pageId: "pg1", accessToken: "never" } } } }, "Flour & Salt");
    expect(data.post).toMatchObject({ id: "p1", businessId: 3, businessName: "Flour & Salt", platform: "facebook", accountId: "a1", text: "Hello", state: "published", publicUrl: "https://fb.example/p/1" });
    expect(JSON.stringify(data)).not.toMatch(/never|secret-hash|pageId|token/i);
  });
});

describe.skipIf(!process.env.DATABASE_URL)("webhooks (development database)", () => {
  let userId = 0, otherId = 0, clock = 0;
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  let answer: (url: string) => number | Promise<number> = () => 200;
  const deliveries = async (uid = userId) => (await listDeliveries(uid)).deliveries;
  const makeDue = () => pool.query("UPDATE social_webhook_deliveries SET next_at=now()-interval '1 second' WHERE user_id=$1 AND state='pending'", [userId]);
  const endpointRow = async (id: string) => (await pool.query("SELECT * FROM social_webhook_endpoints WHERE id=$1", [id])).rows[0];
  const post = async (state: string, extra: Record<string, unknown> = {}) => {
    const id = crypto.randomUUID();
    await pool.query("INSERT INTO social_posts(id,user_id,request_id,destination_key,payload,state,due_at,scheduled_at,public_url,error) VALUES($1,$2,$3,'a1::',$4,$5,now(),$6,$7,$8)",
      [id, userId, crypto.randomUUID(), JSON.stringify({ post: { accountId: "a1", content: { platform: "facebook", text: "Fixture post", mediaUrls: [] }, target: { pageId: "pg1" } } }), state, extra.scheduled_at ?? null, extra.public_url ?? null, extra.error ?? null]);
    return id;
  };

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/constructhub_dev(?:_[a-z0-9]+)?$/.test(url.pathname)) throw new Error("local development database required");
    process.env.SOCIAL_ENCRYPTION_KEY = "ab".repeat(32);
    const { ensureGrowthSchema } = await import("../growth-schema");
    const { ensureGbpSchema } = await import("../gbp/schema");
    const { ensureSocialSchema } = await import("./schema");
    await ensureGrowthSchema(); await ensureGbpSchema(); await ensureSocialSchema();
    userId = (await pool.query("INSERT INTO users(email) VALUES('social-webhooks-'||gen_random_uuid()||'@example.invalid') RETURNING id")).rows[0].id;
    otherId = (await pool.query("INSERT INTO users(email) VALUES('social-webhooks-'||gen_random_uuid()||'@example.invalid') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO subscriptions(user_id,plan,status) VALUES($1,'pro','active'),($2,'starter','active')", [userId, otherId]);
  });
  afterAll(async () => {
    if (userId) await pool.query("DELETE FROM users WHERE id=ANY($1::int[])", [[userId, otherId]]);
  });
  beforeEach(async () => {
    sent.length = 0; answer = () => 200; clock = Date.now();
    webhookDeps.resolve = async (host) => (host.endsWith("inside.example.com") ? [{ address: "10.9.8.7", family: 4 }] : PUBLIC);
    webhookDeps.send = async (url, _a, headers, body) => { sent.push({ url: url.href, headers, body }); return answer(url.href); };
    webhookDeps.now = () => clock;
    await pool.query("DELETE FROM social_webhook_endpoints WHERE user_id=$1", [userId]);
  });

  it("is gated like the public API: a plan without API access cannot register an endpoint", async () => {
    await expect(createEndpoint(otherId, { url: "https://hooks.example.com/a", events: ["post.published"] })).rejects.toBeInstanceOf(WebhookPlanRequired);
    expect((await listEndpoints(otherId)).apiEnabled).toBe(false);
    expect((await listEndpoints(userId)).apiEnabled).toBe(true);
  });
  it("registers up to five HTTPS endpoints, shows the secret once and stores it encrypted", async () => {
    const { endpoint, secret } = await createEndpoint(userId, { url: "https://hooks.example.com/a", events: ["post.published", "post.failed"] });
    expect(secret).toMatch(/^whsec_/);
    const row = await endpointRow(endpoint.id);
    expect(row.secret_enc).not.toContain(secret);
    expect(JSON.stringify(await listEndpoints(userId))).not.toContain(secret);
    await expect(createEndpoint(userId, { url: "http://hooks.example.com/a", events: ["post.published"] })).rejects.toThrow(/https/);
    await expect(createEndpoint(userId, { url: "https://app.inside.example.com/hook", events: ["post.published"] })).rejects.toThrow(/private network/);
    await expect(createEndpoint(userId, { url: "https://hooks.example.com/a", events: [] })).rejects.toBeTruthy();
    await expect(createEndpoint(userId, { url: "https://hooks.example.com/a", events: ["post.deleted"] })).rejects.toBeTruthy();
    for (let i = 1; i < WEBHOOK_MAX_ENDPOINTS; i++) await createEndpoint(userId, { url: `https://hooks.example.com/${i}`, events: ["post.published"] });
    await expect(createEndpoint(userId, { url: "https://hooks.example.com/6", events: ["post.published"] })).rejects.toMatchObject({ status: 409 });
    expect((await listEndpoints(userId)).endpoints).toHaveLength(5);
    await expect(deleteEndpoint(otherId, endpoint.id)).rejects.toMatchObject({ status: 404 });   // someone else's endpoint
    await deleteEndpoint(userId, endpoint.id);
    expect((await listEndpoints(userId)).endpoints).toHaveLength(4);
  });
  it("queues an event from the log line and delivers it signed, only to endpoints that asked for it", async () => {
    const a = await createEndpoint(userId, { url: "https://hooks.example.com/published", events: ["post.published"] });
    await createEndpoint(userId, { url: "https://hooks.example.com/failed", events: ["post.failed"] });
    const id = await post("published", { public_url: "https://fb.example/p/9" });
    expect(await emitFromLog({ userId, businessId: null, postId: id, action: "post.published", status: "ok" })).toBe(1);
    expect(await emitFromLog({ userId, businessId: null, postId: id, action: "post.submit", status: "info" })).toBe(0);
    expect(await emitFromLog({ userId: otherId, businessId: null, postId: id, action: "post.published", status: "ok" })).toBe(0); // not their post, no endpoints
    expect(await deliverDueWebhooks()).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://hooks.example.com/published");
    const body = JSON.parse(sent[0].body);
    expect(body).toMatchObject({ event: "post.published", data: { post: { id, platform: "facebook", text: "Fixture post", state: "published", publicUrl: "https://fb.example/p/9" } } });
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(Date.parse(body.created)).toBe(clock);
    expect(verifyWebhookSignature(a.secret, sent[0].body, sent[0].headers["ConstructHUB-Signature"], clock)).toBe(true);
    const [d] = await deliveries();
    expect(d).toMatchObject({ event: "post.published", state: "delivered", attempt: 1, statusCode: 200, error: null, nextAt: null });
    expect(d.id).toBe(sent[0].headers["ConstructHUB-Delivery"]);
    expect(typeof d.durationMs).toBe("number");
    expect(await deliverDueWebhooks()).toBe(0);                                                  // nothing is sent twice
  });
  it("the log writer itself emits: a written line becomes a delivery, a failing hook never fails the log", async () => {
    await createEndpoint(userId, { url: "https://hooks.example.com/a", events: ["post.failed", "post.scheduled", "account.needs_reconnect"] });
    installWebhookEmitter();
    const failed = await post("failed", { error: "The network said no." });
    const queued = await post("queued", { scheduled_at: new Date(Date.now() + 86_400_000) });
    await socialLog({ userId, businessId: null, postId: failed, action: "post.failed", status: "error", detail: "The network said no." });
    await socialLog({ userId, businessId: null, postId: queued, action: "post.approved", status: "ok" });
    await socialLog({ userId, businessId: null, action: "account.needs_reconnect", status: "error", account: "Flour & Salt", platform: "facebook", detail: "Sign in again." });
    await vi.waitFor(async () => expect((await deliveries()).map((d) => d.event).sort()).toEqual(["account.needs_reconnect", "post.failed", "post.scheduled"]));
    await deliverDueWebhooks();
    const bodies = sent.map((s) => JSON.parse(s.body));
    expect(bodies.find((b) => b.event === "account.needs_reconnect").data.account).toEqual({ name: "Flour & Salt", platform: "facebook", businessId: null, detail: "Sign in again." });
    expect(bodies.find((b) => b.event === "post.failed").data.post.error).toBe("The network said no.");
    logDeps.onWritten = () => { throw new Error("hook exploded"); };
    await expect(socialLog({ userId, businessId: null, action: "post.note", status: "info" })).resolves.toBeUndefined();
  });
  it("retries on the schedule and gives up after the sixth attempt", async () => {
    await createEndpoint(userId, { url: "https://hooks.example.com/down", events: ["post.published"] });
    answer = () => 503;
    const id = await post("published");
    await emitFromLog({ userId, businessId: null, postId: id, action: "post.published", status: "ok" });
    const waits: number[] = [];
    for (let attempt = 1; attempt <= WEBHOOK_MAX_ATTEMPTS; attempt++) {
      expect(await deliverDueWebhooks()).toBe(1);
      const [d] = await deliveries();
      expect(d.attempt).toBe(attempt);
      expect(d).toMatchObject({ statusCode: 503, error: "Answered 503." });
      if (attempt < WEBHOOK_MAX_ATTEMPTS) { expect(d.state).toBe("pending"); waits.push(new Date(d.nextAt).getTime() - clock); await makeDue(); }
      else expect(d).toMatchObject({ state: "failed", nextAt: null });
    }
    expect(waits).toEqual([...WEBHOOK_RETRY_MS]);
    expect(await deliverDueWebhooks()).toBe(0);
    expect(sent).toHaveLength(6);
    expect(new Set(sent.map((s) => s.headers["ConstructHUB-Delivery"])).size).toBe(1);         // the same delivery id on every retry
  });
  it("a retry that succeeds clears the failure count", async () => {
    const { endpoint } = await createEndpoint(userId, { url: "https://hooks.example.com/flaky", events: ["post.published"] });
    answer = () => 500;
    await emitFromLog({ userId, businessId: null, postId: await post("published"), action: "post.published", status: "ok" });
    await deliverDueWebhooks();
    expect((await endpointRow(endpoint.id)).failures).toBe(1);
    answer = () => 200; await makeDue();
    await deliverDueWebhooks();
    expect(await endpointRow(endpoint.id)).toMatchObject({ failures: 0, enabled: true });
    expect((await deliveries())[0]).toMatchObject({ state: "delivered", attempt: 2 });
  });
  it(`switches an endpoint off after ${WEBHOOK_DISABLE_AFTER} failures in a row, says so in the log, and stops sending`, async () => {
    const { endpoint } = await createEndpoint(userId, { url: "https://hooks.example.com/dead", events: ["post.published"] });
    const good = await createEndpoint(userId, { url: "https://hooks.example.com/alive", events: ["post.published"] });
    answer = (url) => (url.endsWith("/dead") ? 500 : 200);
    for (let i = 0; i < WEBHOOK_DISABLE_AFTER; i++) {
      expect((await endpointRow(endpoint.id)).enabled).toBe(true);
      await emitFromLog({ userId, businessId: null, postId: await post("published"), action: "post.published", status: "ok" });
      await deliverDueWebhooks();
    }
    const row = await endpointRow(endpoint.id);
    expect(row).toMatchObject({ enabled: false, failures: WEBHOOK_DISABLE_AFTER });
    expect(row.disabled_reason).toMatch(/Switched off after 10 failed deliveries in a row. Last answer: Answered 500\./);
    expect((await endpointRow(good.endpoint.id)).enabled).toBe(true);                             // the healthy endpoint is untouched
    const { rows: log } = await pool.query("SELECT status,detail FROM social_log WHERE user_id=$1 AND action='webhook.disabled'", [userId]);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ status: "error" });
    expect(log[0].detail).toMatch(/^hooks\.example\.com · Switched off after 10/);
    expect((await deliveries()).filter((d) => d.endpointId === endpoint.id && d.state === "pending")).toEqual([]);   // its waiting retries are cancelled
    const before = sent.length;
    await emitFromLog({ userId, businessId: null, postId: await post("published"), action: "post.published", status: "ok" });
    await makeDue(); await deliverDueWebhooks();
    expect(sent.slice(before).map((s) => s.url)).toEqual(["https://hooks.example.com/alive"]);
    // Its owner turns it back on: the count starts again.
    expect((await updateEndpoint(userId, endpoint.id, { enabled: true })).endpoint).toMatchObject({ enabled: true, failures: 0, disabledReason: null });
  });
  it("a delivery whose host now resolves to a private address is not sent and counts as a failure", async () => {
    const { endpoint } = await createEndpoint(userId, { url: "https://moved.example.com/hook", events: ["post.published"] });
    webhookDeps.resolve = async () => [{ address: "192.168.7.7", family: 4 }];
    await emitFromLog({ userId, businessId: null, postId: await post("published"), action: "post.published", status: "ok" });
    await deliverDueWebhooks();
    expect(sent).toEqual([]);
    expect((await deliveries())[0]).toMatchObject({ state: "pending", attempt: 1, statusCode: null });
    expect((await deliveries())[0].error).toMatch(/private network/);
    expect((await endpointRow(endpoint.id)).failures).toBe(1);
  });
  it("sends a test event once, shows it in the deliveries, and a failed test never counts toward switching off", async () => {
    const { endpoint, secret } = await createEndpoint(userId, { url: "https://hooks.example.com/test", events: ["post.published"] });
    expect(await sendTestEvent(userId, endpoint.id)).toMatchObject({ ok: true, statusCode: 200, error: null });
    expect(JSON.parse(sent[0].body)).toMatchObject({ event: "test" });
    expect(sent[0].headers["ConstructHUB-Event"]).toBe("test");
    expect(verifyWebhookSignature(secret, sent[0].body, sent[0].headers["ConstructHUB-Signature"], clock)).toBe(true);
    answer = () => 404;
    expect(await sendTestEvent(userId, endpoint.id)).toMatchObject({ ok: false, statusCode: 404 });
    expect((await deliveries()).map((d) => [d.event, d.state, d.attempt]).sort()).toEqual([["test", "delivered", 1], ["test", "failed", 1]]);
    expect((await endpointRow(endpoint.id)).failures).toBe(0);
    expect(await deliverDueWebhooks()).toBe(0);                                                   // a failed test is not retried
    await expect(sendTestEvent(otherId, endpoint.id)).rejects.toBeTruthy();
  });
  it("rotating the secret makes the old one useless at once", async () => {
    const { endpoint, secret } = await createEndpoint(userId, { url: "https://hooks.example.com/rotate", events: ["post.published"] });
    const next = (await rotateSecret(userId, endpoint.id)).secret;
    expect(next).not.toBe(secret);
    await sendTestEvent(userId, endpoint.id);
    const h = sent[0].headers;
    expect(verifyWebhookSignature(next, sent[0].body, h["ConstructHUB-Signature"], clock)).toBe(true);
    expect(verifyWebhookSignature(secret, sent[0].body, h["ConstructHUB-Signature"], clock)).toBe(false);
  });
  it("nothing is queued once the plan no longer has API access", async () => {
    await createEndpoint(userId, { url: "https://hooks.example.com/a", events: ["post.published"] });
    webhookDeps.apiEnabled = async () => false;
    expect(await emitFromLog({ userId, businessId: null, postId: await post("published"), action: "post.published", status: "ok" })).toBe(0);
    expect(await deliveries()).toEqual([]);
  });
});
