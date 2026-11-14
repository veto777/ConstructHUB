/** ConstructHUB Direct — YouTube as a composer destination (server/social/native-youtube.ts): the switch, Google
 * sign-in with the panel's scopes, refresh, the one-video plan and the uploader's required answers, the resumable
 * upload against the shared daily allowance, reading processing back, stats, comments and deleting — against a
 * fake Google. Pure: no database (the NativeClient part answers the pool itself). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { pool } from "../db";
import { encryptToken, decryptToken } from "../gbp/token-crypto";
import { postPayload } from "../../shared/social";
import { CUSTOMER_SCOPES, YT_FORCE_SSL_SCOPE, type YoutubeStore } from "../youtube/client";
import { accountStats, clearInsightsCache, comments, deleteComment, deletePost, postStats, replyComment } from "./insights";
import { NativeClient, nativeNetConnect, nativeNetworks, newOAuthState } from "./native";
import { netAuthUrl, netConfigured, netDeps, netExchange, netRead, netRefresh, needsRefresh, netScopes } from "./native-nets";
import { YOUTUBE_CERTIFY_MISSING, YOUTUBE_KIDS_MISSING, youtubeCanManage, youtubeDeps, youtubePlan, youtubePublish, youtubeScopes } from "./native-youtube";

vi.mock("../ops/issues", () => ({ recordFailure: vi.fn(async () => {}) }));
const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const real = { http: netDeps.http, file: netDeps.mediaFile, ...youtubeDeps };
afterEach(() => { netDeps.http = real.http; netDeps.mediaFile = real.file; netDeps.env = () => process.env; Object.assign(youtubeDeps, { reserve: real.reserve, refund: real.refund, retryDelayMs: real.retryDelayMs }); clearInsightsCache(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
type Call = { url: URL; body: any; init: any; raw: string };
function fake(answer: (c: Call) => unknown) {
  const calls: Call[] = [];
  vi.stubEnv("GOOGLE_CLIENT_ID", "google-client-id"); vi.stubEnv("GOOGLE_CLIENT_SECRET", "google-client-secret");
  netDeps.http = (async (u: any, init: any) => {
    const url = new URL(String(u));
    const raw = init?.body;
    const body = raw instanceof URLSearchParams ? Object.fromEntries(raw) : typeof raw === "string" ? JSON.parse(raw) : undefined;
    const c = { url, body, init, raw: String(u) };
    calls.push(c);
    const r = answer(c);
    return r instanceof Response ? r : ok(r);
  }) as any;
  return calls;
}
const REDIRECT = "https://constructhub.us/api/social/native/youtube/callback";
const VIDEO = "https://constructhub.us/api/files/social/0123456789abcdef0123456789abcdef/media.mp4";
const TARGET = { title: "New roof in Tampa", privacyStatus: "unlisted", madeForKids: false, certified: true, tags: "roofing, tampa, metal roof" };
const memoryStore = (): YoutubeStore => {
  const grant = { channelId: "UCsummit", refreshToken: "RT", accessToken: "AT", expiresAt: new Date(Date.now() + 3_000_000), scopes: [...CUSTOMER_SCOPES], needsReconnect: false };
  return { load: async () => grant, saveAccess: async () => {}, markNeedsReconnect: async () => {} };
};
/** The daily allowance and the download, without Postgres or the network. */
function quota(answer: any = { ok: true, day: "2026-11-14" }) {
  const q = { reserved: [] as number[], refunded: [] as [number, string][], downloads: [] as string[] };
  youtubeDeps.reserve = (async (userId: number) => { q.reserved.push(userId); return answer; }) as any;
  youtubeDeps.refund = async (userId: number, day: string) => { q.refunded.push([userId, day]); };
  youtubeDeps.retryDelayMs = 0;
  netDeps.mediaFile = async (url: string, path: string) => { q.downloads.push(url); await writeFile(path, Buffer.alloc(1000, 5)); return 1000; };
  return q;
}
/** Google's side of one resumable upload: the session, then the bytes. */
const upload = (c: Call, id = "dQw4w9WgXcQ", uploadStatus = "uploaded") => {
  if (c.init?.method === "PUT") return { id, status: { privacyStatus: "unlisted", uploadStatus } };
  if (c.url.pathname === "/upload/youtube/v3/videos") return new Response("", { status: 200, headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=SESSION" } });
  throw new Error(`unexpected ${c.raw}`);
};

describe("the switch and the sign-in", () => {
  it("needs SOCIAL_YOUTUBE=on as well as the Google client, so it stays dark until the callback is registered", () => {
    const google = { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret" } as any;
    expect(netConfigured("youtube", google)).toBe(false);
    expect(netConfigured("youtube", { SOCIAL_YOUTUBE: "on" } as any)).toBe(false);
    expect(netConfigured("youtube", { ...google, SOCIAL_YOUTUBE: "on" })).toBe(true);
    expect(nativeNetworks({ ...google, SOCIAL_YOUTUBE: "on" })).toEqual(["youtube"]);
  });
  it("asks Google for the panel's two scopes at the callback on the customer's host; youtube.force-ssl only when the owner opted in", () => {
    fake(() => ({}));
    const pending = newOAuthState(7, 3, "youtube", REDIRECT);
    expect(pending.redirect).toBe(REDIRECT);
    const u = new URL(netAuthUrl("youtube", pending.state, undefined, pending.redirect));
    expect(`${u.origin}${u.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ client_id: "google-client-id", redirect_uri: REDIRECT, response_type: "code", access_type: "offline", include_granted_scopes: "false", state: pending.state,
      scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly" });
    expect(new URL(netAuthUrl("youtube", "st")).searchParams.get("redirect_uri")).toMatch(/\/api\/social\/native\/youtube\/callback$/);
    expect(youtubeScopes({} as any)).toEqual([...CUSTOMER_SCOPES]);
    netDeps.env = () => ({ SOCIAL_YOUTUBE_MANAGE: "on" } as any);
    expect(netScopes("youtube")).toEqual([...CUSTOMER_SCOPES, YT_FORCE_SSL_SCOPE]);
    expect(youtubeCanManage(netScopes("youtube"))).toBe(true);
    expect(youtubeCanManage([...CUSTOMER_SCOPES])).toBe(false);
  });
  it("exchanges the code at the same redirect and connects the channel of the account that was picked", async () => {
    const calls = fake(({ url }) => url.host === "oauth2.googleapis.com"
      ? { access_token: "AT", refresh_token: "RT", expires_in: 3599, scope: CUSTOMER_SCOPES.join(" ") }
      : { items: [{ id: "UCsummit", snippet: { title: "Summit Roofing", thumbnails: { default: { url: "https://yt3.ggpht.com/abc=s88" } } } }] });
    expect(await netExchange("youtube", "code", undefined, REDIRECT)).toMatchObject({ externalId: "UCsummit", name: "Summit Roofing", picture: "https://yt3.ggpht.com/abc=s88", token: "AT", refresh: "RT", scopes: [...CUSTOMER_SCOPES] });
    expect(calls[0].body).toMatchObject({ code: "code", redirect_uri: REDIRECT, grant_type: "authorization_code", client_id: "google-client-id" });
  });
  it("says why in the panel's words: no channel, upload not allowed, the return address not registered", async () => {
    fake(({ url }) => url.host === "oauth2.googleapis.com" ? { access_token: "AT", refresh_token: "RT", scope: CUSTOMER_SCOPES.join(" ") } : { items: [] });
    await expect(netExchange("youtube", "code", undefined, REDIRECT)).rejects.toThrow(/has no YouTube channel/);
    fake(() => ({ access_token: "AT", refresh_token: "RT", scope: "https://www.googleapis.com/auth/youtube.readonly" }));
    await expect(netExchange("youtube", "code", undefined, REDIRECT)).rejects.toThrow(/did not grant permission to upload/);
    fake(() => ok({ error: "redirect_uri_mismatch", error_description: "secret-do-not-show" }, 400));
    await expect(netExchange("youtube", "code", undefined, REDIRECT)).rejects.toThrow(/Google rejected the return address/);
  });
  it("renews the hour-long access token with the refresh token; a grant Google no longer takes asks to reconnect", async () => {
    expect(needsRefresh("youtube", new Date(Date.now() + 5 * 60_000))).toBe(true);
    expect(needsRefresh("youtube", new Date(Date.now() + 30 * 60_000))).toBe(false);
    const calls = fake(() => ({ access_token: "AT2", expires_in: 3599 }));
    expect(await netRefresh("youtube", "AT", "RT")).toMatchObject({ token: "AT2", refresh: "RT" });
    expect(calls[0].raw).toBe("https://oauth2.googleapis.com/token");
    expect(calls[0].body).toEqual({ client_id: "google-client-id", client_secret: "google-client-secret", refresh_token: "RT", grant_type: "refresh_token" });
    fake(() => ok({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400));
    await expect(netRefresh("youtube", "AT", "RT")).rejects.toMatchObject({ reconnect: true });
    await expect(netRefresh("youtube", "AT", null)).rejects.toMatchObject({ reconnect: true });
    fake(() => ok({ error: "internal_failure" }, 500));
    await expect(netRefresh("youtube", "AT", "RT")).rejects.toMatchObject({ status: 502 });
  });
});

describe("what YouTube receives", () => {
  it("exactly one video, a title, the post text as the description, and tags", () => {
    expect(youtubePlan("We replaced the whole roof.", [VIDEO], TARGET)).toEqual({ url: VIDEO, title: "New roof in Tampa", description: "We replaced the whole roof.", privacy: "unlisted", madeForKids: false, tags: ["roofing", "tampa", "metal roof"] });
    expect(() => youtubePlan("x", [], TARGET)).toThrow(/exactly one video/);
    expect(() => youtubePlan("x", [VIDEO, "https://x.us/a.jpg"], TARGET)).toThrow(/exactly one video/);
    expect(() => youtubePlan("x", ["https://x.us/a.jpg"], TARGET)).toThrow(/exactly one video/);
    expect(() => youtubePlan("x", [VIDEO], { ...TARGET, title: "t".repeat(101) })).toThrow(/1 to 100 characters/);
    expect(() => youtubePlan("x", [VIDEO], { ...TARGET, title: " " })).toThrow(/title/);
    expect(() => youtubePlan("a <b>", [VIDEO], TARGET)).toThrow(/description/);
    expect(() => youtubePlan("x", [VIDEO], { ...TARGET, privacyStatus: "everyone" })).toThrow(/public, unlisted or private/);
    expect(() => youtubePlan("x", [VIDEO], { ...TARGET, tags: Array.from({ length: 31 }, (_, i) => `t${i}`).join(",") })).toThrow(/30 YouTube tags/);
    expect(youtubePlan("x", ["https://x.us/short.mov"], TARGET).url).toBe("https://x.us/short.mov");   // a vertical video under 3 minutes is a Short on its own
  });
  it("made for kids is never defaulted and the rights confirmation is never assumed", () => {
    const { madeForKids: _k, ...unanswered } = TARGET;
    expect(() => youtubePlan("x", [VIDEO], unanswered)).toThrow(YOUTUBE_KIDS_MISSING);
    expect(() => youtubePlan("x", [VIDEO], { ...TARGET, certified: false })).toThrow(YOUTUBE_CERTIFY_MISSING);
    expect(youtubePlan("x", [VIDEO], { ...TARGET, madeForKids: true }).madeForKids).toBe(true);
    const d = { accountId: "a", platform: "youtube", title: "Tour", privacy: "public" } as any;
    expect(postPayload(d, "x", [VIDEO]).post.target).toMatchObject({ title: "Tour", privacyStatus: "public", isMadeForKids: false, certified: false });
    expect("madeForKids" in postPayload(d, "x", [VIDEO]).post.target).toBe(false);
    expect(() => youtubePlan("x", [VIDEO], postPayload(d, "x", [VIDEO]).post.target)).toThrow(YOUTUBE_KIDS_MISSING);
    expect(youtubePlan("x", [VIDEO], postPayload({ ...d, madeForKids: false, youtubeCertified: true, tags: "a, b" }, "x", [VIDEO]).post.target)).toMatchObject({ madeForKids: false, tags: ["a", "b"] });
  });
});

describe("publishing", () => {
  it("counts the upload, streams the video to disk, sends it with the resumable protocol and returns the watch link", async () => {
    const q = quota();
    const calls = fake((c) => upload(c));
    expect(await youtubePublish({ store: memoryStore(), userId: 7 }, "We replaced the whole roof.", [VIDEO], TARGET)).toEqual({
      stage: "yt_processing", container: "dQw4w9WgXcQ", external: "dQw4w9WgXcQ", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
    expect(q).toMatchObject({ reserved: [7], refunded: [], downloads: [VIDEO] });
    expect(calls[0].raw).toBe("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet%2Cstatus");
    expect(calls[0].init.headers).toMatchObject({ Authorization: "Bearer AT", "X-Upload-Content-Length": "1000" });
    expect(calls[0].body).toEqual({ snippet: { title: "New roof in Tampa", description: "We replaced the whole roof.", categoryId: "22", tags: ["roofing", "tampa", "metal roof"] },
      status: { privacyStatus: "unlisted", selfDeclaredMadeForKids: false } });
    expect(calls[1].init).toMatchObject({ method: "PUT", headers: { "Content-Range": "bytes 0-999/1000" } });
    expect(calls[1].init.body.length).toBe(1000);
    fake((c) => upload(c, "abc123XYZ_-", "processed"));
    expect((await youtubePublish({ store: memoryStore(), userId: 7 }, "x", [VIDEO], TARGET)).stage).toBe("published");
  });
  it("a used-up daily allowance stops the post before anything is downloaded or sent", async () => {
    const q = quota({ ok: false, reason: "customer_cap" });
    const calls = fake(() => { throw new Error("nothing to call"); });
    await expect(youtubePublish({ store: memoryStore(), userId: 7 }, "x", [VIDEO], TARGET)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/today's limit of YouTube uploads/) });
    quota({ ok: false, reason: "project_cap" });
    await expect(youtubePublish({ store: memoryStore(), userId: 7 }, "x", [VIDEO], TARGET)).rejects.toThrow(/daily upload allowance for ConstructHUB is used up/);
    expect(calls).toHaveLength(0);
    expect(q.downloads).toEqual([]);
  });
  it("the uploader's answers come first: nothing is counted for a post that lacks them", async () => {
    const q = quota();
    await expect(youtubePublish({ store: memoryStore(), userId: 7 }, "x", [VIDEO], { ...TARGET, certified: false })).rejects.toThrow(YOUTUBE_CERTIFY_MISSING);
    expect(q.reserved).toEqual([]);
  });
  it("gives the slot back when the video could not be read; keeps it once YouTube was asked", async () => {
    const q = quota();
    netDeps.mediaFile = async () => { throw new Error("Media too large"); };
    fake(() => { throw new Error("nothing to call"); });
    await expect(youtubePublish({ store: memoryStore(), userId: 7 }, "x", [VIDEO], TARGET)).rejects.toThrow(/couldn't read the video; use a public HTTPS file under 250 MB/);
    expect(q.refunded).toEqual([[7, "2026-11-14"]]);
    const q2 = quota();
    fake(() => ok({ error: { errors: [{ reason: "quotaExceeded" }], message: "secret-do-not-show" } }, 403));
    await expect(youtubePublish({ store: memoryStore(), userId: 7 }, "x", [VIDEO], TARGET)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/daily upload allowance for ConstructHUB is used up/) });
    expect(q2.refunded).toEqual([]);
    quota();
    fake(() => ok({ error: { errors: [{ reason: "authError" }] } }, 401));
    await expect(youtubePublish({ store: memoryStore(), userId: 7 }, "x", [VIDEO], TARGET)).rejects.toMatchObject({ reconnect: true });
    quota();
    fake((c) => c.init?.method === "PUT" ? ok({ error: { errors: [{ reason: "uploadLimitExceeded" }] } }, 400) : upload(c));
    await expect(youtubePublish({ store: memoryStore(), userId: 7 }, "x", [VIDEO], TARGET)).rejects.toThrow(/reached its own upload limit/);
  });
  it("reads processing back: still working, processed, or rejected with YouTube's reason in our words", async () => {
    let status: any = { uploadStatus: "uploaded" };
    const calls = fake(() => ({ items: status ? [{ status }] : [] }));
    expect(await netRead("youtube", "UCsummit", "AT", "yt_processing", "dQw4w9WgXcQ")).toEqual({ state: "submitted" });
    expect(calls[0].raw).toBe("https://www.googleapis.com/youtube/v3/videos?part=status&id=dQw4w9WgXcQ");
    status = { uploadStatus: "processed" };
    expect(await netRead("youtube", "UCsummit", "AT", "yt_processing", "dQw4w9WgXcQ")).toEqual({ state: "published", external: "dQw4w9WgXcQ", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
    status = { uploadStatus: "rejected", rejectionReason: "duplicate" };
    expect(await netRead("youtube", "UCsummit", "AT", "yt_processing", "dQw4w9WgXcQ")).toEqual({ state: "failed", error: "YouTube rejected the video as a duplicate of one already on the channel." });
    status = null;
    expect(await netRead("youtube", "UCsummit", "AT", "yt_processing", "dQw4w9WgXcQ")).toMatchObject({ state: "failed", error: expect.stringMatching(/no longer lists this video/) });
  });
});

describe("through NativeClient and the insights (no database)", () => {
  const tenant = "chu7b3";
  /** One YouTube channel and its submissions, answered from memory in place of Postgres. */
  function db(scopes: string[] = [...CUSTOMER_SCOPES], subs: Record<string, any> = {}) {
    vi.stubEnv("GBP_TOKEN_KEY", Buffer.alloc(32, 9).toString("base64"));
    const acct: any = { id: "yt-acct", tenant, platform: "youtube", external_id: "UCsummit", name: "Summit Roofing", parent_id: null, token_enc: encryptToken("AT"), needs_reconnect: false, api: "youtube",
      refresh_enc: encryptToken("RT"), token_expires_at: new Date(Date.now() + 50 * 60_000), oauth_enc: null, scopes };
    vi.spyOn(pool, "query").mockImplementation((async (sql: string, args: any[] = []) => {
      if (sql.startsWith("INSERT INTO social_native_accounts")) { Object.assign(acct, { external_id: args[3], name: args[4], token_enc: args[7], scopes: JSON.parse(args[8]), api: args[9], refresh_enc: args[10], token_expires_at: args[11] }); return { rows: [] }; }
      if (sql.startsWith("UPDATE social_native_accounts SET token_enc")) { acct.token_enc = args[2]; acct.token_expires_at = args[4]; return { rows: [] }; }
      if (sql.includes("FROM social_native_accounts")) return { rows: [acct] };
      if (sql.startsWith("INSERT INTO social_native_submissions")) { subs[args[0]] = { id: args[0], account_id: args[3], platform: args[4], stage: "sending", container_id: null, external_id: null, public_url: null, error: null, attempts: 0, updated_at: new Date() }; return { rows: [] }; }
      if (sql.startsWith("UPDATE social_native_submissions SET stage='deleted'")) { subs[args[1]].stage = "deleted"; return { rows: [] }; }
      if (sql.startsWith("UPDATE social_native_submissions SET")) { const keys = sql.slice("UPDATE social_native_submissions SET ".length).split(",updated_at")[0].split(",").map((k) => k.split("=")[0]); keys.forEach((k, i) => (subs[args[0]][k] = args[i + 1])); subs[args[0]].updated_at = new Date(); return { rows: [] }; }
      if (sql.includes("FROM social_native_submissions WHERE tenant=$1 AND idem_key")) return { rows: [] };
      if (sql.includes("FROM social_native_submissions")) return { rows: [subs[args[args.length - 1]]].filter(Boolean) };
      return { rows: [] };
    }) as any);
    return { subs, acct, client: new NativeClient(tenant) };
  }
  const payload = (target: Record<string, unknown> = TARGET) => ({ post: { accountId: "yt-acct", content: { text: "We replaced the whole roof.", mediaUrls: [VIDEO], platform: "youtube" }, target: { targetType: "youtube", ...target } } });

  it("connects the channel for this business's tenant, tokens encrypted, as a youtube account", async () => {
    const { acct, client } = db();
    fake(({ url }) => url.host === "oauth2.googleapis.com" ? { access_token: "AT9", refresh_token: "RT9", expires_in: 3599, scope: CUSTOMER_SCOPES.join(" ") } : { items: [{ id: "UCother", snippet: { title: "Second Channel" } }] });
    expect(await nativeNetConnect("youtube", tenant, "code", undefined, REDIRECT)).toBe("youtube");
    expect(acct).toMatchObject({ external_id: "UCother", name: "Second Channel", api: "youtube", scopes: [...CUSTOMER_SCOPES] });
    expect(acct.token_enc).not.toContain("AT9");
    expect(decryptToken(acct.refresh_enc)).toBe("RT9");
    expect(await client.accounts()).toEqual([{ id: "yt-acct", platform: "youtube", name: "Second Channel" }]);
    expect(await client.targets({ id: "yt-acct", platform: "youtube", name: "Second Channel" })).toBeNull();
  });
  it("a scheduled video is uploaded for the tenant's user, waits as yt_processing, and is looked at on the panel's ladder", async () => {
    const { subs, client } = db();
    const q = quota();
    let status = "uploaded";
    const calls = fake((c) => c.url.pathname === "/youtube/v3/videos" ? { items: [{ status: { uploadStatus: status } }] } : upload(c));
    const sent = await client.submit(payload(), "post-1");
    expect(q.reserved).toEqual([7]);
    expect(subs[sent.submissionId]).toMatchObject({ stage: "yt_processing", container_id: "dQw4w9WgXcQ", external_id: "dQw4w9WgXcQ", public_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
    const before = calls.length;
    // Just uploaded: no look yet (the first is a minute in).
    expect(await client.status(sent.submissionId)).toEqual({ state: "submitted", publicUrl: null, error: null });
    expect(calls).toHaveLength(before);
    subs[sent.submissionId].updated_at = new Date(Date.now() - 61_000);
    expect(await client.status(sent.submissionId)).toEqual({ state: "submitted", publicUrl: null, error: null });
    expect(calls).toHaveLength(before + 1);
    expect(subs[sent.submissionId].attempts).toBe(1);
    status = "processed";
    subs[sent.submissionId].updated_at = new Date(Date.now() - 121_000);
    expect(await client.status(sent.submissionId)).toEqual({ state: "published", publicUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", error: null });
    expect(subs[sent.submissionId].stage).toBe("published");
  });
  it("stops looking after the ladder: the video is on YouTube, so the post is published with its link", async () => {
    const { client } = db([...CUSTOMER_SCOPES], { nat_slow: { id: "nat_slow", account_id: "yt-acct", platform: "youtube", stage: "yt_processing", container_id: "vid", external_id: "vid", public_url: "https://www.youtube.com/watch?v=vid", attempts: 6, updated_at: new Date() } });
    const calls = fake(() => { throw new Error("nothing to call"); });
    expect(await client.status("nat_slow")).toEqual({ state: "published", publicUrl: "https://www.youtube.com/watch?v=vid", error: null });
    expect(calls).toHaveLength(0);
  });
  it("a sign-in that died after the upload does not turn the post into a failure", async () => {
    const { client } = db([...CUSTOMER_SCOPES], { nat_up: { id: "nat_up", account_id: "yt-acct", platform: "youtube", stage: "yt_processing", container_id: "vid", external_id: "vid", public_url: "https://www.youtube.com/watch?v=vid", attempts: 0, updated_at: new Date(Date.now() - 61_000) } });
    fake(() => ok({ error: { errors: [{ reason: "authError" }] } }, 401));
    expect(await client.status("nat_up")).toEqual({ state: "published", publicUrl: "https://www.youtube.com/watch?v=vid", error: null });
  });
  it("a post without the made-for-kids answer fails with that sentence and is forgotten, so fixing it can send it", async () => {
    const { subs, client } = db();
    const q = quota();
    fake(() => { throw new Error("nothing to call"); });
    const { madeForKids: _k, ...unanswered } = TARGET;
    await expect(client.submit(payload(unanswered), "post-2")).rejects.toThrow(YOUTUBE_KIDS_MISSING);
    expect(Object.values(subs).filter((s: any) => s.stage !== "sending")).toEqual([]);
    expect(q.reserved).toEqual([]);
  });
  it("channel totals and a video's views / likes / comments; without youtube.force-ssl comments and deleting stay in YouTube Studio", async () => {
    const subs = { nat_vid: { id: "nat_vid", account_id: "yt-acct", platform: "youtube", stage: "published", container_id: "vid", external_id: "vid", public_url: "u" } };
    const { client } = db([...CUSTOMER_SCOPES], subs);
    const calls = fake(({ url }) => url.pathname === "/youtube/v3/channels" ? { items: [{ statistics: { subscriberCount: "1200", viewCount: "45000", videoCount: "31", hiddenSubscriberCount: false } }] }
      : { items: [{ statistics: { viewCount: "250", likeCount: "12", commentCount: "3" } }] });
    expect((await accountStats(client, 28))[0]).toMatchObject({ platform: "youtube", followers: 1200, views: 45000, posts: 31, error: null });
    expect(await postStats(client, "nat_vid")).toMatchObject({ views: 250, likes: 12, comments: 3, note: null });
    expect(calls.map((c) => c.raw)).toEqual(["https://www.googleapis.com/youtube/v3/channels?part=statistics&mine=true", "https://www.googleapis.com/youtube/v3/videos?part=statistics&id=vid"]);
    expect(await comments(client, "nat_vid")).toEqual({ comments: [], note: "Manage comments in YouTube Studio.", next: null });
    await expect(deletePost(client, "nat_vid")).rejects.toThrow(/delete it in YouTube Studio/);
    await expect(replyComment(client, "nat_vid", "Ugx1", "Thanks")).rejects.toThrow(/YouTube Studio/);
    expect(calls).toHaveLength(2);
  });
  it("with youtube.force-ssl granted: comments read, answered and deleted only on this video, and the video deleted", async () => {
    const subs = { nat_vid: { id: "nat_vid", account_id: "yt-acct", platform: "youtube", stage: "published", container_id: "vid", external_id: "vid", public_url: "u" } };
    const { client } = db([...CUSTOMER_SCOPES, YT_FORCE_SSL_SCOPE], subs);
    const calls = fake(({ url, init }) => {
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (init?.method === "POST") return { id: "Ugx1.reply2" };
      if (url.pathname === "/youtube/v3/commentThreads") return { nextPageToken: "NEXT", items: [{ id: "Ugx1", snippet: { totalReplyCount: 1, topLevelComment: { id: "Ugx1", snippet: { textOriginal: "Great job", authorDisplayName: "Pat", authorChannelId: { value: "UCpat" }, publishedAt: "2026-11-01T10:00:00Z", likeCount: 2 } } },
        replies: { comments: [{ id: "Ugx1.reply1", snippet: { textOriginal: "Thank you!", authorDisplayName: "Summit Roofing", authorChannelId: { value: "UCsummit" }, parentId: "Ugx1" } }] } }] };
      if (url.pathname === "/youtube/v3/comments") return { items: [{ snippet: url.searchParams.get("id") === "Ugx1" ? { videoId: "vid" } : url.searchParams.get("id") === "Ugx1.reply1" ? { parentId: "Ugx1" } : { videoId: "someone-elses" } }] };
      throw new Error(`unexpected ${url}`);
    });
    const page = await comments(client, "nat_vid");
    expect(page.next).toBe("NEXT");
    expect(page.comments).toEqual([expect.objectContaining({ id: "Ugx1", text: "Great job", author: "Pat", likes: 2, mine: false, canHide: false,
      replies: [expect.objectContaining({ id: "Ugx1.reply1", text: "Thank you!", mine: true })] })]);
    expect(await replyComment(client, "nat_vid", "Ugx1.reply1", "Any time")).toEqual({ id: "Ugx1.reply2" });
    expect(calls[calls.length - 1].body).toEqual({ snippet: { parentId: "Ugx1", textOriginal: "Any time" } });
    await expect(deleteComment(client, "nat_vid", "UgOther")).rejects.toThrow(/isn't on this post/);
    expect(await deleteComment(client, "nat_vid", "Ugx1.reply1")).toEqual({ ok: true });
    expect(calls[calls.length - 1].raw).toBe("https://www.googleapis.com/youtube/v3/comments?id=Ugx1.reply1");
    expect(await deletePost(client, "nat_vid")).toEqual({ network: "YouTube" });
    expect(calls[calls.length - 1]).toMatchObject({ raw: "https://www.googleapis.com/youtube/v3/videos?id=vid", init: { method: "DELETE" } });
    expect(calls.every((c) => c.url.host === "www.googleapis.com")).toBe(true);
  });
});
