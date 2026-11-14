/**
 * The connected-accounts cap (./account-cap.ts) counts BOTH providers — ConstructHUB Direct rows
 * (social_native_accounts) and the accounts of every Outstand connection (social_connections.accounts) — and
 * Outstand's own connect paths enforce it: the finalize pre-check counts only genuinely new pages, and a refresh
 * that lands over the plan's number lets the fresh accounts go again (at Outstand too) and refuses. The database
 * and Outstand are doubles (the plans.test.ts way).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

process.env.SOCIAL_ENCRYPTION_KEY ??= "aa".repeat(32);

const mocks = vi.hoisted(() => ({
  row: undefined as any, // the users row getEntitlements reads
  native: 0, // social_native_accounts rows of the account
  nativeTable: true,
  replacing: 0, // native rows a reconnect would overwrite
  deleted: 0, // rowCount the native trim DELETE reports
  connections: [] as any[], // social_connections rows
  outstandNow: [] as any[], // accounts as Outstand lists them now
  updates: [] as { values: any[] }[],
  nativeDeletes: [] as { values: any[] }[],
}));
vi.mock("../db", () => ({
  pool: {
    query: vi.fn(async (text: string, values: any[] = []) => {
      if (/FROM users u/.test(text)) return { rows: mocks.row ? [mocks.row] : [] };
      if (/to_regclass\('social_native_accounts'\)/.test(text)) return { rows: [{ t: mocks.nativeTable ? "social_native_accounts" : null }] };
      // Before the count below: the trim's DELETE nests the count's shape ("…WHERE tenant LIKE…") inside it.
      if (/^DELETE FROM social_native_accounts/.test(text)) { mocks.nativeDeletes.push({ values }); return { rowCount: mocks.deleted, rows: [] }; }
      if (/FROM social_native_accounts WHERE tenant LIKE/.test(text)) return { rows: [{ n: mocks.native }] };
      if (/FROM social_native_accounts WHERE tenant=\$1 AND external_id = ANY/.test(text)) return { rows: [{ n: mocks.replacing }] };
      if (/^UPDATE social_connections SET accounts/.test(text)) {
        mocks.updates.push({ values });
        const row = mocks.connections.find((c) => c.user_id === values[0] && (c.business_id ?? null) === (values[1] ?? null));
        if (row) row.accounts = JSON.parse(values[2]);
        return { rows: [] };
      }
      if (/FROM social_connections WHERE user_id=\$1/.test(text)) return { rows: mocks.connections };
      return { rows: [] };
    }),
    connect: vi.fn(async () => ({
      query: vi.fn(async (text: string) => ({ rows: /pg_try_advisory_lock/.test(text) ? [{ locked: true }] : [] })),
      release: vi.fn(),
    })),
  },
  db: {},
}));
vi.mock("../email", () => ({ sendWithFallback: vi.fn(async () => ({})) }));
vi.mock("../billing/client", () => ({ stripe: {}, stripeConfigured: () => false, stripeTimeoutMs: () => 1000, PaymentsNotConfiguredError: class extends Error {} }));
vi.mock("../dashboard/cache", () => ({ forgetDashboard: vi.fn() }));
vi.mock("../platform-access-cache", () => ({ forgetPlatformAccess: vi.fn() }));
import { encryptKey, SocialError } from "./client";
import { OUTSTAND_MARK, outstandDeps } from "./outstand";
import { assertAccountRoom, connectedAccountCount, trimOverCap } from "./account-cap";
import { outstandRefresh } from "./service";
import { socialAccess } from "./billing";

const account = (extra: Record<string, unknown> = {}) =>
  ({ email: "owner@example.invalid", plan: null, status: null, stripe_subscription_id: null, current_period_end: null, alacarte_items: [], ...extra });
const social = (plan: string, status = "active") => ({ social_subscription: { plan, status } });
/** A social_connections row, provider picked by the stored secret (as ./schedule.ts connectionProvider reads it). */
const connRow = (key: string, businessId: number | null, accounts: any[], updatedAt = "2026-11-14T10:00:00Z") =>
  ({ user_id: 7, key_enc: encryptKey(key, 7), business_id: businessId, accounts, updated_at: updatedAt });
const outstandAccount = (id: string, network = "instagram") => ({ id, network, username: id });

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const outstandCalls: { method: string; url: string }[] = [];

beforeEach(() => {
  mocks.row = account(social("starter")); // cap 25
  mocks.native = 0;
  mocks.nativeTable = true;
  mocks.replacing = 0;
  mocks.deleted = 0;
  mocks.connections = [];
  mocks.outstandNow = [];
  mocks.updates = [];
  mocks.nativeDeletes = [];
  outstandCalls.length = 0;
  outstandDeps.env = () => ({ OUTSTAND_API_KEY: "sk_live_fixture123" }) as any;
  outstandDeps.http = (async (url: any, init: any) => {
    outstandCalls.push({ method: init?.method ?? "GET", url: String(url) });
    if (new URL(String(url)).pathname === "/v1/social-accounts" && (init?.method ?? "GET") === "GET") return ok({ data: mocks.outstandNow });
    return ok({ success: true });
  }) as any;
});
afterEach(() => { outstandDeps.http = fetch; outstandDeps.env = () => process.env; });

describe("the combined count", () => {
  it("counts native rows and Outstand accounts together, and never a native or legacy connection's stored list", async () => {
    mocks.native = 20;
    mocks.connections = [
      connRow(`${OUTSTAND_MARK}chu7b1`, 1, [{ id: "o1" }, { id: "o2" }, { id: "o3" }, { id: "o4" }]),
      // A native connection's stored list is the same accounts the 20 native rows already count: not again.
      connRow("native:chu7b2", 2, [{ id: "n1" }, { id: "n2" }, { id: "n3" }]),
      connRow("legacy-third-party-key", 3, [{ id: "l1" }]),
    ];
    expect(await connectedAccountCount(7)).toBe(24);
  });

  it("is what the billing usage reports", async () => {
    mocks.native = 20;
    mocks.connections = [connRow(`${OUTSTAND_MARK}chu7b1`, 1, [{ id: "o1" }, { id: "o2" }, { id: "o3" }, { id: "o4" }])];
    const access = await socialAccess(7);
    expect(access.accounts).toEqual({ used: 24, limit: 25 });
  });
});

describe("enforcement with a mix of both providers at the cap", () => {
  beforeEach(() => {
    mocks.native = 20;
    mocks.connections = [connRow(`${OUTSTAND_MARK}chu7b1`, 1, [{ id: "o1" }, { id: "o2" }, { id: "o3" }, { id: "o4" }, { id: "o5" }])];
  });

  it("the native connect pre-check refuses one more, while a bare reconnect start stays allowed", async () => {
    const refused = await assertAccountRoom(7, 1).catch((e) => e);
    expect(refused).toBeInstanceOf(SocialError);
    expect(refused.status).toBe(403);
    expect(refused.message).toBe("Your Starter plan covers 25 connected social accounts and 25 are connected. Remove an account you no longer use, or move to Pro (up to 100 accounts).");
    await expect(assertAccountRoom(7, 0)).resolves.toBeUndefined();
  });

  it("the Outstand finalize pre-check counts only genuinely new pages against the cap", async () => {
    // Every ticked page already held: a reconnect, always fits.
    await expect(assertAccountRoom(7, 3, { heldIds: ["o1", "o2", "o3"] })).resolves.toBeUndefined();
    // One of the three is new: over the combined cap, refused before anything connects.
    await expect(assertAccountRoom(7, 3, { heldIds: ["o1", "o2"] })).rejects.toBeInstanceOf(SocialError);
    mocks.native = 19; // 24 used: exactly one more fits
    await expect(assertAccountRoom(7, 3, { heldIds: ["o1", "o2"] })).resolves.toBeUndefined();
  });
});

describe("outstandRefresh settles the cap", () => {
  beforeEach(() => {
    mocks.connections = [connRow(`${OUTSTAND_MARK}chu7b0`, null, [{ id: "old", platform: "instagram", name: "old" }])];
  });

  it("under the cap it just stores the refreshed list", async () => {
    mocks.native = 20;
    mocks.outstandNow = [outstandAccount("old"), outstandAccount("new1"), outstandAccount("new2")];
    const out = await outstandRefresh(7, null);
    expect(out.accounts.map((a) => a.id)).toEqual(["old", "new1", "new2"]);
    expect(mocks.connections[0].accounts.map((a: any) => a.id)).toEqual(["old", "new1", "new2"]);
    expect(outstandCalls.filter((c) => c.method === "DELETE")).toEqual([]);
  });

  it("over the cap the sign-in's fresh accounts are let go at Outstand, and the refresh refuses", async () => {
    mocks.native = 24;
    mocks.outstandNow = [outstandAccount("old"), outstandAccount("new1"), outstandAccount("new2")];
    const refused = await outstandRefresh(7, null).catch((e) => e);
    expect(refused).toBeInstanceOf(SocialError);
    expect(refused.status).toBe(403);
    expect(refused.message).toBe("Your Starter plan covers 25 connected social accounts and 25 are connected. Remove an account you no longer use, or move to Pro (up to 100 accounts).");
    // Both fresh accounts were let go at Outstand (the next refresh would bring them back otherwise)…
    expect(outstandCalls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([
      "https://api.outstand.so/v1/social-accounts/new1",
      "https://api.outstand.so/v1/social-accounts/new2",
    ]);
    // …and the stored list and the count are back to what fits.
    expect(mocks.connections[0].accounts.map((a: any) => a.id)).toEqual(["old"]);
    expect(await connectedAccountCount(7)).toBe(25);
  });
});

describe("trimOverCap", () => {
  it("trims native rows first when they cover the excess", async () => {
    mocks.native = 24;
    mocks.deleted = 2;
    mocks.connections = [connRow(`${OUTSTAND_MARK}chu7b1`, 1, [{ id: "o1" }, { id: "o2" }, { id: "o3" }])];
    expect(await trimOverCap(7)).toBe(2);
    expect(mocks.nativeDeletes).toHaveLength(1);
    expect(outstandCalls.filter((c) => c.method === "DELETE")).toEqual([]);
  });

  it("lets Outstand accounts go at Outstand — most recently refreshed connection first — when native rows do not cover the excess", async () => {
    mocks.native = 20; // 26 used of 25: one over, no native row goes (already gone, say)
    mocks.connections = [
      connRow(`${OUTSTAND_MARK}chu7b1`, 1, [{ id: "a1" }, { id: "a2" }, { id: "a3" }], "2026-11-13T10:00:00Z"),
      connRow(`${OUTSTAND_MARK}chu7b2`, 2, [{ id: "b1" }, { id: "b2" }, { id: "b3" }], "2026-11-14T10:00:00Z"),
    ];
    expect(await trimOverCap(7)).toBe(1);
    expect(mocks.nativeDeletes).toHaveLength(1);
    expect(outstandCalls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual(["https://api.outstand.so/v1/social-accounts/b3"]);
    expect(mocks.connections[1].accounts.map((a: any) => a.id)).toEqual(["b1", "b2"]);
    expect(mocks.connections[0].accounts).toHaveLength(3);
  });

  it("still drops the account from the stored list when Outstand itself refuses the removal", async () => {
    mocks.native = 20;
    mocks.connections = [connRow(`${OUTSTAND_MARK}chu7b1`, 1, [{ id: "a1" }, { id: "a2" }, { id: "a3" }, { id: "a4" }, { id: "a5" }, { id: "a6" }])];
    outstandDeps.http = (async () => { throw new Error("outstand down"); }) as any;
    expect(await trimOverCap(7)).toBe(1);
    expect(mocks.connections[0].accounts.map((a: any) => a.id)).toEqual(["a1", "a2", "a3", "a4", "a5"]);
  });
});
