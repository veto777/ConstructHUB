/**
 * The posting schedule of a business (Social Media → Calendar → Posting schedule): for each weekday a list of times,
 * in the schedule's own timezone, at which a post "added to the queue" goes out. A slot may be kept for some networks
 * only. Everything here is pure and shared by the server (server/social/queue.ts picks the next free slot) and the
 * page (the week's empty slots, the presets).
 *
 * Time math is done the way the quiet hours are read (shared/social.ts inBlackout): Intl.DateTimeFormat with the
 * schedule's timezone, never a fixed offset — so a 9:00 slot is 9:00 on the wall clock before and after a clock change.
 */
import { z } from "zod";
import { platforms } from "./social";

const validZone = (v: string) => { try { new Intl.DateTimeFormat("en", { timeZone: v }); return true; } catch { return false; } };
export const queueSlotSchema = z.object({
  /** HH:MM on the 24-hour clock, in the schedule's timezone. */
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Enter each time as HH:MM, for example 09:00."),
  /** Only posts to these networks use the slot; left out = every network. */
  platforms: z.array(z.enum(platforms)).min(1).max(platforms.length).optional(),
}).strict();
export type QueueSlot = z.infer<typeof queueSlotSchema>;

const daySlots = z.array(queueSlotSchema).max(24, "A day takes up to 24 times.")
  .refine((s) => new Set(s.map((x) => `${x.time}|${(x.platforms ?? []).slice().sort().join(",")}`)).size === s.length, "The same time is listed twice on one day.");
export const queueScheduleSchema = z.object({
  timezone: z.string().max(80).refine(validZone, "Enter a valid timezone, for example America/New_York."),
  /** Seven lists, Sunday first (the index is Date#getDay). */
  days: z.array(daySlots).length(7),
}).strict();
export type QueueSchedule = z.infer<typeof queueScheduleSchema>;

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
export const emptySchedule = (timezone: string): QueueSchedule => ({ timezone, days: [[], [], [], [], [], [], []] });
export const slotCount = (s: QueueSchedule | null | undefined) => (s ? s.days.reduce((n, d) => n + d.length, 0) : 0);
const on = (days: number[], times: string[]): QueueSlot[][] => Array.from({ length: 7 }, (_, d) => (days.includes(d) ? times.map((time) => ({ time })) : []));
/** The presets of the panel: a name and the week it fills in. */
export const QUEUE_PRESETS: { key: string; label: string; days: QueueSlot[][] }[] = [
  { key: "weekdays-2", label: "Weekdays 9:00 and 17:00", days: on([1, 2, 3, 4, 5], ["09:00", "17:00"]) },
  { key: "daily-1", label: "Every day 10:00", days: on([0, 1, 2, 3, 4, 5, 6], ["10:00"]) },
  { key: "mwf-1", label: "Mon, Wed, Fri 12:00", days: on([1, 3, 5], ["12:00"]) },
  { key: "daily-3", label: "Every day 8:00, 12:30 and 18:00", days: on([0, 1, 2, 3, 4, 5, 6], ["08:00", "12:30", "18:00"]) },
];

// ── wall clock ↔ instant ───────────────────────────────────────────────────────────────────────────────────

const formatters = new Map<string, Intl.DateTimeFormat>();
const formatter = (timezone: string) => {
  let f = formatters.get(timezone);
  if (!f) { f = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }); formatters.set(timezone, f); }
  return f;
};
export type WallTime = { year: number; month: number; day: number; hour: number; minute: number };
/** The wall clock of an instant in a timezone (month 1–12), with its weekday (0 = Sunday). */
export function wallTime(at: Date | number, timezone: string): WallTime & { weekday: number } {
  const p: Record<string, number> = {};
  for (const part of formatter(timezone).formatToParts(new Date(at))) if (part.type !== "literal") p[part.type] = Number(part.value);
  return { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute, weekday: new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() };
}
/** Minutes the zone is ahead of UTC at an instant. */
function offsetMs(at: number, timezone: string): number {
  const p: Record<string, number> = {};
  for (const part of formatter(timezone).formatToParts(new Date(at))) if (part.type !== "literal") p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(at / 1000) * 1000;
}
/**
 * The instant a wall-clock time happens in a timezone. Two days a year the answer is not obvious:
 *   - clocks go forward and the time does not exist (02:30 on the spring change): the slot is not lost, it lands the
 *     length of the jump later (03:30 on the new clock);
 *   - clocks go back and the time happens twice (01:30 on the autumn change): the first one.
 */
export function zonedTime(w: WallTime, timezone: string): Date {
  const naive = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
  // The zone's offset just before and just after the day: every candidate for this wall time uses one of them.
  const candidates = [...new Set([offsetMs(naive - 86_400_000, timezone), offsetMs(naive, timezone), offsetMs(naive + 86_400_000, timezone)])].map((o) => naive - o);
  const exact = candidates.filter((t) => { const g = wallTime(t, timezone); return g.day === w.day && g.hour === w.hour && g.minute === w.minute; });
  return new Date(exact.length ? Math.min(...exact) : Math.max(...candidates.filter((t) => Math.abs(t - (naive - offsetMs(naive, timezone))) <= 2 * 3_600_000)));
}

// ── slots ──────────────────────────────────────────────────────────────────────────────────────────────────

export type UpcomingSlot = { at: Date; time: string; platforms?: QueueSlot["platforms"] };
/** Does this slot take a post to that network? "x" and the legacy "twitter" are one network. */
export const slotTakes = (slot: Pick<QueueSlot, "platforms">, platform: string) => {
  const same = (p: string) => (p === "twitter" ? "x" : p);
  return !slot.platforms?.length || slot.platforms.some((p) => same(p) === same(platform));
};
export const QUEUE_LOOKAHEAD_DAYS = 60;
/**
 * Every slot after `from`, in order, for `days` calendar days of the schedule's timezone (today included).
 * Two slots that land on the same instant (a time skipped by a clock change and the hour after it) stay two slots.
 */
export function upcomingSlots(schedule: QueueSchedule, from: Date | number = Date.now(), days = QUEUE_LOOKAHEAD_DAYS): UpcomingSlot[] {
  const start = wallTime(from, schedule.timezone), after = +new Date(from), out: UpcomingSlot[] = [];
  for (let i = 0; i <= days; i++) {
    // Calendar days are counted on the wall clock (UTC arithmetic on the date alone), never by adding 24 hours.
    const day = new Date(Date.UTC(start.year, start.month - 1, start.day + i));
    for (const slot of schedule.days[day.getUTCDay()] ?? []) {
      const [hour, minute] = slot.time.split(":").map(Number);
      const at = zonedTime({ year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate(), hour, minute }, schedule.timezone);
      if (+at > after) out.push({ at, time: slot.time, ...(slot.platforms?.length ? { platforms: slot.platforms } : {}) });
    }
  }
  return out.sort((a, b) => +a.at - +b.at || a.time.localeCompare(b.time));
}
/** A post already sitting on a time: the instant and the destination it goes to (server/social/schedule.ts destinationKey). */
export type TakenSlot = { at: number; destination: string };
/**
 * The next slot a post can take: it must accept every network the post goes to, and none of the post's destinations
 * may already have a scheduled post at that exact time. Null when the look-ahead holds no such slot.
 */
export function nextFreeSlot(schedule: QueueSchedule, destinations: { platform: string; key: string }[], taken: TakenSlot[], from: Date | number = Date.now(), days = QUEUE_LOOKAHEAD_DAYS): UpcomingSlot | null {
  const busy = new Set(taken.map((t) => `${t.at}|${t.destination}`));
  return upcomingSlots(schedule, from, days).find((s) => destinations.every((d) => slotTakes(s, d.platform) && !busy.has(`${+s.at}|${d.key}`))) ?? null;
}
/** Why a schedule gives a post no slot, in a sentence (null when it has one to give). */
export function queueProblem(schedule: QueueSchedule | null | undefined, destinations: { platform: string }[]): string | null {
  if (!slotCount(schedule)) return NO_SCHEDULE;
  const all = schedule!.days.flat();
  if (!all.some((s) => destinations.every((d) => slotTakes(s, d.platform)))) return "No time in your posting schedule takes all of these accounts. Add a time for every network, or schedule this post yourself.";
  return null;
}
export const NO_SCHEDULE = "This business has no posting schedule yet. Add your posting times in Calendar first.";
export const QUEUE_FULL = `Every time in your posting schedule is taken for the next ${QUEUE_LOOKAHEAD_DAYS} days. Add more times in Calendar, or schedule this post yourself.`;
