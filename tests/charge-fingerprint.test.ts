// node --test tests/
// The charge screen's request id, and the fingerprint that makes a repeat with an edited form a
// refusal instead of a replay of the first job (b8-fix2 F16). The rule is pure and shared, so what
// is pinned here is what the server hashes before it stores the lead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requestFingerprint } from '../src/shared/charge-fingerprint.ts';

const form = {
  name: 'Zoe Faraway',
  phone: '(805) 555-0142',
  email: 'Zoe@Example.com',
  address: '1 UI St',
  postal_code: '93030',
  description: 'One-time dog poop cleanup',
  amount_cents: 9_900,
};

test('the same form written two ways is one job', () => {
  const a = requestFingerprint(form);
  const b = requestFingerprint({
    ...form,
    name: '  Zoe Faraway  ',
    phone: '8055550142',
    email: 'zoe@example.com ',
    address: '1 UI St',
  });
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
});

test('an edited form is a different job, so a repeat cannot replay the old quote', () => {
  const first = requestFingerprint(form);
  for (const [label, patch] of [
    ['the amount', { amount_cents: 12_000 }],
    ['the wording', { description: 'Deep clean, front and back' }],
    ['the title', { title: 'Deep clean' }],
    ['the customer', { name: 'Hana Faraway' }],
    ['the number', { phone: '8055550150' }],
    ['the address', { address: '2 UI St' }],
    ['the ZIP', { postal_code: '90210' }],
    ['the picked customer', { customer_id: '8c1f8f2e-6b1d-4b8a-9a0e-3c2f4d5e6f70' }],
    ['the rate-card tier', { tier_id: '1c1f8f2e-6b1d-4b8a-9a0e-3c2f4d5e6f71' }],
  ] as const) {
    assert.notEqual(requestFingerprint({ ...form, ...patch }), first, `${label} must change the fingerprint`);
  }
});

test('a tier price and a typed amount for the same job are not the same form', () => {
  // The screen sends `tier_id` only when the amount came from the card, so a stale box that
  // switches between the two must not be answered with the first job.
  const typed = requestFingerprint(form);
  const fromCard = requestFingerprint({ ...form, tier_id: '1c1f8f2e-6b1d-4b8a-9a0e-3c2f4d5e6f71' });
  assert.notEqual(typed, fromCard);
});
