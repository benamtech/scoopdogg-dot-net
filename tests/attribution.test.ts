// node --test tests/
//
// The attribution that rides on a Checkout's metadata, and the one field the webhook needs to
// send GA4 a purchase. Pure: no database, no Stripe client, no network.
//
// server/lib/booking.ts re-exports both functions from src/shared/attribution.ts; the test
// imports the pure module so Node's type-stripper never has to load the DB pool or Stripe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attributionMetadata, gaClientId, gaSessionId } from '../src/shared/attribution.ts';

test('attributionMetadata keeps all five fields', () => {
  assert.deepEqual(
    attributionMetadata({ source: 'gbp-book', entry: '/areas/ventura', area_slug: 'ventura', ga_client_id: '123456789.1699999999', ga_session_id: '1699999999' }),
    { source: 'gbp-book', entry: '/areas/ventura', area_slug: 'ventura', ga_client_id: '123456789.1699999999', ga_session_id: '1699999999' },
  );
});

test('attributionMetadata drops null, undefined and empty values', () => {
  assert.deepEqual(attributionMetadata({ source: null, entry: '', area_slug: undefined, ga_client_id: '   ' }), {});
  assert.deepEqual(attributionMetadata({ source: 'gate', entry: null, area_slug: 'goleta' }), { source: 'gate', area_slug: 'goleta' });
  assert.deepEqual(attributionMetadata({}), {});
});

test('attributionMetadata emits flat, trimmed strings Stripe accepts', () => {
  const meta = attributionMetadata({ source: ' paid.google.com ', entry: ' /book ', area_slug: 'ventura', ga_client_id: '1.2' });
  assert.equal(meta.source, 'paid.google.com');
  assert.equal(meta.entry, '/book');
  for (const [key, value] of Object.entries(meta)) {
    assert.equal(typeof value, 'string');
    assert.ok(value.length > 0 && value.length <= 500, `${key} is not a Stripe-safe value`);
    assert.equal(value, value.trim());
  }
});

test('gaSessionId accepts a GA4 session id and rejects the cookie wrapper', () => {
  assert.equal(gaSessionId('1699999999'), '1699999999');
  assert.equal(gaSessionId(' 42 '), '42');
  for (const bad of ['GS1.1.1699999999.1', 'GA1.1.1.2', '/book', '', null, undefined, 42, '123456789012345678901']) {
    assert.equal(gaSessionId(bad), null, `accepted ${String(bad)}`);
  }
});

test('gaClientId accepts a GA4 client id', () => {
  assert.equal(gaClientId('123456789.1699999999'), '123456789.1699999999');
  assert.equal(gaClientId(' 42.7 '), '42.7');
});

test('gaClientId rejects the cookie prefix, paths and oversized halves', () => {
  for (const bad of [
    'GA1.1.123456789.1699999999',
    'GA1.1.x',
    '/areas/ventura',
    '123456789',
    '123456789.1699999999.1',
    '123456789012345678901.1',
    '1.123456789012345678901',
    '',
    null,
    undefined,
    42,
  ]) {
    assert.equal(gaClientId(bad), null, `accepted ${String(bad)}`);
  }
});
