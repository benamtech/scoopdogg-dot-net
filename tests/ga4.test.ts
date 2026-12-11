// node --test tests/
//
// The server-side GA4 purchase: what it sends, and every way it must decline to send.
// The webhook's only promise here is that a payment is never lost to the measurement, so
// "returns false instead of throwing" is the part worth pinning down.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { purchaseEvent, sendPurchase } from '../server/lib/ga4.ts';

const ORIGINAL = {
  id: process.env.GA4_MEASUREMENT_ID,
  secret: process.env.GA4_MP_API_SECRET,
};

function setEnv(id: string | undefined, secret: string | undefined) {
  for (const [key, value] of [['GA4_MEASUREMENT_ID', id], ['GA4_MP_API_SECRET', secret]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => setEnv(ORIGINAL.id, ORIGINAL.secret));

const input = {
  clientId: '123.456',
  transactionId: 'live:pi_123',
  valueCents: 1234,
  currency: 'usd',
  sessionId: '1699999999',
};

test('the event carries the transaction, the money in units, the currency and the session', () => {
  const body = purchaseEvent(input);
  assert.equal(body.client_id, '123.456');
  assert.equal(body.events.length, 1);
  assert.equal(body.events[0].name, 'purchase');
  assert.equal(body.events[0].params.transaction_id, 'live:pi_123');
  assert.equal(body.events[0].params.value, 12.34);
  assert.equal(body.events[0].params.currency, 'USD');
  assert.equal(body.events[0].params.engagement_time_msec, 1);
  assert.equal(body.events[0].params.session_id, '1699999999');
});

test('no session id is omitted rather than sent empty', () => {
  const body = purchaseEvent({ ...input, sessionId: null });
  assert.equal('session_id' in body.events[0].params, false);
});

test('without the two credentials nothing is fetched and the answer is false', async () => {
  setEnv(undefined, undefined);
  let calls = 0;
  const fetchImpl = (async () => { calls++; return { ok: true } as Response; }) as unknown as typeof fetch;
  assert.equal(await sendPurchase(input, { fetchImpl }), false);
  assert.equal(calls, 0);
});

test('without a client id or transaction id nothing is fetched either', async () => {
  setEnv('G-TEST', 's3cret');
  let calls = 0;
  const fetchImpl = (async () => { calls++; return { ok: true } as Response; }) as unknown as typeof fetch;
  assert.equal(await sendPurchase({ ...input, clientId: null }, { fetchImpl }), false);
  assert.equal(await sendPurchase({ ...input, transactionId: '' }, { fetchImpl }), false);
  assert.equal(calls, 0);
});

test('it POSTs the purchase to the Measurement Protocol with the credentials in the query', async () => {
  setEnv('G-TEST', 's3cret');
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return { ok: true, status: 204 } as Response;
  }) as unknown as typeof fetch;

  assert.equal(await sendPurchase(input, { fetchImpl }), true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/www\.google-analytics\.com\/mp\/collect\?/);
  assert.match(calls[0].url, /measurement_id=G-TEST/);
  assert.match(calls[0].url, /api_secret=s3cret/);
  assert.equal(calls[0].init?.method, 'POST');
  assert.equal((calls[0].init?.headers as Record<string, string>)['Content-Type'], 'application/json');
  const body = JSON.parse(String(calls[0].init?.body));
  assert.equal(body.events[0].params.transaction_id, 'live:pi_123');
  assert.equal(body.events[0].params.value, 12.34);
  assert.equal(body.events[0].params.currency, 'USD');
});

test('a non-2xx from Google is false, not a throw', async () => {
  setEnv('G-TEST', 's3cret');
  const fetchImpl = (async () => ({ ok: false, status: 500 }) as Response) as unknown as typeof fetch;
  assert.equal(await sendPurchase(input, { fetchImpl }), false);
});

test('a fetch that throws is false, not a throw', async () => {
  setEnv('G-TEST', 's3cret');
  const fetchImpl = (async () => { throw new Error('Google is down'); }) as unknown as typeof fetch;
  assert.equal(await sendPurchase(input, { fetchImpl }), false);
});
