// node --test tests/
// The charge screen's contact and amount rules, each with the case that would break it. The server
// and the screen import the same functions, so a rule that is wrong here is wrong in both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { customerPhoneKey, formatPhone, isUuid, phoneDigits } from '../src/shared/contact.ts';
import { acceptanceTerms, chargeAmountProblem } from '../src/shared/quote-math.ts';

test('a phone is stored one way, so the customer lookup finds the same person', () => {
  assert.equal(phoneDigits('(805) 555-0142'), '8055550142');
  assert.equal(phoneDigits('+1 805-555-0142'), '8055550142');
  assert.equal(phoneDigits('805.555.0142'), '8055550142');
  assert.equal(phoneDigits('805555014'), '805555014');
  assert.equal(formatPhone('8055550142'), '(805) 555-0142');
  assert.equal(formatPhone('805555014'), null);
  assert.equal(formatPhone(''), null);
});

test('the booking format and the bare digits are the same customer key', () => {
  const booked = customerPhoneKey('(805) 555-0142', 'eve@example.com');
  const typed = customerPhoneKey('8055550142', '');
  assert.equal(booked, '(805) 555-0142');
  assert.equal(typed, booked);
});

test('two email-only customers never share a key', () => {
  const alice = customerPhoneKey('', 'Alice@Example.com');
  const bob = customerPhoneKey('', 'bob@example.com');
  assert.equal(alice, 'email:alice@example.com');
  assert.notEqual(alice, bob);
  assert.notEqual(alice, 'not given');
  assert.equal(customerPhoneKey('', ''), '');
});

test('a uuid is checked before Postgres casts it', () => {
  assert.equal(isUuid('8c1f8f2e-6b1d-4b8a-9a0e-3c2f4d5e6f70'), true);
  assert.equal(isUuid('not-a-uuid'), false);
  assert.equal(isUuid('8c1f8f2e-6b1d-4b8a-9a0e-3c2f4d5e6f7'), false);
  assert.equal(isUuid(null), false);
});

test('an amount is a whole number of cents, at least Stripe\'s $0.50 floor', () => {
  assert.equal(chargeAmountProblem(50), null);
  assert.equal(chargeAmountProblem(9_900), null);
  assert.equal(chargeAmountProblem(10_000_000), null);
  assert.notEqual(chargeAmountProblem(49), null);
  assert.notEqual(chargeAmountProblem(1), null);
  assert.notEqual(chargeAmountProblem(10_000_001), null);
  // Things JSON can carry that are not an amount.
  assert.notEqual(chargeAmountProblem('9900'), null);
  assert.notEqual(chargeAmountProblem('1e3'), null);
  assert.notEqual(chargeAmountProblem(true), null);
  assert.notEqual(chargeAmountProblem([500]), null);
  assert.notEqual(chargeAmountProblem(99.5), null);
  assert.notEqual(chargeAmountProblem(NaN), null);
  assert.notEqual(chargeAmountProblem(undefined), null);
});

test('a job paid in full is approved as one payment, not a deposit and a $0 balance', () => {
  const paid = acceptanceTerms({ businessName: 'Scoop Dogg', number: 1002, totalCents: 9_900, depositCents: 9_900, isImprovement: false });
  assert.match(paid, /I pay \$99 now\./);
  assert.doesNotMatch(paid, /balance/);
  assert.doesNotMatch(paid, /\$0/);

  const split = acceptanceTerms({ businessName: 'Scoop Dogg', number: 1003, totalCents: 10_000, depositCents: 2_500, isImprovement: false });
  assert.match(split, /I pay a \$25 deposit now and the \$75 balance when the work is done/);

  const none = acceptanceTerms({ businessName: 'Scoop Dogg', number: 1004, totalCents: 5_000, depositCents: 0, isImprovement: false });
  assert.match(none, /I pay \$50 when the work is done/);
});
