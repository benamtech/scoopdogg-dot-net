/**
 * The two gift steps of the daily run, kept here so a test can call them with a fake query, a
 * fake Stripe client and a fake event writer — daily.ts's `.js` specifiers make it unimportable
 * from `node --test`.
 *
 * closeFinishedGifts: a gift is exactly four paid visits, and the row ends when they are done.
 * recoverGiftCheckouts: a paid gift whose webhook was lost gets a second way home — and a draft
 * that is still payable is never cancelled on the way (R2-1).
 */
import type Stripe from 'stripe';
import type { EventInput } from './events.js';
import type { StripeMode } from './stripe.js';
import { isMissingResource } from './stripe-errors.ts';

export type GiftSweepQuery = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;
};

/**
 * A GIFT ENDS WITH ITS FOURTH VISIT. `state='completed'` is the codebase's word for a finished
 * one-month job (server/lib/visits.ts uses it for a one-time job's last visit), and the revenue
 * screens count `active` rows, so a gift that stayed active after its month inflated MRR (M2).
 *
 * A visit that is `scheduled`, `assigned` or `en_route` is still to come; anything else
 * (`completed`, `skipped`, `failed_access`, `cancelled`, `rescheduled`) counts as done. A skipped
 * or no-access visit is the giver's loss and does NOT add a fifth: the month is four visits, the
 * same as a regular monthly plan (R2-5). Idempotent: the second run matches nothing.
 */
export async function closeFinishedGifts(
  q: GiftSweepQuery,
  deps: { appendEvent: (e: EventInput) => Promise<unknown> },
) {
  const { rows } = await q.query(
    `select s.id,
            (select count(*)::int from visits v where v.subscription_id = s.id) as visits,
            (select count(*)::int from visits v
              where v.subscription_id = s.id and v.state in ('scheduled','assigned','en_route')) as open
       from subscriptions s
      where s.state = 'active' and jsonb_exists(s.booking_answers, 'gift')`);
  let closed = 0;
  for (const r of rows as { id: string; visits: number; open: number }[]) {
    // A gift with no visit at all is not finished, and one with a visit still to come is still
    // running. The row is re-checked in the UPDATE so a concurrent completion cannot be undone.
    if (Number(r.visits) < 1 || Number(r.open) > 0) continue;
    const { rowCount } = await q.query(
      `update subscriptions set state = 'completed', updated_at = now()
        where id = $1 and state = 'active'`, [r.id]);
    if (rowCount === 0) continue;
    closed++;
    await deps.appendEvent({
      subjectKind: 'subscription', subjectId: r.id, type: 'subscription.completed',
      from: 'active', to: 'completed', actorKind: 'system', payload: { by: 'daily', gift: true },
    });
  }
  return { closed };
}

/**
 * A PAID GIFT WITH NO WEBHOOK HAS A SECOND WAY HOME (M1), AND IT MUST NOT COST A PAID ONE (R2-1).
 *
 * The webhook and the return page both call completeGift, but a lost delivery with no return
 * visit left a draft row with no visits and no mail for ever — invisible except as a
 * `gift:<uuid>` phone in the admin's recent list. This sweep reads the session Stripe actually
 * holds, completes a paid one and cancels a draft nobody paid for. Nothing is charged here.
 *
 * THE SESSION LIVES ON THE CONNECTED ACCOUNT. The gift's Checkout is created by `chargeOnce` on
 * Josue's account, and Stripe answers a platform-scoped retrieve for it with 404
 * `resource_missing`. Reading it without `{ stripeAccount }` therefore looked exactly like an
 * abandoned session, and the first daily run cancelled every draft — mid-checkout and
 * paid-with-a-lost-webhook alike — while the next webhook for it vanished. Every call here
 * carries the row's own `account_id`, the same as `completeGift` and `expireAbandonedCheckouts`.
 *
 * WHAT MAY CLOSE A DRAFT:
 *   paid                       -> completeGift, exactly as the webhook would (never cancelled)
 *   expired                    -> cancelled; it can no longer take money
 *   older than three days      -> cancelled only when the open session was expired just now, or
 *                                 Stripe says there is no session to honour (never created, or
 *                                 `resource_missing`)
 *   anything else              -> left for tomorrow
 * A retrieve or expire that fails for any other reason (500, timeout, rate limit) is logged and
 * the row is skipped: an outage is not evidence that a session is gone.
 */
export type GiftRecoveryDeps = {
  stripeFor: (mode: StripeMode) => Stripe;
  /** The real completeGift: the paid branch must do exactly what the webhook does. */
  completeGift: (bookingId: string, sessionId: string, mode: StripeMode) => Promise<unknown>;
  logError: (where: string, e: unknown) => void;
  /** Injected only by tests. */
  now?: () => number;
};

/** Days a draft may wait for its session before an unpaid one can be closed. */
const GRACE_DAYS = 3;

type DraftRow = {
  id: string;
  livemode: boolean;
  account_id: string | null;
  session: string | null;
  created_at: string | Date;
};

export async function recoverGiftCheckouts(q: GiftSweepQuery, deps: GiftRecoveryDeps) {
  const now = deps.now ?? Date.now;
  const { rows } = await q.query(
    `select s.id, s.livemode, s.account_id, s.booking_answers->>'checkout_session' as session, s.created_at
       from subscriptions s
      where s.state = 'draft' and jsonb_exists(s.booking_answers, 'gift')
      order by s.created_at`);
  let completed = 0, cancelled = 0;
  for (const r of rows as DraftRow[]) {
    const mode: StripeMode = r.livemode ? 'live' : 'test';
    const stripeAccount = r.account_id ?? undefined;
    const stripe = deps.stripeFor(mode);

    let session: Stripe.Checkout.Session | null = null;
    // No session was ever written (the row committed, Stripe was never reached): nothing can be
    // paid on it, so once the grace is over it is abandoned.
    let gone = !r.session;
    if (r.session) {
      try {
        session = await stripe.checkout.sessions.retrieve(r.session, {}, { stripeAccount });
      } catch (e) {
        if (!isMissingResource(e)) { deps.logError('daily:gift-recovery-retrieve', e); continue; }
        gone = true;
      }
    }

    if (session?.status === 'complete' && session.payment_status === 'paid') {
      try {
        await deps.completeGift(r.id, String(session.id), mode);
        completed++;
      } catch (e) {
        deps.logError('daily:gift-recovery', e);
      }
      continue;
    }

    const ageDays = (now() - new Date(r.created_at).getTime()) / 86_400_000;
    let abandoned = session?.status === 'expired';
    if (!abandoned && ageDays > GRACE_DAYS) {
      if (session?.status === 'open') {
        // A session Stripe still calls open can still take money; expire it before the row goes,
        // and close the row only if Stripe agrees it is dead. Stripe's own expiry is 24 hours.
        try {
          await stripe.checkout.sessions.expire(String(session.id), {}, { stripeAccount });
          abandoned = true;
        } catch (e) {
          if (isMissingResource(e)) abandoned = true;
          else { deps.logError('daily:gift-recovery-expire', e); continue; }
        }
      } else if (gone) {
        abandoned = true;
      }
    }
    if (!abandoned) continue;

    const { rowCount } = await q.query(
      `update subscriptions set state = 'cancelled', cancelled_at = now(),
              cancel_reason = 'gift checkout abandoned', updated_at = now()
        where id = $1 and state = 'draft'`, [r.id]);
    // A webhook may have completed the row between the read and this write; the guard keeps it
    // safe, and the count must not claim a cancellation that did not happen.
    if (rowCount !== 0) cancelled++;
  }
  return { completed, cancelled };
}
