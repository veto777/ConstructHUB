/**
 * The posting schedule's time math (shared/social-queue.ts): a slot is a wall-clock time in the schedule's timezone,
 * so it must stay on that time across a clock change, and "the next free slot" must skip what is taken.
 */
import { describe, expect, it } from "vitest";
import { NO_SCHEDULE, QUEUE_PRESETS, emptySchedule, nextFreeSlot, queueProblem, queueScheduleSchema, slotCount, slotTakes, upcomingSlots, wallTime, zonedTime, type QueueSchedule } from "../../shared/social-queue";
import { queueAddSchema, slotDestination } from "./queue";

const NY = "America/New_York";
const iso = (d: Date) => d.toISOString();
const weekdays9and17 = (): QueueSchedule => ({ timezone: NY, days: QUEUE_PRESETS[0].days });

describe("wall clock ↔ instant", () => {
  it("reads the wall clock of an instant, with its weekday", () => {
    expect(wallTime(new Date("2026-11-14T17:05:00Z"), NY)).toEqual({ year: 2026, month: 11, day: 14, hour: 12, minute: 5, weekday: 6 });
    expect(wallTime(new Date("2026-07-01T03:30:00Z"), NY)).toMatchObject({ day: 30, month: 6, hour: 23, weekday: 2 }); // still Tuesday in New York
    expect(wallTime(new Date("2026-01-01T00:00:00Z"), "Asia/Kolkata")).toMatchObject({ hour: 5, minute: 30 });
  });
  it("turns a wall-clock time into its instant in winter and in summer", () => {
    expect(iso(zonedTime({ year: 2026, month: 1, day: 15, hour: 9, minute: 0 }, NY))).toBe("2026-01-15T14:00:00.000Z"); // EST, UTC-5
    expect(iso(zonedTime({ year: 2026, month: 7, day: 15, hour: 9, minute: 0 }, NY))).toBe("2026-07-15T13:00:00.000Z"); // EDT, UTC-4
    expect(iso(zonedTime({ year: 2026, month: 7, day: 15, hour: 9, minute: 0 }, "UTC"))).toBe("2026-07-15T09:00:00.000Z");
    expect(iso(zonedTime({ year: 2026, month: 7, day: 15, hour: 0, minute: 15 }, "Australia/Sydney"))).toBe("2026-07-14T14:15:00.000Z");
  });
  it("a time the clocks skip (spring forward) lands the length of the jump later, not earlier and not lost", () => {
    // 2026-03-08 in New York: 02:00 → 03:00. 02:30 does not exist.
    expect(iso(zonedTime({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, NY))).toBe("2026-03-08T07:30:00.000Z"); // 03:30 EDT
    expect(iso(zonedTime({ year: 2026, month: 3, day: 8, hour: 1, minute: 59 }, NY))).toBe("2026-03-08T06:59:00.000Z"); // last minute of EST
    expect(iso(zonedTime({ year: 2026, month: 3, day: 8, hour: 3, minute: 0 }, NY))).toBe("2026-03-08T07:00:00.000Z");  // first minute of EDT
  });
  it("a time that happens twice (fall back) is the first one", () => {
    // 2026-11-01 in New York: 02:00 → 01:00. 01:30 happens at 05:30Z (EDT) and 06:30Z (EST).
    expect(iso(zonedTime({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, NY))).toBe("2026-11-01T05:30:00.000Z");
    expect(iso(zonedTime({ year: 2026, month: 11, day: 1, hour: 2, minute: 0 }, NY))).toBe("2026-11-01T07:00:00.000Z");
    expect(iso(zonedTime({ year: 2026, month: 11, day: 1, hour: 0, minute: 30 }, NY))).toBe("2026-11-01T04:30:00.000Z");
  });
  it("round-trips every hour of both change days", () => {
    for (const day of [{ year: 2026, month: 3, day: 8 }, { year: 2026, month: 11, day: 1 }, { year: 2026, month: 3, day: 29 }, { year: 2026, month: 10, day: 25 }])
      for (const tz of [NY, "Europe/London", "America/Los_Angeles"])
        for (let hour = 0; hour < 24; hour++) {
          const w = wallTime(zonedTime({ ...day, hour, minute: 15 }, tz), tz);
          // Only a skipped hour may come back different, and then exactly one hour later.
          if (w.hour !== hour) expect(w.hour).toBe(hour + 1);
          expect(w.minute).toBe(15);
          expect(w.day).toBe(day.day);
        }
  });
});

describe("upcoming slots", () => {
  it("lists the schedule's times in order, from the moment asked, today included", () => {
    // Friday 2026-11-13 12:00 in New York: today's 9:00 is gone, 17:00 is still to come; the weekend has none.
    const slots = upcomingSlots(weekdays9and17(), new Date("2026-11-13T17:00:00Z"), 4);
    expect(slots.map((s) => iso(s.at))).toEqual(["2026-11-13T22:00:00.000Z", "2026-11-16T14:00:00.000Z", "2026-11-16T22:00:00.000Z", "2026-11-17T14:00:00.000Z", "2026-11-17T22:00:00.000Z"]);
    expect(slots[0].time).toBe("17:00");
  });
  it("a slot exactly now is not upcoming", () => {
    expect(upcomingSlots(weekdays9and17(), new Date("2026-11-13T22:00:00Z"), 1).map((s) => iso(s.at))).toEqual([]);
  });
  it("keeps 9:00 at 9:00 on the wall clock across the spring change", () => {
    // Friday 6 March (EST) → Monday 9 March (EDT): the instant moves an hour, the wall clock does not.
    const slots = upcomingSlots({ timezone: NY, days: QUEUE_PRESETS[1].days.map(() => [{ time: "09:00" }]) }, new Date("2026-03-06T00:00:00Z"), 4);
    expect(slots.map((s) => iso(s.at))).toEqual(["2026-03-06T14:00:00.000Z", "2026-03-07T14:00:00.000Z", "2026-03-08T13:00:00.000Z", "2026-03-09T13:00:00.000Z"]);
    for (const s of slots) expect(wallTime(s.at, NY)).toMatchObject({ hour: 9, minute: 0 });
  });
  it("keeps 9:00 at 9:00 across the autumn change, and counts calendar days, not 24-hour steps", () => {
    const slots = upcomingSlots({ timezone: NY, days: emptySchedule(NY).days.map(() => [{ time: "00:30" }, { time: "23:30" }]) }, new Date("2026-10-31T12:00:00Z"), 2);
    expect(slots.map((s) => { const w = wallTime(s.at, NY); return `${w.month}/${w.day} ${w.hour}:${w.minute}`; })).toEqual(["10/31 23:30", "11/1 0:30", "11/1 23:30", "11/2 0:30", "11/2 23:30"]);
    // 1 November has 25 hours: 00:30 → 23:30 is 24 hours apart there, 23 on an ordinary day.
    expect((+slots[2].at - +slots[1].at) / 3_600_000).toBe(24);
    expect((+slots[4].at - +slots[3].at) / 3_600_000).toBe(23);
  });
  it("a slot in the skipped hour still goes out that day", () => {
    const slots = upcomingSlots({ timezone: NY, days: emptySchedule(NY).days.map(() => [{ time: "02:30" }]) }, new Date("2026-03-07T12:00:00Z"), 2);
    expect(slots.map((s) => iso(s.at))).toEqual(["2026-03-08T07:30:00.000Z", "2026-03-09T06:30:00.000Z"]);
  });
  it("uses the weekday of the schedule's timezone, not of UTC", () => {
    // Monday 20:00 in Los Angeles is already Tuesday in UTC.
    const s: QueueSchedule = { timezone: "America/Los_Angeles", days: emptySchedule("x").days.map((_, d) => (d === 1 ? [{ time: "20:00" }] : [])) };
    expect(upcomingSlots(s, new Date("2026-11-14T00:00:00Z"), 7).map((x) => iso(x.at))).toEqual(["2026-11-17T04:00:00.000Z"]);
  });
});

describe("the next free slot", () => {
  const from = new Date("2026-11-13T17:00:00Z");
  const fb = { platform: "facebook", key: slotDestination({ platform: "facebook", accountId: "a1", pageId: "p1" }) };
  const ig = { platform: "instagram", key: slotDestination({ platform: "instagram", accountId: "a2" }) };
  const at = (s: string) => +new Date(s);
  it("is the first slot when nothing is scheduled", () => {
    expect(iso(nextFreeSlot(weekdays9and17(), [fb], [], from)!.at)).toBe("2026-11-13T22:00:00.000Z");
  });
  it("skips a slot one of the post's destinations already sits on", () => {
    const taken = [{ at: at("2026-11-13T22:00:00Z"), destination: fb.key }, { at: at("2026-11-16T14:00:00Z"), destination: ig.key }];
    expect(iso(nextFreeSlot(weekdays9and17(), [fb], taken, from)!.at)).toBe("2026-11-16T14:00:00.000Z");       // Instagram's post is not in Facebook's way
    expect(iso(nextFreeSlot(weekdays9and17(), [fb, ig], taken, from)!.at)).toBe("2026-11-16T22:00:00.000Z");   // both must be free
    expect(iso(nextFreeSlot(weekdays9and17(), [ig], taken, from)!.at)).toBe("2026-11-13T22:00:00.000Z");
  });
  it("a post a minute off the slot does not take it", () => {
    expect(iso(nextFreeSlot(weekdays9and17(), [fb], [{ at: at("2026-11-13T22:01:00Z"), destination: fb.key }], from)!.at)).toBe("2026-11-13T22:00:00.000Z");
  });
  it("a slot kept for some networks is only given to posts for those networks", () => {
    const s: QueueSchedule = { timezone: NY, days: emptySchedule(NY).days.map((_, d) => (d === 5 ? [{ time: "17:00", platforms: ["instagram"] as any }] : d === 1 ? [{ time: "09:00" }] : [])) };
    expect(iso(nextFreeSlot(s, [ig], [], from)!.at)).toBe("2026-11-13T22:00:00.000Z");
    expect(iso(nextFreeSlot(s, [fb], [], from)!.at)).toBe("2026-11-16T14:00:00.000Z");
    expect(iso(nextFreeSlot(s, [fb, ig], [], from)!.at)).toBe("2026-11-16T14:00:00.000Z");
    expect(slotTakes({ platforms: ["x"] }, "twitter")).toBe(true);
    expect(slotTakes({}, "tumblr")).toBe(true);
  });
  it("looks 60 days ahead and no further", () => {
    const monday9: QueueSchedule = { timezone: NY, days: emptySchedule(NY).days.map((_, d) => (d === 1 ? [{ time: "09:00" }] : [])) };
    const mondays = upcomingSlots(monday9, from);
    expect(mondays.length).toBeGreaterThanOrEqual(8);
    expect(+mondays[mondays.length - 1].at - +from).toBeLessThanOrEqual(61 * 86_400_000);
    expect(nextFreeSlot(monday9, [fb], mondays.map((m) => ({ at: +m.at, destination: fb.key })), from)).toBeNull();
    expect(nextFreeSlot(monday9, [fb], mondays.slice(0, -1).map((m) => ({ at: +m.at, destination: fb.key })), from)!.at).toEqual(mondays[mondays.length - 1].at);
  });
  it("says why there is no slot before looking for one", () => {
    expect(queueProblem(null, [fb])).toBe(NO_SCHEDULE);
    expect(queueProblem(emptySchedule(NY), [fb])).toBe(NO_SCHEDULE);
    expect(queueProblem(weekdays9and17(), [fb, ig])).toBeNull();
    const igOnly: QueueSchedule = { timezone: NY, days: emptySchedule(NY).days.map(() => [{ time: "09:00", platforms: ["instagram"] as any }]) };
    expect(queueProblem(igOnly, [fb, ig])).toMatch(/takes all of these accounts/);
    expect(queueProblem(igOnly, [ig])).toBeNull();
  });
  it("tells an account's Pages apart and treats X and twitter as one", () => {
    expect(slotDestination({ platform: "facebook", accountId: "a", pageId: "1" })).not.toBe(slotDestination({ platform: "facebook", accountId: "a", pageId: "2" }));
    expect(slotDestination({ platform: "twitter", accountId: "a" })).toBe(slotDestination({ platform: "x", accountId: "a" }));
  });
});

describe("what a schedule may hold", () => {
  it("accepts the presets and counts their times", () => {
    for (const p of QUEUE_PRESETS) expect(queueScheduleSchema.safeParse({ timezone: NY, days: p.days }).success).toBe(true);
    expect(slotCount({ timezone: NY, days: QUEUE_PRESETS[0].days })).toBe(10);
    expect(slotCount(null)).toBe(0);
  });
  it("refuses a bad time, a bad timezone, a duplicate time and a week that is not seven days", () => {
    const days = emptySchedule(NY).days;
    const bad = (d: unknown, timezone = NY) => queueScheduleSchema.safeParse({ timezone, days: d }).success;
    expect(bad(days.map(() => [{ time: "9:00" }]))).toBe(false);
    expect(bad(days.map(() => [{ time: "24:00" }]))).toBe(false);
    expect(bad(days, "Mars/Olympus")).toBe(false);
    expect(bad(days.map(() => [{ time: "09:00" }, { time: "09:00" }]))).toBe(false);
    expect(bad(days.map(() => [{ time: "09:00" }, { time: "09:00", platforms: ["facebook"] }]))).toBe(true); // one for every network, one kept for Facebook
    expect(bad(days.slice(0, 6))).toBe(false);
    expect(bad(days.map(() => [{ time: "09:00", platforms: ["myspace"] }]))).toBe(false);
  });
  it("Add to queue takes the composer's post without a time or a draft flag", () => {
    const post = { requestId: "6f1c1f0e-2c40-4d7a-9a55-0f3f5a1f0c11", text: "Roof done", destinations: [{ accountId: "a1", platform: "facebook", pageId: "p1" }] };
    expect(queueAddSchema.safeParse(post).success).toBe(true);
    expect(queueAddSchema.safeParse({ ...post, scheduledTime: "2026-11-20T10:00:00Z" }).success).toBe(false);
    expect(queueAddSchema.safeParse({ ...post, draft: true }).success).toBe(false);
  });
});
