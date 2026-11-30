import type { RechargeClient } from "./client";
import { addressEnvelope, type RcAddress } from "./schemas";
import type { ConnectorAddress, ConnectorAddressShippingLine } from "@/lib/integrations/types";

/**
 * Phase 7 — address shipping, read + the one narrow write. Subscribers ship free, but
 * Recharge conserves the rate paid at checkout (a trial's £2.99 postage) onto renewals;
 * after a trial conversion the engine zeroes it via shipping_lines_override, keeping the
 * rate's name so fulfilment still sees which service to use.
 */
const mapLine = (l: { code?: string | null; title?: string | null; price?: number | string | null }): ConnectorAddressShippingLine => ({
  code: l.code ?? l.title ?? "",
  title: l.title ?? l.code ?? "",
  price: l.price === null || l.price === undefined ? "0.00" : String(l.price),
});

function mapAddress(a: RcAddress): ConnectorAddress {
  return {
    externalAddressId: a.id,
    shippingLinesOverride: a.shipping_lines_override ? a.shipping_lines_override.map(mapLine) : null,
    shippingLinesConserved: a.shipping_lines_conserved ? a.shipping_lines_conserved.map(mapLine) : null,
  };
}

export async function getAddress(client: RechargeClient, externalAddressId: string): Promise<ConnectorAddress> {
  const data = await client.get(`/addresses/${encodeURIComponent(externalAddressId)}`, { schema: addressEnvelope });
  return mapAddress(data.address);
}

export async function overrideAddressShipping(client: RechargeClient, externalAddressId: string, lines: ConnectorAddressShippingLine[]): Promise<ConnectorAddress> {
  const data = await client.overrideAddressShipping(externalAddressId, lines, { schema: addressEnvelope });
  return mapAddress(data.address);
}
