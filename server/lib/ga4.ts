/**
 * GA4 Measurement Protocol — the `purchase` a paid Stripe payment earns.
 *
 * The tag on the page reports what happens in the browser; a payment that lands after the
 * customer closed the tab never reaches it. This sends the same event server-side, so a booking
 * or a renewal is counted once, against the GA4 client id the browser put on the checkout.
 *
 * Nothing here is load-bearing for money: every failure is `false`, never an exception, and the
 * caller keeps the payment regardless. The one row of state (`ga4_purchases`) is the caller's
 * claim, which is why a Stripe retry of the same payment cannot send a second purchase.
 */

export type PurchaseInput = {
  clientId: string | null | undefined;
  transactionId: string | null | undefined;
  valueCents: number;
  currency?: string | null;
  /** The GA4 visit the purchase belongs to (`_ga_<container>`), or null. */
  sessionId?: string | null;
};

export type PurchaseEvent = {
  client_id: string;
  events: Array<{
    name: 'purchase';
    params: {
      transaction_id: string;
      value: number;
      currency: string;
      engagement_time_msec: number;
      session_id?: string;
    };
  }>;
};

/** The MP body for one purchase. `value` is the currency unit; `engagement_time_msec` is what
 *  GA4 requires before it will show an event at all (it drops events without one). */
export function purchaseEvent(input: PurchaseInput): PurchaseEvent {
  return {
    client_id: String(input.clientId ?? ''),
    events: [{
      name: 'purchase',
      params: {
        transaction_id: String(input.transactionId ?? ''),
        value: input.valueCents / 100,
        currency: String(input.currency || 'usd').toUpperCase(),
        engagement_time_msec: 1,
        // Without this the purchase lands under "(not set)" for session and source, even though
        // the client id is right. Omitted when the cookie was absent rather than sent as ''.
        ...(input.sessionId ? { session_id: String(input.sessionId) } : {}),
      },
    }],
  };
}

/**
 * POST one purchase to GA4. `false` for every reason it cannot go — no credentials, no client id,
 * Google down, a timeout — because the caller's job is the payment, not the measurement.
 * `fetchImpl` exists so the decision can be tested without a network.
 */
export async function sendPurchase(
  input: PurchaseInput,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  const measurementId = process.env.GA4_MEASUREMENT_ID;
  const apiSecret = process.env.GA4_MP_API_SECRET;
  if (!measurementId || !apiSecret || !input.clientId || !input.transactionId) return false;
  try {
    const res = await (opts.fetchImpl ?? fetch)(
      `https://www.google-analytics.com/mp/collect?measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(apiSecret)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(purchaseEvent(input)),
        signal: AbortSignal.timeout(3000),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}
