/**
 * A gift: one month of weekly scooping, bought by one person for another.
 *
 * THE SHAPE IS A SUBSCRIPTION ROW ON PURPOSE. A gift is four weekly visits at the package's
 * published `monthly_price_cents`, so it has the same schedule, the same price snapshot and the
 * same completion path as a plan somebody bought for themselves. It is `state='draft'` until
 * Stripe says the money arrived; server/lib/gift-complete.ts moves it to active and generates
 * the visits. No new table, and no second definition of what a month of scooping is.
 *
 * THE RECIPIENT IS A CUSTOMER SHELL. The giver does not know the recipient's phone number, and
 * `customers.phone` is NOT NULL with a live unique index. A synthetic `gift:<uuid>` is the only
 * honest value: it is unique, it cannot collide with a real number, and it is obvious to anyone
 * reading the row that this customer has not given us a phone. The giver's name and email go in
 * `notes`, where the crew and Josue will look. `email` is NULL because we have no mailbox for the
 * recipient and inventing one would be a fact nobody established (the same reason num_dogs is
 * NULL on the property).
 *
 * ONE STRIPE CALL. `chargeOnce()` in server/lib/money.ts is the only door, and this file only
 * decides what is being sold. The amount is the package row's `monthly_price_cents`, never a
 * number typed here and never a browser-supplied total.
 */
import { randomUUID } from 'node:crypto';
import { db } from './db.js';
import { appendEvent } from './events.js';
import { loadCatalog } from './catalog-db.js';
import { resolveZip } from './funnel.js';
import { resolve, type StripeMode } from './stripe.js';
import { chargeOnce } from './money.js';
import { stripeCustomer } from './booking.js';
import { giftLabel, GIFT_PACKAGE_SERVICE, type GiftInput } from '../../src/shared/gift.js';

export type GiftResult =
  | { ok: true; url: string; bookingId: string }
  | { ok: false; error: string; field?: string; status?: number };

export type GiftOptions = {
  base: string;
  mode: StripeMode;
  /** From src/shared/attribution.ts. Stored on the row and copied onto the Checkout metadata. */
  attribution: Record<string, string>;
};

type GiftPackage = { id: string; slug: string; short_label: string; monthly_price_cents: number };

const addDays = (iso: string, days: number) =>
  new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * Create the gift, or hand back the Checkout it already created.
 *
 * IDEMPOTENCY IS CHECKED BEFORE ANYTHING ELSE, including the package lookup. A double-click, a
 * retry after a dropped response, or a page refreshed mid-redirect must find the same
 * `subscriptions` row and the same open Stripe session — even if the package was retired or the
 * ZIP stopped being served in the minute between the two requests. The lookup is limited to 23
 * hours because Stripe's Checkout URL expires within a day; after that a fresh session is the
 * honest answer.
 */
export async function createGift(input: GiftInput, opts: GiftOptions): Promise<GiftResult> {
  const { rows: prior } = await db().query(
    `select id, state, customer_id, package_id, package_version, price_tier_label,
            monthly_price_cents, stripe_customer_id, booking_answers
       from subscriptions
      where booking_answers->>'idempotency_key' = $1
        and booking_answers->'gift' is not null
        and created_at > now() - interval '23 hours'
      order by created_at desc limit 1`, [input.idempotency_key]);
  const existing = prior[0];

  if (existing) {
    const answers = existing.booking_answers ?? {};
    const thanks = (sessionId?: string | null) =>
      `${opts.base}/gift/thanks?gift=${existing.id}${sessionId ? `&session_id=${sessionId}` : ''}`;
    if (answers.checkout_session) {
      const { stripe, account } = await resolve(opts.mode);
      const session = await stripe.checkout.sessions
        .retrieve(String(answers.checkout_session), {}, { stripeAccount: account })
        .catch(() => null);
      if (session?.status === 'open' && session.url) {
        return { ok: true, url: session.url, bookingId: existing.id };
      }
      /**
       * A PAID GIFT MUST NEVER BECOME A SECOND CHECKOUT. A double-submit whose first request
       * already took the money finds this row with a complete session; creating another one
       * would put a second charge in front of the same giver. The return page is the answer,
       * and it is the same page the first tab was sent to.
       */
      if (session?.status === 'complete') {
        return { ok: true, url: thanks(session.id), bookingId: existing.id };
      }
    }
    // The webhook may already have moved the row without the session lookup above succeeding.
    if (existing.state !== 'draft') {
      return { ok: true, url: thanks(String(answers.checkout_session ?? '') || null), bookingId: existing.id };
    }
    /**
     * The Checkout expired and the row is still a draft. Charge the FROZEN row, not today's
     * catalog: the package and the price were agreed together, and a published price that moved
     * since then must not change what this giver is charged. The answers also carry the recipient
     * ZIP that was already proved served.
     */
    const gift = answers.gift ?? {};
    const frozen: GiftPackage = {
      id: String(existing.package_id ?? input.package_id),
      slug: String(gift.package_slug ?? ''),
      short_label: String(gift.package_label ?? existing.price_tier_label ?? ''),
      monthly_price_cents: Number(existing.monthly_price_cents ?? 0),
    };
    return startCheckout({
      ...opts,
      input,
      pkg: frozen,
      zip: String(gift.recipient_zip ?? input.postal_code),
      bookingId: existing.id,
      customerId: existing.customer_id,
      amountCents: frozen.monthly_price_cents,
      stripeCustomerId: existing.stripe_customer_id ?? null,
      attempt: Number(answers.checkout_attempts ?? 0) + 1,
    });
  }

  const catalog = await loadCatalog();
  const pkg = catalog.packages.find((p) => p.id === input.package_id);
  if (!pkg || pkg.service_slug !== GIFT_PACKAGE_SERVICE || pkg.monthly_price_cents <= 0) {
    return { ok: false, error: 'That package is not available as a gift. Please choose again.', field: 'package_id', status: 400 };
  }

  const zip = await resolveZip(input.postal_code);
  if (!zip.known || !zip.served) {
    return {
      ok: false,
      error: zip.known
        ? `We're not on a route in ${zip.postal_code} yet, so we can't deliver a gift there.`
        : `We don't recognise ${zip.postal_code}. Please check the ZIP code.`,
      field: 'postal_code',
      status: 422,
    };
  }

  /**
   * The row goes in BEFORE Stripe is called, in one transaction, so a payment that succeeds while
   * the tab is closing still has something to land on (the webhook and the return page both
   * complete it, idempotently). A Stripe failure after this commit leaves a draft the next retry
   * with the same key can finish, not an orphan customer with no gift.
   */
  const client = await db().connect();
  let bookingId: string, customerId: string;
  try {
    await client.query('begin');
    const { rows: customer } = await client.query(
      `insert into customers (name, phone, email, preferred_payment, notes)
       values ($1, $2, null, 'card', $3) returning id`,
      [
        input.recipient_name,
        // Synthetic and unique: the schema's phone is NOT NULL UNIQUE and a giver does not know
        // the recipient's number. The prefix makes it unmistakable in the admin.
        `gift:${randomUUID()}`,
        `Gift from ${input.giver_name} (${input.giver_email})`,
      ]);
    customerId = customer[0].id;

    const { rows: property } = await client.query(
      // num_dogs is NULL: the giver told us a package ("2 dogs") but not a dog count, and a 1
      // written to satisfy a constraint would be a fact nobody established (migration 019).
      `insert into properties (customer_id, address, city, postal_code, num_dogs)
       values ($1, $2, $3, $4, null) returning id`,
      [customerId, input.address, input.city, zip.postal_code]);

    const answers = {
      idempotency_key: input.idempotency_key,
      attribution: opts.attribution,
      gift: {
        giver_name: input.giver_name,
        giver_email: input.giver_email,
        recipient_name: input.recipient_name,
        recipient_address: input.address,
        recipient_city: input.city,
        recipient_zip: zip.postal_code,
        message: input.message,
        start_week: input.start_week,
        package_slug: pkg.slug,
        package_label: pkg.short_label,
        monthly_cents: pkg.monthly_price_cents,
        // Four weekly visits end on start + 21 days; the follow-up lands a week after the last
        // visit, when the recipient has had the whole month and may want to keep it going.
        follow_up_on: addDays(input.start_week, 28),
      },
    };

    const { rows: sub } = await client.query(
      `insert into subscriptions (customer_id, property_id, service_slug, state, price_cents, price_tier_label,
                                  priced_at, frequency, service_weekday, starts_on, package_id, package_version,
                                  monthly_price_cents, livemode, area_slug, extras, booking_answers, source, payment_state)
       values ($1,$2,$3,'draft',$4,$5,now(),'weekly',1,$6,$7,$8,$9,$10,$11,'[]'::jsonb,$12::jsonb,'online','none')
       returning id`,
      [customerId, property[0].id, GIFT_PACKAGE_SERVICE, pkg.monthly_price_cents, pkg.short_label,
       input.start_week, pkg.id, pkg.version, pkg.monthly_price_cents, opts.mode === 'live', zip.area_slug,
       JSON.stringify(answers)]);
    bookingId = sub[0].id;

    await appendEvent(client, {
      subjectKind: 'subscription', subjectId: bookingId, type: 'gift.created', to: 'draft',
      actorKind: 'customer', actorId: customerId,
      payload: {
        package: pkg.slug, service: GIFT_PACKAGE_SERVICE, monthly_cents: pkg.monthly_price_cents,
        starts_on: input.start_week, recipient_zip: zip.postal_code, giver_email: input.giver_email,
      },
    });
    await client.query('commit');
  } catch (e) {
    await client.query('rollback').catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  return startCheckout({
    ...opts,
    input,
    pkg: { id: pkg.id, slug: pkg.slug, short_label: pkg.short_label, monthly_price_cents: pkg.monthly_price_cents },
    zip: zip.postal_code,
    bookingId,
    customerId,
    amountCents: pkg.monthly_price_cents,
    stripeCustomerId: null,
    attempt: 1,
  });
}

type CheckoutArgs = GiftOptions & {
  input: GiftInput;
  pkg: GiftPackage;
  zip: string;
  bookingId: string;
  customerId: string;
  amountCents: number;
  stripeCustomerId: string | null;
  attempt: number;
};

async function startCheckout(a: CheckoutArgs): Promise<GiftResult> {
  const { stripe, account } = await resolve(a.mode);
  const stripeCustomerId = a.stripeCustomerId ?? await stripeCustomer(stripe, account, a.mode, a.customerId, {
    name: a.input.recipient_name,
    // Undefined on purpose: the local row's `gift:<uuid>` phone is not a phone number and the
    // recipient has no email we know of. Stripe gets a name and an address, nothing invented.
    email: undefined,
    phone: undefined,
    address: a.input.address,
    postal_code: a.zip,
  } as never);

  /**
   * `gift-<key>` on the first attempt, exactly as the contract says. A retry after the first
   * Checkout expired needs a NEW Stripe idempotency key, because Stripe replays the old response
   * for 24 hours and that response has no URL. The attempt counter lives on the row, so a
   * retried POST creates one replacement session rather than a fresh one every click.
   */
  const idempotencyKey = a.attempt <= 1
    ? `gift-${a.input.idempotency_key}`
    : `gift-${a.input.idempotency_key}-${a.attempt}`;

  const session = await chargeOnce({
    mode: a.mode,
    customerId: stripeCustomerId,
    amountCents: a.amountCents,
    lineItems: [{
      quantity: 1,
      price_data: {
        currency: 'usd',
        unit_amount: a.amountCents,
        product_data: { name: giftLabel(a.pkg) },
      },
    }],
    metadata: {
      gift: '1',
      booking_id: a.bookingId,
      package_slug: a.pkg.slug,
      recipient_name: a.input.recipient_name,
      recipient_zip: a.zip,
      ...a.attribution,
    },
    submitMessage: 'The note goes to the giver; the recipient gets the yard.',
    successUrl: `${a.base}/gift/thanks?session_id={CHECKOUT_SESSION_ID}&gift=${a.bookingId}`,
    cancelUrl: `${a.base}/gift?canceled=1`,
    idempotencyKey,
  });
  if (!session.url) throw new Error('gift_checkout_without_url');

  await db().query(
    `update subscriptions
        set stripe_customer_id = $2, account_id = $3, payment_state = 'pending',
            booking_answers = booking_answers || jsonb_build_object(
              'checkout_session', $4::text, 'checkout_url', $5::text, 'checkout_attempts', $6::int),
            updated_at = now()
      where id = $1`,
    [a.bookingId, stripeCustomerId, account, session.id, session.url, a.attempt]);

  return { ok: true, url: session.url, bookingId: a.bookingId };
}
