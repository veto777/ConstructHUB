/**
 * "Import posts": the CSV parser (quotes, commas, line breaks), dates in the brand's timezone, the per-row messages,
 * the 500-row ceiling, and the import itself with createPosts faked (every row goes through it; a refused row is
 * named and the rest go in). No database.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../db", () => ({ pool: { query: vi.fn(async () => ({ rows: [], rowCount: 0 })), connect: vi.fn() } }));

import { IMPORT_MAX_ROWS, IMPORT_TEMPLATE, importDeps, importPosts, parseCsv, parseWhen, readImport, retryBusy, rowDestinations, rowRequestId, zonedTime } from "./import-csv";
import { SocialError } from "./client";
import { pool } from "../db";
import { NO_SCHEDULE, QUEUE_FULL } from "../../shared/social-queue";
import { postSchema } from "../../shared/social";

const NOW = Date.parse("2026-11-14T12:00:00Z");
const NY = "America/New_York";

import { zonedTime as queueZonedTime } from "@shared/social-queue";
describe("reading a CSV file", () => {
  it("handles quotes, doubled quotes, commas and line breaks inside a value, CRLF and a BOM", () => {
    expect(parseCsv('﻿text,when\r\n"Hello, world","2026-12-01 09:00"\r\n"She said ""hi""\nand left",\r\n\r\nplain,x\n')).toEqual([
      ["text", "when"], ["Hello, world", "2026-12-01 09:00"], ['She said "hi"\nand left', ""], [""], ["plain", "x"],
    ]);
    expect(parseCsv("a,b")).toEqual([["a", "b"]]);
    expect(readImport("text,networks\n,,\n   \nOnly post,", NY, NOW).rows.map((r) => [r.row, r.text])).toEqual([[4, "Only post"]]); // empty lines are not posts, and rows keep their number
    expect(parseCsv('5" pipe,ok')).toEqual([['5" pipe', "ok"]]);                     // a quote inside a bare value is just a character
    expect(() => parseCsv('text\n"never closed')).toThrow(/never closed/);
  });
  it("the downloadable template is itself a valid import", () => {
    const read = readImport(IMPORT_TEMPLATE, NY, NOW);
    expect(read.problems).toEqual([]);
    expect(read.rows.map((r) => r.errors)).toEqual([[], [], []]);
    expect(read.rows[0]).toMatchObject({ row: 2, scheduledAt: "2026-12-05T14:00:00.000Z", networks: ["facebook", "instagram"] });
    expect(read.rows[1].text).toBe('A post with a comma, a "quoted" word and two pictures.');
    expect(read.rows[1].mediaUrls).toEqual(["https://example.com/one.jpg", "https://example.com/two.jpg"]);
    expect(read.rows[2].scheduledAt).toBeNull();
  });
});

describe("dates and timezones", () => {
  const iso = (v: string, tz = NY) => { const r = parseWhen(v, tz, NOW); return "iso" in r ? r.iso : r.error; };
  it("reads a time without an offset in the brand's timezone, winter and summer", () => {
    expect(iso("2026-12-01 09:30")).toBe("2026-12-01T14:30:00.000Z");           // EST, UTC-5
    expect(iso("2027-07-01T09:30")).toBe("2027-07-01T13:30:00.000Z");           // EDT, UTC-4
    expect(iso("2026-12-01 09:30", "America/Los_Angeles")).toBe("2026-12-01T17:30:00.000Z");
    expect(iso("2026-12-01 09:30", "Asia/Kolkata")).toBe("2026-12-01T04:00:00.000Z");
    expect(iso("2026-12-01 09:30", "UTC")).toBe("2026-12-01T09:30:00.000Z");
  });
  it("reads US dates with AM and PM", () => {
    expect(iso("12/1/2026 9:30 AM")).toBe("2026-12-01T14:30:00.000Z");
    expect(iso("12/01/2026 2:30 pm")).toBe("2026-12-01T19:30:00.000Z");
    expect(iso("12/1/2026 12:05 AM")).toBe("2026-12-01T05:05:00.000Z");
    expect(iso("12/1/2026 12:05 PM")).toBe("2026-12-01T17:05:00.000Z");
    expect(iso("12/1/2026 14:30")).toBe("2026-12-01T19:30:00.000Z");
  });
  it("takes a value with its own offset as written", () => {
    expect(iso("2026-12-01T09:30:00-08:00")).toBe("2026-12-01T17:30:00.000Z");
    expect(iso("2026-12-01T09:30:00Z", "Asia/Tokyo")).toBe("2026-12-01T09:30:00.000Z");
    expect(iso("2026-12-01 09:30 +0100")).toBe("2026-12-01T08:30:00.000Z");
  });
  it("says what is wrong with a bad date", () => {
    expect(iso("next tuesday")).toMatch(/isn’t a date and time we can read/);
    expect(iso("2026-02-30 09:00")).toMatch(/isn’t a date and time/);
    expect(iso("2026-12-01 25:00")).toMatch(/isn’t a date and time/);
    expect(iso("13/45/2026 9:00 AM")).toMatch(/isn’t a date and time/);
    expect(iso("12/1/2026 13:00 PM")).toMatch(/isn’t a date and time/);
    expect(iso("2026-12-01")).toMatch(/has a date but no time/);
    expect(iso("2026-11-14 06:59")).toMatch(/is in the past/);                 // 11:59 UTC, a minute before "now"
    expect(iso("2020-01-01T00:00:00Z")).toMatch(/is in the past/);
  });
  it("knows the hour the clocks skip and the hour that happens twice", () => {
    expect(zonedTime(2027, 3, 14, 2, 30, 0, NY)).toBeNull();                    // 2:30 AM does not exist that night
    expect(iso("2027-03-14 02:30")).toMatch(/doesn’t exist in America\/New_York/);
    expect(zonedTime(2027, 3, 14, 3, 30, 0, NY)?.toISOString()).toBe("2027-03-14T07:30:00.000Z");
    expect(zonedTime(2027, 11, 7, 1, 30, 0, NY)?.toISOString()).toBe("2027-11-07T05:30:00.000Z"); // the first 1:30 (EDT)
  });
  it("takes the first of a repeated hour east of UTC too, and still refuses the skipped hour there", () => {
    // Europe/Berlin, 25 Oct 2026: 02:00–02:59 happens twice (CEST, UTC+2, then CET, UTC+1).
    expect(zonedTime(2026, 10, 25, 2, 30, 0, "Europe/Berlin")?.toISOString()).toBe("2026-10-25T00:30:00.000Z");   // the first (CEST)
    expect(zonedTime(2026, 10, 25, 1, 30, 0, "Europe/Berlin")?.toISOString()).toBe("2026-10-24T23:30:00.000Z");   // before the change
    expect(zonedTime(2026, 10, 25, 3, 0, 0, "Europe/Berlin")?.toISOString()).toBe("2026-10-25T02:00:00.000Z");    // after it (CET)
    expect(zonedTime(2027, 3, 28, 2, 30, 0, "Europe/Berlin")).toBeNull();                                         // skipped in spring
    expect(zonedTime(2027, 3, 28, 3, 30, 0, "Europe/Berlin")?.toISOString()).toBe("2027-03-28T01:30:00.000Z");
    // Southern hemisphere, far east: Australia/Sydney, 4 Apr 2027: 02:00–02:59 twice (UTC+11, then UTC+10).
    expect(zonedTime(2027, 4, 4, 2, 30, 0, "Australia/Sydney")?.toISOString()).toBe("2027-04-03T15:30:00.000Z");
    expect(zonedTime(2026, 10, 4, 2, 30, 0, "Australia/Sydney")).toBeNull();
    // A half-hour change (Australia/Lord_Howe, 4 Apr 2027: 01:30–01:59 twice, UTC+11 then UTC+10:30).
    expect(zonedTime(2027, 4, 4, 1, 45, 0, "Australia/Lord_Howe")?.toISOString()).toBe("2027-04-03T14:45:00.000Z");
    // Zones with no change, either side of UTC, and an ordinary day.
    expect(zonedTime(2026, 12, 1, 9, 30, 0, "Asia/Kolkata")?.toISOString()).toBe("2026-12-01T04:00:00.000Z");
    expect(zonedTime(2026, 12, 1, 9, 30, 0, "UTC")?.toISOString()).toBe("2026-12-01T09:30:00.000Z");
    expect(zonedTime(2026, 12, 1, 9, 30, 0, NY)?.toISOString()).toBe("2026-12-01T14:30:00.000Z");
    // The import and the queue (shared/social-queue.ts) agree on the repeated hour.
    for (const [tz, y, mo, d, h, mi] of [["Europe/Berlin", 2026, 10, 25, 2, 30], [NY, 2027, 11, 7, 1, 30], ["Australia/Sydney", 2027, 4, 4, 2, 30]] as const)
      expect(zonedTime(y, mo, d, h, mi, 0, tz)?.getTime(), tz).toBe(queueZonedTime({ year: y, month: mo, day: d, hour: h, minute: mi }, tz).getTime());
  });
});

describe("checking rows", () => {
  it("names each row's problems with its own row number", () => {
    const read = readImport([
      "Post,Date,Media,Platforms",
      ",2026-12-01 09:00,,",
      "Good one,2026-12-01 09:00,https://example.com/a.jpg,Facebook | X",
      "Bad date,tomorrow,,",
      "Bad media,,http://example.com/a.jpg|https://10.0.0.1/b.jpg,",
      "Bad network,,,myspace|gbp",
      'Twitter is X,,,"twitter, x"',
    ].join("\n"), NY, NOW);
    expect(read.problems).toEqual([]);
    expect(read.rows.map((r) => [r.row, r.errors.length])).toEqual([[2, 1], [3, 0], [4, 1], [5, 2], [6, 2], [7, 0]]);
    expect(read.rows[0].errors[0]).toBe("This row has no text.");
    expect(read.rows[1]).toMatchObject({ networks: ["facebook", "x"], mediaUrls: ["https://example.com/a.jpg"], scheduledAt: "2026-12-01T14:00:00.000Z" });
    expect(read.rows[3].errors.join(" ")).toMatch(/isn’t a public HTTPS media link/);
    expect(read.rows[4].errors.join(" ")).toMatch(/“myspace” isn’t a network we know.*Google Business Profile/);
    expect(read.rows[5].networks).toEqual(["x"]);
  });
  it("refuses a file without a text column, an empty file and one with too many rows", () => {
    expect(readImport("hello,world\nfoo,bar", NY, NOW).problems[0]).toMatch(/first row must name the columns/);
    expect(readImport("\n\n", NY, NOW).problems[0]).toBe("The file is empty.");
    expect(readImport("text,scheduled_at\n", NY, NOW).problems[0]).toMatch(/no posts under them/);
    const many = readImport(`text\n${Array.from({ length: IMPORT_MAX_ROWS + 1 }, (_, i) => `Post ${i}`).join("\n")}`, NY, NOW);
    expect(many.problems[0]).toMatch(/has 501 posts. One import takes up to 500/);
    expect(many.rows).toEqual([]);
    expect(readImport(`text\n${Array.from({ length: IMPORT_MAX_ROWS }, (_, i) => `Post ${i}`).join("\n")}`, NY, NOW).rows).toHaveLength(500);
    expect(readImport(`text\n${"x".repeat(2_000_001)}`, NY, NOW).problems[0]).toMatch(/too large/);
  });
  it("narrows the chosen accounts to a row's networks", () => {
    const chosen = [{ accountId: "a", platform: "facebook", pageId: "p" }, { accountId: "b", platform: "x" }, { accountId: "c", platform: "twitter" }] as any[];
    expect(rowDestinations({ networks: [] }, chosen)).toHaveLength(3);
    expect(rowDestinations({ networks: ["x"] }, chosen).map((d) => d.accountId)).toEqual(["b", "c"]);
    expect(rowDestinations({ networks: ["linkedin"] }, chosen)).toEqual([]);
  });
  it("derives a stable, valid request id per row", () => {
    const id = "6f1c1f0e-2c40-4d7a-9a55-0f3f5a1f0c11";
    expect(rowRequestId(id, 2)).toBe(rowRequestId(id, 2));
    expect(rowRequestId(id, 2)).not.toBe(rowRequestId(id, 3));
    expect(postSchema.shape.requestId.safeParse(rowRequestId(id, 499)).success).toBe(true);
  });
});

describe("importing (createPosts faked)", () => {
  const real = importDeps.createPosts;
  afterEach(() => { importDeps.createPosts = real; });
  const fb = { accountId: "a1", platform: "facebook", pageId: "p1" }, ig = { accountId: "a2", platform: "instagram" };
  const future = `${new Date().getUTCFullYear() + 1}-06-01 09:00`;
  const body = (csv: string, extra: any = {}) => ({ csv, timezone: NY, destinations: [fb, ig], requestId: "6f1c1f0e-2c40-4d7a-9a55-0f3f5a1f0c11", ...extra });

  it("sends every good row through createPosts and reports the rest by row", async () => {
    const calls: any[] = [];
    importDeps.createPosts = (async (userId: number, raw: any, businessId: number) => {
      calls.push({ userId, businessId, ...raw });
      if (raw.text === "Refused") throw new SocialError("instagram requires media");
      return [];
    }) as any;
    const out = await importPosts(7, 3, body(`text,scheduled_at,media_urls,networks\nFirst,${future},,facebook\n,,,\nRefused,,,\nNo account,,,linkedin\nLast,,https://example.com/a.jpg,`, { mode: "schedule" }));
    expect(out).toMatchObject({ created: 2, failed: 2, timezone: NY });
    expect(out.results).toEqual([
      { row: 2, ok: true, state: "scheduled" },
      { row: 4, ok: false, error: "instagram requires media" },
      { row: 5, ok: false, error: "None of the accounts you chose is on linkedin." },
      { row: 6, ok: true, state: "draft" },                                   // no date: a draft even when scheduling
    ]);
    expect(calls.map((c) => [c.text, c.draft, c.destinations.length, !!c.scheduledTime])).toEqual([["First", false, 1, true], ["Refused", true, 2, false], ["Last", true, 2, false]]);
    expect(calls[0]).toMatchObject({ userId: 7, businessId: 3 });
    expect(calls[2].mediaUrls).toEqual(["https://example.com/a.jpg"]);
    for (const c of calls) expect(postSchema.safeParse({ requestId: c.requestId, text: c.text, destinations: c.destinations, mediaUrls: c.mediaUrls, draft: c.draft, ...(c.scheduledTime ? { scheduledTime: c.scheduledTime } : {}) }).success).toBe(true);
  });
  it("keeps every row a draft in draft mode, with its date as the suggested time", async () => {
    const calls: any[] = [];
    importDeps.createPosts = (async (_u: number, raw: any) => { calls.push(raw); return []; }) as any;
    const out = await importPosts(7, 3, body(`text,scheduled_at\nFirst,${future}`));
    expect(out.results).toEqual([{ row: 2, ok: true, state: "draft" }]);
    expect(calls[0].draft).toBe(true);
    expect(calls[0].scheduledTime).toMatch(/-06-01T13:00:00\.000Z$/);
  });
  it("refuses the whole file for a file-level problem and creates nothing", async () => {
    let n = 0;
    importDeps.createPosts = (async () => { n++; return []; }) as any;
    await expect(importPosts(7, 3, body(`text\n${Array.from({ length: 501 }, (_, i) => `P${i}`).join("\n")}`))).rejects.toMatchObject({ status: 400 });
    await expect(importPosts(7, 3, body("nothing,here\na,b"))).rejects.toBeInstanceOf(SocialError);
    await expect(importPosts(7, 3, { ...body("text\nA"), destinations: [] })).rejects.toBeTruthy();
    await expect(importPosts(7, 3, { ...body("text\nA"), timezone: "Mars/Olympus" })).rejects.toBeTruthy();
    expect(n).toBe(0);
  });
  it("waits out a busy queue instead of failing the row", async () => {
    let n = 0;
    expect(await retryBusy(async () => { if (++n < 3) throw new SocialError("Social Media is busy; retry shortly", 409); return "done"; }, 5, 1)).toBe("done");
    await expect(retryBusy(async () => { throw new SocialError("Social Media is busy; retry shortly", 409); }, 2, 1)).rejects.toMatchObject({ status: 409 });
    await expect(retryBusy(async () => { throw new SocialError("This request ID was already used.", 409); }, 5, 1)).rejects.toMatchObject({ message: "This request ID was already used." });
  });
});

describe("importing to the queue (queueAdd faked)", () => {
  const realQueue = importDeps.queueAdd;
  afterEach(() => {
    importDeps.queueAdd = realQueue;
    vi.mocked(pool.query).mockImplementation(async () => ({ rows: [], rowCount: 0 }) as any);
  });
  const fb = { accountId: "a1", platform: "facebook", pageId: "p1" }, ig = { accountId: "a2", platform: "instagram" };
  const future = `${new Date().getUTCFullYear() + 1}-06-01 09:00`;
  const body = (csv: string, extra: any = {}) => ({ csv, timezone: NY, mode: "queue", destinations: [fb, ig], requestId: "6f1c1f0e-2c40-4d7a-9a55-0f3f5a1f0c11", ...extra });
  const withSchedule = (schedule: unknown) =>
    vi.mocked(pool.query).mockImplementation(async (sql: any) =>
      (String(sql).includes("social_slots") ? { rows: [{ schedule }] } : { rows: [], rowCount: 0 }) as any);

  it("refuses the whole file up front when there is no posting schedule", async () => {
    let n = 0;
    importDeps.queueAdd = (async () => { n++; }) as any;
    await expect(importPosts(7, 3, body("text\nOne\nTwo"))).rejects.toMatchObject({ status: 409, message: NO_SCHEDULE });
    expect(n).toBe(0);
  });
  it("sends every good row through the queue with its derived request id, dates ignored", async () => {
    withSchedule({ timezone: NY, days: [[{ time: "09:00" }], [], [], [], [], [], []] });
    const calls: any[] = [];
    importDeps.queueAdd = (async (userId: number, businessId: number, raw: any) => {
      calls.push({ userId, businessId, ...raw });
      if (raw.text === "Full") throw new SocialError(QUEUE_FULL, 409);
      return { posts: [], scheduledTime: null };
    }) as any;
    const out = await importPosts(7, 3, body(`text,scheduled_at,networks\nFirst,${future},facebook\nFull,,facebook\nLast,,`));
    expect(out.results).toEqual([
      { row: 2, ok: true, state: "queued" },
      { row: 3, ok: false, error: QUEUE_FULL },
      { row: 4, ok: true, state: "queued" },
    ]);
    // The queue picks the time: no scheduledTime (or draft flag) leaves here, whatever the file said.
    for (const c of calls) expect(c).not.toHaveProperty("scheduledTime");
    expect(calls[0]).toMatchObject({ userId: 7, businessId: 3, text: "First", requestId: rowRequestId("6f1c1f0e-2c40-4d7a-9a55-0f3f5a1f0c11", 2) });
    expect(calls[0].destinations).toMatchObject([fb]);
    expect(calls[2].destinations).toMatchObject([fb, ig]);
  });
});
