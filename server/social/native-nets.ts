/**
 * ConstructHUB Direct — the networks that sign in on their own (not through a Facebook Page): Instagram login
 * (business accounts with no Facebook Page), Threads, TikTok, X and Bluesky. Each adapter knows its sign-in address, how
 * to turn the code into a long-lived token (and refresh it), who signed in, how to publish, and how to read a publish back.
 * server/social/native.ts stores the accounts and drives the queue; this file only speaks to the networks.
 *
 *   instagram (Instagram login)  SOCIAL_INSTAGRAM_APP_ID / _SECRET   graph.instagram.com     token 60 days, refreshable
 *   threads                      SOCIAL_THREADS_APP_ID / _SECRET     graph.threads.net       token 60 days, refreshable
 *   tiktok                       SOCIAL_TIKTOK_CLIENT_KEY / _SECRET  open.tiktokapis.com     access 24 h, refresh 365 days
 *   x                            SOCIAL_X_CLIENT_ID / _SECRET       api.x.com              access 2 h, rotating refresh
 *   bluesky                      SOCIAL_BLUESKY=on (no app keys)    the account's own PDS   access ~2 h, refresh ~90 days
 *   pinterest                    SOCIAL_PINTEREST_APP_ID / _SECRET  api.pinterest.com/v5    access 30 days, refresh 1 year
 *   linkedin                     SOCIAL_LINKEDIN_CLIENT_ID / _SECRET api.linkedin.com/rest   access 60 days, refresh 1 year when LinkedIn issues one
 *   youtube                      SOCIAL_YOUTUBE=on + the Google client www.googleapis.com     access 1 h, refresh token (./native-youtube.ts)
 *
 * Bluesky has no app registration and no review: the customer signs in with an app password made at
 * https://bsky.app/settings/app-passwords (docs/social-apps/bluesky.md). ConstructHUB keeps the session tokens, never
 * the password.
 */
import https from "node:https";
import { lookup } from "node:dns";
import { publicIP, siteUrl } from "../sitescan/http";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { xSplitText, xWeightedLength } from "../../shared/social-x";
import { recordFailure } from "../ops/issues";
import { SocialError } from "./client";
import { youtubeAuthUrl, youtubeConfigured, youtubeExchange, youtubePublish, youtubeRead, youtubeRefresh, youtubeScopes } from "./native-youtube";

export type NetApi = "ig_login" | "threads" | "tiktok" | "x" | "bluesky" | "pinterest" | "reddit" | "mastodon" | "tumblr" | "linkedin" | "youtube";
export type Signed = { externalId: string; name: string; picture: string | null; token: string; expiresAt: Date | null; refresh: string | null; scopes: string[] };
export type Plan = { error?: string; stage: string; container?: string; external?: string; url?: string | null };
export type Read = { state: "submitted" | "published" | "failed"; url?: string | null; external?: string; error?: string; stage?: string };

export const netDeps = { http: fetch as typeof fetch, mediaHttp: xMediaFetch, mediaFile: xMediaFile, env: () => process.env, now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };
const base = () => (process.env.APP_URL || "https://constructhub.us").replace(/\/$/, "");
export const netRedirect = (api: NetApi) => `${base()}/api/social/native/${api === "ig_login" ? "instagram" : api}/callback`;

const SCOPES: Record<NetApi, string[]> = {
  x: ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"],
  ig_login: ["instagram_business_basic", "instagram_business_content_publish", "instagram_business_manage_comments", "instagram_business_manage_insights"],
  threads: ["threads_basic", "threads_content_publish", "threads_manage_insights", "threads_read_replies", "threads_manage_replies", "threads_delete"],
  // No video.list: per-post TikTok stats are not read (server/social/insights.ts); docs/social-apps/tiktok.md §2.2.
  tiktok: ["user.info.basic", "user.info.profile", "user.info.stats", "video.publish"],
  bluesky: [],   // an app password is the whole grant; Bluesky has no scopes
  // Boards to pick from, pins to create and read back, who signed in (docs/social-apps/pinterest.md §2).
  pinterest: ["boards:read", "pins:read", "pins:write", "user_accounts:read"],
  // Who signed in, the subreddits they can post to, and posting itself (docs/social-apps/reddit.md).
  reddit: ["identity", "mysubreddits", "submit"],
  // A Mastodon app is registered on the customer's own server; "read write" works on every instance.
  mastodon: ["read", "write"],
  // Tumblr: who signed in and their blogs, posting, and a refresh token.
  tumblr: ["basic", "write", "offline_access"],
  // Community Management API (docs/social-apps/linkedin.md §2.2): post as a Page and as the member, list the Pages the
  // member administers (and their statistics), read the Page's posts back, and who signed in.
  linkedin: ["w_member_social", "w_organization_social", "r_organization_social", "rw_organization_admin", "r_basicprofile"],
  // The YouTube panel's consent (server/youtube/client.ts CUSTOMER_SCOPES); netScopes adds what the owner opted into.
  youtube: [],
};
export const netScopes = (api: NetApi) => (api === "linkedin" ? linkedinScopes() : api === "youtube" ? youtubeScopes() : SCOPES[api]);

/** Which of these networks have their app keys (Bluesky needs none: it is switched on with SOCIAL_BLUESKY=on). Pure on env. */
export function netConfigured(api: NetApi, env: NodeJS.ProcessEnv = process.env): boolean {
  if (api === "bluesky") return /^(on|true|1)$/i.test((env.SOCIAL_BLUESKY ?? "").trim());
  if (api === "pinterest") return /^\d{5,30}$/.test(env.SOCIAL_PINTEREST_APP_ID ?? "") && /^\S{16,}$/.test(env.SOCIAL_PINTEREST_APP_SECRET ?? "");
  if (api === "reddit") return /^\S{6,}$/.test(env.SOCIAL_REDDIT_CLIENT_ID ?? "") && /^\S{10,}$/.test(env.SOCIAL_REDDIT_CLIENT_SECRET ?? "");
  if (api === "mastodon") return /^(on|true|1)$/i.test((env.SOCIAL_MASTODON ?? "").trim());
  if (api === "tumblr") return /^\S{6,}$/.test(env.SOCIAL_TUMBLR_CLIENT_ID ?? "") && /^\S{10,}$/.test(env.SOCIAL_TUMBLR_CLIENT_SECRET ?? "");
  if (api === "linkedin") return /^\S{6,}$/.test(env.SOCIAL_LINKEDIN_CLIENT_ID ?? "") && /^\S{10,}$/.test(env.SOCIAL_LINKEDIN_CLIENT_SECRET ?? "");
  if (api === "youtube") return youtubeConfigured(env);
  if (api === "x") return !!env.SOCIAL_X_CLIENT_ID?.trim() && !!env.SOCIAL_X_CLIENT_SECRET?.trim();
  if (api === "ig_login") return /^\d{6,30}$/.test(env.SOCIAL_INSTAGRAM_APP_ID ?? "") && /^\S{16,}$/.test(env.SOCIAL_INSTAGRAM_APP_SECRET ?? "");
  if (api === "threads") return /^\d{6,30}$/.test(env.SOCIAL_THREADS_APP_ID ?? "") && /^\S{16,}$/.test(env.SOCIAL_THREADS_APP_SECRET ?? "");
  return /^\S{6,}$/.test(env.SOCIAL_TIKTOK_CLIENT_KEY ?? "") && /^\S{16,}$/.test(env.SOCIAL_TIKTOK_CLIENT_SECRET ?? "");
}

// ── HTTP ────────────────────────────────────────────────────────────────────────────────────────────────────

export function reconnect(): SocialError {
  const e = new SocialError("This account's sign-in has expired or was removed; reconnect it under Connected accounts", 409);
  (e as any).reconnect = true;
  return e;
}
/** One network call → JSON, with the network's errors turned into our sentences. */
async function call(url: string, init: RequestInit & { form?: Record<string, string>; json?: unknown; bearer?: string } = {}): Promise<any> {
  const headers: Record<string, string> = {};
  let body: BodyInit | undefined;
  if (init.form) { headers["Content-Type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(init.form); }
  if (init.json !== undefined) { headers["Content-Type"] = "application/json; charset=UTF-8"; body = JSON.stringify(init.json); }
  if (init.bearer) headers.Authorization = `Bearer ${init.bearer}`;
  let r: Response;
  try {
    r = await netDeps.http(url, { method: init.method ?? (body ? "POST" : "GET"), headers, body, redirect: "error", signal: AbortSignal.timeout(30_000) });
  } catch {
    throw new SocialError("The network didn't answer; check the post before sending it again", 502);
  }
  let d: any = null;
  try { d = await r.json(); } catch { /* checked below */ }
  // TikTok wraps everything in { data, error: { code: "ok" | … } }; Meta's hosts use { error: { code, message } }.
  const tk = d?.error && typeof d.error.code === "string" ? d.error : null;
  if (tk && tk.code !== "ok") {
    const tag = (e: SocialError) => Object.assign(e, { tiktokCode: String(tk.code) });
    if (["access_token_invalid", "scope_not_authorized", "token_not_authorized_for_specified_scope"].includes(tk.code) || r.status === 401) throw tag(reconnect());
    if (tk.code === "rate_limit_exceeded" || tk.code === "spam_risk_too_many_posts") throw tag(new SocialError("TikTok is limiting how fast we post; it will retry shortly", 429));
    throw tag(new SocialError(`TikTok refused it: ${String(tk.message || tk.code).slice(0, 200)}`, r.status >= 500 ? 502 : 400));
  }
  const me = d?.error && typeof d.error === "object" && !tk ? d.error : null;
  if (!r.ok || me) {
    const code = Number(me?.code);
    if (code === 190 || r.status === 401) throw reconnect();
    if ([4, 17, 32, 613].includes(code) || r.status === 429) throw new SocialError("The network is limiting how fast we post; it will retry shortly", 429);
    const say = String(me?.error_user_msg || me?.message || d?.error_message || "").slice(0, 200);
    throw new SocialError(say ? `The network refused it: ${say}` : "The network refused the request", r.status >= 500 ? 502 : 400);
  }
  if (!d || typeof d !== "object") throw new SocialError("The network sent an unreadable answer", 502);
  return d;
}
const q = (o: Record<string, string | number | boolean | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined) p.set(k, String(v));
  return p.toString();
};
const inSec = (s: unknown) => (Number(s) > 0 ? new Date(netDeps.now() + Number(s) * 1000) : null);

// ── signing in ─────────────────────────────────────────────────────────────────────────────────────────────

/** `redirect`: only YouTube's, which must be on the host the customer is signed in on (server/site-context.ts oauthBaseUrl). */
export function netAuthUrl(api: NetApi, state: string, verifier?: string, redirect?: string): string {
  const env = netDeps.env();
  if (api === "youtube") return youtubeAuthUrl(state, redirect ?? netRedirect(api));
  if (api === "linkedin") return `https://www.linkedin.com/oauth/v2/authorization?${q({ response_type: "code", client_id: env.SOCIAL_LINKEDIN_CLIENT_ID, redirect_uri: netRedirect(api), state, scope: linkedinScopes().join(" ") })}`;
  if (api === "bluesky") throw new SocialError("Bluesky signs in with an app password, not a sign-in page; use the Bluesky form");
  if (api === "mastodon") throw new SocialError("Mastodon asks for your server first; use the Mastodon form");
  if (api === "reddit") return `https://www.reddit.com/api/v1/authorize?${q({ client_id: env.SOCIAL_REDDIT_CLIENT_ID, response_type: "code", state, redirect_uri: netRedirect(api), duration: "permanent", scope: SCOPES.reddit.join(" ") })}`;
  if (api === "tumblr") return `https://www.tumblr.com/oauth2/authorize?${q({ client_id: env.SOCIAL_TUMBLR_CLIENT_ID, response_type: "code", scope: SCOPES.tumblr.join(" "), state, redirect_uri: netRedirect(api) })}`;
  if (api === "pinterest") return `https://www.pinterest.com/oauth/?${q({ client_id: env.SOCIAL_PINTEREST_APP_ID, redirect_uri: netRedirect(api), response_type: "code", scope: SCOPES.pinterest.join(","), state })}`;
  if (api === "x") {
    if (!verifier) throw new SocialError("X sign-in requires PKCE; connect again");
    return `https://x.com/i/oauth2/authorize?${q({ client_id: env.SOCIAL_X_CLIENT_ID, redirect_uri: netRedirect(api), response_type: "code", scope: SCOPES.x.join(" "), state, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" })}`;
  }
  if (api === "ig_login") return `https://www.instagram.com/oauth/authorize?${q({ client_id: env.SOCIAL_INSTAGRAM_APP_ID, redirect_uri: netRedirect(api), response_type: "code", scope: SCOPES.ig_login.join(","), state })}`;
  if (api === "threads") return `https://threads.net/oauth/authorize?${q({ client_id: env.SOCIAL_THREADS_APP_ID, redirect_uri: netRedirect(api), response_type: "code", scope: SCOPES.threads.join(","), state })}`;
  return `https://www.tiktok.com/v2/auth/authorize/?${q({ client_key: env.SOCIAL_TIKTOK_CLIENT_KEY, redirect_uri: netRedirect(api), response_type: "code", scope: SCOPES.tiktok.join(","), state })}`;
}

/** The code from the network → a long-lived token and who signed in. */
export async function netExchange(api: NetApi, code: string, verifier?: string, redirect?: string): Promise<Signed> {
  const env = netDeps.env();
  if (api === "youtube") return youtubeExchange(code, redirect ?? netRedirect(api));
  if (api === "linkedin") return linkedinExchange(code);
  if (api === "bluesky") throw new SocialError("Bluesky signs in with an app password, not a sign-in page; use the Bluesky form");
  if (api === "mastodon") throw new SocialError("Mastodon asks for your server first; use the Mastodon form");
  if (api === "reddit") return redditExchange(code);
  if (api === "tumblr") return tumblrExchange(code);
  if (api === "pinterest") {
    const t = await pinterestToken({ grant_type: "authorization_code", code, redirect_uri: netRedirect(api) });
    const granted = String(t.scope ?? "").split(/[\s,]+/).filter(Boolean);
    if (!granted.includes("pins:write")) throw new SocialError("Pinterest didn't allow posting. Connect again and allow every permission it asks for.");
    const me = await pinterestCall("/user_account", t.access_token);
    if (!me?.username) throw new SocialError("Pinterest did not identify the signed-in account", 502);
    return { externalId: String(me.id ?? me.username), name: `@${me.username}`, picture: typeof me.profile_image === "string" ? me.profile_image : null, token: t.access_token, expiresAt: inSec(t.expires_in ?? 30 * 86400), refresh: t.refresh_token ?? null, scopes: granted };
  }
  if (api === "x") {
    if (!verifier) throw new SocialError("X sign-in requires PKCE; connect again");
    const t = await xToken({ grant_type: "authorization_code", code, redirect_uri: netRedirect(api), code_verifier: verifier });
    const me = (await xCall("/users/me?user.fields=profile_image_url,username,name", t.access_token)).data;
    if (!me?.id || !me?.username) throw new SocialError("X did not identify the signed-in account", 502);
    return { externalId: String(me.id), name: `@${me.username}`, picture: me.profile_image_url ?? null, token: t.access_token, expiresAt: inSec(t.expires_in ?? 7200), refresh: t.refresh_token, scopes: String(t.scope ?? "").split(" ").filter(Boolean) };
  }
  if (api === "ig_login") {
    const short = await call("https://api.instagram.com/oauth/access_token", { form: { client_id: String(env.SOCIAL_INSTAGRAM_APP_ID), client_secret: String(env.SOCIAL_INSTAGRAM_APP_SECRET), grant_type: "authorization_code", redirect_uri: netRedirect(api), code } });
    const long = await call(`https://graph.instagram.com/access_token?${q({ grant_type: "ig_exchange_token", client_secret: env.SOCIAL_INSTAGRAM_APP_SECRET, access_token: short.access_token })}`);
    const me = await call(`https://graph.instagram.com/v25.0/me?${q({ fields: "id,user_id,username,profile_picture_url", access_token: long.access_token })}`);
    return { externalId: String(me.user_id ?? me.id), name: `@${me.username}`, picture: me.profile_picture_url ?? null, token: long.access_token, expiresAt: inSec(long.expires_in), refresh: null, scopes: SCOPES.ig_login };
  }
  if (api === "threads") {
    const short = await call("https://graph.threads.net/oauth/access_token", { form: { client_id: String(env.SOCIAL_THREADS_APP_ID), client_secret: String(env.SOCIAL_THREADS_APP_SECRET), grant_type: "authorization_code", redirect_uri: netRedirect(api), code } });
    const long = await call(`https://graph.threads.net/access_token?${q({ grant_type: "th_exchange_token", client_secret: env.SOCIAL_THREADS_APP_SECRET, access_token: short.access_token })}`);
    const me = await call(`https://graph.threads.net/v1.0/me?${q({ fields: "id,username,threads_profile_picture_url", access_token: long.access_token })}`);
    return { externalId: String(me.id), name: `@${me.username}`, picture: me.threads_profile_picture_url ?? null, token: long.access_token, expiresAt: inSec(long.expires_in), refresh: null, scopes: SCOPES.threads };
  }
  const t = await call("https://open.tiktokapis.com/v2/oauth/token/", { form: { client_key: String(env.SOCIAL_TIKTOK_CLIENT_KEY), client_secret: String(env.SOCIAL_TIKTOK_CLIENT_SECRET), code, grant_type: "authorization_code", redirect_uri: netRedirect(api) } });
  const granted = String(t.scope ?? "").split(",").filter(Boolean);
  if (!granted.includes("video.publish")) throw new SocialError("TikTok didn't allow posting. Connect again and leave “Post to TikTok” switched on.");
  const u = await call(`https://open.tiktokapis.com/v2/user/info/?${q({ fields: "open_id,display_name,avatar_url,username" })}`, { bearer: t.access_token });
  const user = u.data?.user ?? {};
  return { externalId: String(t.open_id ?? user.open_id), name: user.username ? `@${user.username}` : String(user.display_name || "TikTok"), picture: user.avatar_url ?? null, token: t.access_token, expiresAt: inSec(t.expires_in), refresh: t.refresh_token ?? null, scopes: granted };
}

/** A fresh token when the stored one is close to expiring (TikTok, X, Bluesky, YouTube: within 10 minutes; the others: within 7 days). */
export function needsRefresh(api: NetApi, expiresAt: Date | null): boolean {
  if (!expiresAt) return false;
  const left = expiresAt.getTime() - netDeps.now();
  return api === "tiktok" || api === "x" || api === "bluesky" || api === "reddit" || api === "tumblr" || api === "youtube" ? left < 10 * 60_000 : left < 7 * 86_400_000;
}
export async function netRefresh(api: NetApi, token: string, refresh: string | null, expiresAt: Date | null = null): Promise<Pick<Signed, "token" | "expiresAt" | "refresh">> {
  const env = netDeps.env();
  if (api === "youtube") return youtubeRefresh(refresh);
  if (api === "linkedin") {
    if (refresh) return linkedinRefresh(refresh);
    // LinkedIn gives refresh tokens to approved partners only: without one the 60-day token is used to its last day, then the customer reconnects.
    if (expiresAt && expiresAt.getTime() > netDeps.now()) return { token, expiresAt, refresh: null };
    throw reconnect();
  }
  if (api === "bluesky") return blueskyRefresh(refresh);
  if (api === "mastodon") return { token, expiresAt: null, refresh };   // Mastodon access tokens don't expire
  if (api === "reddit") { if (!refresh) throw reconnect(); return redditRefresh(refresh); }
  if (api === "tumblr") { if (!refresh) throw reconnect(); return tumblrRefreshToken(refresh); }
  if (api === "pinterest") {
    if (!refresh) throw reconnect();
    const d = await pinterestToken({ grant_type: "refresh_token", refresh_token: refresh });
    return { token: d.access_token, expiresAt: inSec(d.expires_in ?? 30 * 86400), refresh: d.refresh_token ?? refresh };
  }
  if (api === "ig_login") { const d = await call(`https://graph.instagram.com/refresh_access_token?${q({ grant_type: "ig_refresh_token", access_token: token })}`); return { token: d.access_token, expiresAt: inSec(d.expires_in), refresh: null }; }
  if (api === "threads") { const d = await call(`https://graph.threads.net/refresh_access_token?${q({ grant_type: "th_refresh_token", access_token: token })}`); return { token: d.access_token, expiresAt: inSec(d.expires_in), refresh: null }; }
  if (!refresh) throw reconnect();
  if (api === "x") {
    const d = await xToken({ grant_type: "refresh_token", refresh_token: refresh });
    return { token: d.access_token, expiresAt: inSec(d.expires_in ?? 7200), refresh: d.refresh_token };
  }
  const d = await call("https://open.tiktokapis.com/v2/oauth/token/", { form: { client_key: String(env.SOCIAL_TIKTOK_CLIENT_KEY), client_secret: String(env.SOCIAL_TIKTOK_CLIENT_SECRET), grant_type: "refresh_token", refresh_token: refresh } });
  return { token: d.access_token, expiresAt: inSec(d.expires_in), refresh: d.refresh_token ?? refresh };
}

// ── publishing ─────────────────────────────────────────────────────────────────────────────────────────────

const isVideo = (u: string) => /\.(mp4|mov|m4v|webm)(\?|$)/i.test(u);

/** X errors never include the remote response in logs (it can contain credentials). */
async function xRequest(path: string, init: RequestInit): Promise<any> {
  let r: Response;
  try { r = await netDeps.http(`https://api.x.com/2${path}`, { ...init, redirect: "error", signal: AbortSignal.timeout(30_000) }); }
  catch { throw new SocialError("X didn't answer; check the post before sending it again", 502); }
  const d = await r.json().catch(() => null);
  if (!r.ok || d?.errors?.length || d?.error) {
    const detail = JSON.stringify(d ?? {}).toLowerCase();
    if (r.status === 401 || d?.error === "invalid_grant") throw reconnect();
    if (r.status === 402 || /credits/.test(detail)) {
      const e = new SocialError("X posting is paused: the ConstructHUB X account is out of credits", 402);
      void recordFailure("job", "X posting credits", e);
      throw e;
    }
    if (r.status === 429) throw new SocialError("X is limiting how fast we post; try again later", 429);
    if (/duplicate/.test(detail)) throw new SocialError("X already has this content; change the text before posting again");
    throw new SocialError("X refused the request; check the content and account permissions", r.status >= 500 ? 502 : 400);
  }
  if (r.status === 204) return {};
  if (!d) throw new SocialError("X sent an unreadable answer", 502);
  return d;
}
function xCall(path: string, token: string, json?: unknown, method?: string) {
  return xRequest(path, { method: method ?? (json === undefined ? "GET" : "POST"), headers: { Authorization: `Bearer ${token}`, ...(json === undefined ? {} : { "Content-Type": "application/json" }) }, ...(json === undefined ? {} : { body: JSON.stringify(json) }) });
}
async function xToken(form: Record<string, string>) {
  const env = netDeps.env();
  const d = await xRequest("/oauth2/token", { method: "POST", headers: { Authorization: `Basic ${Buffer.from(`${env.SOCIAL_X_CLIENT_ID}:${env.SOCIAL_X_CLIENT_SECRET}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });
  if (!d.access_token || !d.refresh_token) throw new SocialError("X did not return a renewable sign-in; reconnect the account", 409);
  return d;
}
export async function xDelete(token: string, id: string): Promise<void> {
  const d = await xCall(`/tweets/${encodeURIComponent(id)}`, token, undefined, "DELETE");
  if (d.data?.deleted !== true) throw new SocialError("X did not confirm deletion; check the post on X", 502);
}
/** Built-in HTTPS transport with the same pinned-public-DNS policy as sitescan/http. */
function xMediaFetch(url: string): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      agent: false,
      signal: AbortSignal.timeout(60_000),
      lookup: (hostname, options, callback) => lookup(hostname, { all: true }, (err, addresses) => {
        if (err || !addresses.length || addresses.some((a) => !publicIP(a.address))) return callback(new Error("Media must use a public address"), "", 4);
        if ((options as any).all) (callback as any)(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      }),
    }, (response) => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error("Media download failed")); return; }
      const chunks: Buffer[] = []; let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 250 * 1024 * 1024) request.destroy(new Error("Media too large"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => resolve(new Response(new Uint8Array(Buffer.concat(chunks)))));
    });
    request.on("error", reject);
  });
}
/** The same transport, streamed to a file on disk: a video never sits in memory whole (YouTube, ./native-youtube.ts). Returns the bytes written. */
function xMediaFile(url: string, path: string, max: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      agent: false,
      signal: AbortSignal.timeout(15 * 60_000),
      lookup: (hostname, options, callback) => lookup(hostname, { all: true }, (err, addresses) => {
        if (err || !addresses.length || addresses.some((a) => !publicIP(a.address))) return callback(new Error("Media must use a public address"), "", 4);
        if ((options as any).all) (callback as any)(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      }),
    }, (response) => {
      if (response.statusCode !== 200) { response.resume(); reject(new Error("Media download failed")); return; }
      let size = 0;
      response.on("data", (chunk: Buffer) => { size += chunk.length; if (size > max) request.destroy(new Error("Media too large")); });
      pipeline(response, createWriteStream(path)).then(() => (size ? resolve(size) : reject(new Error("Media is empty"))), reject);
    });
    request.on("error", reject);
  });
}
async function xUpload(token: string, url: string): Promise<string> {
  // Pin public DNS results to the socket, reject redirects, bound bytes; no bearer on media downloads.
  const safe = siteUrl(url);
  if (!safe.startsWith("https://")) throw new SocialError("Use a public HTTPS media URL");
  let file: Buffer;
  try {
    const response = await netDeps.mediaHttp(safe);
    if (!response.ok) throw new Error("download failed");
    file = Buffer.from(await response.arrayBuffer());
    if (!file.length || file.length > 250 * 1024 * 1024) throw new Error("invalid size");
  } catch { throw new SocialError("X couldn't read the media; use a public HTTPS file under 250 MB"); }
  const video = isVideo(url);
  const type = video ? (/\.mov(?:\?|$)/i.test(url) ? "video/quicktime" : "video/mp4") : (/\.png(?:\?|$)/i.test(url) ? "image/png" : /\.webp(?:\?|$)/i.test(url) ? "image/webp" : "image/jpeg");
  const bytes = new Uint8Array(file);
  const multipart = async (path: string, data: Uint8Array, fields: Record<string, string>) => {
    const body = new FormData();
    body.set("media", new Blob([data as BlobPart], { type }), "media");
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    return xRequest(path, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body });
  };
  let d: any;
  if (!video) d = await multipart("/media/upload", bytes, { media_category: "tweet_image" });
  else {
    d = await xCall("/media/upload/initialize", token, { media_type: type, total_bytes: bytes.length, media_category: "tweet_video" });
    const id = d.data?.id;
    if (!id) throw new SocialError("X did not confirm the media upload", 502);
    for (let offset = 0, i = 0; offset < bytes.length; offset += 5 * 1024 * 1024, i++) {
      await multipart(`/media/upload/${id}/append`, bytes.slice(offset, offset + 5 * 1024 * 1024), { segment_index: String(i) });
    }
    d = await xCall(`/media/upload/${id}/finalize`, token, undefined, "POST");
    for (let i = 0; d.data?.processing_info && d.data.processing_info.state !== "succeeded"; i++) {
      if (d.data.processing_info.state === "failed") throw new SocialError("X couldn't process the video");
      if (i >= 60) throw new SocialError("X took too long to process the video", 502);
      await netDeps.sleep(Math.min(30, Math.max(1, Number(d.data.processing_info.check_after_secs) || 1)) * 1000);
      d = await xCall(`/media/upload?command=STATUS&media_id=${encodeURIComponent(id)}`, token);
    }
    return String(id);
  }
  if (!d.data?.id) throw new SocialError("X did not confirm the media upload", 502);
  return String(d.data.id);
}
async function xPublish(token: string, text: string, media: string[], username: string): Promise<Plan> {
  const { main, reply } = xSplitText(text);
  if (!main && !media.length) throw new SocialError("X needs text or media in the main post after links move to a reply");
  if (xWeightedLength(main) > 280 || xWeightedLength(reply) > 280) throw new SocialError("X main posts and link replies are at most 280 weighted characters");
  if (media.length > 4 || (media.some(isVideo) && media.length !== 1)) throw new SocialError("X takes up to four images or one video");
  const ids: string[] = [];
  for (const url of media) ids.push(await xUpload(token, url));
  const d = await xCall("/tweets", token, { ...(main ? { text: main } : {}), ...(ids.length ? { media: { media_ids: ids } } : {}) });
  if (!d.data?.id) throw new SocialError("X did not confirm the post; check the account before posting again", 502);
  const plan: Plan = { stage: "published", external: String(d.data.id), url: username ? `https://x.com/${username.replace(/^@/, "")}/status/${d.data.id}` : null };
  if (reply) {
    try {
      const sent = await xCall("/tweets", token, { text: reply, reply: { in_reply_to_tweet_id: String(d.data.id) } });
      if (!sent.data?.id) throw new SocialError("X did not confirm the link reply; check X before retrying", 502);
    }
    catch (e) { plan.error = `Main post published. Link reply failed: ${(e as Error).message}`; }
  }
  return plan;
}

/** Threads: what the container looks like. Pure (tested). */
export function threadsPlan(text: string, media: string[]): { kind: "text" } | { kind: "single"; url: string; video: boolean } | { kind: "carousel"; items: { url: string; video: boolean }[] } {
  if (text.length > 500) throw new SocialError("Threads posts are at most 500 characters");
  if (!media.length) return { kind: "text" };
  if (media.length === 1) return { kind: "single", url: media[0], video: isVideo(media[0]) };
  if (media.length > 20) throw new SocialError("Threads carousels take up to 20 photos or videos");
  return { kind: "carousel", items: media.map((url) => ({ url, video: isVideo(url) })) };
}

// ── TikTok: creator info, the post itself (Content Sharing Guidelines, docs/social-apps/tiktok.md §5.2) ─────────

export const TIKTOK_PRIVACY = ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"] as const;
export type CreatorInfo = {
  nickname: string; username: string; avatarUrl: string | null; privacyLevelOptions: string[];
  commentDisabled: boolean; duetDisabled: boolean; stitchDisabled: boolean; maxVideoPostDurationSec: number | null;
  canPost: boolean; message?: string;
};
/** TikTok error codes that mean "this creator can't post right now" (not a broken connection). */
const CANT_POST = ["spam_risk_too_many_posts", "spam_risk_user_banned_from_posting", "reached_active_user_cap", "spam_risk_too_many_pending_share", "spam_risk"];
export const TIKTOK_CANT_POST = "This TikTok account can't post right now. Try again later.";
export const TIKTOK_PRIVACY_CHANGED = "Choose who can view this TikTok post again — your TikTok options changed";
export const TIKTOK_PRIVACY_MISSING = "Choose who can view this TikTok post before it is sent";
export const TIKTOK_BRANDED_PRIVATE = "Branded content visibility cannot be set to private. Choose who can view this TikTok post again";

/** creator_info/query's data → what the post panel shows. Pure (tested). */
export function creatorInfoFrom(d: any): CreatorInfo {
  const opts = Array.isArray(d?.privacy_level_options) ? d.privacy_level_options.map(String).filter((o: string) => (TIKTOK_PRIVACY as readonly string[]).includes(o)) : [];
  const max = Number(d?.max_video_post_duration_sec);
  return {
    nickname: String(d?.creator_nickname ?? ""), username: String(d?.creator_username ?? ""), avatarUrl: typeof d?.creator_avatar_url === "string" ? d.creator_avatar_url : null,
    privacyLevelOptions: opts, commentDisabled: !!d?.comment_disabled, duetDisabled: !!d?.duet_disabled, stitchDisabled: !!d?.stitch_disabled,
    maxVideoPostDurationSec: Number.isFinite(max) && max > 0 ? max : null,
    canPost: opts.length > 0, ...(opts.length ? {} : { message: TIKTOK_CANT_POST }),
  };
}
/** Asked fresh every time (never cached): TikTok requires the panel to reflect the creator's settings now. */
export async function tiktokCreatorInfo(token: string): Promise<CreatorInfo> {
  try {
    const ci = await call("https://open.tiktokapis.com/v2/post/publish/creator_info/query/", { json: {}, bearer: token });
    return creatorInfoFrom(ci.data);
  } catch (e) {
    const code = (e as any)?.tiktokCode;
    if (code && CANT_POST.some((c) => code === c || code.startsWith(`${c}_`))) {
      return { nickname: "", username: "", avatarUrl: null, privacyLevelOptions: [], commentDisabled: true, duetDisabled: true, stitchDisabled: true, maxVideoPostDurationSec: null, canPost: false, message: TIKTOK_CANT_POST };
    }
    throw e;
  }
}
/** Let go of our access at TikTok (disconnect). Best effort: the caller deletes the stored rows either way. */
export async function tiktokRevoke(token: string): Promise<void> {
  const env = netDeps.env();
  await call("https://open.tiktokapis.com/v2/oauth/revoke/", { form: { client_key: String(env.SOCIAL_TIKTOK_CLIENT_KEY), client_secret: String(env.SOCIAL_TIKTOK_CLIENT_SECRET), token } });
}

/** `disableX` (native) or the stored payload's `disabledX` (shared/social.ts postPayload); unknown = not allowed. */
const off = (...v: unknown[]) => { const f = v.find((x) => x !== undefined && x !== null); return f === undefined ? true : !!f; };

/**
 * TikTok: video (one) or photos (up to 35), pulled from our verified domain. Pure (tested).
 * The privacy level is the one the customer chose — never a default, never a silent fallback: when it is missing or the
 * creator no longer offers it (`creator`, from creator_info at send time), the post stops and asks for a new choice.
 */
export function tiktokPlan(text: string, media: string[], target: Record<string, any>, creator?: Pick<CreatorInfo, "privacyLevelOptions" | "commentDisabled" | "duetDisabled" | "stitchDisabled">) {
  if (!media.length) throw new SocialError("TikTok needs a video or photos");
  const videos = media.filter(isVideo);
  if (videos.length && media.length > 1) throw new SocialError("TikTok takes one video, or photos without a video");
  if (!videos.length && media.length > 35) throw new SocialError("TikTok photo posts take up to 35 photos");
  const privacy = typeof target.privacyLevel === "string" ? target.privacyLevel : "";
  if (!privacy) throw new SocialError(TIKTOK_PRIVACY_MISSING);
  if (!(TIKTOK_PRIVACY as readonly string[]).includes(privacy)) throw new SocialError(TIKTOK_PRIVACY_CHANGED);
  if (creator && !creator.privacyLevelOptions.includes(privacy)) throw new SocialError(TIKTOK_PRIVACY_CHANGED);
  if (target.isBrandedContent && privacy === "SELF_ONLY") throw new SocialError(TIKTOK_BRANDED_PRIVATE);
  const brand = { brand_content_toggle: !!target.isBrandedContent, brand_organic_toggle: !!target.isYourBrand };
  const disable_comment = off(target.disableComment, target.disabledComments) || !!creator?.commentDisabled;
  if (videos.length) {
    const post_info = {
      title: text.slice(0, 2200), privacy_level: privacy, disable_comment,
      disable_duet: off(target.disableDuet, target.disabledDuet) || !!creator?.duetDisabled,
      disable_stitch: off(target.disableStitch, target.disabledStitch) || !!creator?.stitchDisabled,
      ...brand, is_aigc: !!target.isAiGenerated,
    };
    return { kind: "video" as const, body: { post_info, source_info: { source: "PULL_FROM_URL", video_url: videos[0] } } };
  }
  // Photo posts: no Duet / Stitch (TikTok's photo post_info has neither).
  const [first, ...rest] = text.split("\n");
  return { kind: "photo" as const, body: {
    post_info: { title: first.slice(0, 90), description: (rest.length ? rest.join("\n") : text).slice(0, 4000), privacy_level: privacy, disable_comment, ...brand },
    source_info: { source: "PULL_FROM_URL", photo_cover_index: 0, photo_images: media },
    post_mode: "DIRECT_POST", media_type: "PHOTO" } };
}

// ── Bluesky (AT Protocol): app-password session, facets, images, video (docs/social-apps/bluesky.md) ─────────────

export const BLUESKY_MAX_GRAPHEMES = 300;
const BLUESKY_IMAGE_BYTES = 1_000_000;          // the PDS refuses larger image blobs
const BLUESKY_VIDEO_BYTES = 100 * 1024 * 1024;  // video.bsky.app's limit
const BLUESKY_VIDEO_HOST = "https://video.bsky.app";
const BLUESKY_PUBLIC_API = "https://public.api.bsky.app";
const BLUESKY_DEFAULT_PDS = "https://bsky.social";
/** Bluesky app passwords are four groups of four, dashes between (never the account's main password). */
export const BLUESKY_APP_PASSWORD = /^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/i;
const BLUESKY_HANDLE = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/** A Bluesky handle as the network wants it: no "@", no spaces, lower case. */
export function blueskyHandle(input: string): string {
  const h = String(input ?? "").trim().replace(/^@/, "").toLowerCase();
  if (!BLUESKY_HANDLE.test(h)) throw new SocialError("Enter the Bluesky handle, like yourbusiness.bsky.social");
  return h;
}
/** The claims of an AT Protocol session JWT (sub = the account's DID, exp = seconds). No signature check: it is only used to find the PDS and the expiry. */
export function jwtClaims(token: string): { sub?: string; exp?: number; aud?: string } {
  try { return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")); } catch { return {}; }
}
const jwtExpiry = (token: string, fallbackSec: number): Date => { const e = Number(jwtClaims(token).exp); return e > 0 ? new Date(e * 1000) : new Date(netDeps.now() + fallbackSec * 1000); };

/**
 * A server we reach because a customer's handle or DID document named it (a self-hosted PDS, its sign-in server, a
 * did:web host) must resolve only to public addresses before we talk to it — the check the Mastodon path makes for
 * a typed server. Bluesky's own fixed hosts are not customer-chosen and are not looked up here.
 */
const BLUESKY_FIXED_HOSTS: ReadonlySet<string> = new Set(["bsky.social", "video.bsky.app", "plc.directory", "public.api.bsky.app"]);
export const blueskyDns = { check: (host: string) => new Promise<void>((resolve, reject) => lookup(host, { all: true }, (err, addresses) => {
  if (err || !addresses.length) reject(new SocialError("That Bluesky account's server didn't answer; try again", 502));
  else if (addresses.some((a) => !publicIP(a.address))) reject(new SocialError("That Bluesky account's server is not on the public internet, so it can't be used here", 400));
  else resolve();
})) };
/** Throws (SocialError) unless `url` is https on a host that resolves only to public addresses. */
export async function blueskyPublicUrl(url: string): Promise<void> {
  let u: URL;
  try { u = new URL(url); } catch { throw new SocialError("Bluesky gave an address that can't be used", 502); }
  if (u.protocol !== "https:") throw new SocialError("Bluesky gave an address that can't be used", 502);
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!BLUESKY_FIXED_HOSTS.has(host)) await blueskyDns.check(host);
}

/** One XRPC call. Bluesky's errors come as { error, message }; expired or revoked sessions ask to reconnect. */
async function atp(base: string, nsid: string, init: { method?: string; bearer?: string; json?: unknown; body?: Uint8Array; contentType?: string; query?: Record<string, string> } = {}): Promise<any> {
  const headers: Record<string, string> = {};
  let body: BodyInit | undefined;
  if (init.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(init.json); }
  else if (init.body) { headers["Content-Type"] = init.contentType ?? "application/octet-stream"; body = init.body as BodyInit; }
  if (init.bearer) headers.Authorization = `Bearer ${init.bearer}`;
  const url = `${base.replace(/\/$/, "")}/xrpc/${nsid}${init.query ? `?${q(init.query)}` : ""}`;
  await blueskyPublicUrl(url);
  let r: Response;
  try { r = await netDeps.http(url, { method: init.method ?? (body ? "POST" : "GET"), headers, body, redirect: "error", signal: AbortSignal.timeout(60_000) }); }
  catch { throw new SocialError("Bluesky didn't answer; check the post before sending it again", 502); }
  const d: any = await r.json().catch(() => null);
  if (!r.ok) {
    const code = String(d?.error ?? "");
    if (r.status === 429 || code === "RateLimitExceeded") throw new SocialError("Bluesky is limiting how fast we post; it will retry shortly", 429);
    // Signing in: a refused handle/password is the customer's to fix, not a lost session.
    if (nsid === "com.atproto.server.createSession" && (r.status === 401 || r.status === 400)) throw new SocialError("Bluesky didn't accept that handle and app password. Make a new app password at bsky.app/settings/app-passwords and try again.", 400);
    if (r.status === 401 || ["ExpiredToken", "InvalidToken", "AuthenticationRequired", "AccountTakedown", "AccountDeactivated"].includes(code)) throw reconnect();
    const say = String(d?.message || code).slice(0, 200);
    throw new SocialError(say ? `Bluesky refused it: ${say}` : "Bluesky refused the request", r.status >= 500 ? 502 : 400);
  }
  if (!d || typeof d !== "object") throw new SocialError("Bluesky sent an unreadable answer", 502);
  return d;
}

/** Where an account lives: its DID document's #atproto_pds service (bsky.social for most; self-hosters differ). Cached for a day. */
const pdsCache = new Map<string, { pds: string; until: number }>();
export async function blueskyPds(did: string): Promise<string> {
  const hit = pdsCache.get(did);
  if (hit && hit.until > netDeps.now()) return hit.pds;
  let doc: any = null;
  try {
    const url = did.startsWith("did:plc:") ? `https://plc.directory/${encodeURIComponent(did)}`
      : did.startsWith("did:web:") ? `https://${did.slice("did:web:".length).split(":")[0]}/.well-known/did.json` : null;
    if (url) { await blueskyPublicUrl(url); const r = await netDeps.http(url, { redirect: "error", signal: AbortSignal.timeout(20_000) }); if (r.ok) doc = await r.json().catch(() => null); }
  } catch { /* fall back to bsky.social */ }
  const svc = Array.isArray(doc?.service) ? doc.service.find((s: any) => s?.id === "#atproto_pds" || s?.type === "AtprotoPersonalDataServer") : null;
  const pds = typeof svc?.serviceEndpoint === "string" && /^https:\/\//.test(svc.serviceEndpoint) ? svc.serviceEndpoint.replace(/\/$/, "") : BLUESKY_DEFAULT_PDS;
  pdsCache.set(did, { pds, until: netDeps.now() + 86_400_000 });
  return pds;
}
/** `@handle` → DID, for mention facets. Null when Bluesky doesn't know it (the mention stays plain text). */
async function blueskyResolve(handle: string): Promise<string | null> {
  try { const d = await atp(BLUESKY_PUBLIC_API, "com.atproto.identity.resolveHandle", { query: { handle } }); return typeof d.did === "string" ? d.did : null; }
  catch { return null; }
}

/** Sign in with a handle and an app password: who it is, the session tokens, and the account's picture. */
export async function blueskyLogin(handleInput: string, appPassword: string): Promise<Signed> {
  const handle = blueskyHandle(handleInput);
  const password = String(appPassword ?? "").trim();
  if (!BLUESKY_APP_PASSWORD.test(password)) throw new SocialError("Use a Bluesky app password (four groups of four, like abcd-efgh-ijkl-mnop), not your main password. Make one at bsky.app/settings/app-passwords.");
  const did = await blueskyResolve(handle);
  if (!did) throw new SocialError("Bluesky doesn't know that handle. Check the spelling (yourbusiness.bsky.social, or your own domain).");
  const pds = await blueskyPds(did);
  const s = await atp(pds, "com.atproto.server.createSession", { json: { identifier: handle, password } });
  if (typeof s.accessJwt !== "string" || typeof s.refreshJwt !== "string" || typeof s.did !== "string") throw new SocialError("Bluesky did not open a session", 502);
  const profile = await atp(pds, "app.bsky.actor.getProfile", { bearer: s.accessJwt, query: { actor: s.did } }).catch(() => ({}));
  return { externalId: s.did, name: `@${typeof s.handle === "string" && s.handle ? s.handle : handle}`, picture: typeof profile.avatar === "string" ? profile.avatar : null,
    token: s.accessJwt, expiresAt: jwtExpiry(s.accessJwt, 7200), refresh: s.refreshJwt, scopes: SCOPES.bluesky };
}
/** A new access token from the refresh token (Bluesky rotates both). */
async function blueskyRefresh(refresh: string | null): Promise<Pick<Signed, "token" | "expiresAt" | "refresh">> {
  if (!refresh) throw reconnect();
  const did = String(jwtClaims(refresh).sub ?? "");
  const pds = did ? await blueskyPds(did) : BLUESKY_DEFAULT_PDS;
  const s = await atp(pds, "com.atproto.server.refreshSession", { method: "POST", bearer: refresh });
  if (typeof s.accessJwt !== "string") throw reconnect();
  return { token: s.accessJwt, expiresAt: jwtExpiry(s.accessJwt, 7200), refresh: typeof s.refreshJwt === "string" ? s.refreshJwt : refresh };
}

/** Graphemes, the unit Bluesky counts (an emoji is 1, not its code points). */
export function blueskyLength(text: string): number {
  let n = 0;
  for (const _ of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text.normalize("NFC"))) n++;
  return n;
}
export type BlueskyFacet = { index: { byteStart: number; byteEnd: number }; features: ({ $type: "app.bsky.richtext.facet#link"; uri: string } | { $type: "app.bsky.richtext.facet#tag"; tag: string } | { $type: "app.bsky.richtext.facet#mention"; did: string })[] };
/**
 * Links, #hashtags and @mentions as facets with UTF-8 byte offsets — without them Bluesky shows plain text. Pure except
 * for mentions, which `resolve` turns into DIDs (unknown handles stay plain). Trailing sentence punctuation stays outside
 * a link, like X's splitter.
 */
export async function blueskyFacets(text: string, resolve: (handle: string) => Promise<string | null> = blueskyResolve): Promise<BlueskyFacet[]> {
  const enc = new TextEncoder();
  const bytesBefore = (i: number) => enc.encode(text.slice(0, i)).length;
  const facets: BlueskyFacet[] = [];
  const link = /(?<![\w@.])((?:https?:\/\/|www\.)[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)/giu;
  for (const m of text.matchAll(link)) {
    let raw = m[1];
    while (/[.,!?;:"'’”)]$/u.test(raw) && !(raw.endsWith(")") && (raw.match(/\(/g) ?? []).length >= (raw.match(/\)/g) ?? []).length)) raw = raw.slice(0, -1);
    const start = m.index!, end = start + raw.length;
    facets.push({ index: { byteStart: bytesBefore(start), byteEnd: bytesBefore(end) }, features: [{ $type: "app.bsky.richtext.facet#link", uri: /^www\./i.test(raw) ? `https://${raw}` : raw }] });
  }
  const tag = /(?<![\w/#@])#([\p{L}\p{N}_]{1,64})(?![\p{L}\p{N}_])/gu;
  for (const m of text.matchAll(tag)) {
    if (/^\d+$/.test(m[1])) continue;   // "#1" is a number, not a tag
    const start = m.index!, end = start + m[0].length;
    facets.push({ index: { byteStart: bytesBefore(start), byteEnd: bytesBefore(end) }, features: [{ $type: "app.bsky.richtext.facet#tag", tag: m[1] }] });
  }
  const mention = /(?<![\w@])@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})(?![\w.])/giu;
  for (const m of text.matchAll(mention)) {
    const did = await resolve(m[1].toLowerCase());
    if (!did) continue;
    const start = m.index!, end = start + m[0].length;
    facets.push({ index: { byteStart: bytesBefore(start), byteEnd: bytesBefore(end) }, features: [{ $type: "app.bsky.richtext.facet#mention", did }] });
  }
  // Facets may not overlap: keep the first by position, drop any that start inside an earlier one.
  facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
  const out: BlueskyFacet[] = [];
  for (const f of facets) if (!out.length || f.index.byteStart >= out[out.length - 1].index.byteEnd) out.push(f);
  return out;
}

/** What a Bluesky post will carry. Pure (tested): ≤ 300 graphemes, up to 4 images or one video, text optional with media. */
export function blueskyPlan(text: string, media: string[]): { kind: "text" } | { kind: "images"; urls: string[] } | { kind: "video"; url: string } {
  if (blueskyLength(text) > BLUESKY_MAX_GRAPHEMES) throw new SocialError(`Bluesky posts are at most ${BLUESKY_MAX_GRAPHEMES} characters`);
  if (!media.length) {
    if (!text.trim()) throw new SocialError("Bluesky needs text, photos or a video");
    return { kind: "text" };
  }
  const videos = media.filter(isVideo);
  if (videos.length) {
    if (media.length > 1) throw new SocialError("Bluesky takes one video, or up to four photos without a video");
    return { kind: "video", url: videos[0] };
  }
  if (media.length > 4) throw new SocialError("Bluesky takes up to four photos");
  return { kind: "images", urls: media };
}
/** A public HTTPS file, through the pinned-DNS transport (no bearer, no redirects), bounded. */
async function blueskyFetch(url: string, max: number, what: string): Promise<Buffer> {
  const safe = siteUrl(url);
  if (!safe.startsWith("https://")) throw new SocialError("Use a public HTTPS media URL");
  try {
    const response = await netDeps.mediaHttp(safe);
    if (!response.ok) throw new Error("download failed");
    const file = Buffer.from(await response.arrayBuffer());
    if (!file.length || file.length > max) throw new Error("invalid size");
    return file;
  } catch { throw new SocialError(`Bluesky couldn't read the ${what}; use a public HTTPS file under ${Math.round(max / 1024 / 1024)} MB`); }
}
/** An image Bluesky will take: under 1,000,000 bytes (re-encoded as JPEG when larger), with its aspect ratio. */
export async function blueskyImage(file: Buffer): Promise<{ bytes: Uint8Array; type: string; width: number; height: number }> {
  const meta = await sharp(file).metadata().catch(() => null);
  if (!meta?.width || !meta?.height) throw new SocialError("Bluesky couldn't read that image; use a JPEG, PNG or WebP");
  const type = meta.format === "png" ? "image/png" : meta.format === "webp" ? "image/webp" : meta.format === "gif" ? "image/gif" : "image/jpeg";
  if (file.length <= BLUESKY_IMAGE_BYTES) return { bytes: new Uint8Array(file), type, width: meta.width, height: meta.height };
  let img = sharp(file).rotate();
  let { width, height } = meta;
  if (Math.max(width, height) > 2000) { img = img.resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true }); const s = 2000 / Math.max(width, height); width = Math.round(width * s); height = Math.round(height * s); }
  for (const quality of [85, 75, 65, 55, 45]) {
    const out = await img.jpeg({ quality, mozjpeg: true }).toBuffer();
    if (out.length <= BLUESKY_IMAGE_BYTES) return { bytes: new Uint8Array(out), type: "image/jpeg", width, height };
  }
  throw new SocialError("That image is too large for Bluesky even after shrinking; use a smaller one");
}
async function blueskyUploadImages(pds: string, token: string, urls: string[]) {
  const images: any[] = [];
  for (const url of urls) {
    const img = await blueskyImage(await blueskyFetch(url, 50 * 1024 * 1024, "photo"));
    const d = await atp(pds, "com.atproto.repo.uploadBlob", { bearer: token, body: img.bytes, contentType: img.type });
    if (!d.blob) throw new SocialError("Bluesky did not confirm the photo upload", 502);
    images.push({ image: d.blob, alt: "", aspectRatio: { width: img.width, height: img.height } });
  }
  return { $type: "app.bsky.embed.images", images };
}
/** Video goes through video.bsky.app with a service token from the account's PDS, then is polled until processed. */
async function blueskyUploadVideo(pds: string, did: string, token: string, url: string) {
  const file = await blueskyFetch(url, BLUESKY_VIDEO_BYTES, "video");
  const aud = `did:web:${new URL(pds).host}`;
  const auth = await atp(pds, "com.atproto.server.getServiceAuth", { bearer: token, query: { aud, lxm: "com.atproto.repo.uploadBlob", exp: String(Math.floor(netDeps.now() / 1000) + 30 * 60) } });
  if (typeof auth.token !== "string") throw new SocialError("Bluesky did not allow the video upload", 502);
  let job = await atp(BLUESKY_VIDEO_HOST, "app.bsky.video.uploadVideo", { bearer: auth.token, body: new Uint8Array(file), contentType: /\.mov(?:\?|$)/i.test(url) ? "video/quicktime" : "video/mp4", query: { did, name: `video-${netDeps.now()}.mp4` } });
  for (let i = 0; !job.blob && job.jobStatus?.state !== "JOB_STATE_COMPLETED"; i++) {
    const st = job.jobStatus ?? job;
    if (st.state === "JOB_STATE_FAILED") throw new SocialError(`Bluesky couldn't process the video${st.error ? `: ${String(st.error).slice(0, 160)}` : ""}`);
    if (st.blob) { job = st; break; }
    if (i >= 90) throw new SocialError("Bluesky took too long to process the video", 502);
    await netDeps.sleep(3000);
    const jobId = st.jobId ?? job.jobId;
    if (!jobId) throw new SocialError("Bluesky did not confirm the video upload", 502);
    job = await atp(BLUESKY_VIDEO_HOST, "app.bsky.video.getJobStatus", { bearer: auth.token, query: { jobId: String(jobId) } });
  }
  const blob = job.blob ?? job.jobStatus?.blob;
  if (!blob) throw new SocialError("Bluesky did not return the processed video", 502);
  return { $type: "app.bsky.embed.video", video: blob };
}
/** One post on Bluesky: text with facets, photos or a video. Published at once — there is nothing to poll. */
async function blueskyPublish(did: string, token: string, text: string, media: string[], handle: string): Promise<Plan> {
  const plan = blueskyPlan(text, media);
  const pds = await blueskyPds(did);
  const record: Record<string, unknown> = { $type: "app.bsky.feed.post", text: text.normalize("NFC"), createdAt: new Date(netDeps.now()).toISOString() };
  const facets = await blueskyFacets(record.text as string);
  if (facets.length) record.facets = facets;
  if (plan.kind === "images") record.embed = await blueskyUploadImages(pds, token, plan.urls);
  if (plan.kind === "video") record.embed = await blueskyUploadVideo(pds, did, token, plan.url);
  const d = await atp(pds, "com.atproto.repo.createRecord", { bearer: token, json: { repo: did, collection: "app.bsky.feed.post", record } });
  if (typeof d.uri !== "string") throw new SocialError("Bluesky did not confirm the post; check the account before posting again", 502);
  const rkey = d.uri.split("/").pop();
  return { stage: "published", external: d.uri, url: handle && rkey ? `https://bsky.app/profile/${handle.replace(/^@/, "")}/post/${rkey}` : null };
}
/** Take a post down on Bluesky (disconnect keeps the session; deleting a post needs it). */
export async function blueskyDelete(did: string, token: string, uri: string): Promise<void> {
  const m = /^at:\/\/([^/]+)\/app\.bsky\.feed\.post\/([\w.:~-]+)$/.exec(uri);
  if (!m) throw new SocialError("That isn't a Bluesky post", 400);
  await atp(await blueskyPds(did), "com.atproto.repo.deleteRecord", { bearer: token, json: { repo: did, collection: "app.bsky.feed.post", rkey: m[2] } });
}

// ── Pinterest (API v5): OAuth app, boards, image / carousel / video pins (docs/social-apps/pinterest.md) ─────────

const PINTEREST_API = "https://api.pinterest.com/v5";
const PINTEREST_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;   // Pinterest's limit for a video pin is 2 GB; ours is bounded by the media transport
export const PINTEREST_TITLE_MAX = 100;
export const PINTEREST_DESCRIPTION_MAX = 800;

/** One v5 call. Pinterest's errors come as { code, message }; 401 asks to reconnect; a Trial-access app is told so. */
async function pinterestRequest(path: string, init: RequestInit & { bearer?: string; json?: unknown; basic?: string; form?: Record<string, string> } = {}): Promise<any> {
  const headers: Record<string, string> = {};
  let body: BodyInit | undefined;
  if (init.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(init.json); }
  if (init.form) { headers["Content-Type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(init.form); }
  if (init.bearer) headers.Authorization = `Bearer ${init.bearer}`;
  if (init.basic) headers.Authorization = `Basic ${init.basic}`;
  let r: Response;
  try { r = await netDeps.http(`${PINTEREST_API}${path}`, { method: init.method ?? (body ? "POST" : "GET"), headers, body, redirect: "error", signal: AbortSignal.timeout(60_000) }); }
  catch { throw new SocialError("Pinterest didn't answer; check the post before sending it again", 502); }
  if (r.status === 204) return {};
  const d: any = await r.json().catch(() => null);
  if (!r.ok) {
    const say = String(d?.message ?? "").slice(0, 200);
    if (r.status === 401 || /token.*(expired|invalid)|invalid_grant/i.test(say)) throw reconnect();
    if (r.status === 429) throw new SocialError("Pinterest is limiting how fast we post; it will retry shortly", 429);
    if (r.status === 403 && /trial/i.test(say)) throw new SocialError("Pinterest only lets this app post to the ConstructHUB account until Pinterest approves it (Standard access)", 403);
    throw new SocialError(say ? `Pinterest refused it: ${say}` : "Pinterest refused the request", r.status >= 500 ? 502 : 400);
  }
  if (!d || typeof d !== "object") throw new SocialError("Pinterest sent an unreadable answer", 502);
  return d;
}
const pinterestCall = (path: string, token: string, json?: unknown, method?: string) => pinterestRequest(path, { method: method ?? (json === undefined ? "GET" : "POST"), bearer: token, ...(json === undefined ? {} : { json }) });
/** OAuth token calls: the app's id and secret as HTTP Basic (Pinterest v5). */
async function pinterestToken(form: Record<string, string>) {
  const env = netDeps.env();
  const d = await pinterestRequest("/oauth/token", { method: "POST", basic: Buffer.from(`${env.SOCIAL_PINTEREST_APP_ID}:${env.SOCIAL_PINTEREST_APP_SECRET}`).toString("base64"), form });
  if (!d.access_token) throw new SocialError("Pinterest did not return a sign-in; reconnect the account", 409);
  return d;
}
/** The boards this account can pin to (all pages). */
export async function pinterestBoards(token: string): Promise<{ id: string; name: string }[]> {
  const out: { id: string; name: string }[] = [];
  for (let bookmark: string | null = null, i = 0; i < 20; i++) {
    const d = await pinterestCall(`/boards?${q({ page_size: 250, ...(bookmark ? { bookmark } : {}) })}`, token);
    for (const b of Array.isArray(d.items) ? d.items : []) if (b?.id) out.push({ id: String(b.id), name: String(b.name || b.id) });
    bookmark = typeof d.bookmark === "string" && d.bookmark ? d.bookmark : null;
    if (!bookmark) break;
  }
  return out;
}
const firstLink = /(?:https?:\/\/|www\.)[^\s<>()]+/i;
/**
 * What a pin will carry. Pure (tested): a board is required; title ≤ 100 (the composer's, else the first line); description ≤ 800;
 * the first link in the text becomes the pin's link; one photo, a carousel of 2–5 photos, or one video (with a cover photo
 * when one is given, else a frame from the video).
 */
export function pinterestPlan(text: string, media: string[], target: Record<string, any>) {
  const boardId = String(target.boardId ?? "").trim();
  if (!/^\d{1,30}$/.test(boardId)) throw new SocialError("Choose a Pinterest board for this post");
  if (!media.length) throw new SocialError("Pinterest needs a photo or a video");
  const lines = text.trim().split("\n").map((l) => l.trim()).filter(Boolean);
  const title = String(target.title ?? "").trim().slice(0, PINTEREST_TITLE_MAX) || (lines[0] ?? "").slice(0, PINTEREST_TITLE_MAX);
  if (!title) throw new SocialError("Pinterest needs a title or a first line of text");
  const link = text.match(firstLink)?.[0].replace(/[.,!?;:"'’”)]+$/u, "");
  const base = { boardId, title, description: text.trim().slice(0, PINTEREST_DESCRIPTION_MAX), link: link ? (/^www\./i.test(link) ? `https://${link}` : link) : null };
  const videos = media.filter(isVideo), images = media.filter((u) => !isVideo(u));
  if (videos.length > 1) throw new SocialError("Pinterest takes one video per pin");
  if (videos.length) return { ...base, kind: "video" as const, url: videos[0], cover: images[0] ?? null };
  if (images.length > 5) throw new SocialError("Pinterest carousels take up to five photos");
  return images.length === 1 ? { ...base, kind: "image" as const, url: images[0] } : { ...base, kind: "carousel" as const, urls: images };
}
/** A cover for a video pin: the customer's photo, else the frame one second in (ffmpeg). Returns JPEG bytes. */
export async function pinterestCover(video: Buffer, coverUrl: string | null): Promise<Buffer> {
  if (coverUrl) return blueskyFetchPublic(coverUrl, 50 * 1024 * 1024, "cover photo");
  const dir = await mkdtemp(join(tmpdir(), "chub-pin-"));
  try {
    const src = join(dir, "video.mp4"), out = join(dir, "cover.jpg");
    await writeFile(src, video);
    await new Promise<void>((resolve, reject) => execFile("ffmpeg", ["-y", "-loglevel", "error", "-ss", "1", "-i", src, "-frames:v", "1", "-q:v", "3", out], { timeout: 60_000 }, (e) => (e ? reject(e) : resolve())));
    return await readFile(out);
  } catch { throw new SocialError("Pinterest video pins need a cover photo: add one photo with the video"); }
  finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
const blueskyFetchPublic = (url: string, max: number, what: string) => blueskyFetch(url, max, what);
/** Video: register, upload to Pinterest's storage, wait for processing; returns the media id. */
async function pinterestUploadVideo(token: string, file: Buffer): Promise<string> {
  const reg = await pinterestCall("/media", token, { media_type: "video" });
  const id = reg.media_id, uploadUrl = reg.upload_url, params = reg.upload_parameters;
  if (typeof id !== "string" || typeof uploadUrl !== "string" || !params || typeof params !== "object") throw new SocialError("Pinterest did not start the video upload", 502);
  if (!/^https:\/\//.test(uploadUrl)) throw new SocialError("Pinterest sent an unusable upload address", 502);
  const form = new FormData();
  for (const [k, v] of Object.entries(params as Record<string, string>)) form.set(k, String(v));
  form.set("file", new Blob([new Uint8Array(file) as BlobPart], { type: "video/mp4" }), "video.mp4");
  let up: Response;
  try { up = await netDeps.http(uploadUrl, { method: "POST", body: form, redirect: "error", signal: AbortSignal.timeout(10 * 60_000) }); }
  catch { throw new SocialError("Pinterest's storage didn't accept the video; try again", 502); }
  if (!up.ok) throw new SocialError("Pinterest's storage refused the video", 502);
  for (let i = 0; ; i++) {
    const s = await pinterestCall(`/media/${encodeURIComponent(id)}`, token);
    if (s.status === "succeeded") return id;
    if (s.status === "failed") throw new SocialError("Pinterest couldn't process the video");
    if (i >= 60) throw new SocialError("Pinterest took too long to process the video", 502);
    await netDeps.sleep(5000);
  }
}
/** One pin: image, carousel or video. Pinterest returns the pin at once (a video keeps processing behind it). */
async function pinterestPublish(token: string, text: string, media: string[], target: Record<string, any>): Promise<Plan> {
  const plan = pinterestPlan(text, media, target);
  const body: Record<string, unknown> = { board_id: plan.boardId, title: plan.title, description: plan.description, ...(plan.link ? { link: plan.link } : {}) };
  if (plan.kind === "image") body.media_source = { source_type: "image_url", url: plan.url };
  else if (plan.kind === "carousel") body.media_source = { source_type: "multiple_image_urls", items: plan.urls.map((url) => ({ url })) };
  else {
    const video = await blueskyFetch(plan.url, Math.min(PINTEREST_VIDEO_BYTES, 250 * 1024 * 1024), "video");
    const cover = await pinterestCover(video, plan.cover);
    const mediaId = await pinterestUploadVideo(token, video);
    body.media_source = { source_type: "video_id", media_id: mediaId, cover_image_content_type: "image/jpeg", cover_image_data: cover.toString("base64") };
  }
  const d = await pinterestCall("/pins", token, body);
  if (!d?.id) throw new SocialError("Pinterest did not confirm the pin; check the board before posting again", 502);
  return { stage: "published", external: String(d.id), url: `https://www.pinterest.com/pin/${d.id}/` };
}
export async function pinterestDelete(token: string, id: string): Promise<void> {
  if (!/^\d{1,30}$/.test(id)) throw new SocialError("That isn't a Pinterest pin", 400);
  await pinterestCall(`/pins/${id}`, token, undefined, "DELETE");
}


// ── Reddit, Mastodon, Tumblr (docs/social-apps) ───────────────────────────────────────────────────────────────

const REDDIT_UA = "web:com.constructhub:v1.0 (ConstructHUB social publishing)";
async function redditToken(form: Record<string, string>): Promise<any> {
  const env = netDeps.env();
  const basic = Buffer.from(`${env.SOCIAL_REDDIT_CLIENT_ID}:${env.SOCIAL_REDDIT_CLIENT_SECRET}`).toString("base64");
  let r: Response;
  try { r = await netDeps.http("https://www.reddit.com/api/v1/access_token", { method: "POST", headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded", "User-Agent": REDDIT_UA }, body: new URLSearchParams(form), redirect: "error", signal: AbortSignal.timeout(30_000) }); }
  catch { throw new SocialError("Reddit didn't answer; try again", 502); }
  const d: any = await r.json().catch(() => null);
  if (!r.ok || !d?.access_token) { if (r.status === 401) throw reconnect(); throw new SocialError("Reddit refused the sign-in; reconnect the account", r.status >= 500 ? 502 : 400); }
  return d;
}
async function redditCall(path: string, token: string, init: { method?: string; form?: Record<string, string> } = {}): Promise<any> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, "User-Agent": REDDIT_UA };
  let body: BodyInit | undefined;
  if (init.form) { headers["Content-Type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams({ ...init.form, raw_json: "1", api_type: "json" }); }
  let r: Response;
  try { r = await netDeps.http(`https://oauth.reddit.com${path}`, { method: init.method ?? (body ? "POST" : "GET"), headers, body, redirect: "error", signal: AbortSignal.timeout(30_000) }); }
  catch { throw new SocialError("Reddit didn't answer; check the post before sending it again", 502); }
  const d: any = await r.json().catch(() => null);
  if (r.status === 401) throw reconnect();
  if (r.status === 429) throw new SocialError("Reddit is limiting how fast we post; it will retry shortly", 429);
  if (!r.ok) throw new SocialError("Reddit refused the request", r.status >= 500 ? 502 : 400);
  return d;
}
async function redditExchange(code: string): Promise<Signed> {
  const t = await redditToken({ grant_type: "authorization_code", code, redirect_uri: netRedirect("reddit") });
  const granted = String(t.scope ?? "").split(/[\s,]+/).filter(Boolean);
  if (!granted.includes("submit")) throw new SocialError("Reddit didn't allow posting. Connect again and allow every permission it asks for.");
  const me = await redditCall("/api/v1/me", t.access_token);
  if (!me?.name) throw new SocialError("Reddit did not identify the signed-in account", 502);
  const icon = typeof me.icon_img === "string" ? me.icon_img.split("?")[0] : (typeof me.subreddit?.icon_img === "string" ? me.subreddit.icon_img.split("?")[0] : null);
  return { externalId: String(me.id ?? me.name), name: `u/${me.name}`, picture: icon || null, token: t.access_token, expiresAt: inSec(t.expires_in ?? 3600), refresh: t.refresh_token ?? null, scopes: granted };
}
async function redditRefresh(refresh: string): Promise<Pick<Signed, "token" | "expiresAt" | "refresh">> {
  const t = await redditToken({ grant_type: "refresh_token", refresh_token: refresh });
  return { token: t.access_token, expiresAt: inSec(t.expires_in ?? 3600), refresh: t.refresh_token ?? refresh };
}
/** The subreddits this account may post to — its subscriptions, plus its own profile (for u/ posts). */
export async function redditSubreddits(token: string): Promise<{ id: string; name: string }[]> {
  const out: { id: string; name: string }[] = [];
  const me = await redditCall("/api/v1/me", token).catch(() => null);
  if (me?.name) out.push({ id: `u_${me.name}`, name: `u/${me.name} (your profile)` });
  const d = await redditCall("/subreddits/mine/subscriber?limit=100", token).catch(() => null);
  for (const c of (Array.isArray(d?.data?.children) ? d.data.children : [])) {
    const s = c?.data;
    if (s?.display_name && !s.quarantine && s.submission_type !== "none") out.push({ id: String(s.display_name), name: `r/${s.display_name}` });
  }
  return out.slice(0, 100);
}
/** Reddit self (text) post to a subreddit; image posts are a later addition (the asset-lease flow). */
async function redditPublish(token: string, text: string, media: string[], target: Record<string, any>): Promise<Plan> {
  const sr = String(target.subreddit ?? "").replace(/^[ru]\//, "");
  const title = String(target.title ?? "").trim();
  if (!sr) throw new SocialError("Choose a subreddit for the Reddit post");
  if (!title) throw new SocialError("Reddit needs a title");
  if (title.length > 300) throw new SocialError("Reddit titles are at most 300 characters");
  if (media.length) throw new SocialError("Reddit image posts aren't supported here yet — post a text update for now");
  const d = await redditCall("/api/submit", token, { form: { sr, title: title.slice(0, 300), kind: "self", text: text.slice(0, 40000), resubmit: "true", sendreplies: "true" } });
  const errs = d?.json?.errors;
  if (Array.isArray(errs) && errs.length) throw new SocialError(`Reddit refused it: ${String(errs[0]?.[1] ?? errs[0]?.[0] ?? "rejected").slice(0, 160)}`);
  const data = d?.json?.data;
  const name = typeof data?.name === "string" ? data.name : (typeof data?.id === "string" ? `t3_${data.id}` : "");
  if (!name) throw new SocialError("Reddit didn't confirm the post; check the subreddit before posting again", 502);
  return { stage: "published", external: name, url: typeof data?.url === "string" ? data.url : null };
}
export async function redditDelete(token: string, fullname: string): Promise<void> {
  if (!/^t3_\w+$/.test(fullname)) throw new SocialError("That isn't a Reddit post", 400);
  await redditCall("/api/del", token, { form: { id: fullname } });
}

const MASTODON_HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
/** A Mastodon server from what the customer typed (strips scheme, path, "@user@"). */
export function mastodonHost(input: string): string {
  let h = String(input ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/^@/, "");
  if (h.includes("@")) h = h.split("@").filter(Boolean).pop() ?? "";
  if (!MASTODON_HOST.test(h) || !/[a-z]/.test(h.split(".").pop() ?? "")) throw new SocialError("Enter your Mastodon server, like mastodon.social");
  return h;
}
/** A customer-typed server must resolve only to public addresses before we talk to it (no internal hosts). */
export const mastodonDns = { check: (host: string) => new Promise<void>((resolve, reject) => lookup(host, { all: true }, (err, addresses) => {
  if (err || !addresses.length || addresses.some((a) => !publicIP(a.address))) reject(new SocialError("That Mastodon server didn't answer; check the address and try again", 400));
  else resolve();
})) };
async function mastodonApi(instance: string, path: string, init: { method?: string; token?: string; form?: Record<string, string>; body?: FormData } = {}): Promise<any> {
  const headers: Record<string, string> = {};
  let body: BodyInit | undefined;
  if (init.form) { headers["Content-Type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(init.form); }
  else if (init.body) body = init.body as BodyInit;
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  await mastodonDns.check(mastodonHost(instance));
  let r: Response;
  try { r = await netDeps.http(`https://${instance}${path}`, { method: init.method ?? (body ? "POST" : "GET"), headers, body, redirect: "error", signal: AbortSignal.timeout(60_000) }); }
  catch { throw new SocialError("That Mastodon server didn't answer; check the address and try again", 502); }
  const d: any = await r.json().catch(() => null);
  if (r.status === 401) throw reconnect();
  if (r.status === 429) throw new SocialError("Mastodon is limiting how fast we post; it will retry shortly", 429);
  if (!r.ok) { const say = String(d?.error ?? "").slice(0, 160); throw new SocialError(say ? `Mastodon refused it: ${say}` : "Mastodon refused the request", r.status >= 500 ? 502 : 400); }
  if (!d || typeof d !== "object") throw new SocialError("Mastodon sent an unreadable answer", 502);
  return d;
}
/** Register ConstructHUB as an app on the customer's own Mastodon server (each instance issues its own keys). */
export async function mastodonRegisterApp(instance: string): Promise<{ clientId: string; clientSecret: string }> {
  const d = await mastodonApi(instance, "/api/v1/apps", { form: { client_name: "ConstructHUB", redirect_uris: netRedirect("mastodon"), scopes: SCOPES.mastodon.join(" "), website: base() } });
  if (!d?.client_id || !d?.client_secret) throw new SocialError("That Mastodon server didn't register ConstructHUB; check the address", 502);
  return { clientId: String(d.client_id), clientSecret: String(d.client_secret) };
}
export function mastodonAuthorizeUrl(instance: string, clientId: string, state: string): string {
  return `https://${instance}/oauth/authorize?${q({ client_id: clientId, redirect_uri: netRedirect("mastodon"), response_type: "code", scope: SCOPES.mastodon.join(" "), state })}`;
}
export async function mastodonExchange(instance: string, clientId: string, clientSecret: string, code: string): Promise<Signed> {
  const t = await mastodonApi(instance, "/oauth/token", { form: { client_id: clientId, client_secret: clientSecret, grant_type: "authorization_code", code, redirect_uri: netRedirect("mastodon"), scope: SCOPES.mastodon.join(" ") } });
  if (!t?.access_token) throw new SocialError("Mastodon did not return a sign-in", 502);
  const me = await mastodonApi(instance, "/api/v1/accounts/verify_credentials", { token: t.access_token });
  if (!me?.username) throw new SocialError("Mastodon did not identify the signed-in account", 502);
  return { externalId: String(me.id ?? me.username), name: `@${me.username}@${instance}`, picture: typeof me.avatar === "string" ? me.avatar : null, token: t.access_token, expiresAt: null, refresh: null, scopes: SCOPES.mastodon };
}
async function mastodonUpload(instance: string, token: string, url: string): Promise<string> {
  const safe = siteUrl(url);
  if (!safe.startsWith("https://")) throw new SocialError("Use a public HTTPS media URL");
  let file: Buffer;
  try { const resp = await netDeps.mediaHttp(safe); if (!resp.ok) throw new Error("dl"); file = Buffer.from(await resp.arrayBuffer()); if (!file.length || file.length > 200 * 1024 * 1024) throw new Error("size"); }
  catch { throw new SocialError("Mastodon couldn't read the media; use a public HTTPS file under 200 MB", 400); }
  const video = isVideo(url);
  const type = video ? (/\.mov(?:\?|$)/i.test(url) ? "video/quicktime" : /\.webm(?:\?|$)/i.test(url) ? "video/webm" : "video/mp4")
    : (/\.png(?:\?|$)/i.test(url) ? "image/png" : /\.gif(?:\?|$)/i.test(url) ? "image/gif" : /\.webp(?:\?|$)/i.test(url) ? "image/webp" : "image/jpeg");
  const fd = new FormData();
  fd.set("file", new Blob([new Uint8Array(file) as BlobPart], { type }), video ? "media.mp4" : "media.jpg");
  const d = await mastodonApi(instance, "/api/v2/media", { token, body: fd });
  if (!d?.id) throw new SocialError("Mastodon did not accept the media", 502);
  return String(d.id);
}
async function mastodonPublish(instance: string, token: string, text: string, media: string[]): Promise<Plan> {
  if (!instance) throw reconnect();
  if (media.length > 4) throw new SocialError("Mastodon takes up to four images, or one video");
  if (media.some(isVideo) && media.length > 1) throw new SocialError("Mastodon takes one video, or up to four images");
  const ids: string[] = [];
  for (const u of media) ids.push(await mastodonUpload(instance, token, u));
  if (!text && !ids.length) throw new SocialError("Mastodon needs text or media");
  const params = new URLSearchParams();
  if (text) params.set("status", text);
  for (const id of ids) params.append("media_ids[]", id);
  await mastodonDns.check(mastodonHost(instance));
  const idem = createHash("sha256").update(`${instance}:${token.slice(-8)}:${text}:${ids.join(",")}`).digest("hex");
  let r: Response;
  try { r = await netDeps.http(`https://${instance}/api/v1/statuses`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": idem }, body: params, redirect: "error", signal: AbortSignal.timeout(60_000) }); }
  catch { throw new SocialError("Mastodon didn't answer; check the post before sending it again", 502); }
  const d: any = await r.json().catch(() => null);
  if (r.status === 401) throw reconnect();
  if (!r.ok || !d?.id) { const say = String(d?.error ?? "").slice(0, 160); throw new SocialError(say ? `Mastodon refused it: ${say}` : "Mastodon did not confirm the post", r.status >= 500 ? 502 : 400); }
  return { stage: "published", external: String(d.id), url: typeof d.url === "string" ? d.url : null };
}
export async function mastodonDelete(instance: string, token: string, id: string): Promise<void> {
  if (!instance || !/^\w{1,40}$/.test(id)) throw new SocialError("That isn't a Mastodon post", 400);
  await mastodonApi(instance, `/api/v1/statuses/${id}`, { method: "DELETE", token });
}

async function tumblrTokenCall(form: Record<string, string>): Promise<any> {
  const env = netDeps.env();
  let r: Response;
  try { r = await netDeps.http("https://api.tumblr.com/v2/oauth2/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...form, client_id: String(env.SOCIAL_TUMBLR_CLIENT_ID), client_secret: String(env.SOCIAL_TUMBLR_CLIENT_SECRET) }), redirect: "error", signal: AbortSignal.timeout(30_000) }); }
  catch { throw new SocialError("Tumblr didn't answer; try again", 502); }
  const d: any = await r.json().catch(() => null);
  if (!r.ok || !d?.access_token) { if (r.status === 401) throw reconnect(); throw new SocialError("Tumblr refused the sign-in; reconnect the account", r.status >= 500 ? 502 : 400); }
  return d;
}
async function tumblrFetch(url: string, init: { method?: string; token?: string; form?: Record<string, string>; json?: unknown } = {}): Promise<any> {
  const headers: Record<string, string> = {};
  let body: BodyInit | undefined;
  if (init.form) { headers["Content-Type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(init.form); }
  if (init.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(init.json); }
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  let r: Response;
  try { r = await netDeps.http(url, { method: init.method ?? (body ? "POST" : "GET"), headers, body, redirect: "error", signal: AbortSignal.timeout(30_000) }); }
  catch { throw new SocialError("Tumblr didn't answer; check the post before sending it again", 502); }
  const d: any = await r.json().catch(() => null);
  const status = Number(d?.meta?.status ?? r.status);
  if (status === 401) throw reconnect();
  if (status === 429) throw new SocialError("Tumblr is limiting how fast we post; it will retry shortly", 429);
  if (!r.ok || status >= 400) { const say = String(d?.errors?.[0]?.detail || d?.meta?.msg || "").slice(0, 160); throw new SocialError(say ? `Tumblr refused it: ${say}` : "Tumblr refused the request", status >= 500 ? 502 : 400); }
  return d;
}
async function tumblrExchange(code: string): Promise<Signed> {
  const t = await tumblrTokenCall({ grant_type: "authorization_code", code, redirect_uri: netRedirect("tumblr") });
  const info = await tumblrFetch("https://api.tumblr.com/v2/user/info", { token: t.access_token });
  const u = info?.response?.user;
  if (!u?.name) throw new SocialError("Tumblr did not identify the signed-in account", 502);
  const primary = Array.isArray(u.blogs) ? (u.blogs.find((b: any) => b.primary) ?? u.blogs[0]) : null;
  return { externalId: String(u.name), name: primary?.name ? `@${primary.name}` : `@${u.name}`, picture: primary?.avatar?.[0]?.url ?? null, token: t.access_token, expiresAt: inSec(t.expires_in ?? 3600), refresh: t.refresh_token ?? null, scopes: SCOPES.tumblr };
}
async function tumblrRefreshToken(refresh: string): Promise<Pick<Signed, "token" | "expiresAt" | "refresh">> {
  const t = await tumblrTokenCall({ grant_type: "refresh_token", refresh_token: refresh });
  return { token: t.access_token, expiresAt: inSec(t.expires_in ?? 3600), refresh: t.refresh_token ?? refresh };
}
/** The blogs this Tumblr account can post to (the composer keeps the chosen one on the post). */
export async function tumblrBlogs(token: string): Promise<{ id: string; name: string }[]> {
  const info = await tumblrFetch("https://api.tumblr.com/v2/user/info", { token });
  const blogs = Array.isArray(info?.response?.user?.blogs) ? info.response.user.blogs : [];
  return blogs.map((b: any) => ({ id: String(b.name), name: b.title ? `${b.title} (@${b.name})` : `@${b.name}` })).slice(0, 50);
}
async function tumblrPublish(token: string, text: string, media: string[], target: Record<string, any>): Promise<Plan> {
  const blog = String(target.blog ?? "").replace(/^@/, "");
  if (!blog) throw new SocialError("Choose a Tumblr blog to post to");
  const content: any[] = [];
  if (text) content.push({ type: "text", text });
  for (const u of media) content.push(isVideo(u) ? { type: "video", media: [{ url: u }] } : { type: "image", media: [{ url: u }] });
  if (!content.length) throw new SocialError("Tumblr needs text or media");
  const d = await tumblrFetch(`https://api.tumblr.com/v2/blog/${encodeURIComponent(blog)}/posts`, { token, json: { content, state: "published" } });
  const id = d?.response?.id_string ?? d?.response?.id;
  if (!id) throw new SocialError("Tumblr didn't confirm the post; check the blog before posting again", 502);
  return { stage: "published", external: `${blog}:${id}`, url: `https://${blog}.tumblr.com/post/${id}` };
}
export async function tumblrDelete(token: string, external: string): Promise<void> {
  const [blog, id] = String(external).split(":");
  if (!blog || !/^\d{1,30}$/.test(id ?? "")) throw new SocialError("That isn't a Tumblr post", 400);
  await tumblrFetch(`https://api.tumblr.com/v2/blog/${encodeURIComponent(blog.replace(/^@/, ""))}/post/delete`, { token, form: { id } });
}

// ── LinkedIn (Community Management API, versioned REST): the member's profile + the Pages they administer ─────────
// docs/social-apps/linkedin.md. Every /rest call carries LinkedIn-Version (YYYYMM) and X-Restli-Protocol-Version 2.0.0.

const LINKEDIN_API = "https://api.linkedin.com";
export const LINKEDIN_MAX_CHARS = 3000;
const LINKEDIN_IMAGE_PIXELS = 36_152_320;   // the Images API refuses anything larger
const LINKEDIN_POST_URN = /^urn:li:(share|ugcPost):\d{1,30}$/;
/** LinkedIn sunsets each monthly version after about a year: LINKEDIN_API_VERSION moves it without a release. */
const linkedinVersion = () => { const v = String(netDeps.env().LINKEDIN_API_VERSION ?? "").trim(); return /^20\d{4}$/.test(v) ? v : "202610"; };
/** The kit's five scopes, plus any the app was later approved for (SOCIAL_LINKEDIN_EXTRA_SCOPES — e.g. the *_social_feed ones comments may need). */
export function linkedinScopes(env: NodeJS.ProcessEnv = netDeps.env()): string[] {
  const extra = String(env.SOCIAL_LINKEDIN_EXTRA_SCOPES ?? "").split(/[\s,]+/).filter((s) => /^[rw]{1,2}_[a-z_]{3,60}$/.test(s));
  return [...new Set([...SCOPES.linkedin, ...extra])];
}
/**
 * Reading and answering comments is off until SOCIAL_LINKEDIN_COMMENTS=on: the application text (docs/social-apps/linkedin.md
 * §3.1, §5.2) tells LinkedIn that ConstructHUB does not read comments, so that has to change before this does.
 */
export const linkedinCommentsOn = (env: NodeJS.ProcessEnv = netDeps.env()) => /^(on|true|1)$/i.test(String(env.SOCIAL_LINKEDIN_COMMENTS ?? "").trim());
/** A URN as a Rest.li 2.0 path or query value (the parentheses of a comment URN are encoded too). */
const liUrn = (urn: string) => encodeURIComponent(urn).replace(/\(/g, "%28").replace(/\)/g, "%29");
export const linkedinPostUrl = (urn: string) => `https://www.linkedin.com/feed/update/${urn}/`;

/** One LinkedIn API call. Errors come as { status, message }; 401 asks to reconnect. `id` is the x-restli-id header of a create. */
async function linkedinCall(path: string, token: string, init: { method?: string; json?: unknown; restli?: string } = {}): Promise<{ d: any; id: string | null }> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, "X-Restli-Protocol-Version": "2.0.0" };
  if (path.startsWith("/rest/")) headers["LinkedIn-Version"] = linkedinVersion();
  if (init.restli) headers["X-RestLi-Method"] = init.restli;
  let body: BodyInit | undefined;
  if (init.json !== undefined) { headers["Content-Type"] = "application/json"; body = JSON.stringify(init.json); }
  let r: Response;
  try { r = await netDeps.http(`${LINKEDIN_API}${path}`, { method: init.method ?? (body ? "POST" : "GET"), headers, body, redirect: "error", signal: AbortSignal.timeout(60_000) }); }
  catch { throw new SocialError("LinkedIn didn't answer; check the post before sending it again", 502); }
  const d: any = r.status === 204 ? null : await r.json().catch(() => null);
  if (!r.ok) {
    const say = String(d?.message ?? "").slice(0, 200);
    if (r.status === 401) throw reconnect();
    if (r.status === 429) throw new SocialError("LinkedIn is limiting how fast we post; it will retry shortly", 429);
    if (r.status === 403) throw new SocialError("LinkedIn didn't allow it. The person who connected LinkedIn must be an admin of the Page and allow every permission it asks for.", 403);
    throw new SocialError(say ? `LinkedIn refused it: ${say}` : "LinkedIn refused the request", r.status >= 500 ? 502 : 400);
  }
  return { d: d && typeof d === "object" ? d : {}, id: r.headers.get("x-restli-id") };
}
async function linkedinToken(form: Record<string, string>): Promise<any> {
  const env = netDeps.env();
  let r: Response;
  try { r = await netDeps.http("https://www.linkedin.com/oauth/v2/accessToken", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...form, client_id: String(env.SOCIAL_LINKEDIN_CLIENT_ID), client_secret: String(env.SOCIAL_LINKEDIN_CLIENT_SECRET) }), redirect: "error", signal: AbortSignal.timeout(30_000) }); }
  catch { throw new SocialError("LinkedIn didn't answer; try again", 502); }
  const d: any = await r.json().catch(() => null);
  if (!r.ok || !d?.access_token) {
    // A refresh token LinkedIn no longer takes (expired after a year, or the member removed the app): reconnect.
    if (r.status === 401 || (form.grant_type === "refresh_token" && r.status < 500)) throw reconnect();
    throw new SocialError("LinkedIn refused the sign-in; reconnect the account", r.status >= 500 ? 502 : 400);
  }
  return d;
}
async function linkedinExchange(code: string): Promise<Signed> {
  const t = await linkedinToken({ grant_type: "authorization_code", code, redirect_uri: netRedirect("linkedin") });
  const granted = String(t.scope ?? "").split(/[\s,]+/).filter(Boolean);
  if (granted.length && !granted.includes("w_member_social") && !granted.includes("w_organization_social")) throw new SocialError("LinkedIn didn't allow posting. Connect again and allow every permission it asks for.");
  // r_basicprofile: the member's id (the author of profile posts) and name. The picture comes only as addresses that expire, so none is kept.
  const me = (await linkedinCall("/v2/me", t.access_token)).d;
  if (typeof me?.id !== "string" || !/^[\w-]{1,60}$/.test(me.id)) throw new SocialError("LinkedIn did not identify the signed-in account", 502);
  const name = [me.localizedFirstName, me.localizedLastName].filter((n) => typeof n === "string" && n).join(" ") || (typeof me.vanityName === "string" && me.vanityName) || "LinkedIn member";
  return { externalId: me.id, name, picture: null, token: t.access_token, expiresAt: inSec(t.expires_in ?? 60 * 86400), refresh: t.refresh_token ?? null, scopes: granted.length ? granted : linkedinScopes() };
}
async function linkedinRefresh(refresh: string): Promise<Pick<Signed, "token" | "expiresAt" | "refresh">> {
  const t = await linkedinToken({ grant_type: "refresh_token", refresh_token: refresh });
  return { token: t.access_token, expiresAt: inSec(t.expires_in ?? 60 * 86400), refresh: t.refresh_token ?? refresh };
}
/**
 * The Company Pages this member administers (the composer's picker; no Page chosen = their own profile). Names are
 * read one Page at a time: the Development tier does not allow BATCH_GET.
 */
export async function linkedinPages(token: string): Promise<{ id: string; name: string }[]> {
  const ids: string[] = [];
  for (let start = 0; start < 300; start += 100) {
    const d = (await linkedinCall(`/rest/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&count=100&start=${start}`, token)).d;
    const found = Array.isArray(d.elements) ? d.elements : [];
    for (const e of found) { const m = /^urn:li:organization:(\d{1,20})$/.exec(String(e?.organization ?? e?.organizationTarget ?? "")); if (m && !ids.includes(m[1])) ids.push(m[1]); }
    if (found.length < 100) break;
  }
  const out: { id: string; name: string }[] = [];
  for (const id of ids.slice(0, 50)) {
    const o = await linkedinCall(`/rest/organizations/${id}`, token).then((r) => r.d, (e) => { if ((e as any)?.reconnect) throw e; return null; });
    out.push({ id, name: String(o?.localizedName || `LinkedIn Page ${id}`) });
  }
  return out;
}

/**
 * Post text as LinkedIn's "little" text format takes it: its reserved characters escaped, so a bracket or an underscore
 * stays what the customer typed (unescaped, LinkedIn cuts the post short). A #hashtag is left alone and becomes one. Pure (tested).
 */
export function linkedinText(text: string): string {
  return text.replace(/[\\|{}@[\]()<>*_~]/g, "\\$&").replace(/#(?![\p{L}\p{N}_])/gu, "\\#");
}
/** Who posts: the Page the composer chose (`pageId`), else the member. */
export function linkedinAuthor(memberId: string, pageId: unknown): string {
  const page = String(pageId ?? "").trim();
  if (page && !/^\d{1,20}$/.test(page)) throw new SocialError("Choose your profile or one of your LinkedIn Pages again");
  return page ? `urn:li:organization:${page}` : `urn:li:person:${memberId}`;
}
/** The author kept with a submission (its container: the author URN, or the waiting video's record). */
export function linkedinAuthorOf(container: string | null | undefined): string | null {
  if (!container) return null;
  if (container.startsWith("urn:li:")) return container;
  try { const a = JSON.parse(container)?.author; return typeof a === "string" ? a : null; } catch { return null; }
}
/** What a LinkedIn post will carry. Pure (tested): ≤ 3,000 characters; text, one photo, 2–20 photos, or one video. */
export function linkedinPlan(text: string, media: string[]): { kind: "text" } | { kind: "image"; url: string } | { kind: "images"; urls: string[] } | { kind: "video"; url: string } {
  if ([...text].length > LINKEDIN_MAX_CHARS) throw new SocialError("LinkedIn posts are at most 3,000 characters");
  if (!media.length) {
    if (!text.trim()) throw new SocialError("LinkedIn needs text, photos or a video");
    return { kind: "text" };
  }
  if (media.some(isVideo)) {
    if (media.length > 1) throw new SocialError("LinkedIn takes one video, or photos without a video");
    return { kind: "video", url: media[0] };
  }
  if (media.length > 20) throw new SocialError("LinkedIn takes up to 20 photos");
  return media.length === 1 ? { kind: "image", url: media[0] } : { kind: "images", urls: media };
}
/** A public HTTPS file, through the pinned-DNS transport (no bearer, no redirects), bounded. */
async function linkedinFetch(url: string, max: number, what: string): Promise<Buffer> {
  const safe = siteUrl(url);
  if (!safe.startsWith("https://")) throw new SocialError("Use a public HTTPS media URL");
  try {
    const response = await netDeps.mediaHttp(safe);
    if (!response.ok) throw new Error("download failed");
    const file = Buffer.from(await response.arrayBuffer());
    if (!file.length || file.length > max) throw new Error("invalid size");
    return file;
  } catch { throw new SocialError(`LinkedIn couldn't read the ${what}; use a public HTTPS file under ${Math.round(max / 1024 / 1024)} MB`); }
}
/** An image LinkedIn will take: JPG, PNG or GIF under 36,152,320 pixels (anything else — WebP, a huge photo — becomes a JPEG). */
export async function linkedinImage(file: Buffer): Promise<{ bytes: Uint8Array; type: string }> {
  const meta = await sharp(file).metadata().catch(() => null);
  if (!meta?.width || !meta?.height) throw new SocialError("LinkedIn couldn't read that image; use a JPEG, PNG or WebP");
  const type = meta.format === "png" ? "image/png" : meta.format === "gif" ? "image/gif" : meta.format === "jpeg" ? "image/jpeg" : null;
  if (type && meta.width * meta.height < LINKEDIN_IMAGE_PIXELS) return { bytes: new Uint8Array(file), type };
  const out = await sharp(file).rotate().resize({ width: 6000, height: 6000, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
  return { bytes: new Uint8Array(out), type: "image/jpeg" };
}
/** PUT bytes to an upload address LinkedIn handed out. The bearer goes along only for images, and only to linkedin.com. */
async function linkedinPut(url: string, bytes: Uint8Array, type: string, bearer?: string): Promise<Response> {
  let host = "";
  try { const u = new URL(url); if (u.protocol === "https:") host = u.hostname; } catch { /* refused below */ }
  if (host !== "linkedin.com" && !host.endsWith(".linkedin.com")) throw new SocialError("LinkedIn sent an unusable upload address", 502);
  let r: Response;
  try { r = await netDeps.http(url, { method: "PUT", headers: { "Content-Type": type, ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }, body: bytes as BodyInit, redirect: "error", signal: AbortSignal.timeout(10 * 60_000) }); }
  catch { throw new SocialError("LinkedIn's storage didn't accept the file; try again", 502); }
  if (r.status === 401) throw reconnect();
  if (!r.ok) throw new SocialError("LinkedIn's storage refused the file", 502);
  return r;
}
async function linkedinUploadImage(token: string, owner: string, url: string): Promise<string> {
  const img = await linkedinImage(await linkedinFetch(url, 50 * 1024 * 1024, "photo"));
  const v = (await linkedinCall("/rest/images?action=initializeUpload", token, { json: { initializeUploadRequest: { owner } } })).d?.value;
  if (typeof v?.uploadUrl !== "string" || typeof v?.image !== "string") throw new SocialError("LinkedIn did not start the photo upload", 502);
  await linkedinPut(v.uploadUrl, img.bytes, img.type, token);
  return v.image;
}
/** Video: register its size, PUT each part LinkedIn asks for (their ETags are the part ids), finalize. Returns the video URN, still processing. */
async function linkedinUploadVideo(token: string, owner: string, url: string): Promise<string> {
  const file = await linkedinFetch(url, 250 * 1024 * 1024, "video");
  const v = (await linkedinCall("/rest/videos?action=initializeUpload", token, { json: { initializeUploadRequest: { owner, fileSizeBytes: file.length, uploadCaptions: false, uploadThumbnail: false } } })).d?.value;
  const parts: any[] = Array.isArray(v?.uploadInstructions) ? v.uploadInstructions : [];
  if (typeof v?.video !== "string" || !parts.length) throw new SocialError("LinkedIn did not start the video upload", 502);
  const ids: string[] = [];
  for (const p of parts) {
    const first = Number(p?.firstByte), last = Number(p?.lastByte);
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || first >= file.length || last < first || typeof p?.uploadUrl !== "string") throw new SocialError("LinkedIn sent unusable upload instructions", 502);
    const r = await linkedinPut(p.uploadUrl, file.subarray(first, Math.min(last + 1, file.length)), "application/octet-stream");
    const etag = (r.headers.get("etag") ?? "").replace(/^"|"$/g, "");
    if (!etag) throw new SocialError("LinkedIn did not confirm a part of the video upload", 502);
    ids.push(etag);
  }
  await linkedinCall("/rest/videos?action=finalizeUpload", token, { json: { finalizeUploadRequest: { video: v.video, uploadToken: String(v.uploadToken ?? ""), uploadedPartIds: ids } } });
  return v.video;
}
/** POST /rest/posts: public, on the main feed, published now. The post's URN comes back in the x-restli-id header. */
async function linkedinPost(token: string, author: string, text: string, content?: Record<string, unknown>): Promise<string> {
  const r = await linkedinCall("/rest/posts", token, { json: {
    author, commentary: linkedinText(text), visibility: "PUBLIC",
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    ...(content ? { content } : {}), lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false } });
  const urn = r.id ?? (typeof r.d?.id === "string" ? r.d.id : "");
  if (!LINKEDIN_POST_URN.test(urn)) throw new SocialError("LinkedIn did not confirm the post; check the account before posting again", 502);
  return urn;
}
const linkedinVideoTitle = (text: string) => (text.trim().split("\n")[0] || "Video").slice(0, 100);
/** One LinkedIn post as the member or one of their Pages. Text and photos are published at once; a video waits for LinkedIn to process it. */
async function linkedinPublish(memberId: string, token: string, text: string, media: string[], target: Record<string, any>): Promise<Plan> {
  const plan = linkedinPlan(text, media);
  const author = linkedinAuthor(memberId, target.pageId);
  if (plan.kind === "video") {
    // The post can only be made once the video is AVAILABLE (linkedinRead), so what it needs waits in the container.
    return { stage: "li_video", container: JSON.stringify({ video: await linkedinUploadVideo(token, author, plan.url), author, text }) };
  }
  let content: Record<string, unknown> | undefined;
  if (plan.kind === "image") content = { media: { id: await linkedinUploadImage(token, author, plan.url) } };
  if (plan.kind === "images") {
    const images: { id: string }[] = [];
    for (const url of plan.urls) images.push({ id: await linkedinUploadImage(token, author, url) });
    content = { multiImage: { images } };
  }
  const urn = await linkedinPost(token, author, text, content);
  return { stage: "published", container: author, external: urn, url: linkedinPostUrl(urn) };
}
/** A waiting video: still processing → look again; failed → say so; AVAILABLE → ready, but the post is created only by
 * the poll that first moved the submission to li_posting (native.ts) — a repeated look must never post twice. */
async function linkedinRead(token: string, stage: string, container: string): Promise<Read> {
  let c: { video?: unknown; author?: unknown; text?: unknown } = {};
  try { c = JSON.parse(container) ?? {}; } catch { /* refused below */ }
  if (typeof c.video !== "string" || typeof c.author !== "string") return { state: "failed", error: "We lost track of this LinkedIn video; check the account before posting it again" };
  if (stage === "li_posting") {
    // The stage was persisted BEFORE this POST, so a lost answer or a crash never leads to a second post.
    const text = String(c.text ?? "");
    const urn = await linkedinPost(token, c.author, text, { media: { title: linkedinVideoTitle(text), id: c.video } });
    return { state: "published", external: urn, url: linkedinPostUrl(urn) };
  }
  const v = (await linkedinCall(`/rest/videos/${liUrn(c.video)}`, token)).d;
  if (v.status === "PROCESSING_FAILED") return { state: "failed", error: `LinkedIn couldn't process the video${typeof v.processingFailureReason === "string" ? `: ${v.processingFailureReason.slice(0, 160)}` : ""}` };
  if (v.status !== "AVAILABLE") return { state: "submitted" };
  return { state: "submitted", stage: "li_posting" };
}
export async function linkedinDelete(token: string, urn: string): Promise<void> {
  if (!LINKEDIN_POST_URN.test(urn)) throw new SocialError("That isn't a LinkedIn post", 400);
  await linkedinCall(`/rest/posts/${liUrn(urn)}`, token, { method: "DELETE", restli: "DELETE" });
}

// LinkedIn statistics and comments (server/social/insights.ts). Statistics exist for Pages only (rw_organization_admin).
const liNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const liSum = (rows: any[], pick: (r: any) => unknown): number | null => { const v = rows.map((r) => liNum(pick(r))).filter((n): n is number => n !== null); return v.length ? v.reduce((a, b) => a + b, 0) : null; };
/** A statistic LinkedIn may not give this Page or this app: null instead of failing the rest. */
const liSoft = <T>(p: Promise<T>): Promise<T | null> => p.catch((e) => { if ((e as any)?.reconnect) throw e; return null; });
/** One Page over the last `days`: followers now, followers gained, impressions, and clicks + reactions + comments + reposts. */
export async function linkedinPageStats(token: string, pageId: string, days: number): Promise<{ followers: number | null; gained: number | null; views: number | null; engagement: number | null }> {
  const org = liUrn(`urn:li:organization:${pageId}`);
  const until = netDeps.now(), range = `(timeRange:(start:${until - days * 86_400_000},end:${until}),timeGranularityType:DAY)`;
  const [size, gains, shares] = await Promise.all([
    liSoft(linkedinCall(`/rest/networkSizes/${org}?edgeType=COMPANY_FOLLOWED_BY_MEMBER`, token)),
    liSoft(linkedinCall(`/rest/organizationalEntityFollowerStatistics?q=organizationalEntity&organizationalEntity=${org}&timeIntervals=${range}`, token)),
    liSoft(linkedinCall(`/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${org}&timeIntervals=${range}`, token)),
  ]);
  const g: any[] = Array.isArray(gains?.d?.elements) ? gains!.d.elements : [], s: any[] = Array.isArray(shares?.d?.elements) ? shares!.d.elements : [];
  const add = (...v: (number | null)[]) => (v.some((x) => x !== null) ? v.reduce<number>((a, b) => a + (b ?? 0), 0) : null);
  const t = (k: string) => liSum(s, (r) => r?.totalShareStatistics?.[k]);
  return { followers: liNum(size?.d?.firstDegreeSize), gained: add(liSum(g, (r) => r?.followerGains?.organicFollowerGain), liSum(g, (r) => r?.followerGains?.paidFollowerGain)),
    views: t("impressionCount"), engagement: add(t("clickCount"), t("likeCount"), t("commentCount"), t("shareCount")) };
}
/** One post's numbers — LinkedIn gives them for a Page's posts only (null for a post on the member's own profile). */
export async function linkedinPostStats(token: string, author: string | null, urn: string): Promise<{ likes: number | null; comments: number | null; shares: number | null; views: number | null; reach: number | null } | null> {
  if (!author?.startsWith("urn:li:organization:") || !LINKEDIN_POST_URN.test(urn)) return null;
  const d = (await linkedinCall(`/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${liUrn(author)}&${urn.startsWith("urn:li:ugcPost:") ? "ugcPosts" : "shares"}=List(${liUrn(urn)})`, token)).d;
  const t = (Array.isArray(d.elements) ? d.elements : [])[0]?.totalShareStatistics;
  return t ? { likes: liNum(t.likeCount), comments: liNum(t.commentCount), shares: liNum(t.shareCount), views: liNum(t.impressionCount), reach: liNum(t.uniqueImpressionsCount) } : null;
}
export type LinkedinComment = { id: string; urn: string; text: string; actor: string; at: string | null; likes: number | null; replies: number };
const linkedinCommentFrom = (e: any): LinkedinComment => ({ id: String(e?.id ?? ""), urn: String(e?.commentUrn ?? ""), text: String(e?.message?.text ?? ""), actor: String(e?.actor ?? ""),
  at: liNum(e?.created?.time) !== null ? new Date(e.created.time).toISOString() : null, likes: liNum(e?.likesSummary?.totalLikes), replies: liNum(e?.commentsSummary?.aggregatedTotalComments) ?? 0 });
/** One page (25) of the comments on a post, or of the replies under a comment (`on` is then the comment's URN). */
export async function linkedinComments(token: string, on: string, start = 0): Promise<{ comments: LinkedinComment[]; next: string | null }> {
  const d = (await linkedinCall(`/rest/socialActions/${liUrn(on)}/comments?count=25&start=${start}`, token)).d;
  const found = Array.isArray(d.elements) ? d.elements : [];
  return { comments: found.map(linkedinCommentFrom), next: found.length >= 25 ? String(start + 25) : null };
}
/** One comment of this post by its id, or null when it isn't on it. */
export async function linkedinComment(token: string, postUrn: string, id: string): Promise<LinkedinComment | null> {
  if (!/^\d{1,30}$/.test(id)) return null;
  const d = await liSoft(linkedinCall(`/rest/socialActions/${liUrn(postUrn)}/comments/${id}`, token));
  return d?.d?.id ? linkedinCommentFrom(d.d) : null;
}
/** Comment on the post as `actor` (the Page or the member), or answer one of its comments (`parent`: that comment's URN). */
export async function linkedinAddComment(token: string, actor: string, postUrn: string, text: string, parent?: string): Promise<string> {
  const r = await linkedinCall(`/rest/socialActions/${liUrn(parent ?? postUrn)}/comments`, token, { json: { actor, object: postUrn, message: { text }, ...(parent ? { parentComment: parent } : {}) } });
  return String(r.id ?? r.d?.id ?? "");
}
export async function linkedinDeleteComment(token: string, actor: string, postUrn: string, id: string): Promise<void> {
  if (!/^\d{1,30}$/.test(id)) throw new SocialError("Invalid comment", 400);
  await linkedinCall(`/rest/socialActions/${liUrn(postUrn)}/comments/${id}?actor=${liUrn(actor)}`, token, { method: "DELETE" });
}

/** Start a publish. Returns where it got to (a container / publish id to poll). */
export async function netPublish(api: NetApi, externalId: string, token: string, text: string, media: string[], target: Record<string, any>): Promise<Plan> {
  if (api === "linkedin") return linkedinPublish(externalId, token, text, media, target);
  if (api === "youtube") return youtubePublish(target.youtube, text, media, target);
  if (api === "bluesky") return blueskyPublish(externalId, token, text, media, String(target.blueskyHandle ?? ""));
  if (api === "pinterest") return pinterestPublish(token, text, media, target);
  if (api === "reddit") return redditPublish(token, text, media, target);
  if (api === "mastodon") return mastodonPublish(String(target.mastodonInstance ?? ""), token, text, media);
  if (api === "tumblr") return tumblrPublish(token, text, media, target);
  if (api === "ig_login") {
    if (!media.length) throw new SocialError("Instagram needs a photo or a video");
    const host = `https://graph.instagram.com/v25.0/${externalId}/media`;
    let id: string;
    if (media.length === 1) {
      id = (await call(host, { form: isVideo(media[0]) ? { media_type: "REELS", video_url: media[0], caption: text, share_to_feed: "true", access_token: token } : { image_url: media[0], caption: text, access_token: token } })).id;
    } else {
      if (media.length > 10) throw new SocialError("Instagram carousels take up to 10 photos or videos");
      const kids: string[] = [];
      for (const u of media) kids.push((await call(host, { form: isVideo(u) ? { media_type: "VIDEO", video_url: u, is_carousel_item: "true", access_token: token } : { image_url: u, is_carousel_item: "true", access_token: token } })).id);
      id = (await call(host, { form: { media_type: "CAROUSEL", children: kids.join(","), caption: text, access_token: token } })).id;
    }
    return { stage: "ig_container", container: String(id) };
  }
  if (api === "threads") {
    const plan = threadsPlan(text, media);
    const host = `https://graph.threads.net/v1.0/${externalId}/threads`;
    let id: string;
    if (plan.kind === "text") id = (await call(host, { form: { media_type: "TEXT", text, access_token: token } })).id;
    else if (plan.kind === "single") id = (await call(host, { form: plan.video ? { media_type: "VIDEO", video_url: plan.url, text, access_token: token } : { media_type: "IMAGE", image_url: plan.url, text, access_token: token } })).id;
    else {
      const kids: string[] = [];
      for (const it of plan.items) kids.push((await call(host, { form: it.video ? { media_type: "VIDEO", video_url: it.url, is_carousel_item: "true", access_token: token } : { media_type: "IMAGE", image_url: it.url, is_carousel_item: "true", access_token: token } })).id);
      id = (await call(host, { form: { media_type: "CAROUSEL", children: kids.join(","), text, access_token: token } })).id;
    }
    return { stage: "th_container", container: String(id) };
  }
  if (api === "x") return xPublish(token, text, media, String(target.xUsername ?? ""));
  tiktokPlan(text, media, target);   // the customer's own choices are complete before TikTok is asked anything
  // The creator's settings now: the chosen privacy level must still be offered (no fallback), and they must be able to post.
  const ci = await tiktokCreatorInfo(token);
  if (!ci.canPost) throw new SocialError(ci.message ?? TIKTOK_CANT_POST, 409);
  const plan = tiktokPlan(text, media, target, ci);
  const url = plan.kind === "video" ? "https://open.tiktokapis.com/v2/post/publish/video/init/" : "https://open.tiktokapis.com/v2/post/publish/content/init/";
  const d = await call(url, { json: plan.body, bearer: token });
  const pid = d.data?.publish_id;
  if (typeof pid !== "string") throw new SocialError("TikTok did not confirm the post", 502);
  return { stage: "tt_publish", container: pid, external: ci.username || undefined };
}

/** How far a publish has got; publishes Instagram / Threads containers once they are ready. */
export async function netRead(api: NetApi, externalId: string, token: string, stage: string, container: string, username?: string | null): Promise<Read> {
  if (api === "linkedin") return linkedinRead(token, stage, container);
  if (api === "youtube") return youtubeRead(token, container);
  if (api === "ig_login") {
    const s = await call(`https://graph.instagram.com/v25.0/${container}?${q({ fields: "status_code,status", access_token: token })}`);
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED") return { state: "failed", error: `Instagram couldn't process the media${s.status ? `: ${String(s.status).slice(0, 160)}` : ""}` };
    if (s.status_code !== "FINISHED") return { state: "submitted" };
    const pub = await call(`https://graph.instagram.com/v25.0/${externalId}/media_publish`, { form: { creation_id: container, access_token: token } });
    const m = await call(`https://graph.instagram.com/v25.0/${pub.id}?${q({ fields: "permalink", access_token: token })}`).catch(() => null);
    return { state: "published", external: String(pub.id), url: m?.permalink ?? null };
  }
  if (api === "threads") {
    const s = await call(`https://graph.threads.net/v1.0/${container}?${q({ fields: "status,error_message", access_token: token })}`);
    if (s.status === "ERROR" || s.status === "EXPIRED") return { state: "failed", error: `Threads couldn't process the post${s.error_message ? `: ${String(s.error_message).slice(0, 160)}` : ""}` };
    if (s.status !== "FINISHED") return { state: "submitted" };
    const pub = await call(`https://graph.threads.net/v1.0/${externalId}/threads_publish`, { form: { creation_id: container, access_token: token } });
    const m = await call(`https://graph.threads.net/v1.0/${pub.id}?${q({ fields: "permalink", access_token: token })}`).catch(() => null);
    return { state: "published", external: String(pub.id), url: m?.permalink ?? null };
  }
  if (api === "x") return { state: "published", external: container, url: username ? `https://x.com/${username.replace(/^@/, "")}/status/${container}` : null };
  if (api === "bluesky") { const rkey = container.split("/").pop(); return { state: "published", external: container, url: username && rkey ? `https://bsky.app/profile/${username.replace(/^@/, "")}/post/${rkey}` : null }; }
  if (api === "pinterest") return { state: "published", external: container, url: `https://www.pinterest.com/pin/${container}/` };
  if (api === "reddit" || api === "mastodon" || api === "tumblr") return { state: "published", external: container, url: null };
  const d = await call("https://open.tiktokapis.com/v2/post/publish/status/fetch/", { json: { publish_id: container }, bearer: token });
  const st = d.data?.status;
  if (st === "FAILED") return { state: "failed", error: `TikTok couldn't post it${d.data?.fail_reason ? `: ${String(d.data.fail_reason).replace(/_/g, " ")}` : ""}` };
  if (st !== "PUBLISH_COMPLETE") return { state: "submitted" };
  const ids: string[] = d.data?.publicaly_available_post_id ?? [];
  // Private (SELF_ONLY) posts have no public id: published, without a public address.
  return { state: "published", external: ids[0], url: ids[0] && username ? `https://www.tiktok.com/@${username.replace(/^@/, "")}/video/${ids[0]}` : null };
}
