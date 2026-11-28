/**
 * /api/v1/social-accounts — the social accounts connected for the caller's businesses, so an API client can build the
 * `destinations` of POST /social-posts without opening the app. One item per connected account: its id, network and
 * name, the pages / boards / subreddits / blogs it can post to, and — for a business — the destinations that are
 * mapped to that business (only mapped destinations can be posted to).
 *
 * Read from what Social Media stored when the account was connected (social_connections.accounts,
 * social_business_config.destinations). Only the fields named here leave: never a token, a key or the stored secret.
 * The businesses ("brands") themselves are /api/v1/locations.
 *
 * An account-wide connection (no business) has no location: in an agency workspace only an all-clients role reads it.
 */
import { z } from "zod";
import { pool } from "../../db";
import { OPENAPI, Params, type Scope, handler, nullableInt, nullableString, ownerScopeSql, pageSchema, positiveId, requireLocation, resource, sendList } from "./_shared";

const filterSchema = pageSchema.extend({
  locationId: positiveId.optional(),
  platform: z.string().trim().max(40).optional(),
});

const TARGET = { type: "object", properties: { id: { type: "string" }, name: nullableString } };
export const SOCIAL_ACCOUNT_SCHEMA = { type: "object", properties: {
  accountId: { type: "string", description: "Use as `accountId` in a destination" },
  platform: { type: "string" }, name: nullableString,
  locationId: { ...nullableInt, description: "The business this connection belongs to; null = connected for the whole account" },
  pages: { type: "array", items: TARGET, description: "Facebook Pages / LinkedIn pages this account can post to (`pageId`)" },
  boards: { type: "array", items: TARGET, description: "Pinterest boards, subreddits or Tumblr blogs (`boardId`)" },
  mappedDestinations: { type: "array", items: { type: "object", additionalProperties: true },
    description: "With ?locationId=: this account's destinations mapped to that business, ready to send as `destinations`. Empty = map the account to the business in Social Media first." },
} };

const targets = (v: unknown) => (Array.isArray(v) ? v.filter((t) => t && typeof t.id === "string").map((t) => ({ id: String(t.id), name: typeof t.name === "string" ? t.name : null })) : []);
/** One stored account → what the API shows. A whitelist: anything else in the stored object stays inside. */
export function socialAccountItem(a: Record<string, any>, locationId: number | null, mapped: any[] = []) {
  return {
    accountId: String(a.id), platform: String(a.platform ?? ""), name: typeof a.name === "string" ? a.name : null, locationId,
    pages: targets(a.pages), boards: targets(a.boards),
    mappedDestinations: mapped.filter((d) => d?.accountId === a.id).map((d) => ({
      accountId: String(d.accountId), platform: String(d.platform),
      ...(typeof d.pageId === "string" ? { pageId: d.pageId } : {}), ...(typeof d.boardId === "string" ? { boardId: d.boardId } : {}),
    })),
  };
}

async function listSocialAccounts(scope: Scope, f: z.infer<typeof filterSchema>) {
  const p = new Params();
  const where = [ownerScopeSql(scope, p, "c", "c.business_id")];
  // A business posts through its own connection, or through the account-wide one when it has none (as the app does).
  if (f.locationId) where.push(`c.business_id IS NOT DISTINCT FROM (SELECT business_id FROM social_connections x WHERE x.user_id=c.user_id AND (x.business_id=${p.add(f.locationId)} OR x.business_id IS NULL) ORDER BY x.business_id NULLS LAST LIMIT 1)`);
  const { rows } = await pool.query(`SELECT c.business_id,c.accounts FROM social_connections c WHERE ${where.join(" AND ")} ORDER BY c.business_id NULLS FIRST`, p.values);
  let mapped: any[] = [];
  if (f.locationId) {
    const { rows: [config] } = await pool.query("SELECT destinations FROM social_business_config WHERE user_id=$1 AND business_id=$2", [scope.owner, f.locationId]);
    mapped = Array.isArray(config?.destinations) ? config.destinations : [];
  }
  const all = rows.flatMap((r) => (Array.isArray(r.accounts) ? r.accounts : []).filter((a: any) => a && typeof a.id === "string")
    .map((a: any) => socialAccountItem(a, f.locationId ?? r.business_id ?? null, mapped)))
    .filter((a) => !f.platform || a.platform === f.platform);
  return { items: all.slice(f.offset, f.offset + f.limit), total: all.length };
}

const common = { 401: OPENAPI.errors[401], 402: OPENAPI.errors[402], 403: OPENAPI.errors[403], 404: OPENAPI.errors[404], 429: OPENAPI.errors[429] };

export const socialAccountsResource = resource("social-accounts", {
  tags: [{ name: "Social accounts", description: "Connected social accounts and where each can post." }],
  paths: {
    "/social-accounts": { get: {
      tags: ["Social accounts"], summary: "List connected social accounts", operationId: "listSocialAccounts",
      description: "The accounts connected in Social Media. Pass locationId to get the accounts a business posts through and the destinations mapped to it (send those as `destinations` to POST /social-posts). Businesses are listed by GET /locations.",
      parameters: [...OPENAPI.pageParams, OPENAPI.workspaceParam, OPENAPI.query("locationId", { type: "integer" }, "The business (location) to list accounts and mapped destinations for"),
        OPENAPI.query("platform", { type: "string" }, "Only this network, e.g. facebook")],
      responses: { ...OPENAPI.list("#/components/schemas/SocialAccount"), 400: OPENAPI.errors[400], ...common },
    } },
  },
  components: { schemas: { ...OPENAPI.baseSchemas, SocialAccount: SOCIAL_ACCOUNT_SCHEMA } },
}, (r) => {
  r.get("/", handler(async (req, res, scope) => {
    const q = filterSchema.parse(req.query ?? {});
    if (q.locationId) await requireLocation(scope, q.locationId);
    const { items, total } = await listSocialAccounts(scope, q);
    sendList(res, items, total, q);
  }));
});
