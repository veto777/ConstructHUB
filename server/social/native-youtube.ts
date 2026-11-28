/**
 * ConstructHUB Direct — YouTube as a normal destination of the Social suite (owner, 2026-11-14): a connected channel is
 * an account like any other (one per business / workspace, so one person can run several channels), and a post with
 * exactly one video is scheduled to it from the composer. It reuses the library the YouTube panel already has
 * (server/youtube/client.ts: Google consent, resumable videos.insert, the same Google OAuth client) and the same daily
 * upload counters (youtube_upload_daily), so the project's quota is shared with the panel and the company channel.
 *
 *   youtube   SOCIAL_YOUTUBE=on + GOOGLE_CLIENT_ID / _SECRET   www.googleapis.com/youtube/v3   access 1 h, refresh token
 *
 * The consent asks for what the panel's does (CUSTOMER_SCOPES: upload + read back the channel). Deleting a video and
 * reading / answering comments need youtube.force-ssl, which is asked for only with SOCIAL_YOUTUBE_MANAGE=on; without it
 * those say where to do it instead (server/social/insights.ts).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { siteUrl } from "../sitescan/http";
import { CUSTOMER_SCOPES, YT_FORCE_SSL_SCOPE, YoutubeError, completeConnect, consentUrl, revokeToken, uploadVideo, type YoutubeStore } from "../youtube/client";
import { SocialError } from "./client";
import { netDeps, reconnect, type Plan, type Read, type Signed } from "./native-nets";

const API = "https://www.googleapis.com/youtube/v3";
const VIDEO_MAX_BYTES = 250 * 1024 * 1024;   // the composer's upload cap
const on = (v: unknown) => /^(on|true|1)$/i.test(String(v ?? "").trim());
export const youtubeWatchUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`;

/** Switched on with SOCIAL_YOUTUBE=on, once the callback is on the Google OAuth client's redirect list. Pure on env. */
export const youtubeConfigured = (env: NodeJS.ProcessEnv = process.env) => on(env.SOCIAL_YOUTUBE) && !!env.GOOGLE_CLIENT_ID?.trim() && !!env.GOOGLE_CLIENT_SECRET?.trim();
/** What the consent asks for: the panel's two scopes, plus youtube.force-ssl (delete, comments) when the owner opted in. */
export const youtubeScopes = (env: NodeJS.ProcessEnv = netDeps.env()): string[] => [...CUSTOMER_SCOPES, ...(on(env.SOCIAL_YOUTUBE_MANAGE) ? [YT_FORCE_SSL_SCOPE] : [])];
/** This connection may delete videos and manage comments (the customer granted youtube.force-ssl). */
export const youtubeCanManage = (scopes: unknown) => Array.isArray(scopes) && scopes.includes(YT_FORCE_SSL_SCOPE);

/** The daily upload allowance, shared with the YouTube panel (server/youtube/customer-store.ts); tests replace these. */
export const youtubeDeps = {
  reserve: async (userId: number) => (await import("../youtube/customer-store")).reserveDailyUpload(userId),
  refund: async (userId: number, day: string) => (await import("../youtube/customer-store")).refundDailyUpload(userId, day),
  retryDelayMs: undefined as number | undefined,
};

/** A library error → the sentence the YouTube panel shows for it (Google's own text is never passed through). */
async function said(e: unknown): Promise<unknown> {
  if (!(e instanceof YoutubeError)) return e;
  if (e.code === "needs_reconnect" || e.code === "not_connected") return reconnect();
  const { customerMessage } = await import("../youtube/customer-service");
  return new SocialError(customerMessage(e.code, e.extra?.reason), e.code === "quota" ? 409 : e.status >= 500 ? 502 : 400);
}

// ── signing in ─────────────────────────────────────────────────────────────────────────────────────────────

export function youtubeAuthUrl(state: string, redirect: string): string {
  try { return consentUrl(state, redirect, youtubeScopes()); }
  catch { throw new SocialError("YouTube publishing is not set up on ConstructHUB yet. Please contact support.", 503); }
}
/** The code from Google → the channel of the account that was picked, with its tokens. */
export async function youtubeExchange(code: string, redirect: string): Promise<Signed> {
  try {
    const c = await completeConnect({ code, redirectUri: redirect, anyChannel: true }, netDeps.http, netDeps.now);
    return { externalId: c.channelId, name: c.channelTitle || "YouTube channel", picture: c.channelThumbnail ?? null, token: c.accessToken, expiresAt: c.expiresAt, refresh: c.refreshToken, scopes: c.scopes };
  } catch (e) { throw await said(e); }
}
export async function youtubeRefresh(refresh: string | null): Promise<Pick<Signed, "token" | "expiresAt" | "refresh">> {
  if (!refresh) throw reconnect();
  const env = netDeps.env();
  let r: Response, d: any;
  try {
    r = await netDeps.http("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: String(env.GOOGLE_CLIENT_ID), client_secret: String(env.GOOGLE_CLIENT_SECRET), refresh_token: refresh, grant_type: "refresh_token" }), redirect: "error", signal: AbortSignal.timeout(20_000) });
    d = await r.json().catch(() => null);
  } catch { throw new SocialError("YouTube didn't answer; it will retry shortly", 502); }
  if (d?.error === "invalid_grant") throw reconnect();
  if (!r.ok || !d?.access_token) throw new SocialError("YouTube didn't renew the sign-in; it will retry shortly", 502);
  return { token: d.access_token, expiresAt: new Date(netDeps.now() + Number(d.expires_in || 3600) * 1000), refresh: d.refresh_token ?? refresh };
}
/**
 * Disconnect lets go of the grant at Google too — unless another connection rides on it. Revoking one refresh token kills
 * EVERY token that Google account gave this app (server/youtube/customer-service.ts, 2026-10-12), so nothing is revoked
 * while the same person still has a channel on another business, in the YouTube panel, or is the company channel's grant.
 */
export async function youtubeRevoke(tenant: string, rows: { external_id: string; refresh: string | null }[]): Promise<void> {
  const userId = Number(/^chu(\d+)b/.exec(tenant)?.[1]);
  if (!rows.length || !Number.isInteger(userId)) return;
  try {
    const { pool } = await import("../db");
    const { rows: [other] } = await pool.query("SELECT 1 FROM social_native_accounts WHERE api='youtube' AND tenant<>$1 AND tenant LIKE $2 LIMIT 1", [tenant, `chu${userId}b%`]);
    if (other) return;
    const { customerStatus } = await import("../youtube/customer-store");
    if ((await customerStatus(userId)).connected) return;
    const company = await (await import("../youtube/store")).youtubeCompanyGrant();
    for (const r of rows) {
      if (!r.refresh || (company && (company.connectedBy === userId || company.channelId === r.external_id))) continue;
      await revokeToken(r.refresh, netDeps.http);
    }
  } catch (e) { console.warn("[social] youtube revoke:", (e as Error)?.message); }
}

// ── publishing ─────────────────────────────────────────────────────────────────────────────────────────────

export const YOUTUBE_KIDS_MISSING = "Answer whether the video is made for kids (yes or no).";
export const YOUTUBE_CERTIFY_MISSING = "Tick the box confirming the video follows YouTube's Community Guidelines and that you own the rights to it.";
const noAngle = (s: string) => !/[<>]/.test(s);
/** YouTube counts a tag with a space as two characters longer (it is quoted), and the commas between tags (server/youtube/customer-routes.ts). */
const tagsLength = (tags: string[]) => tags.reduce((n, t) => n + t.length + (/\s/.test(t) ? 2 : 0), 0) + Math.max(0, tags.length - 1);

/**
 * What YouTube will receive. Pure (tested): exactly one video; a title; the post text as the description; who can see it;
 * and the two answers the YouTube panel requires of the customer, never defaulted — made for kids (yes or no) and the
 * Community Guidelines / rights confirmation.
 */
export function youtubePlan(text: string, media: string[], target: Record<string, any>) {
  if (media.length !== 1 || !/\.(mp4|mov|m4v|webm)(\?|$)/i.test(media[0])) throw new SocialError("YouTube takes exactly one video per post, without photos");
  const title = String(target.title ?? "").trim();
  if (!title || title.length > 100 || !noAngle(title)) throw new SocialError("YouTube needs a title of 1 to 100 characters, without < or >");
  if (Buffer.byteLength(text) > 5000 || !noAngle(text)) throw new SocialError("A YouTube description is at most 5,000 characters, without < or >");
  const privacy = String(target.privacyStatus ?? "");
  if (privacy !== "public" && privacy !== "unlisted" && privacy !== "private") throw new SocialError("Choose who can see the video: public, unlisted or private.");
  if (typeof target.madeForKids !== "boolean") throw new SocialError(YOUTUBE_KIDS_MISSING);
  if (target.certified !== true) throw new SocialError(YOUTUBE_CERTIFY_MISSING);
  const tags = (Array.isArray(target.tags) ? target.tags.map(String) : String(target.tags ?? "").split(",")).map((t: string) => t.trim()).filter(Boolean);
  if (tags.some((t: string) => t.length > 60 || !noAngle(t))) throw new SocialError("A YouTube tag is at most 60 characters, without < or >.");
  if (tags.length > 30 || tagsLength(tags) > 500) throw new SocialError("Use at most 30 YouTube tags, 500 characters in total.");
  return { url: media[0], title, description: text, privacy: privacy as "public" | "unlisted" | "private", madeForKids: target.madeForKids as boolean, tags };
}

export type YoutubeSend = { store: YoutubeStore; userId: number };
/**
 * One video to the channel: counted against today's allowance, streamed from its address to a file on disk (never held in
 * memory), then sent with the resumable protocol. YouTube has it once this returns; processing is read back afterwards.
 */
export async function youtubePublish(send: YoutubeSend | undefined, text: string, media: string[], target: Record<string, any>): Promise<Plan> {
  const plan = youtubePlan(text, media, target);
  if (!send) throw reconnect();
  const safe = siteUrl(plan.url);
  if (!safe.startsWith("https://")) throw new SocialError("Use a public HTTPS media URL");
  const slot = await youtubeDeps.reserve(send.userId);
  if (!slot.ok) {
    throw new SocialError(slot.reason === "customer_cap"
      ? "You have reached today's limit of YouTube uploads. It resets at midnight Pacific time."
      : "YouTube's daily upload allowance for ConstructHUB is used up. Try again tomorrow (it resets at midnight Pacific time).", 409);
  }
  const dir = await mkdtemp(join(tmpdir(), "chub-yt-"));
  let spent = false;   // from the first byte sent YouTube may have counted the upload: no refund after that
  try {
    const file = join(dir, "video");
    try { await netDeps.mediaFile(safe, file, VIDEO_MAX_BYTES); }
    catch { throw new SocialError("YouTube couldn't read the video; use a public HTTPS file under 250 MB"); }
    spent = true;
    const done = await uploadVideo({ filePath: file, title: plan.title, description: plan.description, tags: plan.tags,
      categoryId: "22", // People & Blogs — YouTube's own default for a new upload (as the YouTube panel sends)
      privacyStatus: plan.privacy, madeForKids: plan.madeForKids }, { store: send.store, http: netDeps.http, now: netDeps.now, retryDelayMs: youtubeDeps.retryDelayMs });
    return { stage: done.uploadStatus === "processed" ? "published" : "yt_processing", container: done.videoId, external: done.videoId, url: youtubeWatchUrl(done.videoId) };
  } catch (e) {
    if (!spent) await youtubeDeps.refund(send.userId, slot.day).catch(() => undefined);
    throw await said(e);
  } finally { await rm(dir, { recursive: true, force: true }).catch(() => undefined); }
}

// ── reading back, stats, comments, deleting (YouTube Data API v3) ───────────────────────────────────────────────

/** One Data API call. 401 asks to reconnect; a used-up quota says so; a missing permission says which. */
async function yt(token: string, path: string, init: { method?: string; json?: unknown } = {}): Promise<any> {
  let r: Response;
  try {
    r = await netDeps.http(`${API}${path}`, { method: init.method ?? (init.json === undefined ? "GET" : "POST"), redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}`, ...(init.json === undefined ? {} : { "Content-Type": "application/json" }) }, ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }) });
  } catch { throw new SocialError("YouTube didn't answer; try again in a moment", 502); }
  if (r.status === 204) return {};
  const d: any = await r.json().catch(() => null);
  if (!r.ok) {
    const reason = String(d?.error?.errors?.[0]?.reason ?? d?.error?.status ?? "");
    if (r.status === 401) throw reconnect();
    if (r.status === 403 && /quota|rateLimit/i.test(reason)) throw new SocialError("YouTube's daily allowance for ConstructHUB is used up; try again tomorrow", 429);
    if (r.status === 403 && /insufficient/i.test(reason)) throw new SocialError("YouTube didn't give ConstructHUB permission for that; do it in YouTube Studio", 403);
    if (r.status === 403 && reason === "commentsDisabled") throw new SocialError("Comments are turned off for this video.", 403);
    if (r.status === 404) throw new SocialError("YouTube no longer lists that", 404);
    throw new SocialError(`YouTube refused the request${/^[A-Za-z]{1,40}$/.test(reason) ? ` (${reason})` : ""}`, r.status >= 500 ? 502 : 400);
  }
  if (!d || typeof d !== "object") throw new SocialError("YouTube sent an unreadable answer", 502);
  return d;
}
const idOk = (id: string) => /^[\w.-]{1,120}$/.test(id);
const count = (v: unknown): number | null => (typeof v === "string" && /^\d+$/.test(v) ? Number(v) : typeof v === "number" && Number.isFinite(v) ? v : null);

/** What became of an uploaded video: processed → published; rejected / failed → why, in the YouTube panel's words. */
export async function youtubeRead(token: string, videoId: string): Promise<Read> {
  const s = (await yt(token, `/videos?part=status&id=${encodeURIComponent(videoId)}`)).items?.[0]?.status;
  const { processingMessage } = await import("../youtube/customer-service");
  const reason = (v: unknown) => (typeof v === "string" && /^[A-Za-z]{1,40}$/.test(v) ? v : null);
  if (!s || s.uploadStatus === "deleted") return { state: "failed", error: "YouTube no longer lists this video. It may have been deleted in YouTube Studio." };
  if (s.uploadStatus === "rejected") return { state: "failed", error: processingMessage("rejected", reason(s.rejectionReason)) };
  if (s.uploadStatus === "failed") return { state: "failed", error: processingMessage("failed", reason(s.failureReason)) };
  if (s.uploadStatus !== "processed") return { state: "submitted" };
  return { state: "published", external: videoId, url: youtubeWatchUrl(videoId) };
}
/** The channel's totals (YouTube hides the subscriber count of channels that chose to). */
export async function youtubeChannelStats(token: string): Promise<{ subscribers: number | null; views: number | null; videos: number | null }> {
  const s = (await yt(token, "/channels?part=statistics&mine=true")).items?.[0]?.statistics ?? {};
  return { subscribers: s.hiddenSubscriberCount ? null : count(s.subscriberCount), views: count(s.viewCount), videos: count(s.videoCount) };
}
export async function youtubeVideoStats(token: string, videoId: string): Promise<{ views: number | null; likes: number | null; comments: number | null } | null> {
  const s = (await yt(token, `/videos?part=statistics&id=${encodeURIComponent(videoId)}`)).items?.[0]?.statistics;
  return s ? { views: count(s.viewCount), likes: count(s.likeCount), comments: count(s.commentCount) } : null;
}
export async function youtubeDelete(token: string, videoId: string): Promise<void> {
  if (!idOk(videoId)) throw new SocialError("That isn't a YouTube video", 400);
  await yt(token, `/videos?id=${encodeURIComponent(videoId)}`, { method: "DELETE" });
}

export type YoutubeComment = { id: string; text: string; author: string; authorChannel: string; at: string | null; likes: number | null; replies: YoutubeComment[] };
const comment = (c: any, replies: any[] = []): YoutubeComment => ({ id: String(c?.id ?? ""), text: String(c?.snippet?.textOriginal ?? c?.snippet?.textDisplay ?? ""), author: String(c?.snippet?.authorDisplayName ?? "YouTube viewer"),
  authorChannel: String(c?.snippet?.authorChannelId?.value ?? ""), at: typeof c?.snippet?.publishedAt === "string" ? c.snippet.publishedAt : null, likes: count(c?.snippet?.likeCount), replies: replies.map((r) => comment(r)) });
/** One page of a video's comment threads, newest first, each with the replies YouTube sends along. */
export async function youtubeComments(token: string, videoId: string, page?: string): Promise<{ comments: YoutubeComment[]; next: string | null }> {
  const d = await yt(token, `/commentThreads?part=snippet%2Creplies&videoId=${encodeURIComponent(videoId)}&maxResults=25&order=time&textFormat=plainText${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
  return { comments: (Array.isArray(d.items) ? d.items : []).map((t: any) => comment(t?.snippet?.topLevelComment, Array.isArray(t?.replies?.comments) ? t.replies.comments : [])),
    next: typeof d.nextPageToken === "string" && d.nextPageToken ? d.nextPageToken : null };
}
/** The video a comment is on (a reply names its thread's first comment, which names the video). Null when YouTube doesn't know it. */
export async function youtubeCommentVideo(token: string, commentId: string): Promise<string | null> {
  if (!idOk(commentId)) return null;
  const s = (await yt(token, `/comments?part=snippet&id=${encodeURIComponent(commentId)}`)).items?.[0]?.snippet;
  if (typeof s?.videoId === "string") return s.videoId;
  return typeof s?.parentId === "string" && s.parentId !== commentId ? youtubeCommentVideo(token, s.parentId) : null;
}
/** A comment on the video itself, as the channel. */
export async function youtubeComment(token: string, channelId: string, videoId: string, text: string): Promise<string> {
  const d = await yt(token, "/commentThreads?part=snippet", { json: { snippet: { channelId, videoId, topLevelComment: { snippet: { textOriginal: text } } } } });
  return String(d.snippet?.topLevelComment?.id ?? d.id ?? "");
}
/** A reply in a comment's thread (YouTube threads are one level: a reply to a reply joins the same thread). */
export async function youtubeReply(token: string, commentId: string, text: string): Promise<string> {
  const d = await yt(token, "/comments?part=snippet", { json: { snippet: { parentId: commentId.split(".")[0], textOriginal: text } } });
  return String(d.id ?? "");
}
export async function youtubeDeleteComment(token: string, commentId: string): Promise<void> {
  if (!idOk(commentId)) throw new SocialError("Invalid comment", 400);
  await yt(token, `/comments?id=${encodeURIComponent(commentId)}`, { method: "DELETE" });
}
