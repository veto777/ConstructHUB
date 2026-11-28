/**
 * ConstructHUB Direct — ConstructHUB publishes for the customer itself (owner, 2026-10-12).
 *
 * The customer connects their social accounts through ConstructHUB's OWN developer apps (OAuth on each network's
 * sign-in page); the tokens live encrypted in our database and we publish to the networks' APIs ourselves. Nothing
 * of a third party's or Outstand's is involved. A business's connection is a tenant id (`chu<user>b<business>`, the same
 * shape Outstand uses) stored as `native:<tenant>` in social_connections.key_enc, so the queue, schedule, AI writing
 * and calendar above (server/social/service.ts) do not know which provider publishes.
 *
 * Networks are switched on one by one, as each app is approved (docs/social-apps):
 *   facebook, instagram  Meta app: SOCIAL_META_APP_ID + SOCIAL_META_APP_SECRET (Facebook Login; Pages + Instagram
 *                        Graph API). Until App Review, only people with a role on the app can connect.
 * Tables: social_native_accounts (one row per connected Page / Instagram account, token encrypted with GBP_TOKEN_KEY),
 * social_native_pending (a sign-in waiting for the customer to pick pages, 15 minutes), social_native_submissions
 * (what we sent, and how far each network has got with it), social_native_uploads (media the composer uploaded).
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { pool } from "../db";
import { encryptToken, decryptToken } from "../gbp/token-crypto";
/** Tokens at rest: AES-256-GCM with GBP_TOKEN_KEY (server/gbp/token-crypto.ts). */
const enc = (v: string): string => { const b = encryptToken(v); if (!b) throw new SocialError("Social connections can't be stored right now", 503); return b; };
const dec = (v: string): string => { const t = decryptToken(v); if (!t) throw new SocialError("This account's saved sign-in can't be read; reconnect it", 409); return t; };
import { SocialError } from "./client";
import { socialLogTenant } from "./log";
import { isPlatformAdmin } from "../admin";
import type { PostPayload, SocialAccount, SocialClient, StatusResult, SubmitResult, UploadStart } from "./provider";
import { netConfigured, netExchange, netPublish, netRead, netRefresh, needsRefresh, netScopes, tiktokCreatorInfo, tiktokRevoke, blueskyLogin, pinterestBoards, redditSubreddits, tumblrBlogs, linkedinPages, mastodonExchange, mastodonDelete, type CreatorInfo, type NetApi } from "./native-nets";
import { youtubeRevoke, youtubeWatchUrl, type YoutubeSend } from "./native-youtube";
import type { YoutubeStore } from "../youtube/client";
import { blueskyOauthConfigured, blueskyOauthRefresh, blueskyOauthPublish, blueskyOauthDelete, oauthNeedsRefresh, type OauthSession } from "./bluesky-oauth";

export const NATIVE_MARK = "native:";
export const GRAPH = "https://graph.facebook.com/v25.0";
const PENDING_MINUTES = 15;
/** Seconds to wait before each look at a YouTube video that is still processing (server/youtube/customer-service.ts CHECK_LADDER_S). */
const YOUTUBE_LOOKS_S = [60, 120, 300, 900, 3600, 21600];
const UPLOAD_MAX_BYTES = 250 * 1024 * 1024;

/** Networks this provider can connect, given the apps configured. Pure on env. */
export function nativeNetworks(env: NodeJS.ProcessEnv = process.env): string[] {
  const meta = /^\d{6,30}$/.test(env.SOCIAL_META_APP_ID ?? "") && /^\S{16,}$/.test(env.SOCIAL_META_APP_SECRET ?? "");
  return [
    ...(meta ? ["facebook", "instagram"] : []),
    ...(netConfigured("ig_login", env) ? ["instagram_direct"] : []),
    ...(netConfigured("threads", env) ? ["threads"] : []),
    ...(netConfigured("tiktok", env) ? ["tiktok"] : []),
    ...(netConfigured("x", env) ? ["x"] : []),
    ...(netConfigured("bluesky", env) || blueskyOauthConfigured(env) ? ["bluesky"] : []),
    ...(netConfigured("pinterest", env) ? ["pinterest"] : []),
    ...(netConfigured("reddit", env) ? ["reddit"] : []),
    ...(netConfigured("mastodon", env) ? ["mastodon"] : []),
    ...(netConfigured("tumblr", env) ? ["tumblr"] : []),
    ...(netConfigured("linkedin", env) ? ["linkedin"] : []),
    ...(netConfigured("youtube", env) ? ["youtube"] : []),
  ];
}
/** Connect-screen network → which sign-in it uses. `instagram_direct` = Instagram login (no Facebook Page needed). */
export const NETWORK_API: Record<string, NetApi | "meta"> = { facebook: "meta", instagram: "meta", instagram_direct: "ig_login", threads: "threads", tiktok: "tiktok", x: "x", bluesky: "bluesky", pinterest: "pinterest", reddit: "reddit", mastodon: "mastodon", tumblr: "tumblr", linkedin: "linkedin", youtube: "youtube" };
const API_PLATFORM: Record<NetApi, string> = { ig_login: "instagram", threads: "threads", tiktok: "tiktok", x: "x", bluesky: "bluesky", pinterest: "pinterest", reddit: "reddit", mastodon: "mastodon", tumblr: "tumblr", linkedin: "linkedin", youtube: "youtube" };
const API_NETWORK: Record<NetApi, string> = { ig_login: "instagram_direct", threads: "threads", tiktok: "tiktok", x: "x", bluesky: "bluesky", pinterest: "pinterest", reddit: "reddit", mastodon: "mastodon", tumblr: "tumblr", linkedin: "linkedin", youtube: "youtube" };
export const nativeConfigured = (env: NodeJS.ProcessEnv = process.env) => nativeNetworks(env).length > 0;
/** Someone signed in, as far as ConstructHUB Direct cares: their email (req.user, or a users row). */
export type NativeViewer = { email?: string | null } | null | undefined;
/** Emails SOCIAL_NATIVE_EMAILS lists (comma, semicolon or space separated; any case): the reviewer accounts. Pure on env. */
export function nativeAllowlisted(email: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const want = (email ?? "").trim().toLowerCase();
  return !!want && (env.SOCIAL_NATIVE_EMAILS ?? "").split(/[\s,;]+/).some((e) => e.toLowerCase() === want);
}
/**
 * Until Meta approves the app (App Review), only people with a role on it can sign in, so customers do not see
 * ConstructHUB Direct: platform admins do, to test it on our own Page, and so do the accounts SOCIAL_NATIVE_EMAILS
 * lists (the ConstructHUB accounts Meta's and TikTok's App Review reviewers sign in with). SOCIAL_NATIVE_PUBLIC=true
 * opens it all to everyone; SOCIAL_NATIVE_PUBLIC_NETWORKS lists the networks open to everyone on their own (Bluesky
 * needs no review). Pure on env and the viewer's email.
 */
export function nativeNetworksFor(user: NativeViewer, env: NodeJS.ProcessEnv = process.env): string[] {
  const all = nativeNetworks(env);
  if (env.SOCIAL_NATIVE_PUBLIC === "true" || isPlatformAdmin(user) || nativeAllowlisted(user?.email, env)) return all;
  // Networks that need no app review can open to every customer on their own (SOCIAL_NATIVE_PUBLIC_NETWORKS=bluesky).
  const open = new Set((env.SOCIAL_NATIVE_PUBLIC_NETWORKS ?? "").split(/[\s,;]+/).map((n) => n.trim().toLowerCase()).filter(Boolean));
  return all.filter((n) => open.has(n));
}

const appBase = () => (process.env.APP_URL || "https://constructhub.us").replace(/\/$/, "");
export const nativeRedirectUri = () => `${appBase()}/api/social/native/callback`;

/** Meta Graph permissions requested (docs/social-apps/meta.md §2.2 — nothing beyond posting). */
// Publishing, plus what stats, comments and deleting need (server/social/insights.ts): reading and managing a Page's
// engagement and comments, Instagram comments and insights. A saved Login-for-Business configuration
// (SOCIAL_META_CONFIG_ID) must list the same permissions.
export const META_SCOPES = ["pages_show_list", "pages_read_engagement", "pages_manage_posts", "pages_manage_engagement", "pages_read_user_content", "read_insights",
  "business_management", "instagram_basic", "instagram_content_publish", "instagram_manage_comments", "instagram_manage_insights"];

export const nativeDeps = { http: fetch as typeof fetch, env: () => process.env, now: () => Date.now() };

export const ensureNativeSchema = async () => {
  await pool.query(`CREATE TABLE IF NOT EXISTS social_native_accounts (
    id text PRIMARY KEY,
    tenant text NOT NULL,
    platform text NOT NULL,
    external_id text NOT NULL,
    name text NOT NULL,
    picture text,
    parent_id text,
    token_enc text NOT NULL,
    token_expires_at timestamptz,
    scopes jsonb NOT NULL DEFAULT '[]',
    needs_reconnect boolean NOT NULL DEFAULT false,
    last_error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant, platform, external_id))`);
  await pool.query("ALTER TABLE social_native_accounts ADD COLUMN IF NOT EXISTS api text NOT NULL DEFAULT 'meta'");
  await pool.query("ALTER TABLE social_native_accounts ADD COLUMN IF NOT EXISTS refresh_enc text");
  // Who connected it (Meta app-scoped user id): a data-deletion callback names the person, not the Page.
  await pool.query("ALTER TABLE social_native_accounts ADD COLUMN IF NOT EXISTS owner_user_id text");
  // Bluesky "Sign in with Bluesky" (OAuth/DPoP): the per-connection DPoP key + token endpoint + PDS, encrypted. Present = OAuth mode.
  await pool.query("ALTER TABLE social_native_accounts ADD COLUMN IF NOT EXISTS oauth_enc text");
  await pool.query(`CREATE TABLE IF NOT EXISTS social_native_pending (
    session text PRIMARY KEY,
    tenant text NOT NULL,
    user_id integer NOT NULL,
    network text NOT NULL,
    data_enc text NOT NULL,
    expires_at timestamptz NOT NULL)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS social_native_submissions (
    id text PRIMARY KEY,
    idem_key text NOT NULL,
    tenant text NOT NULL,
    account_id text NOT NULL,
    platform text NOT NULL,
    stage text NOT NULL,
    container_id text,
    external_id text,
    public_url text,
    error text,
    attempts integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant, idem_key))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS social_native_uploads (
    token text PRIMARY KEY,
    user_id integer NOT NULL,
    r2_key text NOT NULL,
    content_type text NOT NULL,
    done boolean NOT NULL DEFAULT false,
    expires_at timestamptz NOT NULL)`);
};

// ── Meta Graph calls ────────────────────────────────────────────────────────────────────────────────────────

/** A Graph error → our sentence. 190/102 = the login is no longer valid (reconnect); 4/17/32/613 = rate limit. Pure. */
export function graphError(err: any, status: number): SocialError {
  const code = Number(err?.code), sub = Number(err?.error_subcode);
  const say = String(err?.error_user_msg || err?.message || "").slice(0, 240);
  if (code === 190 || code === 102 || sub === 463 || sub === 460) {
    const e = new SocialError("This account's sign-in has expired or was removed; reconnect it under Connected accounts", 409);
    (e as any).reconnect = true;
    return e;
  }
  if ([4, 17, 32, 613, 80001, 80002, 80005].includes(code)) return new SocialError("The network is limiting how fast we post; it will retry shortly", 429);
  if (code === 10 || code === 200 || (code >= 200 && code < 300)) return new SocialError(`The network didn't allow it: ${say || "a permission is missing"}`, 403);
  return new SocialError(say ? `The network refused it: ${say}` : "The network refused the request", status >= 500 ? 502 : 400);
}

async function graph(method: "GET" | "POST" | "DELETE", path: string, params: Record<string, string | number | boolean | undefined>, token?: string): Promise<any> {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, String(v));
  if (token) q.set("access_token", token);
  const url = method === "GET" || method === "DELETE" ? `${GRAPH}/${path}?${q}` : `${GRAPH}/${path}`;
  let r: Response;
  try {
    r = await nativeDeps.http(url, {
      method, redirect: "error",
      ...(method === "POST" ? { body: q, headers: { "Content-Type": "application/x-www-form-urlencoded" } } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new SocialError("The network didn't answer; check the post before sending it again", 502);
  }
  let data: any = null;
  try { data = await r.json(); } catch { /* checked below */ }
  if (!r.ok || data?.error) throw graphError(data?.error, r.status);
  if (!data || typeof data !== "object") throw new SocialError("The network sent an unreadable answer", 502);
  return data;
}

// ── connecting ──────────────────────────────────────────────────────────────────────────────────────────────

/** `redirect`: YouTube's callback on the host the customer is signed in on — Google wants the same address at the exchange. */
export type PendingOAuth = { codeVerifier?: string; redirect?: string; state: string; userId: number; businessId: number | null; network: string; expires: number };
export const newOAuthState = (userId: number, businessId: number | null, network: string, redirect?: string): PendingOAuth =>
  ({ ...(network === "x" ? { codeVerifier: randomBytes(32).toString("base64url") } : {}), ...(redirect ? { redirect } : {}), state: randomBytes(32).toString("base64url"), userId, businessId, network, expires: nativeDeps.now() + 10 * 60_000 });
/** The callback belongs to the sign-in we started for this signed-in user, and it is not stale. Pure. */
export function oauthStateMatches(p: PendingOAuth | undefined | null, userId: number | undefined, state: unknown): p is PendingOAuth {
  if (!p || typeof state !== "string" || p.userId !== userId || p.expires < nativeDeps.now()) return false;
  const a = Buffer.from(p.state), b = Buffer.from(state);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Where to send the customer to sign in. Our app is a Business app (Facebook Login for Business): with a saved
 * configuration (SOCIAL_META_CONFIG_ID, the six permissions above) Meta asks for exactly those; without one, `scope`.
 */
export function metaAuthUrl(state: string): string {
  const env = nativeDeps.env();
  const config = /^\d{6,30}$/.test(env.SOCIAL_META_CONFIG_ID ?? "") ? env.SOCIAL_META_CONFIG_ID! : null;
  const q = new URLSearchParams({ client_id: String(env.SOCIAL_META_APP_ID), redirect_uri: nativeRedirectUri(), state, response_type: "code",
    ...(config ? { config_id: config, override_default_response_type: "true" } : { scope: META_SCOPES.join(",") }) });
  return `https://www.facebook.com/v25.0/dialog/oauth?${q}`;
}

type PendingPage = { id: string; name: string; token: string; picture: string | null; ig: { id: string; username: string; picture: string | null } | null; owner?: string | null };

/** The code from Meta → a long-lived user token → the Pages (with their own long-lived tokens) and linked Instagram accounts. */
export async function metaPagesFromCode(code: string): Promise<PendingPage[]> {
  const env = nativeDeps.env();
  const short = await graph("GET", "oauth/access_token", { client_id: env.SOCIAL_META_APP_ID, client_secret: env.SOCIAL_META_APP_SECRET, redirect_uri: nativeRedirectUri(), code });
  const long = await graph("GET", "oauth/access_token", { grant_type: "fb_exchange_token", client_id: env.SOCIAL_META_APP_ID, client_secret: env.SOCIAL_META_APP_SECRET, fb_exchange_token: short.access_token });
  const owner = await graph("GET", "me", { fields: "id" }, long.access_token).then((m) => (m?.id ? String(m.id) : null)).catch(() => null);
  const pages: PendingPage[] = [];
  let after: string | undefined;
  for (let i = 0; i < 10; i++) {
    const d = await graph("GET", "me/accounts", { fields: "id,name,access_token,picture{url},instagram_business_account{id,username,profile_picture_url}", limit: 100, after }, long.access_token);
    for (const p of d.data ?? []) {
      if (!p?.id || !p?.access_token) continue;
      const ig = p.instagram_business_account;
      pages.push({ id: String(p.id), name: String(p.name || p.id), token: String(p.access_token), picture: p.picture?.data?.url ?? null, owner,
        ig: ig?.id ? { id: String(ig.id), username: String(ig.username || ig.id), picture: ig.profile_picture_url ?? null } : null });
    }
    after = d.paging?.cursors?.after;
    if (!d.paging?.next || !after) break;
  }
  return pages;
}

export async function savePending(tenant: string, userId: number, network: string, pages: PendingPage[]): Promise<string> {
  const session = randomBytes(24).toString("base64url");
  await pool.query("DELETE FROM social_native_pending WHERE expires_at < now()");
  await pool.query("INSERT INTO social_native_pending(session,tenant,user_id,network,data_enc,expires_at) VALUES($1,$2,$3,$4,$5,now()+($6||' minutes')::interval)",
    [session, tenant, userId, network, enc(JSON.stringify(pages)), String(PENDING_MINUTES)]);
  return session;
}

async function loadPending(session: string, tenant: string, userId: number): Promise<{ network: string; pages: PendingPage[] }> {
  if (!/^[\w-]{20,64}$/.test(session)) throw new SocialError("That connection link has expired; connect again");
  const { rows: [r] } = await pool.query("SELECT network,data_enc FROM social_native_pending WHERE session=$1 AND tenant=$2 AND user_id=$3 AND expires_at>now()", [session, tenant, userId]);
  if (!r) throw new SocialError("That connection link has expired; connect again");
  return { network: r.network, pages: JSON.parse(dec(r.data_enc)) };
}

/** The pages (Facebook) or Instagram accounts (Instagram) this sign-in can connect — names only, no tokens. */
export async function nativePendingList(session: string, tenant: string, userId: number) {
  const { network, pages } = await loadPending(session, tenant, userId);
  const items = network === "instagram"
    ? pages.filter((p) => p.ig).map((p) => ({ id: p.ig!.id, name: `@${p.ig!.username}`, kind: `linked to ${p.name}` }))
    : pages.map((p) => ({ id: p.id, name: p.name, kind: p.ig ? `Instagram @${p.ig.username}` : null }));
  return { network, pages: items };
}

/** Save the ticked pages / Instagram accounts as connected accounts; the pending sign-in is used up. */
export async function nativeFinalize(session: string, tenant: string, userId: number, ids: string[]): Promise<number> {
  const { network, pages } = await loadPending(session, tenant, userId);
  const want = new Set(ids);
  let n = 0;
  for (const p of pages) {
    if (network === "facebook" && want.has(p.id)) { await upsertAccount(tenant, "facebook", p.id, p.name, p.picture, null, p.token, { owner: p.owner ?? null }); n++; }
    if (p.ig && (want.has(p.ig.id) || (network === "facebook" && want.has(p.id)))) { await upsertAccount(tenant, "instagram", p.ig.id, `@${p.ig.username}`, p.ig.picture, p.id, p.token, { owner: p.owner ?? null }); n++; }
  }
  await pool.query("DELETE FROM social_native_pending WHERE session=$1", [session]);
  return n;
}

async function upsertAccount(tenant: string, platform: string, externalId: string, name: string, picture: string | null, parentId: string | null, token: string,
  more: { api?: string; refresh?: string | null; expiresAt?: Date | null; scopes?: string[]; owner?: string | null; oauthEnc?: string | null } = {}) {
  await pool.query(
    `INSERT INTO social_native_accounts(id,tenant,platform,external_id,name,picture,parent_id,token_enc,scopes,api,refresh_enc,token_expires_at,owner_user_id,oauth_enc)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT(tenant,platform,external_id) DO UPDATE SET name=$5,picture=$6,parent_id=$7,token_enc=$8,scopes=$9,api=$10,refresh_enc=$11,token_expires_at=$12,owner_user_id=COALESCE($13,social_native_accounts.owner_user_id),oauth_enc=$14,needs_reconnect=false,last_error=null,updated_at=now()`,
    [randomUUID(), tenant, platform, externalId, name.slice(0, 200), picture, parentId, enc(token), JSON.stringify(more.scopes ?? META_SCOPES),
     more.api ?? "meta", more.refresh ? enc(more.refresh) : null, more.expiresAt ?? null, more.owner ?? null, more.oauthEnc ?? null]);
  await socialLogTenant(tenant, { action: "account.connected", status: "ok", account: name, platform, detail: "Signed in on the network; ConstructHUB can post to this account." });
}

/** Back from Instagram login, Threads or TikTok: the signed-in account is connected straight away (no page to pick). */
export async function nativeNetConnect(api: NetApi, tenant: string, code: string, verifier?: string, redirect?: string): Promise<string> {
  const s = await netExchange(api, code, verifier, redirect);
  await upsertAccount(tenant, API_PLATFORM[api], s.externalId, s.name, s.picture, null, s.token, { api, refresh: s.refresh, expiresAt: s.expiresAt, scopes: s.scopes, owner: s.externalId });
  return API_NETWORK[api];
}
/** Bluesky: no sign-in page — the handle and an app password open the session here; the password is used once and not kept. */
export async function nativeBlueskyConnect(tenant: string, handle: string, appPassword: string): Promise<{ name: string }> {
  const s = await blueskyLogin(handle, appPassword);
  await upsertAccount(tenant, "bluesky", s.externalId, s.name, s.picture, null, s.token, { api: "bluesky", refresh: s.refresh, expiresAt: s.expiresAt, scopes: s.scopes, owner: s.externalId });
  return { name: s.name };
}
/** "Sign in with Bluesky" (OAuth): store the DPoP-bound tokens plus the DPoP key / token endpoint / PDS (oauth_enc) that publishing needs. */
export async function nativeBlueskyOauthConnect(tenant: string, ex: { externalId: string; name: string; picture: string | null; token: string; refresh: string | null; expiresAt: Date | null; scopes: string[]; dpopPriv: any; dpopPub: any; tokenEndpoint: string; pds: string }): Promise<{ name: string }> {
  const oauthEnc = enc(JSON.stringify({ dpopPriv: ex.dpopPriv, dpopPub: ex.dpopPub, tokenEndpoint: ex.tokenEndpoint, pds: ex.pds }));
  await upsertAccount(tenant, "bluesky", ex.externalId, ex.name, ex.picture, null, ex.token, { api: "bluesky", refresh: ex.refresh, expiresAt: ex.expiresAt, scopes: ex.scopes, owner: ex.externalId, oauthEnc });
  return { name: ex.name };
}
/** Mastodon: the app is registered on the customer's own server; we keep the access token plus the server (oauth_enc) that publishing needs. */
export async function nativeMastodonConnect(tenant: string, instance: string, clientId: string, clientSecret: string, code: string): Promise<{ name: string }> {
  const s = await mastodonExchange(instance, clientId, clientSecret, code);
  await upsertAccount(tenant, "mastodon", s.externalId, s.name, s.picture, null, s.token, { api: "mastodon", refresh: s.refresh, expiresAt: s.expiresAt, scopes: s.scopes, owner: s.externalId, oauthEnc: enc(JSON.stringify({ instance })) });
  return { name: s.name };
}
export const netScopesFor = netScopes;

/** Disconnect lets go of our access at TikTok too (/v2/oauth/revoke/); best effort — the rows are deleted either way. */
async function revokeTikTok(rows: { token_enc: string }[]) {
  for (const r of rows) {
    const token = decryptToken(r.token_enc);
    if (token) await tiktokRevoke(token).catch((e) => console.warn("[social] tiktok revoke:", (e as Error)?.message));
  }
}

export async function removeNativeAccounts(tenant: string): Promise<number> {
  const { rows: tt } = await pool.query("SELECT token_enc FROM social_native_accounts WHERE tenant=$1 AND api='tiktok'", [tenant]);
  await revokeTikTok(tt);
  // YouTube: the grant goes at Google too, unless another of this person's connections rides on it (./native-youtube.ts).
  const { rows: yt } = await pool.query("SELECT external_id,refresh_enc FROM social_native_accounts WHERE tenant=$1 AND api='youtube'", [tenant]);
  await youtubeRevoke(tenant, yt.map((r) => ({ external_id: String(r.external_id), refresh: r.refresh_enc ? decryptToken(r.refresh_enc) : null })));
  const { rowCount } = await pool.query("DELETE FROM social_native_accounts WHERE tenant=$1", [tenant]);
  await pool.query("DELETE FROM social_native_pending WHERE tenant=$1", [tenant]);
  return rowCount ?? 0;
}

/** "Disconnect this account": one connected account goes, with its tokens (TikTok is told to revoke them). The caller tidies posts and mappings (./accounts.ts). */
export async function removeNativeAccount(tenant: string, id: string): Promise<{ name: string; platform: string } | null> {
  const { rows: [a] } = await pool.query("DELETE FROM social_native_accounts WHERE tenant=$1 AND id=$2 RETURNING name,platform,api,token_enc", [tenant, id]);
  if (!a) return null;
  if (a.api === "tiktok") await revokeTikTok([a]);
  return { name: a.name, platform: a.platform };
}

/**
 * TikTok's `authorization.removed` webhook (server/social/tiktok-webhook.ts): the person removed ConstructHUB in TikTok,
 * so every connected TikTok account with that open_id goes, with its tokens (TikTok has already revoked them), and the
 * cached account list of each connection drops it. Returns how many accounts were deleted.
 */
export async function removeTikTokOpenId(openId: string): Promise<number> {
  if (!/^[\w.:-]{1,128}$/.test(openId)) return 0;
  if (!(await pool.query("SELECT to_regclass('social_native_accounts') AS t")).rows[0]?.t) return 0;
  const { rows } = await pool.query("DELETE FROM social_native_accounts WHERE platform='tiktok' AND api='tiktok' AND (external_id=$1 OR owner_user_id=$1) RETURNING id", [openId]);
  const ids = rows.map((r) => String(r.id));
  if (ids.length) {
    await pool.query(
      `UPDATE social_connections SET accounts=COALESCE((SELECT jsonb_agg(a) FROM jsonb_array_elements(accounts) a WHERE NOT (a->>'id' = ANY($1::text[]))),'[]'::jsonb),updated_at=now()
       WHERE jsonb_typeof(accounts)='array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(accounts) a WHERE a->>'id' = ANY($1::text[]))`, [ids]);
  }
  return ids.length;
}

// ── publishing ──────────────────────────────────────────────────────────────────────────────────────────────

export type NativeRow = { id: string; platform: string; external_id: string; name: string; parent_id: string | null; token_enc: string; needs_reconnect: boolean; api: string; refresh_enc: string | null; token_expires_at: Date | null; oauth_enc: string | null; scopes?: unknown };
type Row = NativeRow;
type Sub = { id: string; account_id: string; platform: string; stage: string; container_id: string | null; external_id: string | null; public_url: string | null; error: string | null; attempts: number };

const isVideo = (url: string) => /\.(mp4|mov|m4v)(\?|$)/i.test(url);

/** What the Facebook publish call looks like for this content. Pure (tested). */
export function facebookPlan(text: string, media: string[]): { kind: "text" } | { kind: "photo"; url: string } | { kind: "photos"; urls: string[] } | { kind: "video"; url: string } {
  if (!media.length) return { kind: "text" };
  const videos = media.filter(isVideo);
  if (videos.length) {
    if (media.length > 1) throw new SocialError("Facebook takes one video per post, without photos alongside it");
    return { kind: "video", url: videos[0] };
  }
  if (media.length === 1) return { kind: "photo", url: media[0] };
  if (media.length > 10) throw new SocialError("Facebook takes up to 10 photos per post");
  return { kind: "photos", urls: media };
}

/** What the Instagram container looks like for this content. Pure (tested). */
export function instagramPlan(text: string, media: string[]): { kind: "image"; url: string } | { kind: "reel"; url: string } | { kind: "carousel"; items: { url: string; video: boolean }[] } {
  if (!media.length) throw new SocialError("Instagram needs a photo or a video");
  if (text.length > 2200) throw new SocialError("Instagram captions are at most 2,200 characters");
  if (media.length === 1) return isVideo(media[0]) ? { kind: "reel", url: media[0] } : { kind: "image", url: media[0] };
  if (media.length > 10) throw new SocialError("Instagram carousels take up to 10 photos or videos");
  return { kind: "carousel", items: media.map((url) => ({ url, video: isVideo(url) })) };
}

async function permalink(id: string, token: string): Promise<string | null> {
  const d = await graph("GET", id, { fields: "permalink_url" }, token).catch(() => null);
  const u = d?.permalink_url;
  return typeof u === "string" ? (u.startsWith("http") ? u : `https://www.facebook.com${u}`) : null;
}

export class NativeClient implements SocialClient {
  readonly provider = "native" as const;
  readonly hash: string;
  constructor(readonly tenant: string) {
    if (!/^chu\d{1,10}b\d{1,10}$/.test(tenant)) throw new SocialError("Invalid social connection", 500);
    this.hash = createHash("sha256").update(`native:${tenant}`).digest("hex");
  }
  private async rows(): Promise<Row[]> {
    const { rows } = await pool.query("SELECT id,platform,external_id,name,parent_id,token_enc,needs_reconnect,api,refresh_enc,token_expires_at,oauth_enc,scopes FROM social_native_accounts WHERE tenant=$1 ORDER BY platform,name", [this.tenant]);
    return rows;
  }
  private async row(id: string): Promise<Row> {
    const { rows: [r] } = await pool.query("SELECT id,platform,external_id,name,parent_id,token_enc,needs_reconnect,api,refresh_enc,token_expires_at,oauth_enc,scopes FROM social_native_accounts WHERE tenant=$1 AND id=$2", [this.tenant, id]);
    if (!r) throw new SocialError("That social account is no longer connected; reconnect it", 409);
    return r;
  }
  /** The account's token, refreshed first when it is about to expire (TikTok daily; Instagram login / Threads every 60 days). */
  private async token(acct: Row): Promise<string> {
    // X refresh tokens rotate: serialize across workers and reread after acquiring the row lock.
    if (acct.api === "x") {
      const db = await pool.connect();
      try {
        await db.query("BEGIN");
        const { rows: [current] } = await db.query("SELECT * FROM social_native_accounts WHERE tenant=$1 AND id=$2 FOR UPDATE", [this.tenant, acct.id]);
        if (!current || current.needs_reconnect) throw new SocialError("This X account is no longer connected; reconnect it", 409);
        let token = dec(current.token_enc);
        if (needsRefresh("x", current.token_expires_at ? new Date(current.token_expires_at) : null)) {
          const f = await netRefresh("x", token, current.refresh_enc ? dec(current.refresh_enc) : null);
          await db.query("UPDATE social_native_accounts SET token_enc=$3,refresh_enc=$4,token_expires_at=$5,updated_at=now() WHERE tenant=$1 AND id=$2", [this.tenant, acct.id, enc(f.token), f.refresh ? enc(f.refresh) : null, f.expiresAt]);
          token = f.token;
        }
        await db.query("COMMIT");
        return token;
      } catch (e) {
        await db.query("ROLLBACK");
        await this.markReconnect(acct.id, e, true);
        throw e;
      } finally { db.release(); }
    }
    const token = dec(acct.token_enc);
    if (acct.api === "meta" || !needsRefresh(acct.api as NetApi, acct.token_expires_at ? new Date(acct.token_expires_at) : null)) return token;
    try {
      const f = await netRefresh(acct.api as NetApi, token, acct.refresh_enc ? dec(acct.refresh_enc) : null, acct.token_expires_at ? new Date(acct.token_expires_at) : null);
      if (acct.api === "linkedin" && f.token === token) return token;   // nothing to renew with (no refresh token): the stored one is used to its last day
      await pool.query("UPDATE social_native_accounts SET token_enc=$3,refresh_enc=$4,token_expires_at=$5,updated_at=now() WHERE tenant=$1 AND id=$2",
        [this.tenant, acct.id, enc(f.token), f.refresh ? enc(f.refresh) : acct.refresh_enc, f.expiresAt]);
      return f.token;
    } catch (e) { await this.markReconnect(acct.id, e, true); throw e; }
  }
  private async markReconnect(accountId: string, e: unknown, refreshing = false) {
    const said = String((e as Error)?.message ?? "").slice(0, 300);
    // Social Media > Logs (./log.ts): a token that would not refresh, and the moment an account starts asking to be reconnected (once, not on every later call).
    if (refreshing) await socialLogTenant(this.tenant, { action: "account.token_refresh_failed", status: "error", accountId, detail: said, dedupeMinutes: 360 });
    if (!(e as any)?.reconnect) return;
    const { rows: [a] } = await pool.query(`UPDATE social_native_accounts SET needs_reconnect=true,last_error=$3,updated_at=now() WHERE tenant=$1 AND id=$2
      RETURNING name,platform,(SELECT o.needs_reconnect FROM social_native_accounts o WHERE o.tenant=$1 AND o.id=$2) AS was`, [this.tenant, accountId, said]);
    if (a && !a.was) await socialLogTenant(this.tenant, { action: "account.needs_reconnect", status: "error", account: a.name, platform: a.platform, detail: said });
  }
  /** A ready-to-use Bluesky OAuth session (DPoP key + tokens), refreshed and persisted when the access token is near expiry. */
  private async oauthSession(acct: Row): Promise<OauthSession> {
    if (!acct.oauth_enc) throw new SocialError("That isn't a Bluesky sign-in", 400);
    const meta = JSON.parse(dec(acct.oauth_enc)) as { dpopPriv: any; dpopPub: any; tokenEndpoint: string; pds: string };
    let s: OauthSession = { accessToken: dec(acct.token_enc), refresh: acct.refresh_enc ? dec(acct.refresh_enc) : null, dpop: { priv: meta.dpopPriv, pub: meta.dpopPub }, tokenEndpoint: meta.tokenEndpoint, pds: meta.pds, did: acct.external_id, expiresAt: acct.token_expires_at ? new Date(acct.token_expires_at) : null };
    if (oauthNeedsRefresh(s.expiresAt)) {
      const f = await blueskyOauthRefresh(s);
      await pool.query("UPDATE social_native_accounts SET token_enc=$3,refresh_enc=$4,token_expires_at=$5,updated_at=now() WHERE tenant=$1 AND id=$2",
        [this.tenant, acct.id, enc(f.accessToken), f.refresh ? enc(f.refresh) : acct.refresh_enc, f.expiresAt]);
      s = { ...s, accessToken: f.accessToken, refresh: f.refresh, expiresAt: f.expiresAt };
    }
    return s;
  }
  /** Delete a Bluesky OAuth post (insights.ts routes bluesky-oauth rows here instead of the bearer deleteRecord). */
  async blueskyOauthDeletePost(row: NativeRow, uri: string): Promise<void> {
    try { await blueskyOauthDelete(await this.oauthSession(row), uri); }
    catch (e) { await this.markReconnect(row.id, e); throw e; }
  }
  // ── for stats, comments and deleting (./insights.ts) ──
  /** Every connected account of this connection. */
  async listRows(): Promise<NativeRow[]> { return this.rows(); }
  /** An account and a token that is valid now (refreshed when it was about to expire). */
  async credentials(accountId: string): Promise<{ row: NativeRow; token: string }> { const row = await this.row(accountId); return { row, token: await this.token(row) }; }
  /** A submission of this connection, or null. */
  async submissionRow(id: string): Promise<{ id: string; account_id: string; platform: string; stage: string; external_id: string | null; public_url: string | null; container_id?: string | null } | null> {
    if (!/^nat_[\w-]{1,64}$/.test(id)) return null;
    const { rows: [s] } = await pool.query("SELECT id,account_id,platform,stage,external_id,public_url,container_id FROM social_native_submissions WHERE tenant=$1 AND id=$2", [this.tenant, id]);
    return s ?? null;
  }
  /** TikTok's creator_info for the post panel, asked fresh every time (never cached — TikTok's rule). */
  async tiktokCreatorInfo(accountId: string): Promise<CreatorInfo> {
    const row = await this.row(accountId);
    if (row.api !== "tiktok") throw new SocialError("That isn't a TikTok account", 400);
    if (row.needs_reconnect) throw new SocialError("This TikTok account's sign-in has expired; reconnect it under Connected accounts", 409);
    try { return await tiktokCreatorInfo(await this.token(row)); }
    catch (e) { await this.markReconnect(row.id, e); throw e; }
  }
  /** An expired sign-in found while reading stats marks the account for reconnecting, as publishing does. */
  async noteError(accountId: string, e: unknown) { await this.markReconnect(accountId, e); }

  async accounts(): Promise<SocialAccount[]> {
    return (await this.rows()).map((r) => r.platform === "facebook"
      ? { id: r.id, platform: r.platform, name: r.name, pages: [{ id: r.id, name: r.name }] }
      : { id: r.id, platform: r.platform, name: r.name });
  }
  async targets(account: SocialAccount) {
    if (account.platform === "facebook") return { kind: "pages" as const, items: [{ id: account.id, name: account.name }] };
    if (!["pinterest", "reddit", "tumblr", "linkedin"].includes(account.platform)) return null;
    // The sub-destinations this account posts to — Pinterest boards, subreddits, Tumblr blogs — read now; the composer keeps the chosen one on the post.
    const row = await this.row(account.id);
    try {
      // LinkedIn: the Company Pages the member administers; no Page chosen means their own profile.
      if (row.api === "linkedin") return { kind: "pages" as const, items: await linkedinPages(await this.token(row)) };
      const items = row.api === "pinterest" ? await pinterestBoards(await this.token(row))
        : row.api === "reddit" ? await redditSubreddits(await this.token(row))
        : row.api === "tumblr" ? await tumblrBlogs(await this.token(row)) : null;
      return items ? { kind: "boards" as const, items } : null;
    }
    catch (e) { await this.markReconnect(row.id, e); throw e; }
  }
  /** Delete a published Mastodon status (the server is stored in oauth_enc). */
  async mastodonDeletePost(row: Row, id: string) {
    let instance = "";
    try { instance = JSON.parse((row.oauth_enc ? dec(row.oauth_enc) : "") || "{}").instance ?? ""; } catch { /* mastodonDelete rejects an empty server */ }
    await mastodonDelete(String(instance), await this.token(row), id);
  }

  async submit(payload: PostPayload, idempotencyKey: string): Promise<SubmitResult> {
    const key = idempotencyKey.slice(0, 200);
    const { rows: [seen] } = await pool.query("SELECT id FROM social_native_submissions WHERE tenant=$1 AND idem_key=$2", [this.tenant, key]);
    if (seen) return { submissionId: seen.id };   // never send the same post twice
    const acct = await this.row(payload.post.accountId);
    if (acct.needs_reconnect) throw new SocialError("This account's sign-in has expired; reconnect it under Connected accounts", 409);
    const text = payload.post.content.text ?? "";
    const media = (payload.post.content.mediaUrls ?? []).filter((u) => /^https:\/\//.test(u));
    const id = `nat_${randomUUID()}`;
    await pool.query("INSERT INTO social_native_submissions(id,idem_key,tenant,account_id,platform,stage) VALUES($1,$2,$3,$4,$5,'sending')",
      [id, key, this.tenant, acct.id, acct.platform]);
    // Bluesky "Sign in with Bluesky" (OAuth/DPoP): its own publish path — the generic bearer path can't speak DPoP.
    if (acct.api === "bluesky" && acct.oauth_enc) {
      try {
        const s = await this.oauthSession(acct);
        const p = await blueskyOauthPublish(s, text, media, acct.name);
        await this.setSub(id, { stage: p.stage, external_id: p.external ?? null, public_url: p.url ?? null });
      } catch (e) {
        await this.markReconnect(acct.id, e);
        const { rows: [row] } = await pool.query("SELECT stage FROM social_native_submissions WHERE id=$1", [id]);
        if (row?.stage === "sending") await pool.query("DELETE FROM social_native_submissions WHERE id=$1", [id]);
        throw e;
      }
      return { submissionId: id };
    }
    const token = await this.token(acct);
    try {
      if (acct.api !== "meta") {
        const extra: Record<string, any> = { xUsername: acct.name, blueskyHandle: acct.name };
        if (acct.api === "mastodon" && acct.oauth_enc) { try { extra.mastodonInstance = JSON.parse(dec(acct.oauth_enc) || "{}").instance; } catch { /* markReconnect handles a bad record */ } }
        // YouTube: the upload can outlast the hour an access token lives, so the library gets the account's own token store.
        if (acct.api === "youtube") extra.youtube = { store: this.youtubeStore(await this.row(acct.id)), userId: Number(/^chu(\d+)b/.exec(this.tenant)![1]) } satisfies YoutubeSend;
        const p = await netPublish(acct.api as NetApi, acct.external_id, token, text, media, { ...payload.post.target, ...extra });
        await this.setSub(id, { stage: p.stage, container_id: p.container ?? null, external_id: p.external ?? null, public_url: p.url ?? null, error: p.error ?? null });
      } else if (acct.platform === "facebook") await this.facebookSend(id, acct, token, text, media);
      else if (acct.platform === "instagram") await this.instagramSend(id, acct, token, text, media);
      else throw new SocialError(`${acct.platform} isn't available for posting yet`);
    } catch (e) {
      await this.markReconnect(acct.id, e);
      // Nothing reached the network: the submission is forgotten so a retry can send it.
      const { rows: [s] } = await pool.query("SELECT stage FROM social_native_submissions WHERE id=$1", [id]);
      if (s?.stage === "sending") await pool.query("DELETE FROM social_native_submissions WHERE id=$1", [id]);
      throw e;
    }
    return { submissionId: id };
  }

  /** The YouTube library's view of one channel's tokens (server/youtube/client.ts): what it refreshes is saved on the account. */
  private youtubeStore(acct: Row): YoutubeStore {
    let grant = { channelId: acct.external_id, refreshToken: acct.refresh_enc ? dec(acct.refresh_enc) : null, accessToken: dec(acct.token_enc) as string | null,
      expiresAt: acct.token_expires_at ? new Date(acct.token_expires_at) : null, scopes: Array.isArray(acct.scopes) ? acct.scopes.map(String) : [], needsReconnect: acct.needs_reconnect };
    return {
      load: async () => grant,
      saveAccess: async (t) => {
        grant = { ...grant, accessToken: t.accessToken, expiresAt: t.expiresAt, refreshToken: t.refreshToken ?? grant.refreshToken };
        await pool.query("UPDATE social_native_accounts SET token_enc=$3,refresh_enc=COALESCE($4,refresh_enc),token_expires_at=$5,updated_at=now() WHERE tenant=$1 AND id=$2",
          [this.tenant, acct.id, enc(t.accessToken), t.refreshToken ? enc(t.refreshToken) : null, t.expiresAt]);
      },
      markNeedsReconnect: async (reason) => {
        grant = { ...grant, needsReconnect: true };
        await pool.query("UPDATE social_native_accounts SET needs_reconnect=true,last_error=$3,updated_at=now() WHERE tenant=$1 AND id=$2", [this.tenant, acct.id, reason.slice(0, 300)]);
      },
    };
  }

  private async setSub(id: string, f: Partial<Sub>) {
    const keys = Object.keys(f);
    await pool.query(`UPDATE social_native_submissions SET ${keys.map((k, i) => `${k}=$${i + 2}`).join(",")},updated_at=now() WHERE id=$1`, [id, ...keys.map((k) => (f as any)[k])]);
  }

  private async facebookSend(id: string, acct: Row, token: string, text: string, media: string[]) {
    const page = acct.external_id;
    const plan = facebookPlan(text, media);
    if (plan.kind === "video") {
      const d = await graph("POST", `${page}/videos`, { file_url: plan.url, description: text }, token);
      return this.setSub(id, { stage: "fb_video", external_id: String(d.id) });
    }
    let postId: string;
    if (plan.kind === "text") postId = (await graph("POST", `${page}/feed`, { message: text }, token)).id;
    else if (plan.kind === "photo") { const d = await graph("POST", `${page}/photos`, { url: plan.url, caption: text }, token); postId = d.post_id || d.id; }
    else {
      const ids: string[] = [];
      for (const url of plan.urls) ids.push((await graph("POST", `${page}/photos`, { url, published: false }, token)).id);
      const q: Record<string, string> = { message: text };
      ids.forEach((m, i) => (q[`attached_media[${i}]`] = JSON.stringify({ media_fbid: m })));
      postId = (await graph("POST", `${page}/feed`, q, token)).id;
    }
    await this.setSub(id, { stage: "published", external_id: String(postId), public_url: await permalink(String(postId), token) });
  }

  private async instagramSend(id: string, acct: Row, token: string, text: string, media: string[]) {
    const ig = acct.external_id;
    const plan = instagramPlan(text, media);
    let container: string;
    if (plan.kind === "image") container = (await graph("POST", `${ig}/media`, { image_url: plan.url, caption: text }, token)).id;
    else if (plan.kind === "reel") container = (await graph("POST", `${ig}/media`, { media_type: "REELS", video_url: plan.url, caption: text, share_to_feed: true }, token)).id;
    else {
      const children: string[] = [];
      for (const it of plan.items) children.push((await graph("POST", `${ig}/media`, it.video ? { media_type: "VIDEO", video_url: it.url, is_carousel_item: true } : { image_url: it.url, is_carousel_item: true }, token)).id);
      container = (await graph("POST", `${ig}/media`, { media_type: "CAROUSEL", children: children.join(","), caption: text }, token)).id;
    }
    await this.setSub(id, { stage: "ig_container", container_id: String(container) });
  }

  async status(submissionId: string): Promise<StatusResult> {
    const { rows: [s] } = await pool.query("SELECT * FROM social_native_submissions WHERE tenant=$1 AND id=$2", [this.tenant, submissionId]);
    if (!s) return { state: "failed", publicUrl: null, error: "We lost track of this post; check the account before posting it again" };
    if (s.stage === "published") return { state: "published", publicUrl: s.public_url, error: s.error ?? null };
    if (s.stage === "failed") return { state: "failed", publicUrl: null, error: s.error };
    // The network may have it but never confirmed it: terminal, and it is never sent again on its own.
    if (s.stage === "uncertain") return { state: "uncertain", publicUrl: null, error: s.error };
    // Deleted on the network from ConstructHUB (./insights.ts): it was published; its link is gone.
    if (s.stage === "deleted") return { state: "published", publicUrl: null, error: null };
    const acct = await this.row(s.account_id).catch(() => null);
    if (!acct) return { state: "failed", publicUrl: null, error: "That social account is no longer connected" };
    try {
      const token = await this.token(acct);
      if (acct.api === "youtube" && s.stage === "yt_processing") {
        // YouTube has the video; each look costs API quota, so they follow the YouTube panel's ladder (1, 2, 5, 15 min, 1 h, 6 h) and then stop.
        const wait = YOUTUBE_LOOKS_S[s.attempts];
        const here = async () => { await this.setSub(s.id, { stage: "published" }); return { state: "published" as const, publicUrl: s.public_url ?? youtubeWatchUrl(s.container_id), error: null }; };
        if (wait === undefined) return here();
        if (nativeDeps.now() - new Date(s.updated_at).getTime() < wait * 1000) return { state: "submitted", publicUrl: null, error: null };
        // A look that could not be made (quota, the network) is spent all the same: the video is on YouTube either way.
        const r = await netRead("youtube", acct.external_id, token, s.stage, s.container_id).catch((e) => { if ((e as any)?.reconnect) throw e; return { state: "submitted" as const, error: undefined }; });
        if (r.state === "failed") return this.fail(s.id, r.error ?? "YouTube refused the video");
        if (r.state === "published") return here();
        await this.setSub(s.id, { attempts: s.attempts + 1 });
        return { state: "submitted", publicUrl: null, error: null };
      }
      // LinkedIn video: the post is created only once LinkedIn has processed the upload, and only ever once.
      if (acct.api === "linkedin" && s.stage === "li_video") {
        const r = await netRead("linkedin", acct.external_id, token, s.stage, s.container_id);
        if (r.state === "failed") return this.fail(s.id, r.error ?? "The network refused the post");
        if (r.stage !== "li_posting") {
          if (s.attempts > 120) return this.fail(s.id, "The network took too long to process the post");
          await this.setSub(s.id, { attempts: s.attempts + 1 });
          return { state: "submitted", publicUrl: null, error: null };
        }
        // The video is AVAILABLE. Claim the posting first: only the poll that moves li_video → li_posting creates the
        // post, so a concurrent poll — or one after a crash — can never POST /rest/posts a second time.
        const { rows: [claim] } = await pool.query("UPDATE social_native_submissions SET stage='li_posting',updated_at=now() WHERE id=$1 AND stage='li_video' RETURNING id", [s.id]);
        if (!claim) return { state: "submitted", publicUrl: null, error: null };
        try {
          const p = await netRead("linkedin", acct.external_id, token, "li_posting", s.container_id);
          if (p.state === "failed") return this.fail(s.id, p.error ?? "LinkedIn refused the post");
          await this.setSub(s.id, { stage: "published", external_id: p.external ?? null, public_url: p.url ?? null });
          return { state: "published", publicUrl: p.url ?? null, error: null };
        } catch (e) {
          await this.markReconnect(acct.id, e);
          // A definite refusal (LinkedIn answered 4xx) is simply a failed post. Anything else — the answer lost on the
          // wire, a 5xx, a confirmation that never came — leaves it unknown whether the post exists: uncertain, and
          // never sent again on its own.
          const st = (e as SocialError)?.status;
          if (typeof st === "number" && st < 500) return this.fail(s.id, (e as Error).message);
          return this.uncertain(s.id, "LinkedIn did not confirm the post; it may already be published — check the account before posting it again");
        }
      }
      // The claim above was taken but its outcome was never recorded (a crash, a lost answer): the post may be on LinkedIn.
      if (acct.api === "linkedin" && s.stage === "li_posting")
        return this.uncertain(s.id, "LinkedIn did not confirm the post; it may already be published — check the account before posting it again");
      if (acct.api !== "meta" && ["ig_container", "th_container", "tt_publish"].includes(s.stage)) {
        const r = await netRead(acct.api as NetApi, acct.external_id, token, s.stage, s.container_id, acct.api === "tiktok" || acct.api === "bluesky" ? acct.name : null);
        if (r.state === "failed") return this.fail(s.id, r.error ?? "The network refused the post");
        if (r.state === "submitted") {
          if (s.attempts > 120) return this.fail(s.id, "The network took too long to process the post");
          await this.setSub(s.id, { attempts: s.attempts + 1 });
          return { state: "submitted", publicUrl: null, error: null };
        }
        await this.setSub(s.id, { stage: "published", external_id: r.external ?? null, public_url: r.url ?? null });
        return { state: "published", publicUrl: r.url ?? null, error: null };
      }
      if (s.stage === "fb_video") {
        const d = await graph("GET", s.external_id, { fields: "status,permalink_url" }, token);
        const st = d?.status?.video_status;
        if (st === "ready") { await this.setSub(s.id, { stage: "published", public_url: d.permalink_url ? `https://www.facebook.com${d.permalink_url}` : null }); return { state: "published", publicUrl: d.permalink_url ? `https://www.facebook.com${d.permalink_url}` : null, error: null }; }
        if (st === "error") return this.fail(s.id, "Facebook couldn't process the video");
        return { state: "submitted", publicUrl: null, error: null };
      }
      if (s.stage === "ig_container") {
        const d = await graph("GET", s.container_id, { fields: "status_code,status" }, token);
        if (d.status_code === "ERROR" || d.status_code === "EXPIRED") return this.fail(s.id, `Instagram couldn't process the media${d.status ? `: ${String(d.status).slice(0, 160)}` : ""}`);
        if (d.status_code !== "FINISHED") {
          if (s.attempts > 60) return this.fail(s.id, "Instagram took too long to process the media");
          await this.setSub(s.id, { attempts: s.attempts + 1 });
          return { state: "submitted", publicUrl: null, error: null };
        }
        if (s.attempts > 60) return this.fail(s.id, "Instagram took too long to accept the post");
        await this.setSub(s.id, { stage: "ig_publishing", attempts: 0 });
        let pub: any;
        try {
          pub = await graph("POST", `${acct.external_id}/media_publish`, { creation_id: s.container_id }, token);
        } catch (e) {
          // Rate-limited: nothing was published, so the next check publishes the finished container again
          // (counted, so it cannot go round forever).
          if ((e as SocialError).status === 429) await this.setSub(s.id, { stage: "ig_container", attempts: s.attempts + 1 });
          throw e;
        }
        const m = await graph("GET", String(pub.id), { fields: "permalink" }, token).catch(() => null);
        await this.setSub(s.id, { stage: "published", external_id: String(pub.id), public_url: m?.permalink ?? null });
        return { state: "published", publicUrl: m?.permalink ?? null, error: null };
      }
      if (s.stage === "ig_publishing") {
        // The publish call was cut off (a timeout or a gateway error), so whether it went out is unknown. It is
        // not sent again; after a few checks the post is closed with a note to look at the account.
        if (s.attempts >= 10) return this.fail(s.id, "Instagram did not confirm the post; check the account before posting again");
        await this.setSub(s.id, { attempts: s.attempts + 1 });
        return { state: "submitted", publicUrl: null, error: null };
      }
      if (s.stage === "sending") return { state: "submitted", publicUrl: null, error: null };
    } catch (e) {
      await this.markReconnect(acct.id, e);
      if ((e as SocialError).status === 429 || (e as SocialError).status === 502) return { state: "submitted", publicUrl: null, error: null };
      // YouTube already has the video: a sign-in that died afterwards does not turn the post into a failure.
      if (s.stage === "yt_processing") { await this.setSub(s.id, { stage: "published" }); return { state: "published", publicUrl: s.public_url, error: null }; }
      return this.fail(s.id, (e as Error).message);
    }
    return { state: "submitted", publicUrl: null, error: null };
  }
  private async fail(id: string, error: string): Promise<StatusResult> {
    await this.setSub(id, { stage: "failed", error });
    return { state: "failed", publicUrl: null, error };
  }
  /** The post may have gone out but the network never confirmed it: terminal (never resent), surfaced as uncertain. */
  private async uncertain(id: string, error: string): Promise<StatusResult> {
    await this.setSub(id, { stage: "uncertain", error });
    return { state: "uncertain", publicUrl: null, error };
  }

  // Media: the browser PUTs the file to our server (social_native_uploads), which stores it in R2 under a public,
  // unguessable address the networks fetch from (no redirects — Instagram requires that).
  async startUpload(filename: string, userId?: number): Promise<UploadStart> {
    const ext = filename.toLowerCase().split(".").pop() ?? "";
    const contentType = ({ jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", mp4: "video/mp4", mov: "video/quicktime" } as Record<string, string>)[ext];
    if (!contentType) throw new SocialError("Use a JPG, PNG, WEBP, MP4 or MOV file");
    const token = randomUUID().replace(/-/g, "");
    const name = `media.${ext === "jpeg" ? "jpg" : ext}`;
    const key = `social/${token}/${name}`;
    await pool.query("INSERT INTO social_native_uploads(token,user_id,r2_key,content_type,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour')", [token, userId ?? 0, key, contentType]);
    return { presignedUrl: `${appBase()}/api/social/native/upload/${token}`, contentType, publicUrl: `${appBase()}/api/files/${key}` };
  }
}

/** The PUT behind startUpload: only the user who started it, once, within the hour, up to 250 MB. */
export async function receiveUpload(token: string, userId: number, body: Buffer, contentType: string | undefined, put: (key: string, b: Buffer, ct: string) => Promise<string>) {
  if (!/^[a-f0-9]{32}$/.test(token)) throw new SocialError("Invalid upload");
  const { rows: [u] } = await pool.query("SELECT * FROM social_native_uploads WHERE token=$1 AND user_id=$2 AND NOT done AND expires_at>now()", [token, userId]);
  if (!u) throw new SocialError("That upload link has expired; add the file again", 404);
  if (!body.length || body.length > UPLOAD_MAX_BYTES) throw new SocialError("Files must be under 250 MB");
  if (contentType && contentType.split(";")[0].trim() !== u.content_type) throw new SocialError("The file type changed during upload");
  await put(u.r2_key, body, u.content_type);
  await pool.query("UPDATE social_native_uploads SET done=true WHERE token=$1", [token]);
  return { ok: true };
}
export const NATIVE_UPLOAD_MAX_BYTES = UPLOAD_MAX_BYTES;
