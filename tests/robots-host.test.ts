// node --test tests/robots-host.test.ts
//
// Only the apex is indexable. The preview deployment renders the same rows as production, so a
// crawler that indexes it competes with the real pages. These are the hosts that must never be
// indexable, each one a way that check could be too loose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isIndexableHost, robotsHeaders } from '../src/lib/robots-host.ts';

test('the apex is indexable, with or without a port', () => {
  for (const host of ['scoopdogg.net', 'scoopdogg.net:443', 'SCOOPDOGG.NET', 'ScoopDogg.Net:4321']) {
    assert.equal(isIndexableHost(host), true, host);
    assert.deepEqual(robotsHeaders(host), {}, host);
  }
});

test('every other host is not indexable', () => {
  for (const host of [
    'www.scoopdogg.net',
    'scoopdoggpreview.amtechai.com',
    'localhost',
    'localhost:4321',
    'scoopdogg-abc123.vercel.app',
    'scoopdogg.net.evil.com',
    '',
    null,
    undefined,
  ]) {
    assert.equal(isIndexableHost(host), false, String(host));
    assert.equal(robotsHeaders(host)['X-Robots-Tag'], 'noindex', String(host));
  }
});

test('the preview deployment gets noindex and production gets no header at all', () => {
  assert.deepEqual(robotsHeaders('scoopdoggpreview.amtechai.com'), { 'X-Robots-Tag': 'noindex' });
  assert.deepEqual(robotsHeaders('scoopdogg.net'), {});
});
