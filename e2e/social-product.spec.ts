import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { autoSchema } from "../shared/social";
import { nextFreeSlot, slotCount, upcomingSlots, type QueueSchedule } from "../shared/social-queue";
import { q } from "./db";

/**
 * End-to-end walkthrough of ConstructHUB Social on its own host (http://social.localhost:8159) against
 * the real dev server and the lane DB: the public pages, sign-up → email verification → the plan picker,
 * the welcome flow and brand creation, every suite view, the posting schedule, and the Starter brand
 * limit. Users are fresh per run (unique emails); verification links come from the dev email sink
 * (tmp/email-outbox.jsonl); plans are granted straight in the lane DB (no Stripe locally).
 *
 * Interactions that need a connected social account (Add to queue, the composer's draft/schedule/
 * duplicate/delete, a failed post's retry, the logs they leave) use the in-browser fixture client of
 * e2e/social-media.spec.ts: the whole /api/social surface is answered by the test, so no real social
 * network is ever contacted. Only the host's own account reads (billing, locations) pass through.
 */

const SOCIAL = "http://social.localhost:8159";
const MAIN = "http://localhost:8159";
const OUTBOX = path.join(process.cwd(), "tmp", "email-outbox.jsonl");
const PASSWORD = "social-product-walkthrough-1!";
const RUN = Date.now().toString(36);
const ANON = { cookies: [], origins: [] } as const;

/** pageerrors and failed API responses, collected over a whole walk and asserted at the end. */
function watch(page: Page): string[] {
  const problems: string[] = [];
  page.on("pageerror", (e) => problems.push(`pageerror: ${String((e as Error)?.message ?? e).slice(0, 200)}`));
  page.on("response", (r) => {
    if (r.status() >= 400 && r.url().includes("/api/")) problems.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
  });
  return problems;
}

/** The newest verification link the sink captured for `email` since `since` (ms), or null. */
function verifyLinkFor(email: string, since: number): string | null {
  let lines: string[];
  try {
    lines = fs.readFileSync(OUTBOX, "utf8").trim().split("\n");
  } catch {
    return null;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    let row: any;
    try {
      row = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!row.at || Date.parse(row.at) < since) break; // the file is append-ordered
    if (!(row.to ?? []).includes(email) || !String(row.subject ?? "").startsWith("Verify your email")) continue;
    const m = /href="(https?:\/\/[^"]*\/api\/auth\/verify-email\?token=[a-f0-9]{64})"/.exec(String(row.html ?? ""));
    if (m) return m[1];
  }
  return null;
}

async function pollVerifyLink(email: string, since: number): Promise<string> {
  let link: string | null = null;
  await expect.poll(() => (link = verifyLinkFor(email, since)), { timeout: 20_000 }).not.toBeNull();
  return link!;
}

async function signUpThroughUi(page: Page, user: { name: string; brand: string; email: string }) {
  await page.goto(`${SOCIAL}/auth?mode=signup`);
  await page.getByTestId("input-social-name").fill(user.name);
  await page.getByTestId("input-social-brand").fill(user.brand);
  await page.getByTestId("input-social-email").fill(user.email);
  await page.getByTestId("input-social-password").fill(PASSWORD);
  await page.getByTestId("button-social-auth-submit").click();
  await expect(page.getByTestId("note-social-verify")).toBeVisible();
}

/** Sign up over the API and open the verify link in the same context: it comes out signed in. */
async function createVerifiedUser(request: APIRequestContext, user: { name: string; brand: string; email: string }, statePath: string) {
  const since = Date.now();
  const res = await request.post(`${SOCIAL}/api/auth/signup`, {
    data: { email: user.email, password: PASSWORD, displayName: user.name, companyName: user.brand, next: "/" },
  });
  expect(res.ok(), `signup for ${user.email}: ${res.status()} ${await res.text()}`).toBe(true);
  const link = await pollVerifyLink(user.email, since);
  const verified = await request.get(link); // 302 → /?auth=verified, session cookie set
  expect(verified.ok(), `verify link for ${user.email}: ${verified.status()}`).toBe(true);
  await request.storageState({ path: statePath });
}

async function grantPlan(email: string, plan: "starter" | "pro" | "agency") {
  await q(
    `INSERT INTO social_subscriptions (user_id, plan, status, current_period_end)
     SELECT id, $2, 'active', now() + interval '30 days' FROM users WHERE email = $1
     ON CONFLICT (user_id) DO UPDATE SET plan = $2, status = 'active', current_period_end = EXCLUDED.current_period_end`,
    [email, plan],
  );
}

async function userIdFor(email: string): Promise<number> {
  const [row] = await q<{ id: number }>(`SELECT id FROM users WHERE email = $1`, [email]);
  return row.id;
}

async function signedInPage(browser: Browser, storageState: string) {
  const context = await browser.newContext({ storageState });
  return { context, page: await context.newPage() };
}

/** The rail on wide screens, the top tabs on phones — click whichever is shown (e2e/social-media.spec.ts). */
async function openView(page: Page, key: "overview" | "calendar" | "compose" | "posts" | "logs" | "accounts" | "auto" | "guides") {
  await page.getByTestId(`tool-rail-${key}`).or(page.getByTestId(`tool-tab-${key}`)).filter({ visible: true }).first().click();
  await expect(page).toHaveURL(new RegExp(`/social-media${key === "overview" ? "" : `/${key}`}(\\?|$)`));
}

// ── The fixture client ───────────────────────────────────────────────────────

const YT_STATUS = { configured: false, connected: false, needsReconnect: false, channel: null, connectedAt: null, lastError: null, limits: { perDay: 3, usedToday: 0, sharedLimitReached: false, maxBytes: 1, maxWaitingFiles: 1, fileTypes: [] } };

type FxPost = {
  id: string; state: string; due_at: string; scheduled_at: string | null;
  business_id: number; business_name: string; error: string | null;
  payload: { post: { content: { platform: string; text: string; mediaUrls: string[] } } };
};
type FxLog = {
  id: number; business_id: number; business_name: string | null; post_id: string | null; post_exists: boolean;
  account: string | null; platform: string | null; action: string; status: string; detail: string | null; created_at: string;
};

/**
 * A stateful /api/social fixture over one brand: a fake Outstand connection, a posting schedule with real
 * slot math (shared/social-queue), posts with real state transitions, and a log line for every action —
 * the browser contract of the suite with no network ever called. The host's own billing reads pass through
 * to the real server (the signed-in user really has a plan and the brand).
 */
async function fixtureSocial(page: Page, opts: { businessId: number; businessName: string; connected?: boolean; posts?: FxPost[] }) {
  const state = {
    connected: opts.connected ?? true,
    publishState: "queued", // what "Post now" yields; a test sets "failed" to force a failure
    accounts: [] as { id: string; platform: string; name: string }[],
    posts: [...(opts.posts ?? [])] as FxPost[],
    schedule: null as QueueSchedule | null,
    logs: [] as FxLog[],
  };
  if (state.connected) state.accounts = [{ id: "fx-x", platform: "twitter", name: opts.businessName }];
  let logId = 0;
  const log = (action: string, status: string, detail: string | null, post: FxPost | null = null) =>
    state.logs.unshift({
      id: ++logId, business_id: opts.businessId, business_name: opts.businessName,
      post_id: post?.id ?? null, post_exists: !!post && state.posts.some((p) => p.id === post.id),
      account: post ? opts.businessName : null, platform: post ? "twitter" : null,
      action, status, detail, created_at: new Date().toISOString(),
    });
  const dashboard = (stateFilter: string | null) => {
    const posts = stateFilter ? state.posts.filter((p) => p.state === stateFilter) : state.posts;
    return {
      connected: state.connected, provider: state.connected ? "outstand" : null,
      outstand: { networks: ["twitter"] }, native: null,
      accounts: state.accounts,
      defaults: state.accounts.map((a) => ({ accountId: a.id, platform: a.platform, privacy: "private", tiktokPublic: false, isBrandedContent: false, isYourBrand: false })),
      settings: autoSchema.parse({}),
      posts, total: posts.length,
      business: { business_name: opts.businessName },
    };
  };
  const mkPost = (body: any, postState: string, due: string): FxPost => ({
    id: crypto.randomUUID(), state: postState, due_at: due, scheduled_at: postState === "draft" ? null : due,
    business_id: opts.businessId, business_name: opts.businessName,
    error: postState === "failed" ? "The social network rejected the request" : null,
    payload: { post: { content: { platform: "twitter", text: body.tweaks?.twitter || body.text, mediaUrls: body.mediaUrls ?? [] } } },
  });
  await page.route("**/api/social**", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    // The social host's shell reads the real subscription: the user really has the plan and the brand.
    if (p.startsWith("/api/social/billing")) return route.continue();
    const body = req.method() === "GET" || req.method() === "DELETE" ? null : (() => { try { return req.postDataJSON(); } catch { return null; } })();
    const json = (data: any, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
    if (p === "/api/social/businesses") return json({ items: [{ id: opts.businessId, business_name: opts.businessName }], total: 1 });
    if (p === "/api/social" || p === "/api/social/calendar") return json(dashboard(url.searchParams.get("state")));
    if (p === "/api/social/youtube/status") return json(YT_STATUS);
    if (p === "/api/social/accounts") return json({ items: state.accounts, hasMore: false });
    if (p === "/api/social/accounts/health") return json([]);
    if (p === "/api/social/inbox/unread") return json({ unread: 0 });
    if (p === "/api/social/media" || p === "/api/social/sources") return json([]);
    if (p === "/api/social/queue" && req.method() === "GET") {
      const taken = state.posts.filter((x) => x.state === "queued" && x.scheduled_at).map((x) => +new Date(x.scheduled_at!));
      const slots = state.schedule && slotCount(state.schedule) ? upcomingSlots(state.schedule, Date.now(), 7) : [];
      const flag = (s: (typeof slots)[number]) => ({ at: s.at.toISOString(), time: s.time, platforms: s.platforms ?? null, free: !taken.includes(+s.at) });
      return json({
        schedule: state.schedule, timezone: state.schedule?.timezone ?? null,
        upcoming: slots.slice(0, 400).map(flag),
        next: slots.filter((s) => !taken.includes(+s.at)).slice(0, 3).map(flag),
      });
    }
    if (p === "/api/social/queue" && req.method() === "PUT") {
      state.schedule = body;
      log("queue.schedule_saved", "info", `${slotCount(state.schedule)} posting time${slotCount(state.schedule) === 1 ? "" : "s"} a week · ${state.schedule!.timezone}`);
      return json({ schedule: state.schedule });
    }
    if (p === "/api/social/queue/add") {
      const taken = state.posts
        .filter((x) => x.state === "queued" && x.scheduled_at)
        .map((x) => ({ at: +new Date(x.scheduled_at!), destination: String(x.payload.post.content.platform) }));
      const slot = nextFreeSlot(state.schedule!, body.destinations.map((d: any) => ({ platform: d.platform, key: d.accountId })), taken);
      if (!slot) return json({ message: "No posting schedule yet — add your posting times in Calendar first." }, 409);
      const post = mkPost(body, "queued", slot.at.toISOString());
      state.posts.unshift(post);
      log("post.queued", "ok", `Queued for ${slot.at.toISOString()}`, post);
      return json({ posts: [post], scheduledTime: slot.at.toISOString() }, 201);
    }
    if (p === "/api/social/posts" && req.method() === "POST") {
      const postState = body.draft ? "draft" : body.scheduledTime ? "queued" : state.publishState;
      const post = mkPost(body, postState, body.scheduledTime || new Date().toISOString());
      state.posts.unshift(post);
      log(postState === "draft" ? "post.created" : postState === "failed" ? "post.failed" : "post.scheduled", postState === "failed" ? "error" : "ok", null, post);
      return json({ posts: [post] });
    }
    if (p === "/api/social/outstand/connect") {
      state.connected = true;
      state.accounts = [{ id: "fx-x", platform: "twitter", name: opts.businessName }];
      log("account.connected", "ok", "X");
      return json({ authUrl: `/social-media/accounts?business=${opts.businessId}&connected=twitter` });
    }
    if (p === "/api/social/outstand/refresh") return json({ accounts: state.accounts });
    if (p === "/api/social/logs") {
      const status = url.searchParams.get("status") ?? "";
      const items = state.logs.filter((l) => !status || l.status === status);
      return json({ items, next: null });
    }
    const actionMatch = /^\/api\/social\/posts\/([0-9a-f-]{36})\/(action|duplicate|move)$/.exec(p);
    if (actionMatch) {
      const post = state.posts.find((x) => x.id === actionMatch[1]);
      if (!post) return json({ message: "Post not found" }, 404);
      if (actionMatch[2] === "duplicate") {
        log("post.duplicated", "ok", null, post);
        return json({ text: post.payload.post.content.text, tweaks: { twitter: post.payload.post.content.text }, destinations: dashboard(null).defaults, mediaUrls: post.payload.post.content.mediaUrls });
      }
      if (actionMatch[2] === "move") {
        post.scheduled_at = body.scheduledTime;
        post.due_at = body.scheduledTime;
        log("post.rescheduled", "ok", null, post);
        return json(post);
      }
      const action = body.action as string;
      if (action === "save") {
        post.payload.post.content.text = body.text;
        log("post.edited", "ok", null, post);
      } else if (action === "approve") {
        post.state = "queued";
        log("post.approved", "ok", null, post);
      } else if (action === "retry") {
        post.state = "queued";
        post.error = null;
        log("post.retried", "ok", "Attempt 2", post);
      } else if (action === "to_draft") {
        post.state = "draft";
        log("post.to_draft", "ok", "Moved back to drafts", post);
      } else if (action === "cancel") {
        post.state = "cancelled";
        log("post.cancelled", "ok", null, post);
      }
      return json(post);
    }
    const deleteMatch = /^\/api\/social\/posts\/([0-9a-f-]{36})$/.exec(p);
    if (deleteMatch && req.method() === "DELETE") {
      const post = state.posts.find((x) => x.id === deleteMatch[1]);
      state.posts = state.posts.filter((x) => x.id !== deleteMatch[1]);
      if (post) log("post.deleted", "ok", post.payload.post.content.text.slice(0, 80), null);
      return json({ ok: true });
    }
    return json([]);
  });
  return state;
}

// ── The walkthrough ──────────────────────────────────────────────────────────

const agency = { name: "Rae Owner", brand: `Rosewood Bakery ${RUN}`, email: `social-agency-${RUN}@example.invalid` };
const agencyState = path.join(os.tmpdir(), `social-product-agency-${RUN}.json`);
let agencyBrandId = 0;

test.beforeAll(async ({ request }) => {
  await createVerifiedUser(request, agency, agencyState);
  await grantPlan(agency.email, "agency");
});

/** The brand the walkthrough made; a test run on its own makes it over the real API first. */
async function ensureAgencyBrand(page: Page): Promise<number> {
  if (agencyBrandId) return agencyBrandId;
  const res = await page.context().request.post(`${SOCIAL}/api/locations`, { data: { businessName: agency.brand } });
  expect(res.ok(), `brand for the fixture tests: ${res.status()}`).toBe(true);
  agencyBrandId = (await res.json()).id;
  return agencyBrandId;
}

test("landing and pricing render with the three plans' prices", async ({ browser }) => {
  const context = await browser.newContext({ storageState: ANON });
  const page = await context.newPage();
  try {
    const problems = watch(page);
    await page.goto(`${SOCIAL}/`);
    await expect(page.getByTestId("text-social-hero")).toBeVisible();
    for (const [plan, price] of [["starter", "$19"], ["pro", "$79"], ["agency", "$449"]] as const)
      await expect(page.getByTestId(`price-${plan}`).first()).toHaveText(price);
    await page.goto(`${SOCIAL}/pricing`);
    await expect(page.getByTestId("text-social-pricing-title")).toBeVisible();
    for (const [plan, price] of [["starter", "$19"], ["pro", "$79"], ["agency", "$449"]] as const)
      await expect(page.getByTestId(`price-${plan}`).first()).toHaveText(price);
    expect(problems).toEqual([]);
  } finally {
    await context.close();
  }
});

test("sign-up verifies by email and lands on the plan picker while the account has no plan", async ({ browser }) => {
  const context = await browser.newContext({ storageState: ANON });
  const page = await context.newPage();
  try {
    const problems = watch(page);
    const user = { name: "Pat New", brand: `Newleaf Florist ${RUN}`, email: `social-fresh-${RUN}@example.invalid` };
    const since = Date.now();
    await signUpThroughUi(page, user);
    await page.goto(await pollVerifyLink(user.email, since));
    // Verified and signed in; with no plan every app path is the plan picker, never the app.
    await expect(page).toHaveURL(/\?auth=verified/);
    await expect(page.getByTestId("text-social-plans-title")).toHaveText("Choose a plan");
    for (const plan of ["starter", "pro", "agency"] as const) {
      await expect(page.getByTestId(`button-social-choose-${plan}`)).toBeVisible();
      await expect(page.getByTestId(`price-${plan}`)).toBeVisible();
    }
    await page.goto(`${SOCIAL}/welcome`);
    await expect(page.getByTestId("text-social-plans-title")).toHaveText("Choose a plan");
    expect(problems).toEqual([]);
  } finally {
    await context.close();
  }
});

test("welcome flow creates a brand and every suite view loads with no errors", async ({ browser }) => {
  const { context, page } = await signedInPage(browser, agencyState);
  try {
    const problems = watch(page);
    await page.goto(`${SOCIAL}/`);
    await expect(page).toHaveURL(/\/welcome/);
    await expect(page.getByTestId("text-social-welcome-title")).toHaveText("Get started");
    await page.getByTestId("input-brand-name").fill(agency.brand);
    await page.getByTestId("input-brand-kind").fill("Bakery");
    await page.getByTestId("button-brand-create").click();
    await expect(page.getByTestId("text-social-first-brand")).toContainText(agency.brand);
    const uid = await userIdFor(agency.email);
    const [brand] = await q<{ id: number }>(`SELECT id FROM business_locations WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [uid]);
    agencyBrandId = brand.id;

    // The posting schedule is real here (it needs no connected account): two slots on two weekdays.
    await page.goto(`${SOCIAL}/social-media/calendar?business=${agencyBrandId}`);
    await expect(page.getByRole("heading", { level: 1, name: "Calendar", exact: true })).toBeVisible();
    const panel = page.getByTestId("social-posting-schedule");
    const today = new Date().getDay();
    const other = (today + 2) % 7;
    await panel.getByTestId(`button-queue-add-${today}`).click();
    await panel.getByTestId(`input-queue-time-${today}`).fill("09:15");
    await panel.getByTestId(`button-queue-add-confirm-${today}`).click();
    await panel.getByTestId(`button-queue-add-${other}`).click();
    await panel.getByTestId(`input-queue-time-${other}`).fill("17:45");
    await panel.getByTestId(`button-queue-add-confirm-${other}`).click();
    await panel.getByTestId("button-queue-save").click();
    // Saved: the save row unmounts and the slots persist across a reload.
    await expect(panel.getByTestId("button-queue-save")).toHaveCount(0);
    await page.reload();
    await expect(panel.getByTestId(`queue-day-${today}`)).toContainText("9:15 AM");
    await expect(panel.getByTestId(`queue-day-${other}`)).toContainText("5:45 PM");

    const views: [string, string][] = [
      ["", "Overview"], ["/calendar", "Calendar"], ["/compose", "New post"], ["/posts", "Posts"],
      ["/analytics", "Analytics"], ["/inbox", "Inbox"], ["/accounts", "Accounts"], ["/auto", "Auto mode"], ["/guides", "Guides"],
    ];
    for (const [view, title] of views) {
      await page.goto(`${SOCIAL}/social-media${view}?business=${agencyBrandId}`);
      await expect(page.getByRole("heading", { level: 1, name: title, exact: true })).toBeVisible();
    }
    // Logs (real): the schedule save above is there.
    await page.goto(`${SOCIAL}/social-media/logs?business=${agencyBrandId}`);
    await expect(page.getByRole("heading", { level: 1, name: "Logs", exact: true })).toBeVisible();
    await expect(page.getByTestId("table-social-logs")).toContainText("Posting schedule saved");
    await expect(page.getByTestId("table-social-logs")).toContainText("2 posting times a week");

    // The host's own pages.
    await page.goto(`${SOCIAL}/brands`);
    await expect(page.getByTestId("text-social-brands-title")).toHaveText("Brands");
    await expect(page.getByTestId(`social-brand-${agencyBrandId}`)).toContainText(agency.brand);
    await page.goto(`${SOCIAL}/settings`);
    await expect(page.getByTestId("text-social-settings-title")).toHaveText("Settings");
    await page.goto(`${SOCIAL}/plans`);
    await expect(page.getByTestId("text-social-plans-title")).toBeVisible();
    expect(problems).toEqual([]);
  } finally {
    await context.close();
  }
});

test("Add to queue gives the post the next free slot of the posting schedule", async ({ browser }) => {
  const { context, page } = await signedInPage(browser, agencyState);
  try {
    const businessId = await ensureAgencyBrand(page);
    const fx = await fixtureSocial(page, { businessId, businessName: agency.brand });
    // One daily slot two hours from now, on the hour: the next free slot is unambiguous.
    const slotTime = new Date(Date.now() + 2 * 3_600_000);
    const hhmm = `${String(slotTime.getHours()).padStart(2, "0")}:00`;
    const day = slotTime.getDay();
    await page.goto(`${SOCIAL}/social-media/calendar?business=${businessId}`);
    const panel = page.getByTestId("social-posting-schedule");
    await panel.getByTestId(`button-queue-add-${day}`).click();
    await panel.getByTestId(`input-queue-time-${day}`).fill(hhmm);
    await panel.getByTestId(`button-queue-add-confirm-${day}`).click();
    await panel.getByTestId("button-queue-save").click();
    await expect(panel.getByTestId("button-queue-save")).toHaveCount(0);
    // The product's own slot math says which instant the post must take.
    const expected = nextFreeSlot(fx.schedule!, [{ platform: "twitter", key: "fx-x" }], []);
    expect(expected).not.toBeNull();

    await openView(page, "compose");
    await page.getByLabel("Post text", { exact: true }).fill("Queued fixture post");
    await page.getByTestId("button-add-to-queue").click();
    await expect(page).toHaveURL(/\/social-media\/posts\?/);
    await expect(page.getByText("Queued fixture post", { exact: true })).toBeVisible();
    const [queued] = fx.posts;
    expect(queued.state).toBe("queued");
    expect(queued.scheduled_at).toBe(expected!.at.toISOString());
  } finally {
    await context.close();
  }
});

test("composer: save a draft, schedule, duplicate, move to drafts, delete", async ({ browser }) => {
  const { context, page } = await signedInPage(browser, agencyState);
  try {
    const businessId = await ensureAgencyBrand(page);
    const fx = await fixtureSocial(page, { businessId, businessName: agency.brand });

    // Save a draft (a draft row renders its text in a textarea, so find it by the fixture's id).
    await page.goto(`${SOCIAL}/social-media/compose?business=${businessId}`);
    await page.getByLabel("Post text", { exact: true }).fill("A draft kept for later");
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect(page).toHaveURL(/\/social-media\/posts\?/);
    await expect.poll(() => fx.posts.length).toBe(1);
    const draft = fx.posts[0];
    expect(draft.state).toBe("draft");
    const draftEdit = page.getByTestId(`card-post-${draft.id}`).getByLabel(`Edit draft for ${agency.brand} · twitter`, { exact: true });
    await expect(draftEdit).toHaveValue("A draft kept for later");

    // Schedule a post.
    await openView(page, "compose");
    await page.getByLabel("Post text", { exact: true }).fill("Scheduled fixture post");
    await page.getByLabel("Schedule time", { exact: true }).fill("2030-10-05T10:00");
    await page.getByRole("button", { name: "Schedule post", exact: true }).click();
    await expect(page.getByText("Scheduled fixture post", { exact: true })).toBeVisible();
    const scheduled = fx.posts.find((p) => p.payload.post.content.text === "Scheduled fixture post")!;
    expect(scheduled.state).toBe("queued");
    expect(scheduled.scheduled_at).toBe(new Date("2030-10-05T10:00").toISOString());

    // Duplicate opens a copy in the composer.
    await page.getByTestId(`button-post-duplicate-${scheduled.id}`).click();
    await expect(page).toHaveURL(/\/social-media\/compose\?/);
    await expect(page.getByLabel("Post text", { exact: true })).toHaveValue("Scheduled fixture post");

    // The scheduled post moves back to drafts.
    await openView(page, "posts");
    await page.getByTestId(`button-post-to-draft-${scheduled.id}`).click();
    await expect(page.getByTestId(`card-post-${scheduled.id}`).getByLabel(`Edit draft for ${agency.brand} · twitter`, { exact: true })).toHaveValue("Scheduled fixture post");
    expect(fx.posts.find((p) => p.id === scheduled.id)!.state).toBe("draft");

    // The first draft is deleted after the dialog confirms.
    await page.getByTestId(`button-post-delete-${draft.id}`).click();
    await page.getByTestId(`button-post-confirm-${draft.id}`).click();
    await expect(page.getByTestId(`card-post-${draft.id}`)).toHaveCount(0);
    expect(fx.posts.some((p) => p.id === draft.id)).toBe(false);
  } finally {
    await context.close();
  }
});

test("a failed post is retried from the posts list", async ({ browser }) => {
  const { context, page } = await signedInPage(browser, agencyState);
  try {
    const businessId = await ensureAgencyBrand(page);
    const fx = await fixtureSocial(page, { businessId, businessName: agency.brand, connected: false });

    // Connect a fake account: the fixture's sign-in sends the browser straight back, connected
    // (the e2e/social-media.spec.ts pattern — no network is contacted).
    await page.goto(`${SOCIAL}/social-media/accounts?business=${businessId}`);
    await expect(page.getByTestId("social-connect")).toBeVisible();
    await page.getByTestId("network-twitter").getByRole("button", { name: "Connect", exact: true }).click();
    await expect(page.getByTestId("network-twitter").getByText(agency.brand, { exact: true })).toBeVisible();

    // The network refuses the post: it lands as failed with the reason shown.
    fx.publishState = "failed";
    await openView(page, "compose");
    await page.getByLabel("Post text", { exact: true }).fill("A post the network refuses");
    await page.getByRole("button", { name: "Post now", exact: true }).click();
    await expect(page).toHaveURL(/\/social-media\/posts\?/);
    const failed = fx.posts[0];
    expect(failed.state).toBe("failed");
    const card = page.getByTestId(`card-post-${failed.id}`);
    await expect(card).toContainText("Failed");
    await expect(card).toContainText("The social network rejected the request");

    // Retry sends it again: the action goes out and the post is queued once more.
    const retried = page.waitForRequest((r) => r.url().includes(`/api/social/posts/${failed.id}/action`) && r.method() === "POST");
    await page.getByTestId(`button-post-retry-${failed.id}`).click();
    expect((await retried).postDataJSON()).toMatchObject({ action: "retry" });
    await expect(card).toContainText("Scheduled");
    expect(fx.posts[0].state).toBe("queued");
  } finally {
    await context.close();
  }
});

test("the logs view lists what happened, newest first", async ({ browser }) => {
  const { context, page } = await signedInPage(browser, agencyState);
  try {
    const businessId = await ensureAgencyBrand(page);
    const fx = await fixtureSocial(page, { businessId, businessName: agency.brand });

    // Three real UI actions: save a schedule, save a draft, delete the draft.
    await page.goto(`${SOCIAL}/social-media/calendar?business=${businessId}`);
    const panel = page.getByTestId("social-posting-schedule");
    await panel.getByTestId("button-queue-preset-daily-1").click();
    await panel.getByTestId("button-queue-save").click();
    await expect(panel.getByTestId("button-queue-save")).toHaveCount(0);
    await openView(page, "compose");
    await page.getByLabel("Post text", { exact: true }).fill("A draft the log remembers");
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect(page).toHaveURL(/\/social-media\/posts\?/);
    await expect.poll(() => fx.posts.length).toBe(1);
    const draftId = fx.posts[0].id;
    await page.getByTestId(`button-post-delete-${draftId}`).click();
    await page.getByTestId(`button-post-confirm-${draftId}`).click();
    await expect(page.getByTestId(`card-post-${draftId}`)).toHaveCount(0);

    await openView(page, "logs");
    const table = page.getByTestId("table-social-logs");
    await expect(table).toContainText("Post deleted");
    await expect(table).toContainText("Draft saved");
    await expect(table).toContainText("Posting schedule saved");
    // Newest first: the deletion is the first row.
    await expect(table.locator("tbody tr").first()).toContainText("Post deleted");
  } finally {
    await context.close();
  }
});

test("a Starter plan covers one brand and says so when it is full", async ({ browser, request }) => {
  const starter = { name: "Sam Small", brand: `Pebble Pottery ${RUN}`, email: `social-starter-${RUN}@example.invalid` };
  const starterState = path.join(os.tmpdir(), `social-product-starter-${RUN}.json`);
  await createVerifiedUser(request, starter, starterState);
  await grantPlan(starter.email, "starter");
  const { context, page } = await signedInPage(browser, starterState);
  try {
    const problems = watch(page);
    await page.goto(`${SOCIAL}/`);
    await expect(page.getByTestId("text-social-welcome-title")).toHaveText("Get started");
    await page.getByTestId("input-brand-name").fill(starter.brand);
    await page.getByTestId("button-brand-create").click();
    await expect(page.getByTestId("text-social-first-brand")).toContainText(starter.brand);

    await page.goto(`${SOCIAL}/brands`);
    await expect(page.getByTestId("text-social-brands-usage")).toHaveText("1 of 1 brand in use.");
    const full = page.getByTestId("text-social-brands-full");
    await expect(full).toContainText("Your Starter plan covers 1 brand");
    await expect(full.getByRole("link", { name: "move to Pro" })).toBeVisible();
    await expect(page.getByTestId("form-social-brand")).toHaveCount(0);

    // The server refuses too, with the same plain message.
    const refused = await page.evaluate(async () => {
      const r = await fetch("/api/locations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ businessName: "Second Brand" }),
      });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    });
    expect(refused.status).toBe(403);
    expect(String(refused.body.message)).toContain("Your Starter plan covers 1 brand");
    expect(problems.filter((p) => !p.startsWith("403 POST /api/locations"))).toEqual([]);
  } finally {
    await context.close();
  }
});

test("a path the social host does not have opens the same path on the main site", async ({ browser }) => {
  const context = await browser.newContext({ storageState: ANON });
  const page = await context.newPage();
  try {
    await page.goto(`${SOCIAL}/terms`);
    await expect(page).toHaveURL(new RegExp(`^${MAIN}/terms`));
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("landing, pricing, overview and compose fit a 390px phone viewport", async ({ browser }) => {
  const noHorizontalScroll = async (page: Page) => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  };
  const anon = await browser.newContext({ storageState: ANON, viewport: { width: 390, height: 844 } });
  try {
    const page = await anon.newPage();
    await page.goto(`${SOCIAL}/`);
    await expect(page.getByTestId("text-social-hero")).toBeVisible();
    await noHorizontalScroll(page);
    await page.goto(`${SOCIAL}/pricing`);
    await expect(page.getByTestId("text-social-pricing-title")).toBeVisible();
    await noHorizontalScroll(page);
  } finally {
    await anon.close();
  }
  const { context, page } = await signedInPage(browser, agencyState);
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const businessId = await ensureAgencyBrand(page);
    await page.goto(`${SOCIAL}/social-media?business=${businessId}`);
    await expect(page.getByRole("heading", { level: 1, name: "Overview", exact: true })).toBeVisible();
    await noHorizontalScroll(page);
    await page.goto(`${SOCIAL}/social-media/compose?business=${businessId}`);
    await expect(page.getByRole("heading", { level: 1, name: "New post", exact: true })).toBeVisible();
    await noHorizontalScroll(page);
  } finally {
    await context.close();
  }
});
