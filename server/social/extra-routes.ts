/**
 * Routes for the composer's writing help, "Import posts" and outbound webhooks. Registered from ./routes.ts with its
 * own `route()` wrapper, so each one has the Social Media sign-in, plan gate, rate limit and error shape.
 *
 *   GET  /brand-voice · PUT /brand-voice             "About this brand" (autoPosts)
 *   POST /write · /write/edit · /write/source · /write/drafts   writing help (autoPosts; each generation is budgeted)
 *   GET  /import/template · POST /import/preview · POST /import  CSV import (drafts, scheduled or queued, up to 500)
 *   GET/POST /webhooks · PUT/DELETE /webhooks/:id · POST /webhooks/:id/rotate · /webhooks/:id/test · GET /webhooks/deliveries
 *                                                    per account, for accounts with API access
 */
import type { Request, Response } from "express";
import { z } from "zod";
import { requireModule, sendPlanRequired } from "../entitlements";
import { SocialError } from "./client";
import { brandVoiceState, editText, previewSource, repurpose, saveBrandVoice, writePost } from "./writer";
import { requireSocialFeature } from "./plan-features";
import { IMPORT_MAX_BYTES, IMPORT_TEMPLATE, brandTimezone, importPosts, readImport, validTimezone } from "./import-csv";
import { WebhookPlanRequired, createEndpoint, deleteEndpoint, installWebhookEmitter, listDeliveries, listEndpoints, rotateSecret, sendTestEvent, updateEndpoint } from "./webhooks";

type Handler = (req: Request, res: Response, id: number, businessId: number | null) => Promise<any>;
export type SocialRoute = (method: "get" | "post" | "put" | "delete", path: string, fn: Handler, extra?: readonly ((req: Request, res: Response, next: (err?: any) => void) => void)[]) => void;

const business = (businessId: number | null): number => { if (!businessId) throw new SocialError("Choose one to work on first"); return businessId; };
/** Webhooks need what the public API needs: a plan without API access gets the same 402 the API keys page gives. */
const withApiAccess = (fn: Handler): Handler => async (req, res, id, businessId) => {
  try { await fn(req, res, id, businessId); }
  catch (e) { if (e instanceof WebhookPlanRequired) return void sendPlanRequired(res, e.requiredPlan, "Webhooks (API access)"); throw e; }
};

export function registerSocialExtras(route: SocialRoute) {
  installWebhookEmitter();
  const writing = [requireModule("autoPosts")];
  route("get", "/brand-voice", async (_req, res, id, businessId) => res.json(await brandVoiceState(id, business(businessId))), writing);
  route("put", "/brand-voice", async (req, res, id, businessId) => res.json(await saveBrandVoice(id, business(businessId), req.body)), writing);
  // "Write it for me": one post back to the composer (nothing saved).
  route("post", "/write", async (req, res, id, businessId) => res.json(await writePost(id, business(businessId), req.body)), writing);
  // Rewrite / Shorter / Longer / Fix spelling and grammar / Add hashtags / Fit to <network>.
  route("post", "/write/edit", async (req, res, id, businessId) => res.json(await editText(id, business(businessId), req.body)), writing);
  // A pasted address: its title and picture, read through the safe fetch (no generation, no budget).
  route("post", "/write/source", async (req, res) => res.json(await previewSource(req.body)), writing);
  // Several posts from one source, saved as drafts.
  route("post", "/write/drafts", async (req, res, id, businessId) => res.status(201).json(await repurpose(id, business(businessId), req.body)), writing);

  route("get", "/import/template", async (_req, res) => {
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="social-posts-template.csv"');
    res.send(IMPORT_TEMPLATE);
  });
  route("post", "/import/preview", async (req, res, id, businessId) => {
    const body = z.object({ csv: z.string().min(1).max(IMPORT_MAX_BYTES), timezone: z.string().max(80).refine(validTimezone, "Enter a valid timezone, for example America/New_York.").optional() }).strict().parse(req.body);
    const read = readImport(body.csv, body.timezone ?? (await brandTimezone(id, business(businessId))));
    res.json({ ...read, valid: read.rows.filter((r) => !r.errors.length).length, invalid: read.rows.filter((r) => r.errors.length).length });
  });
  route("post", "/import", async (req, res, id, businessId) => {
    if ((req.body as any)?.mode === "queue") await requireSocialFeature(id, "queue");
    res.status(201).json(await importPosts(id, business(businessId), req.body));
  });

  route("get", "/webhooks", async (_req, res, id) => res.json(await listEndpoints(id)));
  route("get", "/webhooks/deliveries", async (_req, res, id) => res.json(await listDeliveries(id)));
  route("post", "/webhooks", withApiAccess(async (req, res, id) => res.status(201).json(await createEndpoint(id, req.body))));
  route("put", "/webhooks/:id", withApiAccess(async (req, res, id) => res.json(await updateEndpoint(id, String(req.params.id), req.body))));
  route("delete", "/webhooks/:id", async (req, res, id) => res.json(await deleteEndpoint(id, String(req.params.id))));
  route("post", "/webhooks/:id/rotate", withApiAccess(async (req, res, id) => res.json(await rotateSecret(id, String(req.params.id)))));
  route("post", "/webhooks/:id/test", withApiAccess(async (req, res, id) => res.json(await sendTestEvent(id, String(req.params.id)))));
}
