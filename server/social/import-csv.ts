/**
 * Posts → "Import posts": a CSV file of posts becomes drafts, scheduled posts or queued posts, up to 500 at a time.
 *
 *   text          the post (required)
 *   scheduled_at  optional date and time — "2026-12-01 09:30" or "12/1/2026 9:30 AM" is read in the brand's timezone;
 *                 a value with its own offset ("2026-12-01T09:30:00-05:00", "…Z") is taken as written.
 *                 "queue" mode ignores it: every post takes the posting schedule's next free time instead.
 *   media_urls    optional public HTTPS links, separated by |
 *   networks      optional network names separated by | (facebook|x|linkedin); empty = every chosen account
 *
 * The parser and the row checks are pure (tests run them without a database). Creating goes through
 * ./schedule.ts createPosts (drafts and scheduled) or ./queue.ts addToQueue (queue mode), one request per row, so
 * every rule of the composer applies to an imported row — the network's text limit, its media rules, the accounts
 * mapped to the business, a future schedule time — and media links are checked by the same publicMediaUrl. A row's
 * request id is derived from the import's id and its row number, so sending the same import twice creates nothing
 * twice (addToQueue answers a repeated id with the slot it took the first time). No AI here or below.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { pool } from "../db";
import { destinationSchema, platforms, publicMediaUrl, socialLimits, type Destination } from "../../shared/social";
import { queueProblem } from "../../shared/social-queue";
import { SocialError } from "./client";
import { createPosts } from "./schedule";
import { addToQueue, queueSchedule } from "./queue";
import { socialLog } from "./log";

export const IMPORT_MAX_ROWS = 500;
export const IMPORT_MAX_BYTES = 2_000_000;
export const IMPORT_TEMPLATE = [
  "text,scheduled_at,media_urls,networks",
  '"We are open this Saturday from 9 to 2. Come say hello!",2026-12-05 09:00,,facebook|instagram',
  '"A post with a comma, a ""quoted"" word and two pictures.",12/8/2026 2:30 PM,https://example.com/one.jpg|https://example.com/two.jpg,',
  "A draft with no date: it waits in Drafts until you schedule it.,,,",
  "",
].join("\n");

/** RFC 4180: quoted fields, doubled quotes, commas and line breaks inside quotes, CRLF or LF, a leading BOM. Every record is kept, empty ones too, so a row keeps the number a spreadsheet shows for it. Pure. */
export function parseCsv(src: string): string[][] {
  const s = src.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false, i = 0, started = false;
  const endField = () => { row.push(field); field = ""; started = false; };
  const endRow = () => { endField(); rows.push(row); row = []; };
  while (i < s.length) {
    const c = s[i];
    if (quoted) {
      if (c === '"') { if (s[i + 1] === '"') { field += '"'; i += 2; continue; } quoted = false; i++; continue; }
      field += c; i++; continue;
    }
    if (c === '"' && !started) { quoted = true; started = true; i++; continue; }
    if (c === ",") { endField(); i++; continue; }
    if (c === "\r" || c === "\n") { endRow(); i += c === "\r" && s[i + 1] === "\n" ? 2 : 1; continue; }
    field += c; started = true; i++;
  }
  if (quoted) throw new Error("A quoted value is never closed. Check the file for a missing \" mark.");
  if (field || row.length) endRow();
  return rows;
}
const blank = (r: string[]) => !r.some((v) => v.trim());

export function validTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; }
}
/** The wall-clock fields of an instant in a timezone. */
function wall(t: number, tz: string): number[] {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return [Number(p.year), Number(p.month), Number(p.day), Number(p.hour) % 24, Number(p.minute), Number(p.second)];
}
/**
 * A wall-clock time in a timezone → the instant. null when that time does not exist there (the hour the clocks skip
 * in spring). A time that happens twice (the hour repeated in autumn) is the first of the two.
 */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, s: number, tz: string): Date | null {
  const want = Date.UTC(y, mo - 1, d, h, mi, s);
  const offset = (t: number) => { const w = wall(t, tz); return Date.UTC(w[0], w[1] - 1, w[2], w[3], w[4], w[5]) - t; };
  // The zone's offset a day before and a day after: every instant that reads as this wall time uses one of them
  // (shared/social-queue.ts zonedTime does the same). Earliest first, so a repeated hour is its first occurrence
  // in every zone — reading the offset only at `want` found the second one east of UTC.
  const candidates = [...new Set([offset(want - 86_400_000), offset(want), offset(want + 86_400_000)])].map((o) => want - o).sort((a, b) => a - b);
  for (const t of candidates) {
    const w = wall(t, tz);
    if (Date.UTC(w[0], w[1] - 1, w[2], w[3], w[4], w[5]) === want) return new Date(t);
  }
  return null;
}
const realDay = (y: number, mo: number, d: number) => { const t = new Date(Date.UTC(y, mo - 1, d)); return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d; };
/** A scheduled_at cell → an ISO instant, or the sentence that says what is wrong with it. Pure. */
export function parseWhen(raw: string, tz: string, now = Date.now()): { iso: string } | { error: string } {
  const v = raw.trim();
  const bad = { error: `“${v.slice(0, 40)}” isn’t a date and time we can read. Write it like 2026-12-01 09:30 or 12/1/2026 9:30 AM.` };
  let at: Date | null;
  const withOffset = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})$/i.exec(v);
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AP])\.?M\.?)?$/i.exec(v) ?? /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?()$/.exec(v);
  if (withOffset) {
    const [, y, mo, d, h, mi, s, off] = withOffset;
    if (!realDay(+y, +mo, +d) || +h > 23 || +mi > 59) return bad;
    const o = off.toUpperCase() === "Z" ? "Z" : `${off.slice(0, 3)}:${off.slice(-2)}`;
    at = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s ?? "00"}${o}`);
    if (Number.isNaN(at.getTime())) return bad;
  } else if (iso || us) {
    const [y, mo, d] = iso ? [+iso[1], +iso[2], +iso[3]] : [+us![3], +us![1], +us![2]];
    const m = (iso ?? us)!;
    if (m[4] === undefined) return { error: `“${v}” has a date but no time. Add the time, like ${iso ? `${v} 09:30` : `${v} 9:30 AM`}.` };
    let h = +m[4];
    const mi = +m[5], s = +(m[6] ?? 0), ap = us ? (us[7] ?? "").toUpperCase() : "";
    if (ap) { if (h < 1 || h > 12) return bad; h = (h % 12) + (ap === "P" ? 12 : 0); }
    if (!realDay(y, mo, d) || h > 23 || mi > 59 || s > 59) return bad;
    at = zonedTime(y, mo, d, h, mi, s, tz);
    if (!at) return { error: `“${v}” doesn’t exist in ${tz}: the clocks move forward over that hour. Pick a time an hour later.` };
  } else return bad;
  if (at.getTime() <= now) return { error: `“${v}” is in the past. Choose a time that hasn’t happened yet.` };
  return { iso: at.toISOString() };
}

const COLUMNS: Record<string, "text" | "when" | "media" | "networks"> = {
  text: "text", post: "text", posttext: "text", content: "text", caption: "text", message: "text",
  scheduledat: "when", scheduled: "when", scheduleat: "when", schedule: "when", date: "when", datetime: "when", time: "when", when: "when", publishat: "when",
  mediaurls: "media", mediaurl: "media", media: "media", image: "media", images: "media", imageurl: "media", imageurls: "media",
  networks: "networks", network: "networks", platforms: "networks", platform: "networks", channels: "networks",
};
const NETWORK_NAMES: Record<string, string> = { twitter: "x", "x(twitter)": "x", xtwitter: "x", fb: "facebook", ig: "instagram", insta: "instagram", googlebusinessprofile: "gbp" };

export type ImportRow = { row: number; text: string; scheduledAt: string | null; mediaUrls: string[]; networks: string[]; errors: string[] };
export type ImportRead = { timezone: string; rows: ImportRow[]; problems: string[] };
/** The file → its rows, each with what is wrong with it (row numbers are the file's own, the header being row 1). Pure. */
export function readImport(csv: string, timezone: string, now = Date.now()): ImportRead {
  const out: ImportRead = { timezone, rows: [], problems: [] };
  if (Buffer.byteLength(csv, "utf8") > IMPORT_MAX_BYTES) { out.problems.push("That file is too large. Keep an import under 2 MB (pictures go in as links, not in the file)."); return out; }
  let table: string[][];
  try { table = parseCsv(csv); } catch (e) { out.problems.push((e as Error).message); return out; }
  if (table.every(blank)) { out.problems.push("The file is empty."); return out; }
  const first = table.findIndex((r) => !blank(r));
  table = table.slice(first);
  const header = table[0].map((h) => COLUMNS[h.toLowerCase().replace(/[^a-z]/g, "")]);
  const col = (k: "text" | "when" | "media" | "networks") => header.indexOf(k);
  if (col("text") < 0) { out.problems.push("The first row must name the columns, and one of them must be “text”. Download the template to see how."); return out; }
  const data = table.slice(1).map((cells, i) => ({ cells, row: first + i + 2 })).filter((d) => !blank(d.cells));
  if (!data.length) { out.problems.push("The file has column names but no posts under them."); return out; }
  if (data.length > IMPORT_MAX_ROWS) { out.problems.push(`The file has ${data.length.toLocaleString("en-US")} posts. One import takes up to ${IMPORT_MAX_ROWS}: split the file and import each part.`); return out; }
  data.forEach(({ cells, row }) => {
    const cell = (k: "text" | "when" | "media" | "networks") => (col(k) < 0 ? "" : (cells[col(k)] ?? "").trim());
    const r: ImportRow = { row, text: cell("text"), scheduledAt: null, mediaUrls: [], networks: [], errors: [] };
    if (!r.text) r.errors.push("This row has no text.");
    else if ([...r.text].length > socialLimits.facebook) r.errors.push("The text is longer than any network allows.");
    if (cell("when")) { const w = parseWhen(cell("when"), timezone, now); if ("iso" in w) r.scheduledAt = w.iso; else r.errors.push(w.error); }
    r.mediaUrls = cell("media").split("|").map((u) => u.trim()).filter(Boolean);
    if (r.mediaUrls.length > 10) r.errors.push("A post takes up to 10 media links.");
    for (const u of r.mediaUrls) if (!publicMediaUrl.safeParse(u).success) r.errors.push(`“${u.slice(0, 80)}” isn’t a public HTTPS media link.`);
    for (const raw of cell("networks").split(/[|;,]/).map((n) => n.trim().toLowerCase().replace(/\s+/g, "")).filter(Boolean)) {
      const n = NETWORK_NAMES[raw] ?? raw;
      if (n === "gbp") r.errors.push("Google Business Profile posts aren’t imported here; write those in New post.");
      else if (!(platforms as readonly string[]).includes(n)) r.errors.push(`“${raw}” isn’t a network we know. Use names like facebook, instagram, x, linkedin.`);
      else if (!r.networks.includes(n)) r.networks.push(n);
    }
    out.rows.push(r);
  });
  return out;
}

/** The accounts a row goes to: the chosen ones, narrowed to the row's networks when it names any (x and twitter are one network). */
export function rowDestinations(row: Pick<ImportRow, "networks">, chosen: Destination[]): Destination[] {
  if (!row.networks.length) return chosen;
  return chosen.filter((d) => row.networks.includes(d.platform === "twitter" ? "x" : d.platform));
}
/** A stable request id for one row of one import: the same file sent twice replays instead of duplicating. */
export function rowRequestId(importId: string, row: number): string {
  const h = createHash("sha256").update(`${importId}:${row}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
/** The posts queue is locked per account while the worker publishes: wait a moment and try again instead of failing a row. */
export async function retryBusy<T>(fn: () => Promise<T>, tries = 8, waitMs = 400): Promise<T> {
  for (let n = 1; ; n++) {
    try { return await fn(); } catch (e) {
      if (!(e instanceof SocialError) || e.status !== 409 || !/busy/i.test(e.message) || n >= tries) throw e;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

export const importInput = z.object({
  csv: z.string().min(1).max(IMPORT_MAX_BYTES),
  timezone: z.string().max(80).refine(validTimezone, "Enter a valid timezone, for example America/New_York.").optional(),
  mode: z.enum(["draft", "schedule", "queue"]).default("draft"),
  destinations: z.array(destinationSchema).min(1).max(20),
  requestId: z.string().uuid(),
}).strict();
export const importDeps = { createPosts, queueAdd: addToQueue };

/** The brand's timezone (Auto mode's setting), for dates written without one. */
export async function brandTimezone(userId: number, businessId: number | null): Promise<string> {
  const { rows: [s] } = await pool.query("SELECT settings->>'timezone' AS tz FROM social_settings WHERE user_id=$1 AND business_id IS NOT DISTINCT FROM $2", [userId, businessId]);
  return s?.tz && validTimezone(s.tz) ? s.tz : "America/New_York";
}

export type ImportResult = { created: number; failed: number; timezone: string; results: { row: number; ok: boolean; state?: "draft" | "scheduled" | "queued"; error?: string }[] };
/**
 * Create the file's posts. "draft": every row is a draft (its date kept as the suggested time). "schedule": a row with
 * a date is scheduled for it, a row without one is a draft. "queue": every row takes the posting schedule's next free
 * time (./queue.ts addToQueue — one import fills the slots one after another; no schedule, or none that takes these
 * accounts, refuses the whole file up front). A row with a problem is skipped and named; the rest go in.
 */
export async function importPosts(userId: number, businessId: number, raw: unknown): Promise<ImportResult> {
  const input = importInput.parse(raw);
  if (input.mode === "queue") {
    const problem = queueProblem(await queueSchedule(userId, businessId), input.destinations);
    if (problem) throw new SocialError(problem, 409);
  }
  const timezone = input.timezone ?? (await brandTimezone(userId, businessId));
  const read = readImport(input.csv, timezone);
  if (read.problems.length) throw new SocialError(read.problems[0]);
  const results: ImportResult["results"] = [];
  for (const r of read.rows) {
    if (r.errors.length) { results.push({ row: r.row, ok: false, error: r.errors.join(" ") }); continue; }
    const destinations = rowDestinations(r, input.destinations);
    if (!destinations.length) { results.push({ row: r.row, ok: false, error: `None of the accounts you chose is on ${r.networks.join(" or ")}.` }); continue; }
    const draft = input.mode === "draft" || (input.mode === "schedule" && !r.scheduledAt);
    try {
      if (input.mode === "queue") {
        await retryBusy(() => importDeps.queueAdd(userId, businessId, { requestId: rowRequestId(input.requestId, r.row), text: r.text, destinations, mediaUrls: r.mediaUrls }));
        results.push({ row: r.row, ok: true, state: "queued" });
      } else {
        await retryBusy(() => importDeps.createPosts(userId, { requestId: rowRequestId(input.requestId, r.row), text: r.text, destinations, mediaUrls: r.mediaUrls,
          ...(r.scheduledAt ? { scheduledTime: r.scheduledAt } : {}), draft }, businessId));
        results.push({ row: r.row, ok: true, state: draft ? "draft" : "scheduled" });
      }
    } catch (e) {
      results.push({ row: r.row, ok: false, error: e instanceof SocialError ? e.message : e instanceof z.ZodError ? (e.issues[0]?.message && e.issues[0].message !== "Invalid input" ? e.issues[0].message : "This row could not be read as a post.") : "This row could not be saved. Try it again." });
    }
  }
  const created = results.filter((r) => r.ok).length, failed = results.length - created;
  await socialLog({ userId, businessId, action: "import.finished", status: failed && !created ? "error" : "ok",
    detail: `${created} post${created === 1 ? "" : "s"} imported from a file${input.mode === "queue" ? " (added to the queue)" : input.mode === "schedule" ? " (scheduled where the row had a date)" : " as drafts"}${failed ? ` · ${failed} row${failed === 1 ? "" : "s"} skipped` : ""}` });
  return { created, failed, timezone, results };
}
