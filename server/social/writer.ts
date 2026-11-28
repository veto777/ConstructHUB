/**
 * Writing help in the composer (module autoPosts): "Write it for me", the buttons on the text box (Rewrite, Shorter,
 * Longer, Fix spelling and grammar, Add hashtags, Fit to <network>), repurposing a page / pasted text / an earlier
 * post into several drafts, and the brand's own voice ("About this brand", social_settings.brand_voice).
 *
 * Every generation: the input is checked first, a web page is fetched safely (./source-url.ts), ONE unit is taken
 * from the daily budgets (./ai-budget.ts — the composer's own per-plan allowance on a ConstructHUB Social plan, the
 * shared budget auto mode uses everywhere else), then the model is called through the
 * shared output guard (../ai-output.ts: tool markup and reasoning stripped, one retry, invented phone numbers,
 * emails and links refused). A price or percentage that is not in what the customer supplied is refused as well.
 * The words of the prompts and the per-network fitting are in ./writer-prompt.ts. Nothing here publishes: a single
 * post goes back to the composer, a batch lands in Drafts.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pool } from "../db";
import { autoSchema, destinationSchema, postPayload, postSchema, publicMediaUrl, socialLimits, type Destination } from "../../shared/social";
import { aiModel } from "../ai-config";
import { AiAnswerError, aiClient, aiComplete, NO_TOOLS_RULE, type ChatClient } from "../ai-output";
import { SocialError, socialMisconfigured } from "./client";
import { insertPosts, userLock, validateDestinations, clientFactory } from "./schedule";
import { postLog, snippet } from "./log";
import { budgetUsed } from "../growth-limits";
import { SOCIAL_WRITING_HELP_DAILY, type SocialPlanKey } from "../../shared/social-plans";
import { businessBudgetKey, composerBudgetKey, takeSocialAiBudget, takeSocialComposerBudget } from "./ai-budget";
import { socialSubscriptionRow, socialSubscriptionStateOf } from "./subscription-store";
import { fetchSourcePage, SOURCE_MAX_CHARS } from "./source-url";
import { retryBusy } from "./import-csv";
import {
  EDIT_ACTIONS, LENGTHS, NETWORK_STYLE, NOTHING_TO_WRITE, TONES, appendHashtags, brandVoiceSchema, editMessages, fitToNetwork, inventedFigures,
  networksOf, parseWritten, usableVoice, writeMessages, type BrandVoice, type WrittenPost,
} from "./writer-prompt";

/** Tests swap the model, the page fetch and the budget: no provider, no network, no budget rows. */
export const writerDeps = {
  client: (): ChatClient => aiClient({ timeoutFallbackMs: 45_000 }),
  configured: () => !!process.env.AI_INTEGRATIONS_OPENAI_API_KEY,
  fetchPage: fetchSourcePage,
  takeBudget: takeSocialAiBudget,
  takeComposerBudget: takeSocialComposerBudget,
  /** How many brands the account has (the composer's account-wide allowance is the plan's number for each). */
  brandCount: async (userId: number): Promise<number> => (await pool.query("SELECT count(*)::int n FROM business_locations WHERE user_id=$1", [userId])).rows[0]?.n ?? 1,
  /** The account's ConstructHUB Social plan in force, or null (a main-site account keeps the shared daily budget). */
  socialPlan: async (userId: number): Promise<SocialPlanKey | null> => socialSubscriptionStateOf(await socialSubscriptionRow(userId)).plan,
};

export const NOTHING_MESSAGE = "There isn’t enough here to write a post from. Say what the post is about in a sentence or two.";
export const NO_DRAFT_MESSAGE = "We couldn’t get a usable draft this time, so nothing was changed. Try again in a moment.";
const BUDGET_MESSAGE = {
  business: "You’ve used all of today’s writing help for this one. It starts again tomorrow; you can raise the daily limit in Auto mode.",
  account: "Your account has used today’s writing help. It starts again tomorrow.",
} as const;
/** On a social plan the allowance comes from the plan itself — "raise it in Auto mode" would point nowhere. */
const PLAN_BUDGET_MESSAGE = "You’ve used all of today’s writing help for this one. It starts again tomorrow.";

// ── The brand ──────────────────────────────────────────────────────────────────────────────────────────────────
export type Brand = { name: string | null; business: unknown; voice: BrandVoice | null; dailyBudget: number };
export async function loadBrand(userId: number, businessId: number | null): Promise<Brand> {
  const [{ rows: [b] }, { rows: [s] }] = await Promise.all([
    pool.query("SELECT business_name,description,services,city,state FROM business_locations WHERE user_id=$1 AND ($2::int IS NULL OR id=$2) ORDER BY id LIMIT 1", [userId, businessId]),
    pool.query("SELECT settings,brand_voice FROM social_settings WHERE user_id=$1 AND business_id IS NOT DISTINCT FROM $2", [userId, businessId]),
  ]);
  const budget = Number(s?.settings?.aiDailyBudget);
  return { name: b?.business_name ?? null, business: b ?? null, voice: usableVoice(s?.brand_voice), dailyBudget: Number.isInteger(budget) && budget >= 0 && budget <= 20 ? budget : autoSchema.parse({}).aiDailyBudget };
}
/** What the "Write it for me" panel opens with: the brand's voice and how much of today's writing help is left. */
export async function brandVoiceState(userId: number, businessId: number) {
  const [brand, plan] = await Promise.all([loadBrand(userId, businessId), writerDeps.socialPlan(userId)]);
  const limit = plan ? SOCIAL_WRITING_HELP_DAILY[plan] : brand.dailyBudget;
  const used = await budgetUsed(plan ? composerBudgetKey(userId, businessId) : businessBudgetKey(userId, businessId), 86_400_000);
  return { voice: brand.voice ?? brandVoiceSchema.parse({}), hasVoice: !!brand.voice, today: { limit, used: Math.min(used, limit) } };
}
export async function saveBrandVoice(userId: number, businessId: number, raw: unknown) {
  const voice = brandVoiceSchema.parse(raw);
  await pool.query(
    `INSERT INTO social_settings(user_id,business_id,settings,brand_voice) VALUES($1,$2,$3,$4)
     ON CONFLICT(user_id,business_id) DO UPDATE SET brand_voice=$4`,
    [userId, businessId, JSON.stringify(autoSchema.parse({})), JSON.stringify(voice)]);
  return { voice, hasVoice: !!usableVoice(voice) };
}

// ── The model call ─────────────────────────────────────────────────────────────────────────────────────────────
async function spend(userId: number, businessId: number | null, brand: Brand) {
  if (!writerDeps.configured()) throw socialMisconfigured("Writing help is not set up on this server yet.");
  const plan = await writerDeps.socialPlan(userId);
  const took = plan
    ? await writerDeps.takeComposerBudget(userId, businessId, SOCIAL_WRITING_HELP_DAILY[plan], await writerDeps.brandCount(userId))
    : await writerDeps.takeBudget(userId, businessId, brand.dailyBudget);
  if (took !== "ok") throw new SocialError(plan && took === "business" ? PLAN_BUDGET_MESSAGE : BUDGET_MESSAGE[took], 429);
}
/** `facts` is what the customer and the brand supplied: a price or percentage must be found there (our own prompt's numbers do not count). */
async function ask(m: { system: string; user: string }, maxTokens: number, minChars: number, facts: string[]): Promise<string> {
  const sources = [m.system, m.user];
  try {
    const { text } = await aiComplete(writerDeps.client(), {
      model: aiModel(process.env.SOCIAL_AI_MODEL),
      max_tokens: maxTokens,
      messages: [{ role: "system", content: `${m.system}\n${NO_TOOLS_RULE}` }, { role: "user", content: m.user }],
    }, {
      minChars, sources,
      // A made-up price or percentage empties the answer: it is retried once, then refused.
      transform: (t) => (inventedFigures(t, facts).length ? "" : t),
    });
    return text;
  } catch (e) {
    if (e instanceof AiAnswerError) throw new SocialError(NO_DRAFT_MESSAGE, 502);
    throw e;
  }
}

// ── "Write it for me" and repurposing ──────────────────────────────────────────────────────────────────────────
const platformList = z.array(z.string().max(30)).max(20).default([]);
export const sourceInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("url"), url: z.string().trim().min(4).max(2048) }).strict(),
  z.object({ kind: z.literal("text"), text: z.string().trim().min(1, "Paste the text to write from.").max(20_000, "That is more text than we can read at once. Paste up to 20,000 characters.") }).strict(),
  z.object({ kind: z.literal("post"), postId: z.string().uuid() }).strict(),
]);
export const writeInput = z.object({
  topic: z.string().trim().max(2000).default(""),
  source: sourceInput.default({ kind: "none" }),
  tone: z.enum(TONES).default("usual"),
  length: z.enum(LENGTHS).default("medium"),
  platforms: platformList,
}).strict();
export const repurposeInput = writeInput.extend({
  count: z.number().int().min(1).max(10),
  destinations: z.array(destinationSchema).min(1).max(20),
  /** The page's own picture, when the customer ticked it. */
  mediaUrls: z.array(publicMediaUrl).max(10).default([]),
}).strict();

type Material = { text: string; title: string; image: string | null; label: string };
async function material(userId: number, businessId: number | null, source: z.infer<typeof sourceInput>): Promise<Material> {
  if (source.kind === "url") {
    const page = await writerDeps.fetchPage(source.url);
    return { text: page.text, title: page.title, image: page.image, label: `a web page (${new URL(page.url).host})` };
  }
  if (source.kind === "text") return { text: source.text.slice(0, SOURCE_MAX_CHARS), title: "", image: null, label: "pasted text" };
  if (source.kind === "post") {
    const { rows: [p] } = await pool.query("SELECT payload FROM social_posts WHERE id=$1 AND user_id=$2 AND business_id IS NOT DISTINCT FROM $3 AND state='published'", [source.postId, userId, businessId]);
    if (!p) throw new SocialError("That earlier post is no longer in your list. Pick another one.", 404);
    return { text: String(p.payload?.post?.content?.text ?? ""), title: "", image: null, label: "an earlier post" };
  }
  return { text: "", title: "", image: null, label: "your notes" };
}
async function generate(userId: number, businessId: number | null, input: z.infer<typeof writeInput>, count: number): Promise<{ posts: WrittenPost[]; from: Material }> {
  const from = await material(userId, businessId, input.source);
  // Nothing to write from is said here, before anything is spent.
  if ((input.topic + from.text).replace(/\s+/g, " ").trim().length < 12) throw new SocialError(NOTHING_MESSAGE);
  const brand = await loadBrand(userId, businessId);
  const platforms = networksOf(input.platforms);
  const m = writeMessages({ businessName: brand.name, business: brand.business, voice: brand.voice, topic: input.topic, material: from.text, materialTitle: from.title,
    tone: input.tone, length: input.length, platforms, count });
  await spend(userId, businessId, brand);
  const raw = await ask(m, Math.min(6000, 900 + count * (500 + 220 * platforms.length)), 10, [m.user, JSON.stringify(brand.voice ?? {})]);
  if (raw.includes(NOTHING_TO_WRITE)) throw new SocialError(NOTHING_MESSAGE, 422);
  const posts = parseWritten(raw, platforms, count);
  if (!posts.length) throw new SocialError(NO_DRAFT_MESSAGE, 502);
  return { posts, from };
}
/** One post for the composer: the main text and each chosen network's own version where it differs. Nothing is saved. */
export async function writePost(userId: number, businessId: number | null, raw: unknown) {
  const input = writeInput.parse(raw);
  const { posts, from } = await generate(userId, businessId, input, 1);
  return { text: posts[0].text, tweaks: posts[0].tweaks, source: { title: from.title || null, image: from.image } };
}

/**
 * Several posts from one source, saved as drafts for the chosen accounts. An account whose network cannot take a post
 * as written (Instagram without a picture, Reddit without a title) is left out and named, never guessed around.
 * Each draft is marked as written for the customer (ai_generated) and is edited or approved like any other draft.
 */
export async function repurpose(userId: number, businessId: number, raw: unknown) {
  const input = repurposeInput.parse(raw);
  const platforms = [...new Set(input.destinations.map((d) => d.platform))];
  await validateDestinations(userId, input.destinations, clientFactory, businessId);
  const { posts, from } = await generate(userId, businessId, { ...input, platforms }, input.count);
  const skipped = new Map<string, string>();
  const created: any[] = [];
  await retryBusy(() => userLock(userId, async (c) => {
    for (const post of posts) {
      const usable: Destination[] = [];
      for (const d of input.destinations) {
        try { postPayload(d, post.tweaks[d.platform] ?? post.text, input.mediaUrls, true); usable.push(d); }
        catch (e) { skipped.set(d.platform, (e as Error).message); }
      }
      if (!usable.length) continue;
      const draft = postSchema.parse({ requestId: randomUUID(), text: post.text, destinations: usable, tweaks: post.tweaks, mediaUrls: input.mediaUrls, draft: true });
      await c.query("BEGIN");
      try {
        const rows = await insertPosts(c, userId, draft, true, false, `Written from ${from.label}`, businessId);
        await c.query("COMMIT");
        created.push(...rows);
      } catch (e) { await c.query("ROLLBACK"); throw e; }
    }
  }));
  for (const p of created) await postLog(p, "ai.draft_generated", "ok", `Draft from ${from.label} · ${snippet(p.payload?.post?.content?.text)}`);
  return {
    drafts: new Set(created.map((p) => p.request_id)).size, rows: created.length, asked: input.count,
    skipped: [...skipped].map(([platform, reason]) => ({ platform, reason })), source: { title: from.title || null, image: from.image },
  };
}
/** The page's title and picture before anything is written (the panel shows them, and offers the picture as media). */
export async function previewSource(raw: unknown) {
  const { url } = z.object({ url: z.string().trim().min(4).max(2048) }).strict().parse(raw);
  const page = await writerDeps.fetchPage(url);
  return { url: page.url, title: page.title || null, image: page.image, characters: page.text.length };
}

// ── The buttons on the text box ────────────────────────────────────────────────────────────────────────────────
export const editInput = z.object({
  action: z.enum(EDIT_ACTIONS),
  text: z.string().trim().min(1, "Write something first.").max(20_000),
  /** The network whose box the button is on; absent for the main text. */
  platform: z.string().max(30).optional(),
}).strict().refine((b) => b.action !== "fit" || (!!b.platform && b.platform in socialLimits), { path: ["platform"], message: "Choose the network to fit the text to." });
export async function editText(userId: number, businessId: number | null, raw: unknown): Promise<{ text: string }> {
  const input = editInput.parse(raw);
  const platform = input.platform && input.platform in NETWORK_STYLE ? input.platform : null;
  if (input.action === "hashtags" && platform && NETWORK_STYLE[platform].hashtags === 0) throw new SocialError("Posts on this network don’t use hashtags.");
  if (input.text.replace(/\s+/g, " ").length < 3) throw new SocialError("Write something first.");
  const brand = await loadBrand(userId, businessId);
  const m = editMessages(input.action, input.text, { businessName: brand.name, voice: brand.voice, platform });
  await spend(userId, businessId, brand);
  const answer = await ask(m, Math.min(6000, 600 + Math.ceil(input.text.length / 2)), input.action === "hashtags" ? 2 : Math.min(10, input.text.length), [m.user, JSON.stringify(brand.voice ?? {})]);
  if (input.action === "hashtags") {
    const text = appendHashtags(input.text, answer, platform);
    if (text === input.text.trimEnd()) throw new SocialError(platform ? "There’s no room left for hashtags on this network." : NO_DRAFT_MESSAGE, platform ? 400 : 502);
    return { text };
  }
  return { text: platform ? fitToNetwork(platform, answer) : answer };
}
