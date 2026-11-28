import { describe, expect, it } from "vitest";
import { socialFeatureRefusal, socialOnlyPlan } from "./plan-features";

const ent = (over: Record<string, unknown> = {}) => ({ isPlatformAdmin: false, plan: null, alacarte: { active: [] }, social: { plan: "starter", pausedPlan: null, status: "active" }, ...over }) as any;

describe("social plan features on the server", () => {
  it("holds a social-only account to its plan", () => {
    expect(socialOnlyPlan(ent())).toBe("starter");
    expect(socialOnlyPlan(ent({ social: { plan: null, pausedPlan: "pro", status: "past_due" } }))).toBeNull();
  });
  it("does not hold a platform plan, the à la carte item or an admin to a social plan", () => {
    expect(socialOnlyPlan(ent({ isPlatformAdmin: true }))).toBeNull();
    expect(socialOnlyPlan(ent({ plan: "pro" }))).toBeNull();
    expect(socialOnlyPlan(ent({ alacarte: { active: [{ key: "social" }] } }))).toBeNull();
  });
  it("refuses the queue and many-brands posting on Starter, and nothing on Pro or Agency", () => {
    expect(socialFeatureRefusal("starter", "queue")).toBe("The posting schedule and queue come with the Pro plan. You are on Starter. Change your plan in Settings.");
    expect(socialFeatureRefusal("starter", "bulk")).toBe("Posting to many brands at once comes with the Pro plan. You are on Starter. Change your plan in Settings.");
    for (const plan of ["pro", "agency"] as const) for (const f of ["queue", "bulk"] as const) expect(socialFeatureRefusal(plan, f)).toBeNull();
    expect(socialFeatureRefusal(null, "queue")).toBeNull();
  });
});
