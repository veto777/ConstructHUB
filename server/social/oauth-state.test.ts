/**
 * The cross-host OAuth state (./oauth-state.ts): a connect started on ConstructHUB Social's host finishes on the
 * primary host with no session. The row is unguessable, works once, expires, belongs to the user who started it,
 * is tied to the browser that started it, and only ever sends the browser back to one of our own social hosts.
 * The database is an in-memory double of the one table.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ rows: [] as any[], now: Date.parse("2026-11-14T12:00:00Z") }));
vi.mock("../db", () => ({
  pool: {
    query: vi.fn(async (text: string, values: any[] = []) => {
      if (/^DELETE FROM social_oauth_states WHERE expires_at < now\(\)/.test(text)) {
        db.rows = db.rows.filter((r) => r.expires_at >= db.now);
        return { rows: [] };
      }
      if (/^\s*INSERT INTO social_oauth_states/.test(text)) {
        const [state, user_id, kind, return_host, browser_hash, payload_enc, minutes] = values;
        if (db.rows.some((r) => r.state === state)) throw new Error("duplicate key");
        db.rows.push({ state, user_id, kind, return_host, browser_hash, payload_enc, expires_at: db.now + minutes * 60_000 });
        return { rows: [] };
      }
      if (/^DELETE FROM social_oauth_states WHERE state=\$1 AND kind=\$2 AND expires_at > now\(\) RETURNING/.test(text)) {
        const i = db.rows.findIndex((r) => r.state === values[0] && r.kind === values[1] && r.expires_at > db.now);
        return { rows: i < 0 ? [] : db.rows.splice(i, 1) };
      }
      throw new Error(`unexpected query: ${text}`);
    }),
  },
}));

process.env.SOCIAL_ENCRYPTION_KEY = "ab".repeat(32);
import {
  claimOAuthState, handOffOAuthState, requestWithPending, usableOAuthState, oauthCookieName,
  OAUTH_STATE_TTL_MINUTES, OAUTH_STATE_MIN_LENGTH, SOCIAL_OAUTH_STATE_DDL,
} from "./oauth-state";
import { newOAuthState, oauthStateMatches } from "./native";
import { PRIMARY_DOMAIN, SOCIAL_HOST } from "../site-context";

type Cookie = { name: string; value: string; options: any };
const response = () => {
  const set: Cookie[] = [], cleared: Cookie[] = [];
  return { set, cleared, cookie: (name: string, value: string, options: any) => { set.push({ name, value, options }); }, clearCookie: (name: string, options: any) => { cleared.push({ name, value: "", options }); } };
};
const startReq = (host: string, userId: number, pending: any) => ({ headers: { host }, user: { id: userId }, session: { socialNativeOAuth: pending } as Record<string, any> });
const callbackReq = (state: unknown, cookie?: Cookie, host = PRIMARY_DOMAIN) => ({ headers: { host, ...(cookie ? { cookie: `other=1; ${cookie.name}=${cookie.value}` } : {}) }, query: { state, code: "abc" }, session: {} });

/** Start a connect on the social host as `userId`; returns the pending sign-in and the cookie the browser got. */
async function start(userId = 42, network = "x") {
  const pending = newOAuthState(userId, 7, network);
  const req = startReq(SOCIAL_HOST, userId, pending), res = response();
  expect(await handOffOAuthState(req, res, "native")).toBe(true);
  return { pending, req, cookie: res.set[0] };
}

beforeEach(() => { db.rows = []; db.now = Date.parse("2026-11-14T12:00:00Z"); });

describe("starting a connect", () => {
  it("on the social host moves the pending sign-in out of the session into a row, encrypted, with a browser cookie", async () => {
    const { pending, req, cookie } = await start();
    expect(req.session.socialNativeOAuth).toBeUndefined();
    expect(db.rows).toHaveLength(1);
    const row = db.rows[0];
    expect(row).toMatchObject({ state: pending.state, user_id: 42, kind: "native", return_host: SOCIAL_HOST });
    expect(row.expires_at - db.now).toBe(OAUTH_STATE_TTL_MINUTES * 60_000);
    expect(OAUTH_STATE_TTL_MINUTES).toBe(15);
    // Nothing readable at rest: not the state's secrets, not the cookie's value.
    expect(row.payload_enc).not.toContain(pending.state);
    expect(row.payload_enc).not.toContain(pending.codeVerifier!);
    expect(row.browser_hash).not.toBe(cookie.value);
    expect(row.browser_hash).toMatch(/^[a-f0-9]{64}$/);
    // The cookie reaches the primary host (parent domain), is not readable by scripts, and does not carry the state.
    expect(cookie.name).toBe(oauthCookieName(pending.state));
    expect(cookie.name).not.toContain(pending.state);
    expect(cookie.options).toMatchObject({ domain: PRIMARY_DOMAIN, httpOnly: true, sameSite: "lax", path: "/api/social" });
    expect(Buffer.from(cookie.value, "base64url")).toHaveLength(32);
  });

  it("on the main site leaves the session path exactly as it was: no row, no cookie", async () => {
    const pending = newOAuthState(42, 7, "x");
    for (const host of [PRIMARY_DOMAIN, `portal.${PRIMARY_DOMAIN}`, "evil.example.com", `social.${PRIMARY_DOMAIN}.evil.example`]) {
      const req = startReq(host, 42, pending), res = response();
      expect(await handOffOAuthState(req, res, "native")).toBe(false);
      expect(req.session.socialNativeOAuth).toBe(pending);
      expect(res.set).toEqual([]);
    }
    expect(db.rows).toEqual([]);
  });

  it("refuses a state under 128 bits, and a sign-in that is not the signed-in user's", async () => {
    expect(OAUTH_STATE_MIN_LENGTH).toBe(22);
    expect(Buffer.from(newOAuthState(1, null, "x").state, "base64url").length * 8).toBeGreaterThanOrEqual(128);
    expect(usableOAuthState("short")).toBe(false);
    expect(usableOAuthState("a".repeat(21))).toBe(false);
    expect(usableOAuthState("a".repeat(22))).toBe(true);
    expect(usableOAuthState(`${"a".repeat(22)} b`)).toBe(false);
    expect(usableOAuthState(["a".repeat(30)])).toBe(false);
    expect(usableOAuthState("a".repeat(513))).toBe(false);
    const weak = startReq(SOCIAL_HOST, 42, { ...newOAuthState(42, 7, "x"), state: "guessable" });
    await expect(handOffOAuthState(weak, response(), "native")).rejects.toThrow(/Could not start/);
    expect(weak.session.socialNativeOAuth).toBeUndefined();
    const other = startReq(SOCIAL_HOST, 42, newOAuthState(99, 7, "x"));
    await expect(handOffOAuthState(other, response(), "native")).rejects.toThrow(/Could not start/);
    const signedOut = { ...startReq(SOCIAL_HOST, 42, newOAuthState(42, 7, "x")), user: undefined };
    await expect(handOffOAuthState(signedOut, response(), "native")).rejects.toThrow(/Could not start/);
    expect(db.rows).toEqual([]);
  });
});

describe("the callback on the primary host", () => {
  it("finishes for the user who started it, with no session, and returns to the social host", async () => {
    const { pending, cookie } = await start(42, "x");
    const res = response();
    const claimed = await claimOAuthState(callbackReq(pending.state, cookie), res, "native");
    expect(claimed).toMatchObject({ ok: true, userId: 42, origin: `https://${SOCIAL_HOST}` });
    if (!claimed || !claimed.ok) throw new Error("not claimed");
    expect(claimed.pending).toEqual(pending);
    // The service's own check still passes for that user, and for nobody else.
    expect(oauthStateMatches(claimed.pending, claimed.userId, pending.state)).toBe(true);
    expect(oauthStateMatches(claimed.pending, 43, pending.state)).toBe(false);
    expect(res.cleared.map((c) => c.name)).toEqual([cookie.name]);
    expect(db.rows).toEqual([]);
  });

  it("works once: a second callback with the same state finds nothing", async () => {
    const { pending, cookie } = await start();
    expect((await claimOAuthState(callbackReq(pending.state, cookie), response(), "native"))?.ok).toBe(true);
    expect(await claimOAuthState(callbackReq(pending.state, cookie), response(), "native")).toBeNull();
  });

  it("expires after 15 minutes", async () => {
    const { pending, cookie } = await start();
    db.now += OAUTH_STATE_TTL_MINUTES * 60_000 + 1;
    expect(await claimOAuthState(callbackReq(pending.state, cookie), response(), "native")).toBeNull();
    // And an expired row is swept by the next start.
    await start(43);
    expect(db.rows.map((r) => r.user_id)).toEqual([43]);
  });

  it("is tied to the browser that started it: no cookie, or another browser's, connects nothing and uses the row up", async () => {
    const a = await start(42);
    const none = await claimOAuthState(callbackReq(a.pending.state), response(), "native");
    expect(none).toEqual({ ok: false, origin: `https://${SOCIAL_HOST}` });
    expect(db.rows).toEqual([]);
    const b = await start(42), c = await start(77);
    // Another sign-in's cookie value under this state's cookie name.
    const forged = { ...b.cookie, value: c.cookie.value };
    expect(await claimOAuthState(callbackReq(b.pending.state, forged), response(), "native")).toEqual({ ok: false, origin: `https://${SOCIAL_HOST}` });
    // The row for the other sign-in is untouched and still works for its own browser.
    expect((await claimOAuthState(callbackReq(c.pending.state, c.cookie), response(), "native"))).toMatchObject({ ok: true, userId: 77 });
  });

  it("one user's state never finishes as another user, even with the row tampered", async () => {
    const { pending, cookie } = await start(42);
    db.rows[0].user_id = 99; // the row now claims another account: the encrypted sign-in no longer opens for it
    expect(await claimOAuthState(callbackReq(pending.state, cookie), response(), "native")).toEqual({ ok: false, origin: `https://${SOCIAL_HOST}` });
  });

  it("only ever returns to one of our own social hosts (no open redirect)", async () => {
    for (const host of ["evil.example.com", PRIMARY_DOMAIN, `social.${PRIMARY_DOMAIN}.evil.example`, "//evil.example.com", `${SOCIAL_HOST}@evil.example.com`]) {
      const { pending, cookie } = await start(42);
      db.rows[0].return_host = host;
      const res = response();
      expect(await claimOAuthState(callbackReq(pending.state, cookie), res, "native"), host).toEqual({ ok: false, origin: null });
      expect(db.rows).toEqual([]);
    }
  });

  it("belongs to its own kind of sign-in, and an unknown or malformed state falls through to the session path", async () => {
    const { pending, cookie } = await start();
    expect(await claimOAuthState(callbackReq(pending.state, cookie), response(), "mastodon")).toBeNull();
    expect(db.rows).toHaveLength(1);
    expect(await claimOAuthState(callbackReq("z".repeat(43), cookie), response(), "native")).toBeNull();
    expect(await claimOAuthState(callbackReq(undefined), response(), "native")).toBeNull();
    expect(await claimOAuthState(callbackReq("short"), response(), "native")).toBeNull();
    expect(await claimOAuthState(callbackReq({ $ne: "" }), response(), "native")).toBeNull();
    expect(db.rows).toHaveLength(1);
  });

  it("the service reads the pending sign-in from a throwaway session, never the primary host's own", () => {
    const real = { session: { passport: { user: 5 }, socialNativeOAuth: "theirs" }, query: { state: "s" }, headers: { host: PRIMARY_DOMAIN } };
    const pending = newOAuthState(42, 7, "x");
    const req = requestWithPending(real, "native", pending);
    expect(req.session).toEqual({ socialNativeOAuth: pending });
    expect(req.query).toBe(real.query);
    delete req.session.socialNativeOAuth;
    expect(real.session).toEqual({ passport: { user: 5 }, socialNativeOAuth: "theirs" });
  });
});

describe("the table", () => {
  it("is keyed by the state, tied to a user, and has an expiry", () => {
    const ddl = SOCIAL_OAUTH_STATE_DDL.join("\n");
    expect(ddl).toContain("state text PRIMARY KEY");
    expect(ddl).toContain("user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE");
    expect(ddl).toContain("expires_at timestamptz NOT NULL");
    expect(ddl).toContain("CREATE TABLE IF NOT EXISTS");
  });
});
