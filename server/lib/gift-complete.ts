/**
 * The paid half of a gift.
 *
 * A gift is a `subscriptions` row written by server/lib/gift.ts with `state='draft'` and the
 * answers under `booking_answers.gift`; Stripe's Checkout is a one-time charge for one month of
 * an existing package. This file is what the payment lands on: it moves the row to active,
 * writes the money rows, puts FOUR weekly visits on the route, and mails the giver and the owner.
 *
 * WHY NOT `completeBooking`: that function generates ten weekly visits for a plan, links a Stripe
 * Subscription, and emails the customer row. A gift has no subscription, its customer row is a
 * shell for the recipient (no email, a synthetic phone), and the thing bought is exactly one
 * month — four visits — at the package's monthly price. Reusing it would either put six visits
 * nobody paid for on the route or mail a recipient who never gave us an address.
 *
 * WHO WINS: the webhook and (in a later phase) any return page both call this, and the UPDATE
 * below only matches `draft`/`deposit_pending`, so exactly one caller moves the row. Only that
 * caller sends the mail — the same rule completeBooking learned the hard way on 2026-11-01.
 */
import type Stripe from 'stripe';
import { db, setting } from './db.js';
import { stripeFor, type StripeMode } from './stripe.js';
import { feeCentsFor, refund } from './money.js';
import { appendEvent } from './events.js';
import { sendEmail, demoMode } from './notify.js';
import { tellOwner } from './comms.js';
import { formatCents } from '../../src/shared/pricing.js';
import { BookingError } from './booking.js';
import { safeError } from './http.js';

/** The gift answers gift.ts writes onto the subscription (one author: src/shared/gift.ts). */
type GiftAnswers = {
  giver_name?: string;
  giver_email?: string;
  recipient_name?: string;
  recipient_address?: string;
  recipient_city?: string;
  recipient_zip?: string;
  message?: string;
  start_week?: string;
  package_slug?: string;
  package_label?: string;
  monthly_cents?: number;
  follow_up_on?: string;
};

/** The subscription/property columns the mails read (the row is joined in completeGift). */
type GiftSubRow = {
  customer_id: string;
  address?: string | null;
  city?: string | null;
  postal_code?: string | null;
};

export type GiftCompleteResult = {
  booking_id: string;
  /** False when the row was already active: a retried webhook or a second return path. */
  charged: boolean;
  amount_cents: number;
  fee_cents: number;
  visits: number;
  recipient: string;
  package: string;
  starts_on: string;
};

/** A gift is one month: four weekly visits, never a plan's ten. */
const GIFT_VISITS = 4;

const isoDate = (d: unknown) => {
  if (typeof d === 'string') return d.slice(0, 10);
  return new Date(d as string | number | Date).toISOString().slice(0, 10);
};
const addDays = (d: string, days: number) =>
  new Date(Date.parse(`${d}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const niceDate = (d: string) =>
  new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

const shell = (title: string, body: string) => `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:0 auto;color:#1A1A1A">
  <div style="padding:20px 0;border-bottom:1px solid #E6E1D8"><img src="${process.env.PUBLIC_SITE_URL ?? 'https://scoopdogg.net'}/brand/mark-96.png" width="40" height="40" alt="" style="vertical-align:middle;border-radius:50%"> <span style="font-family:Georgia,serif;font-size:22px;color:#143728;vertical-align:middle;margin-left:8px">Scoop Dogg</span></div>
  <h1 style="font-family:Georgia,serif;font-weight:400;font-size:28px;color:#0F2A1F;margin:28px 0 12px">${title}</h1>${body}
  <p style="color:#5B6660;font-size:13px;margin-top:32px;border-top:1px solid #E6E1D8;padding-top:16px">Scoop Dogg · (805) 869-8070 · <a href="${process.env.PUBLIC_SITE_URL ?? 'https://scoopdogg.net'}/account" style="color:#24593F">Your account</a></p></div>`;

/**
 * A paid gift Checkout becomes an active subscription with four visits and two emails.
 *
 * `mode` is the Stripe mode the webhook verified the event in; the row's own `livemode` is the
 * authority for which client to read the session with, because the webhook posts test events to
 * production too and a gift row never changes mode after it is written.
 */
export async function completeGift(bookingId: string, sessionId: string, mode: StripeMode): Promise<GiftCompleteResult> {
  const { rows } = await db().query(
    `select s.*, s.starts_on::text as starts_on_text,
            c.name as customer_name,
            p.address, p.city, p.postal_code,
            pk.name as package_name, pk.slug as package_slug
       from subscriptions s join customers c on c.id = s.customer_id
       join properties p on p.id = s.property_id
       left join packages pk on pk.id = s.package_id
      where s.id = $1`, [bookingId]);
  const sub = rows[0];
  if (!sub) throw new BookingError('gift_not_found', 'We could not find that gift.', 404);
  const gift: GiftAnswers | null = sub.booking_answers?.gift ?? null;
  if (!gift) throw new BookingError('not_a_gift', 'That booking is not a gift.', 409);

  const startsOn = isoDate(sub.starts_on_text ?? sub.starts_on);
  const recipient = String(gift.recipient_name ?? sub.customer_name ?? '');
  const packageLabel = String(sub.package_name ?? gift.package_label ?? 'Weekly poop scooping');
  const packageSlug = String(gift.package_slug ?? sub.package_slug ?? '');
  const subscribeUrl = `/book?service=weekly-pooper-scooper-service&package=${encodeURIComponent(packageSlug)}&utm_source=gift-followup`;

  const stripeMode: StripeMode = sub.livemode ? 'live' : 'test';
  const stripe = stripeFor(stripeMode);

  // A late retry of a webhook must not bring back a row a person has since cancelled, paused or
  // refunded. Only the two states a Checkout can still complete from are eligible.
  if (sub.state !== 'draft' && sub.state !== 'deposit_pending') {
    /**
     * A SECOND PAID SESSION FOR ONE GIFT IS A REFUND, NOT A NO-OP (F6c). A retry that minted a
     * replacement Checkout because Stripe hiccuped left two payable sessions; the row completes
     * from the first, and the second charge (and AMTECH's fee on it) used to land with no record,
     * no refund and no alert. Only a session other than the one recorded on the row is treated
     * this way, so a webhook replay is still a no-op.
     */
    const recorded = String(sub.booking_answers?.checkout_session ?? '');
    if (sessionId && recorded && recorded !== sessionId) {
      await refundDuplicateCharge(sub, sessionId, stripeMode);
    }
    return { booking_id: bookingId, charged: false, amount_cents: 0, fee_cents: 0, visits: 0,
             recipient, package: packageLabel, starts_on: startsOn };
  }

  // `payment_intent` expanded: the fee Stripe actually took lives on the intent, and a fee read
  // from the settings rows instead could disagree with the money that moved (money.ts §fee).
  const session = await stripe.checkout.sessions.retrieve(
    sessionId, { expand: ['payment_intent'] }, { stripeAccount: sub.account_id });
  if (session.metadata?.gift !== '1' || String(session.metadata?.booking_id ?? '') !== String(bookingId)) {
    throw new BookingError('mismatch', 'That payment does not match this gift.', 409);
  }
  // A gift is money: unlike a trial there is no `no_payment_required` state to honour here.
  if (session.status !== 'complete' || session.payment_status !== 'paid') {
    throw new BookingError('unpaid', 'That gift payment has not gone through yet.', 402);
  }
  const intent = session.payment_intent as Stripe.PaymentIntent | null;
  const paidCents = intent?.amount_received ?? session.amount_total ?? 0;
  if (!(paidCents > 0)) throw new BookingError('unpaid', 'That gift payment has not gone through yet.', 402);

  let won = false;
  let fee = 0;
  const followUpOn = gift.follow_up_on ? isoDate(gift.follow_up_on) : addDays(startsOn, 28);
  const client = await db().connect();
  try {
    await client.query('begin');
    const { rowCount } = await client.query(
      // `activated_at` is set once and never moved, same as completeBooking: the annual-reminder
      // clock in §17602(h) must not be pushed forward by a retry.
      `update subscriptions set state = 'active', payment_state = 'ok',
              activated_at = coalesce(activated_at, now()), updated_at = now()
        where id = $1 and state in ('draft', 'deposit_pending')`, [bookingId]);
    if (rowCount) {
      won = true;
      // The fee Stripe took, or the platform's row-derived rate if the intent did not report one.
      fee = intent?.application_fee_amount ?? await feeCentsFor(paidCents, mode);

      // MONEY ROWS, the same shape completeBooking writes for a one-time job. There is no Stripe
      // Invoice behind a gift Checkout, so `stripe_invoice_id` is null and the partial unique
      // index does not apply; the state guard above is what keeps a retry from writing a second.
      const periodEnd = addDays(startsOn, 27); // the 28-day month the gift sold
      const { rows: inv } = await client.query(
        `insert into invoices (customer_id, subscription_id, period_start, period_end, subtotal_cents,
                               platform_fee_cents, total_cents, state, issued_at, paid_at, stripe_invoice_id,
                               collection_method, livemode, account_id, hosted_invoice_url)
         values ($1,$2,$3::date,$4::date,$5,$6,$7,'paid',now(),now(),null,'auto',$8,$9,null)
         returning id`,
        [sub.customer_id, bookingId, startsOn, periodEnd, paidCents, fee, paidCents,
         sub.livemode, sub.account_id]);
      await client.query(
        `insert into payments (customer_id, invoice_id, kind, amount_cents, currency, stripe_payment_id,
                               stripe_account_id, platform_fee_cents, state, livemode)
         values ($1,$2,'charge',$3,'usd',$4,$5,$6,'succeeded',$7) on conflict do nothing`,
        [sub.customer_id, inv[0].id, paidCents, intent?.id ?? session.id, sub.account_id, fee, sub.livemode]);

      // FOUR WEEKS, from the Monday the giver chose. Not generateVisits(): that writes ten for a
      // plan and one for a one-time job, and a gift is neither.
      const start = new Date(`${startsOn}T12:00:00Z`);
      for (let i = 0; i < GIFT_VISITS; i++) {
        const day = new Date(start.getTime() + i * 7 * 86_400_000).toISOString().slice(0, 10);
        await client.query(
          `insert into visits (subscription_id, property_id, scheduled_for, state, chargeable)
           values ($1,$2,$3,'scheduled',false) on conflict do nothing`,
          [bookingId, sub.property_id, day]);
      }

      await appendEvent(client, {
        subjectKind: 'subscription', subjectId: bookingId, type: 'gift.charged',
        from: sub.state, to: 'active', actorKind: 'system',
        payload: {
          stripe_session: session.id, payment_intent: intent?.id ?? null, invoice: inv[0].id,
          amount_paid: paidCents, fee_cents: fee, package: packageSlug, package_label: packageLabel,
          recipient, starts_on: startsOn, visits: GIFT_VISITS, giver: gift.giver_email ?? null,
        },
      });
      // THE CONVERSION ASK, SCHEDULED. The recipient is not emailed in v1, so the only route from
      // a gift to a plan is the owner (or the recipient finding the site) after the month ends.
      // The event records the date and a prefilled subscribe URL; daily.ts lists the gift once the
      // date arrives (it looks for this scheduled event and for no `gift.follow_up_due`). Nothing sends.
      await appendEvent(client, {
        subjectKind: 'subscription', subjectId: bookingId, type: 'gift.follow_up_scheduled',
        actorKind: 'system', payload: { on: followUpOn, subscribe_url: subscribeUrl },
      });
    }
    await client.query('commit');
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  if (won && (sub.livemode || (await demoMode()).mode)) {
    await sendGiftMail({ bookingId, sub, gift, startsOn, recipient, packageLabel, paidCents });
  }

  return {
    booking_id: bookingId, charged: won, amount_cents: paidCents, fee_cents: fee,
    visits: won ? GIFT_VISITS : 0, recipient, package: packageLabel, starts_on: startsOn,
  };
}

/**
 * A second Checkout for a gift that already took the money: refund it, say so, never silently
 * keep it. Called only from `completeGift`'s already-active branch, where the session id differs
 * from the one recorded on the row (a webhook replay carries the same id and stays a no-op).
 *
 * Every failure is logged and none is thrown: the webhook must answer 200 for the gift that was
 * already recorded, and a refund that could not run is named in the owner mail instead.
 */
async function refundDuplicateCharge(
  sub: { id: string; account_id: string | null; livemode: boolean },
  sessionId: string,
  mode: StripeMode,
) {
  try {
    const stripe = stripeFor(mode);
    const session = await stripe.checkout.sessions.retrieve(
      sessionId, { expand: ['payment_intent'] }, { stripeAccount: sub.account_id ?? undefined });
    const intent = session.payment_intent as Stripe.PaymentIntent | null;
    if (session.payment_status !== 'paid' || !intent?.id) return;
    const amount = intent.amount_received ?? session.amount_total ?? 0;

    let refunded = false;
    try {
      await refund({ mode, paymentIntentId: intent.id, idempotencyKey: `gift-duplicate-${sessionId}` });
      refunded = true;
    } catch (e) {
      safeError('gift:duplicate-refund', e);
    }
    await appendEvent(db(), {
      subjectKind: 'subscription', subjectId: sub.id, type: 'gift.duplicate_charge',
      actorKind: 'system',
      payload: { session: sessionId, payment_intent: intent.id, amount_cents: amount, refunded },
    }).catch((e) => safeError('gift:duplicate-event', e));
    await tellOwner(sub.id, 'owner_payment',
      (name) => `Duplicate gift payment ${refunded ? 'refunded' : 'needs a refund'}: ${name}`,
      `A second Checkout for the same gift was paid (${formatCents(amount)}). ${refunded
        ? 'It was refunded in full, AMTECH’s fee included.'
        : 'The automatic refund failed — refund it by hand in Stripe.'} The gift itself is unchanged.`)
      .catch((e) => safeError('gift:duplicate-owner-mail', e));
  } catch (e) {
    safeError('gift:duplicate-check', e);
  }
}

/**
 * The two emails, after the commit and never able to fail the caller: the money is recorded by
 * now, and a webhook answered 500 here would retry into a no-op anyway. The daily run's outbox
 * reconciliation is what surfaces a miss.
 *
 * The recipient is NOT emailed in v1 — the giver may not have told them, and an unexpected mail
 * from a company they never contacted reads like spam. The giver gets a printable note instead.
 */
async function sendGiftMail(p: {
  bookingId: string;
  sub: GiftSubRow;
  gift: GiftAnswers;
  startsOn: string;
  recipient: string;
  packageLabel: string;
  paidCents: number;
}) {
  const { bookingId, sub, gift, startsOn, recipient, packageLabel, paidCents } = p;
  const startLabel = niceDate(startsOn);
  const phone = String(await setting('business.phone', '(805) 869-8070'));
  const site = process.env.PUBLIC_SITE_URL ?? 'https://scoopdogg.net';
  const address = [gift.recipient_address ?? sub.address, gift.recipient_city ?? sub.city, gift.recipient_zip ?? sub.postal_code]
    .filter(Boolean).join(', ');
  const paidLabel = formatCents(paidCents, { forceDecimals: paidCents % 100 !== 0 });
  const giver = String(gift.giver_name ?? '');
  const giverEmail = String(gift.giver_email ?? '');
  const message = String(gift.message ?? '').trim();

  await sendEmail({
    purpose: 'gift_owner',
    about: { subscription_id: bookingId, customer_id: sub.customer_id },
    recipients: { settingKey: 'notify.lead_recipients' },
    ccSettingKey: 'notify.lead_cc',
    fromName: 'Scoop Dogg',
    subject: `Gift sold: ${recipient} — ${packageLabel}`,
    html: shell('A gift was paid.', `
      <p style="font-size:16px;line-height:1.6">${esc(giver || 'Someone')} bought a month of scooping for <strong>${esc(recipient)}</strong>.</p>
      <table style="width:100%;border-collapse:collapse;background:#F3F7F4;border-radius:12px;margin:20px 0">
        <tr><td style="padding:10px 16px;color:#5B6660">Recipient</td><td style="padding:10px 16px;font-weight:600">${esc(recipient)}</td></tr>
        <tr><td style="padding:10px 16px;color:#5B6660">Address</td><td style="padding:10px 16px">${esc(address)}</td></tr>
        <tr><td style="padding:10px 16px;color:#5B6660">Package</td><td style="padding:10px 16px">${esc(packageLabel)}</td></tr>
        <tr><td style="padding:10px 16px;color:#5B6660">Paid</td><td style="padding:10px 16px">${paidLabel} for four weekly visits</td></tr>
        <tr><td style="padding:10px 16px;color:#5B6660">First visit</td><td style="padding:10px 16px;font-weight:600">${startLabel}</td></tr>
        <tr><td style="padding:10px 16px;color:#5B6660">Giver</td><td style="padding:10px 16px">${esc(giver)} &lt;${esc(giverEmail)}&gt;</td></tr>
      </table>
      ${message ? `<p style="font-size:16px;line-height:1.6"><strong>Their note:</strong> ${esc(message)}</p>` : ''}
      <p style="font-size:16px;line-height:1.6">The recipient was not emailed. The giver has a printable note to give them.</p>
      <p><a href="${site}/admin/customers" style="display:inline-block;background:#F4A024;color:#0F2A1F;font-weight:600;padding:12px 20px;border-radius:10px;text-decoration:none">Open customers</a></p>`),
  }).catch((e) => safeError('gift:owner-mail', e));

  const noteHtml = `<div style="border:1px dashed #B9C6BC;border-radius:12px;padding:24px;margin:24px 0;background:#FFFDF7">
    <p style="font-family:Georgia,serif;font-size:22px;color:#0F2A1F;margin:0 0 10px">For ${esc(recipient)}</p>
    ${message ? `<p style="font-size:16px;line-height:1.6;margin:0 0 18px">“${esc(message)}”</p>` : ''}
    <p style="font-family:Georgia,serif;font-size:18px;color:#143728;margin:0 0 10px">A month of weekly poop scooping from Scoop Dogg</p>
    <p style="font-size:15px;line-height:1.6;margin:0 0 4px">First visit: <strong>${startLabel}</strong></p>
    <p style="font-size:15px;line-height:1.6;margin:0">Questions or a change? Call <strong>${esc(phone)}</strong>.</p>
  </div>`;

  await sendEmail({
    purpose: 'gift_receipt',
    about: { subscription_id: bookingId, customer_id: sub.customer_id },
    recipients: { explicit: [giverEmail] },
    fromName: 'Scoop Dogg',
    subject: `Your gift is booked — ${recipient}, first visit ${startLabel}`,
    html: shell('Your gift is booked.', `
      <p style="font-size:16px;line-height:1.6">Thank you. We have <strong>${esc(recipient)}</strong> on the route for four weekly visits, starting <strong>${startLabel}</strong>.</p>
      <table style="width:100%;border-collapse:collapse;background:#F3F7F4;border-radius:12px;margin:20px 0">
        <tr><td style="padding:10px 16px;color:#5B6660">Gift</td><td style="padding:10px 16px;font-weight:600">${esc(packageLabel)}, four weekly visits</td></tr>
        <tr><td style="padding:10px 16px;color:#5B6660">Paid</td><td style="padding:10px 16px">${paidLabel} on ${niceDate(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date()))}</td></tr>
        <tr><td style="padding:10px 16px;color:#5B6660">Address</td><td style="padding:10px 16px">${esc(address)}</td></tr>
        <tr><td style="padding:10px 16px;color:#5B6660">First visit</td><td style="padding:10px 16px">${startLabel}</td></tr>
      </table>
      <h2 style="font-family:Georgia,serif;font-weight:400;font-size:22px;color:#0F2A1F;margin:28px 0 8px">The note to give them</h2>
      <p style="font-size:15px;line-height:1.6;color:#5B6660">Print this, or copy it into a card. It is all they need.</p>
      ${noteHtml}
      <p style="font-size:14px;line-height:1.6;color:#5B6660">We have not emailed ${esc(recipient)}: you may not have told them yet. If they would rather pick a different week, reply to this email or call ${esc(phone)}.</p>`),
  }).catch((e) => safeError('gift:receipt-mail', e));
}
