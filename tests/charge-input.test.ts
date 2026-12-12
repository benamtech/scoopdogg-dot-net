// node --test tests/
// The charge screen's contact and amount rules, each with the case that would break it. The server
// and the screen import the same functions, so a rule that is wrong here is wrong in both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { customerPhoneKey, formatPhone, isDialable, isUuid, phoneDigits, sameCustomerIdentity, showsPhone } from '../src/shared/contact.ts';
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

test('an email-only customer never fills the phone box, and a short number is still shown', () => {
  // F22: `customers.phone` holds the email key for an email-only person.
  assert.equal(isDialable('email:dan81933@example.com'), false);
  assert.equal(showsPhone('email:dan81933@example.com'), false);
  assert.equal(showsPhone('not given'), false);
  assert.equal(showsPhone(''), false);
  // F25: an extension or a seven-digit number is a number the owner must still read.
  assert.equal(showsPhone('805 555 0180 ext 12'), true);
  assert.equal(isDialable('805 555 0180 ext 12'), false);
  assert.equal(showsPhone('8055550'), true);
  assert.equal(isDialable('8055550'), false);
  assert.equal(isDialable('(805) 555-0142'), true);
});

test('a picked customer keeps the job only while the typed contact is still theirs', () => {
  const una = { name: 'Una Picked', phone: '(805) 555-0142', email: 'una@example.com' };
  // The same person, written another way: the pick stands.
  assert.equal(sameCustomerIdentity(una, { name: 'Una Picked', phone: '8055550142', email: 'UNA@example.com' }), true);
  // A stranger overtyped over the pick: the job must not stay on Una (F23).
  assert.equal(sameCustomerIdentity(una, { name: 'Someone Else', phone: '8055550142', email: 'una@example.com' }), false);
  // F29: a legacy record (7-digit phone, no email) keeps the pick when the owner types its phone and adds an email.
  const bea = { name: 'Bea', phone: '5550142', email: null };
  assert.equal(sameCustomerIdentity(bea, { name: 'Bea', phone: '8055550142', email: 'bea@example.com' }), true);
  // ... but a record WITH an email still drops the pick when a different email is typed.
  assert.equal(sameCustomerIdentity(una, { name: 'Una Picked', phone: '8055550142', email: 'other@example.com' }), false);
  assert.equal(sameCustomerIdentity(una, { name: 'Una Picked', phone: '8055559999', email: 'una@example.com' }), false);
  assert.equal(sameCustomerIdentity(una, { name: 'Una Picked', phone: '8055550142', email: 'bob@example.com' }), false);
  // A truncated or placeholder phone is corrected by typing a real one for the same name (F20).
  const seven = { name: 'Bea Seven', phone: '8055550', email: '' };
  assert.equal(sameCustomerIdentity(seven, { name: 'Bea Seven', phone: '8055550190', email: '' }), true);
  // An email-only pick leaves the phone box empty; that is the same person, not an edit (F22).
  const dan = { name: 'Digit Dan', phone: 'email:dan81933@example.com', email: 'dan81933@example.com' };
  assert.equal(sameCustomerIdentity(dan, { name: 'Digit Dan', phone: '', email: 'dan81933@example.com' }), true);
});
