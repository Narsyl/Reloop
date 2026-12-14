import "server-only";

/**
 * Gift retraction — the post-attach watch Otis asked for (14 Dec 2026):
 *
 * A gift is ATTACHED days before its charge (markerLeadHours). If the subscriber cancels in
 * that window, the £0 one-time stays queued on the address and would still ship on its own.
 * This sweep finds every ATTACHED action whose charge date is still ahead but whose
 * subscription has ended, confirms both facts against live Recharge (never local state alone),
 * and — only under LIVE automation — deletes exactly OUR one-time:
 *
 *   1. the local pre-filter is cheap (synced subscription status + future charge date)
 *   2. live subscription GET must agree the subscription is not active (a stale local row skips)
 *   3. the one-time must still exist AND carry this action's identity (the action property,
 *      else exact target-date match) — anything else refuses with a CRITICAL exception
 *   4. DELETE /onetimes/{id}, then a read-back must prove it is gone
 *   5. the action transitions ATTACHED → CANCELLED (keys freed, external id kept for audit)
 *
 * Under DRY_RUN the sweep never deletes: it opens one WARNING exception per gift so the
 * operator sees "this queued gift belongs to a cancelled subscription" in Needs attention.
 */
import { dbFor } from "@/lib/db/tenant";
import { logActivity } from "@/lib/domain/activity/log";
import { getRechargeConnectorForIntegration } from "@/lib/domain/integrations/connector";
import type { RechargeConnector } from "@/lib/integrations/recharge";
import { isRechargeError } from "@/lib/integrations/recharge/errors";
import { ACTION_PROPERTY } from "./payload";
import { transitionAction } from "./transitions";
import { logger } from "@/lib/logging/logger";

type Ctx = { organizationId: string; userId?: string | null };

export type RetractionResult = {
  actionId: string;
  outcome: "RETRACTED" | "FLAGGED" | "SKIPPED" | "FAILED";
  detail: string;
};

export type RetractionSummary = {
  ok: boolean;
  error?: string;
  candidates: number;
  retracted: number;
  flagged: number;
  skipped: number;
  failed: number;
  results: RetractionResult[];
};

const BATCH_BOUND = 25;

/** YYYY-MM-DD for `now` minus `days`, UTC. Charge dates are Recharge date-only strings. */
function dateOnly(now: Date, minusDays = 0): string {
  return new Date(now.getTime() - minusDays * 864e5).toISOString().slice(0, 10);
}

/**
 * Find ATTACHED gifts whose subscription has ended before the gift charge and retract them
 * (LIVE) or surface them (any other mode). Idempotent and bounded; safe to run every sweep.
 */
export async function reconcileAttachedGifts(ctx: Ctx, integrationId: string, opts: { connector?: RechargeConnector; now?: Date; limit?: number } = {}): Promise<RetractionSummary> {
  const db = dbFor(ctx);
  const now = opts.now ?? new Date();
  const summary: RetractionSummary = { ok: true, candidates: 0, retracted: 0, flagged: 0, skipped: 0, failed: 0, results: [] };

  const integration = await db.integration.findUnique({ where: { id: integrationId }, select: { id: true, status: true, automationMode: true, displayName: true } });
  if (!integration) return { ...summary, ok: false, error: "Integration not found in this organisation." };
  if (integration.status !== "CONNECTED") return { ...summary, ok: false, error: "Integration is not connected." };
  if (integration.automationMode === "OFF") return { ...summary, ok: false, error: "Automation is off for this integration; nothing is reconciled." };

  // Cheap local pre-filter: the 20-minute sync keeps subscription status fresh. The window
  // reaches 45 days back because a charge can error into dunning and the customer cancel
  // days later — the one-time then sits past its date but is still queued and still ours
  // to remove. Consumed one-times inside the window skip on read and age out with it.
  const cutoff = dateOnly(now, 45);
  const candidates = await db.automationAction.findMany({
    where: {
      integrationId,
      status: "ATTACHED",
      dryRun: false,
      externalObjectType: "onetime",
      externalObjectId: { not: null },
      subscription: { status: { not: "ACTIVE" } },
      OR: [{ externalChargeDate: { gte: cutoff } }, { externalChargeDate: null, targetChargeDate: { gte: cutoff } }],
    },
    orderBy: [{ externalChargeDate: "asc" }, { targetChargeAt: "asc" }],
    take: Math.min(opts.limit ?? BATCH_BOUND, BATCH_BOUND),
    select: {
      id: true,
      externalObjectId: true,
      externalChargeDate: true,
      targetChargeDate: true,
      subscriptionId: true,
      subscription: { select: { externalSubscriptionId: true, status: true } },
      rewardItem: { select: { name: true } },
    },
  });
  summary.candidates = candidates.length;
  if (candidates.length === 0) return summary;

  const connector = opts.connector ?? (await getRechargeConnectorForIntegration(ctx, integrationId, { correlationId: `retract_${now.getTime().toString(36)}` })).connector;

  for (const c of candidates) {
    const r = await retractOne(ctx, integrationId, integration.automationMode, c, connector);
    summary.results.push(r);
    if (r.outcome === "RETRACTED") summary.retracted++;
    else if (r.outcome === "FLAGGED") summary.flagged++;
    else if (r.outcome === "FAILED") summary.failed++;
    else summary.skipped++;
  }

  if (summary.retracted || summary.flagged || summary.failed) {
    await logActivity(ctx, {
      actorType: "SYSTEM",
      eventType: "GIFT_RETRACTION_RUN",
      entityType: "INTEGRATION",
      entityId: integrationId,
      summary: `Queued gift check for ${integration.displayName}: ${summary.candidates} gift${summary.candidates === 1 ? "" : "s"} belonged to ended subscriptions — ${summary.retracted} removed${summary.flagged ? `, ${summary.flagged} flagged for review` : ""}${summary.failed ? `, ${summary.failed} failed` : ""}${summary.skipped ? `, ${summary.skipped} skipped` : ""}.`,
      metadata: { candidates: summary.candidates, retracted: summary.retracted, flagged: summary.flagged, skipped: summary.skipped, failed: summary.failed },
    });
  }
  return summary;
}

type Candidate = {
  id: string;
  externalObjectId: string | null;
  externalChargeDate: string | null;
  targetChargeDate: string | null;
  subscriptionId: string;
  subscription: { externalSubscriptionId: string; status: string };
  rewardItem: { name: string } | null;
};

async function retractOne(ctx: Ctx, integrationId: string, automationMode: string, c: Candidate, connector: RechargeConnector): Promise<RetractionResult> {
  const db = dbFor(ctx);
  const actionId = c.id;
  const onetimeId = c.externalObjectId!;
  const chargeDate = c.externalChargeDate ?? c.targetChargeDate;
  const skip = (detail: string): RetractionResult => ({ actionId, outcome: "SKIPPED", detail });

  // 2. live confirmation — never retract on local state alone
  let liveStatus: string;
  try {
    const live = await connector.getSubscription(c.subscription.externalSubscriptionId);
    liveStatus = live.status;
  } catch (e) {
    if (isRechargeError(e) && e.kind === "NOT_FOUND") {
      liveStatus = "deleted"; // the subscription no longer exists at Recharge at all
    } else {
      logger.warn("retract.live_read_failed", { actionId, error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      return skip("Live subscription read failed; retrying next sweep.");
    }
  }
  if (liveStatus === "active") return skip("Recharge says the subscription is active; the local row is stale and the sync will catch up.");

  // 3. the one-time must still exist and be OURS
  const live = await connector.getOnetime(onetimeId);
  if (!live) return skip(`One-time ${onetimeId} no longer exists in Recharge (already consumed by a charge or removed). Nothing to do.`);
  const isOurs = live.properties?.some((p) => p.name === ACTION_PROPERTY && p.value === actionId) || (live.nextChargeDate === c.targetChargeDate && !!live.externalVariantId);
  if (!isOurs) {
    await openExceptionOnce(ctx, integrationId, c, "GIFT_RETRACTION_MISMATCH", "CRITICAL", "A queued gift could not be verified as ours", `One-time ${onetimeId} on cancelled subscription ${c.subscription.externalSubscriptionId} does not carry this action's identity. Nothing was deleted; inspect it manually.`);
    return { actionId, outcome: "FAILED", detail: `One-time ${onetimeId} does not carry this action's identity; refused to delete.` };
  }

  // DRY_RUN (or any non-LIVE mode): surface, never write
  if (automationMode !== "LIVE") {
    const opened = await openExceptionOnce(ctx, integrationId, c, "GIFT_RETRACTION_NEEDED", "WARNING", "A queued gift belongs to a cancelled subscription", `${c.rewardItem?.name ?? "A gift"} one-time ${onetimeId} is still queued for ${chargeDate ?? "an upcoming charge"} but subscription ${c.subscription.externalSubscriptionId} is ${liveStatus}. Automation is not live, so nothing was deleted; remove it in Recharge or switch automation to live.`);
    return { actionId, outcome: "FLAGGED", detail: opened ? "Exception opened for operator review." : "Already flagged for operator review." };
  }

  // 4. LIVE: delete, then prove it is gone
  try {
    await connector.deleteOnetime(onetimeId);
  } catch (e) {
    const detail = e instanceof Error ? e.message.slice(0, 200) : String(e);
    logger.warn("retract.delete_failed", { actionId, onetimeId, error: detail });
    return skip(`DELETE failed (${detail}); retrying next sweep.`);
  }
  const gone = await connector.getOnetime(onetimeId);
  if (gone) {
    await openExceptionOnce(ctx, integrationId, c, "GIFT_RETRACTION_MISMATCH", "CRITICAL", "A gift delete did not verify", `DELETE /onetimes/${onetimeId} returned but the one-time still exists. Inspect it manually.`);
    return { actionId, outcome: "FAILED", detail: `One-time ${onetimeId} still exists after DELETE.` };
  }

  // 5. ATTACHED → CANCELLED (keys freed; the external id stays recorded for audit)
  await transitionAction(db, actionId, "CANCELLED", { reason: "GIFT_RETRACTED_SUBSCRIPTION_ENDED", detail: liveStatus });
  await logActivity(ctx, {
    actorType: "SYSTEM",
    eventType: "GIFT_RETRACTED",
    entityType: "ACTION",
    entityId: actionId,
    summary: `Gift removed: subscription ${c.subscription.externalSubscriptionId} is ${liveStatus}, so the queued ${c.rewardItem?.name ?? "gift"} one-time ${onetimeId} (charge ${chargeDate ?? "?"}) was deleted from Recharge before it could ship.`,
    metadata: { externalOnetimeId: onetimeId, chargeDate, liveSubscriptionStatus: liveStatus },
  });
  return { actionId, outcome: "RETRACTED", detail: `One-time ${onetimeId} deleted; action cancelled.` };
}

/** Open the exception only once per action+type while one is already OPEN. Returns true when newly opened. */
async function openExceptionOnce(ctx: Ctx, integrationId: string, c: Candidate, type: string, severity: "WARNING" | "CRITICAL", title: string, description: string): Promise<boolean> {
  const db = dbFor(ctx);
  const existing = await db.exception.findFirst({ where: { actionId: c.id, type, status: "OPEN" }, select: { id: true } });
  if (existing) return false;
  await db.exception.create({
    data: { organizationId: ctx.organizationId, integrationId, actionId: c.id, subscriptionId: c.subscriptionId, severity, type, title, description: description.slice(0, 900) },
  });
  return true;
}
