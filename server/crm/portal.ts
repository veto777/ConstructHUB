import { invoiceRefundTotals } from "./refund-summary";
/**
 * Send an estimate, track that it was opened, and let the client approve or
 * decline from their own portal.
 *
 * The public document routes are EMAIL-GATED (Jobber-style): the 48-hex token
 * in the URL identifies the document but no longer authorises it. The browser
 * must also hold a client session (crm_client cookie) whose customerIds
 * include the document's customer — minted by verifying the email address the
 * document was sent to (POST /api/public/verify-access, same magic-link
 * machinery as the client portal). A forwarded bare link is therefore useless
 * to anyone without access to the recipient's inbox. The routes stay
 * deliberately narrow: read one document, or approve/decline/pay one
 * document. Costs and internal-only line items are never serialised to them.
 */
import type { Express } from "express";
import { z } from "zod";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import { db } from "../db";
import {
  crmCustomers, crmProjects, crmEstimates, crmEstimateItems, crmEstimateOptions, crmOrgs, crmMembers,
  crmEstimateEvents, crmEngagementSessions, crmEngagementEvents,
  CRM_PROJECT_STAGE_META,
  crmNotificationEnabled,
  crmNotificationChannel,
  crmClientTokens,
} from "@shared/schema";
import { and, eq, desc, asc, sql, isNull, inArray } from "drizzle-orm";
import { requireOrg, requirePermission } from "./tenancy";
import { allow as rateAllow, resolveClientCustomerIds } from "./client-auth";
import { sendWithFallback } from "../email";
import { getBaseUrl } from "../auth";
import { portalBaseUrl, clientPortalBaseUrl } from "../site-context";
import {
  logEvent, presentEstimate, recalcEstimate, nextDocNumber,
  ESTIMATE_EXPIRY_DAYS, estimateExpiryOnSend, estimateExpiryOnExtend,
} from "./entities";
import { notifyOrgOwners } from "./owner-notify";
import { actorLabel, memberActor } from "@shared/crm-actor";
import { emitCrmEvent, queueCrmEvent, queueProjectStageChange } from "./integrations";
import { estimateDocText, invoiceDocText } from "./doc-defaults";
import { recordActivity, logActivity } from "./activity";
import { stageIndex, stageOfProjectStatus } from "@shared/job-stage";
import { advanceJobStage, customerCurrentProject } from "./job-stage-auto";
import { offlinePaymentInstructionsFor } from "@shared/payment-settings";
import { registerCrmSmsRoutes, maybeAlertReengagement, priorEstimateSessionCount, textOrgOwners, sendSms, normalizePhone, smsEstimatesDefault, orgCanTextClients, CLIENT_TEXT_NEEDS_OWN_NUMBER } from "./sms";
import { placeEmailNudgeCall, voiceNudgeOnEstimate } from "./voice";
import { notifyMembers } from "./notify";
import { companyBranding, resolveEstimateDivision, resolveInvoiceDivision, getDivision, divisionContactMember } from "./divisions";
import { isSharedOfficeLogin } from "./client-contact";
import { crmInvoices, crmInvoiceItems, crmPayments, crmEstimateDiscounts } from "@shared/schema";
import { computeApprovalTotals, recomputeApprovalTotals, resolveSelectedOffers, offersForLines } from "./discounts";
import { bundleRuleOf, bundleRuleText, orgDiscountRule, lineCategory } from "@shared/scope-category";
import { cleanOfferConditions } from "@shared/discount-presets";
import { autoTitleFrom } from "@shared/estimate-draft";
import { lineBases, optionDocument } from "@shared/estimate-totals";
import { storeGeneratedPdf } from "./attachments";
import { onlinePaymentRails } from "./payments";
import { clearingCents } from "./payment-reconcile";
import { buildContractPdf, contractAdminRecipients, contractFileName } from "./contract-pdf";
import type { CrmNotificationPref } from "@shared/schema";
import { resolveOrgTheme, themePayload } from "@shared/theme-colors";
import { normalizeBidHeadline } from "@shared/bid-headline";
import { logError } from "../ops/log";
import { clientHome3dForEstimate } from "./hover-share";
import { viewerMeasurementForEstimate } from "./hover-model3d-offer";
import { buildEstimateEmail } from "./estimate-email";
import {
  TRACK_NAME_RE, TRACK_MAX_EVENTS_PER_POST, TRACK_MAX_ROWS_PER_SESSION, TRACK_MAX_DETAIL_CHARS,
  TRACK_SESSION_MAX_AGE_MS, TRACK_CUMULATIVE, buildVisitDetail, groupSessionsIntoVisits, mergeSummaries,
} from "@shared/engagement-events";
import { UPSELL_SCOPES, createUpsellDraft, upsellRecipients } from "./estimate-upsell";

type GetUser = (req: any, res: any) => any;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const money = (c?: number | null) =>
  c === null || c === undefined ? "" : `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const esc = (s?: string | null) =>
  String(s ?? "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]!));

/**
 * Reply-To for client-facing sends: the salesperson who created the bid, NOT
 * the generic org/admin inbox (the HCP behavior the owner hates — a client
 * hitting Reply must land with the person who sent the bid).
 */
async function senderReplyTo(createdByMemberId: string | null | undefined, fallback?: string | null): Promise<string | undefined> {
  if (createdByMemberId) {
    const [m] = await db.select({ email: crmMembers.email }).from(crmMembers)
      .where(eq(crmMembers.id, createdByMemberId)).limit(1);
    if (m?.email) return m.email;
  }
  return fallback || undefined;
}

// Same rule as lead-capture.ts: the left-most X-Forwarded-For is whatever the
// sender wrote, so it is never trusted (req.ip already honours "trust proxy").
const clientIp = (req: any) =>
  String(req.headers["cf-connecting-ip"] || req.ip || "")
    .split(",")[0].trim().slice(0, 60);

/**
 * A refresh is not a new view. Within this window, repeated opens from the
 * same IP update lastViewedAt but do not inflate viewCount (or spam the
 * events audit trail). First-view tracking is unaffected.
 */
const VIEW_DEDUPE_MIN = 30;

// ── Engagement + expiry: pure helpers (unit-tested in engagement.test.ts) ───

/**
 * Sent estimates expire — 7 days from the send by default. Defined in
 * entities.ts (the PATCH route's "marked sent" stamps the same clock) and
 * re-exported here, where the send route and its tests have always found it.
 */
export { ESTIMATE_EXPIRY_DAYS, estimateExpiryOnSend, estimateExpiryOnExtend };

/**
 * A heartbeat says "I was still here N seconds after the last one". Gaps are
 * capped: the page pings every 15s while visible, so anything beyond 60s
 * means the tab was hidden/backgrounded/asleep — not reading time. Counting
 * the full gap would turn an open-in-background tab into fake engagement.
 */
export const ENGAGEMENT_PING_CAP_SECS = 60;
export function engagementIncrement(lastPingAt: Date | null | undefined, now: Date): number {
  if (!lastPingAt) return 0;
  const gapSecs = Math.floor((now.getTime() - lastPingAt.getTime()) / 1000);
  if (gapSecs <= 0) return 0; // duplicate/out-of-order ping — never subtract
  return Math.min(gapSecs, ENGAGEMENT_PING_CAP_SECS);
}

/** CRM-side reads redact client IPs to the /24 (v4) or /48 (v6) prefix. */
export function redactIpPrefix(ip: string | null | undefined): string | null {
  if (!ip) return null;
  if (ip.includes(".")) {
    const parts = ip.split(".");
    return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.0/24` : null;
  }
  if (ip.includes(":")) return `${ip.split(":").slice(0, 3).join(":")}::/48`;
  return null;
}

// ── The email gate ──────────────────────────────────────────────────────────

/**
 * A public document serves only to a browser holding a client session whose
 * customerIds include the document's customer. Everyone else gets
 * 401 { requiresVerification: true } and the page renders the email-
 * verification challenge. Used by every public document route here and by the
 * public pay routes in payments.ts.
 */
export async function requireDocSession(req: any, res: any, customerId: string): Promise<boolean> {
  const ids = await resolveClientCustomerIds(req);
  if (ids.includes(customerId)) return true;
  res.status(401).json({
    message: "This document is private. Verify the email address it was sent to.",
    requiresVerification: true,
  });
  return false;
}

// ── Contractor preview ──────────────────────────────────────────────────────
// Org members preview the client page WITHOUT a client session. The bypass is
// an HMAC-signed 15-minute grant bound to ONE document — the kind is part of
// the signed string, so an estimate grant never opens an invoice with the same
// id or vice versa (SESSION_SECRET keyed, stateless). It is READ-ONLY:
// respond/pay/engagement still require the client session, and preview opens
// never touch view tracking.
const PREVIEW_TTL_MS = 15 * 60 * 1000;
const previewSecret = () => process.env.SESSION_SECRET || "";
type PreviewDoc = "estimate" | "invoice";

export function mintPreviewGrant(kind: PreviewDoc, docId: string, ttlMs = PREVIEW_TTL_MS): string {
  const exp = Date.now() + ttlMs;
  const sig = createHmac("sha256", previewSecret())
    .update(`${kind}-preview:${docId}:${exp}`).digest("hex").slice(0, 32);
  return `${exp}.${sig}`;
}

export function previewGrantValid(kind: PreviewDoc, docId: string, grant: string): boolean {
  const secret = previewSecret();
  if (!secret) return false;
  const m = /^(\d{10,16})\.([0-9a-f]{32})$/.exec(grant);
  if (!m) return false;
  const exp = Number(m[1]);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = createHmac("sha256", secret)
    .update(`${kind}-preview:${docId}:${exp}`).digest("hex").slice(0, 32);
  const a = Buffer.from(m[2]);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Why the client can't answer this estimate (approve, decline or pick scopes),
 * or null when they can. Runs after the answered/expired checks:
 *   • not_sent  — a draft (or one pulled back to draft) was never put in front
 *                 of the client, so it can't be signed yet;
 *   • not_open  — not a draft, but never sent from ConstructHUB either (a row
 *                 brought in by an import carries its status with no sentAt).
 *                 Nothing here pretends it was sent — sent_at is never
 *                 backfilled — so the client is told to ask for it;
 *   • superseded — the client already signed the other half of a scope
 *                 selection (the "your selections" estimate, or the original
 *                 it was generated from): one job, one contract;
 *   • withdrawn — the contractor cancelled it, or a newer selection replaced it.
 * `link` points the client at the document that took its place, when there is
 * one — always the same customer's, the only session that gets this far.
 * `companyName` is the letterhead name the page shows; when a caller doesn't
 * have it, it is resolved the same way (the estimate's division, else the org).
 */
async function estimateAnswerBlock(
  est: typeof crmEstimates.$inferSelect,
  companyName?: string | null,
): Promise<{ code: "not_sent" | "not_open" | "superseded" | "withdrawn"; message: string; link?: string } | null> {
  if (est.status === "draft") {
    return { code: "not_sent", message: "This estimate hasn't been sent yet, so it can't be approved or declined." };
  }
  if (!est.sentAt && est.status !== "cancelled") {
    let name = companyName ?? null;
    if (!name) {
      const [org] = await db.select().from(crmOrgs).where(eq(crmOrgs.id, est.orgId)).limit(1);
      name = org ? companyBranding(org, await resolveEstimateDivision(est)).name : null;
    }
    return {
      code: "not_open",
      message: `This estimate isn't open for online approval yet — ask ${name || "your contractor"} to send it from ConstructHUB.`,
    };
  }
  const cf = (est.customFields ?? {}) as Record<string, any>;
  const relatedIds = [cf.clientSelection?.newEstimateId, cf.selectedFromEstimateId]
    .filter((x): x is string => typeof x === "string" && x.length > 0);
  for (const id of relatedIds) {
    const [other] = await db.select({
      number: crmEstimates.number, approvedAt: crmEstimates.approvedAt,
      publicToken: crmEstimates.publicToken, customerId: crmEstimates.customerId,
    }).from(crmEstimates)
      .where(and(eq(crmEstimates.id, id), eq(crmEstimates.orgId, est.orgId))).limit(1);
    if (other?.approvedAt && other.customerId === est.customerId) {
      return {
        code: "superseded",
        message: `You already approved ${other.number ?? "another estimate"} for this job — that signed estimate is your contract.`,
        link: `/e/${other.publicToken}`,
      };
    }
  }
  if (est.status === "cancelled") {
    if (typeof cf.supersededByEstimateId === "string") {
      const [next] = await db.select({ publicToken: crmEstimates.publicToken, customerId: crmEstimates.customerId })
        .from(crmEstimates)
        .where(and(eq(crmEstimates.id, cf.supersededByEstimateId), eq(crmEstimates.orgId, est.orgId))).limit(1);
      return {
        code: "withdrawn",
        message: `This estimate was replaced by ${cf.supersededByNumber ?? "a newer one"} with your latest selections.`,
        ...(next && next.customerId === est.customerId ? { link: `/e/${next.publicToken}` } : {}),
      };
    }
    return { code: "withdrawn", message: "This estimate was withdrawn. Please contact us for an updated quote." };
  }
  return null;
}

/** What the homeowner is allowed to see. Hidden items and all costs are dropped. */
function publicEstimateView(
  est: typeof crmEstimates.$inferSelect,
  items: (typeof crmEstimateItems.$inferSelect)[],
  org: typeof crmOrgs.$inferSelect,
  cust: typeof crmCustomers.$inferSelect,
  division: Awaited<ReturnType<typeof resolveEstimateDivision>> = null,
) {
  // The taxable base the displayed tax was computed on. Hidden items still
  // count (they affect the total); only the item ROWS are dropped below.
  // Exposed so the client page can preview optional discounts live with the
  // same math the server applies on approve (server/crm/discounts.ts).
  const bases = lineBases(items);
  const taxableBaseCents = Math.max(0, bases.taxableCents - bases.lineDiscountCents);
  // The estimate's own copy of the Settings defaults — editing Settings later
  // never rewrites a document already out (older, pre-snapshot estimates
  // still print live Settings: doc-defaults.ts).
  const docText = estimateDocText(est, org);
  return {
    estimate: {
      id: est.id, number: est.number, title: est.title, status: est.status,
      introText: est.introText, termsText: est.termsText,
      footerText: docText.footerText,
      subtotalCents: est.subtotalCents, discountCents: est.discountCents,
      taxRateBps: est.taxRateBps,
      taxCents: est.taxCents, totalCents: est.totalCents, depositCents: est.depositCents, depositBps: est.depositBps,
      taxableBaseCents,
      approvedTotalCents: est.approvedTotalCents, selectedDiscounts: est.selectedDiscounts,
      expiresAt: est.expiresAt, sentAt: est.sentAt, createdAt: est.createdAt,
      approvedAt: est.approvedAt, declinedAt: est.declinedAt,
      signatureName: est.signatureName,
    },
    items: items
      .filter((i) => !i.hiddenFromClient)
      .map((i) => ({
        id: i.id, kind: i.kind, name: i.name, description: i.description,
        quantityMilli: i.quantityMilli, unit: i.unit,
        unitPriceCents: i.unitPriceCents,
        lineTotalCents: Math.round((i.unitPriceCents * i.quantityMilli) / 1000),
      })),
    company: {
      // The DIVISION's letterhead when the work belongs to one — a Florida
      // estimate never goes out under the WA HQ address.
      ...companyBranding(org, division),
      warrantyText: docText.warrantyText,
      // The bid headline this estimate was created with (shared/bid-headline.ts)
      // — opens the page above the scopes and items. Null on estimates made
      // before the org set one: an old bid never gains a new claim.
      bidHeadline: normalizeBidHeadline(est.bidHeadline),
      // Org-wide T&C render on a separate linked page (?terms=1), HCP-style —
      // never inline on the estimate itself. The estimate's snapshot of them.
      termsAndConditions: docText.companyTermsText,
      // The org's theme accent (server-resolved hex + hsl pair) — the public
      // page sets CSS variables from these verbatim.
      ...themePayload(org.customFields),
    },
    customer: {
      displayName: cust.displayName, email: cust.email, phone: cust.phone,
      // The client's own address — the 'Prepared for' block on the document
      // letterhead. Never anyone else's: this route is session-gated to this
      // exact customer.
      addressLine1: cust.addressLine1, addressLine2: cust.addressLine2,
      city: cust.city, state: cust.state, postalCode: cust.postalCode,
    },
  };
}

export function registerCrmPortalRoutes(app: Express, getDevUser: GetUser): void {
  // ── Send an estimate ──────────────────────────────────────────────────────

  app.post("/api/crm/estimates/:id/send", async (req: any, res) => {
    const user = getDevUser(req, res);
    if (!user) return;
    const ctx = await requireOrg(req, res, user.id);
    if (!ctx) return;
    if (!requirePermission(res, ctx, "manageEstimates")) return;

    const parsed = z.object({
      email: z.string().email().optional(),
      message: z.string().max(4000).optional(),
      /** Also text the link. Omitted → the org's default (customFields.smsEstimates). */
      sms: z.boolean().optional(),
    }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: "Invalid send request", issues: parsed.error.issues });

    const [est] = await db.select().from(crmEstimates)
      .where(and(eq(crmEstimates.orgId, ctx.org.id), eq(crmEstimates.id, req.params.id))).limit(1);
    if (!est) return res.status(404).json({ message: "Estimate not found" });
    const [cust] = await db.select().from(crmCustomers).where(eq(crmCustomers.id, est.customerId)).limit(1);
    if (!cust) return res.status(400).json({ message: "Customer not found" });

    const to = parsed.data.email || cust.email;
    if (!to) return res.status(400).json({ message: "This client has no email address. Add one first." });

    const base = getBaseUrl(req);
    const from = ctx.member.displayName || ctx.org.name;
    // Sending starts the expiry clock (default 7 days). Computed once here so
    // the email and the row agree.
    // A RE-send never shortens: if the contractor already extended this
    // estimate past the fresh 7-day window, the later date stands.
    const sentAt = new Date();
    const freshExpiry = estimateExpiryOnSend(sentAt);
    const expiresAt = est.expiresAt && est.expiresAt.getTime() > freshExpiry.getTime()
      ? est.expiresAt
      : freshExpiry;

    // Bid discounts: an estimate with no offers of its own inherits the org's
    // default set at send time — Settings decides the standard offers, the
    // per-estimate Discounts dialog still adjusts individual bids.
    const [anyOffer] = await db.select({ id: crmEstimateDiscounts.id }).from(crmEstimateDiscounts)
      .where(and(eq(crmEstimateDiscounts.orgId, ctx.org.id), eq(crmEstimateDiscounts.estimateId, est.id))).limit(1);
    const defaults = (ctx.org.customFields as any)?.discountDefaults;
    // Every default may be switched off: build the rows first, insert only if any
    // remain, and never let seeding block the send (Drizzle throws on an empty insert).
    const seed = !anyOffer && Array.isArray(defaults)
      ? defaults
          .filter((o: any) => o && o.enabled !== false && o.code && o.label)
          .slice(0, 20)
          .map((o: any, idx: number) => ({
            orgId: ctx.org.id, estimateId: est.id,
            code: String(o.code).slice(0, 40), label: String(o.label).slice(0, 120),
            percentBps: Math.max(0, Math.min(10_000, Math.round(Number(o.percentBps) || 0))),
            conditions: o.conditions ? cleanOfferConditions(String(o.conditions).slice(0, 1000)) : null,
            enabled: true, sortOrder: idx,
            // The org's tiered bundle rule travels with the offer (shared/scope-category.ts).
            rule: bundleRuleOf(o.rule) ?? orgDiscountRule(ctx.org.customFields, String(o.code)),
          }))
      : [];
    if (seed.length) {
      try {
        await db.insert(crmEstimateDiscounts).values(seed);
      } catch (e: any) {
        console.error("[crm] default discounts seed failed:", e?.message || e);
      }
    }

    // First-open pass: clicking from the inbox proves inbox possession, so the
    // email's own link signs the recipient straight in (single-use, redeemed by
    // page JS — see /api/client/auth/redeem). Valid as long as the estimate is.
    const pass = randomBytes(32).toString("hex");
    await db.insert(crmClientTokens).values({
      tokenHash: sha256(pass),
      customerIds: [cust.id],
      email: to.toLowerCase(),
      expiresAt,
    });
    const link = `${base}/e/${est.publicToken}?k=${pass}`;
    // The letterhead is the division's when the work belongs to one.
    const branding = companyBranding(ctx.org, await resolveEstimateDivision(est));

    // The email itself is shared with "Send me a proof" (estimate-email.ts),
    // so the proof is always exactly what the client gets.
    const { subject, html } = buildEstimateEmail({
      est, org: ctx.org, branding, customerName: cust.displayName,
      base, portalUrl: clientPortalBaseUrl(req), link, from,
      verifiesEmail: to, expiresAt, message: parsed.data.message,
    });

    let emailed = false;
    let emailError: string | null = null;
    try {
      await sendWithFallback({
        to,
        subject,
        html,
        replyTo: ctx.member.email || (await senderReplyTo(est.createdByMemberId, branding.email)),
      } as any);
      emailed = true;
    } catch (e: any) {
      emailError = String(e?.message || e).slice(0, 300);
      logError("[crm] estimate send failed:", emailError);
    }

    // Mark it sent even if SMTP failed — the link is live and copyable, so the
    // work is not lost. `emailed:false` tells the UI to offer the link instead.
    // A re-send after a decline/expiry/cancel REVIVES the estimate: the owner
    // edited it (PATCH) and is putting a fresh offer in front of the client,
    // so the stale decline/expiry must not keep greeting them.
    const revived = ["declined", "expired", "cancelled"].includes(est.status);
    const [row] = await db.update(crmEstimates).set({
      status: est.status === "draft" || revived ? "sent" : est.status,
      sentAt, expiresAt, sentToEmail: to, updatedAt: new Date(),
      ...(revived ? { declinedAt: null, declineReason: null } : {}),
    }).where(eq(crmEstimates.id, est.id)).returning();

    // Text the estimate link too, when the org (or this send) asked for it and
    // the client actually has a mobile. CLIENT texts require the org's own
    // registered client-texting number (dedicated) — carriers banned the shared
    // platform number texting on behalf of many businesses, so a platform-mode
    // org gets a clear refusal, never a silent platform-number send.
    // Best-effort: a carrier hiccup never undoes a send that already happened.
    const wantSms = parsed.data.sms ?? smsEstimatesDefault(ctx.org.customFields);
    let texted = false;
    let smsTo: string | null = null;
    let smsError: string | null = null;
    if (wantSms) {
      if (!orgCanTextClients(ctx.org.customFields)) {
        smsError = CLIENT_TEXT_NEEDS_OWN_NUMBER;
      } else {
        smsTo = normalizePhone(cust.phone);
        if (smsTo) {
          const r = await sendSms(
            smsTo,
            `${branding.name}: your estimate${est.number ? ` ${est.number}` : ""} for ${money(est.totalCents)} is ready — ${link}`,
            ctx.org.customFields,
            ctx.org.id,
          );
          texted = r.ok && r.provider !== "log";
          smsError = r.error ?? (r.provider === "log" ? "texting is not configured" : null);
        } else {
          smsError = "this client has no mobile number";
        }
      }
    }

    // Optional voice nudge (no carrier campaign needed for calls): ring the
    // client asking them to check their email. Fire-and-forget — a failed
    // call must never hold up or undo the send.
    if (voiceNudgeOnEstimate(ctx.org.customFields)) {
      const nudgeTo = normalizePhone(cust.phone);
      if (nudgeTo) {
        void placeEmailNudgeCall(nudgeTo, ctx.org)
          .then((r) => { if (!r.ok) console.warn("[voice] email-nudge call failed:", r.error); })
          .catch((e: any) => console.warn("[voice] email-nudge call failed:", e?.message || e));
      }
    }

    await logEvent(ctx.org.id, est.id, "sent", ctx.member.id, req, {
      to, emailed, emailError, texted, smsTo, smsError,
      resend: !!est.sentAt, revived: revived || undefined,
    });
    // The member's own audit trail (Team → Activity) — the estimate's event
    // trail above is per document and never showed up under the person.
    logActivity(ctx, "estimate.sent", {
      entityType: "estimate", entityId: est.id, customerId: est.customerId,
      meta: { number: est.number, to, emailed, texted, resend: !!est.sentAt },
    });
    // A bid out the door moves the job to Bid Submitted on its own (never back; a client with no project gets one).
    await advanceJobStage({
      orgId: ctx.org.id, to: "bid_submitted", trigger: "estimate.sent",
      actor: { memberId: ctx.member.id, label: ctx.member.displayName || ctx.member.email },
      projectId: row.projectId, estimate: row, meta: { number: est.number },
    });

    // Owner's "bid sent" notice — fires even when the client copy failed to
    // send (the estimate is marked sent either way; the link is live).
    await notifyOrgOwners({
      org: ctx.org,
      pref: "estimateSent",
      excludeEmails: [ctx.member.email],
      excludeMemberIds: [ctx.member.id],
      subject: `📤 Bid sent to ${cust.displayName}${est.number ? ` — ${est.number}` : ""} by ${actorLabel(memberActor(ctx.member))}`,
      bodyHtml:
        `<p><strong>${esc(ctx.member.displayName || from)}</strong> sent estimate ` +
        `<strong>${esc(est.number ?? "")}</strong> for <strong>${money(est.totalCents)}</strong> ` +
        `to <strong>${esc(cust.displayName)}</strong>.</p>`,
      link: `${portalBaseUrl(req)}/crm/estimates`,
      linkLabel: "Open estimates",
    });

    queueCrmEvent(ctx.org.id, "estimate.sent", {
      estimateId: est.id, number: est.number, customerId: est.customerId, projectId: est.projectId ?? null,
      totalCents: row.totalCents, to, resend: !!est.sentAt,
    });

    // (The linked project moved to Bid Submitted above — forward only; a change order sent on a job under way no
    // longer knocks it back to Proposal Sent.)

    res.json({ estimate: presentEstimate(row, ctx), link, emailed, emailError, texted, smsTo, smsError });
  });

  // ── Public: the client's estimate page ────────────────────────────────────
  // Email-gated: the URL token identifies the estimate; a client session (or a
  // contractor preview grant) authorises it. Viewing records first/last open +
  // a count — never for previews.

  app.get("/api/public/estimates/:token", async (req: any, res) => {
    const t = String(req.params.token || "");
    if (t.length < 24) return res.status(404).json({ message: "Not found" });

    const [est] = await db.select().from(crmEstimates).where(eq(crmEstimates.publicToken, t)).limit(1);
    if (!est) return res.status(404).json({ message: "This estimate link is no longer valid." });

    const [org] = await db.select().from(crmOrgs).where(eq(crmOrgs.id, est.orgId)).limit(1);
    const [cust] = await db.select().from(crmCustomers).where(eq(crmCustomers.id, est.customerId)).limit(1);
    if (!org || !cust) return res.status(404).json({ message: "Not found" });
    const division = await resolveEstimateDivision(est);
    const branding = companyBranding(org, division);

    // THE GATE — ahead of everything, expiry included. A contractor preview
    // grant bypasses it (read-only, untracked); everyone else needs a client
    // session covering this estimate's customer.
    const preview = previewGrantValid("estimate", est.id, String(req.query?.preview || ""));
    if (!preview && !(await requireDocSession(req, res, est.customerId))) return;

    // Expired and never answered: 410 BEFORE any document content is loaded.
    // The body carries only what the contact page needs — org name + public
    // contact details — never line items or totals. Approved/declined
    // estimates stay viewable (they're settled, and approval unlocks payment).
    if (est.expiresAt && est.expiresAt.getTime() < Date.now() && !est.approvedAt && !est.declinedAt) {
      return res.status(410).json({
        message: "This estimate has expired.",
        expired: true,
        expiredAt: est.expiresAt,
        company: { name: branding.name, email: branding.email, phone: branding.phone },
      });
    }

    const items = await db.select().from(crmEstimateItems)
      .where(eq(crmEstimateItems.estimateId, est.id)).orderBy(asc(crmEstimateItems.sortOrder));
    // Good/better/best. showTotal defaults false: Leap leaked pricing by
    // displaying tier totals, which scared clients off before they read the scope.
    const options = await db.select().from(crmEstimateOptions)
      .where(eq(crmEstimateOptions.estimateId, est.id)).orderBy(asc(crmEstimateOptions.tier));

    // Open tracking — the "you can see it was opened" feature. Only counted
    // once the estimate has actually been sent, so internal preview clicks
    // don't create a false "client viewed it" — and a preview-grant open is
    // the contractor by definition, so it skips this entirely.
    let current = est;
    if (!preview && est.sentAt && !est.approvedAt && !est.declinedAt) {
      // Dedupe: count at most one view per IP per window. lastViewedAt still
      // moves on every open (a visit really happened); viewCount and the
      // events trail only move when this looks like a genuinely new view.
      const ip = clientIp(req);
      let countView = true;
      if (ip && est.firstViewedAt) {
        const recent = await db.select({ id: crmEstimateEvents.id }).from(crmEstimateEvents)
          .where(and(
            eq(crmEstimateEvents.estimateId, est.id),
            eq(crmEstimateEvents.type, "viewed"),
            eq(crmEstimateEvents.ip, ip),
            sql`${crmEstimateEvents.createdAt} >= now() - make_interval(mins => ${VIEW_DEDUPE_MIN})`,
          )).limit(1);
        countView = recent.length === 0;
      }
      const first = est.firstViewedAt ?? new Date();
      const [updated] = await db.update(crmEstimates).set({
        firstViewedAt: first,
        lastViewedAt: new Date(),
        viewCount: (est.viewCount ?? 0) + (countView ? 1 : 0),
        status: est.status === "sent" ? "viewed" : est.status,
      }).where(eq(crmEstimates.id, est.id)).returning();
      current = updated ?? est;
      if (countView) {
        if (!est.firstViewedAt) {
          await logEvent(est.orgId, est.id, "viewed", "client", req, { firstView: true });
          // Like invoice.viewed: once, on the client's first real open.
          queueCrmEvent(est.orgId, "estimate.viewed", {
            estimateId: est.id, number: est.number, customerId: est.customerId, projectId: est.projectId ?? null,
          });
          // Tell the sender the moment it's first opened.
          notifyOwner(est.orgId, est, cust, org, "opened").catch(() => {});
        } else {
          await logEvent(est.orgId, est.id, "viewed", "client", req, { firstView: false });
          // A deduped REPEAT open: the client came back to their bid — fire the
          // once-per-day "call them" alert (no-op when already alerted today).
          maybeAlertReengagement({ est, org, cust, req })
            .catch((e: any) => console.error("[crm] reengagement alert failed:", e?.message || e));
        }
      }
    }
    if (!preview) {
      await db.update(crmCustomers).set({ portalLastSeenAt: new Date() })
        .where(eq(crmCustomers.id, cust.id)).catch(() => {});
    }

    // Server-side paid flag — the client must never infer "paid" from the
    // ?paid=1 redirect parameter alone. A deposit with a small refund on it
    // ("partially_refunded") is still paid: the page must not offer it again.
    const settledPayments = await db.select({ id: crmPayments.id }).from(crmPayments)
      .where(and(eq(crmPayments.estimateId, est.id), inArray(crmPayments.status, ["succeeded", "partially_refunded"]))).limit(1);

    // The client must always see WHO their salesperson is and how to reach
    // them — the estimate writer first, the project's sales rep as fallback.
    let salesRep: { name: string; email: string | null; phone: string | null; role: string } | null = null;
    {
      let repId = est.createdByMemberId ?? null;
      if (!repId && est.projectId) {
        const [p] = await db.select({ sales: crmProjects.salesMemberId }).from(crmProjects)
          .where(eq(crmProjects.id, est.projectId)).limit(1);
        repId = p?.sales ?? null;
      }
      if (repId) {
        const [m] = await db.select().from(crmMembers)
          .where(and(eq(crmMembers.id, repId), eq(crmMembers.orgId, est.orgId))).limit(1);
        if (m) salesRep = {
          name: m.displayName || m.email || "Your salesperson",
          email: m.email, phone: m.phone,
          role: m.role === "owner" ? "Owner" : m.role === "sales" ? "Sales" : "Project Manager",
        };
        // The owner/admin login is a shared office account, so clients get the division's contact instead:
        // its named contact person (custom_fields.contactMemberId) if set, else the division's office line and
        // inbox (owner, 2026-10-21: Alpine WA → Andrey; FL → the FL office).
        // Shared with the client portal's Contact us (client-contact.ts / divisions.ts).
        if (salesRep && isSharedOfficeLogin(m) && m.id === est.createdByMemberId) {
          const div = await resolveEstimateDivision(est);
          const cm = await divisionContactMember(est.orgId, div);
          if (cm) {
            salesRep = { name: cm.displayName || cm.email || salesRep.name, email: cm.email, phone: cm.phone, role: "Sales" };
          } else if (div?.phone || div?.email) {
            salesRep = { ...salesRep, name: div.name || salesRep.name, phone: div.phone || salesRep.phone, email: div.email || salesRep.email };
          }
        }
      }
    }

    const view = publicEstimateView(current, items, org, cust, division);
    // Optional discount offers the client may tick (enabled ones only). The
    // client page previews with them; the approve route re-computes from the
    // server's own rows, so these are presentation, never input.
    const discountOffers = await db.select().from(crmEstimateDiscounts)
      .where(and(
        eq(crmEstimateDiscounts.orgId, est.orgId),
        eq(crmEstimateDiscounts.estimateId, est.id),
        eq(crmEstimateDiscounts.enabled, true),
      ))
      .orderBy(asc(crmEstimateDiscounts.sortOrder), asc(crmEstimateDiscounts.createdAt));
    // Not answerable (a draft, an imported row never sent from here, the
    // other half of an already-signed scope selection, or withdrawn): the
    // page renders read-only with this notice.
    const answerBlock = current.approvedAt || current.declinedAt
      ? null : await estimateAnswerBlock(current, view.company.name);
    // "Your home in 3D": a live HOVER share link for THIS estimate's customer only (null otherwise; the
    // contractor's login-only hover.to/3d viewer is never sent to the client).
    const home3d = await clientHome3dForEstimate(est).catch(() => null);
    // The in-app 3D viewer for the same customer (/api/public/estimates/:token/model3d) — no HOVER login needed.
    const viewer3d = !!(await viewerMeasurementForEstimate(est, { offeredOnly: true }).catch(() => null));
    res.json({
      ...view,
      home3d,
      viewer3d,
      preview: preview || undefined, // read-only: the page hides approve/pay
      answerBlock: answerBlock ?? undefined,
      salesRep,
      // paymentProcessing: a bank transfer finished checkout and is still clearing. The page must say so (and
      // hide Pay) from the server's word, not only from the ?paid=1 redirect that a reopened link no longer has.
      estimate: { ...view.estimate, paid: settledPayments.length > 0, paymentProcessing: !settledPayments.length && (await clearingCents({ estimateId: est.id })) > 0 },
      // A tiered bundle shows what THESE lines earn (or "not available" + why); the approve route recomputes it.
      // basePercentBps + rule let the page re-price a tiered offer for the option being viewed or the scopes ticked
      // (shared effectiveOffer, the same function the server uses on approve).
      discountOffers: offersForLines(discountOffers.map((o) => ({ ...o, rule: o.rule ?? orgDiscountRule(org?.customFields, o.code) })), items).map(({ offer: o, percentBps, available, unavailableReason, rule }) => ({
        id: o.id, code: o.code, label: o.label,
        percentBps, basePercentBps: o.percentBps, rule,
        conditions: cleanOfferConditions(o.conditions), available, unavailableReason,
        ruleText: rule ? bundleRuleText(rule) : null,
      })),
      // The scope categories on the estimate's own lines (hidden ones too — they count for the bundle on approve).
      docCategories: [...new Set(items.filter((i) => i.kind !== "discount").map((i) => lineCategory(i)))],
      // The org's bundle rule, for the "add roofing and save 2%" prompt (null when the org has none).
      bundleRule: orgDiscountRule(org?.customFields, "bundle"),
      // Option 1 (the estimate's own lines) was cancelled: those lines are not on offer and can't be approved.
      // Scopes the client already asked to see from here ("Yes, show me my roofing bid").
      upsellRequested: Object.keys(((est.customFields as any)?.upsellRequests ?? {}) as object),
      mainCancelled: options.some((o) => (o as any).isMain && (o as any).cancelledAt) || undefined,
      // Customer can approve: only one option, or any (estimate-options.ts); select-options enforces it.
      optionApproval: (est.customFields as any)?.optionApproval === "one" ? "one" : "any",
      options: options.filter((o) => !(o as any).cancelledAt).map((o) => {
        // An option carrying its own line items is a client-selectable scope;
        // subtotal/taxable are recomputed here so the page's live total can
        // never drift from what select-options would generate. A selectable
        // scope ALWAYS shows its price — the client is choosing between
        // priced scopes and the running total is the point; showTotal only
        // governs the legacy display tiers (no items) below.
        // The bases come from the SAME function the regenerated estimate is
        // totalled with (shared/estimate-totals.ts), over the same item
        // defaults select-options applies when it copies the scope.
        const scopeItems = Array.isArray(o.items) ? (o.items as any[]) : [];
        const bases = lineBases(scopeItems.map((i) => ({
          kind: typeof i.kind === "string" ? i.kind : "labor",
          unitPriceCents: i.unitPriceCents ?? 0,
          quantityMilli: i.quantityMilli ?? 1000,
          taxable: i.taxable !== false,
        })));
        return {
          id: o.id, name: o.name, tier: o.tier, description: o.description,
          recommended: o.recommended,
          totalCents: o.showTotal ? o.totalCents : undefined,
          selectedAt: o.selectedAt,
          selectable: scopeItems.length > 0,
          subtotalCents: scopeItems.length ? bases.subtotalCents : undefined,
          lineDiscountCents: scopeItems.length ? bases.lineDiscountCents : undefined,
          taxableCents: scopeItems.length ? bases.taxableCents : undefined,
          // The page's option tabs: Option 1 (is_main) IS the estimate's own lines; any other option with lines
          // can be shown as the document (visible lines + totals). Display only; approving/selecting is unchanged.
          isMain: !!(o as any).isMain,
          doc: scopeItems.length ? optionDocument(o.id, scopeItems, est.taxRateBps ?? 0) : undefined,
          categories: [...new Set(scopeItems.filter((i) => i.kind !== "discount").map((i) => lineCategory(i)))],
        };
      }),
      // A selection-generated estimate pre-ticks the discounts the client
      // already chose on the source document (matched by code against THIS
      // estimate's own offer rows — ids are per-estimate).
      preselectedDiscounts: (() => {
        const codes = (est.customFields as any)?.preselectedDiscountCodes;
        if (!Array.isArray(codes) || !codes.length) return undefined;
        return discountOffers.filter((o) => codes.includes(o.code)).map((o) => o.id);
      })(),
    });
  });

  /** Client approves or declines. Gated like the read: approving IS signing,
   *  so a forwarded link alone must never be enough — and a preview grant
   *  deliberately does NOT work here (read-only). */
  app.post("/api/public/estimates/:token/respond", async (req: any, res) => {
    const t = String(req.params.token || "");
    const parsed = z.object({
      decision: z.enum(["approve", "decline"]),
      signatureName: z.string().min(2).max(120).optional(),
      reason: z.string().max(2000).optional(),
      // Optional discount offer ids the client ticked. Ids only — percentages
      // and totals are re-derived from the server's own rows below.
      selectedDiscounts: z.array(z.string().max(64)).max(20).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Invalid response", issues: parsed.error.issues });

    const [est] = await db.select().from(crmEstimates).where(eq(crmEstimates.publicToken, t)).limit(1);
    if (!est) return res.status(404).json({ message: "This estimate link is no longer valid." });
    if (!(await requireDocSession(req, res, est.customerId))) return;
    if (est.approvedAt || est.declinedAt) {
      return res.status(409).json({ message: "This estimate has already been responded to." });
    }
    if (est.expiresAt && est.expiresAt.getTime() < Date.now()) {
      return res.status(410).json({ message: "This estimate has expired. Please contact us for an updated quote." });
    }
    // A draft, a withdrawn estimate, or the other half of a scope selection
    // the client already signed can't be answered — one job, one contract.
    const block = await estimateAnswerBlock(est);
    if (block) return res.status(409).json({ message: block.message, code: block.code, link: block.link });
    if (parsed.data.decision === "approve" && !parsed.data.signatureName) {
      return res.status(400).json({ message: "Please type your name to approve." });
    }
    // Option 1 IS this document's lines: once the contractor cancels it ("hidden from the client"), signing the
    // document would sign a withdrawn option. The client picks one of the remaining options instead.
    if (parsed.data.decision === "approve") {
      const opts = await db.select().from(crmEstimateOptions).where(eq(crmEstimateOptions.estimateId, est.id));
      if (opts.some((o) => (o as any).isMain && (o as any).cancelledAt)) {
        return res.status(409).json({
          code: "main_option_cancelled",
          message: "That option was withdrawn. Please choose one of the other options on this estimate.",
        });
      }
    }

    const approve = parsed.data.decision === "approve";

    // Optional client-selected discounts: the total is RE-COMPUTED here from
    // the line items and the server's own enabled offers — the client's
    // preview total is never trusted (integer cents; the math is documented
    // in server/crm/discounts.ts). Declines never touch the numbers.
    const approval = approve
      ? await recomputeApprovalTotals(est.orgId, est.id, est.taxRateBps ?? 0, parsed.data.selectedDiscounts ?? [])
      : null;

    const [row] = await db.update(crmEstimates).set({
      status: approve ? "approved" : "declined",
      approvedAt: approve ? new Date() : null,
      declinedAt: approve ? null : new Date(),
      declineReason: approve ? null : (parsed.data.reason ?? null),
      signatureName: approve ? parsed.data.signatureName ?? null : null,
      signatureIp: approve ? clientIp(req) : null,
      ...(approval
        ? { approvedTotalCents: approval.totals.totalCents, selectedDiscounts: approval.selections }
        : {}),
      updatedAt: new Date(),
    }).where(and(eq(crmEstimates.id, est.id), isNull(crmEstimates.approvedAt), isNull(crmEstimates.declinedAt))).returning();
    // A second response that raced this one (double tap, two signers) lost:
    // nothing below (contract, stage, webhooks) may run twice.
    if (!row) return res.status(409).json({ message: "This estimate has already been responded to." });

    await logEvent(est.orgId, est.id, approve ? "approved" : "declined", "client", req, {
      signatureName: parsed.data.signatureName, reason: parsed.data.reason,
      ...(approval && approval.selections.length
        ? { selectedDiscounts: approval.selections.map((s) => s.code), approvedTotalCents: approval.totals.totalCents }
        : {}),
    });

    // Approving advances the project — Leap's "Job Awarded" gate. The contract
    // value is the APPROVED total (after any selected optional discounts).
    queueCrmEvent(est.orgId, approve ? "estimate.approved" : "estimate.declined", {
      estimateId: est.id, number: est.number, customerId: est.customerId, projectId: est.projectId ?? null,
      ...(approve
        ? { approvedTotalCents: row.approvedTotalCents ?? row.totalCents, signatureName: row.signatureName }
        : { reason: row.declineReason }),
    });

    if (approve) {
      // The signature moves the job to Approved on its own (never back from a later stage; a client with no
      // project gets one from this estimate) and starts the "call to schedule the start date" reminder.
      await advanceJobStage({
        orgId: est.orgId, to: "approved", trigger: "estimate.approved", actor: { label: "client" },
        projectId: est.projectId, estimate: row, contractValueCents: approval?.totals.totalCents ?? est.totalCents,
        meta: { number: est.number, signatureName: row.signatureName },
      });
    } else if (est.projectId) {
      const [proj] = await db.select({ status: crmProjects.status }).from(crmProjects)
        .where(and(eq(crmProjects.orgId, est.orgId), eq(crmProjects.id, est.projectId))).limit(1).catch(() => []);
      // Only a job still at Bid / Bid Submitted goes back to estimating: a declined change order on an approved,
      // scheduled or running job never knocks the job back (the stage only moves forward on its own).
      const stillBidding = proj && stageIndex(stageOfProjectStatus(proj.status)) <= stageIndex("bid_submitted") && proj.status !== "estimating";
      const moved = stillBidding ? await db.update(crmProjects).set({
        status: "estimating", stageChangedAt: new Date(), updatedAt: new Date(),
      } as any).where(and(eq(crmProjects.orgId, est.orgId), eq(crmProjects.id, est.projectId), eq(crmProjects.status, proj.status)))
        .returning({ id: crmProjects.id }).catch(() => []) : [];
      if (proj && moved.length) queueProjectStageChange(est.orgId, est.projectId, proj.status, "estimating");
    }

    const [org] = await db.select().from(crmOrgs).where(eq(crmOrgs.id, est.orgId)).limit(1);
    const [cust] = await db.select().from(crmCustomers).where(eq(crmCustomers.id, est.customerId)).limit(1);
    if (org && cust) {
      notifyOwner(est.orgId, row, cust, org, approve ? "approved" : "declined", parsed.data.reason).catch(() => {});
      // The PM's "job awarded" heads-up — separate from the owner's copy,
      // gated by its own notificationPref (jobApproved, default ON).
      if (approve) notifyJobApproved(req, est, row, cust, org).catch(() => {});
      // Approval mints the signed contract: PDF built, stored (kind='contract'),
      // emailed to client AND admin, listed in the client portal. Fire-and-
      // forget — a generation/delivery failure must NEVER break the approval.
      if (approve) void deliverSignedContract(req, row, cust, org).catch((e: any) =>
        console.error("[crm] contract delivery failed:", String(e?.message || e).slice(0, 300)));
    }

    res.json({ ok: true, status: row.status });
  });

  /**
   * Client-selectable scopes ("good/better/best", mix-and-match): the client
   * ticks options on the public page; this regenerates the estimate with ONLY
   * the chosen scopes' items, so the normal approve flow signs exactly what
   * they picked. The original is never deleted — it's the contractor's
   * record — and re-selecting supersedes the previous generated estimate
   * (cancelled with a pointer to its replacement), never a zombie duplicate.
   * Gated like the read: the client's session must cover the customer.
   */
  app.post("/api/public/estimates/:token/select-options", async (req: any, res) => {
    const t = String(req.params.token || "");
    const parsed = z.object({
      optionIds: z.array(z.string().max(64)).min(1).max(20),
      selectedDiscounts: z.array(z.string().max(64)).max(20).optional(),
    }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: "Invalid selection", issues: parsed.error.issues });

    const [est] = await db.select().from(crmEstimates).where(eq(crmEstimates.publicToken, t)).limit(1);
    if (!est) return res.status(404).json({ message: "This estimate link is no longer valid." });
    if (!(await requireDocSession(req, res, est.customerId))) return;
    if (est.approvedAt || est.declinedAt) {
      return res.status(409).json({ message: "This estimate has already been responded to." });
    }
    if (est.expiresAt && est.expiresAt.getTime() < Date.now()) {
      return res.status(410).json({ message: "This estimate has expired. Please contact us for an updated quote." });
    }
    const block = await estimateAnswerBlock(est);
    if (block) return res.status(409).json({ message: block.message, code: block.code, link: block.link });

    const options = (await db.select().from(crmEstimateOptions)
      .where(eq(crmEstimateOptions.estimateId, est.id)).orderBy(asc(crmEstimateOptions.tier)))
      .filter((o) => !(o as any).cancelledAt); // a cancelled option is not on offer
    const byId = new Map(options.map((o) => [o.id, o]));
    // "Customer can approve: Only one option" — the server, not the page, holds the line.
    if ((est.customFields as any)?.optionApproval === "one" && new Set(parsed.data.optionIds).size > 1) {
      return res.status(400).json({ message: "Please choose just one option for this estimate." });
    }
    const chosen: typeof options = [];
    for (const id of [...new Set(parsed.data.optionIds)]) {
      const o = byId.get(id);
      if (!o) return res.status(400).json({ message: "One of those options doesn't belong to this estimate." });
      if (!Array.isArray(o.items) || !(o.items as any[]).length) {
        return res.status(400).json({ message: `"${o.name}" has no priced scope to select.` });
      }
      chosen.push(o);
    }

    // Discount ids are validated against the ORIGINAL's own enabled offers —
    // ids only, percentages are never taken from the client.
    // Priced on the CHOSEN scopes' lines (a bundle earned by Option 1 isn't earned by Option 2 alone).
    const selections = await resolveSelectedOffers(est.orgId, est.id, parsed.data.selectedDiscounts ?? [],
      chosen.flatMap((o) => o.items as any[]));

    // Numbered under the per-org lock (entities.ts nextDocNumber) — never
    // count(*)+1, which repeats after a delete and races a concurrent create.
    const [newEst] = await db.transaction(async (tx) => tx.insert(crmEstimates).values({
      orgId: est.orgId, customerId: est.customerId, projectId: est.projectId,
      number: await nextDocNumber(tx, crmEstimates, est.orgId, "E"),
      // One alternative option chosen: its own lines name it (Option 1's title would describe the wrong scopes).
      title: (chosen.length === 1 && !(chosen[0] as any).isMain
        ? `${autoTitleFrom(chosen[0].items as any[]) || chosen[0].name} — ${chosen[0].name}`
        : `${est.title} — your selections`).slice(0, 200),
      introText: est.introText, termsText: est.termsText,
      // The same footer/warranty/terms the client was shown on the original
      // (an older original without a snapshot keeps following Settings, too).
      footerText: est.footerText, warrantyText: est.warrantyText, companyTermsText: est.companyTermsText,
      defaultsSnapshotAt: est.defaultsSnapshotAt, depositBps: est.depositBps,
      bidHeadline: est.bidHeadline,
      taxRateBps: est.taxRateBps,
      publicToken: randomBytes(24).toString("hex"),
      status: "sent", sentAt: new Date(), sentToEmail: est.sentToEmail,
      // Picking scopes doesn't extend the deal — the new document inherits
      // the original's expiry.
      expiresAt: est.expiresAt,
      createdByMemberId: est.createdByMemberId,
      // The client's selections stay in the original's division.
      divisionId: est.divisionId,
      customFields: {
        selectedFromEstimateId: est.id,
        selectedFromNumber: est.number ?? null,
        selectedOptionNames: chosen.map((o) => o.name),
        preselectedDiscountCodes: selections.map((s) => s.code),
      },
    } as any).returning());

    const scopeItems = chosen.flatMap((o) => o.items as any[]);
    await db.insert(crmEstimateItems).values(
      scopeItems.map((i, idx) => ({
        orgId: est.orgId, estimateId: newEst.id,
        kind: typeof i.kind === "string" ? i.kind : "labor",
        name: String(i.name ?? "Item").slice(0, 300),
        description: i.description ?? null,
        quantityMilli: i.quantityMilli ?? 1000,
        unit: i.unit ?? null,
        unitPriceCents: i.unitPriceCents ?? 0,
        unitCostCents: i.unitCostCents ?? null,
        taxable: i.taxable !== false,
        hiddenFromClient: i.hiddenFromClient === true,
        scopeCategory: typeof i.scopeCategory === "string" ? i.scopeCategory : null,
        sortOrder: idx,
      })) as any,
    );

    // The offers travel with the deal so the client can adjust ticks before
    // approving the regenerated document (pre-ticked by code in the payload).
    const offers = await db.select().from(crmEstimateDiscounts)
      .where(and(
        eq(crmEstimateDiscounts.orgId, est.orgId),
        eq(crmEstimateDiscounts.estimateId, est.id),
        eq(crmEstimateDiscounts.enabled, true),
      ))
      .orderBy(asc(crmEstimateDiscounts.sortOrder), asc(crmEstimateDiscounts.createdAt));
    if (offers.length) {
      await db.insert(crmEstimateDiscounts).values(
        offers.map((o, idx) => ({
          orgId: est.orgId, estimateId: newEst.id,
          code: o.code, label: o.label, percentBps: o.percentBps,
          conditions: cleanOfferConditions(o.conditions), enabled: true, sortOrder: idx, rule: o.rule ?? null,
        })) as any,
      );
    }

    const fresh = await recalcEstimate(est.orgId, newEst.id);
    const newNumber = fresh?.number ?? newEst.number;
    await logEvent(est.orgId, newEst.id, "created", "client", req, {
      from: est.number ?? est.id, options: chosen.map((o) => o.name),
    });

    // Re-selection supersedes the previous generated estimate — cancelled
    // with a pointer to its replacement, never a zombie duplicate.
    const prior = await db.select().from(crmEstimates)
      .where(and(
        eq(crmEstimates.orgId, est.orgId),
        sql`${crmEstimates.customFields}->>'selectedFromEstimateId' = ${est.id}`,
        sql`${crmEstimates.id} <> ${newEst.id}`,
        isNull(crmEstimates.approvedAt), isNull(crmEstimates.declinedAt),
      ));
    for (const p of prior) {
      if (p.status === "cancelled") continue;
      await db.update(crmEstimates).set({
        status: "cancelled", updatedAt: new Date(),
        customFields: {
          ...((p.customFields as Record<string, unknown> | null) ?? {}),
          supersededAt: new Date().toISOString(),
          supersededByEstimateId: newEst.id,
          supersededByNumber: newNumber,
        },
      }).where(eq(crmEstimates.id, p.id));
      await logEvent(est.orgId, p.id, "cancelled", "client", req, { supersededBy: newNumber });
    }

    // The contractor sees the selection on the ORIGINAL's trail (event +
    // audit row) and on the document itself.
    await db.update(crmEstimates).set({
      customFields: {
        ...((est.customFields as Record<string, unknown> | null) ?? {}),
        clientSelection: {
          at: new Date().toISOString(),
          optionNames: chosen.map((o) => o.name),
          newEstimateId: newEst.id,
          newEstimateNumber: newNumber,
        },
      },
      updatedAt: new Date(),
    }).where(eq(crmEstimates.id, est.id));
    await logEvent(est.orgId, est.id, "options_selected", "client", req, {
      options: chosen.map((o) => o.name), newEstimateNumber: newNumber,
      totalCents: fresh?.totalCents ?? 0,
    });
    recordActivity({
      orgId: est.orgId, actorLabel: "client",
      action: "estimate_options_selected",
      entityType: "estimate", entityId: est.id, customerId: est.customerId,
      meta: {
        options: chosen.map((o) => o.name), newEstimateNumber: newNumber,
        totalCents: fresh?.totalCents ?? 0,
      },
    });

    res.json({
      ok: true,
      token: newEst.publicToken,
      estimateId: newEst.id,
      number: newNumber,
      totalCents: fresh?.totalCents ?? 0,
    });
  });

  /**
   * "Yes, show me my roofing bid" (estimate-upsell.ts). Gated like the read; a preview grant never gets here.
   * Once per estimate + scope: the claim is written to the estimate before the draft is made, so a double click or
   * a second tab gets "already asked" instead of a second draft and a second email.
   */
  app.post("/api/public/estimates/:token/upsell", async (req: any, res) => {
    const t = String(req.params.token || "");
    const parsed = z.object({ scope: z.enum(UPSELL_SCOPES) }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: "Invalid request" });
    if (!rateAllow(`upsell:${clientIp(req) ?? "?"}`, 10)) {
      return res.status(429).json({ message: "Too many requests — please try again in a few minutes." });
    }
    const [est] = await db.select().from(crmEstimates).where(eq(crmEstimates.publicToken, t)).limit(1);
    if (!est) return res.status(404).json({ message: "This estimate link is no longer valid." });
    if (!(await requireDocSession(req, res, est.customerId))) return;
    if (!est.sentAt) return res.status(409).json({ message: "This estimate hasn't been sent yet." });
    const scope = parsed.data.scope;

    const claimed = await db.execute(sql`
      UPDATE crm_estimates SET custom_fields = coalesce(custom_fields, '{}'::jsonb) || jsonb_build_object('upsellRequests',
        coalesce(custom_fields->'upsellRequests', '{}'::jsonb) || jsonb_build_object(${scope}::text, jsonb_build_object('at', now())))
      WHERE id = ${est.id} AND (custom_fields->'upsellRequests'->${scope}::text) IS NULL
      RETURNING id`);
    if (!((claimed as any).rows ?? claimed).length) return res.json({ ok: true, already: true });

    const [org] = await db.select().from(crmOrgs).where(eq(crmOrgs.id, est.orgId)).limit(1);
    const [cust] = await db.select().from(crmCustomers).where(eq(crmCustomers.id, est.customerId)).limit(1);
    if (!org || !cust) return res.status(404).json({ message: "This estimate link is no longer valid." });

    let draft: Awaited<ReturnType<typeof createUpsellDraft>> | null = null;
    try {
      draft = await createUpsellDraft(est, cust, org, scope);
    } catch (e: any) {
      // The request still reaches the team; they build the bid by hand.
      console.error("[crm] upsell draft failed:", String(e?.message || e).slice(0, 300));
    }
    await db.execute(sql`
      UPDATE crm_estimates SET custom_fields = jsonb_set(custom_fields, ARRAY['upsellRequests', ${scope}::text],
        jsonb_build_object('at', now(), 'draftEstimateId', ${draft?.id ?? null}::text, 'draftNumber', ${draft?.number ?? null}::text))
      WHERE id = ${est.id}`);

    const scopeName = scope === "windows" ? "windows" : scope;
    await logEvent(est.orgId, est.id, "upsell_requested", "client", req, { scope, draftNumber: draft?.number ?? null });
    recordActivity({
      orgId: est.orgId, actorLabel: cust.displayName || "client",
      action: "estimate.upsell_requested",
      entityType: "estimate", entityId: est.id, customerId: est.customerId,
      meta: { number: est.number, scope: scopeName, draftNumber: draft?.number ?? null, draftEstimateId: draft?.id ?? null },
    });

    const title = `${cust.displayName} asked to see a ${scopeName} bid from ${est.number ?? "their estimate"}`;
    const link = `/crm/clients/${cust.id}${draft ? `?openEstimate=${draft.id}` : ""}`;
    const who = await upsellRecipients(est);
    await notifyMembers({
      org, pref: "clientComments", type: "estimate.upsell_requested", title,
      body: draft ? `Draft ${draft.number} is ready for you to review and send.` : "Build the bid and send it to them.",
      link, extraMemberIds: who.memberIds,
    });
    if (who.emails.length) {
      const body = `<p><strong>${esc(cust.displayName)}</strong> was looking at ${esc(est.number ?? "their estimate")} and asked to see a <strong>${esc(scopeName)}</strong> bid too.</p>
        ${draft
          ? `<p>Draft <strong>${esc(draft.number ?? "")}</strong> is waiting for you${draft.measured ? ", sized from their HOVER report" : " (no HOVER measurement for it yet, so check the quantity)"}${draft.priced ? "" : " (no price-book price for this scope, so price it)"}. Review it and send it — nothing has gone to the client.</p>`
          : `<p>Please put the bid together and send it to them.</p>`}
        <p><a href="${getBaseUrl(req)}${link}">Open ${esc(cust.displayName)} in ConstructHUB</a></p>`;
      await sendWithFallback({
        to: who.emails.join(","),
        subject: title,
        html: `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">${body}</div>`,
      } as any).catch((e: any) => console.error("[crm] upsell notify failed:", e?.message || e));
    }
    res.json({ ok: true });
  });

  // ── Email verification challenge ──────────────────────────────────────────
  // The gate's other half. ALWAYS 200 { sent: true } — matching or not,
  // mailing or not, must be indistinguishable (the same anti-enumeration rule
  // as the client portal's request-link). Rate buckets key on the IP, the
  // document token, and the REQUESTED address — all known to the requester
  // either way, so a 429 can't oracle the match. Only a match against the
  // customer's email (or the address the document was actually sent to)
  // mints a magic link, scoped to JUST that customer, landing back on the
  // document itself.
  // Per-IP is the loosest bucket (real households/offices NAT behind one
  // address) — the per-token and per-email buckets are the actual guards.
  const VA_IP_LIMIT = 60;
  const VA_TOKEN_LIMIT = 10;
  const VA_EMAIL_LIMIT = 5;

  app.post("/api/public/verify-access", async (req: any, res) => {
    const parsed = z.object({
      docType: z.enum(["estimate", "invoice"]),
      token: z.string().min(24).max(120),
      email: z.string().email().max(320),
    }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: "Enter a valid email address" });
    const { docType, token: t } = parsed.data;
    const email = parsed.data.email.trim().toLowerCase();

    if (!rateAllow(`va-ip:${clientIp(req)}`, VA_IP_LIMIT)
      || !rateAllow(`va-tok:${t}`, VA_TOKEN_LIMIT)
      || !rateAllow(`va-em:${email}`, VA_EMAIL_LIMIT)) {
      return res.status(429).json({ message: "Too many requests. Please try again later." });
    }

    let cust: typeof crmCustomers.$inferSelect | undefined;
    let org: typeof crmOrgs.$inferSelect | undefined;
    let sentTo: string | null = null;
    let docLabel = "a document";
    let nextPath = "";
    let estId: string | null = null;
    let sharedEmails: string[] = [];
    if (docType === "estimate") {
      const [est] = await db.select().from(crmEstimates).where(eq(crmEstimates.publicToken, t)).limit(1);
      if (est) {
        [cust] = await db.select().from(crmCustomers).where(eq(crmCustomers.id, est.customerId)).limit(1);
        [org] = await db.select().from(crmOrgs).where(eq(crmOrgs.id, est.orgId)).limit(1);
        sentTo = est.sentToEmail;
        docLabel = est.number ? `estimate ${est.number}` : "an estimate";
        nextPath = `/e/${t}`;
        estId = est.id;
        // Emails the CLIENT explicitly shared this estimate with (see the
        // /share route below) are allowed through the same gate.
        const cf = (est.customFields ?? {}) as Record<string, any>;
        sharedEmails = Array.isArray(cf.sharedEmails)
          ? cf.sharedEmails.map((x: any) => String(x).toLowerCase())
          : [];
      }
    } else {
      const [inv] = await db.select().from(crmInvoices).where(eq(crmInvoices.publicToken, t)).limit(1);
      if (inv) {
        [cust] = await db.select().from(crmCustomers).where(eq(crmCustomers.id, inv.customerId)).limit(1);
        [org] = await db.select().from(crmOrgs).where(eq(crmOrgs.id, inv.orgId)).limit(1);
        sentTo = inv.sentToEmail;
        docLabel = inv.number ? `invoice ${inv.number}` : "an invoice";
        nextPath = `/i/${t}`;
      }
    }

    // Case-insensitive match against the customer record, the send-time
    // override address (the email that actually received the quote), or an
    // email the client explicitly shared the estimate with.
    const matches = Boolean(cust && org) && (
      (cust!.email ?? "").toLowerCase() === email
      || (sentTo ?? "").toLowerCase() === email
      || sharedEmails.includes(email)
    );

    // Access intelligence for the contractor: a REAL document + an email that
    // is NOT on its allowlist usually means a forwarded copy — record who was
    // typed. The response below stays identical either way (never an
    // enumeration oracle), and the route's rate limits cap the volume.
    if (!matches && estId && org) {
      await logEvent(org.id, estId, "access_denied", "visitor", req, { attemptedEmail: email });
    }

    if (matches) {
      const raw = randomBytes(32).toString("hex");
      await db.insert(crmClientTokens).values({
        tokenHash: sha256(raw),
        customerIds: [cust!.id],
        email,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      });
      const link = `${getBaseUrl(req)}/api/client/auth/verify?token=${raw}&next=${encodeURIComponent(nextPath)}`;
      try {
        await sendWithFallback({
          to: email,
          subject: `${org!.name} shared a document with you — open it securely`,
          html: `
            <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:520px">
              <p style="font-size:16px">Hi ${esc(cust!.displayName)},</p>
              <p style="font-size:16px"><strong>${esc(org!.name)}</strong> shared ${esc(docLabel)} with you.
                 Use the secure link below to open it — it confirms this email address and takes you
                 straight to the document.</p>
              <p style="margin:28px 0">
                <a href="${link}" style="background:#4f46e5;color:#fff;padding:13px 24px;border-radius:6px;
                   text-decoration:none;font-weight:600;font-size:16px;display:inline-block">Open your document securely</a>
              </p>
              <p style="font-size:13px;color:#666">This link expires in 30 minutes and can only be used once.
                 If you weren't expecting it, you can ignore this email.</p>
            </div>`,
        } as any);
      } catch (e: any) {
        // The response must not change when mail fails — same { sent: true }
        // either way, so SMTP behaviour is never an enumeration oracle.
        console.error("[crm] verify-access email failed:", String(e?.message || e).slice(0, 300));
      }
    }

    res.json({ sent: true });
  });

  /**
   * The verified client shares their estimate with someone else — a spouse,
   * a co-signer. The new email joins the gate's allowlist, gets its own
   * secure access link immediately, and the contractor sees who was added on
   * the engagement panel. This turns covert forwarding into tracked sharing.
   */
  app.post("/api/public/estimates/:token/share", async (req: any, res) => {
    const t = String(req.params.token || "");
    const [est] = await db.select().from(crmEstimates).where(eq(crmEstimates.publicToken, t)).limit(1);
    if (!est) return res.status(404).json({ message: "This estimate link is no longer valid." });
    // Only the verified client can share — never an anonymous visitor.
    if (!(await requireDocSession(req, res, est.customerId))) return;

    const parsed = z.object({ email: z.string().email().max(320) }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: "Enter a valid email address" });
    const email = parsed.data.email.trim().toLowerCase();

    const [cust] = await db.select().from(crmCustomers).where(eq(crmCustomers.id, est.customerId)).limit(1);
    const [org] = await db.select().from(crmOrgs).where(eq(crmOrgs.id, est.orgId)).limit(1);
    if (!cust || !org) return res.status(404).json({ message: "This estimate link is no longer valid." });
    if ((cust.email ?? "").toLowerCase() === email || (est.sentToEmail ?? "").toLowerCase() === email) {
      return res.status(400).json({ message: "That email already has access." });
    }

    const cf = { ...((est.customFields as Record<string, any> | null) ?? {}) };
    const shared: string[] = Array.isArray(cf.sharedEmails)
      ? cf.sharedEmails.map((x: any) => String(x).toLowerCase())
      : [];
    if (shared.includes(email)) return res.status(400).json({ message: "That email already has access." });
    if (shared.length >= 5) {
      return res.status(409).json({ message: "This estimate has been shared with the maximum of 5 people." });
    }
    shared.push(email);
    cf.sharedEmails = shared;
    await db.update(crmEstimates).set({ customFields: cf, updatedAt: new Date() })
      .where(eq(crmEstimates.id, est.id));

    await logEvent(est.orgId, est.id, "shared", "client", req, { sharedWith: email });

    // Their own secure access link, straight away — same shape as the gate's.
    const raw = randomBytes(32).toString("hex");
    await db.insert(crmClientTokens).values({
      tokenHash: sha256(raw),
      customerIds: [cust.id],
      email,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    });
    const docLabel = est.number ? `estimate ${est.number}` : "an estimate";
    const link = `${getBaseUrl(req)}/api/client/auth/verify?token=${raw}&next=${encodeURIComponent(`/e/${t}`)}`;
    try {
      await sendWithFallback({
        to: email,
        subject: `${cust.displayName} shared ${docLabel} from ${org.name} with you`,
        html: `
          <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:520px">
            <p style="font-size:16px">Hi,</p>
            <p style="font-size:16px"><strong>${esc(cust.displayName)}</strong> shared ${esc(docLabel)}
               from <strong>${esc(org.name)}</strong> with you.</p>
            <p style="margin:28px 0">
              <a href="${link}" style="background:#4f46e5;color:#fff;padding:13px 24px;border-radius:6px;
                 text-decoration:none;font-weight:600;font-size:16px;display:inline-block">Open the estimate</a>
            </p>
            <p style="font-size:13px;color:#666">This link expires in 30 minutes and can only be used once —
               after that, the page can send a fresh link to this address.</p>
          </div>`,
      } as any);
    } catch (e: any) {
      console.error("[crm] share email failed:", String(e?.message || e).slice(0, 300));
      return res.status(502).json({ message: "Could not send the email — please try again." });
    }
    res.json({ ok: true, sharedWith: email });
  });

  /** Contractor preview: mint a 15-minute read-only grant for the client
   *  page. The CRM opens THIS instead of the raw public URL, which is gated
   *  behind the client's email now. Preview opens never count as views or
   *  engagement, and the grant cannot approve, decline or pay. */
  app.post("/api/crm/estimates/:id/preview-link", async (req: any, res) => {
    const user = getDevUser(req, res);
    if (!user) return;
    const ctx = await requireOrg(req, res, user.id);
    if (!ctx) return;
    if (!requirePermission(res, ctx, "manageEstimates")) return;
    // The preview (and the print it allows) is the full priced bid — a
    // price-blind seat can't mint one, same as the invoice preview below.
    if (!requirePermission(res, ctx, "seePrices")) return;
    if (!previewSecret()) return res.status(503).json({ message: "Preview is not configured on this server." });

    const [est] = await db.select().from(crmEstimates)
      .where(and(eq(crmEstimates.orgId, ctx.org.id), eq(crmEstimates.id, req.params.id))).limit(1);
    if (!est) return res.status(404).json({ message: "Estimate not found" });

    res.json({
      url: `${getBaseUrl(req)}/e/${est.publicToken}?preview=${mintPreviewGrant("estimate", est.id)}`,
      expiresAt: new Date(Date.now() + PREVIEW_TTL_MS),
    });
  });

  // ── Engagement tracking: how long the client actually spent ───────────────
  // Token-authorised like the document pages themselves. A session opens on
  // page load and heartbeats every 15s while the tab is visible; duration is
  // accumulated here (never client-reported) with each gap capped, so an
  // idle background tab cannot inflate "time spent".

  app.post("/api/public/engagement/start", async (req: any, res) => {
    const parsed = z.object({
      docType: z.enum(["estimate", "invoice"]),
      token: z.string().min(24).max(120),
    }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: "Invalid engagement start" });
    const { docType, token: t } = parsed.data;

    // Only track live documents — an unsent draft opened as an internal
    // preview is the contractor, not client behaviour. Mirrors the conditions
    // under which view tracking counts. The document gate applies too: a
    // browser that couldn't open the document (no client session covering its
    // customer) gets a silent no-op, not a tracking row.
    const ids = await resolveClientCustomerIds(req);
    let orgId: string, docId: string;
    let estRow: typeof crmEstimates.$inferSelect | null = null;
    if (docType === "estimate") {
      const [est] = await db.select().from(crmEstimates).where(eq(crmEstimates.publicToken, t)).limit(1);
      if (!est) return res.status(404).json({ message: "Not found" });
      // An APPROVED estimate is still tracked — the Pay card lives there (pay_click, pay_offline_info) — but it never
      // fires the "client is reviewing their bid" alert below: the sale is already made.
      if (!est.sentAt || est.declinedAt) return res.json({ sessionId: null });
      if (!ids.includes(est.customerId)) return res.json({ sessionId: null });
      orgId = est.orgId; docId = est.id; estRow = est;
    } else {
      const [inv] = await db.select().from(crmInvoices).where(eq(crmInvoices.publicToken, t)).limit(1);
      if (!inv) return res.status(404).json({ message: "Not found" });
      if (!inv.sentAt || inv.paidAt || inv.voidedAt) return res.json({ sessionId: null });
      if (!ids.includes(inv.customerId)) return res.json({ sessionId: null });
      orgId = inv.orgId; docId = inv.id;
    }

    // Timestamps are written from JS, not DB defaults: node-pg and the DB's
    // timezone setting disagree on `timestamp without tz` columns, and mixing
    // the two write paths skews the first ping's gap by hours.
    // A 2nd+ distinct session on an estimate is a REPEAT visit — counted
    // before the insert below so the client's very first session never alerts.
    const priorSessions = estRow ? await priorEstimateSessionCount(estRow.id) : 0;
    const now = new Date();
    const [row] = await db.insert(crmEngagementSessions).values({
      orgId, docType, docId,
      startedAt: now, lastPingAt: now,
      ip: clientIp(req) || null,
      userAgent: String(req.headers["user-agent"] || "").slice(0, 300) || null,
    } as any).returning();

    // Repeat session on an already-viewed estimate → the once-per-day
    // "client is reviewing their bid — call them" alert (fire-and-forget;
    // a failed alert must never break engagement tracking).
    if (estRow && !estRow.approvedAt && priorSessions >= 1 && estRow.firstViewedAt) {
      (async () => {
        const [org] = await db.select().from(crmOrgs).where(eq(crmOrgs.id, estRow!.orgId)).limit(1);
        const [cust] = await db.select().from(crmCustomers).where(eq(crmCustomers.id, estRow!.customerId)).limit(1);
        if (org && cust) await maybeAlertReengagement({ est: estRow!, org, cust, req });
      })().catch((e: any) => console.error("[crm] reengagement alert failed:", e?.message || e));
    }
    res.json({ sessionId: row.id });
  });

  app.post("/api/public/engagement/ping", async (req: any, res) => {
    const parsed = z.object({ sessionId: z.string().min(8).max(64) }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: "Invalid ping" });

    const [sess] = await db.select().from(crmEngagementSessions)
      .where(eq(crmEngagementSessions.id, parsed.data.sessionId)).limit(1);
    if (!sess) return res.status(404).json({ message: "Not found" });

    const now = new Date();
    const inc = engagementIncrement(sess.lastPingAt, now);
    const [row] = await db.update(crmEngagementSessions).set({
      lastPingAt: now,
      durationSecs: (sess.durationSecs ?? 0) + inc,
    }).where(eq(crmEngagementSessions.id, sess.id)).returning();
    res.json({ ok: true, durationSecs: row?.durationSecs ?? sess.durationSecs });
  });

  /** Behaviour events for an engagement session (shared/engagement-events.ts):
   *  what the client read and clicked. The session id (unguessable, minted
   *  by /start only for a client session on a live document) plus the
   *  document's token must both match, the session must be recent, and each
   *  session is capped — a replayed or scripted flood stores nothing beyond
   *  the cap. Running totals (seconds per section, scroll depth) are one row
   *  per session+key, kept at their max. */
  const eventPostAt = new Map<string, number>();
  app.post("/api/public/engagement/events", async (req: any, res) => {
    const parsed = z.object({
      sessionId: z.string().min(8).max(64),
      token: z.string().min(24).max(120),
      events: z.array(z.object({
        name: z.string().regex(TRACK_NAME_RE),
        detail: z.string().max(400).nullish(),
        section: z.string().max(60).nullish(),
        secs: z.number().min(0).max(86_400).nullish(),
        pct: z.number().min(0).max(100).nullish(),
        page: z.string().max(20).nullish(),
        device: z.string().max(20).nullish(),
        t: z.number().min(0).max(TRACK_SESSION_MAX_AGE_MS),
      })).max(TRACK_MAX_EVENTS_PER_POST),
    }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: "Invalid events" });
    const { sessionId, token: t, events } = parsed.data;
    if (!events.length) return res.json({ ok: true, stored: 0 });

    // Light per-session throttle: the page sends every 15s (plus a beacon on
    // leave), so more than ~5 posts a second is not a browser.
    const nowMs = Date.now();
    const last = eventPostAt.get(sessionId) ?? 0;
    if (nowMs - last < 200) return res.status(429).json({ message: "Slow down" });
    eventPostAt.set(sessionId, nowMs);
    if (eventPostAt.size > 5000) {
      for (const [k, v] of Array.from(eventPostAt.entries())) if (nowMs - v > 60_000) eventPostAt.delete(k);
    }

    const [sess] = await db.select().from(crmEngagementSessions)
      .where(eq(crmEngagementSessions.id, sessionId)).limit(1);
    if (!sess) return res.status(404).json({ message: "Not found" });
    const started = sess.startedAt ? new Date(sess.startedAt).getTime() : 0;
    if (nowMs - started > TRACK_SESSION_MAX_AGE_MS) return res.json({ ok: true, stored: 0 });
    // The token must be THIS session's document's token.
    const [doc] = sess.docType === "estimate"
      ? await db.select({ id: crmEstimates.id }).from(crmEstimates)
          .where(and(eq(crmEstimates.publicToken, t), eq(crmEstimates.id, sess.docId), eq(crmEstimates.orgId, sess.orgId))).limit(1)
      : await db.select({ id: crmInvoices.id }).from(crmInvoices)
          .where(and(eq(crmInvoices.publicToken, t), eq(crmInvoices.id, sess.docId), eq(crmInvoices.orgId, sess.orgId))).limit(1);
    if (!doc) return res.status(404).json({ message: "Not found" });

    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(crmEngagementEvents)
      .where(and(eq(crmEngagementEvents.orgId, sess.orgId), eq(crmEngagementEvents.sessionId, sess.id)));
    let room = TRACK_MAX_ROWS_PER_SESSION - Number(n ?? 0);
    let stored = 0;
    for (const e of events) {
      const tMs = Math.round(e.t);
      if (TRACK_CUMULATIVE.has(e.name)) {
        const key = e.name === "section_time" ? String(e.section ?? "").slice(0, 40) : "page";
        if (!key) continue;
        const val = Math.round((e.name === "section_time" ? e.secs : e.pct) ?? 0);
        const detail: Record<string, any> = e.name === "section_time" ? { section: key, secs: val } : { pct: val };
        const field = e.name === "section_time" ? "secs" : "pct";
        if (room > 0) {
          // One row per (session, name, key): first-seen time kept, value kept at its max.
          await db.execute(sql`
            INSERT INTO crm_engagement_events (org_id, session_id, doc_type, doc_id, name, key, detail, t_ms)
            VALUES (${sess.orgId}, ${sess.id}, ${sess.docType}, ${sess.docId}, ${e.name}, ${key}, ${JSON.stringify(detail)}::jsonb, ${tMs})
            ON CONFLICT (session_id, name, key) WHERE key IS NOT NULL DO UPDATE SET detail = CASE
              WHEN coalesce((excluded.detail->>${field})::int, 0) > coalesce((crm_engagement_events.detail->>${field})::int, 0)
              THEN excluded.detail ELSE crm_engagement_events.detail END`);
          room--;
        } else {
          await db.update(crmEngagementEvents).set({ detail })
            .where(and(
              eq(crmEngagementEvents.orgId, sess.orgId), eq(crmEngagementEvents.sessionId, sess.id),
              eq(crmEngagementEvents.name, e.name), eq(crmEngagementEvents.key, key),
              sql`coalesce((${crmEngagementEvents.detail}->>${field})::int, 0) < ${val}`,
            ));
        }
        stored++;
        continue;
      }
      if (room <= 0) break;
      const detail: Record<string, any> = {};
      if (e.detail) detail.d = e.detail.slice(0, TRACK_MAX_DETAIL_CHARS);
      if (e.name === "page_view") { detail.page = e.page ?? null; detail.device = e.device ?? null; }
      await db.insert(crmEngagementEvents).values({
        orgId: sess.orgId, sessionId: sess.id, docType: sess.docType, docId: sess.docId,
        name: e.name, key: null, detail: Object.keys(detail).length ? detail : null, tMs, createdAt: new Date(),
      } as any);
      room--; stored++;
    }
    res.json({ ok: true, stored });
  });

  /** Contractor-side read: per-estimate engagement summary. Org-scoped; IPs
   *  are redacted to their /24 before leaving the server. */
  app.get("/api/crm/estimates/:id/engagement", async (req: any, res) => {
    const user = getDevUser(req, res);
    if (!user) return;
    const ctx = await requireOrg(req, res, user.id);
    if (!ctx) return;
    // Who opened the bid, from where, and who they forwarded it to is sales
    // intelligence for the people who write estimates — not for the crew.
    if (!requirePermission(res, ctx, "manageEstimates")) return;

    const [est] = await db.select({ id: crmEstimates.id }).from(crmEstimates)
      .where(and(eq(crmEstimates.orgId, ctx.org.id), eq(crmEstimates.id, req.params.id))).limit(1);
    if (!est) return res.status(404).json({ message: "Estimate not found" });

    const sessions = await db.select().from(crmEngagementSessions)
      .where(and(
        eq(crmEngagementSessions.orgId, ctx.org.id),
        eq(crmEngagementSessions.docType, "estimate"),
        eq(crmEngagementSessions.docId, est.id),
      ))
      .orderBy(desc(crmEngagementSessions.startedAt)).limit(100);

    // Access intelligence: denied gate attempts (who was typed), forward
    // detection (a spent first-open pass reused elsewhere), and explicit
    // shares by the client.
    const accessEvents = await db.select().from(crmEstimateEvents)
      .where(and(
        eq(crmEstimateEvents.orgId, ctx.org.id),
        eq(crmEstimateEvents.estimateId, est.id),
        sql`${crmEstimateEvents.type} in ('access_denied','forward_detected','shared')`,
      ))
      .orderBy(desc(crmEstimateEvents.createdAt)).limit(50);

    // What they read and clicked, rolled up across every visit (the chips on the estimate row).
    const trackRows = sessions.length
      ? await db.select().from(crmEngagementEvents)
          .where(and(
            eq(crmEngagementEvents.orgId, ctx.org.id),
            eq(crmEngagementEvents.docType, "estimate"),
            eq(crmEngagementEvents.docId, est.id),
          )).limit(5000)
      : [];
    const behaviour = trackRows.length
      ? mergeSummaries(groupSessionsIntoVisits(sessions).map((v) => {
          const ids = new Set(v.map((s) => s.id));
          return buildVisitDetail(v, trackRows.filter((r) => ids.has(r.sessionId))
            .map((r) => ({ sessionId: r.sessionId, name: r.name, detail: r.detail as any, tMs: r.tMs }))).summary;
        }))
      : null;

    res.json({
      behaviour,
      visits: sessions.length,
      totalSecs: sessions.reduce((s, x) => s + (x.durationSecs ?? 0), 0),
      lastVisitAt: sessions[0]?.startedAt ?? null,
      sessions: sessions.map((s) => ({
        startedAt: s.startedAt,
        durationSecs: s.durationSecs,
        ip: redactIpPrefix(s.ip),
        userAgent: s.userAgent,
      })),
      accessEvents: accessEvents.map((ev) => ({
        type: ev.type,
        at: ev.createdAt,
        email: (ev.meta as any)?.attemptedEmail ?? (ev.meta as any)?.sharedWith ?? null,
      })),
    });
  });

  /** Push the expiry date out — e.g. the client asked for the weekend to
   *  decide. Only while the estimate is still unanswered. Adds `days` to the
   *  later of (current expiry, now), so it can only ever move the date later. */
  app.post("/api/crm/estimates/:id/extend", async (req: any, res) => {
    const user = getDevUser(req, res);
    if (!user) return;
    const ctx = await requireOrg(req, res, user.id);
    if (!ctx) return;
    if (!requirePermission(res, ctx, "manageEstimates")) return;

    const parsed = z.object({
      days: z.number().int().min(1).max(365).default(ESTIMATE_EXPIRY_DAYS),
    }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: "Invalid extend request", issues: parsed.error.issues });

    const [est] = await db.select().from(crmEstimates)
      .where(and(eq(crmEstimates.orgId, ctx.org.id), eq(crmEstimates.id, req.params.id))).limit(1);
    if (!est) return res.status(404).json({ message: "Estimate not found" });
    if (est.approvedAt) return res.status(409).json({ message: "This estimate has been approved — expiry no longer applies." });
    if (est.declinedAt) return res.status(409).json({ message: "This estimate has been declined." });

    // Added on top of the time the client still has (or from now, once
    // expired) — extending must never move the date earlier.
    const expiresAt = estimateExpiryOnExtend(est.expiresAt, new Date(), parsed.data.days);
    const [row] = await db.update(crmEstimates).set({ expiresAt, updatedAt: new Date() })
      .where(eq(crmEstimates.id, est.id)).returning();
    await logEvent(ctx.org.id, est.id, "extended", ctx.member.id, req, {
      days: parsed.data.days, expiresAt, previousExpiresAt: est.expiresAt,
    });
    logActivity(ctx, "estimate.extended", {
      entityType: "estimate", entityId: est.id, customerId: est.customerId,
      meta: { number: est.number, days: parsed.data.days },
    });
    res.json({ estimate: presentEstimate(row, ctx) });
  });

  /** The client's own portal: everything of theirs, by their customer token. */
  app.get("/api/public/portal/:token", async (req: any, res) => {
    const t = String(req.params.token || "");
    if (t.length < 24) return res.status(404).json({ message: "Not found" });
    const [cust] = await db.select().from(crmCustomers).where(eq(crmCustomers.portalToken, t)).limit(1);
    if (!cust) return res.status(404).json({ message: "This portal link is no longer valid." });
    const [org] = await db.select().from(crmOrgs).where(eq(crmOrgs.id, cust.orgId)).limit(1);
    if (!org) return res.status(404).json({ message: "Not found" });

    const estimates = await db.select().from(crmEstimates)
      .where(and(eq(crmEstimates.customerId, cust.id), sql`${crmEstimates.sentAt} is not null`))
      .orderBy(desc(crmEstimates.createdAt));
    const invoices = await db.select().from(crmInvoices)
      .where(and(eq(crmInvoices.customerId, cust.id), sql`${crmInvoices.sentAt} is not null`,
        isNull(crmInvoices.voidedAt)))
      .orderBy(desc(crmInvoices.createdAt));
    const projects = await db.select().from(crmProjects)
      .where(eq(crmProjects.customerId, cust.id)).orderBy(desc(crmProjects.createdAt));

    await db.update(crmCustomers).set({ portalLastSeenAt: new Date() })
      .where(eq(crmCustomers.id, cust.id)).catch(() => {});

    // "Pay" only where the pay route (payments.ts) would actually take the
    // money: at least its 50-cent minimum due, and the same account +
    // org-policy rail check (the ACH-only threshold depends on the amount),
    // resolved once per distinct amount due.
    const dueOf = (i: typeof crmInvoices.$inferSelect) =>
      Math.max(0, i.totalCents - (i.retainageCents ?? 0) - (i.paidCents ?? 0));
    const railsByDue = new Map<number, Promise<boolean>>();
    const payOnlineFor = (due: number) => {
      if (!railsByDue.has(due)) {
        railsByDue.set(due, onlinePaymentRails(org, due)
          .then((r) => r.ach || r.card)
          .catch((e: any) => {
            console.error("[crm] portal payment rails lookup failed:", String(e?.message || e).slice(0, 300));
            return false;
          }));
      }
      return railsByDue.get(due)!;
    };
    const invoiceRows = await Promise.all(invoices.map(async (i) => {
      const dueCents = dueOf(i);
      return {
        id: i.id, number: i.number, title: i.title, status: i.status,
        totalCents: i.totalCents,
        dueCents,
        dueAt: i.dueAt, paidAt: i.paidAt, sentAt: i.sentAt,
        payOnline: dueCents >= 50 ? await payOnlineFor(dueCents) : false,
        link: `/i/${i.publicToken}`,
      };
    }));

    res.json({
      // Name only: this link needs no sign-in, and the page shows nothing else of the client.
      customer: { displayName: cust.displayName },
      company: {
        name: org.name, phone: org.phone, email: org.email,
        website: org.website, logoUrl: org.logoUrl,
        // The license badge under the contact line reads these (public-portal).
        licenseNumber: org.licenseNumber, licenseState: org.licenseState,
      },
      estimates: estimates.map((e) => ({
        id: e.id, number: e.number, title: e.title, status: e.status,
        // A signed estimate reads for what was signed (options and discounts picked at approval).
        totalCents: e.approvedAt ? (e.approvedTotalCents ?? e.totalCents) : e.totalCents, sentAt: e.sentAt, approvedAt: e.approvedAt,
        declinedAt: e.declinedAt, expiresAt: e.expiresAt,
        link: `/e/${e.publicToken}`,
      })),
      invoices: invoiceRows,
      projects: projects.map((p) => ({
        id: p.id, number: p.number, name: p.name, status: p.status,
        stageLabel: CRM_PROJECT_STAGE_META[p.status]?.label ?? p.status,
        startDate: p.startDate, targetEndDate: p.targetEndDate,
      })),
    });
  });

  // SMS: status/test-send for Settings + the estimate reminder route.
  registerCrmSmsRoutes(app, getDevUser);
}

/** Email the org owner (and the estimate's author) when the client acts. */
async function notifyOwner(
  orgId: string,
  est: typeof crmEstimates.$inferSelect,
  cust: typeof crmCustomers.$inferSelect,
  org: typeof crmOrgs.$inferSelect,
  event: "opened" | "approved" | "declined",
  reason?: string,
) {
  // The org can silence each notification type in Settings (default: on).
  // The gate is per-channel: any of in-app/email/sms ON keeps the event alive.
  const pref =
    event === "opened" ? "estimateViewed" : event === "approved" ? "estimateApproved" : "estimateDeclined";
  if (!["inApp", "email", "sms"].some((c) => crmNotificationChannel(org.customFields, pref, c as any))) return;

  const recipients = new Set<string>();
  if (org.email) recipients.add(org.email);
  const members = await db.select().from(crmMembers)
    .where(and(eq(crmMembers.orgId, orgId), eq(crmMembers.status, "active")));
  for (const m of members) {
    if (m.id === est.createdByMemberId && m.email) recipients.add(m.email);
    if (m.role === "owner" && m.email) recipients.add(m.email);
  }

  const subject =
    event === "approved" ? `✅ ${cust.displayName} approved estimate ${est.number ?? ""}`.trim()
    : event === "declined" ? `❌ ${cust.displayName} declined estimate ${est.number ?? ""}`.trim()
    : `👀 ${cust.displayName} opened estimate ${est.number ?? ""}`.trim();

  await notifyMembers({
    org, pref,
    title: subject.replace(/^[^\w]*\s*/, ""),
    link: `/crm/clients/${cust.id}`,
    extraMemberIds: est.createdByMemberId ? [est.createdByMemberId] : [],
    smsHandled: event === "approved" || event === "declined",
  });

  const body =
    event === "approved"
      ? `<p><strong>${esc(cust.displayName)}</strong> approved estimate ${esc(est.number ?? "")} for <strong>${money(est.approvedTotalCents ?? est.totalCents)}</strong>.</p>
         <p>Signed as: ${esc(est.signatureName)}</p>`
      : event === "declined"
      ? `<p><strong>${esc(cust.displayName)}</strong> declined estimate ${esc(est.number ?? "")}.</p>
         ${reason ? `<p>Reason: ${esc(reason)}</p>` : ""}`
      : `<p><strong>${esc(cust.displayName)}</strong> just opened estimate ${esc(est.number ?? "")} (${money(est.totalCents)}) for the first time.</p>`;

  // The signature is the moment that matters — text it too when the org
  // turned SMS alerts on (opt-in; the email below is the default channel).
  let texts: Awaited<ReturnType<typeof textOrgOwners>> | null = null;
  if (event === "approved") {
    texts = await textOrgOwners(
      org,
      `${org.name}: ${cust.displayName} SIGNED estimate ${est.number ?? ""} for ` +
      `${money(est.approvedTotalCents ?? est.totalCents)}.`.replace(/\s+/g, " "),
      "estimateApproved",
    );
  } else if (event === "declined") {
    texts = await textOrgOwners(org, `${org.name}: ${cust.displayName} declined estimate ${est.number ?? ""}.`, "estimateDeclined");
  }

  // Email when the channel is on — or when the text was skipped because the
  // month's text allowance is spent, so the event still reaches the owner.
  if (recipients.size && (crmNotificationChannel(org.customFields, pref, "email") || texts?.limit)) {
    await sendWithFallback({
      to: [...recipients].join(","),
      subject,
      html: `<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">${body}</div>`,
    } as any).catch((e: any) => console.error("[crm] owner notify failed:", e?.message || e));
  }
}

// ── PM auto-email on approval ───────────────────────────────────────────────

/**
 * Who gets the "job awarded" email (pure — unit-tested in discounts.test.ts).
 * TO: the admin member(s) of the project's division; when the project has no
 * division (or it has no admins), the org owner(s). CC: the estimate's
 * creator — the estimator who wrote the quote — unless they're already a TO.
 */
export function jobApprovedRecipients(args: {
  members: { id: string; email: string | null; role: string; status: string; divisionId: string | null }[];
  divisionId: string | null;
  creatorMemberId: string | null;
}): { to: string[]; cc: string[] } {
  const active = args.members.filter((m) => m.status === "active" && m.email);
  let to: string[] = [];
  if (args.divisionId) {
    to = active
      .filter((m) => m.role === "admin" && m.divisionId === args.divisionId)
      .map((m) => m.email!);
  }
  if (!to.length) {
    to = active.filter((m) => m.role === "owner").map((m) => m.email!);
  }
  to = [...new Set(to)];
  const creator = active.find((m) => m.id === args.creatorMemberId);
  const cc = creator?.email && !to.includes(creator.email) ? [creator.email] : [];
  return { to, cc };
}

/**
 * Email the PM on file when the client signs: division admins of the
 * project's division (fallback: org owner), CC the estimator. Gated by the
 * org's jobApproved notificationPref (default ON). Content: customer,
 * estimate #, total, division, and a link to the project.
 */
async function notifyJobApproved(
  req: any,
  est: typeof crmEstimates.$inferSelect,
  row: typeof crmEstimates.$inferSelect,
  cust: typeof crmCustomers.$inferSelect,
  org: typeof crmOrgs.$inferSelect,
) {
  if (!crmNotificationEnabled(org.customFields, "jobApproved")) return;

  let divisionId: string | null = null;
  let divisionName: string | null = null;
  if (est.projectId) {
    const [p] = await db.select({ divisionId: crmProjects.divisionId }).from(crmProjects)
      .where(and(eq(crmProjects.orgId, est.orgId), eq(crmProjects.id, est.projectId))).limit(1);
    divisionId = p?.divisionId ?? null;
    const div = await getDivision(est.orgId, divisionId);
    divisionName = div?.name ?? null;
  }

  const members = await db.select().from(crmMembers)
    .where(eq(crmMembers.orgId, est.orgId));
  const { to, cc } = jobApprovedRecipients({
    members, divisionId, creatorMemberId: est.createdByMemberId,
  });
  const toList = to.length ? to : cc;
  const ccList = to.length ? cc : [];
  if (!toList.length) return;

  const total = row.approvedTotalCents ?? row.totalCents;
  // The approving request is the CLIENT's (public /e page — its Host may be
  // the client portal or the apex), but this link is for the contractor's CRM.
  const projectLink = est.projectId ? `${portalBaseUrl(req)}/crm/projects/${est.projectId}` : null;
  await sendWithFallback({
    to: toList.join(","),
    ...(ccList.length ? { cc: ccList.join(",") } : {}),
    subject: `Job approved — ${cust.displayName} signed estimate ${est.number ?? ""}`.trim(),
    html: `
      <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px">
        <p style="font-size:16px"><strong>${esc(cust.displayName)}</strong> approved estimate
          <strong>${esc(est.number ?? "")}</strong> for
          <strong>${money(total)}</strong>${divisionName ? ` (${esc(divisionName)})` : ""}.</p>
        <p style="font-size:14px;color:#444">Signed as: ${esc(row.signatureName)}. The job is awarded —
          scheduling can begin.</p>
        ${projectLink ? `<p style="margin:20px 0">
          <a href="${projectLink}" style="background:#4f46e5;color:#fff;padding:11px 20px;border-radius:6px;
             text-decoration:none;font-weight:600;font-size:14px;display:inline-block">Open the project</a>
        </p>` : ""}
      </div>`,
  } as any).catch((e: any) => console.error("[crm] job-approved notify failed:", e?.message || e));
}

// ── Signed-contract delivery ────────────────────────────────────────────────

/**
 * Approval mints the contract: build the PDF, store it as a kind='contract'
 * attachment (reachable through the same gated download routes as every other
 * file), and email it to the client AND the company admin. The CLIENT copy
 * always sends — they asked for it by signing; the admin copy honors the
 * org's 'contractSigned' notificationPref (default ON). NOTE: the pref key is
 * not yet in the shared CRM_NOTIFICATION_PREFS list because shared/schema.ts
 * belongs to a parallel workstream — crmNotificationEnabled treats an absent
 * key as ON either way, and the cast keeps tsc honest about that.
 *
 * Runs fire-and-forget from the approve route — nothing here may break the
 * approval; the caller logs and swallows every failure.
 */
async function deliverSignedContract(
  req: any,
  est: typeof crmEstimates.$inferSelect, // the APPROVED row
  cust: typeof crmCustomers.$inferSelect,
  org: typeof crmOrgs.$inferSelect,
) {
  const [items, options, division, members] = await Promise.all([
    db.select().from(crmEstimateItems)
      .where(eq(crmEstimateItems.estimateId, est.id)).orderBy(asc(crmEstimateItems.sortOrder)),
    db.select().from(crmEstimateOptions)
      .where(eq(crmEstimateOptions.estimateId, est.id)).orderBy(asc(crmEstimateOptions.tier)),
    resolveEstimateDivision(est),
    db.select().from(crmMembers)
      .where(and(eq(crmMembers.orgId, org.id), eq(crmMembers.status, "active"))),
  ]);
  const branding = companyBranding(org, division);

  // The optional-discount breakdown the approve route computed: re-run the
  // same pure function over the same (now locked) lines and the recorded
  // selections. Printed only when it reproduces the stored approved total
  // exactly — otherwise the contract shows labels and the total, never a
  // number the server can't stand behind.
  const selections = Array.isArray(est.selectedDiscounts) ? (est.selectedDiscounts as any[]) : [];
  let approval: { optionalDiscountCents: number; taxCents: number } | null = null;
  if (selections.length && est.approvedTotalCents != null) {
    const t = computeApprovalTotals(
      items,
      est.taxRateBps ?? 0,
      selections.map((s) => ({ percentBps: Number(s?.percentBps) || 0 })),
    );
    if (t.totalCents === est.approvedTotalCents) {
      approval = { optionalDiscountCents: t.optionalDiscountCents, taxCents: t.taxCents };
    }
  }

  const pdf = await buildContractPdf({
    approval,
    branding,
    // The org's theme accent — the letterhead name prints in it (orange when
    // the org never picked one).
    accentHex: resolveOrgTheme(org.customFields).hex,
    orgName: org.name,
    customer: cust,
    estimate: est,
    items: items
      .filter((i) => !i.hiddenFromClient) // internal-only lines never leave the building
      .map((i) => ({
        name: i.name, description: i.description, quantityMilli: i.quantityMilli,
        unit: i.unit, unitPriceCents: i.unitPriceCents,
        lineTotalCents: Math.round((i.unitPriceCents * i.quantityMilli) / 1000),
      })),
    options: options.map((o) => ({
      name: o.name, description: o.description, recommended: o.recommended,
      totalCents: o.showTotal ? o.totalCents : null,
    })),
    // The company terms as this estimate carries them (snapshot, or live
    // Settings for an older estimate) — the same text the client page showed.
    terms: estimateDocText(est, org).companyTermsText,
    // The warranty the client page showed, and the bid headline it opened with.
    warrantyText: estimateDocText(est, org).warrantyText,
    bidHeadline: normalizeBidHeadline(est.bidHeadline),
  });
  const fileName = contractFileName(est.number);
  const att = await storeGeneratedPdf({
    orgId: org.id, kind: "contract", refId: est.id, fileName, buffer: pdf,
  });

  const total = est.approvedTotalCents ?? est.totalCents;
  const adminTo = contractAdminRecipients({
    prefEnabled: crmNotificationEnabled(org.customFields, "contractSigned" as CrmNotificationPref),
    members, orgEmail: org.email,
  });
  const clientTo = cust.email ? [cust.email] : [];

  // Record the attempt BEFORE sending — the events trail is the durable proof
  // of who the contract went to; SMTP delivery itself is best-effort.
  await logEvent(org.id, est.id, "contract_emailed", "system", req, {
    attachmentId: att.id, fileName, totalCents: total,
    clientTo, adminTo, adminSkipped: adminTo.length === 0,
  });

  const subject = `${branding.name} — your signed contract ${est.number ?? ""}`.trim();
  const html = (forAdmin: boolean) => `
    <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:560px">
      <p style="font-size:16px">${forAdmin ? `<strong>${esc(cust.displayName)}</strong> signed` : "Thank you — you signed"}
        estimate <strong>${esc(est.number ?? "")}</strong> for <strong>${money(total)}</strong>.</p>
      <p style="font-size:14px;color:#444">The signed contract is attached as a PDF${forAdmin ? "" : " — keep it for your records"}.
        Signed as: ${esc(est.signatureName)}.</p>
      <p style="font-size:13px;color:#666">${esc(branding.name)}${branding.phone ? ` &middot; ${esc(branding.phone)}` : ""}${branding.website ? ` &middot; ${esc(branding.website)}` : ""}</p>
    </div>`;
  const mail = {
    subject,
    attachments: [{ filename: fileName, content: pdf, contentType: "application/pdf" }],
  };

  if (clientTo.length) {
    await sendWithFallback({ ...mail, to: clientTo.join(","), html: html(false), replyTo: await senderReplyTo(est.createdByMemberId, branding.email) } as any)
      .catch((e: any) => console.error("[crm] contract email (client) failed:", String(e?.message || e).slice(0, 300)));
  }
  if (adminTo.length) {
    await sendWithFallback({ ...mail, to: adminTo.join(","), html: html(true) } as any)
      .catch((e: any) => console.error("[crm] contract email (admin) failed:", String(e?.message || e).slice(0, 300)));
  }
}

// ── Invoices: send, public view with open tracking, and pay ─────────────────
// Mirrors the estimate flow deliberately: same token pattern, same tracking,
// same "email failed but the link still works" behaviour.
export function registerCrmInvoicePortalRoutes(app: Express, getDevUser: GetUser): void {
  app.post("/api/crm/invoices/:id/send", async (req: any, res) => {
    const user = getDevUser(req, res);
    if (!user) return;
    const ctx = await requireOrg(req, res, user.id);
    if (!ctx) return;
    if (!requirePermission(res, ctx, "manageInvoices")) return;
    if (!requirePermission(res, ctx, "seePrices")) return; // the reply carries the invoice and its totals

    const parsed = z.object({
      email: z.string().email().optional(),
      message: z.string().max(4000).optional(),
      /** Also text the link to the client's cell (when the org can text clients). */
      sms: z.boolean().optional(),
    }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ message: "Invalid send request" });

    const [inv] = await db.select().from(crmInvoices)
      .where(and(eq(crmInvoices.orgId, ctx.org.id), eq(crmInvoices.id, req.params.id))).limit(1);
    if (!inv) return res.status(404).json({ message: "Invoice not found" });
    if (inv.voidedAt) return res.status(409).json({ message: "This invoice has been voided." });
    const [cust] = await db.select().from(crmCustomers).where(eq(crmCustomers.id, inv.customerId)).limit(1);
    if (!cust) return res.status(400).json({ message: "Customer not found" });
    const to = parsed.data.email || cust.email;
    if (!to) return res.status(400).json({ message: "This client has no email address. Add one first." });

    // Nothing to bill → nothing to send: a "$0.00 due — View & pay" email is
    // noise at best and looks like a scam at worst.
    const due = Math.max(0, inv.totalCents - (inv.retainageCents ?? 0) - (inv.paidCents ?? 0));
    if ((inv.totalCents ?? 0) <= 0) {
      return res.status(409).json({ message: "This invoice is $0 — add line items before sending it." });
    }
    if (due <= 0) {
      return res.status(409).json({
        message: (inv.paidCents ?? 0) >= inv.totalCents
          ? "This invoice is already paid in full — there's nothing to send."
          : "Nothing is due on this invoice right now (the rest is retainage held until closeout).",
      });
    }

    const link = `${getBaseUrl(req)}/i/${inv.publicToken}`;
    const invDivision = await resolveInvoiceDivision(inv);
    const branding = companyBranding(ctx.org, invDivision);
    const offlineInstructions = offlinePaymentInstructionsFor(ctx.org.customFields, invDivision?.customFields);
    // "Sam at Acme has sent you…" — or just "Acme has sent you…" when the
    // sender has no display name (never "Acme at Acme").
    const senderName = (ctx.member.displayName ?? "").trim();
    const sentBy = senderName && senderName.toLowerCase() !== branding.name.trim().toLowerCase()
      ? `${esc(senderName)} at <strong>${esc(branding.name)}</strong>`
      : `<strong>${esc(branding.name)}</strong>`;

    let emailed = false, emailError: string | null = null;
    try {
      await sendWithFallback({
        to,
        subject: `Invoice from ${branding.name}${inv.number ? ` — ${inv.number}` : ""}`,
        html: `
          <div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;max-width:600px">
            <p style="font-size:16px">Hi ${esc(cust.displayName)},</p>
            <p style="font-size:16px">${sentBy} has sent you
              invoice ${esc(inv.number ?? "")}.</p>
            ${parsed.data.message ? `<p style="font-size:16px;white-space:pre-wrap">${esc(parsed.data.message)}</p>` : ""}
            <p style="font-size:22px;margin:18px 0"><strong>${money(due)}</strong> due</p>
            ${inv.retainageCents ? `<p style="font-size:13px;color:#666">${money(inv.retainageCents)} retainage is withheld until closeout.</p>` : ""}
            <p style="margin:28px 0">
              <a href="${link}" style="background:#4f46e5;color:#fff;padding:13px 24px;border-radius:6px;
                 text-decoration:none;font-weight:600;font-size:16px;display:inline-block">View &amp; pay invoice</a>
            </p>
            <p style="font-size:13px;color:#666">Or paste this in your browser:<br>
              <span style="word-break:break-all">${link}</span></p>
            ${offlineInstructions ? `<p style="font-size:14px;margin:18px 0 4px"><strong>Prefer to pay by check or Zelle?</strong></p>
            <p style="font-size:14px;white-space:pre-wrap;margin:0 0 18px">${esc(offlineInstructions)}</p>` : ""}
            <p style="font-size:13px;color:#666">Only you can open this link — it verifies ${esc(to)}.
              If it's forwarded to anyone else, they can't get in without access to your inbox.</p>
            <hr style="border:none;border-top:1px solid #e5e5e5;margin:24px 0">
            <p style="font-size:13px;color:#666">
              ${esc(branding.name)}${branding.phone ? ` &middot; ${esc(branding.phone)}` : ""}
              ${branding.addressLine1 ? `<br>${esc([branding.addressLine1, branding.addressLine2].filter(Boolean).join(", "))}${branding.city ? `, ${esc(branding.city)}` : ""}${branding.state ? `, ${esc(branding.state)}` : ""}${branding.postalCode ? ` ${esc(branding.postalCode)}` : ""}` : ""}
              ${branding.licenseNumber ? `<br>License ${esc(branding.licenseNumber)}${branding.licenseState ? ` (${esc(branding.licenseState)})` : ""}` : ""}
            </p>
          </div>`,
        replyTo: ctx.member.email || branding.email || undefined,
      } as any);
      emailed = true;
    } catch (e: any) {
      emailError = String(e?.message || e).slice(0, 300);
      logError("[crm] invoice send failed:", emailError);
    }

    let texted = false;
    const textTo = parsed.data.sms ? normalizePhone(cust.phone) : null;
    if (textTo && orgCanTextClients(ctx.org.customFields)) {
      const body = `${branding.name}: ${inv.number ?? "your invoice"} — ${money(due)} due. View & pay: ${link}`;
      const r = await sendSms(textTo, body.slice(0, 320), ctx.org.customFields, ctx.org.id).catch(() => ({ ok: false } as { ok: boolean }));
      texted = r.ok === true;
    }

    const [row] = await db.update(crmInvoices).set({
      status: inv.status === "draft" ? "sent" : inv.status,
      sentAt: new Date(), sentToEmail: to, updatedAt: new Date(),
    }).where(eq(crmInvoices.id, inv.id)).returning();
    await emitCrmEvent(ctx.org.id, "invoice.sent", { invoiceId: inv.id, to });
    logActivity(ctx, "invoice.sent", {
      entityType: "invoice", entityId: inv.id, customerId: inv.customerId,
      meta: { number: inv.number, to, emailed, texted, resend: !!inv.sentAt },
    });
    // An invoice out means the work is under way: the job moves to In progress — from Job Scheduled. A deposit
    // invoice right after approval never skips the start date (the "call to schedule" reminder stays open).
    const invProject = inv.projectId
      ? (await db.select().from(crmProjects).where(and(eq(crmProjects.orgId, ctx.org.id), eq(crmProjects.id, inv.projectId))).limit(1))[0] ?? null
      : await customerCurrentProject(ctx.org.id, inv.customerId);
    if (invProject && stageOfProjectStatus(invProject.status) === "job_scheduled") {
      await advanceJobStage({
        orgId: ctx.org.id, to: "in_progress", trigger: "invoice.sent",
        actor: { memberId: ctx.member.id, label: ctx.member.displayName || ctx.member.email },
        projectId: invProject.id, customerId: inv.customerId, meta: { number: inv.number },
      });
    }
    res.json({ invoice: row, link, emailed, emailError, texted });
  });

  /** Contractor preview: mint a 15-minute read-only grant for the client
   *  invoice page, like the estimate preview-link above. The public page is
   *  behind the client's email, so the CRM opens THIS instead. Preview opens
   *  never count as views or engagement, and the grant cannot pay. */
  app.post("/api/crm/invoices/:id/preview-link", async (req: any, res) => {
    const user = getDevUser(req, res);
    if (!user) return;
    const ctx = await requireOrg(req, res, user.id);
    if (!ctx) return;
    if (!requirePermission(res, ctx, "manageInvoices")) return;
    // The preview is the full priced invoice; a price-blind seat (seePrices
    // overridden off) is refused the invoice list, so it can't mint one either.
    if (!requirePermission(res, ctx, "seePrices")) return;
    if (!previewSecret()) return res.status(503).json({ message: "Preview is not configured on this server." });

    const [inv] = await db.select().from(crmInvoices)
      .where(and(eq(crmInvoices.orgId, ctx.org.id), eq(crmInvoices.id, req.params.id))).limit(1);
    if (!inv) return res.status(404).json({ message: "Invoice not found" });

    res.json({
      url: `${getBaseUrl(req)}/i/${inv.publicToken}?preview=${mintPreviewGrant("invoice", inv.id)}`,
      expiresAt: new Date(Date.now() + PREVIEW_TTL_MS),
    });
  });

  /** Public invoice — email-gated like the estimate. Records opens (never
   *  for a contractor preview). */
  app.get("/api/public/invoices/:token", async (req: any, res) => {
    const t = String(req.params.token || "");
    if (t.length < 24) return res.status(404).json({ message: "Not found" });
    const [inv] = await db.select().from(crmInvoices).where(eq(crmInvoices.publicToken, t)).limit(1);
    if (!inv) return res.status(404).json({ message: "This invoice link is no longer valid." });

    // THE GATE — ahead of everything, the voided state included. A contractor
    // preview grant bypasses it (read-only, untracked); everyone else needs a
    // client session covering this invoice's customer.
    const preview = previewGrantValid("invoice", inv.id, String(req.query?.preview || ""));
    if (!preview && !(await requireDocSession(req, res, inv.customerId))) return;

    const [org] = await db.select().from(crmOrgs).where(eq(crmOrgs.id, inv.orgId)).limit(1);
    const division = await resolveInvoiceDivision(inv);
    // Voided: 410 with only what the page needs to name the company and how
    // to reach it — never line items or totals (as with an expired estimate).
    if (inv.voidedAt) {
      const branding = org ? companyBranding(org, division) : null;
      return res.status(410).json({
        message: "This invoice has been voided.",
        company: { name: branding?.name ?? null, phone: branding?.phone ?? null, email: branding?.email ?? null },
      });
    }

    const [cust] = await db.select().from(crmCustomers).where(eq(crmCustomers.id, inv.customerId)).limit(1);
    if (!org || !cust) return res.status(404).json({ message: "Not found" });
    const items = await db.select().from(crmInvoiceItems)
      .where(eq(crmInvoiceItems.invoiceId, inv.id)).orderBy(asc(crmInvoiceItems.sortOrder));

    // Open tracking — a preview-grant open is the contractor, so it skips this.
    if (!preview && inv.sentAt && !inv.paidAt) {
      const first = inv.firstViewedAt ?? new Date();
      await db.update(crmInvoices).set({
        firstViewedAt: first, viewCount: (inv.viewCount ?? 0) + 1,
      }).where(eq(crmInvoices.id, inv.id)).catch(() => {});
      if (!inv.firstViewedAt) {
        await emitCrmEvent(inv.orgId, "invoice.viewed", { invoiceId: inv.id });
      }
    }

    const [refundSummary] = await invoiceRefundTotals(inv.orgId, [inv]);
    const due = Math.max(0, inv.totalCents - (inv.retainageCents ?? 0) - (inv.paidCents ?? 0));
    res.json({
      preview: preview || undefined, // read-only: the page hides pay
      invoice: {
        number: inv.number, title: inv.title, status: inv.status,
        subtotalCents: inv.subtotalCents, discountCents: inv.discountCents,
        taxCents: inv.taxCents, totalCents: inv.totalCents,
        retainageCents: inv.retainageCents, paidCents: inv.paidCents, refundedCents: refundSummary.refundedCents,
        dueCents: due, dueAt: inv.dueAt, paidAt: inv.paidAt, notes: inv.notes,
        // A bank transfer that finished checkout and is still clearing: not on paidCents yet, but the page must
        // not offer the same balance again (a reopened email link has no ?paid=1 to say so).
        processingCents: await clearingCents({ invoiceId: inv.id }),
        createdAt: inv.createdAt,
        // Footer, warranty and terms as copied onto this invoice (doc-defaults.ts).
        ...invoiceDocText(inv, org),
      },
      items: items.map((i) => ({
        // kind: a "discount" line is stored as a positive price; the page must show it as money off.
        id: i.id, kind: i.kind, name: i.name, description: i.description, unit: i.unit,
        quantityMilli: i.quantityMilli, unitPriceCents: i.unitPriceCents,
        lineTotalCents: Math.round((i.unitPriceCents * i.quantityMilli) / 1000),
      })),
      company: { ...companyBranding(org, division), ...themePayload(org.customFields) },
      customer: {
        displayName: cust.displayName, email: cust.email, phone: cust.phone,
        addressLine1: cust.addressLine1, addressLine2: cust.addressLine2,
        city: cust.city, state: cust.state, postalCode: cust.postalCode,
      },
    });
  });
}
