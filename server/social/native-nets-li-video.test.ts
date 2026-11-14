/** ConstructHUB Direct — a LinkedIn video post is created exactly once (server/social/native.ts status() +
 * native-nets.ts). Once the upload is AVAILABLE the poll claims the posting (li_video → li_posting) BEFORE POSTing
 * /rest/posts; a confirmation lost on the wire, or a crash between the claim and the recorded outcome, leaves the
 * submission uncertain — surfaced honestly, and no later look ever POSTs again. Pure: no database (the pool is faked). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { pool } from "../db";
import { encryptToken } from "../gbp/token-crypto";
import { NativeClient } from "./native";
import { netDeps } from "./native-nets";

vi.mock("../ops/issues", () => ({ recordFailure: vi.fn(async () => {}) }));
const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const created = (id: string) => new Response(null, { status: 201, headers: { "x-restli-id": id } });
const ENV = { SOCIAL_LINKEDIN_CLIENT_ID: "86abcdefgh1234", SOCIAL_LINKEDIN_CLIENT_SECRET: "li-secret-0123456789" } as any;
const realHttp = netDeps.http;
afterEach(() => { netDeps.http = realHttp; netDeps.env = () => process.env; vi.restoreAllMocks(); vi.unstubAllEnvs(); });
type Call = { url: URL; body: any; raw: string };
function fake(answer: (c: Call) => unknown) {
  const calls: Call[] = [];
  netDeps.env = () => ENV;
  netDeps.http = (async (u: any, init: any) => {
    const url = new URL(String(u));
    const raw = init?.body;
    const c = { url, body: typeof raw === "string" ? JSON.parse(raw) : undefined, raw: String(u) };
    calls.push(c);
    const r = answer(c);
    return r instanceof Response ? r : ok(r);
  }) as any;
  return calls;
}
const CONTAINER = JSON.stringify({ video: "urn:li:video:V1", author: "urn:li:organization:2414183", text: "Tour" });
const postsTo = (calls: Call[], path: string) => calls.filter((c) => c.url.pathname === path);

const tenant = "chu999996b3";
/** One LinkedIn account and its submissions, answered from memory in place of Postgres (as native-linkedin.test.ts). */
function db(subs: Record<string, any>) {
  vi.stubEnv("GBP_TOKEN_KEY", Buffer.alloc(32, 9).toString("base64"));
  const acct = { id: "li-acct", tenant, platform: "linkedin", external_id: "yrZCpj2Z12", name: "Dana Reyes", parent_id: null, token_enc: encryptToken("AT"), needs_reconnect: false, api: "linkedin",
    refresh_enc: null, token_expires_at: new Date(Date.now() + 40 * 86_400_000), oauth_enc: null, scopes: [] };
  vi.spyOn(pool, "query").mockImplementation((async (sql: string, args: any[] = []) => {
    if (sql.includes("FROM social_native_accounts")) return { rows: [acct] };
    // The li_video → li_posting claim: atomic, so only the poll that finds li_video still set moves it.
    if (sql.includes("SET stage='li_posting'")) { const sub = subs[args[0]]; if (sub.stage !== "li_video") return { rows: [] }; sub.stage = "li_posting"; return { rows: [{ id: sub.id }] }; }
    if (sql.startsWith("UPDATE social_native_submissions SET")) { const keys = sql.slice("UPDATE social_native_submissions SET ".length).split(",updated_at")[0].split(",").map((k) => k.split("=")[0]); keys.forEach((k, i) => (subs[args[0]][k] = args[i + 1])); return { rows: [] }; }
    if (sql.includes("FROM social_native_submissions")) return { rows: [subs[args[args.length - 1]]].filter(Boolean) };
    return { rows: [] };
  }) as any);
  return new NativeClient(tenant);
}
const videoSub = (stage = "li_video") => ({ nat_v: { id: "nat_v", account_id: "li-acct", platform: "linkedin", stage, container_id: CONTAINER, external_id: null, public_url: null, error: null, attempts: 3, updated_at: new Date() } });

describe("a LinkedIn video post is created exactly once", () => {
  it("the video AVAILABLE, the post confirmed: one POST /rest/posts, published with its link", async () => {
    const subs = videoSub();
    const client = db(subs);
    const calls = fake(({ url }) => {
      if (url.pathname.startsWith("/rest/videos/")) return { status: "AVAILABLE" };
      if (url.pathname === "/rest/posts") return created("urn:li:ugcPost:7000000000000000042");
      throw new Error(`unexpected ${url}`);
    });
    expect(await client.status("nat_v")).toEqual({ state: "published", publicUrl: "https://www.linkedin.com/feed/update/urn:li:ugcPost:7000000000000000042/", error: null });
    expect(subs.nat_v).toMatchObject({ stage: "published", external_id: "urn:li:ugcPost:7000000000000000042" });
    expect(postsTo(calls, "/rest/posts")).toHaveLength(1);
    expect(calls[calls.length - 1].body).toMatchObject({ author: "urn:li:organization:2414183", commentary: "Tour", content: { media: { title: "Tour", id: "urn:li:video:V1" } } });
  });
  it("LinkedIn took the post but the answer never arrived: one POST /rest/posts ever, then uncertain, and later looks change nothing", async () => {
    const subs = videoSub();
    const client = db(subs);
    const calls = fake(({ url }) => {
      if (url.pathname.startsWith("/rest/videos/")) return { status: "AVAILABLE" };
      if (url.pathname === "/rest/posts") throw new Error("socket hangup");   // accepted upstream, lost on the wire
      throw new Error(`unexpected ${url}`);
    });
    const first = await client.status("nat_v");
    expect(first.state).toBe("uncertain");
    expect(first.error).toMatch(/check the account before posting it again/);
    expect(subs.nat_v.stage).toBe("uncertain");
    expect(postsTo(calls, "/rest/posts")).toHaveLength(1);
    const settled = calls.length;
    for (let i = 0; i < 3; i++) expect((await client.status("nat_v")).state).toBe("uncertain");
    expect(calls).toHaveLength(settled);   // a settled submission is never looked at again, let alone reposted
  });
  it("a 201 without the post's id is a lost confirmation too: uncertain, and the next look does not post again", async () => {
    const subs = videoSub();
    const client = db(subs);
    const calls = fake(({ url }) => {
      if (url.pathname.startsWith("/rest/videos/")) return { status: "AVAILABLE" };
      if (url.pathname === "/rest/posts") return new Response(null, { status: 201 });
      throw new Error(`unexpected ${url}`);
    });
    expect((await client.status("nat_v")).state).toBe("uncertain");
    expect(postsTo(calls, "/rest/posts")).toHaveLength(1);
    expect((await client.status("nat_v")).state).toBe("uncertain");
    expect(postsTo(calls, "/rest/posts")).toHaveLength(1);
  });
  it("a crash between the claim and the recorded outcome leaves li_posting: uncertain, without asking LinkedIn anything", async () => {
    const subs = videoSub("li_posting");
    const client = db(subs);
    const calls = fake(() => { throw new Error("nothing should be asked of LinkedIn"); });
    expect(await client.status("nat_v")).toEqual({ state: "uncertain", publicUrl: null, error: expect.stringMatching(/check the account before posting it again/) });
    expect(subs.nat_v.stage).toBe("uncertain");
    expect(calls).toHaveLength(0);
  });
  it("a poll that finds the claim already taken does not post — the race winner posts alone", async () => {
    const subs = videoSub();
    const client = db(subs);
    const calls = fake(({ url }) => {
      // A concurrent poll moves li_video → li_posting while this one was reading the video's status.
      if (url.pathname.startsWith("/rest/videos/")) { subs.nat_v.stage = "li_posting"; return { status: "AVAILABLE" }; }
      if (url.pathname === "/rest/posts") return created("urn:li:ugcPost:1");
      throw new Error(`unexpected ${url}`);
    });
    expect(await client.status("nat_v")).toEqual({ state: "submitted", publicUrl: null, error: null });
    expect(postsTo(calls, "/rest/posts")).toHaveLength(0);
  });
  it("a definite refusal (LinkedIn answered 4xx) is a failure, not uncertainty — and still only one POST", async () => {
    const subs = videoSub();
    const client = db(subs);
    const calls = fake(({ url }) => {
      if (url.pathname.startsWith("/rest/videos/")) return { status: "AVAILABLE" };
      if (url.pathname === "/rest/posts") return ok({ message: "Content is a duplicate of urn:li:share:1" }, 422);
      throw new Error(`unexpected ${url}`);
    });
    const r = await client.status("nat_v");
    expect(r.state).toBe("failed");
    expect(r.error).toMatch(/duplicate/);
    expect(subs.nat_v.stage).toBe("failed");
    expect(postsTo(calls, "/rest/posts")).toHaveLength(1);
  });
});
