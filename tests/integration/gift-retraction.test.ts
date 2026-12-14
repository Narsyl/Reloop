/**
 * Gift retraction — ATTACHED gifts whose subscription ended before the charge date.
 * Proves: the sweep retracts OUR one-time only after live confirmation of both the
 * cancellation and the one-time's identity; stale local state skips; consumed one-times
 * skip; identity mismatches refuse with a CRITICAL exception; non-LIVE modes flag instead
 * of deleting (once); past charge dates are out of scope; reruns are idempotent.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { executeDueActions } from "@/lib/domain/actions/execute";
import { reconcileAttachedGifts } from "@/lib/domain/actions/retract";
import { planActionsForIntegration } from "@/lib/domain/actions/planner";
import { setIntegrationAutomationMode } from "@/lib/domain/actions/mode";
import { recalculateJourneysForSubscriptions } from "@/lib/domain/journeys/recalc";
import { assignProgramSchedule, setRewardScheduleStatus, upsertMilestone, upsertRewardItem, upsertRewardSchedule } from "@/lib/domain/rewards/core";
import { RechargeError } from "@/lib/integrations/recharge/errors";
import type { RechargeConnector } from "@/lib/integrations/recharge";
import type { ConnectorOnetime, ConnectorSubscription } from "@/lib/integrations/types";

const run = Math.random().toString(36).slice(2, 8);
const org = { id: `test_rt_${run}`, slug: `test-rt-${run}`, name: "Retraction Test", timezone: "Europe/London", markerLeadHours: 72 };
const ctx = { organizationId: org.id, userId: null };
const NOW = new Date("2026-09-09T15:00:00Z");
const DUE = "2026-09-11";

let integrationId = "";
let cup = "";

const rc = {
  subs: new Map<string, ConnectorSubscription>(),
  onetimes: new Map<string, ConnectorOnetime>(),
  nextId: 770001,
  deleteCalls: 0,
};
const mkSub = (over: Partial<ConnectorSubscription> & { externalSubscriptionId: string }): ConnectorSubscription => ({
  externalCustomerId: "70001",
  externalAddressId: "60001",
  status: "active",
  providerStatus: "active",
  externalProductId: "800100",
  externalVariantId: "800101",
  productTitle: "Lions Mane",
  variantTitle: null,
  sku: null,
  quantity: 1,
  price: "24.00",
  intervalUnit: "day",
  intervalFrequency: 30,
  nextChargeDate: DUE,
  externalCreatedAt: new Date("2026-08-01"),
  externalUpdatedAt: null,
  cancelledAt: null,
  providerData: null,
  ...over,
});
function storeOnetime(body: Record<string, unknown>): ConnectorOnetime {
  const id = String(rc.nextId++);
  const o: ConnectorOnetime = {
    externalOnetimeId: id,
    externalAddressId: String(body.address_id),
    externalCustomerId: "70001",
    externalProductId: (body.external_product_id as { ecommerce?: string } | undefined)?.ecommerce ?? null,
    externalVariantId: (body.external_variant_id as { ecommerce?: string }).ecommerce ?? null,
    nextChargeDate: String(body.next_charge_scheduled_at),
    productTitle: String(body.product_title),
    sku: null,
    quantity: Number(body.quantity),
    price: String(body.price),
    properties: (body.properties as { name: string; value: string }[]) ?? null,
    externalCreatedAt: new Date(),
  };
  rc.onetimes.set(id, o);
  return o;
}
const fake = {
  getSubscription: async (id: string) => {
    const s = rc.subs.get(id);
    if (!s) throw new RechargeError("NOT_FOUND", `subscription ${id} not found`, {});
    return s;
  },
  listOnetimes: async function* (opts: { externalAddressId?: string }) {
    yield { items: [...rc.onetimes.values()].filter((o) => !opts.externalAddressId || o.externalAddressId === opts.externalAddressId), nextCursor: null, page: 1 };
  },
  getOnetime: async (id: string) => rc.onetimes.get(id) ?? null,
  createOnetime: async (body: Record<string, unknown>) => storeOnetime(body),
  deleteOnetime: async (id: string) => {
    rc.deleteCalls++;
    rc.onetimes.delete(id);
  },
} as unknown as RechargeConnector;

function ok<T>(r: { ok: true; data?: T } | { ok: false; error: string }): T {
  if (!r.ok) throw new Error(r.error);
  return r.data as T;
}
const plan = () => planActionsForIntegration(ctx, integrationId, { trigger: "TEST", now: NOW });
const reconcile = (now = NOW) => reconcileAttachedGifts(ctx, integrationId, { connector: fake, now });
const action = (ext: string) => prisma.automationAction.findFirstOrThrow({ where: { organizationId: org.id, subscription: { externalSubscriptionId: ext } }, orderBy: { createdAt: "desc" } });
async function seedSub(ext: string) {
  const customer = await prisma.customer.upsert({ where: { integrationId_externalCustomerId: { integrationId, externalCustomerId: `c-${ext}` } }, create: { organizationId: org.id, integrationId, externalCustomerId: `c-${ext}`, firstName: ext, lastName: "Test", email: `${ext}@example.com` }, update: {} });
  const sub = await prisma.subscription.create({
    data: { organizationId: org.id, integrationId, customerId: customer.id, externalSubscriptionId: ext, externalCustomerId: `c-${ext}`, externalAddressId: `addr-${ext}`, status: "ACTIVE", externalProductId: "800100", externalVariantId: "800101", productTitleSnapshot: "Lions Mane", nextChargeDate: DUE, externalCreatedAt: new Date("2026-08-01") },
  });
  await prisma.subscriptionOrder.create({ data: { organizationId: org.id, integrationId, subscriptionId: sub.id, externalSubscriptionId: ext, externalOrderId: `${ext}-o1`, externalCustomerId: `c-${ext}`, externalAddressId: `addr-${ext}`, orderKind: "CHECKOUT", orderStatus: "success", processedAt: new Date("2026-08-01T09:00:00Z"), externalProductId: "800100", externalVariantId: "800101", productTitle: "Lions Mane" } });
  await recalculateJourneysForSubscriptions(ctx, integrationId, [sub.id], NOW);
  rc.subs.set(ext, mkSub({ externalSubscriptionId: ext, externalCustomerId: `c-${ext}`, externalAddressId: `addr-${ext}` }));
  return sub;
}
/** Cancel locally and (by default) live too. */
async function cancelSub(ext: string, opts: { live?: boolean } = {}) {
  await prisma.subscription.updateMany({ where: { organizationId: org.id, externalSubscriptionId: ext }, data: { status: "CANCELLED", cancelledAt: NOW } });
  if (opts.live !== false) rc.subs.set(ext, mkSub({ externalSubscriptionId: ext, externalCustomerId: `c-${ext}`, externalAddressId: `addr-${ext}`, status: "cancelled", providerStatus: "cancelled", cancelledAt: NOW }));
}

beforeAll(async () => {
  await prisma.organization.create({ data: org });
  integrationId = (await prisma.integration.create({ data: { organizationId: org.id, provider: "RECHARGE", externalStoreId: `rt-${run}`, displayName: "RT Store", encryptedCredentials: "x", automationMode: "DRY_RUN", status: "CONNECTED" } })).id;
  const prod = await prisma.product.create({ data: { organizationId: org.id, integrationId, externalProductId: "800100", title: "Lions Mane" } });
  await prisma.productVariant.create({ data: { organizationId: org.id, productId: prod.id, externalVariantId: "800101", title: "1 tub" } });
  const progId = (await prisma.subscriptionProgram.create({ data: { organizationId: org.id, name: "Lions Mane" } })).id;
  await prisma.subscriptionProgramProduct.create({ data: { organizationId: org.id, programId: progId, productId: prod.id, variantId: null, variantScope: "*" } });
  cup = ok(await upsertRewardItem(ctx, { name: "Cup" })).id;
  const sched = ok(await upsertRewardSchedule(ctx, { name: "Schedule RT" })).id;
  ok(await upsertMilestone(ctx, { scheduleId: sched, cycleNumber: 2, rewardItemId: cup, eligibilityScope: "PER_SUBSCRIPTION" }));
  ok(await setRewardScheduleStatus(ctx, sched, "READY"));
  ok(await assignProgramSchedule(ctx, { programId: progId, scheduleId: sched }));
  const shopifyId = (await prisma.integration.create({ data: { organizationId: org.id, provider: "SHOPIFY", externalStoreId: `rtshp-${run}.myshopify.com`, displayName: "Shopify", encryptedCredentials: "x", automationMode: "OFF", pairedIntegrationId: integrationId } })).id;
  await prisma.rewardItemExternalBinding.create({
    data: { organizationId: org.id, rewardItemId: cup, integrationId: shopifyId, provider: "SHOPIFY", externalProductId: "900100", externalVariantId: "900101", externalTitle: "Ceramic Cup", externalStatus: "ACTIVE", requiresShipping: true, rechargeCompatibility: "VERIFIED", verificationJson: { issues: [] } },
  });
  await seedSub("RT-1");
  await seedSub("RT-2");
  await seedSub("RT-3");
  await seedSub("RT-4");
  await seedSub("RT-5");
  await plan();
  ok(await setIntegrationAutomationMode(ctx, integrationId, "LIVE"));
  const r = await executeDueActions(ctx, integrationId, { connector: fake, now: NOW });
  if (r.attached !== 5) throw new Error(`expected 5 attached, got ${JSON.stringify(r)}`);
}, 120_000);
afterAll(async () => {
  await prisma.organization.delete({ where: { id: org.id } });
  await prisma.$disconnect();
}, 60_000);

describe("gift retraction", () => {
  it("does nothing while every subscription is active", async () => {
    const r = await reconcile();
    expect(r.ok).toBe(true);
    expect(r.candidates).toBe(0);
  });

  it("retracts OUR one-time when the subscription cancelled before the charge, and cancels the action", async () => {
    await cancelSub("RT-1");
    const a = await action("RT-1");
    const onetimeId = a.externalObjectId!;
    expect(rc.onetimes.has(onetimeId)).toBe(true);
    const r = await reconcile();
    expect(r.candidates).toBe(1);
    expect(r.retracted).toBe(1);
    expect(rc.onetimes.has(onetimeId)).toBe(false);
    const after = await action("RT-1");
    expect(after.status).toBe("CANCELLED");
    expect(after.cancelReason).toContain("GIFT_RETRACTED_SUBSCRIPTION_ENDED");
    expect(after.liveKey).toBeNull();
    expect(after.ownerKey).toBeNull();
    expect(after.externalObjectId).toBe(onetimeId); // audit trail kept
    const act = await prisma.activityLog.findFirst({ where: { organizationId: org.id, eventType: "GIFT_RETRACTED", entityId: after.id } });
    expect(act).toBeTruthy();
  });

  it("reruns are idempotent: a retracted gift never reappears as a candidate", async () => {
    const dels = rc.deleteCalls;
    const r = await reconcile();
    expect(r.candidates).toBe(0);
    expect(rc.deleteCalls).toBe(dels);
  });

  it("skips when Recharge still says active (stale local row), deleting nothing", async () => {
    await cancelSub("RT-2", { live: false }); // local cancelled, live still active
    const a = await action("RT-2");
    const r = await reconcile();
    const mine = r.results.find((x) => x.actionId === a.id);
    expect(mine?.outcome).toBe("SKIPPED");
    expect(rc.onetimes.has(a.externalObjectId!)).toBe(true);
    expect((await action("RT-2")).status).toBe("ATTACHED");
    // restore local so later candidate counts stay exact
    await prisma.subscription.updateMany({ where: { organizationId: org.id, externalSubscriptionId: "RT-2" }, data: { status: "ACTIVE", cancelledAt: null } });
  });

  it("skips when the one-time is already gone (consumed by a charge), leaving the action attached", async () => {
    await cancelSub("RT-3");
    const a = await action("RT-3");
    rc.onetimes.delete(a.externalObjectId!); // consumed
    const r = await reconcile();
    const mine = r.results.find((x) => x.actionId === a.id);
    expect(mine?.outcome).toBe("SKIPPED");
    expect((await action("RT-3")).status).toBe("ATTACHED");
  });

  it("a charge date older than the 45 day window is out of scope entirely", async () => {
    const r = await reconcile(new Date("2027-01-15T12:00:00Z")); // cutoff 2026-12-01 > DUE 2026-09-11
    expect(r.candidates).toBe(0);
  });

  it("a recent past charge date stays in scope (dunning then cancel) and still retracts a live one-time", async () => {
    const r = await reconcile(new Date("2026-09-20T12:00:00Z")); // 9 days after DUE, inside the window
    expect(r.ok).toBe(true);
    expect(r.candidates).toBe(1); // RT-3: past date but inside the window
    expect(r.retracted).toBe(0); // its one-time is consumed, so it skips
  });

  it("refuses to delete a one-time that does not carry our identity, opening a CRITICAL exception", async () => {
    await cancelSub("RT-4");
    const a = await action("RT-4");
    const live = rc.onetimes.get(a.externalObjectId!)!;
    rc.onetimes.set(a.externalObjectId!, { ...live, properties: null, nextChargeDate: "2026-10-01" }); // not ours any more
    const r = await reconcile();
    const mine = r.results.find((x) => x.actionId === a.id);
    expect(mine?.outcome).toBe("FAILED");
    expect(rc.onetimes.has(a.externalObjectId!)).toBe(true);
    expect((await action("RT-4")).status).toBe("ATTACHED");
    const ex = await prisma.exception.findFirst({ where: { organizationId: org.id, actionId: a.id, type: "GIFT_RETRACTION_MISMATCH", severity: "CRITICAL" } });
    expect(ex).toBeTruthy();
    rc.onetimes.delete(a.externalObjectId!); // retire from later candidate runs
  });

  it("DRY_RUN flags with a WARNING exception instead of deleting, exactly once", async () => {
    ok(await setIntegrationAutomationMode(ctx, integrationId, "DRY_RUN"));
    await cancelSub("RT-5");
    const a = await action("RT-5");
    const r1 = await reconcile();
    const mine = r1.results.find((x) => x.actionId === a.id);
    expect(mine?.outcome).toBe("FLAGGED");
    expect(rc.onetimes.has(a.externalObjectId!)).toBe(true);
    expect((await action("RT-5")).status).toBe("ATTACHED");
    const exs = await prisma.exception.findMany({ where: { organizationId: org.id, actionId: a.id, type: "GIFT_RETRACTION_NEEDED" } });
    expect(exs.length).toBe(1);
    expect(exs[0].severity).toBe("WARNING");
    const r2 = await reconcile();
    expect(r2.flagged).toBe(1); // flagged again, but no second exception
    expect(await prisma.exception.count({ where: { organizationId: org.id, actionId: a.id, type: "GIFT_RETRACTION_NEEDED" } })).toBe(1);
    // back to LIVE: the same gift is now retracted for real
    ok(await setIntegrationAutomationMode(ctx, integrationId, "LIVE"));
    const r3 = await reconcile();
    expect(r3.retracted).toBe(1);
    expect(rc.onetimes.has(a.externalObjectId!)).toBe(false);
    expect((await action("RT-5")).status).toBe("CANCELLED");
  });
});
