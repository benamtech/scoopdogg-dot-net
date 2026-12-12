// node --test tests/
//
// The gift's rules, checked without a database, a Stripe client or a network. These are the
// sentences the page and the API both rely on: src/shared/gift.ts is the only module that
// decides what a valid gift request is, and server/lib/gift.ts re-checks the price against rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGiftInput, giftLabel, giftStartMonday, GIFT_PACKAGE_SERVICE } from '../src/shared/gift.ts';

const NOW = new Date('2026-12-11T12:00:00Z'); // a Friday
const MONDAY = '2026-12-21'; // ten days out, the first valid Monday

const body = (over: Record<string, unknown> = {}) => ({
  package_id: '11111111-1111-1111-1111-111111111111',
  giver_name: 'Jane Doe',
  giver_email: 'jane@example.com',
  recipient_name: 'Sam Smith',
  address: '123 Main St',
  city: 'Ventura',
  postal_code: '93001',
  message: 'Happy holidays!',
  start_week: MONDAY,
  idempotency_key: 'gift-test-1',
  ga_client_id: '123456789.1699999999',
  ga_session_id: '1699999999',
  source: 'gbp-gift',
  ...over,
});

const parsed = (over: Record<string, unknown> = {}) => parseGiftInput(body(over), NOW);

test('a complete gift request parses', () => {
  const r = parsed();
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.deepEqual(r.value, {
    package_id: '11111111-1111-1111-1111-111111111111',
    giver_name: 'Jane Doe',
    giver_email: 'jane@example.com',
    recipient_name: 'Sam Smith',
    address: '123 Main St',
    city: 'Ventura',
    postal_code: '93001',
    message: 'Happy holidays!',
    start_week: MONDAY,
    idempotency_key: 'gift-test-1',
    ga_client_id: '123456789.1699999999',
    ga_session_id: '1699999999',
    source: 'gbp-gift',
  });
});

test('only the scooping service can be given', () => {
  assert.equal(GIFT_PACKAGE_SERVICE, 'weekly-pooper-scooper-service');
});

test('the note is optional and the email is lowercased', () => {
  const r = parsed({ message: '   ', giver_email: ' JANE@EXAMPLE.COM ' });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.value.message, '');
  assert.equal(r.value.giver_email, 'jane@example.com');
});

test('text is trimmed and runs of whitespace collapse', () => {
  const r = parsed({
    giver_name: '  Jane   Doe ',
    recipient_name: ' Sam\tSmith ',
    address: '  123   Main St\nApt 4 ',
    city: ' Ventura ',
    message: '  Happy  holidays!\nEnjoy  ',
  });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.value.giver_name, 'Jane Doe');
  assert.equal(r.value.recipient_name, 'Sam Smith');
  assert.equal(r.value.address, '123 Main St Apt 4');
  assert.equal(r.value.city, 'Ventura');
  assert.equal(r.value.message, 'Happy holidays! Enjoy');
});

test('unknown fields are ignored, not refused', () => {
  const r = parsed({ honeypot: 'bot', utm_campaign: 'xmas', amount_cents: 1 });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal('honeypot' in r.value, false);
  assert.equal('amount_cents' in r.value, false);
});

test('a bad giver email is refused with the field that caused it', () => {
  for (const email of ['nope', 'a@b', 'a@@b.com', 'jane doe@example.com', 'jane@example']) {
    const r = parsed({ giver_email: email });
    assert.equal(r.ok, false, `accepted ${email}`);
    if (r.ok) return;
    assert.equal(r.field, 'giver_email');
  }
});

test('a ZIP that is not five digits is refused', () => {
  for (const zip of ['9301', '930011', '9300a', '']) {
    const r = parsed({ postal_code: zip });
    assert.equal(r.ok, false, `accepted ${zip}`);
    if (r.ok) return;
    assert.equal(r.field, 'postal_code');
  }
});

test('the start week must be a Monday', () => {
  const r = parsed({ start_week: '2026-12-22' }); // a Tuesday
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.field, 'start_week');
});

test('a start week too soon is refused', () => {
  const r = parsed({ start_week: '2026-12-14' }); // 3 days out
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.field, 'start_week');
});

test('a start week too far out is refused', () => {
  const r = parsed({ start_week: '2027-02-22' }); // 73 days out
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.field, 'start_week');
});

test('the edges of the window are accepted', () => {
  for (const week of ['2026-12-21', '2027-02-15']) {
    const r = parsed({ start_week: week });
    assert.equal(r.ok, true, `refused ${week}`);
  }
});

test('a 501-character note is refused and a 500-character note is not', () => {
  const tooLong = parsed({ message: 'x'.repeat(501) });
  assert.equal(tooLong.ok, false);
  if (tooLong.ok) return;
  assert.equal(tooLong.field, 'message');

  const edge = parsed({ message: 'x'.repeat(500) });
  assert.equal(edge.ok, true);
});

test('required names, address and city are refused when missing', () => {
  for (const [field, over] of [
    ['giver_name', { giver_name: '   ' }],
    ['recipient_name', { recipient_name: '' }],
    ['address', { address: '  ' }],
    ['city', { city: '' }],
    ['idempotency_key', { idempotency_key: ' ' }],
    ['package_id', { package_id: '' }],
  ] as const) {
    const r = parsed(over);
    assert.equal(r.ok, false, `accepted empty ${field}`);
    if (r.ok) return;
    assert.equal(r.field, field);
  }
});

test('a date that does not exist is refused', () => {
  const r = parsed({ start_week: '2027-02-29' });
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.field, 'start_week');
});

test('giftLabel is the one line Stripe shows', () => {
  assert.equal(giftLabel({ short_label: '2 dogs' }), 'A month of weekly poop scooping — 2 dogs');
});

test('giftStartMonday is always a Monday at least a week out', () => {
  assert.equal(giftStartMonday(new Date('2026-12-11T12:00:00Z')), '2026-12-21');
  assert.equal(giftStartMonday(new Date('2026-12-14T12:00:00Z')), '2026-12-21'); // a Monday -> next
  assert.equal(giftStartMonday(new Date('2026-12-16T12:00:00Z')), '2026-12-28');

  // The page's default must be a value the server accepts; a default that fails submit is the
  // bug this seam exists to prevent.
  const start = giftStartMonday(NOW);
  const r = parseGiftInput(body({ start_week: start }), NOW);
  assert.equal(r.ok, true);
});
