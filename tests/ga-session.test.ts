// The browser cookie reader for the GA4 session id must read both the old GS1 cookie and the
// current GS2 one, or a server-side purchase lands in GA4 as "(not set)" (verifier, PR #30 review).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gaSessionId } from '../src/lib/ga.ts';

function withCookie(cookie: string, fn: () => void) {
  const prev = (globalThis as any).document;
  (globalThis as any).document = { cookie };
  try { fn(); } finally { (globalThis as any).document = prev; }
}

test('GS1 cookie gives the session id', () => {
  withCookie('_ga=GA1.1.123.456; _ga_SNLVJNSP05=GS1.1.1733900000.2.1.1733900100.0.0.0', () => {
    assert.equal(gaSessionId(), '1733900000');
  });
});

test('GS2 cookie (current format) gives the session id', () => {
  withCookie('_ga=GA1.1.123.456; _ga_SNLVJNSP05=GS2.1.s1733900000$o2$g1$t1733900100$j60$l0$h0', () => {
    assert.equal(gaSessionId(), '1733900000');
  });
});

test('no GA cookie gives null', () => {
  withCookie('other=1', () => { assert.equal(gaSessionId(), null); });
});
