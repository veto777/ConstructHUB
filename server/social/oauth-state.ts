/**
 * Cross-host OAuth state for ConstructHUB Social (docs/social-product/README.md → "Connecting accounts").
 *
 * Every network's redirect URI is registered on the PRIMARY host (server/social/native-nets.ts netRedirect), and a
 * sign-in session belongs to one host (server/auth.ts: the cookie has no domain). A connect started on
 * social.<domain> therefore comes back to <domain>/api/social/…/callback with no session. On the main site the
 * pending sign-in stays in the session, exactly as before. On the social host it is handed off to a database row:
 *
 *   start     the service keeps the pending sign-in in the session as always; handOffOAuthState() then MOVES it
 *             (nothing is left in the session) into social_oauth_states, keyed by the sign-in's own random `state`,
 *             and sets a browser cookie on the parent domain that the primary host will see.
 *   callback  claimOAuthState() deletes the row and returns it in one statement (DELETE … RETURNING), so a state
 *             works once whatever happens next. The callback then runs as the user who started the sign-in, and
 *             the browser is sent back to the social host the row names.
 *
 * What keeps it safe:
 *   - `state` is the network sign-in's own value (32 random bytes); anything shorter than 128 bits is refused.
 *   - single use: the row is deleted by the statement that reads it. It expires after OAUTH_STATE_TTL_MINUTES.
 *   - bound to the user: the row carries the user id of the signed-in user who started it; the service checks the
 *     pending sign-in's user id against it again (oauthStateMatches).
 *   - bound to the browser: the callback must carry the cookie set at the start (only its SHA-256 is stored). A
 *     session-less callback would otherwise let someone start a connect, hand the network's sign-in link to another
 *     person, and have that person's account land in the starter's workspace. Without the cookie the row is used up
 *     and nothing is connected.
 *   - the return host is written from the allowlist at the start and checked against it again at the callback; it
 *     is never read from the request, so the redirect cannot be pointed anywhere else.
 *   - the pending sign-in (PKCE verifier, Mastodon app keys, the Bluesky DPoP key) is encrypted at rest with the
 *     account's key (./client encryptKey).
 *   - only requests on the social host create a row; a callback whose `state` has no row falls through to the
 *     session path unchanged.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { pool } from "../db";
import { isSocialHost, normalizeHost, requestHost, siteDomainOf } from "../site-context";
import { decryptKey, encryptKey } from "./client";

/** The pending sign-ins the service keeps in the session, by kind. */
export const OAUTH_STATE_FIELDS = {
  native: "socialNativeOAuth",
  bluesky: "socialBlueskyOAuth",
  mastodon: "socialMastodonOAuth",
} as const;
export type OAuthStateKind = keyof typeof OAUTH_STATE_FIELDS;

export const OAUTH_STATE_TTL_MINUTES = 15;
/** 128 bits as base64url is 22 characters; every state we mint is 32 bytes (43 characters). */
export const OAUTH_STATE_MIN_LENGTH = 22;
const OAUTH_STATE_MAX_LENGTH = 512;
const COOKIE_PREFIX = "chs_oauth_";

export const SOCIAL_OAUTH_STATE_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS social_oauth_states (
     state text PRIMARY KEY,
     user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     kind text NOT NULL,
     return_host text NOT NULL,
     browser_hash text NOT NULL,
     payload_enc text NOT NULL,
     created_at timestamptz NOT NULL DEFAULT now(),
     expires_at timestamptz NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS social_oauth_states_expiry ON social_oauth_states(expires_at)`,
];

export async function ensureSocialOAuthStateSchema() {
  for (const ddl of SOCIAL_OAUTH_STATE_DDL) await pool.query(ddl);
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
/** The cookie that ties one sign-in to the browser that started it: named after the state's hash, never the state. */
export const oauthCookieName = (state: string) => `${COOKIE_PREFIX}${sha256(state).slice(0, 24)}`;

/** A state we are willing to key a row by: a string of at least 128 bits of URL-safe characters. */
export function usableOAuthState(state: unknown): state is string {
  return typeof state === "string" && state.length >= OAUTH_STATE_MIN_LENGTH && state.length <= OAUTH_STATE_MAX_LENGTH && /^[\w.~-]+$/.test(state);
}

function readCookie(req: any, name: string): string | null {
  const header = String(req?.headers?.cookie || "");
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

const cookieOptions = (host: string) => ({
  // The parent domain, so the primary host (where the networks send the browser back) receives it.
  domain: siteDomainOf(host),
  path: "/api/social",
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
});

/**
 * After a connect was started: on the social host, move the pending sign-in out of the session into its row and set
 * the browser cookie. Anywhere else, nothing happens and the session keeps it. Returns whether it was handed off.
 */
export async function handOffOAuthState(req: any, res: any, kind: OAuthStateKind): Promise<boolean> {
  const host = requestHost(req);
  if (!isSocialHost(host)) return false;
  const field = OAUTH_STATE_FIELDS[kind];
  const pending = req.session?.[field];
  if (!pending) return false;
  delete req.session[field];
  const userId = req.user?.id;
  // The row is written for the signed-in user who started it, and only for a sign-in the service made for them.
  if (!Number.isSafeInteger(userId) || pending.userId !== userId || !usableOAuthState(pending.state)) {
    throw new Error("Could not start the sign-in. Try again.");
  }
  const nonce = randomBytes(32).toString("base64url");
  await pool.query("DELETE FROM social_oauth_states WHERE expires_at < now()");
  await pool.query(
    `INSERT INTO social_oauth_states(state,user_id,kind,return_host,browser_hash,payload_enc,expires_at)
     VALUES($1,$2,$3,$4,$5,$6, now() + make_interval(mins => $7))`,
    [pending.state, userId, kind, host, sha256(nonce), encryptKey(JSON.stringify(pending), userId), OAUTH_STATE_TTL_MINUTES]);
  res.cookie(oauthCookieName(pending.state), nonce, { ...cookieOptions(host), maxAge: OAUTH_STATE_TTL_MINUTES * 60_000 });
  return true;
}

export type ClaimedOAuthState =
  /** No row for this state: the sign-in was started on the main site (or is unknown) — the session path decides. */
  | null
  /** The row was used up but may not be honoured (wrong browser, unknown host, unreadable): nothing is connected. */
  | { ok: false; origin: string | null }
  /** Ours: run the callback as `userId` with `pending`, then send the browser to `origin`. */
  | { ok: true; userId: number; pending: any; origin: string };

/**
 * At a network's callback: take the row for this `state`, once. The DELETE both reads and removes it, so a second
 * request with the same state finds nothing.
 */
export async function claimOAuthState(req: any, res: any, kind: OAuthStateKind): Promise<ClaimedOAuthState> {
  const state = req.query?.state;
  if (!usableOAuthState(state)) return null;
  const { rows: [row] } = await pool.query(
    "DELETE FROM social_oauth_states WHERE state=$1 AND kind=$2 AND expires_at > now() RETURNING user_id, return_host, browser_hash, payload_enc",
    [state, kind]);
  if (!row) return null;
  // The stored host is checked again: only one of our own social hosts is ever redirected to.
  const returnHost = normalizeHost(row.return_host);
  const origin = returnHost === String(row.return_host) && isSocialHost(returnHost) ? `https://${returnHost}` : null;
  const cookie = oauthCookieName(state);
  const nonce = readCookie(req, cookie);
  if (origin) res.clearCookie(cookie, cookieOptions(returnHost));
  if (!origin || !nonce) return { ok: false, origin };
  const a = Buffer.from(sha256(nonce)), b = Buffer.from(String(row.browser_hash));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, origin };
  try {
    const userId = Number(row.user_id);
    const pending = JSON.parse(decryptKey(String(row.payload_enc), userId));
    if (!pending || pending.userId !== userId || pending.state !== state) return { ok: false, origin };
    return { ok: true, userId, pending, origin };
  } catch {
    return { ok: false, origin };
  }
}

/**
 * The request the service's callback reads: the real one, except that its session is a throwaway object holding
 * only this pending sign-in. The primary host's own session (possibly another account's) is never read or written.
 */
export function requestWithPending(req: any, kind: OAuthStateKind, pending: unknown): any {
  return Object.create(req, { session: { value: { [OAUTH_STATE_FIELDS[kind]]: pending }, writable: true, configurable: true } });
}
