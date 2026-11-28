/** ConstructHUB Direct — LinkedIn (server/social/native-nets.ts): the switch, sign-in, refresh, the Pages a member
 * administers, text / photo / multi-photo / video posts, statistics, comments and deleting, against a fake LinkedIn.
 * Pure: no database (the NativeClient part answers the pool itself). */
import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { pool } from "../db";
import { encryptToken } from "../gbp/token-crypto";
import { postPayload, socialLimits } from "../../shared/social";
import { accountStats, clearInsightsCache, comments, deletePost, postStats } from "./insights";
import { NativeClient, nativeNetworks } from "./native";
import {
  linkedinAddComment, linkedinAuthor, linkedinAuthorOf, linkedinComments, linkedinDelete, linkedinDeleteComment, linkedinImage, linkedinPages, linkedinPageStats, linkedinPlan,
  linkedinPostStats, linkedinText, netAuthUrl, netConfigured, netDeps, netExchange, netPublish, netRead, netRefresh, needsRefresh, netScopes,
} from "./native-nets";

vi.mock("../ops/issues", () => ({ recordFailure: vi.fn(async () => {}) }));
const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const created = (id: string) => new Response(null, { status: 201, headers: { "x-restli-id": id } });
const ENV = { SOCIAL_LINKEDIN_CLIENT_ID: "86abcdefgh1234", SOCIAL_LINKEDIN_CLIENT_SECRET: "li-secret-0123456789" } as any;
const realHttp = netDeps.http, realMedia = netDeps.mediaHttp;
afterEach(() => { netDeps.http = realHttp; netDeps.mediaHttp = realMedia; netDeps.env = () => process.env; netDeps.now = () => Date.now(); clearInsightsCache(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
type Call = { url: URL; body: any; init: any; raw: string };
function fake(answer: (c: Call) => unknown, env: Record<string, string> = {}) {
  const calls: Call[] = [];
  netDeps.env = () => ({ ...ENV, ...env });
  netDeps.http = (async (u: any, init: any) => {
    const url = new URL(String(u));
    const raw = init?.body;
    const body = raw instanceof URLSearchParams ? Object.fromEntries(raw) : typeof raw === "string" ? JSON.parse(raw) : undefined;
    const c = { url, body, init, raw: String(u) };
    calls.push(c);
    const r = answer(c);
    return r instanceof Response ? r : ok(r);
  }) as any;
  return calls;
}
const png = (width = 8, height = 8) => sharp({ create: { width, height, channels: 3, background: { r: 200, g: 30, b: 30 } } }).png().toBuffer();

describe("the switch and the sign-in", () => {
  it("stays dark until both keys are installed", () => {
    expect(netConfigured("linkedin", {} as any)).toBe(false);
    expect(netConfigured("linkedin", { SOCIAL_LINKEDIN_CLIENT_ID: "86abcdefgh1234" } as any)).toBe(false);
    expect(netConfigured("linkedin", ENV)).toBe(true);
    expect(nativeNetworks({} as any)).not.toContain("linkedin");
    expect(nativeNetworks(ENV)).toEqual(["linkedin"]);
  });
  it("sends the member to LinkedIn with our callback and the kit's five scopes (more only when the owner adds them)", () => {
    netDeps.env = () => ENV;
    const u = new URL(netAuthUrl("linkedin", "st"));
    expect(`${u.origin}${u.pathname}`).toBe("https://www.linkedin.com/oauth/v2/authorization");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ response_type: "code", client_id: "86abcdefgh1234", state: "st",
      scope: "w_member_social w_organization_social r_organization_social rw_organization_admin r_basicprofile" });
    expect(u.searchParams.get("redirect_uri")).toMatch(/\/api\/social\/native\/linkedin\/callback$/);
    netDeps.env = () => ({ ...ENV, SOCIAL_LINKEDIN_EXTRA_SCOPES: "r_organization_social_feed, w_organization_social_feed DROP TABLE" });
    expect(netScopes("linkedin").slice(5)).toEqual(["r_organization_social_feed", "w_organization_social_feed"]);
  });
  it("exchanges the code, reads who signed in with r_basicprofile, and refuses a grant that cannot post", async () => {
    const calls = fake(({ url }) => url.pathname === "/oauth/v2/accessToken"
      ? { access_token: "AT", expires_in: 5184000, refresh_token: "RT", refresh_token_expires_in: 31536000, scope: "r_basicprofile w_member_social w_organization_social" }
      : { id: "yrZCpj2Z12", localizedFirstName: "Dana", localizedLastName: "Reyes", vanityName: "danareyes" });
    netDeps.now = () => 1_800_000_000_000;
    expect(await netExchange("linkedin", "code")).toEqual({ externalId: "yrZCpj2Z12", name: "Dana Reyes", picture: null, token: "AT", refresh: "RT",
      expiresAt: new Date(1_800_000_000_000 + 5184000_000), scopes: ["r_basicprofile", "w_member_social", "w_organization_social"] });
    expect(calls[0].body).toMatchObject({ grant_type: "authorization_code", code: "code", client_id: "86abcdefgh1234", client_secret: "li-secret-0123456789" });
    expect(calls[0].body.redirect_uri).toMatch(/\/api\/social\/native\/linkedin\/callback$/);
    expect(calls[1].raw).toBe("https://api.linkedin.com/v2/me");
    expect(calls[1].init.headers).toMatchObject({ Authorization: "Bearer AT", "X-Restli-Protocol-Version": "2.0.0" });
    expect(calls[1].init.headers["LinkedIn-Version"]).toBeUndefined();   // /v2 is not versioned
    fake(() => ({ access_token: "AT", scope: "r_basicprofile" }));
    await expect(netExchange("linkedin", "code")).rejects.toThrow(/didn't allow posting/);
    fake(() => ok({ error: "invalid_request", error_description: "secret-do-not-show" }, 400));
    await expect(netExchange("linkedin", "code")).rejects.toThrow(/^LinkedIn refused the sign-in; reconnect the account$/);
  });
  it("renews with a refresh token when LinkedIn issued one; without one the token is used to its last day, then reconnect", async () => {
    expect(needsRefresh("linkedin", new Date(Date.now() + 6 * 86_400_000))).toBe(true);
    expect(needsRefresh("linkedin", new Date(Date.now() + 30 * 86_400_000))).toBe(false);
    const calls = fake(() => ({ access_token: "AT2", expires_in: 5184000 }));
    expect(await netRefresh("linkedin", "AT", "RT")).toMatchObject({ token: "AT2", refresh: "RT" });
    expect(calls[0].body).toMatchObject({ grant_type: "refresh_token", refresh_token: "RT", client_id: "86abcdefgh1234" });
    fake(() => ({ access_token: "AT3", refresh_token: "RT3", expires_in: 5184000 }));
    expect((await netRefresh("linkedin", "AT", "RT")).refresh).toBe("RT3");
    const none = fake(() => { throw new Error("nothing to call"); });
    const until = new Date(Date.now() + 3 * 86_400_000);
    expect(await netRefresh("linkedin", "AT", null, until)).toEqual({ token: "AT", expiresAt: until, refresh: null });
    await expect(netRefresh("linkedin", "AT", null, new Date(Date.now() - 1000))).rejects.toMatchObject({ reconnect: true });
    expect(none).toHaveLength(0);
    fake(() => ok({ error: "invalid_request" }, 400));
    await expect(netRefresh("linkedin", "AT", "dead")).rejects.toMatchObject({ reconnect: true });
  });
  it("lists the Pages the member administers, one name at a time (no BATCH_GET in the Development tier)", async () => {
    const calls = fake(({ url }) => url.pathname === "/rest/organizationAcls"
      ? { elements: [{ organization: "urn:li:organization:2414183", role: "ADMINISTRATOR", state: "APPROVED" }, { organizationTarget: "urn:li:organization:5515715" }, { organization: "urn:li:organizationBrand:9" }] }
      : url.pathname === "/rest/organizations/2414183" ? { localizedName: "Summit Roofing" } : ok({ status: 403, message: "no" }, 403));
    expect(await linkedinPages("AT")).toEqual([{ id: "2414183", name: "Summit Roofing" }, { id: "5515715", name: "LinkedIn Page 5515715" }]);
    expect(calls[0].raw).toBe("https://api.linkedin.com/rest/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&count=100&start=0");
    expect(calls[0].init.headers).toMatchObject({ "LinkedIn-Version": "202610", "X-Restli-Protocol-Version": "2.0.0" });
    const later = fake(() => ({ elements: [] }), { LINKEDIN_API_VERSION: "202702" });
    expect(await linkedinPages("AT")).toEqual([]);
    expect(later[0].init.headers["LinkedIn-Version"]).toBe("202702");
  });
});

describe("what LinkedIn receives", () => {
  it("3,000 characters; text, one photo, up to 20 photos, or one video", () => {
    expect(socialLimits.linkedin).toBe(3000);
    expect(linkedinPlan("Hi", [])).toEqual({ kind: "text" });
    expect(linkedinPlan("", ["https://x.us/a.jpg"])).toEqual({ kind: "image", url: "https://x.us/a.jpg" });
    expect(linkedinPlan("Hi", ["https://x.us/a.jpg", "https://x.us/b.png"])).toEqual({ kind: "images", urls: ["https://x.us/a.jpg", "https://x.us/b.png"] });
    expect(linkedinPlan("Hi", ["https://x.us/a.mp4"])).toEqual({ kind: "video", url: "https://x.us/a.mp4" });
    expect(() => linkedinPlan("x".repeat(3001), [])).toThrow(/3,000/);
    expect(() => linkedinPlan(" ", [])).toThrow(/needs text/);
    expect(() => linkedinPlan("x", ["https://x.us/a.mp4", "https://x.us/b.jpg"])).toThrow(/one video/);
    expect(() => linkedinPlan("x", Array.from({ length: 21 }, (_, i) => `https://x.us/${i}.jpg`))).toThrow(/20 photos/);
  });
  it("escapes the little-text reserved characters and leaves a #hashtag to become one", () => {
    expect(linkedinText("New roof (metal) for *Dana* — 50% off_today #roofing #1 # alone a\\b")).toBe("New roof \\(metal\\) for \\*Dana\\* — 50% off\\_today #roofing #1 \\# alone a\\\\b");
    expect(linkedinText("mail@x.us [link] {a|b} <i> ~")).toBe("mail\\@x.us \\[link\\] \\{a\\|b\\} \\<i\\> \\~");
  });
  it("posts as the chosen Page, else as the member; a made-up Page id is refused", () => {
    expect(linkedinAuthor("yrZCpj2Z12", undefined)).toBe("urn:li:person:yrZCpj2Z12");
    expect(linkedinAuthor("yrZCpj2Z12", "2414183")).toBe("urn:li:organization:2414183");
    expect(() => linkedinAuthor("yrZCpj2Z12", "urn:li:person:x")).toThrow(/Choose your profile/);
    expect(postPayload({ accountId: "a", platform: "linkedin", pageId: "2414183" } as any, "Hi", []).post.target).toEqual({ targetType: "linkedin", pageId: "2414183" });
    expect(linkedinAuthorOf("urn:li:organization:1")).toBe("urn:li:organization:1");
    expect(linkedinAuthorOf(JSON.stringify({ video: "urn:li:video:V", author: "urn:li:person:p", text: "t" }))).toBe("urn:li:person:p");
    expect(linkedinAuthorOf("garbage")).toBeNull();
  });
  it("re-encodes what the Images API refuses (WebP) and passes JPG / PNG through", async () => {
    const p = await png();
    expect((await linkedinImage(p)).type).toBe("image/png");
    expect((await linkedinImage(await sharp(p).webp().toBuffer())).type).toBe("image/jpeg");
    await expect(linkedinImage(Buffer.from("not an image"))).rejects.toThrow(/couldn't read that image/);
  });
});

describe("publishing", () => {
  it("a text post as a Page: one POST /rest/posts, published at once with its link from x-restli-id", async () => {
    const calls = fake(() => created("urn:li:share:6844785523593134080"));
    expect(await netPublish("linkedin", "yrZCpj2Z12", "AT", "New roof (done) #roofing", [], { pageId: "2414183" })).toEqual({
      stage: "published", container: "urn:li:organization:2414183", external: "urn:li:share:6844785523593134080", url: "https://www.linkedin.com/feed/update/urn:li:share:6844785523593134080/" });
    expect(calls).toHaveLength(1);
    expect(calls[0].raw).toBe("https://api.linkedin.com/rest/posts");
    expect(calls[0].init.headers).toMatchObject({ Authorization: "Bearer AT", "LinkedIn-Version": "202610", "X-Restli-Protocol-Version": "2.0.0", "Content-Type": "application/json" });
    expect(calls[0].body).toEqual({ author: "urn:li:organization:2414183", commentary: "New roof \\(done\\) #roofing", visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] }, lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false });
  });
  it("one photo as the member, several as a multi-image post: each registered, PUT with the bearer, then referenced by URN", async () => {
    const file = await png();
    netDeps.mediaHttp = (async () => new Response(new Uint8Array(file))) as any;
    let n = 0;
    const calls = fake(({ url, init }) => {
      if (url.pathname === "/rest/images") return { value: { uploadUrl: `https://www.linkedin.com/dms-uploads/IMG${++n}/uploaded-image/0?ut=1`, image: `urn:li:image:IMG${n}`, uploadUrlExpiresAt: 1 } };
      if (init.method === "PUT") return new Response(null, { status: 201 });
      return created("urn:li:ugcPost:7000000000000000001");
    });
    const one = await netPublish("linkedin", "yrZCpj2Z12", "AT", "Before", ["https://constructhub.us/api/files/social/t/media.png"], {});
    expect(one).toMatchObject({ stage: "published", container: "urn:li:person:yrZCpj2Z12", url: "https://www.linkedin.com/feed/update/urn:li:ugcPost:7000000000000000001/" });
    expect(calls[0].body).toEqual({ initializeUploadRequest: { owner: "urn:li:person:yrZCpj2Z12" } });
    expect(calls[1].init).toMatchObject({ method: "PUT", headers: { "Content-Type": "image/png", Authorization: "Bearer AT" } });
    expect(calls[2].body.content).toEqual({ media: { id: "urn:li:image:IMG1" } });
    calls.length = 0;
    await netPublish("linkedin", "yrZCpj2Z12", "AT", "Before and after", ["https://x.us/a.png", "https://x.us/b.png"], { pageId: "2414183" });
    expect(calls.filter((c) => c.url.pathname === "/rest/images").map((c) => c.body.initializeUploadRequest.owner)).toEqual(["urn:li:organization:2414183", "urn:li:organization:2414183"]);
    expect(calls[calls.length - 1].body.content).toEqual({ multiImage: { images: [{ id: "urn:li:image:IMG2" }, { id: "urn:li:image:IMG3" }] } });
  });
  it("a video: parts PUT without the bearer, ETags finalize it, and the post is created only once LinkedIn has processed it", async () => {
    const file = Buffer.alloc(5_000_000, 7);
    netDeps.mediaHttp = (async () => new Response(new Uint8Array(file))) as any;
    let status = "PROCESSING";
    const puts: number[] = [];
    const calls = fake(({ url, init, body }) => {
      if (url.pathname === "/rest/videos" && url.searchParams.get("action") === "initializeUpload") {
        expect(body).toEqual({ initializeUploadRequest: { owner: "urn:li:organization:2414183", fileSizeBytes: 5_000_000, uploadCaptions: false, uploadThumbnail: false } });
        return { value: { video: "urn:li:video:C5505AQH", uploadToken: "", uploadInstructions: [
          { uploadUrl: "https://www.linkedin.com/dms-uploads/C5505AQH/uploadedVideo?p=1", firstByte: 0, lastByte: 4194303 },
          { uploadUrl: "https://www.linkedin.com/dms-uploads/C5505AQH/uploadedVideo?p=2", firstByte: 4194304, lastByte: 8388607 }] } };
      }
      if (init.method === "PUT") { puts.push(init.body.length); expect(init.headers.Authorization).toBeUndefined(); return new Response(null, { status: 200, headers: { etag: `"part-${puts.length}"` } }); }
      if (url.pathname === "/rest/videos") return {};
      if (url.pathname.startsWith("/rest/videos/")) return status === "PROCESSING_FAILED" ? { status, processingFailureReason: "file too short" } : { status };
      return created("urn:li:ugcPost:7000000000000000002");
    });
    const plan = await netPublish("linkedin", "yrZCpj2Z12", "AT", "Walkthrough\nof the new roof", ["https://x.us/tour.mp4"], { pageId: "2414183" });
    expect(puts).toEqual([4194304, 5_000_000 - 4194304]);
    expect(calls.find((c) => c.url.searchParams.get("action") === "finalizeUpload")!.body).toEqual({ finalizeUploadRequest: { video: "urn:li:video:C5505AQH", uploadToken: "", uploadedPartIds: ["part-1", "part-2"] } });
    expect(plan.stage).toBe("li_video");
    expect(JSON.parse(plan.container!)).toEqual({ video: "urn:li:video:C5505AQH", author: "urn:li:organization:2414183", text: "Walkthrough\nof the new roof" });
    expect(calls.some((c) => c.url.pathname === "/rest/posts")).toBe(false);
    expect(await netRead("linkedin", "yrZCpj2Z12", "AT", "li_video", plan.container!)).toEqual({ state: "submitted" });
    expect(calls[calls.length - 1].raw).toBe("https://api.linkedin.com/rest/videos/urn%3Ali%3Avideo%3AC5505AQH");
    status = "AVAILABLE";
    // AVAILABLE does not post by itself: the read reports readiness (li_posting), and the caller persists that stage first.
    expect(await netRead("linkedin", "yrZCpj2Z12", "AT", "li_video", plan.container!)).toEqual({ state: "submitted", stage: "li_posting" });
    expect(calls.some((c) => c.url.pathname === "/rest/posts")).toBe(false);
    expect(await netRead("linkedin", "yrZCpj2Z12", "AT", "li_posting", plan.container!)).toEqual({ state: "published", external: "urn:li:ugcPost:7000000000000000002", url: "https://www.linkedin.com/feed/update/urn:li:ugcPost:7000000000000000002/" });
    expect(calls.filter((c) => c.url.pathname === "/rest/posts")).toHaveLength(1);
    expect(calls[calls.length - 1].body).toMatchObject({ author: "urn:li:organization:2414183", commentary: "Walkthrough\nof the new roof", content: { media: { title: "Walkthrough", id: "urn:li:video:C5505AQH" } } });
    status = "PROCESSING_FAILED";
    expect(await netRead("linkedin", "yrZCpj2Z12", "AT", "li_video", plan.container!)).toEqual({ state: "failed", error: "LinkedIn couldn't process the video: file too short" });
    expect(await netRead("linkedin", "yrZCpj2Z12", "AT", "li_video", "not json")).toMatchObject({ state: "failed" });
  });
  it("maps LinkedIn's answers: expired token → reconnect, rate limit → retry, not an admin → told so, no id → not confirmed", async () => {
    fake(() => ok({ status: 401, message: "The token used in the request has expired" }, 401));
    await expect(netPublish("linkedin", "m", "AT", "Hi", [], {})).rejects.toMatchObject({ reconnect: true });
    fake(() => ok({ status: 429, message: "throttled" }, 429));
    await expect(netPublish("linkedin", "m", "AT", "Hi", [], {})).rejects.toMatchObject({ status: 429 });
    fake(() => ok({ status: 403, message: "ACCESS_DENIED" }, 403));
    await expect(netPublish("linkedin", "m", "AT", "Hi", [], { pageId: "1" })).rejects.toThrow(/admin of the Page/);
    fake(() => ok({ status: 422, message: "Content is a duplicate of urn:li:share:1" }, 422));
    await expect(netPublish("linkedin", "m", "AT", "Hi", [], {})).rejects.toThrow("LinkedIn refused it: Content is a duplicate of urn:li:share:1");
    fake(() => new Response(null, { status: 201 }));
    await expect(netPublish("linkedin", "m", "AT", "Hi", [], {})).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/did not confirm the post/) });
    const none = fake(() => { throw new Error("nothing to call"); });
    await expect(netPublish("linkedin", "m", "AT", "x".repeat(3001), [], {})).rejects.toThrow(/3,000/);
    expect(none).toHaveLength(0);
  });
  it("an upload address that is not LinkedIn's never gets the file or the token", async () => {
    netDeps.mediaHttp = (async () => new Response(new Uint8Array(await png()))) as any;
    const calls = fake(() => ({ value: { uploadUrl: "https://evil.example/upload", image: "urn:li:image:X" } }));
    await expect(netPublish("linkedin", "m", "AT", "Hi", ["https://x.us/a.png"], {})).rejects.toThrow(/unusable upload address/);
    expect(calls.some((c) => c.url.host === "evil.example")).toBe(false);
  });
});

describe("deleting, statistics and comments", () => {
  it("deletes a post by its encoded URN and refuses anything that is not one", async () => {
    const calls = fake(() => new Response(null, { status: 204 }));
    await linkedinDelete("AT", "urn:li:share:6844785523593134080");
    expect(calls[0].raw).toBe("https://api.linkedin.com/rest/posts/urn%3Ali%3Ashare%3A6844785523593134080");
    expect(calls[0].init).toMatchObject({ method: "DELETE", headers: { "X-RestLi-Method": "DELETE" } });
    await expect(linkedinDelete("AT", "urn:li:person:x")).rejects.toThrow(/isn't a LinkedIn post/);
  });
  it("a Page's followers, gain, impressions and engagement over the period; a statistic LinkedIn withholds is null", async () => {
    netDeps.now = () => 1_800_000_000_000;
    const calls = fake(({ url }) => {
      if (url.pathname.startsWith("/rest/networkSizes/")) return { firstDegreeSize: 219 };
      if (url.pathname === "/rest/organizationalEntityFollowerStatistics") return { elements: [{ followerGains: { organicFollowerGain: 3, paidFollowerGain: 1 } }, { followerGains: { organicFollowerGain: 2, paidFollowerGain: 0 } }] };
      return ok({ status: 403, message: "no" }, 403);
    });
    expect(await linkedinPageStats("AT", "2414183", 7)).toEqual({ followers: 219, gained: 6, views: null, engagement: null });
    expect(calls.map((c) => c.raw)).toEqual(expect.arrayContaining([
      "https://api.linkedin.com/rest/networkSizes/urn%3Ali%3Aorganization%3A2414183?edgeType=COMPANY_FOLLOWED_BY_MEMBER",
      `https://api.linkedin.com/rest/organizationalEntityFollowerStatistics?q=organizationalEntity&organizationalEntity=urn%3Ali%3Aorganization%3A2414183&timeIntervals=(timeRange:(start:${1_800_000_000_000 - 7 * 86_400_000},end:1800000000000),timeGranularityType:DAY)`]));
    fake(() => ({ elements: [{ totalShareStatistics: { impressionCount: 90, uniqueImpressionsCount: 70, clickCount: 4, likeCount: 5, commentCount: 2, shareCount: 1, engagement: 0.1 } }] }));
    expect(await linkedinPageStats("AT", "2414183", 28)).toMatchObject({ views: 90, engagement: 12 });
  });
  it("a Page post's numbers by share or ugcPost URN; none for a post on the member's own profile", async () => {
    const calls = fake(() => ({ elements: [{ totalShareStatistics: { impressionCount: 40, uniqueImpressionsCount: 31, clickCount: 2, likeCount: 5, commentCount: 1, shareCount: 0 } }] }));
    expect(await linkedinPostStats("AT", "urn:li:organization:2414183", "urn:li:ugcPost:7000000000000000002")).toEqual({ likes: 5, comments: 1, shares: 0, views: 40, reach: 31 });
    expect(calls[0].raw).toBe("https://api.linkedin.com/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=urn%3Ali%3Aorganization%3A2414183&ugcPosts=List(urn%3Ali%3AugcPost%3A7000000000000000002)");
    await linkedinPostStats("AT", "urn:li:organization:2414183", "urn:li:share:1");
    expect(calls[1].url.searchParams.get("shares")).toBe("List(urn:li:share:1)");
    expect(await linkedinPostStats("AT", "urn:li:person:p", "urn:li:share:1")).toBeNull();
    expect(calls).toHaveLength(2);
  });
  it("reads a page of comments, answers one under its comment URN, and deletes as the Page", async () => {
    const calls = fake(({ init }) => init.method === "POST" ? new Response(JSON.stringify({ id: "99" }), { status: 201, headers: { "x-restli-id": "99" } }) : init.method === "DELETE" ? new Response(null, { status: 204 })
      : { elements: [{ id: "6636062862760562688", commentUrn: "urn:li:comment:(urn:li:activity:6631349431612559360,6636062862760562688)", actor: "urn:li:person:A8xe03Qt10", message: { text: "Great work" },
          created: { time: 1582160678569 }, likesSummary: { totalLikes: 1 }, commentsSummary: { aggregatedTotalComments: 2 } }] });
    const page = await linkedinComments("AT", "urn:li:share:1", 25);
    expect(calls[0].raw).toBe("https://api.linkedin.com/rest/socialActions/urn%3Ali%3Ashare%3A1/comments?count=25&start=25");
    expect(page).toEqual({ next: null, comments: [{ id: "6636062862760562688", urn: "urn:li:comment:(urn:li:activity:6631349431612559360,6636062862760562688)", text: "Great work", actor: "urn:li:person:A8xe03Qt10",
      at: "2020-02-20T01:04:38.569Z", likes: 1, replies: 2 }] });
    expect(await linkedinAddComment("AT", "urn:li:organization:2414183", "urn:li:share:1", "Thank you!", page.comments[0].urn)).toBe("99");
    expect(calls[1].raw).toBe("https://api.linkedin.com/rest/socialActions/urn%3Ali%3Acomment%3A%28urn%3Ali%3Aactivity%3A6631349431612559360%2C6636062862760562688%29/comments");
    expect(calls[1].body).toEqual({ actor: "urn:li:organization:2414183", object: "urn:li:share:1", message: { text: "Thank you!" }, parentComment: page.comments[0].urn });
    await linkedinDeleteComment("AT", "urn:li:organization:2414183", "urn:li:share:1", "99");
    expect(calls[2].raw).toBe("https://api.linkedin.com/rest/socialActions/urn%3Ali%3Ashare%3A1/comments/99?actor=urn%3Ali%3Aorganization%3A2414183");
    await expect(linkedinDeleteComment("AT", "urn:li:organization:1", "urn:li:share:1", "../x")).rejects.toThrow(/Invalid comment/);
  });
});

describe("through NativeClient and the insights (no database)", () => {
  const tenant = "chu999996b3";
  /** One LinkedIn account and its submissions, answered from memory in place of Postgres. */
  function db(subs: Record<string, any> = {}) {
    vi.stubEnv("GBP_TOKEN_KEY", Buffer.alloc(32, 9).toString("base64"));
    const acct = { id: "li-acct", tenant, platform: "linkedin", external_id: "yrZCpj2Z12", name: "Dana Reyes", parent_id: null, token_enc: encryptToken("AT"), needs_reconnect: false, api: "linkedin",
      refresh_enc: null, token_expires_at: new Date(Date.now() + 40 * 86_400_000), oauth_enc: null, scopes: [] };
    vi.spyOn(pool, "query").mockImplementation((async (sql: string, args: any[] = []) => {
      if (sql.includes("FROM social_native_accounts")) return { rows: [acct] };
      if (sql.startsWith("INSERT INTO social_native_submissions")) { subs[args[0]] = { id: args[0], account_id: args[3], platform: args[4], stage: "sending", container_id: null, external_id: null, public_url: null, error: null, attempts: 0, updated_at: new Date() }; return { rows: [] }; }
      if (sql.startsWith("UPDATE social_native_submissions SET stage='deleted'")) { subs[args[1]].stage = "deleted"; return { rows: [] }; }
      // The li_video → li_posting claim: atomic, so only the poll that finds li_video still set moves it.
      if (sql.includes("SET stage='li_posting'")) { const sub = subs[args[0]]; if (sub.stage !== "li_video") return { rows: [] }; sub.stage = "li_posting"; return { rows: [{ id: sub.id }] }; }
      if (sql.startsWith("UPDATE social_native_submissions SET")) { const keys = sql.slice("UPDATE social_native_submissions SET ".length).split(",updated_at")[0].split(",").map((k) => k.split("=")[0]); keys.forEach((k, i) => (subs[args[0]][k] = args[i + 1])); return { rows: [] }; }
      if (sql.includes("FROM social_native_submissions WHERE tenant=$1 AND idem_key")) return { rows: [] };
      if (sql.includes("FROM social_native_submissions")) return { rows: [subs[args[args.length - 1]]].filter(Boolean) };
      return { rows: [] };
    }) as any);
    return { subs, client: new NativeClient(tenant) };
  }
  it("a video post waits in the queue as li_video and is published by status() once LinkedIn says AVAILABLE", async () => {
    const { subs, client } = db();
    netDeps.mediaHttp = (async () => new Response(new Uint8Array(Buffer.alloc(100_000, 1)))) as any;
    let status = "PROCESSING";
    fake(({ url, init }) => {
      if (url.searchParams.get("action") === "initializeUpload") return { value: { video: "urn:li:video:V1", uploadToken: "tok", uploadInstructions: [{ uploadUrl: "https://www.linkedin.com/dms-uploads/V1/uploadedVideo", firstByte: 0, lastByte: 4194303 }] } };
      if (init.method === "PUT") return new Response(null, { status: 200, headers: { etag: "e1" } });
      if (url.pathname === "/rest/videos") return {};
      if (url.pathname.startsWith("/rest/videos/")) return { status };
      return created("urn:li:ugcPost:7000000000000000009");
    });
    const sent = await client.submit({ post: { accountId: "li-acct", content: { text: "Tour", mediaUrls: ["https://x.us/tour.mp4"], platform: "linkedin" }, target: { targetType: "linkedin", pageId: "2414183" } } }, "post-1");
    expect(subs[sent.submissionId]).toMatchObject({ stage: "li_video", external_id: null });
    expect(await client.status(sent.submissionId)).toEqual({ state: "submitted", publicUrl: null, error: null });
    expect(subs[sent.submissionId].attempts).toBe(1);
    status = "AVAILABLE";
    expect(await client.status(sent.submissionId)).toEqual({ state: "published", publicUrl: "https://www.linkedin.com/feed/update/urn:li:ugcPost:7000000000000000009/", error: null });
    expect(subs[sent.submissionId]).toMatchObject({ stage: "published", external_id: "urn:li:ugcPost:7000000000000000009" });
    expect(linkedinAuthorOf(subs[sent.submissionId].container_id)).toBe("urn:li:organization:2414183");
  });
  it("offers the member's Pages to the composer's picker", async () => {
    const { client } = db();
    fake(({ url }) => url.pathname === "/rest/organizationAcls" ? { elements: [{ organization: "urn:li:organization:2414183" }] } : { localizedName: "Summit Roofing" });
    expect(await client.targets({ id: "li-acct", platform: "linkedin", name: "Dana Reyes" })).toEqual({ kind: "pages", items: [{ id: "2414183", name: "Summit Roofing" }] });
  });
  it("statistics for Pages only; comments stay on LinkedIn until switched on; deleting goes to LinkedIn, never to Meta", async () => {
    const subs: Record<string, any> = {
      nat_page: { id: "nat_page", account_id: "li-acct", platform: "linkedin", stage: "published", container_id: "urn:li:organization:2414183", external_id: "urn:li:share:11", public_url: "u" },
      nat_me: { id: "nat_me", account_id: "li-acct", platform: "linkedin", stage: "published", container_id: "urn:li:person:yrZCpj2Z12", external_id: "urn:li:share:12", public_url: "u" },
    };
    const { client } = db(subs);
    const calls = fake(({ url, init }) => {
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      if (url.pathname === "/rest/organizationAcls") return { elements: [] };
      if (url.pathname === "/rest/organizationalEntityShareStatistics") return { elements: [{ totalShareStatistics: { impressionCount: 40, uniqueImpressionsCount: 31, likeCount: 5, commentCount: 1, shareCount: 0 } }] };
      if (url.pathname.endsWith("/comments")) return { elements: [{ id: "5", commentUrn: "urn:li:comment:(urn:li:activity:1,5)", actor: "urn:li:organization:2414183", message: { text: "Thanks all" }, created: { time: 1582160678569 } }] };
      throw new Error(`unexpected ${url}`);
    });
    expect(await postStats(client, "nat_page")).toMatchObject({ likes: 5, comments: 1, shares: 0, views: 40, reach: 31, note: null });
    expect((await postStats(client, "nat_me")).note).toMatch(/company Pages only/);
    expect((await accountStats(client, 28))[0]).toMatchObject({ platform: "linkedin", followers: null, error: null, note: expect.stringMatching(/company Pages only/) });
    expect(await comments(client, "nat_page")).toEqual({ comments: [], note: "Manage comments on LinkedIn.", next: null });
    clearInsightsCache();
    netDeps.env = () => ({ ...ENV, SOCIAL_LINKEDIN_COMMENTS: "on" });
    expect((await comments(client, "nat_page")).comments).toEqual([expect.objectContaining({ id: "5", text: "Thanks all", author: "Dana Reyes", mine: true, canDelete: true, canHide: false })]);
    expect((await comments(client, "nat_me")).note).toBe("Manage comments on LinkedIn.");
    expect(await deletePost(client, "nat_page")).toEqual({ network: "LinkedIn" });
    expect(calls[calls.length - 1].raw).toBe("https://api.linkedin.com/rest/posts/urn%3Ali%3Ashare%3A11");
    expect(calls.every((c) => c.url.host === "api.linkedin.com")).toBe(true);
    expect(subs.nat_page.stage).toBe("deleted");
  });
});
