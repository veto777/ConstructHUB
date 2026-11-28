/**
 * ConstructHUB Social for a team seat: the ONE place that decides whether a signed-in member of someone else's
 * agency workspace may use an /api/social route as that workspace's owner.
 *
 * Who may reach which brand is the agency model's answer and nothing else (server/agency/access.ts): the member row
 * (agency_members), its role, and the clients it is assigned (agency_member_clients) through `locationAccess`.
 * The agency middleware (server/agency/middleware.ts) calls `socialSeatAccess` on every request of a member whose
 * session has a workspace open; only when it answers "owner" does the middleware set `res.locals.agencyOwner`,
 * and the social routes (./routes.ts `route`) then run as that owner: same tables, the owner's plan, caps and
 * writing allowance. Nothing here reads an owner or workspace id from the browser — the workspace comes from the
 * session and its membership is read from the database each time (agency/routes.ts requestAccess).
 *
 * A closed list. A route that is not on it answers 404 to a member, as every social route did before:
 *   read   (any role)            the brand's overview, calendar, queue, posts, logs, analytics, inbox, account health
 *   write  (manager, admin)      compose, schedule, queue, approve / cancel / retry / move / delete a post that is not
 *                                published, uploads, writing help, CSV import, answering and hiding comments
 *   admin  (admin)               what changes how the brand posts by itself or removes something from a network:
 *                                auto mode, the posting schedule, "About this brand", sources, generating drafts,
 *                                deleting a published post or a comment on its network
 *   never  (the owner's alone)   connecting, reconnecting or disconnecting accounts, choosing which accounts a brand
 *                                posts to, work across brands (bulk), webhooks, YouTube, and everything outside
 *                                /api/social: billing, plan changes, API keys, account settings
 * The member's own /api/social/billing/* and the upload PUT stay the member's own (no owner identity).
 */
import type { Request, Response } from "express";
import { z } from "zod";
import { pool } from "../db";
import { logActivity } from "../account-events";
import { getEntitlements } from "../entitlements";
import { locationAccess, missing, requireAdmin, teamEntitled, visibility, workspaceEntitled, type AgencyAccess } from "../agency/access";
import { socialFeatureRefusal, socialOnlyPlan } from "./plan-features";

export type SeatRule = "read" | "write" | "admin";
const ID = "[^/]+";
const RULES: readonly [method: string, path: RegExp, rule: SeatRule][] = ([
  ["GET", "", "read"], ["GET", "/calendar", "read"], ["GET", "/queue", "read"], ["GET", "/analytics", "read"],
  ["GET", "/inbox", "read"], ["GET", "/inbox/unread", "read"], ["GET", "/logs", "read"], ["GET", "/accounts/health", "read"],
  ["GET", "/media", "read"], ["GET", "/sources", "read"], ["GET", "/brand-voice", "read"], ["GET", "/import/template", "read"],
  ["GET", "/native/stats", "read"], ["GET", `/native/posts/${ID}/stats`, "read"], ["GET", `/native/posts/${ID}/comments`, "read"],
  ["GET", "/native/tiktok/creator-info", "read"],

  ["POST", "/posts", "write"], ["POST", "/posts/bulk-action", "write"], ["POST", "/posts/retry-failed", "write"],
  ["POST", `/posts/${ID}/action`, "write"], ["POST", `/posts/${ID}/duplicate`, "write"], ["POST", `/posts/${ID}/move`, "write"],
  ["DELETE", `/posts/${ID}`, "write"], ["POST", "/queue/add", "write"], ["POST", `/inbox/${ID}/seen`, "write"],
  ["POST", "/uploads", "write"], ["POST", `/uploads/${ID}/confirm`, "write"],
  ["POST", "/write", "write"], ["POST", "/write/edit", "write"], ["POST", "/write/source", "write"], ["POST", "/write/drafts", "write"],
  ["POST", "/import/preview", "write"], ["POST", "/import", "write"],
  ["POST", `/native/posts/${ID}/comments`, "write"], ["POST", `/native/posts/${ID}/comments/${ID}/reply`, "write"],
  ["POST", `/native/posts/${ID}/comments/${ID}/hide`, "write"],

  ["PUT", "/settings", "admin"], ["PUT", "/queue", "admin"], ["PUT", "/brand-voice", "admin"],
  ["POST", "/sources", "admin"], ["DELETE", `/sources/${ID}`, "admin"], ["POST", "/sources/sync-gbp", "admin"], ["POST", "/generate", "admin"],
  ["DELETE", `/native/posts/${ID}`, "admin"], ["DELETE", `/native/posts/${ID}/comments/${ID}`, "admin"],
] as const).map(([m, p, r]): [string, RegExp, SeatRule] => [m, new RegExp(`^${p}$`), r]);

/** Express matches without case and with an optional trailing slash; so does this. `sub` is the path under /api/social. */
const subPath = (path: string): string | null => {
  let p = path.toLowerCase();
  while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  if (p !== "/api/social" && !p.startsWith("/api/social/")) return null;
  return p.slice("/api/social".length);
};

/**
 * What a team member needs for this route: a role, "self" (the member's own account, never the owner's: buying a
 * plan of their own, and the upload PUT whose link is bound to the member who asked for it), "brands" (the brand
 * menu, answered from the brands the member may see) or null (not for a team member). Pure.
 */
export function seatRule(method: string, path: string): SeatRule | "self" | "brands" | null {
  const sub = subPath(path);
  if (sub === null) return null;
  const m = method.toUpperCase();
  if (sub === "/billing" || sub.startsWith("/billing/")) return "self";
  if (m === "PUT" && /^\/native\/upload\/[^/]+$/.test(sub)) return "self";
  if (m === "GET" && sub === "/businesses") return "brands";
  return RULES.find(([rm, re]) => rm === m && re.test(sub))?.[2] ?? null;
}

/** The accounts a brand posts to (the owner's choice under Accounts: social_business_config.destinations). */
export async function brandAccountIds(owner: number, businessId: number): Promise<Set<string>> {
  const { rows: [r] } = await pool.query("SELECT destinations FROM social_business_config WHERE user_id=$1 AND business_id=$2", [owner, businessId]);
  return new Set((Array.isArray(r?.destinations) ? r.destinations : []).map((d: any) => String(d?.accountId)));
}

/** The brand menu for a member: the same rows as ./agency.ts listBusinesses, of the brands the member may see. */
export async function seatBrands(a: AgencyAccess, raw: unknown) {
  const q = z.object({ search: z.string().trim().max(200).default(""), offset: z.coerce.number().int().min(0).max(10000000).default(0), limit: z.coerce.number().int().min(1).max(100).default(25) })
    .parse(Object.fromEntries(["search", "offset", "limit"].flatMap((k) => (typeof (raw as any)?.[k] === "string" ? [[k, (raw as any)[k]]] : []))));
  const v = visibility(a);
  const where = `${v.sql} AND (l.business_name ILIKE $4 OR l.city ILIKE $4 OR l.phone ILIKE $4)`;
  const params = [...v.values, `%${q.search.replace(/[\\%_]/g, "\\$&")}%`];
  const { rows: items } = await pool.query(`SELECT l.id,l.business_name,l.city,l.phone,l.gbp_location_name,
    COALESCE(s.settings->>'enabled','false')='true' AS auto_enabled
    FROM business_locations l LEFT JOIN social_settings s ON s.user_id=l.user_id AND s.business_id=l.id
    WHERE ${where} ORDER BY lower(l.business_name),l.id LIMIT $5 OFFSET $6`, [...params, q.limit, q.offset]);
  const { rows: [count] } = await pool.query(`SELECT count(*)::int total FROM business_locations l WHERE ${where}`, params);
  return { items, total: count.total as number };
}

/**
 * The decision for one request of a member (`a.owner !== a.actor`, membership just read from the database).
 * "self": carry on as the member's own account. "owner": the member may use this route as the workspace owner, for
 * the brand in ?businessId (checked here against the member's clients and role). Throws the agency model's own
 * 404 / 403 otherwise. Never call for the owner's own requests.
 */
export async function socialSeatAccess(a: AgencyAccess, req: Request, res: Response): Promise<"self" | "owner" | "answered"> {
  const rule = seatRule(req.method, req.path);
  if (rule === "self") return "self";
  if (!rule) throw missing();
  // Client workspaces are the owner's agency workspace: without it there is nothing to delegate.
  if (!(await workspaceEntitled(a.owner, a.actor))) throw missing();
  if (rule === "brands") { res.setHeader("Cache-Control", "no-store"); res.json(await seatBrands(a, req.query)); return "answered"; }
  // A member always works on one brand; the owner's all-brands views are not delegated.
  if (req.query.businessId === undefined) throw missing();
  const businessId = z.coerce.number().int().positive().max(2147483647).parse(req.query.businessId);
  await locationAccess(a, businessId, rule !== "read");
  if (rule === "admin") requireAdmin(a);
  // An account named in the address must be one this brand posts to (a connection can serve several brands).
  if (req.query.accountId !== undefined && !(await brandAccountIds(a.owner, businessId)).has(String(req.query.accountId))) throw missing();
  if (req.method !== "GET") {
    // Who did it: the owner's account activity names the member (the social log has no column for a person).
    const path = req.path, method = req.method;
    res.once("finish", () => {
      if (res.statusCode >= 400) return;
      void logActivity(req, a.owner, "social.team_action", { actorId: a.actor, role: a.role, businessId, method, path: path.slice(0, 200) }).catch(() => {});
    });
  }
  return "owner";
}

/** Whose account an /api/social route works on: the workspace owner when the agency middleware vouched for this request, else the signed-in account. */
export function actingOwner(req: Request, res: Response): number {
  const owner = res.locals?.agencyOwner;
  return typeof owner === "number" && Number.isSafeInteger(owner) && owner > 0 ? owner : req.user!.id;
}
/** Is this request a team member working as the workspace owner? */
export const isSeatRequest = (req: Request, res: Response): boolean => actingOwner(req, res) !== req.user!.id;

/**
 * For the social host's router (GET /api/social/billing/subscription): the workspaces this account has a seat in
 * whose owner's plan gives the seat the Social suite, and the one open in this session with what its owner's plan
 * includes. Read-only; grants nothing by itself.
 */
export async function socialSeats(userId: number, sessionOwner: number | undefined) {
  let rows: any[];
  try {
    ({ rows } = await pool.query(`SELECT m.user_id,m.role,m.all_clients,COALESCE(w.name,'Agency') AS name FROM agency_members m
      LEFT JOIN agency_workspaces w ON w.user_id=m.user_id WHERE m.member_id=$1 AND m.user_id<>$1 ORDER BY m.user_id LIMIT 50`, [userId]));
  } catch (err) {
    if ((err as { code?: string })?.code === "42P01") return { seats: [], acting: null }; // no agency tables yet
    throw err;
  }
  const seats: { owner: number; name: string; role: string }[] = [];
  let acting: null | { owner: number; name: string; role: string; brands: number; features: { writing: boolean; queue: boolean } } = null;
  for (const r of rows) {
    const owner = Number(r.user_id);
    if (!(await teamEntitled(owner, userId)) || !(await workspaceEntitled(owner, userId))) continue;
    const ent = await getEntitlements(owner);
    if (!ent.modules.socialPublishing) continue;
    seats.push({ owner, name: r.name, role: r.role });
    if (owner !== sessionOwner) continue;
    const v = visibility({ owner, actor: userId, role: r.role, allClients: r.all_clients });
    const { rows: [n] } = await pool.query(`SELECT count(*)::int n FROM business_locations l WHERE ${v.sql}`, v.values);
    acting = { owner, name: r.name, role: r.role, brands: n?.n ?? 0,
      features: { writing: ent.modules.autoPosts, queue: !socialFeatureRefusal(socialOnlyPlan(ent), "queue") } };
  }
  return { seats, acting };
}
