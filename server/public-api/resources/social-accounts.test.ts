/**
 * GET /api/v1/social-accounts against the local development database, over real HTTP routing with the registry's
 * auth replaced by a shim (as read-resources.test.ts does): what leaves is a whitelist — never a token or the stored
 * key — tenants never see each other's accounts, and a business gets the destinations mapped to it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { randomUUID } from "node:crypto";
import { pool } from "../../db";
import { ensureGbpSchema } from "../../gbp/schema";
import { ensureSocialSchema } from "../../social/schema";
import { ensureAgencySchema } from "../../agency/schema";
import { socialAccountItem, socialAccountsResource } from "./social-accounts";
import { READ_RESOURCES } from "./index";

describe("the item is a whitelist", () => {
  it("keeps ids, names and targets and drops everything else", () => {
    const item = socialAccountItem({ id: "acc1", platform: "facebook", name: "Flour & Salt", accessToken: "EAAB-secret", token_enc: "x", picture: "https://p/1",
      pages: [{ id: "pg1", name: "Flour & Salt", access_token: "page-secret" }, { nope: true }], boards: "broken" },
      7, [{ accountId: "acc1", platform: "facebook", pageId: "pg1", privacy: "private", secret: "s" }, { accountId: "other", platform: "x" }]);
    expect(item).toEqual({ accountId: "acc1", platform: "facebook", name: "Flour & Salt", locationId: 7, pages: [{ id: "pg1", name: "Flour & Salt" }], boards: [],
      mappedDestinations: [{ accountId: "acc1", platform: "facebook", pageId: "pg1" }] });
    expect(JSON.stringify(item)).not.toMatch(/secret|token/i);
  });
  it("is registered as a read resource with its OpenAPI path", () => {
    expect(READ_RESOURCES.map((r) => r.name)).toContain("social-accounts");
    expect(Object.keys(socialAccountsResource.openapi.paths)).toEqual(["/social-accounts"]);
    expect((socialAccountsResource.openapi.components!.schemas as any).SocialAccount.properties.mappedDestinations).toBeTruthy();
  });
});

describe.skipIf(!process.env.DATABASE_URL)("GET /api/v1/social-accounts (development database)", () => {
  const TAG = "SOCACC-" + randomUUID().slice(0, 8);
  let server: Server, base: string, A = 0, B = 0, locA = 0, locA2 = 0, locB = 0;
  const api = async (path: string, user?: number, scopes = "read") => {
    const r = await fetch(base + path, { headers: user ? { "x-test-user": String(user), "x-test-scopes": scopes } : {} });
    return { status: r.status, body: await r.json() as any };
  };
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL!);
    if (!["localhost", "127.0.0.1"].includes(url.hostname) || !/^\/constructhub_dev(?:_[a-z0-9]+)?$/.test(url.pathname)) throw new Error("local development database required");
    await ensureGbpSchema(); await ensureSocialSchema(); await ensureAgencySchema();
    const { rows: users } = await pool.query("INSERT INTO users(email) VALUES($1),($2) RETURNING id", [`${TAG}-a@example.invalid`, `${TAG}-b@example.invalid`]);
    [A, B] = users.map((u) => u.id);
    const loc = async (user: number, name: string) => (await pool.query("INSERT INTO business_locations(user_id,business_name) VALUES($1,$2) RETURNING id", [user, name])).rows[0].id as number;
    locA = await loc(A, `${TAG} A`); locA2 = await loc(A, `${TAG} A two`); locB = await loc(B, `${TAG} B`);
    const connect = (user: number, business: number | null, accounts: unknown[]) =>
      pool.query("INSERT INTO social_connections(user_id,key_enc,accounts,business_id) VALUES($1,'not-a-real-key',$2,$3)", [user, JSON.stringify(accounts), business]);
    await connect(A, locA, [
      { id: "fb_a", platform: "facebook", name: "A on Facebook", accessToken: "EAAB-never-shown", pages: [{ id: "pg_1", name: "A Page", access_token: "page-never-shown" }] },
      { id: "x_a", platform: "x", name: "@a" },
    ]);
    await connect(A, null, [{ id: "li_all", platform: "linkedin", name: "A everywhere" }]);
    await connect(B, locB, [{ id: "fb_b", platform: "facebook", name: "B on Facebook" }]);
    await pool.query("INSERT INTO social_business_config(user_id,business_id,destinations) VALUES($1,$2,$3)", [A, locA, JSON.stringify([{ accountId: "fb_a", platform: "facebook", pageId: "pg_1", privacy: "private" }])]);
    const app = express();
    app.use((req, _res, next) => {
      const user = Number(req.headers["x-test-user"]);
      if (user) (req as any).apiKey = { id: `key_${TAG}_${user}`, userId: user, scopes: String(req.headers["x-test-scopes"] ?? "").split(",").filter(Boolean) };
      next();
    });
    app.use("/api/v1/social-accounts", socialAccountsResource.router);
    await new Promise<void>((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    base = `http://127.0.0.1:${(server.address() as any).port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server?.close(r));
    if (A) await pool.query("DELETE FROM users WHERE id=ANY($1::int[])", [[A, B]]);
  });

  it("lists every connected account of the caller, without tokens", async () => {
    const all = await api("/api/v1/social-accounts", A);
    expect(all.status).toBe(200);
    expect(all.body.data.map((a: any) => [a.accountId, a.locationId]).sort()).toEqual([["fb_a", locA], ["li_all", null], ["x_a", locA]]);
    expect(all.body.pagination).toMatchObject({ total: 3, hasMore: false });
    expect(JSON.stringify(all.body)).not.toMatch(/never-shown|not-a-real-key|access_?token/i);
    expect((await api("/api/v1/social-accounts?platform=x", A)).body.data.map((a: any) => a.accountId)).toEqual(["x_a"]);
    expect((await api("/api/v1/social-accounts?limit=1&offset=1", A)).body.pagination).toMatchObject({ total: 3, limit: 1, offset: 1, hasMore: true });
  });
  it("gives a business its accounts and the destinations mapped to it", async () => {
    const forA = await api(`/api/v1/social-accounts?locationId=${locA}`, A);
    expect(forA.body.data.map((a: any) => a.accountId).sort()).toEqual(["fb_a", "x_a"]);
    const fb = forA.body.data.find((a: any) => a.accountId === "fb_a");
    expect(fb).toMatchObject({ platform: "facebook", name: "A on Facebook", locationId: locA, pages: [{ id: "pg_1", name: "A Page" }] });
    expect(fb.mappedDestinations).toEqual([{ accountId: "fb_a", platform: "facebook", pageId: "pg_1" }]);
    expect(forA.body.data.find((a: any) => a.accountId === "x_a").mappedDestinations).toEqual([]);   // connected, not mapped yet
    // A business without its own connection posts through the account-wide one.
    expect((await api(`/api/v1/social-accounts?locationId=${locA2}`, A)).body.data.map((a: any) => [a.accountId, a.locationId])).toEqual([["li_all", locA2]]);
  });
  it("never shows another tenant's accounts or locations", async () => {
    expect((await api("/api/v1/social-accounts", B)).body.data.map((a: any) => a.accountId)).toEqual(["fb_b"]);
    expect((await api(`/api/v1/social-accounts?locationId=${locA}`, B)).status).toBe(404);
  });
  it("needs a key with the read scope, and answers errors in the API's shape", async () => {
    expect((await api("/api/v1/social-accounts")).status).toBe(401);
    const noRead = await api("/api/v1/social-accounts", A, "write");
    expect(noRead.status).toBe(403);
    expect(noRead.body.error.code).toBe("insufficient_scope");
    expect((await api("/api/v1/social-accounts?locationId=abc", A)).status).toBe(400);
    expect((await api("/api/v1/social-accounts/nope", A)).status).toBe(404);
  });
});
