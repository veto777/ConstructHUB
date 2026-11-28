/**
 * Outbound webhooks: ConstructHUB calls the customer's own server when something happens to their social posts.
 *
 *   post.published · post.failed · post.scheduled · account.needs_reconnect
 *
 * An account (user) registers up to 5 HTTPS endpoints and picks events for each. Who may: the same accounts that may
 * use the public API (server/account/api-key-routes.ts apiAllowance — Pro and above).
 *
 * WHERE EVENTS COME FROM. Every change to a post is already written to Social Media → Logs (./log.ts). The log
 * writer tells us about each line it actually wrote (logDeps.onWritten, installed by installWebhookEmitter), and the
 * lines that are events become deliveries. So an event is emitted from the same place the change is logged, for the
 * page, the worker and the public API alike, and a log line the writer skipped as a repeat is not sent twice either.
 *
 * DELIVERY. One row per endpoint per event in social_webhook_deliveries. The social worker's tick starts
 * deliverDueWebhooks() without waiting for it: it has its own "already running" flag, catches everything, and can
 * never slow or fail publishing. A delivery is a POST with a JSON body:
 *
 *   { "id": "<event uuid>", "event": "post.published", "created": "2026-11-14T12:00:00.000Z", "data": { "post": {…} } }
 *
 *   ConstructHUB-Event:      post.published
 *   ConstructHUB-Delivery:   <delivery id — the same on every retry of this delivery>
 *   ConstructHUB-Signature:  t=<unix seconds of this attempt>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with the endpoint's signing secret>
 *
 * The same header and scheme the CRM's webhooks use (server/crm/integrations.ts), so one check serves both. To
 * verify: take t and v1 from the header, compute the HMAC over t, a dot and the raw request body, compare in
 * constant time, and refuse a t more than five minutes old (verifyWebhookSignature below is that check).
 * Any 2xx within 10 seconds is success. Anything else is retried after 1 min, 5 min, 30 min, 2 h and 12 h, then
 * given up. 10 failed attempts in a row switch the endpoint off (a log line, and the status on the page) until its
 * owner turns it back on.
 *
 * SAFETY. The address is the customer's, so: HTTPS only, port 443, no credentials in the URL; the host is resolved on
 * every attempt and refused unless every address is public (no loopback, private, link-local or metadata ranges);
 * the checked address is pinned into the socket, so a second DNS answer cannot redirect it; a redirect is never
 * followed (a 3xx is a failed attempt); the response body is not kept. The signing secret is stored encrypted
 * (./client.ts encryptKey) and shown once, when it is made or rotated. A payload never carries a token.
 *
 * No AI here or below.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import { z } from "zod";
import { pool } from "../db";
import { publicIP } from "../sitescan/http";
import { getEntitlements } from "../entitlements";
import { apiAllowance, cheapestApiPlan } from "../account/api-key-routes";
import { decryptKey, encryptKey, SocialError } from "./client";
import { logDeps, socialLog, snippet, type SocialLogEntry } from "./log";

export const WEBHOOK_EVENTS = ["post.published", "post.failed", "post.scheduled", "account.needs_reconnect"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
export const WEBHOOK_MAX_ENDPOINTS = 5;
export const WEBHOOK_TIMEOUT_MS = 10_000;
/** After the first attempt: 1 min, 5 min, 30 min, 2 h, 12 h. Six attempts in all. */
export const WEBHOOK_RETRY_MS = [60_000, 300_000, 1_800_000, 7_200_000, 43_200_000] as const;
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_MS.length + 1;
/** Failed attempts in a row (across events) before an endpoint is switched off. */
export const WEBHOOK_DISABLE_AFTER = 10;
export const WEBHOOK_KEEP_DAYS = 30;
export const SIGNATURE_TOLERANCE_S = 300;

// ── Signing ────────────────────────────────────────────────────────────────────────────────────────────────────
export const newSigningSecret = () => `whsec_${randomBytes(32).toString("base64url")}`;
/** The ConstructHUB-Signature value for a body sent at `timestamp` (unix seconds). */
export function signWebhook(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}
/** What a receiver does: t and v1 from the header, the same HMAC, a constant-time comparison, and a t no more than five minutes off. */
export function verifyWebhookSignature(secret: string, body: string, header: string | undefined, nowMs = Date.now(), toleranceS = SIGNATURE_TOLERANCE_S): boolean {
  const m = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header ?? "");
  if (!m || Math.abs(nowMs / 1000 - Number(m[1])) > toleranceS) return false;
  const want = Buffer.from(signWebhook(secret, Number(m[1]), body)), got = Buffer.from(m[0]);
  return want.length === got.length && timingSafeEqual(want, got);
}

// ── The address ────────────────────────────────────────────────────────────────────────────────────────────────
/** An endpoint address we are willing to call: public-looking HTTPS on 443, no credentials. Throws the reason. Pure. */
export function webhookUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new SocialError("Enter the full address of your endpoint, starting with https://"); }
  if (u.protocol !== "https:") throw new SocialError("A webhook address must start with https://");
  if (u.username || u.password) throw new SocialError("Leave the user name and password out of the address; use the signing secret to check a call is ours.");
  if (u.port && u.port !== "443") throw new SocialError("A webhook address must use the standard HTTPS port (443).");
  if (raw.length > 2048) throw new SocialError("That address is too long.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|metadata)(\.|$)|\.(local|internal|localhost|home\.arpa)\.?$/i.test(host) || !host.includes(".") && !isIP(host) || (isIP(host) && !publicIP(host)))
    throw new SocialError("That address is on a private network. A webhook must be reachable from the internet.");
  u.hash = "";
  return u;
}
export type Address = { address: string; family: number };
export type WebhookAttempt = { ok: boolean; status: number | null; durationMs: number; error: string | null };
export type WebhookSend = (url: URL, address: Address, headers: Record<string, string>, body: string) => Promise<number>;
/** The real POST: the checked address pinned into the socket, 10 seconds, redirects never followed, the answer's body dropped. */
const httpsSend: WebhookSend = (url, address, headers, body) => new Promise((resolve, reject) => {
  const req = https.request(url, {
    method: "POST", agent: false, headers: { ...headers, "Content-Length": String(Buffer.byteLength(body)) },
    lookup: ((_host: any, options: any, cb: any) => (options?.all ? cb(null, [address]) : cb(null, address.address, address.family))) as any,
  }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); res.on("error", reject); });
  const timer = setTimeout(() => req.destroy(new Error("timeout")), WEBHOOK_TIMEOUT_MS);
  req.on("close", () => clearTimeout(timer));
  req.on("error", reject);
  req.end(body);
});
/** Tests swap the resolver, the transport and the clock: no real network, no waiting. */
export const webhookDeps = {
  resolve: (host: string): Promise<Address[]> => lookup(host, { all: true, verbatim: true }),
  send: httpsSend,
  now: () => Date.now(),
  apiEnabled: async (userId: number) => apiAllowance(await getEntitlements(userId)).apiEnabled,
};

/** One signed POST to one endpoint. Never throws: what happened comes back. */
export async function sendWebhook(rawUrl: string, secret: string, deliveryId: string, event: string, body: string): Promise<WebhookAttempt> {
  const started = webhookDeps.now();
  const done = (ok: boolean, status: number | null, error: string | null): WebhookAttempt => ({ ok, status, durationMs: Math.max(0, webhookDeps.now() - started), error });
  try {
    const url = webhookUrl(rawUrl), host = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await Promise.race([
      webhookDeps.resolve(host),
      new Promise<never>((_, reject) => { const t = setTimeout(() => reject(new Error("DNS timeout")), 5000); t.unref?.(); }),
    ]);
    if (!addresses.length || addresses.some((a) => !publicIP(a.address))) return done(false, null, "The address resolves to a private network; nothing was sent.");
    const timestamp = Math.floor(webhookDeps.now() / 1000);
    const status = await webhookDeps.send(url, addresses[0], {
      "Content-Type": "application/json", "User-Agent": "ConstructHUB-Webhooks/1.0",
      "ConstructHUB-Event": event, "ConstructHUB-Delivery": deliveryId, "ConstructHUB-Signature": signWebhook(secret, timestamp, body),
    }, body);
    if (status >= 200 && status < 300) return done(true, status, null);
    return done(false, status, status >= 300 && status < 400 ? `Answered ${status} (a redirect); redirects are not followed.` : `Answered ${status}.`);
  } catch (e) {
    const m = String((e as Error)?.message ?? "");
    return done(false, null, e instanceof SocialError ? e.message : /timeout/i.test(m) ? "No answer within 10 seconds." : /ENOTFOUND|EAI_AGAIN|DNS/i.test(m) ? "The address could not be found." : /cert|TLS|SSL/i.test(m) ? "The secure connection failed (certificate)." : "Could not connect.");
  }
}

/** When attempt number `attempt` (1 = the first) has failed: when to try again, or null when that was the last. */
export function nextRetryAt(attempt: number, nowMs: number): Date | null {
  const wait = WEBHOOK_RETRY_MS[attempt - 1];
  return wait === undefined ? null : new Date(nowMs + wait);
}

// ── Endpoints (the settings page) ──────────────────────────────────────────────────────────────────────────────
export const endpointInput = z.object({
  url: z.string().trim().min(1).max(2048),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1, "Choose at least one event.").max(WEBHOOK_EVENTS.length).refine((e) => new Set(e).size === e.length, "Choose each event once."),
}).strict();
const COLS = "id,url,events,enabled,disabled_reason,failures,last_success_at,last_failure_at,created_at";
const endpointView = (r: any) => ({ id: r.id, url: r.url, events: r.events, enabled: r.enabled, disabledReason: r.disabled_reason, failures: r.failures,
  lastSuccessAt: r.last_success_at, lastFailureAt: r.last_failure_at, createdAt: r.created_at });

/** The API-access gate, as a 402 the page shows as a plan card. */
export class WebhookPlanRequired extends Error { constructor(public requiredPlan = cheapestApiPlan()) { super("plan_required"); } }
export async function requireWebhookAccess(userId: number) {
  if (!(await webhookDeps.apiEnabled(userId))) throw new WebhookPlanRequired();
}
/** The address must also resolve to the public internet right now (said at the form, not discovered at the first event). */
async function checkResolves(url: URL) {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return;
  let addresses: Address[];
  try { addresses = await webhookDeps.resolve(host); } catch { throw new SocialError("We couldn’t find that address. Check the host name."); }
  if (!addresses.length || addresses.some((a) => !publicIP(a.address))) throw new SocialError("That address is on a private network. A webhook must be reachable from the internet.");
}
export async function listEndpoints(userId: number) {
  const { rows } = await pool.query(`SELECT ${COLS} FROM social_webhook_endpoints WHERE user_id=$1 ORDER BY created_at,id`, [userId]);
  return { endpoints: rows.map(endpointView), events: WEBHOOK_EVENTS, max: WEBHOOK_MAX_ENDPOINTS, apiEnabled: await webhookDeps.apiEnabled(userId) };
}
/** Register an endpoint. The signing secret is in this answer and never again. */
export async function createEndpoint(userId: number, raw: unknown) {
  await requireWebhookAccess(userId);
  const input = endpointInput.parse(raw);
  const url = webhookUrl(input.url);
  await checkResolves(url);
  const secret = newSigningSecret();
  // The count and the insert are one statement, so two tabs cannot both add a sixth.
  const { rows: [row] } = await pool.query(
    `INSERT INTO social_webhook_endpoints(id,user_id,url,events,secret_enc) SELECT $1,$2,$3,$4,$5
     WHERE (SELECT count(*) FROM social_webhook_endpoints WHERE user_id=$2) < $6 RETURNING ${COLS}`,
    [randomUUID(), userId, url.href, input.events, encryptKey(secret, userId), WEBHOOK_MAX_ENDPOINTS]);
  if (!row) throw new SocialError(`An account can have up to ${WEBHOOK_MAX_ENDPOINTS} webhook endpoints. Delete one to add another.`, 409);
  await socialLog({ userId, businessId: null, action: "webhook.created", status: "ok", detail: `${url.host} · ${input.events.join(", ")}` });
  return { endpoint: endpointView(row), secret };
}
const idParam = z.string().uuid();
async function owned(userId: number, id: string) {
  const { rows: [row] } = await pool.query("SELECT * FROM social_webhook_endpoints WHERE id=$1 AND user_id=$2", [idParam.parse(id), userId]);
  if (!row) throw new SocialError("Webhook endpoint not found", 404);
  return row;
}
/** Change the address or the events, or switch the endpoint on or off (on again clears the failure count). */
export async function updateEndpoint(userId: number, id: string, raw: unknown) {
  await requireWebhookAccess(userId);
  const input = endpointInput.partial().extend({ enabled: z.boolean().optional() }).strict().parse(raw);
  const row = await owned(userId, id);
  const url = input.url === undefined ? null : webhookUrl(input.url);
  if (url) await checkResolves(url);
  const { rows: [next] } = await pool.query(
    `UPDATE social_webhook_endpoints SET url=COALESCE($3,url),events=COALESCE($4,events),enabled=COALESCE($5,enabled),
       failures=CASE WHEN $5 IS TRUE THEN 0 ELSE failures END,disabled_reason=CASE WHEN $5 IS TRUE THEN NULL WHEN $5 IS FALSE THEN 'Switched off by you' ELSE disabled_reason END,updated_at=now()
     WHERE id=$1 AND user_id=$2 RETURNING ${COLS}`, [row.id, userId, url?.href ?? null, input.events ?? null, input.enabled ?? null]);
  if (input.enabled === false) await pool.query("UPDATE social_webhook_deliveries SET state='cancelled',error='The endpoint was switched off.',updated_at=now() WHERE endpoint_id=$1 AND state='pending'", [row.id]);
  return { endpoint: endpointView(next) };
}
/** A new signing secret; the old one stops working at once. Shown once. */
export async function rotateSecret(userId: number, id: string) {
  await requireWebhookAccess(userId);
  const row = await owned(userId, id);
  const secret = newSigningSecret();
  await pool.query("UPDATE social_webhook_endpoints SET secret_enc=$3,updated_at=now() WHERE id=$1 AND user_id=$2", [row.id, userId, encryptKey(secret, userId)]);
  await socialLog({ userId, businessId: null, action: "webhook.secret_rotated", status: "ok", detail: new URL(row.url).host });
  return { secret };
}
export async function deleteEndpoint(userId: number, id: string) {
  const row = await owned(userId, id);
  await pool.query("DELETE FROM social_webhook_endpoints WHERE id=$1 AND user_id=$2", [row.id, userId]);
  await socialLog({ userId, businessId: null, action: "webhook.deleted", status: "ok", detail: new URL(row.url).host });
  return { ok: true };
}
/** The latest deliveries of the account, newest first: what was sent where, the answer, how long it took, which attempt. */
export async function listDeliveries(userId: number, limit = 50) {
  const { rows } = await pool.query(
    `SELECT d.id,d.endpoint_id,e.url,d.event,d.state,d.attempt,d.status_code,d.duration_ms,d.error,d.next_at,d.created_at,d.updated_at
     FROM social_webhook_deliveries d JOIN social_webhook_endpoints e ON e.id=d.endpoint_id WHERE d.user_id=$1 ORDER BY d.created_at DESC,d.id LIMIT $2`, [userId, Math.min(Math.max(limit, 1), 100)]);
  return { deliveries: rows.map((d) => ({ id: d.id, endpointId: d.endpoint_id, url: d.url, event: d.event, state: d.state, attempt: d.attempt, statusCode: d.status_code,
    durationMs: d.duration_ms, error: d.error, nextAt: d.state === "pending" ? d.next_at : null, createdAt: d.created_at, updatedAt: d.updated_at })) };
}

// ── Events ─────────────────────────────────────────────────────────────────────────────────────────────────────
export function eventBody(event: string, data: Record<string, unknown>, now = new Date()) {
  return { id: randomUUID(), event, created: now.toISOString(), data };
}
/** A stored post as an event carries it: what was posted where and what became of it. No target ids, no tokens. */
export function postEventData(p: any, businessName?: string | null) {
  const content = p.payload?.post?.content ?? {};
  return { post: {
    id: p.id, businessId: p.business_id ?? null, businessName: businessName ?? null, requestId: p.request_id, platform: content.platform ?? null,
    accountId: p.payload?.post?.accountId ?? null, text: content.text ?? null, mediaUrls: Array.isArray(content.mediaUrls) ? content.mediaUrls : [],
    state: p.state, scheduledAt: p.scheduled_at ?? null, publicUrl: p.public_url ?? null, error: p.error ?? null, source: p.source ?? null,
    createdAt: p.created_at, updatedAt: p.updated_at,
  } };
}
/** Which event a written log line is, if any. A draft approved for a later time is scheduled then. Pure. */
export function eventOfLog(action: string, post?: { state?: string; scheduled_at?: Date | string | null } | null, nowMs = Date.now()): WebhookEvent | null {
  if (action === "post.published" || action === "post.failed" || action === "post.scheduled" || action === "account.needs_reconnect") return action;
  if (action === "post.approved" && post?.state === "queued" && post.scheduled_at && new Date(post.scheduled_at).getTime() > nowMs) return "post.scheduled";
  return null;
}
/** Queue one event for every enabled endpoint of the account that asked for it. Returns how many deliveries were made. */
export async function enqueueEvent(userId: number, event: WebhookEvent, data: () => Promise<Record<string, unknown> | null>): Promise<number> {
  const { rows: endpoints } = await pool.query("SELECT id FROM social_webhook_endpoints WHERE user_id=$1 AND enabled AND $2=ANY(events)", [userId, event]);
  if (!endpoints.length || !(await webhookDeps.apiEnabled(userId))) return 0;
  const payload = await data();
  if (!payload) return 0;
  const body = eventBody(event, payload, new Date(webhookDeps.now()));
  for (const e of endpoints)
    await pool.query("INSERT INTO social_webhook_deliveries(id,endpoint_id,user_id,event,payload) VALUES($1,$2,$3,$4,$5)", [randomUUID(), e.id, userId, event, JSON.stringify(body)]);
  return endpoints.length;
}
/** A log line that was written → its event, if it is one. Never throws (the log writer does not wait for it). */
export async function emitFromLog(e: SocialLogEntry): Promise<number> {
  try {
    if (!/^(post\.(published|failed|scheduled|approved)|account\.needs_reconnect)$/.test(e.action)) return 0;
    if (e.action === "account.needs_reconnect")
      return await enqueueEvent(e.userId, "account.needs_reconnect", async () => ({ account: { name: e.account ?? null, platform: e.platform ?? null, businessId: e.businessId ?? null, detail: e.detail ?? null } }));
    if (!e.postId) return 0;
    const { rows: [p] } = await pool.query("SELECT p.*,l.business_name FROM social_posts p LEFT JOIN business_locations l ON l.id=p.business_id WHERE p.id=$1 AND p.user_id=$2", [e.postId, e.userId]);
    const event = p ? eventOfLog(e.action, p, webhookDeps.now()) : null;
    if (!event) return 0;
    return await enqueueEvent(e.userId, event, async () => postEventData(p, p.business_name));
  } catch (err) {
    console.warn("[social] webhook event not queued:", (err as Error)?.message);
    return 0;
  }
}
/** Tell the log writer to hand us every line it writes. Called where routes are registered and where the worker starts. */
export function installWebhookEmitter() {
  logDeps.onWritten = (e) => { void emitFromLog(e); };
}

// ── Delivery ───────────────────────────────────────────────────────────────────────────────────────────────────
type Claimed = { id: string; endpoint_id: string; user_id: number; event: string; payload: any; attempt: number; url: string; secret_enc: string };
/** Record one attempt's outcome on the delivery and on its endpoint; switch the endpoint off after too many failures in a row. */
async function settle(d: Claimed, r: WebhookAttempt, retry: boolean) {
  const attempt = d.attempt + 1, now = webhookDeps.now();
  const next = r.ok || !retry ? null : nextRetryAt(attempt, now);
  await pool.query(
    "UPDATE social_webhook_deliveries SET state=$2,attempt=$3,status_code=$4,duration_ms=$5,error=$6,next_at=COALESCE($7,next_at),updated_at=now() WHERE id=$1",
    [d.id, r.ok ? "delivered" : next ? "pending" : "failed", attempt, r.status, r.durationMs, r.error, next]);
  if (r.ok) { await pool.query("UPDATE social_webhook_endpoints SET failures=0,last_success_at=now() WHERE id=$1", [d.endpoint_id]); return; }
  if (!retry) { await pool.query("UPDATE social_webhook_endpoints SET last_failure_at=now() WHERE id=$1", [d.endpoint_id]); return; }
  const { rows: [e] } = await pool.query("UPDATE social_webhook_endpoints SET failures=failures+1,last_failure_at=now() WHERE id=$1 RETURNING failures,enabled,url", [d.endpoint_id]);
  if (e?.enabled && e.failures >= WEBHOOK_DISABLE_AFTER) {
    const reason = `Switched off after ${e.failures} failed deliveries in a row. Last answer: ${r.error ?? "none"}`;
    await pool.query("UPDATE social_webhook_endpoints SET enabled=false,disabled_reason=$2,updated_at=now() WHERE id=$1", [d.endpoint_id, reason]);
    await pool.query("UPDATE social_webhook_deliveries SET state='cancelled',error='The endpoint was switched off after repeated failures.',updated_at=now() WHERE endpoint_id=$1 AND state='pending'", [d.endpoint_id]);
    console.warn(`[social] webhook endpoint ${d.endpoint_id} (user ${d.user_id}) switched off after ${e.failures} consecutive failures`);
    await socialLog({ userId: d.user_id, businessId: null, action: "webhook.disabled", status: "error", detail: `${new URL(e.url).host} · ${snippet(reason, 300)}` });
  }
}
async function attemptDelivery(d: Claimed, retry = true): Promise<WebhookAttempt> {
  let r: WebhookAttempt;
  try { r = await sendWebhook(d.url, decryptKey(d.secret_enc, d.user_id), d.id, d.event, JSON.stringify(d.payload)); }
  catch { r = { ok: false, status: null, durationMs: 0, error: "The signing secret could not be read. Rotate it." }; }
  await settle(d, r, retry);
  return r;
}
let delivering = false, prunedAt = 0;
/**
 * Send what is due (20 deliveries a run, 5 at a time). A claim pushes next_at two minutes on, so a process that dies
 * mid-send leaves the delivery to be picked up again and two workers never send the same one. Never throws.
 */
export async function deliverDueWebhooks(): Promise<number> {
  if (delivering) return 0;
  delivering = true;
  try {
    const { rows } = await pool.query(
      `UPDATE social_webhook_deliveries d SET next_at=now()+interval '2 minutes',updated_at=now() FROM social_webhook_endpoints e
       WHERE e.id=d.endpoint_id AND d.id IN (SELECT id FROM social_webhook_deliveries WHERE state='pending' AND next_at<=now() ORDER BY next_at LIMIT 20 FOR UPDATE SKIP LOCKED)
       RETURNING d.id,d.endpoint_id,d.user_id,d.event,d.payload,d.attempt,e.url,e.secret_enc,e.enabled`);
    const due = rows.filter((r) => r.enabled) as Claimed[];
    for (let i = 0; i < due.length; i += 5) await Promise.all(due.slice(i, i + 5).map((d) => attemptDelivery(d).catch((e) => console.warn("[social] webhook delivery:", (e as Error)?.message))));
    if (Date.now() - prunedAt > 3_600_000) {
      prunedAt = Date.now();
      await pool.query("DELETE FROM social_webhook_deliveries WHERE created_at<now()-make_interval(days => $1::int)", [WEBHOOK_KEEP_DAYS]);
    }
    return due.length;
  } catch (e) {
    console.warn("[social] webhook deliveries:", (e as Error)?.message);
    return 0;
  } finally {
    delivering = false;
  }
}
/** "Send test event": one signed call now, with a sample post. One attempt, and it never counts toward switching the endpoint off. */
export async function sendTestEvent(userId: number, id: string) {
  await requireWebhookAccess(userId);
  const row = await owned(userId, id);
  const body = eventBody("test", { message: "This is a test event from ConstructHUB. Nothing was posted.", post: { id: randomUUID(), platform: "facebook", text: "A sample post", mediaUrls: [], state: "published", publicUrl: "https://example.com/sample-post", error: null } }, new Date(webhookDeps.now()));
  const deliveryId = randomUUID();
  await pool.query("INSERT INTO social_webhook_deliveries(id,endpoint_id,user_id,event,payload,next_at) VALUES($1,$2,$3,'test',$4,now()+interval '2 minutes')", [deliveryId, row.id, userId, JSON.stringify(body)]);
  const r = await attemptDelivery({ id: deliveryId, endpoint_id: row.id, user_id: userId, event: "test", payload: body, attempt: 0, url: row.url, secret_enc: row.secret_enc }, false);
  return { ok: r.ok, statusCode: r.status, durationMs: r.durationMs, error: r.error };
}
