// node --test tests/
// The funnel's order (server/lib/funnel.ts), each case the one that would break it. `step` on
// `funnel_sessions` is the FURTHEST step reached, not the last one written, so every one of these
// is a way a real session could move backwards if the comparison were a coalesce.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STEP_RANK, furthestStep } from '../server/lib/funnel.ts';

test('the rank is the funnel order and nothing else', () => {
  assert.deepEqual(STEP_RANK, {
    zip: 1, price: 2, lane: 3, onetime: 4, day: 5, details: 6, review: 7, 'consent.recorded': 8,
  });
});

test('a price seen, then a ZIP re-entered, keeps the price', () => {
  assert.equal(furthestStep('price', 'zip'), 'price');
});

test('the day screen is past the price screen', () => {
  assert.equal(furthestStep('price', 'day'), 'day');
});

test('review is past details', () => {
  assert.equal(furthestStep('details', 'review'), 'review');
});

test('details is past day', () => {
  assert.equal(furthestStep('day', 'details'), 'details');
});

test('equal steps keep what the row already had', () => {
  assert.equal(furthestStep('price', 'price'), 'price');
  assert.equal(furthestStep('consent.recorded', 'consent.recorded'), 'consent.recorded');
});

test('a step the rank does not know cannot displace a real one', () => {
  assert.equal(furthestStep('price', 'texted'), 'price');
  assert.equal(furthestStep('price', 'shadow.disagree'), 'price');
  assert.equal(furthestStep('review', 'nonsense'), 'review');
});

test('an empty session accepts the first ZIP', () => {
  assert.equal(furthestStep(null, 'zip'), 'zip');
  assert.equal(furthestStep('', 'zip'), 'zip');
  assert.equal(furthestStep(undefined, 'zip'), 'zip');
});

test('consent.recorded is the last step, and review cannot pull it back', () => {
  assert.equal(furthestStep('review', 'consent.recorded'), 'consent.recorded');
  assert.equal(furthestStep('consent.recorded', 'review'), 'consent.recorded');
});

test('nothing on either side is still nothing', () => {
  assert.equal(furthestStep(null, null), null);
  assert.equal(furthestStep(undefined, ''), null);
  assert.equal(furthestStep('', ''), null);
});
