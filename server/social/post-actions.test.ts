/**
 * Posts → Retry / Duplicate / Move to drafts / Delete, Social Media → Logs, and Accounts health + "Disconnect this
 * account". The pure rules run everywhere; the rest runs the real queue, worker and ConstructHUB Direct client
 * against a fake Meta and the local development database (never production: the same guard as social.test.ts).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { pool } from "../db";
import { postPayload, destinationSchema } from "../../shared/social";
import { POST_ACTION_STATES, UNCERTAIN_NEEDS_CONFIRM, changePost, composerDestination, createPosts, deletePostRow, duplicateSource, nativeRefresh, retryFailed, submissionKey, workerUser } from "./service";
import { accountStatus, accountsHealth, disconnectAccount } from "./accounts";
import { listSocialLog, logDeps, pruneSocialLog, resetSocialLogPrune, socialLog, tenantOwner } from "./log";
import { postActionBody } from "./routes";
import { NATIVE_MARK, NativeClient, nativeDeps, nativeFinalize, removeNativeAccounts, savePending } from "./native";
import { tenantFor } from "./outstand";
import { encryptKey } from "./client";
vi.mock("../email", () => ({ sendWithFallback: vi.fn(async () => ({})) }));

const realQuery = logDeps.query;
afterEach(() => { logDeps.query = realQuery; });

describe("the idempotency identity of a submission", () => {
  it("is the post's id on a first send and changes with every retry", () => {
    const id = "6f1c1f0e-2c40-4d7a-9a55-0f3f5a1f0c11";
    expect(submissionKey(id, 0)).toBe(id);          // posts in flight before the attempt counter keep their submission
    expect(submissionKey(id, null)).toBe(id);
    expect(submissionKey(id, 1)).toBe(`${id}:r1`);
    expect(submissionKey(id, 2)).not.toBe(submissionKey(id, 1));
    expect(submissionKey(id, 12).length).toBeLessThanOrEqual(200); // native idem_key and Outstand's header both keep it whole
  });
  it("names the states each action starts from", () => {
    expect(POST_ACTION_STATES.retry).toEqual(["failed", "uncertain"]);
    expect(POST_ACTION_STATES.to_draft).toEqual(["queued", "failed", "uncertain", "cancelled"]);
    for (const a of Object.values(POST_ACTION_STATES)) for (const s of ["submitting", "submitted", "published"]) expect(a).not.toContain(s);
  });
  it("accepts the new actions on POST /posts/:id/action and nothing unknown", () => {
    expect(postActionBody.parse({ action: "retry", confirmDuplicate: true })).toMatchObject({ action: "retry", confirmDuplicate: true });
    expect(postActionBody.parse({ action: "to_draft" }).action).toBe("to_draft");
    expect(postActionBody.safeParse({ action: "delete" }).success).toBe(false);
    expect(postActionBody.safeParse({ action: "retry", force: true }).success).toBe(false);
  });
});

describe("Duplicate: a stored post back into the composer's shape", () => {
  const round = (d: any, media: string[] = []) => composerDestination(postPayload(destinationSchema.parse(d), "Text", media));
  it("keeps pages, boards, titles and the TikTok choices", () => {
    expect(round({ accountId: "a1", platform: "facebook", pageId: "p1" })).toMatchObject({ accountId: "a1", platform: "facebook", pageId: "p1" });
    expect(round({ accountId: "a2", platform: "reddit", boardId: "roofing", title: "New roof" })).toMatchObject({ boardId: "roofing", title: "New roof" });
    expect(round({ accountId: "a3", platform: "tumblr", boardId: "blog1" })).toMatchObject({ boardId: "blog1" });
    expect(round({ accountId: "a4", platform: "pinterest", boardId: "b9", title: "Pin" }, ["https://example.com/a.jpg"])).toMatchObject({ boardId: "b9", title: "Pin" });
    expect(round({ accountId: "a5", platform: "youtube", title: "Video", privacy: "unlisted" }, ["https://example.com/a.mp4"])).toMatchObject({ title: "Video", privacy: "unlisted" });
    expect(round({ accountId: "a6", platform: "tiktok", tiktokPrivacy: "FOLLOWER_OF_CREATOR", allowComment: true, allowDuet: false, isBrandedContent: true, isYourBrand: true }, ["https://example.com/a.mp4"]))
      .toMatchObject({ tiktokPrivacy: "FOLLOWER_OF_CREATOR", allowComment: true, allowDuet: false, allowStitch: false, isBrandedContent: true, isYourBrand: true });
  });
  it("never invents a TikTok audience the post did not have", () => {
    expect(round({ accountId: "a6", platform: "tiktok" }, ["https://example.com/a.mp4"]).tiktokPrivacy).toBe("");
  });
});

describe("account health", () => {
  const now = Date.parse("2026-11-14T12:00:00Z"), day = 86_400_000;
  const base = { needsReconnect: false, expiresAt: null, hasRefresh: false, lastFailedAt: null, lastPublishedAt: null };
  it("needs_reconnect wins over everything", () => {
    expect(accountStatus({ ...base, needsReconnect: true, lastPublishedAt: new Date(now) }, now)).toBe("needs_reconnect");
  });
  it("expiring = ends within 7 days with no refresh token; an ended one needs reconnecting", () => {
    expect(accountStatus({ ...base, expiresAt: new Date(now + 3 * day) }, now)).toBe("expiring");
    expect(accountStatus({ ...base, expiresAt: new Date(now + 3 * day), hasRefresh: true }, now)).toBe("healthy");
    expect(accountStatus({ ...base, expiresAt: new Date(now + 30 * day) }, now)).toBe("healthy");
    expect(accountStatus({ ...base, expiresAt: new Date(now - 1) }, now)).toBe("needs_reconnect");
    expect(accountStatus({ ...base, expiresAt: new Date(now - day), hasRefresh: true }, now)).toBe("healthy"); // refreshed on next use
  });
  it("error = the latest post failed after the last one that went out", () => {
    expect(accountStatus({ ...base, lastFailedAt: new Date(now) }, now)).toBe("error");
    expect(accountStatus({ ...base, lastFailedAt: new Date(now), lastPublishedAt: new Date(now - day) }, now)).toBe("error");
    expect(accountStatus({ ...base, lastFailedAt: new Date(now - day), lastPublishedAt: new Date(now) }, now)).toBe("healthy");
  });
});

describe("the log writer", () => {
  it("knows whose log a tenant is", () => {
    expect(tenantOwner("chu12b34")).toEqual({ userId: 12, businessId: 34 });
    expect(tenantOwner("chu12b0")).toEqual({ userId: 12, businessId: null });
    expect(tenantOwner("someone-else")).toBeNull();
  });
  it("never throws: a log that cannot be written does not fail the action", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    logDeps.query = async () => { throw new Error("relation social_log does not exist"); };
    await expect(socialLog({ userId: 1, businessId: null, action: "post.published", status: "ok", detail: "x" })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    resetSocialLogPrune();
    await expect(pruneSocialLog()).resolves.toBe(0);
    warn.mockRestore();
  });
  it("caps what it stores and passes the dedupe window", async () => {
    const seen: unknown[][] = [];
    logDeps.query = async (_t, params) => { seen.push(params); return { rows: [] }; };
    await socialLog({ userId: 7, businessId: 3, action: "post.failed", status: "error", detail: "e".repeat(900), account: "n".repeat(400), dedupeMinutes: 30 });
    expect((seen[0][7] as string).length).toBe(500);
    expect((seen[0][3] as string).length).toBe(200);
    expect(seen[0][9]).toBe(30);
  });
  it("prunes at most once an hour", async () => {
    let deletes = 0;
    logDeps.query = async () => { deletes++; return { rows: [], rowCount: 4 }; };
    resetSocialLogPrune();
    const t = Date.parse("2026-11-14T00:00:00Z");
    expect(await pruneSocialLog(t)).toBe(4);
    expect(await pruneSocialLog(t + 59 * 60_000)).toBe(0);
    expect(await pruneSocialLog(t + 61 * 60_000)).toBe(4);
    expect(deletes).toBe(2);
  });
});

describe.skipIf(!process.env.DATABASE_URL)("post actions, logs and accounts (development database)", () => {
  let userId = 0, tenant = "", fb = "", ig = "";
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const realHttp = nativeDeps.http;
  afterEach(() => { nativeDeps.http = realHttp; });
  /** A fake Meta: every call is recorded; `answer` says what Graph returns. */
  function fakeMeta(answer: (path: string, method: string) => unknown) {
    const calls: { path: string; method: string }[] = [];
    nativeDeps.http = (async (url: any, init: any) => {
      const path = new URL(String(url)).pathname.replace(/^\/v\d+\.\d+\//, "");
      calls.push({ path, method: init?.method ?? "GET" });
      const r = answer(path, init?.method ?? "GET");
      return r instanceof Response ? r : ok(r);
    }) as any;
    return calls;
  }
  const row = async (id: string) => (await pool.query("SELECT * FROM social_posts WHERE id=$1", [id])).rows[0];
  const logs = async (postId?: string) => (await listSocialLog(userId, null, { limit: 100 })).items.filter((l: any) => !postId || l.post_id === postId);
  const due = (id: string) => pool.query("UPDATE social_posts SET due_at=now() WHERE id=$1", [id]);
  const video = "https://constructhub.us/api/files/social/t/media.mp4";
  const fbDest = () => ({ accountId: fb, platform: "facebook", pageId: fb });
  const igDest = () => ({ accountId: ig, platform: "instagram" });
  const request = (extra: any = {}) => ({ requestId: crypto.randomUUID(), text: "Fixture roof update", destinations: [fbDest()], ...extra });

  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/constructhub_dev(?:_[a-z0-9]+)?$/.test(url.pathname)) throw new Error("local development database required");
    process.env.SOCIAL_ENCRYPTION_KEY = "ab".repeat(32);
    const { ensureGrowthSchema } = await import("../growth-schema");
    const { ensureGbpSchema } = await import("../gbp/schema");
    const { ensureSocialSchema } = await import("./schema");
    const { ensureAccountEventsSchema } = await import("../account-events");
    await ensureGrowthSchema(); await ensureGbpSchema(); await ensureSocialSchema(); await ensureAccountEventsSchema();
    userId = (await pool.query("INSERT INTO users(email) VALUES('social-actions-'||gen_random_uuid()||'@example.invalid') RETURNING id")).rows[0].id;
    await pool.query("INSERT INTO subscriptions(user_id,plan,status) VALUES($1,'pro','active')", [userId]);
    tenant = tenantFor(userId, null);
    await pool.query("INSERT INTO social_connections(user_id,key_enc,accounts,business_id) VALUES($1,$2,'[]',NULL)", [userId, encryptKey(NATIVE_MARK + tenant, userId)]);
    const session = await savePending(tenant, userId, "facebook", [{ id: "9000001", name: "Fixture Page", token: "PAGE_TOKEN", picture: null, ig: { id: "9000002", username: "fixturegram", picture: null } }]);
    expect(await nativeFinalize(session, tenant, userId, ["9000001"])).toBe(2);
    const { accounts } = await nativeRefresh(userId, null);
    fb = accounts.find((a) => a.platform === "facebook")!.id; ig = accounts.find((a) => a.platform === "instagram")!.id;
  });
  afterAll(async () => {
    await removeNativeAccounts(tenant);
    await pool.query("DELETE FROM social_native_submissions WHERE tenant=$1", [tenant]);
    await pool.query("DELETE FROM subscriptions WHERE user_id=$1", [userId]);
    await pool.query("DELETE FROM users WHERE id=$1", [userId]); // social_posts, social_connections and social_log go with it
    await pool.end();
  });

  it("logs connecting an account", async () => {
    const l = await logs();
    expect(l.filter((x: any) => x.action === "account.connected").map((x: any) => `${x.platform}:${x.account}`).sort()).toEqual(["facebook:Fixture Page", "instagram:@fixturegram"]);
  });

  it("a retried failed post is really sent again, under a new idempotency key", async () => {
    let videoStatus = "error";
    const calls = fakeMeta((path, method) => path.endsWith("/videos") && method === "POST" ? { id: `V${calls.filter((c) => c.path.endsWith("/videos")).length}` }
      : { status: { video_status: videoStatus }, permalink_url: "/fixture/videos/2" });
    const [p] = await createPosts(userId, request({ mediaUrls: [video] }));
    await workerUser(userId);                      // submit
    await due(p.id); await workerUser(userId);     // status: Facebook could not process it
    let r = await row(p.id);
    expect(r).toMatchObject({ state: "failed", attempt: 0, error: "Facebook couldn't process the video" });
    const firstSubmission = r.submission_id;
    // The old key answers with the old, failed submission: this is why a retry needs a new identity.
    expect((await new NativeClient(tenant).submit(r.payload, submissionKey(r.id, 0))).submissionId).toBe(firstSubmission);
    expect(calls.filter((c) => c.path.endsWith("/videos") && c.method === "POST")).toHaveLength(1);

    r = await changePost(userId, p.id, "retry");
    expect(r).toMatchObject({ state: "queued", attempt: 1, submission_id: null, error: null, notified_at: null });
    videoStatus = "ready";
    await workerUser(userId);
    r = await row(p.id);
    expect(r.state).toBe("submitted");
    expect(r.submission_id).not.toBe(firstSubmission);
    expect(calls.filter((c) => c.path.endsWith("/videos") && c.method === "POST")).toHaveLength(2);
    const { rows: subs } = await pool.query("SELECT idem_key,stage FROM social_native_submissions WHERE tenant=$1 AND idem_key LIKE $2 ORDER BY created_at", [tenant, `${p.id}%`]);
    expect(subs.map((s) => s.idem_key)).toEqual([String(p.id), `${p.id}:r1`]);
    await due(p.id); await workerUser(userId);
    expect(await row(p.id)).toMatchObject({ state: "published", public_url: "https://www.facebook.com/fixture/videos/2" });
    await expect(changePost(userId, p.id, "retry")).rejects.toMatchObject({ status: 409 });
    await expect(deletePostRow(userId, p.id)).rejects.toMatchObject({ status: 409 });

    const actions = (await logs(p.id)).map((x: any) => x.action).reverse();
    expect(actions).toEqual(["post.queued", "post.submit", "post.failed", "post.retried", "post.submit", "post.published"]);
    const all = await logs(p.id);
    expect(all.find((x: any) => x.action === "post.failed")).toMatchObject({ status: "error", detail: "Facebook couldn't process the video", platform: "facebook", account: "Fixture Page" });
    expect(all.find((x: any) => x.action === "post.published")).toMatchObject({ status: "ok", detail: "https://www.facebook.com/fixture/videos/2", post_exists: true });
  });

  it("an unconfirmed post is only sent again after the duplicate warning was accepted", async () => {
    fakeMeta(() => ({ id: "9000001_1" }));
    const [p] = await createPosts(userId, request());
    await pool.query("UPDATE social_posts SET state='uncertain',error='Submission interrupted.' WHERE id=$1", [p.id]);
    await expect(changePost(userId, p.id, "retry")).rejects.toMatchObject({ status: 409, message: UNCERTAIN_NEEDS_CONFIRM });
    await expect(changePost(userId, p.id, "to_draft")).rejects.toMatchObject({ status: 409, message: UNCERTAIN_NEEDS_CONFIRM });
    expect((await row(p.id)).state).toBe("uncertain");
    expect(await changePost(userId, p.id, "retry", undefined, null, { confirmDuplicate: true })).toMatchObject({ state: "queued", attempt: 1 });
    await changePost(userId, p.id, "cancel");
  });

  it("retry all failed takes the failed posts and leaves the unconfirmed ones", async () => {
    const [a] = await createPosts(userId, request());
    const [b] = await createPosts(userId, request());
    await pool.query("UPDATE social_posts SET state='failed',error='The network refused it: nope' WHERE id=$1", [a.id]);
    await pool.query("UPDATE social_posts SET state='uncertain' WHERE id=$1", [b.id]);
    const { results } = await retryFailed(userId, null);
    expect(results).toEqual([{ id: a.id, ok: true }]);
    expect((await row(a.id)).state).toBe("queued");
    expect((await row(b.id)).state).toBe("uncertain");
    await changePost(userId, a.id, "cancel");
    await pool.query("DELETE FROM social_posts WHERE id=$1", [b.id]);
  });

  it("move to drafts keeps the content and the time, clears the error, and a later approval sends under a new key", async () => {
    const when = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const [p] = await createPosts(userId, request({ scheduledTime: when }));
    let r = await changePost(userId, p.id, "to_draft");
    expect(r).toMatchObject({ state: "draft", attempt: 0, error: null });
    expect(new Date(r.scheduled_at).toISOString()).toBe(when);
    expect(new Date(r.due_at).toISOString()).toBe(when);
    expect(r.payload).toEqual(p.payload);
    await pool.query("UPDATE social_posts SET state='failed',error='The network refused it: nope',submission_id='nat_old' WHERE id=$1", [p.id]);
    r = await changePost(userId, p.id, "to_draft");
    expect(r).toMatchObject({ state: "draft", attempt: 1, error: null, submission_id: null });
    await changePost(userId, p.id, "cancel");
    expect(await changePost(userId, p.id, "to_draft")).toMatchObject({ state: "draft", attempt: 1 });
    await pool.query("UPDATE social_posts SET state='published' WHERE id=$1", [p.id]);
    await expect(changePost(userId, p.id, "to_draft")).rejects.toMatchObject({ status: 409 });
    await pool.query("DELETE FROM social_posts WHERE id=$1", [p.id]);
  });

  it("deletes drafts, cancelled and failed posts for good, and nothing else", async () => {
    const [d] = await createPosts(userId, request({ draft: true }));
    const [q] = await createPosts(userId, request());
    await expect(deletePostRow(userId, q.id)).rejects.toMatchObject({ status: 409 });
    await expect(deletePostRow(userId + 1_000_000, d.id)).rejects.toMatchObject({ status: 404 });
    expect(await deletePostRow(userId, d.id)).toEqual({ ok: true });
    expect(await row(d.id)).toBeUndefined();
    await changePost(userId, q.id, "cancel");
    expect(await deletePostRow(userId, q.id)).toEqual({ ok: true });
    const gone = (await logs(d.id)).find((x: any) => x.action === "post.deleted");
    expect(gone).toMatchObject({ post_exists: false, status: "ok" });   // the history outlives the row
  });

  it("duplicate returns the whole composition: text, media, every destination and each network's wording", async () => {
    const photo = "https://constructhub.us/api/files/social/t/media.jpg";
    const posts = await createPosts(userId, request({ destinations: [fbDest(), igDest()], tweaks: { instagram: "Instagram wording" }, mediaUrls: [photo], draft: true }));
    const igRow = posts.find((p) => p.payload.post.content.platform === "instagram")!;
    const fbRow = posts.find((p) => p.payload.post.content.platform === "facebook")!;
    const fromFb = await duplicateSource(userId, fbRow.id);
    expect(fromFb).toMatchObject({ text: "Fixture roof update", tweaks: { instagram: "Instagram wording" }, mediaUrls: [photo] });
    expect(fromFb.destinations.map((d) => `${d.platform}:${d.accountId}:${d.pageId ?? ""}`)).toEqual([`facebook:${fb}:${fb}`, `instagram:${ig}:`]);
    const fromIg = await duplicateSource(userId, igRow.id);
    expect(fromIg).toMatchObject({ text: "Instagram wording", tweaks: { facebook: "Fixture roof update" } });
    expect(await row(fbRow.id)).toMatchObject({ state: "draft" });      // the original is untouched; nothing new is stored
    expect((await pool.query("SELECT count(*)::int n FROM social_posts WHERE user_id=$1 AND request_id=$2", [userId, fbRow.request_id])).rows[0].n).toBe(2);
    await expect(duplicateSource(userId + 1_000_000, fbRow.id)).rejects.toMatchObject({ status: 404 });
    for (const p of posts) await deletePostRow(userId, p.id);
  });

  it("pages the log newest first, and filters by status, network and text", async () => {
    const all = await listSocialLog(userId, null, { limit: 100 });
    expect(all.items.length).toBeGreaterThan(8);
    expect(all.next).toBeNull();
    const times = all.items.map((l: any) => +new Date(l.created_at));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    const first = await listSocialLog(userId, null, { limit: 3 });
    expect(first.items).toHaveLength(3);
    expect(first.next).toBe(String(first.items[2].id));
    const second = await listSocialLog(userId, null, { limit: 3, before: first.next });
    expect(second.items.map((l: any) => l.id)).toEqual(all.items.slice(3, 6).map((l: any) => l.id));
    expect((await listSocialLog(userId, null, { status: "error" })).items.every((l: any) => l.status === "error")).toBe(true);
    expect((await listSocialLog(userId, null, { platform: "instagram" })).items.every((l: any) => l.platform === "instagram")).toBe(true);
    expect((await listSocialLog(userId, null, { q: "couldn't process" })).items.map((l: any) => l.action)).toEqual(["post.retried", "post.failed"]);
    expect((await listSocialLog(userId + 1_000_000, null)).items).toEqual([]);
  });

  it("drops log lines older than 90 days", async () => {
    await pool.query("INSERT INTO social_log(user_id,action,status,detail,created_at) VALUES($1,'post.published','ok','old line',now()-interval '91 days'),($1,'post.published','ok','recent line',now()-interval '89 days')", [userId]);
    resetSocialLogPrune();
    expect(await pruneSocialLog()).toBeGreaterThanOrEqual(1);
    const details = (await listSocialLog(userId, null, { q: " line" })).items.map((l: any) => l.detail);
    expect(details).toEqual(["recent line"]);
  });

  it("reports each account's health, with Instagram under its Page", async () => {
    await pool.query("UPDATE social_native_accounts SET needs_reconnect=true,last_error='This account''s sign-in has expired or was removed' WHERE id=$1", [ig]);
    const { provider, accounts } = await accountsHealth(userId, null);
    expect(provider).toBe("native");
    expect(accounts.map((a) => a.platform)).toEqual(["facebook", "instagram"]);
    expect(accounts[0]).toMatchObject({ id: fb, name: "Fixture Page", externalId: "9000001", parentId: null, status: "healthy", network: "facebook", lastError: null });
    expect(accounts[0].lastPublishedAt).not.toBeNull();     // the video published above
    expect(accounts[0].connectedAt).not.toBeNull();
    expect(accounts[1]).toMatchObject({ id: ig, parentId: fb, parentName: "Fixture Page", status: "needs_reconnect", lastError: "This account's sign-in has expired or was removed", lastPublishedAt: null });
    await pool.query("UPDATE social_native_accounts SET needs_reconnect=false,last_error=NULL,token_expires_at=now()+interval '2 days' WHERE id=$1", [ig]);
    expect((await accountsHealth(userId, null)).accounts[1]).toMatchObject({ status: "expiring" });
    await pool.query("UPDATE social_native_accounts SET token_expires_at=NULL WHERE id=$1", [ig]);
  });

  it("disconnecting one account settles only its own scheduled posts and keeps the rest of the connection", async () => {
    const photo = "https://constructhub.us/api/files/social/t/media.jpg";
    const both = await createPosts(userId, request({ destinations: [fbDest(), igDest()], mediaUrls: [photo], scheduledTime: new Date(Date.now() + 86_400_000).toISOString() }));
    const [alone] = await createPosts(userId, request({ destinations: [igDest()], mediaUrls: [photo], scheduledTime: new Date(Date.now() + 86_400_000).toISOString() }));
    const [draft] = await createPosts(userId, request({ destinations: [igDest()], mediaUrls: [photo], draft: true }));
    await expect(disconnectAccount(userId, null, "not-an-account", null)).rejects.toMatchObject({ status: 404 });
    const out = await disconnectAccount(userId, null, ig, null);
    expect(out).toMatchObject({ ok: true, name: "@fixturegram", cancelled: 1, drafted: 1 });
    const igCopy = await row(both.find((p) => p.payload.post.content.platform === "instagram")!.id);
    const fbCopy = await row(both.find((p) => p.payload.post.content.platform === "facebook")!.id);
    expect(igCopy).toMatchObject({ state: "cancelled" });
    expect(igCopy.error).toMatch(/still goes to its other accounts/);
    expect(fbCopy).toMatchObject({ state: "queued", error: null });       // the other destination is untouched
    expect(await row(alone.id)).toMatchObject({ state: "draft", approved_at: null });
    expect((await row(alone.id)).error).toMatch(/kept as a draft/);
    expect(await row(draft.id)).toMatchObject({ state: "draft" });
    const { rows: [conn] } = await pool.query("SELECT accounts FROM social_connections WHERE user_id=$1 AND business_id IS NULL", [userId]);
    expect(conn.accounts.map((a: any) => a.id)).toEqual([fb]);
    expect((await pool.query("SELECT 1 FROM social_native_accounts WHERE tenant=$1 AND id=$2", [tenant, ig])).rowCount).toBe(0);
    expect((await accountsHealth(userId, null)).accounts.map((a) => a.id)).toEqual([fb]);
    expect((await logs()).find((x: any) => x.action === "account.disconnected")).toMatchObject({ account: "@fixturegram", platform: "instagram", status: "info" });
    await expect(changePost(userId, alone.id, "approve")).resolves.toMatchObject({ state: "queued" });
    await changePost(userId, alone.id, "cancel");
  });

  it("logs the moment an account starts asking to be reconnected, once", async () => {
    fakeMeta(() => ok({ error: { code: 190, message: "Session has expired" } }, 400));
    const c = new NativeClient(tenant);
    const payload = postPayload(destinationSchema.parse(fbDest()), "Hi", []);
    await expect(c.submit(payload as any, "reconnect-1")).rejects.toThrow(/reconnect/);
    await pool.query("UPDATE social_native_accounts SET needs_reconnect=false WHERE id=$1", [fb]);   // as if nothing had noticed yet
    await expect(c.submit(payload as any, "reconnect-2")).rejects.toThrow(/reconnect/);
    await expect(c.submit(payload as any, "reconnect-3")).rejects.toThrow(/reconnect/);              // already marked: refused before the network, no new line
    const lines = (await logs()).filter((x: any) => x.action === "account.needs_reconnect");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ status: "error", account: "Fixture Page", platform: "facebook" });
    expect((await accountsHealth(userId, null)).accounts[0]).toMatchObject({ status: "needs_reconnect" });
  });
});
