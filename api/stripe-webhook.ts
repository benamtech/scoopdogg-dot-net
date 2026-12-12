/**
 * POST /api/stripe-webhook — Connect events from Josue's account.
 *
 * NOT a verb and not behind the JSON router: signature verification is computed over the RAW
 * body, so this endpoint reads the stream itself and never touches req.body (0520 prompt, trap 2).
 * Deduped on Stripe's event id in stripe_events: a delivery already processed is a no-op, and one
 * whose first processing failed is processed again (claimEvent).
 */
import type Stripe from 'stripe';
import { db } from '../server/lib/db.js';
import { stripeFor, probeAccount, publishPricesWhenReady, type StripeMode } from '../server/lib/stripe.js';
import { completeBooking } from '../server/lib/booking.js';
import { completeGift } from '../server/lib/gift-complete.js';
import { appendEvent } from '../server/lib/events.js';
import { sendPaymentFailed, tellOwner } from '../server/lib/comms.js';
import { formatCents } from '../src/shared/pricing.js';
import { CARD_EVENTS, handleCardEvent, markDefaultCard } from '../server/lib/cards.js';
import { claimEvent, handleInvoicePaid } from '../server/lib/renewals.js';
import { confirmQuotePayment } from '../server/lib/quotes.js';
import { sendPurchase, type PurchaseInput } from '../server/lib/ga4.js';
import { sendJson, safeError, type ApiRequest, type ApiResponse } from '../server/lib/http.js';

async function rawBody(req: ApiRequest): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}

/**
 * Send one purchase to GA4 at most once per Stripe payment key.
 *
 * The insert is the claim: a retry of the same payment finds the row and sends nothing. The row
 * is not a receipt, though — if the send did not happen it is removed so the retry can try again.
 * Throws only if the database itself fails; the caller wraps this so GA4 can never cost a 2xx.
 */
async function recordPurchase(key: string, input: PurchaseInput): Promise<boolean> {
  const { rowCount } = await db().query(
    `insert into ga4_purchases (payment_key) values ($1) on conflict do nothing`, [key]);
  if (!rowCount) return false;
  const sent = await sendPurchase(input);
  if (!sent) await db().query(`delete from ga4_purchases where payment_key = $1`, [key]);
  return sent;
}

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
  const body = await rawBody(req);
  const sig = String(req.headers['stripe-signature'] ?? '');
  let event: Stripe.Event | null = null;
  let mode: StripeMode = 'test';
  for (const m of ['live', 'test'] as StripeMode[]) {
    const secret = m === 'live' ? process.env.STRIPE_WEBHOOK_SECRET_LIVE : process.env.STRIPE_WEBHOOK_SECRET_TEST;
    if (!secret) continue;
    try { event = stripeFor(m).webhooks.constructEvent(body, sig, secret); mode = m; break; } catch { /* try the other mode */ }
  }
  if (!event) return sendJson(res, 400, { error: 'Invalid signature.' });

  // A delivery whose first processing failed is processed again; only a finished one is a
  // duplicate. server/lib/renewals.ts claimEvent() says why the old dedupe lost payments.
  const claim = await claimEvent(db(), { id: event.id, type: event.type, account: event.account ?? null, payload: event.data.object });
  if (claim === 'duplicate') return sendJson(res, 200, { received: true, duplicate: true });

  try {
    const obj = event.data.object as unknown as Record<string, unknown>;
    if (event.type === 'checkout.session.completed') {
      const meta = obj.metadata as Record<string, string> | undefined;
      const bookingId = meta?.booking_id;
      /**
       * A GIFT IS NOT A BOOKING. Its row is a `subscriptions` row too, so without this branch
       * completeBooking would read it as a plan: ten weekly visits instead of four, and a
       * welcome email to a customer row that deliberately has no address (the recipient's).
       * gift-complete.ts owns the four visits, the money rows and the two emails.
       */
      if (meta?.gift === '1') {
        if (bookingId) await completeGift(String(bookingId), String(obj.id), mode);
      } else if (bookingId) await completeBooking(bookingId, String(obj.id), null);
      // A custom quote's deposit or balance. The page the customer returns to records it too;
      // whichever arrives second finds it done (server/lib/quotes.ts recordQuotePayment).
      if (meta?.quote_id) {
        await confirmQuotePayment(db(), String(obj.id), { mode, base: process.env.PUBLIC_SITE_URL ?? 'https://scoopdogg.net' });
      }
      // THE PURCHASE GA4 NEVER SAW. The tag fires from the page, and the page is gone by the time
      // a delayed payment lands. `ga_client_id` is on the Checkout metadata from the booking; the
      // payment key is the same value on both sides of a retry.
      // LIVE ONLY. A test-mode payment is AMTECH's walk (or a preview booking), and posting its
      // value to the client's production GA4 property is the same pollution migration 033 ended
      // for the funnel. The owner email below already carries this guard.
      if (mode === 'live' && obj.payment_status === 'paid' && Number(obj.amount_total) > 0 && meta?.ga_client_id) {
        const paymentKey = `${mode}:${String(obj.payment_intent ?? obj.id)}`;
        try {
          await recordPurchase(paymentKey, {
            clientId: meta.ga_client_id,
            sessionId: meta.ga_session_id ?? null,
            transactionId: paymentKey,
            valueCents: Number(obj.amount_total),
            currency: String(obj.currency ?? 'usd').toUpperCase(),
            // A gift is not a booking: its own item category keeps the two lanes separable in
            // GA4 without a second event name (the tag's purchase reports no items at all).
            itemCategory: meta?.gift === '1' ? 'gift' : undefined,
          });
        } catch (e) { safeError('webhook:ga4-purchase', e); }
      }
    }
    if (event.type === 'invoice.paid') {
      // A renewal writes its invoice AND its payment, with the fee Stripe actually took.
      const r = await handleInvoicePaid(db(), stripeFor(mode), { mode, account: event.account ?? null, invoice: obj as unknown as Stripe.Invoice });
      console.log(`[stripe-webhook] invoice.paid -> ${r.recorded ? `recorded, fee ${r.feeCents}` : `skipped: ${r.reason}`}`);
      // Every payment reaches the owner's inbox, not only the first one.
      if (r.recorded && r.subscriptionId && mode === 'live') {
        const paid = formatCents(Number(obj.amount_paid ?? 0));
        await tellOwner(r.subscriptionId, 'owner_payment', (name, job) => `${paid} paid: ${name} — ${job}`, `Monthly payment received: ${paid}.`)
          .catch((e) => safeError('webhook:owner-paid', e));
      }
      // A RENEWAL HAS NO BROWSER. The invoice is paid days after the session that started it, so
      // the tag cannot report it. The client id rode in on the subscription's own metadata; the
      // booking's attribution answers hold it for subscriptions made before that was set.
      if (mode === 'live' && r.recorded && Number(obj.amount_paid) > 0) {
        const key = `${mode}:${String(obj.id)}`;
        try {
          const inv = obj as unknown as Stripe.Invoice;
          const subMeta = inv.parent?.subscription_details?.metadata;
          let clientId: string | null = subMeta?.ga_client_id ?? null;
          let sessionId: string | null = subMeta?.ga_session_id ?? null;
          if ((!clientId || !sessionId) && r.subscriptionId) {
            const { rows } = await db().query(
              `select booking_answers->'attribution'->>'ga_client_id' as ga,
                      booking_answers->'attribution'->>'ga_session_id' as gs
                 from subscriptions where id = $1`, [r.subscriptionId]);
            clientId = clientId ?? (rows[0]?.ga as string | null | undefined) ?? null;
            sessionId = sessionId ?? (rows[0]?.gs as string | null | undefined) ?? null;
          }
          if (clientId) {
            await recordPurchase(key, {
              clientId, sessionId, transactionId: key, valueCents: Number(obj.amount_paid),
              currency: String(obj.currency ?? 'usd').toUpperCase(),
            });
          }
        } catch (e) { safeError('webhook:ga4-purchase', e); }
      }
    }
    if (event.type === 'invoice.payment_failed') {
      const inv = obj as unknown as Stripe.Invoice;
      const subId = typeof inv.parent?.subscription_details?.subscription === 'string' ? inv.parent.subscription_details.subscription : null;
      const { rows } = subId ? await db().query(`select id from subscriptions where stripe_subscription_id = $1`, [subId]) : { rows: [] };
      const sub = rows[0];
      if (sub) {
        await db().query(`update subscriptions set payment_state = 'past_due', updated_at = now() where id = $1`, [sub.id]);
        await appendEvent(db(), { subjectKind: 'subscription', subjectId: sub.id, type: 'invoice.payment_failed', actorKind: 'system', payload: { invoice: inv.id } });
        // The webhook is the only place this is ever learned - nothing else watches a card.
        // It must not take the handler down: Stripe retries a non-2xx, and a retried webhook
        // whose only remaining work is an email would re-do the state change above.
        await sendPaymentFailed(sub.id, String(inv.id ?? '')).catch((e) => safeError('webhook:payment-failed-notify', e));
      }
    }
    // THE CARD ON FILE. `payment_methods` had readers since migration 005 and no writer at all:
    // the card-expiry warning has never been able to fire because the table has never held a row
    // outside a gate's rolled-back transaction. This is the writer, and the events it needs are
    // named once in server/lib/cards.ts so `scripts/register-webhook.mjs` cannot drift from it.
    // A card is learned here and nowhere else — nothing else on this site watches one.
    if ((CARD_EVENTS as readonly string[]).includes(event.type)) {
      const r = await handleCardEvent(event, mode);
      console.log(`[stripe-webhook] ${event.type} -> ${r.recorded ? r.action : `skipped: ${r.reason}`}`);
    }

    // THE CONNECTED ACCOUNT'S OWN STATUS (P18 §1.3). The admin re-reads Stripe on every load of
    // the Payments screen, but nobody is looking at that screen the afternoon a document expires
    // and card_payments goes to 'inactive'. This is what notices in between. v2 accounts emit v1
    // `account.updated` on the Connected-accounts scope for merchant-configuration changes, which
    // is why a v1 snapshot endpoint can carry it at all.
    if (event.type === 'account.updated') {
      const fresh = await probeAccount(mode).catch(() => null);
      console.log(`[stripe-webhook] account.updated ${event.account ?? ''} -> card_payments=${fresh?.card_payments ?? 'unread'} ready=${fresh?.ready ?? 'unread'}`);
      // THE MOMENT THE ACCOUNT CAN TAKE A CARD, IT HAS PRICES. Before this, finishing Stripe
      // onboarding left the site live, pointed at a real account, and unable to take a booking
      // because no Price existed on it — and the only thing that fixed that was a button
      // somebody had to remember. Idempotent, and it does nothing until Stripe says active.
      const pub = await publishPricesWhenReady(mode, 'webhook:account.updated').catch((e) => {
        safeError('webhook:publish-prices', e);
        return null;
      });
      if (pub) console.log(`[stripe-webhook] prices: ${pub.attempted ? `${pub.created} created` : `skipped — ${pub.reason}`}`);
    }

    // HE DISCONNECTED US FROM HIS SIDE. An account connected with "Connect with Stripe" can revoke
    // AMTECH in his own Stripe dashboard, and from then on every call for it fails. Recorded as a
    // revocation, the same row state the admin's Disconnect leaves, so the Payments screen offers
    // Connect Stripe again, and it can no longer read as able to charge: the booking path decides from
    // charges_enabled, and a probe of an account we cannot reach leaves the old reading standing. Our fee
    // cannot be cleared from here, because our access is already gone (unlike disconnect()).
    if (event.type === 'account.application.deauthorized' && event.account) {
      const { rowCount } = await db().query(
        `update stripe_connection set revoked_at = now(), revoked_by = 'stripe:deauthorized',
                charges_enabled = false, card_payments_status = null, updated_at = now()
          where livemode = $1 and account_id = $2 and revoked_at is null`, [mode === 'live', event.account]);
      console.log(`[stripe-webhook] account.application.deauthorized ${event.account} -> ${rowCount ? 'revoked' : 'not ours or already revoked'}`);
    }

    // LANE B, THREE DAYS OUT. Stripe sends this before it charges a trialing subscription. We
    // record it against the subscription rather than emailing from here: the customer already
    // knows the date (it is on the review screen, in the welcome mail and in their account), and
    // a second reminder belongs to the lifecycle loop in step 9, through notify.ts.
    if (event.type === 'customer.subscription.trial_will_end') {
      const s = obj as unknown as Stripe.Subscription;
      const { rows } = await db().query(`select id from subscriptions where stripe_subscription_id = $1`, [s.id]);
      if (rows[0]) {
        await appendEvent(db(), {
          subjectKind: 'subscription', subjectId: rows[0].id, type: 'booking.trial_will_end',
          actorKind: 'system', payload: { trial_end: s.trial_end, has_payment_method: Boolean(s.default_payment_method) },
        });
      }
    }

    // The trial converted: Stripe charged the first invoice and the subscription left 'trialing'.
    // invoice.paid writes the money rows; this is what moves OUR state off trialing, because a
    // row that says trialing forever would tell the customer's account screen the wrong story.
    if (event.type === 'customer.subscription.updated') {
      const s = obj as unknown as Stripe.Subscription;
      // Which card this plan bills, from the only authority on that question. `is_default` is
      // `not null default false`, so without this every card on file would read "not the
      // default" — true of nothing, and wrong the moment a customer has two.
      const dpm = typeof s.default_payment_method === 'string' ? s.default_payment_method : s.default_payment_method?.id;
      const scust = typeof s.customer === 'string' ? s.customer : s.customer?.id;
      if (dpm && scust) await markDefaultCard(scust, dpm).catch((e) => safeError('webhook:default-card', e));
      if (s.status === 'active') {
        const { rows } = await db().query(
          `update subscriptions set payment_state = 'ok', updated_at = now()
            where stripe_subscription_id = $1 and payment_state = 'trialing' returning id`, [s.id]);
        if (rows[0]) {
          await appendEvent(db(), {
            subjectKind: 'subscription', subjectId: rows[0].id, type: 'booking.trial_charged',
            from: 'trialing', to: 'ok', actorKind: 'system', payload: { stripe_subscription: s.id },
          });
        }
      }
    }

    if (event.type === 'customer.subscription.deleted') {
      const s = obj as unknown as Stripe.Subscription;
      const { rows } = await db().query(
        `update subscriptions u set state = 'cancelled', cancelled_at = now(), updated_at = now() from (select id, state, cancel_at_period_end from subscriptions where stripe_subscription_id = $1) old
          where u.id = old.id and old.state <> 'cancelled' returning u.id, old.state as from_state, old.cancel_at_period_end as asked`, [s.id]);
      if (rows[0]) {
        await db().query(`update visits set state = 'cancelled', updated_at = now() where subscription_id = $1 and state = 'scheduled' and scheduled_for > current_date`, [rows[0].id]);
        await appendEvent(db(), { subjectKind: 'subscription', subjectId: rows[0].id, type: 'subscription.cancelled', from: rows[0].from_state, to: 'cancelled', actorKind: 'system' });
        // A customer's own cancel told Josue when they pressed it. This one happened at Stripe: unpaid, or ended from its dashboard.
        if (!rows[0].asked) await tellOwner(rows[0].id, 'owner_notice', (name, job) => `Plan ended: ${name} — ${job}`, 'This plan ended at Stripe, not from the customer\'s account. Visits after today are off the schedule.').catch((e) => safeError('stripe-webhook:owner-ended', e));
      }
    }
    await db().query(`update stripe_events set processed_at = now(), error = null where id = $1`, [event.id]);
  } catch (e) {
    safeError(`stripe-webhook:${event.type}`, e);
    await db().query(`update stripe_events set error = $2 where id = $1`, [event.id, String((e as Error).message).slice(0, 300)]);
    return sendJson(res, 500, { error: 'processing failed' });
  }
  return sendJson(res, 200, { received: true });
}
