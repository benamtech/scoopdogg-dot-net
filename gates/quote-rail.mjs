/**
 * A particular job can be quoted, approved and paid for — deposit and balance — with AMTECH's fee
 * on both, and California's rules on install work hold at every step.
 *
 *   node gates/quote-rail.mjs [--static] [--concurrency]
 *
 * WHAT IT RUNS. Every transition in server/lib/quotes.ts, through the shipped functions, with this
 * gate's own client inside a transaction that is always rolled back — so no lead, quote, customer
 * or payment row outlives it. The money is real Stripe test mode: a deposit Checkout paid with a
 * test card in a headless browser, then the balance charged off-session to the card that deposit
 * saved. Each fee is compared with the platform's own ApplicationFee object, a different path to
 * the same fact.
 *
 * SECTION J IS OPT-IN. Three charges at once on the real three-connection pool is the one case
 * that cannot run inside the rolled-back transaction (its whole point is three separate commits).
 * It runs only with `--concurrency` and only when `DATABASE_URL` points at this machine. Even then
 * its `events` rows stay, because events is append-only by trigger: the gate counts them and says
 * so. Without the flag, a second run leaves the row counts exactly as the first did.
 *
 * WHAT IT DOES NOT TOUCH. Mail goes to Resend's sandbox (SD_FORCE_DEMO with a resend.dev address),
 * never to the owner or a person, and the outbox rows it leaves are counted and removed. The
 * Stripe customers it creates in test mode are deleted.
 *
 * Every rule has a negative control. The deposit cap on install work is tried on both sides. The
 * licence and the written-contract facts are PAPERWORK, and since 2026-09-29 they never stop a
 * send (Ben, 2026-09-27): this gate proves an install job with none of them sends, and that the
 * builder still names what is missing. A detector that cannot go red is not a detector.
 */
import pg from 'pg';
import path from 'node:path';
import { compileServer, cleanupCompile } from './_compile.mjs';
import { payCheckout } from './_pay-checkout.mjs';
import { loadEnv } from '../scripts/_env.mjs';

loadEnv();
const STAMP = Date.now().toString().slice(-8);
process.env.SD_FORCE_DEMO = '1';
process.env.SD_DEMO_ADDRESS = `delivered+sd-quote-rail-${STAMP}@resend.dev`;
const LIVE = !process.argv.includes('--static');
// Section J commits on the real pool; it is opt-in and refused off this machine (b8-fix3 F24).
const CONCURRENCY = process.argv.includes('--concurrency');
const LOCAL_DB = (() => {
  try {
    const host = new URL(process.env.DATABASE_URL).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch { return false; }
})();

let pass = 0, fail = 0, skip = 0;
const ok = (w, d = '') => { pass++; console.log(`  PASS  ${w}${d ? ` — ${d}` : ''}`); };
const no = (w, d = '') => { fail++; console.log(`  FAIL  ${w}${d ? ` — ${d}` : ''}`); };
const check = (c, w, d = '') => (c ? ok(w, d) : no(w, d));
const skipped = (w, why) => { skip++; console.log(`  SKIP  ${w} — ${why}`); };
const refuses = async (fn, code) => {
  try { await fn(); return { refused: false, code: null }; }
  catch (e) { return { refused: e?.code === code, code: e?.code ?? e?.message }; }
};

const out = compileServer();
const p = (f) => path.resolve(out, f);
const M = await import(p('src/shared/quote-math.js'));
const K = await import(p('src/shared/quote-contract.js'));
const Q = await import(p('server/lib/quotes.js'));
const C = await import(p('server/lib/charge.js'));
const { get: getPhoto } = await import(p('server/lib/photos.js'));
const { growthBoard, whereTimeGoes } = await import(p('server/lib/growth.js'));

// ───────────────────────────────────────────────────────────── A. the arithmetic
console.log('A. the arithmetic, and California\'s numbers in it');
check(M.improvementCapCents(300_000) === 30_000, 'the cap on a $3,000 install is 10%: $300');
check(M.improvementCapCents(2_000_000) === 100_000, 'the cap on a $20,000 install is $1,000, not 10%');
{
  const inst = M.depositFor(300_000, { mode: 'percent', percent: 25 }, true);
  const svc = M.depositFor(300_000, { mode: 'percent', percent: 25 }, false);
  check(inst.cents === 30_000 && inst.capped && inst.asked === 75_000, 'a 25% deposit on install work is cut to the cap', `${inst.cents} of ${inst.asked}`);
  check(svc.cents === 75_000 && !svc.capped, 'NEGATIVE CONTROL: the same deposit on a clean-up is not capped', `${svc.cents}`);
  check(M.depositFor(300_000, { mode: 'fixed', fixedCents: 5_000 }, true).cents === 5_000, 'a deposit inside the cap is left alone');
  check(M.depositFor(10_000, { mode: 'fixed', fixedCents: 50_000 }, false).cents === 10_000, 'a deposit never exceeds the job');
}
check(!M.needsLicence(true, 99_999) && M.needsLicence(true, 100_000) && !M.needsLicence(false, 10_000_000),
  'a licence is needed from $1,000 on install work, never on service work');
check(!M.needsWrittenContract(true, 50_000) && M.needsWrittenContract(true, 50_001),
  'the written contract starts above $500');
{
  const lines = [{ id: 'a', description: 'x', amount_cents: 100_00, optional: false }, { id: 'b', description: 'y', amount_cents: 25_00, optional: true }];
  check(M.quoteTotals(lines).total === 10_000 && M.quoteTotals(lines, ['b']).total === 12_500, 'optional lines count only when chosen');
}
check(K.cancelBy('2026-11-25', 3) === '2026-12-01', 'the cancel-by date skips Thanksgiving and the weekend (errs late, never early)');

if (!process.env.DATABASE_URL) { console.log('\n  NOT MEASURED: no DATABASE_URL'); process.exit(fail ? 1 : 0); }

const c = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true } });
await c.connect();
// A connection error must reach the finally below, not crash the process past its cleanup.
c.on('error', (e) => { console.log(`  (connection error: ${e.message})`); });
await c.query(`set lock_timeout = '5s'`);
// The browser pays inside this transaction; Neon ends a transaction idle for longer than its
// default, which the first run of this gate measured. This session only, never the database's.
await c.query(`set idle_in_transaction_session_timeout = '15min'`);
const outboxBefore = (await c.query(`select count(*)::int as n from outbox`)).rows[0].n;
const stripeCustomersMade = [];
const BASE = 'https://example.com';
const BY = 'gate+quote-rail@example.invalid';
const email = (tag) => `delivered+sd-quote-${tag}-${STAMP}@resend.dev`;
const jpeg = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`gate photo ${n} ${STAMP}`), Buffer.from([0xff, 0xd9])]);
const setSetting = (k, v) => c.query(`update settings set value = $2::jsonb where key = $1`, [k, JSON.stringify(v)]);

let resolveStripe = null;
// Section J runs three charges on the real pool, which commits; the finally removes those rows.
let pool = null;
try {
  await c.query('begin');
  const phone = `805555${STAMP.slice(-4)}`;

  // ─────────────────────────────────────────────────────────── B. the request
  console.log('\nB. somebody describes a particular job');
  check((await refuses(() => Q.requestQuote(c, { name: 'A', phone: '', email: '' }), 'contact_required')).refused, 'no contact details is refused with a sentence');
  check((await refuses(() => Q.requestQuote(c, { name: 'A', phone: '123', email: 'a@b.co', description: 'x', city: 'Ventura' }), 'bad_phone')).refused, 'a phone Josue cannot text is refused');
  check((await refuses(() => Q.requestQuote(c, { name: 'A', phone: '8055550100', email: 'a@b.co', city: 'Ventura' }), 'describe_the_job')).refused, 'a request that says nothing about the job is refused');
  const req = await Q.requestQuote(c, {
    name: `Gate Customer ${STAMP}`, phone, email: email('a'), address: '1 Gate St, Ventura, CA 93001', city: 'Ventura',
    job_kinds: ['landscaping', 'haul_away', 'not-a-kind'], description: 'Tear out the old lawn, lay turf, haul the green waste.',
    timing: 'month', contact_pref: 'text', source_page: '/custom-quote',
  });
  const { rows: [lead] } = await c.query(`select * from leads where request_token = $1`, [req.token]);
  check(lead?.kind === 'custom' && lead.status === 'new' && lead.postal_code === '93001', 'the request is a custom lead with its ZIP', lead ? `${lead.kind}/${lead.status}/${lead.postal_code}` : 'none');
  check(JSON.stringify(lead?.job_kinds) === JSON.stringify(['landscaping', 'haul_away']), 'only known job kinds are kept', JSON.stringify(lead?.job_kinds));
  check(req.token.length >= 32, 'the link carries a capability token', `${req.token.length} chars`);

  const ph = await Q.addRequestPhoto(c, req.token, jpeg(1), 'image/jpeg');
  const again = await Q.addRequestPhoto(c, req.token, jpeg(1), 'image/jpeg');
  check(!ph.deduped && again.deduped && again.id === ph.id, 'the same photo twice is one photo');
  const served = await getPhoto(ph.id, c);
  check(served && served.bytes.equals(jpeg(1)), 'a request photo is served from the capability URL');
  check((await getPhoto('00000000-0000-4000-8000-000000000000', c)) === null, 'NEGATIVE CONTROL: an id that is not a photo serves nothing');
  const maxBytes = Number((await c.query(`select value from settings where key = 'quote.photo_max_bytes'`)).rows[0]?.value ?? 900000);
  check((await refuses(() => Q.addRequestPhoto(c, req.token, Buffer.alloc(maxBytes + 1, 1), 'image/jpeg'), 'too_big')).refused, 'a photo over the limit is refused');
  check((await refuses(() => Q.addRequestPhoto(c, 'x'.repeat(32), jpeg(2), 'image/jpeg'), 'not_found')).refused, 'NEGATIVE CONTROL: a made-up token uploads nothing');
  const v0 = await Q.viewQuote(c, req.token, { count: true });
  check(v0.stage === 'received' && v0.request.photos.length === 1, 'before a quote, the page says it was received and shows the photo', v0.stage);

  // ─────────────────────────────────────────────────────────── C. the owner prices it
  console.log('\nC. Josue prices it');
  const d0 = await Q.draftQuote(c, lead.id, BY);
  check(d0.state === 'draft' && d0.is_improvement === true && d0.deposit_percent === 25, 'a draft starts from the request: install work guessed, 25% deposit', `improvement=${d0.is_improvement}`);
  check((await Q.draftQuote(c, lead.id, BY)).id === d0.id, 'opening the builder twice does not make two drafts');
  check((await refuses(() => Q.saveQuote(c, d0.id, { lines: [{ description: 'x', amount_cents: -1 }] }, BY), 'bad_amount')).refused, 'a negative line is refused');
  check((await refuses(() => Q.saveQuote(c, d0.id, { lines: [{ description: '', amount_cents: 100 }] }, BY), 'line_needs_words')).refused, 'a line with no words is refused');
  await Q.saveQuote(c, d0.id, {
    title: 'Lawn to turf, with haul-away', message: 'Priced from your photos and my visit on Tuesday.',
    approx_start: 'Within two weeks of approval', approx_completion: 'Two working days after starting',
    lines: [
      { description: 'Remove existing lawn and prepare base', amount_cents: 180_000 },
      { description: 'Supply and lay artificial turf, 600 sq ft', amount_cents: 120_000 },
      { description: 'Haul away all green waste', amount_cents: 25_000, optional: true },
    ],
  }, BY);
  const own = await Q.quoteForOwner(c, d0.id);
  check(own.numbers.required === 300_000 && own.numbers.optionalAvailable === 25_000, 'the builder reads the totals from the lines', `${own.numbers.required}/${own.numbers.optionalAvailable}`);
  check(own.numbers.depositOnRequired.capped && own.numbers.depositOnRequired.cents === 30_000, 'the builder shows the deposit cut to the cap before anything is sent');

  // The install boundary, while the facts are unknown. Each side is tried.
  for (const k of ['business.license_number', 'business.legal_name', 'business.mailing_address', 'contract.cgl', 'contract.workers_comp']) await setSetting(k, null);
  check(own.contract.gaps.length > 0, 'the builder names what an install contract still needs', own.contract.gaps.join('; '));
  {
    // Insured is confirmed (trust.insured_confirmed, 2026-09-27): the builder must not ask WHETHER he is
    // insured, only who insures him — the contract names the insurer and its number.
    await c.query(`insert into settings (key, value, updated_by) values ('trust.insured_confirmed', 'true'::jsonb, 'gate')
                   on conflict (key) do update set value = 'true'::jsonb`);
    const g = (await Q.quoteForOwner(c, d0.id)).contract.gaps;
    check(!g.some((x) => /whether the business carries/.test(x)) && g.some((x) => /insurance company/.test(x)),
      'with insurance confirmed, only the insurer and its phone are asked for', g.filter((x) => /insur/.test(x)).join('; '));
    await c.query(`update settings set value = 'false'::jsonb where key = 'trust.insured_confirmed'`);
    const g2 = (await Q.quoteForOwner(c, d0.id)).contract.gaps;
    check(g2.some((x) => /whether the business carries/.test(x)), 'NEGATIVE CONTROL: unconfirmed, it asks whether he is insured');
    await c.query(`update settings set value = 'true'::jsonb where key = 'trust.insured_confirmed'`);
  }
  // PAPERWORK NEVER STOPS A SEND (Ben, 2026-09-27: Josue's licence, insurance and contract paperwork
  // "has nothing to do with our work"). Until 2026-09-29 sendQuote() refused these two jobs with
  // `licence_required` and `contract_facts_missing`. Now both send, and the builder still names what
  // the contract section is missing. Mutation: put either refusal back in quotes.ts -> red here.
  {
    const mk = async (tag, cents) => {
      const r = await Q.requestQuote(c, { name: `Gate ${tag} ${STAMP}`, phone: `80555${tag === 'big' ? '7' : '6'}${STAMP.slice(-4)}`, email: email(tag), city: 'Ventura', job_kinds: ['turf'], description: `Turf job ${tag}` });
      const l = (await c.query(`select id from leads where request_token = $1`, [r.token])).rows[0];
      const d = await Q.draftQuote(c, l.id, BY);
      await Q.saveQuote(c, d.id, { lines: [{ description: `Install turf ${tag}`, amount_cents: cents }] }, BY);
      return d;
    };
    const big = await mk('big', 150_000);
    const bigOwn = await Q.quoteForOwner(c, big.id);
    check(bigOwn.contract.licenceNeeded && bigOwn.contract.gaps.length > 0, 'a $1,500 install with no licence on record: the builder shows what the contract is missing', bigOwn.contract.gaps.length + ' gap(s)');
    const bigSent = await Q.sendQuote(c, big.id, { by: BY, base: BASE, mode: 'test' }).then((r) => r, (e) => ({ error: e?.code ?? e?.message }));
    check(!!bigSent.url, 'install work of $1,000+ with no licence number SENDS anyway', bigSent.url ? `#${bigSent.number}` : `refused: ${bigSent.error}`);
    const small = await mk('small', 80_000);
    const smallSent = await Q.sendQuote(c, small.id, { by: BY, base: BASE, mode: 'test' }).then((r) => r, (e) => ({ error: e?.code ?? e?.message }));
    check(!!smallSent.url, 'an $800 install with none of the contract facts SENDS anyway', smallSent.url ? `#${smallSent.number}` : `refused: ${smallSent.error}`);
    const bigDep = (await Q.quoteForOwner(c, big.id)).numbers.depositOnRequired;
    check(bigDep.capped, 'NEGATIVE CONTROL: the deposit cap on install work still holds on the job that sent without paperwork', `${bigDep.cents}`);
  }
  // The facts arrive (inside this transaction only).
  await setSetting('business.license_number', 'GATE-0000000');
  await setSetting('business.license_class', 'C-27');
  await setSetting('business.legal_name', 'Gate Contractor');
  await setSetting('business.mailing_address', '1 Gate Way, Ventura, CA 93001');
  await setSetting('contract.cgl', { mode: 'carries', insurer: 'Gate Mutual', phone: '800-555-0100' });
  await setSetting('contract.workers_comp', 'exempt');
  check((await Q.quoteForOwner(c, d0.id)).contract.gaps.length === 0, 'with the facts on record, nothing is missing');

  const sent = await Q.sendQuote(c, d0.id, { by: BY, base: BASE, mode: 'test' });
  const { rows: [qs] } = await c.query(`select * from quotes where id = $1`, [d0.id]);
  const { rows: [sub] } = await c.query(`select * from subscriptions where id = $1`, [qs.subscription_id]);
  check(qs.state === 'sent' && qs.valid_until && qs.customer_id, 'sending the quote makes it sent, dated and addressed to a customer');
  check(sub?.state === 'quote_ready' && sub.source === 'quote' && sub.frequency === 'one_time' && sub.price_cents === 300_000,
    'the job exists as a subscription in quote_ready — the state migration 001 declared and nothing wrote', sub ? `${sub.state}/${sub.source}/${sub.price_cents}` : 'none');
  const { rows: [lead2] } = await c.query(`select status, first_response_at from leads where id = $1`, [lead.id]);
  check(lead2.status === 'quoted' && lead2.first_response_at, 'the lead is quoted and his response time is recorded');
  check(sent.url.endsWith(`/quote/${req.token}`) && sent.sms_href?.startsWith('sms:+1'), 'the owner gets the link and a text to send from his own phone');
  check((await refuses(() => Q.saveQuote(c, d0.id, { title: 'changed' }, BY), 'not_draft')).refused, 'a sent quote is not edited under the customer');

  // ─────────────────────────────────────────────────────────── D. the customer decides
  console.log('\nD. the customer opens it and approves');
  await Q.viewQuote(c, req.token, { count: true });
  const v2 = await Q.viewQuote(c, req.token, { count: true });
  await Q.viewQuote(c, req.token, { count: false });
  const { rows: [qv] } = await c.query(`select view_count, first_viewed_at from quotes where id = $1`, [d0.id]);
  check(qv.view_count === 2 && qv.first_viewed_at, 'each open is counted; a peek is not', `${qv.view_count} views`);
  check(v2.stage === 'quote' && v2.quote.lines.length === 3 && v2.business.licence === 'GATE-0000000', 'the page shows the lines and the licence number');
  const optId = v2.quote.lines.find((l) => l.optional).id;
  const total = 325_000;
  const dep = M.depositFor(total, { mode: 'percent', percent: 25 }, true);
  const terms = M.acceptanceTerms({ businessName: 'Scoop Dogg', number: qs.number, totalCents: total, depositCents: dep.cents, isImprovement: true });
  // Terms that quote a different deposit from the one the server would charge: the browser was shown
  // a number that is not the truth, so the approval must not stand.
  const staleTerms = M.acceptanceTerms({ businessName: 'Scoop Dogg', number: qs.number, totalCents: total, depositCents: dep.cents + 100, isImprovement: true });
  check((await refuses(() => Q.acceptQuote(c, req.token, { quote_id: d0.id, name: 'Gate Customer', chosen: [optId], terms: staleTerms }, { base: BASE }), 'terms_stale')).refused,
    'approval against terms the server would not charge is refused');
  check((await c.query(`select state from quotes where id = $1`, [d0.id])).rows[0].state === 'sent', 'NEGATIVE CONTROL: the refused approval left the quote open');
  check((await refuses(() => Q.acceptQuote(c, req.token, { quote_id: d0.id, name: '', chosen: [optId], terms }, { base: BASE }), 'name_required')).refused, 'approval needs a typed name');

  if (!LIVE) {
    skipped('the deposit, the balance and the refund in Stripe test mode', '--static');
  } else {
    const acc = await Q.acceptQuote(c, req.token, { quote_id: d0.id, name: 'Gate Customer', chosen: [optId], terms, senior: false }, { base: BASE, ip: '127.0.0.1', ua: 'quote-rail gate' });
    const { rows: [qa] } = await c.query(`select * from quotes where id = $1`, [d0.id]);
    const { rows: [suba] } = await c.query(`select state from subscriptions where id = $1`, [qs.subscription_id]);
    check(qa.state === 'accepted' && qa.total_cents === total && qa.deposit_cents === 32_500, 'approval freezes the total with the chosen option and the capped deposit', `${qa.total_cents}/${qa.deposit_cents}`);
    check(suba.state === 'deposit_pending', 'the job moved quote_ready -> quote_accepted -> deposit_pending', suba.state);
    check(typeof acc.checkout_url === 'string' && acc.checkout_url.includes('checkout.stripe.com'), 'the customer is sent to a Stripe Checkout for the deposit');
    const acc2 = await Q.acceptQuote(c, req.token, { quote_id: d0.id, name: 'Gate Customer', chosen: [optId], terms }, { base: BASE });
    check(acc2.checkout_url === acc.checkout_url, 'a second tap on Approve returns the same checkout, not a second charge');

    const { resolve } = await import(p('server/lib/stripe.js'));
    resolveStripe = await resolve('test');
    const { stripe, account } = resolveStripe;
    stripeCustomersMade.push(qa.stripe_customer_id);
    const cs = await stripe.checkout.sessions.retrieve(qa.deposit_checkout, {}, { stripeAccount: account });
    check(cs.amount_total === 32_500 && cs.metadata?.quote_id === d0.id && cs.metadata?.kind === 'quote_deposit', 'the Checkout is for the deposit, and names the quote', `${cs.amount_total}`);

    // ─────────────────────────────────────────────────────── E. the deposit is paid
    console.log('\nE. the deposit is paid, with the fee');
    await payCheckout(acc.checkout_url, { name: 'Gate Customer', leaveTo: /example\.com/, screenshot: '/tmp/quote-rail-deposit.png' });
    const before = await growthBoard(c);
    const conf = await Q.confirmQuotePayment(c, cs.id, { mode: 'test', base: BASE });
    check(conf.paid && !conf.already, 'returning from Stripe records the deposit');
    const { rows: [pd] } = await c.query(
      `select p.kind, p.amount_cents, p.platform_fee_cents, p.stripe_payment_id, i.platform_fee_cents as inv_fee, il.description
         from payments p join invoices i on i.id = p.invoice_id join invoice_lines il on il.invoice_id = i.id
        where i.subscription_id = $1 and p.kind = 'deposit'`, [qs.subscription_id]);
    const pi = await stripe.paymentIntents.retrieve(pd.stripe_payment_id, {}, { stripeAccount: account });
    let afDep;
    for (let i = 0; i < 10 && !afDep; i++) {
      afDep = (await stripe.applicationFees.list({ charge: pi.latest_charge, limit: 1 })).data[0];
      if (!afDep) await new Promise((r) => setTimeout(r, 1500));
    }
    check(pd.amount_cents === 32_500 && pd.platform_fee_cents === afDep?.amount && pd.inv_fee === afDep?.amount && afDep.amount > 0,
      'the deposit row, its invoice and its line carry the fee Stripe took', `${pd.platform_fee_cents}¢ vs ApplicationFee ${afDep?.amount}¢; line "${pd.description}"`);
    check(pi.setup_future_usage === 'off_session' || !!(await c.query(`select payment_method_id from quotes where id = $1`, [d0.id])).rows[0].payment_method_id,
      'the card is kept for the balance');
    const { rows: [qp] } = await c.query(`select deposit_paid_at, payment_method_id from quotes where id = $1`, [d0.id]);
    const { rows: [subp] } = await c.query(`select state, payment_state from subscriptions where id = $1`, [qs.subscription_id]);
    check(qp.deposit_paid_at && qp.payment_method_id && subp.state === 'active', 'the job is booked: deposit paid, card on file, subscription active', subp.state);
    check((await Q.confirmQuotePayment(c, cs.id, { mode: 'test', base: BASE })).already, 'the webhook arriving second finds it done');
    const after = await growthBoard(c);
    const month = new Date().toISOString().slice(0, 7);
    const fee = (b) => (b.fees_by_month ?? []).find((m) => m.period === month)?.fee_cents ?? 0;
    check(fee(after) - fee(before) === afDep.amount, "the accountant's fee report includes the deposit", `+${fee(after) - fee(before)}¢`);

    // ─────────────────────────────────────────────────────── F. the balance
    console.log('\nF. the work is done; the balance is charged to the saved card');
    const bal = await Q.completeQuoteJob(c, d0.id, { by: BY, method: 'card', base: BASE });
    check(bal.paid && bal.balance === total - 32_500, 'one tap charges the balance', `${bal.balance}`);
    const { rows: [pb] } = await c.query(
      `select p.amount_cents, p.platform_fee_cents, p.stripe_payment_id from payments p join invoices i on i.id = p.invoice_id
        where i.subscription_id = $1 and p.kind = 'charge'`, [qs.subscription_id]);
    const pib = await stripe.paymentIntents.retrieve(pb.stripe_payment_id, {}, { stripeAccount: account });
    // Stripe's list endpoints are eventually consistent: a fee on a charge made a second ago may not
    // be listable yet. Ask until it is, briefly, rather than read "none" as "no fee".
    let afBal;
    for (let i = 0; i < 10 && !afBal; i++) {
      afBal = (await stripe.applicationFees.list({ charge: pib.latest_charge, limit: 1 })).data[0];
      if (!afBal) await new Promise((r) => setTimeout(r, 1500));
    }
    check(pb.amount_cents === 292_500 && pb.platform_fee_cents === afBal?.amount && afBal.amount > 0, 'the balance carries the fee Stripe took', `${pb.platform_fee_cents}¢ vs ${afBal?.amount}¢`);
    check((await refuses(() => Q.completeQuoteJob(c, d0.id, { by: BY, method: 'card', base: BASE }), 'already_paid')).refused, 'NEGATIVE CONTROL: the balance cannot be charged twice');
    const vp = await Q.viewQuote(c, req.token, { count: false });
    check(vp.stage === 'paid', 'the customer\'s page says it is paid', vp.stage);

    // ─────────────────────────────────────────────────────── G. a refunded deposit
    console.log('\nG. a service job: uncapped deposit, then cancelled and refunded');
    const r2 = await Q.requestQuote(c, { name: `Gate Svc ${STAMP}`, phone: `805557${STAMP.slice(-4)}`, email: email('r'), city: 'Oxnard', job_kinds: ['yard_cleanup'], description: 'Overgrown back yard' });
    const l2 = (await c.query(`select id from leads where request_token = $1`, [r2.token])).rows[0];
    const d2 = await Q.draftQuote(c, l2.id, BY);
    check(d2.is_improvement === false, 'a clean-up is not guessed to be install work');
    await Q.saveQuote(c, d2.id, { lines: [{ description: 'Clear overgrown yard', amount_cents: 60_000 }] }, BY);
    const s2 = await Q.sendQuote(c, d2.id, { by: BY, base: BASE, mode: 'test' });
    const q2 = (await c.query(`select number from quotes where id = $1`, [d2.id])).rows[0];
    const t2 = M.acceptanceTerms({ businessName: 'Scoop Dogg', number: q2.number, totalCents: 60_000, depositCents: 15_000, isImprovement: false });
    const a2 = await Q.acceptQuote(c, r2.token, { quote_id: d2.id, name: 'Gate Svc', chosen: [], terms: t2 }, { base: BASE });
    const qa2 = (await c.query(`select * from quotes where id = $1`, [d2.id])).rows[0];
    check(qa2.deposit_cents === 15_000, 'NEGATIVE CONTROL at the flow level: 25% on service work is not capped', `${qa2.deposit_cents}`);
    stripeCustomersMade.push(qa2.stripe_customer_id);
    await payCheckout(a2.checkout_url, { name: 'Gate Svc', leaveTo: /example\.com/ });
    await Q.confirmQuotePayment(c, qa2.deposit_checkout, { mode: 'test', base: BASE });
    const beforeRefund = fee(await growthBoard(c));
    const rf = await Q.refundQuoteDeposit(c, d2.id, BY);
    const { rows: [rr] } = await c.query(`select amount_cents, platform_fee_cents from payments where stripe_payment_id = $1`, [rf.refund]);
    check(rr?.amount_cents === -15_000 && rr.platform_fee_cents < 0, 'the refund is its own negative row, and so is the fee it gave back', JSON.stringify(rr));
    check(fee(await growthBoard(c)) - beforeRefund === rr.platform_fee_cents, 'the fee report nets the refund out');
    const { rows: [sub2] } = await c.query(`select s.state from subscriptions s join quotes q on q.subscription_id = s.id where q.id = $1`, [d2.id]);
    check(sub2.state === 'cancelled', 'the refunded job is cancelled');
    void s2;
  }

  // ─────────────────────────────────────────────────────────── H. the other endings
  console.log('\nH. declined, revised, expired');
  {
    const r3 = await Q.requestQuote(c, { name: `Gate Decline ${STAMP}`, phone: `805558${STAMP.slice(-4)}`, email: email('d'), city: 'Ojai', job_kinds: ['pressure_washing'], description: 'Big driveway' });
    const l3 = (await c.query(`select id from leads where request_token = $1`, [r3.token])).rows[0];
    const d3 = await Q.draftQuote(c, l3.id, BY);
    await Q.saveQuote(c, d3.id, { lines: [{ description: 'Pressure wash driveway', amount_cents: 45_000 }] }, BY);
    await Q.sendQuote(c, d3.id, { by: BY, base: BASE, mode: 'test' });
    await Q.declineQuote(c, r3.token, 'Went with a neighbour', BASE);
    const { rows: [q3] } = await c.query(`select q.state, s.state as sub from quotes q join subscriptions s on s.id = q.subscription_id where q.id = $1`, [d3.id]);
    check(q3.state === 'declined' && q3.sub === 'cancelled', 'a declined quote cancels its job');
    const rev = await Q.reviseQuote(c, d3.id, BY);
    const { rows: [{ n }] } = await c.query(`select count(*)::int as n from quote_lines where quote_id = $1`, [rev.id]);
    check(rev.state === 'draft' && n === 1, 'revising copies it into a new draft, lines and all');
    await Q.sendQuote(c, rev.id, { by: BY, base: BASE, mode: 'test' });
    await c.query(`update quotes set valid_until = current_date - 2 where id = $1`, [rev.id]);
    // Approve FIRST, without opening it: a page loaded before the date and clicked after it. Opening
    // it would expire it on the way in and hide whether approval checks the date for itself.
    const revNo = (await c.query(`select number from quotes where id = $1`, [rev.id])).rows[0].number;
    const t4 = M.acceptanceTerms({ businessName: 'Scoop Dogg', number: revNo, totalCents: 45_000, depositCents: 11_250, isImprovement: false });
    check((await refuses(() => Q.acceptQuote(c, r3.token, { quote_id: rev.id, name: 'Late Customer', chosen: [], terms: t4 }, { base: BASE }), 'expired')).refused,
      'an expired quote cannot be approved, even from a page loaded before the date');
    const ve = await Q.viewQuote(c, r3.token, { count: true });
    const { rows: [q4] } = await c.query(`select q.state, s.state as sub from quotes q join subscriptions s on s.id = q.subscription_id where q.id = $1`, [rev.id]);
    check(ve.stage === 'expired' && q4.state === 'expired' && q4.sub === 'cancelled', 'a quote past its date reads as expired, and its job is cancelled');
  }

  // ─────────────────────────────────────────────────────────── I. the phone charge
  // The admin's "Charge for a job" chain, through the shipped functions inside this same
  // rolled-back transaction: a lead the owner makes, one line, the whole amount as the deposit,
  // and the customer link. No Checkout call is made here; the customer's accept makes it.
  console.log('\nI. the owner charges a job from the phone');
  check((await refuses(() => C.chargeForJob(c, {
    name: `DEMO—Phone ${STAMP}`, phone: `805559${STAMP.slice(-4)}`, email: email('phone'), address: '1 Phone St', postal_code: '93030',
    description: 'One-time cleanup', amount_cents: 0,
  }, { by: BY, base: BASE, mode: 'test' }), 'amount')).refused, 'a zero amount is refused');
  check((await refuses(() => C.createAdminLead(c, {
    name: 'A', phone: '8055550100', address: '1 Phone St', postal_code: '9303',
  }, BY), 'postal_code')).refused, 'a four-digit ZIP is refused');
  const phoneJob = await C.chargeForJob(c, {
    name: `DEMO—Phone ${STAMP}`, phone: `805559${STAMP.slice(-4)}`, email: email('phone'), address: '1 Phone St', postal_code: '93030',
    description: 'One-time dog poop cleanup', amount_cents: 9_900,
  }, { by: BY, base: BASE, mode: 'test' });
  check(phoneJob.quote.state === 'sent' && phoneJob.quote.deposit_mode === 'fixed' && phoneJob.quote.deposit_fixed_cents === 9_900,
    'the phone job is sent with the whole amount as a fixed deposit', `${phoneJob.quote.state}/${phoneJob.quote.deposit_fixed_cents}`);
  const { rows: [phoneLine] } = await c.query(`select description, amount_cents, optional from quote_lines where quote_id = $1`, [phoneJob.quote.id]);
  check(phoneLine?.amount_cents === 9_900 && phoneLine.optional === false, 'it carries one required line for the amount', `${phoneLine?.amount_cents}`);
  check(phoneJob.out_of_area === false && phoneJob.url.includes('/quote/'), 'a served ZIP is not flagged, and the link is the quote page', phoneJob.url.split('/quote/')[0] + '/quote/<token>');
  const outside = await C.createAdminLead(c, {
    name: `DEMO—Outside ${STAMP}`, phone: `805557${STAMP.slice(-4)}`, address: '1 Far St', postal_code: '90210',
  }, BY);
  check(outside.out_of_area === true, 'an out-of-area ZIP is allowed and flagged', outside.lead.city);
  const { rows: [outsideRow] } = await c.query(`select out_of_area from leads where id = $1`, [outside.lead.id]);
  check(outsideRow?.out_of_area === true, 'the flag is on the lead, not only in the response (F11)');

  // F1: a contact with no phone is keyed by the address, never a shared placeholder.
  {
    const a = await C.chargeForJob(c, {
      name: `DEMO—Email A ${STAMP}`, phone: '', email: email('a1'), address: '1 Mail St', postal_code: '93030',
      description: 'One-time cleanup', amount_cents: 5_000,
    }, { by: BY, base: BASE, mode: 'test' });
    const b = await C.chargeForJob(c, {
      name: `DEMO—Email B ${STAMP}`, phone: '', email: email('b1'), address: '2 Mail St', postal_code: '93030',
      description: 'One-time cleanup', amount_cents: 5_000,
    }, { by: BY, base: BASE, mode: 'test' });
    check(a.quote.customer_id !== b.quote.customer_id,
      'two email-only jobs are two customers, never one shared placeholder',
      a.quote.customer_id === b.quote.customer_id ? 'same customer' : 'two customers');
  }

  // F2: a phone already on file is found in the format booking and invites write, not duplicated.
  {
    const evePhone = `80552${STAMP.slice(-5)}`;
    const eveFormatted = `(${evePhone.slice(0, 3)}) ${evePhone.slice(3, 6)}-${evePhone.slice(6)}`;
    const { rows: [eve] } = await c.query(
      `insert into customers (name, phone, email) values ($1, $2, '') returning id`, [`Gate Eve ${STAMP}`, eveFormatted]);
    const before = Number((await c.query(`select count(*)::int n from customers`)).rows[0].n);
    const job = await C.chargeForJob(c, {
      name: `Gate Eve ${STAMP}`, phone: evePhone, email: '', address: '3 Eve St', postal_code: '93030',
      description: 'One-time cleanup', amount_cents: 6_000,
    }, { by: BY, base: BASE, mode: 'test' });
    const after = Number((await c.query(`select count(*)::int n from customers`)).rows[0].n);
    check(after === before && job.quote.customer_id === eve.id,
      'a typed phone lands on the customer who already has it', `${before} -> ${after}, same=${job.quote.customer_id === eve.id}`);
  }

  // F3: one form submit is one job, even when the tap is repeated.
  {
    const requestId = `gate-${STAMP}-retry`;
    const body = {
      name: `DEMO—Retry ${STAMP}`, phone: `805556${STAMP.slice(-4)}`, email: email('retry'), address: '4 Retry St',
      postal_code: '93030', description: 'One-time cleanup', amount_cents: 7_000, request_id: requestId,
    };
    const first = await C.chargeForJob(c, body, { by: BY, base: BASE, mode: 'test' });
    const second = await C.chargeForJob(c, body, { by: BY, base: BASE, mode: 'test' });
    const n = Number((await c.query(`select count(*)::int n from leads where request_key = $1`, [requestId])).rows[0].n);
    check(second.quote.id === first.quote.id && second.url === first.url && n === 1,
      'a retried tap returns the first quote and link, not a second job', `${n} lead(s)`);
  }

  // F16: the same key is only the same job while the form is the same.
  {
    const requestId = `gate-${STAMP}-changed`;
    const body = {
      name: `DEMO—Changed ${STAMP}`, phone: `805558${STAMP.slice(-4)}`, email: email('changed'), address: '4 Changed St',
      postal_code: '93030', description: 'One-time cleanup', amount_cents: 5_000, request_id: requestId,
    };
    await C.chargeForJob(c, body, { by: BY, base: BASE, mode: 'test' });
    const changed = await refuses(() => C.chargeForJob(c, { ...body, amount_cents: 12_000 }, { by: BY, base: BASE, mode: 'test' }), 'request_changed');
    const same = await C.chargeForJob(c, body, { by: BY, base: BASE, mode: 'test' });
    check(changed.refused && Boolean(same.quote?.id),
      'an edited form under the same key is refused, not replayed', changed.code);
  }

  // F18: a shared household email must never merge two people. A job with a phone is matched on
  // the phone; the email is only the key for a job that has no usable phone.
  {
    const familyEmail = email('household');
    const halPhone = `80551${STAMP.slice(-5)}`;
    const { rows: [hal] } = await c.query(
      `insert into customers (name, phone, email) values ($1, $2, $3) returning id`,
      [`Gate Hal ${STAMP}`, `(${halPhone.slice(0, 3)}) ${halPhone.slice(3, 6)}-${halPhone.slice(6)}`, familyEmail]);
    const hana = await C.chargeForJob(c, {
      name: `Gate Hana ${STAMP}`, phone: `80557${STAMP.slice(-5)}`, email: familyEmail, address: '9 Hana St',
      postal_code: '93030', description: 'One-time cleanup', amount_cents: 5_500,
    }, { by: BY, base: BASE, mode: 'test' });
    check(hana.quote.customer_id !== hal.id,
      'a different person on the same household email is a different customer', `same=${hana.quote.customer_id === hal.id}`);
    const solo = { name: `Gate Solo ${STAMP}`, phone: '', email: email('solo'), address: '10 Solo St', postal_code: '93030', description: 'One-time cleanup', amount_cents: 5_500 };
    const firstSolo = await C.chargeForJob(c, solo, { by: BY, base: BASE, mode: 'test' });
    const secondSolo = await C.chargeForJob(c, solo, { by: BY, base: BASE, mode: 'test' });
    check(firstSolo.quote.customer_id === secondSolo.quote.customer_id,
      'an email-only job still finds the person already on file by that address',
      `same=${firstSolo.quote.customer_id === secondSolo.quote.customer_id}`);
  }

  // F20: a corrected number typed after picking the customer is the one on the job.
  {
    const { rows: [seven] } = await c.query(
      `insert into customers (name, phone, email) values ($1, '8055550', '') returning id`, [`Gate Seven ${STAMP}`]);
    const typedPhone = `80559${STAMP.slice(-5)}`;
    const fixed = await C.chargeForJob(c, {
      name: `Gate Seven ${STAMP}`, phone: typedPhone, email: '', address: '7 Seven St', postal_code: '93030',
      customer_id: seven.id, description: 'One-time cleanup', amount_cents: 4_500,
    }, { by: BY, base: BASE, mode: 'test' });
    const { rows: [typed] } = await c.query(`select phone from leads where id = $1`, [fixed.lead.id]);
    const formatted = `(${typedPhone.slice(0, 3)}) ${typedPhone.slice(3, 6)}-${typedPhone.slice(6)}`;
    check(fixed.quote.customer_id === seven.id && typed?.phone === formatted,
      'a typed number wins over a record whose phone is not dialable', typed?.phone);
  }

  // F7: an amount is a whole number of cents, at least Stripe's floor.
  for (const [label, amount] of [['a string', '9900'], ['a boolean', true], ['1 cent', 1], ['49 cents', 49]]) {
    const r = await refuses(() => C.chargeForJob(c, {
      name: `DEMO—Amount ${STAMP}`, phone: '8055550100', address: '5 Amount St', postal_code: '93030',
      description: 'One-time cleanup', amount_cents: amount,
    }, { by: BY, base: BASE, mode: 'test' }), 'amount');
    check(r.refused, `NEGATIVE CONTROL: ${label} is refused as an amount`);
  }

  // F8: a price from the rate card is checked against the card.
  {
    const { rows: [tier] } = await c.query(
      `select id, price_cents from service_tiers where price_cents is not null and status = 'active' order by price_cents limit 1`);
    const bad = await refuses(() => C.chargeForJob(c, {
      name: `DEMO—Tier ${STAMP}`, phone: '8055550101', address: '6 Tier St', postal_code: '93030',
      description: 'One-time cleanup', amount_cents: 1_234, tier_id: tier.id,
    }, { by: BY, base: BASE, mode: 'test' }), 'tier_amount');
    const good = await C.chargeForJob(c, {
      name: `DEMO—Tier ok ${STAMP}`, phone: '8055550102', address: '6 Tier St', postal_code: '93030',
      description: 'One-time cleanup', amount_cents: tier.price_cents, tier_id: tier.id,
    }, { by: BY, base: BASE, mode: 'test' });
    check(bad.refused && good.quote.state === 'sent',
      'a typed amount that disagrees with the tier is refused; the tier price is sent', `refused=${bad.refused}`);
  }

  // F9: a phone-only job has no recipient to mail, so it must not ask the mailer for one.
  {
    const noEmail = await C.chargeForJob(c, {
      name: `DEMO—Phone only ${STAMP}`, phone: `805553${STAMP.slice(-4)}`, email: '', address: '8 No Mail St',
      postal_code: '93030', description: 'One-time cleanup', amount_cents: 3_000,
    }, { by: BY, base: BASE, mode: 'test' });
    check(noEmail.email === 'none' && Boolean(noEmail.sms_href),
      'an email-less job says there is no email and offers the text link', noEmail.email);
  }

  // F5: a job the owner closed on the phone is not a "first response".
  {
    const before = (await whereTimeGoes(c)).first_response.answered;
    await C.chargeForJob(c, {
      name: `Gate Phone KPI ${STAMP}`, phone: `805554${STAMP.slice(-4)}`, email: email('kpi'), address: '7 KPI St',
      postal_code: '93030', description: 'One-time cleanup', amount_cents: 4_000,
    }, { by: BY, base: BASE, mode: 'test' });
    const after = (await whereTimeGoes(c)).first_response.answered;
    check(after === before, 'a phone job does not count as a first response', `${before} -> ${after}`);
  }

  // F14: a job paid in full settles when it is completed, so the board does not count it as owed.
  {
    const owedBefore = (await whereTimeGoes(c)).balances_owed.jobs;
    // The accept is the one step set here rather than called: in --static there is no Stripe to
    // make its Checkout, and the behaviour under test is the completion and the board.
    await c.query(
      `update quotes set state = 'accepted', accepted_at = now(), total_cents = $2, deposit_cents = $2 where id = $1`,
      [phoneJob.quote.id, 9_900]);
    await Q.recordQuotePayment(c, phoneJob.quote.id, 'quote_deposit', {
      id: `pi_gate_${STAMP}`, amount_received: 9_900, application_fee_amount: 0, payment_method: null,
    }, { mode: 'test', account: 'acct_gate', base: BASE });
    const done = await Q.completeQuoteJob(c, phoneJob.quote.id, { by: BY, method: 'link', base: BASE });
    const { rows: [settled] } = await c.query(
      `select balance_paid_at, completed_at from quotes where id = $1`, [phoneJob.quote.id]);
    const owedAfter = (await whereTimeGoes(c)).balances_owed.jobs;
    check(done.balance === 0 && done.paid && Boolean(settled.balance_paid_at) && Boolean(settled.completed_at),
      'a job paid in full settles when it is completed');
    check(owedAfter === owedBefore, 'it is not counted as a balance owed', `${owedBefore} -> ${owedAfter}`);
  }

  // ─────────────────────────────────────────────────────────── J. three taps at once
  // F17: with the Stripe mode read and the mail sent inside the transaction, each charge held one
  // of the pool's three connections while waiting for another (the settings read, the outbox
  // write, the provider call). Three at once stalled for 8 s and answered 500. These three run on
  // `db()`, the real pool, with no mode passed — the handler passes none either, so the mode is
  // read the way production reads it.
  //
  // This is the one section that commits, so it is opt-in and local-only (b8-fix3 F24): the gate's
  // promise is that nothing outlives it, and `events` cannot be deleted. Without `--concurrency`
  // it is skipped and the row counts are unchanged run to run.
  console.log('\nJ. three charges at once on the three-connection pool');
  if (!CONCURRENCY) {
    skipped('three charges at once on the pool', 'opt in with --concurrency on a local database; it commits, and its events rows are append-only');
  } else if (!LOCAL_DB) {
    skipped('three charges at once on the pool', 'refused: DATABASE_URL is not this machine, and this case commits');
  } else {
    const { db } = await import(p('server/lib/db.js'));
    pool = db();
    const started = Date.now();
    const states = await Promise.all([0, 1, 2].map((i) => C.chargeForJob(pool, {
      name: `DEMO—Pool ${i} ${STAMP}`, phone: `80555${i}${STAMP.slice(-4)}`, email: email(`pool${i}`),
      address: `${i + 1} Pool St`, postal_code: '93030', description: 'One-time cleanup', amount_cents: 6_000 + i,
      request_id: `gate-pool-${STAMP}-${i}`,
    }, { by: BY, base: BASE }).then((r) => r.quote.state, (e) => `failed:${e?.message ?? e}`)));
    check(states.every((s) => s === 'sent'),
      'three charges at once all send on a pool of three', `${states.join(' ')} in ${Date.now() - started}ms`);
  }
} catch (e) {
  no('the gate ran to the end', String(e?.message ?? e).split('\n')[0].slice(0, 300));
} finally {
  await c.query('rollback').catch(() => {});
  // The pool-based F17 case commits its rows; remove them by the prefix its request keys carry.
  // Its `events` rows cannot be removed — `events` is append-only by trigger — so they are counted
  // and named here rather than deleted by a statement that always fails (b8-fix3 F24).
  if (pool) {
    const { rows: made } = await pool.query(
      `select id, customer_id from leads where request_key like $1`, [`gate-pool-${STAMP}-%`]).catch(() => ({ rows: [] }));
    let eventsLeft = 0;
    if (made.length) {
      const ids = made.map((r) => r.id);
      const custs = [...new Set(made.map((r) => r.customer_id).filter(Boolean))];
      eventsLeft += Number((await pool.query(
        `select count(*)::int n from events where subject_kind = 'quote' and subject_id in (select id from quotes where lead_id = any($1::uuid[]))`, [ids]
      ).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n);
      await pool.query(`delete from quote_lines where quote_id in (select id from quotes where lead_id = any($1::uuid[]))`, [ids]).catch(() => {});
      await pool.query(`delete from quotes where lead_id = any($1::uuid[])`, [ids]).catch(() => {});
      if (custs.length) {
        eventsLeft += Number((await pool.query(
          `select count(*)::int n from events where subject_kind = 'subscription' and subject_id in (select id from subscriptions where customer_id = any($1::uuid[]))`, [custs]
        ).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n);
        await pool.query(`delete from subscriptions where customer_id = any($1::uuid[])`, [custs]).catch(() => {});
        await pool.query(`delete from properties where customer_id = any($1::uuid[])`, [custs]).catch(() => {});
      }
      await pool.query(`delete from leads where id = any($1::uuid[])`, [ids]).catch(() => {});
      if (custs.length) await pool.query(`delete from customers where id = any($1::uuid[])`, [custs]).catch(() => {});
    }
    console.log(`\n  cleanup: ${made.length} pool-charge lead(s) removed; ${eventsLeft} event row(s) stay (append-only)`);
  }
  // Mail went to Resend's sandbox; the outbox rows are this run's and nothing else's.
  const del = await c.query(`delete from outbox where payload::text like $1`, [`%sd-quote-%${STAMP}%`]).catch(() => ({ rowCount: 0 }));
  const outboxAfter = (await c.query(`select count(*)::int as n from outbox`)).rows[0].n;
  console.log(`\n  cleanup: ${del.rowCount} sandbox outbox rows removed; outbox ${outboxBefore} -> ${outboxAfter}`);
  check(outboxAfter === outboxBefore, 'the gate leaves the outbox as it found it');
  if (resolveStripe) for (const id of stripeCustomersMade.filter(Boolean)) {
    await resolveStripe.stripe.customers.del(id, { stripeAccount: resolveStripe.account }).catch(() => {});
  }
  if (pool) await pool.end().catch(() => {});
  await c.end();
  cleanupCompile();
}

console.log(`\n${fail ? 'FAIL' : `PASS(${LIVE ? 'live' : 'static'})`} ${pass}/${pass + fail}${skip ? ` (${skip} skipped)` : ''}`);
process.exit(fail ? 1 : 0);
