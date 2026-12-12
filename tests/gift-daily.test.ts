// node --test tests/
//
// The gift's daily run and its money path, checked with fakes: no database, no Stripe client, no
// network. Each function under test takes its dependencies (a query, a Stripe client, an event
// writer) as parameters, which is why they live in their own modules — daily.ts and
// gift-complete.ts import with `.js` specifiers that Node's type-stripper cannot resolve.
//
// WHAT EACH TEST CANNOT SEE, stated once: the SQL a fake query answers is not executed, so
// indexes, constraints and the real transaction are the gates' job. `completeGift`'s own
// transaction (row active, four visits, invoice, payment) is covered end to end by
// gates/gift-e2e.mjs; here its stub mirrors that contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type Stripe from 'stripe';
import type { EventInput } from '../server/lib/events.ts';
import { closeFinishedGifts, recoverGiftCheckouts } from '../server/lib/gift-sweeps.ts';
import { giftRowUnderLock, type GiftPriorRow } from '../server/lib/gift-key.ts';
import { refundDuplicateCharge } from '../server/lib/gift-duplicate.ts';
import { giftFollowUpMailHtml } from '../server/lib/gift-followup.ts';
import { giftPaidSession } from '../src/shared/gift.ts';

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

// ---------------------------------------------------------------- recoverGiftCheckouts

type Draft = {
  id: string;
  state: 'draft' | 'active' | 'cancelled';
  account_id: string | null;
  livemode: boolean;
  created_at: Date;
  session: string | null;
  visits: string[];
};

function recoveryDb(drafts: Draft[]) {
  const updates: string[] = [];
  const q = {
    async query(text: string, values?: unknown[]) {
      if (text.trimStart().startsWith('update subscriptions')) {
        const row = drafts.find((r) => r.id === values?.[0] && r.state === 'draft');
        if (!row) return { rows: [], rowCount: 0 };
        row.state = 'cancelled';
        updates.push(row.id);
        return { rows: [], rowCount: 1 };
      }
      // The fake returns the columns the SELECT names. `account_id` is absent unless the SQL
      // selects it, so dropping `s.account_id` fails the stripeAccount assertion below.
      const wantsAccount = /s\.account_id/.test(text);
      return {
        rows: drafts.map((r) => ({
          id: r.id,
          livemode: r.livemode,
          ...(wantsAccount ? { account_id: r.account_id } : {}),
          session: r.session,
          created_at: r.created_at,
        })),
      };
    },
  };
  return { q, updates };
}

type StripeCall = { op: 'retrieve' | 'expire'; id: string; account?: string };

/**
 * A two-method double that models the one Stripe behaviour R2-1 turned on: a session created on
 * the connected account is visible ONLY with that account's header, and a platform-scoped call
 * gets 404 `resource_missing` — exactly what made every draft look abandoned.
 */
const ACCOUNT = 'acct_mock';

function fakeStripe(sessions: Record<string, { status: string; payment_status?: string }>, fail: Record<string, Error> = {}) {
  const calls: StripeCall[] = [];
  const missingSession = () =>
    Object.assign(new Error('No such checkout.session'), { code: 'resource_missing', statusCode: 404 });
  const client = {
    checkout: {
      sessions: {
        async retrieve(id: string, _params: unknown, opts: { stripeAccount?: string }) {
          calls.push({ op: 'retrieve', id, account: opts?.stripeAccount });
          const err = fail[id];
          if (err) throw err;
          const s = opts?.stripeAccount === ACCOUNT ? sessions[id] : undefined;
          if (!s) throw missingSession();
          return { id, ...s };
        },
        async expire(id: string, _params: unknown, opts: { stripeAccount?: string }) {
          calls.push({ op: 'expire', id, account: opts?.stripeAccount });
          const s = opts?.stripeAccount === ACCOUNT ? sessions[id] : undefined;
          if (!s) throw missingSession();
          s.status = 'expired';
          return { id, ...s };
        },
      },
    },
  } as unknown as Stripe; // a two-method double for the two calls the sweep makes
  return { client, calls };
}

test('gift recovery: a paid draft completes, an open one stays, an old one is expired, a missing one cancels, an outage touches nothing', async () => {
  const drafts: Draft[] = [
    // (i) a draft created seconds ago, its Checkout still open: mid-checkout, not abandoned.
    { id: 'fresh', state: 'draft', account_id: 'acct_mock', livemode: false, created_at: ago(0), session: 'cs_fresh', visits: [] },
    // (ii) PAID, webhook never arrived: the exact money-with-no-record hole R2-1 opened.
    { id: 'paid', state: 'draft', account_id: 'acct_mock', livemode: false, created_at: ago(0.1), session: 'cs_paid', visits: [] },
    // (iii) four days old, session still open: expire it, then cancel.
    { id: 'old-open', state: 'draft', account_id: 'acct_mock', livemode: false, created_at: ago(4), session: 'cs_old', visits: [] },
    // (iv) four days old, session gone from Stripe: nothing can be paid, cancel.
    { id: 'missing', state: 'draft', account_id: 'acct_mock', livemode: false, created_at: ago(4), session: 'cs_missing', visits: [] },
    // (v) four days old, Stripe answers 500: an outage is not a cancellation.
    { id: 'outage', state: 'draft', account_id: 'acct_mock', livemode: false, created_at: ago(4), session: 'cs_outage', visits: [] },
  ];
  const { q, updates } = recoveryDb(drafts);
  const { client, calls } = fakeStripe(
    {
      cs_fresh: { status: 'open' },
      cs_paid: { status: 'complete', payment_status: 'paid' },
      cs_old: { status: 'open' },
    },
    { cs_outage: Object.assign(new Error('Stripe is down'), { statusCode: 500 }) },
  );
  const completed: { id: string; session: string; mode: string }[] = [];
  const logged: string[] = [];
  const result = await recoverGiftCheckouts(q, {
    stripeFor: () => client,
    async completeGift(id, session, mode) {
      completed.push({ id, session, mode });
      // completeGift's contract: the row goes active and four paid visits go on the route.
      const row = drafts.find((r) => r.id === id)!;
      row.state = 'active';
      row.visits = ['w1', 'w2', 'w3', 'w4'];
    },
    logError: (where) => logged.push(where),
  });

  assert.deepEqual(result, { completed: 1, cancelled: 2 });
  assert.deepEqual(completed, [{ id: 'paid', session: 'cs_paid', mode: 'test' }]);
  assert.equal(drafts.find((r) => r.id === 'paid')!.state, 'active');
  assert.equal(drafts.find((r) => r.id === 'paid')!.visits.length, 4);
  assert.equal(drafts.find((r) => r.id === 'fresh')!.state, 'draft');
  assert.equal(drafts.find((r) => r.id === 'outage')!.state, 'draft');
  assert.deepEqual(updates, ['old-open', 'missing']);
  assert.deepEqual(logged, ['daily:gift-recovery-retrieve']);

  // Every Stripe call carried the connected account. Without it Stripe hides a paid session.
  assert.ok(calls.length >= 4);
  assert.ok(calls.every((c) => c.account === 'acct_mock'), JSON.stringify(calls));
  assert.deepEqual(calls.filter((c) => c.op === 'expire').map((c) => c.id), ['cs_old']);
});

test('gift recovery: a fresh draft whose session was never written is left alone until the grace is over', async () => {
  const drafts: Draft[] = [
    { id: 'no-session', state: 'draft', account_id: 'acct_mock', livemode: false, created_at: ago(0), session: null, visits: [] },
  ];
  const { q, updates } = recoveryDb(drafts);
  const { client } = fakeStripe({});
  const result = await recoverGiftCheckouts(q, {
    stripeFor: () => client,
    completeGift: async () => assert.fail('nothing was paid'),
    logError: () => assert.fail('no Stripe call should be made'),
  });
  assert.deepEqual(result, { completed: 0, cancelled: 0 });
  assert.deepEqual(updates, []);
  assert.equal(drafts[0].state, 'draft');
});

// ---------------------------------------------------------------- closeFinishedGifts

function closeDb(rows: { id: string; visits: number; open: number; state: string }[]) {
  const events: EventInput[] = [];
  const updates: string[] = [];
  const q = {
    async query(text: string, values?: unknown[]) {
      if (text.trimStart().startsWith('update subscriptions')) {
        const row = rows.find((r) => r.id === values?.[0]);
        if (!row || row.state !== 'active') return { rows: [], rowCount: 0 };
        row.state = 'completed';
        updates.push(row.id);
        return { rows: [], rowCount: 1 };
      }
      return { rows: rows.map(({ id, visits, open }) => ({ id, visits, open })) };
    },
  };
  return { q, events, updates, appendEvent: async (e: EventInput) => { events.push(e); } };
}

test('gift close: four done visits close the row; one still scheduled, assigned or en route does not', async () => {
  const rows = [
    { id: 'done', visits: 4, open: 0, state: 'active' },
    { id: 'scheduled', visits: 4, open: 1, state: 'active' },
    { id: 'assigned', visits: 4, open: 1, state: 'active' },
    { id: 'en-route', visits: 4, open: 1, state: 'active' },
    { id: 'no-visits', visits: 0, open: 0, state: 'active' },
  ];
  const { q, events, updates, appendEvent } = closeDb(rows);
  const result = await closeFinishedGifts(q, { appendEvent });

  assert.deepEqual(result, { closed: 1 });
  assert.deepEqual(updates, ['done']);
  assert.equal(rows[0].state, 'completed');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'subscription.completed');
  assert.deepEqual(events[0].payload, { by: 'daily', gift: true });
  assert.equal(rows[4].state, 'active');
});

test('gift close: a second run matches nothing (idempotent)', async () => {
  const rows = [{ id: 'done', visits: 4, open: 0, state: 'active' }];
  const { q, appendEvent } = closeDb(rows);
  await closeFinishedGifts(q, { appendEvent });
  const second = await closeFinishedGifts(q, { appendEvent });
  assert.deepEqual(second, { closed: 0 });
});

// ---------------------------------------------------------------- the advisory lock

test('gift create: the key lock is taken BEFORE the re-read, so a row committed by the parallel request is found', async () => {
  const prior = {
    id: 'gift-1', state: 'draft', customer_id: 'c1', package_id: 'p1', price_tier_label: '1 dog',
    monthly_price_cents: 8000, stripe_customer_id: null, created_at: ago(0),
    booking_answers: { checkout_session: 'cs_1' },
  } satisfies GiftPriorRow;
  const calls: string[] = [];
  let locked = false;
  const q = {
    async query(text: string) {
      calls.push(text.trim().split(/\s+/).slice(0, 3).join(' '));
      if (/pg_advisory_xact_lock/.test(text)) {
        // Only once the key is locked may the winner's committed row be visible to this request.
        locked = true;
        return { rows: [] };
      }
      return { rows: locked ? [prior] : [] };
    },
  };
  const row = await giftRowUnderLock(q, 'key-1');
  assert.equal(row?.id, 'gift-1');
  assert.equal(row?.booking_answers?.checkout_session, 'cs_1');
  assert.equal(calls[0], 'select pg_advisory_xact_lock(hashtext($1)::bigint)');
  assert.equal(calls.length, 2);
});

test('gift create: no row for the key is no row, and the lock is still taken first', async () => {
  const calls: string[] = [];
  const q = {
    async query(text: string) {
      calls.push(/pg_advisory_xact_lock/.test(text) ? 'lock' : 'read');
      return { rows: [] };
    },
  };
  assert.equal(await giftRowUnderLock(q, 'key-2'), undefined);
  assert.deepEqual(calls, ['lock', 'read']);
});

// ---------------------------------------------------------------- duplicate paid session

type DuplicateDeps = Parameters<typeof refundDuplicateCharge>[3];

function duplicateHarness(session: { status: string; payment_status: string; payment_intent: unknown }, opts: { refundFails?: boolean; retrieveFails?: boolean } = {}) {
  const refunds: { paymentIntentId: string; idempotencyKey: string; mode: string }[] = [];
  const events: EventInput[] = [];
  const mails: { subject: string; sentence: string }[] = [];
  const logged: string[] = [];
  const calls: (string | undefined)[] = [];
  const stripe = {
    checkout: { sessions: { async retrieve(_id: string, _p: unknown, o: { stripeAccount?: string }) {
      calls.push(o?.stripeAccount);
      if (opts.retrieveFails) throw Object.assign(new Error('Stripe is down'), { statusCode: 500 });
      return { id: 'cs_2', ...session };
    } } },
  } as unknown as Stripe;
  const deps: DuplicateDeps = {
    stripeFor: () => stripe,
    refund: async (p) => {
      if (opts.refundFails) throw new Error('card_declined');
      refunds.push({ paymentIntentId: p.paymentIntentId, idempotencyKey: p.idempotencyKey, mode: p.mode });
      return {};
    },
    appendEvent: async (e) => { events.push(e); },
    tellOwner: async (_id, _purpose, subject, sentence) => {
      mails.push({ subject: subject('Sam', 'gift'), sentence });
      return {};
    },
    formatCents: (c) => `$${c / 100}`,
    logError: (where) => { logged.push(where); },
  };
  return { deps, refunds, events, mails, logged, calls };
}

test('a duplicate paid session is refunded on the connected account, recorded and mailed', async () => {
  const h = duplicateHarness({
    status: 'complete', payment_status: 'paid',
    payment_intent: { id: 'pi_2', amount_received: 8000, application_fee_amount: 640 },
  });
  await refundDuplicateCharge({ id: 'gift-1', account_id: 'acct_mock', livemode: false }, 'cs_2', 'test', h.deps);

  assert.deepEqual(h.refunds, [{ paymentIntentId: 'pi_2', idempotencyKey: 'gift-duplicate-cs_2', mode: 'test' }]);
  assert.equal(h.calls[0], 'acct_mock');
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].type, 'gift.duplicate_charge');
  assert.deepEqual(h.events[0].payload, { session: 'cs_2', payment_intent: 'pi_2', amount_cents: 8000, refunded: true });
  assert.equal(h.mails.length, 1);
  assert.match(h.mails[0].subject, /^Duplicate gift payment refunded: Sam$/);
  assert.match(h.mails[0].sentence, /\$80/);
  assert.deepEqual(h.logged, []);
});

test('a duplicate whose refund fails is recorded and mailed as needing a hand refund, and never throws', async () => {
  const h = duplicateHarness(
    { status: 'complete', payment_status: 'paid', payment_intent: { id: 'pi_2', amount_received: 8000 } },
    { refundFails: true },
  );
  await refundDuplicateCharge({ id: 'gift-1', account_id: 'acct_mock', livemode: false }, 'cs_2', 'test', h.deps);

  assert.deepEqual(h.refunds, []);
  assert.equal(h.events[0].payload?.refunded, false);
  assert.match(h.mails[0].subject, /needs a refund: Sam$/);
  assert.match(h.mails[0].sentence, /by hand in Stripe/);
  assert.deepEqual(h.logged, ['gift:duplicate-refund']);
});

test('an unpaid second session is not a duplicate charge: no refund, no event, no mail', async () => {
  const h = duplicateHarness({ status: 'open', payment_status: 'unpaid', payment_intent: null });
  await refundDuplicateCharge({ id: 'gift-1', account_id: 'acct_mock', livemode: false }, 'cs_2', 'test', h.deps);
  assert.deepEqual(h.refunds, []);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.mails, []);
});

test('a Stripe outage while checking the duplicate is logged, not thrown', async () => {
  const h = duplicateHarness(
    { status: 'complete', payment_status: 'paid', payment_intent: { id: 'pi_2' } },
    { retrieveFails: true },
  );
  await refundDuplicateCharge({ id: 'gift-1', account_id: 'acct_mock', livemode: false }, 'cs_2', 'test', h.deps);
  assert.deepEqual(h.refunds, []);
  assert.deepEqual(h.events, []);
  assert.deepEqual(h.logged, ['gift:duplicate-check']);
});

// ---------------------------------------------------------------- the recorded paying session

test('the paying session is paid_session, and checkout_session only for rows completed before it existed', () => {
  assert.equal(giftPaidSession({ paid_session: 'cs_old', checkout_session: 'cs_new' }), 'cs_old');
  assert.equal(giftPaidSession({ checkout_session: 'cs_new' }), 'cs_new');
  assert.equal(giftPaidSession({}), '');
  assert.equal(giftPaidSession(null), '');
});

// ---------------------------------------------------------------- the follow-up link

test('the gift follow-up mail links the row\'s absolute subscribe URL once, never the base twice', () => {
  const url = 'https://scoopdogg.net/book?service=weekly-pooper-scooper-service&package=scoop-weekly-1-dog&utm_source=gift-followup';
  const html = giftFollowUpMailHtml([
    { recipient_name: 'Sam & Co', package_label: '1 dog', starts_on: '2026-12-21', subscribe_url: url },
  ]);
  const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replaceAll('&amp;', '&'));
  assert.deepEqual(hrefs, [url]);
  assert.doesNotMatch(html, /nethttps/);
  assert.match(html, /Sam &amp; Co/);
});
