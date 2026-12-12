/**
 * A second paid Checkout for one gift is a refund, not a no-op (F6c/R2-6).
 *
 * A retry that minted a replacement Checkout because Stripe hiccuped left two payable sessions;
 * the row completes from the first, and the second charge (and AMTECH's fee on it) used to land
 * with no record, no refund and no alert. The guard in completeGift now compares the incoming
 * session with `booking_answers.paid_session` — the one that actually completed the gift — not
 * with `checkout_session`, which startCheckout rewrites to the newest attempt. So paying the
 * older session first no longer makes the newer one look like the recorded one.
 *
 * Every failure is logged and none is thrown: the webhook must answer 200 for the gift that was
 * already recorded, and a refund that could not run is named in the owner mail instead.
 *
 * Dependencies are passed in so a test can drive the refund, the event and the mail with fakes.
 */
import type Stripe from 'stripe';
import type { EventInput } from './events.js';
import type { StripeMode } from './stripe.js';

export type DuplicateChargeDeps = {
  stripeFor: (mode: StripeMode) => Stripe;
  refund: (p: { mode: StripeMode; paymentIntentId: string; idempotencyKey: string }) => Promise<unknown>;
  appendEvent: (e: EventInput) => Promise<unknown>;
  tellOwner: (
    subscriptionId: string,
    purpose: 'owner_payment',
    subject: (name: string, job: string) => string,
    sentence: string,
  ) => Promise<unknown>;
  formatCents: (c: number) => string;
  logError: (where: string, e: unknown) => void;
};

export async function refundDuplicateCharge(
  sub: { id: string; account_id: string | null; livemode: boolean },
  sessionId: string,
  mode: StripeMode,
  deps: DuplicateChargeDeps,
): Promise<void> {
  try {
    const stripe = deps.stripeFor(mode);
    const session = await stripe.checkout.sessions.retrieve(
      sessionId, { expand: ['payment_intent'] }, { stripeAccount: sub.account_id ?? undefined });
    const intent = session.payment_intent as Stripe.PaymentIntent | null;
    if (session.payment_status !== 'paid' || !intent?.id) return;
    const amount = intent.amount_received ?? session.amount_total ?? 0;

    let refunded = false;
    try {
      await deps.refund({ mode, paymentIntentId: intent.id, idempotencyKey: `gift-duplicate-${sessionId}` });
      refunded = true;
    } catch (e) {
      deps.logError('gift:duplicate-refund', e);
    }
    await deps.appendEvent({
      subjectKind: 'subscription', subjectId: sub.id, type: 'gift.duplicate_charge',
      actorKind: 'system',
      payload: { session: sessionId, payment_intent: intent.id, amount_cents: amount, refunded },
    }).catch((e) => deps.logError('gift:duplicate-event', e));
    await deps.tellOwner(sub.id, 'owner_payment',
      (name) => `Duplicate gift payment ${refunded ? 'refunded' : 'needs a refund'}: ${name}`,
      `A second Checkout for the same gift was paid (${deps.formatCents(amount)}). ${refunded
        ? 'It was refunded in full, AMTECH’s fee included.'
        : 'The automatic refund failed — refund it by hand in Stripe.'} The gift itself is unchanged.`)
      .catch((e) => deps.logError('gift:duplicate-owner-mail', e));
  } catch (e) {
    deps.logError('gift:duplicate-check', e);
  }
}
