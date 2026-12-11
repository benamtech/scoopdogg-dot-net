// node --test tests/
// The pieces of scripts/indexnow.mjs that decide what gets submitted, each with the case that
// would break it. The script's own main body is guarded, so importing runs nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateKey, urlsFromSitemap, chunk, parseArgs } from '../scripts/indexnow.mjs';

test('key: the spec bounds are inclusive, and only [A-Za-z0-9-] passes', () => {
  assert.equal(validateKey('abcd1234'), true); // 8
  assert.equal(validateKey('A'.repeat(128)), true); // 128
  assert.equal(validateKey('a-b-c-d-9'), true);
  assert.equal(validateKey('abcd123'), false); // 7
  assert.equal(validateKey('A'.repeat(129)), false); // 129
  assert.equal(validateKey('abcd_1234'), false); // underscore
  assert.equal(validateKey('abcd 1234'), false); // space
  assert.equal(validateKey('abcdé1234'), false);
  assert.equal(validateKey(''), false);
  assert.equal(validateKey(undefined), false);
  assert.equal(validateKey(null), false);
  assert.equal(validateKey(12345678), false);
});

test('sitemap: plain locs, default namespace, whitespace and CDATA', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
    <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>https://scoopdogg.net/</loc></url>
      <url>
        <loc>
          https://scoopdogg.net/pricing
        </loc>
      </url>
      <url><loc><![CDATA[https://scoopdogg.net/book]]></loc></url>
    </urlset>`;
  assert.deepEqual(urlsFromSitemap(xml), [
    'https://scoopdogg.net/',
    'https://scoopdogg.net/pricing',
    'https://scoopdogg.net/book',
  ]);
});

test('sitemap: prefixed sitemap locs are pages, image/video locs are not', () => {
  const xml = `<urlset xmlns:sm="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
    <url><sm:loc>https://scoopdogg.net/services/scooping</sm:loc>
      <image:image><image:loc>https://scoopdogg.net/art/hero.png</image:loc></image:image>
    </url>
    <url><loc>https://scoopdogg.net/about</loc></url>
  </urlset>`;
  assert.deepEqual(urlsFromSitemap(xml), [
    'https://scoopdogg.net/services/scooping',
    'https://scoopdogg.net/about',
  ]);
});

test('sitemap: foreign hosts, other schemes, duplicates and junk are dropped', () => {
  const xml = `<urlset>
    <url><loc>https://scoopdogg.net/areas/camarillo</loc></url>
    <url><loc>https://example.com/copied-page</loc></url>
    <url><loc>https://www.scoopdogg.net/other-host</loc></url>
    <url><loc>ftp://scoopdogg.net/file</loc></url>
    <url><loc>not a url</loc></url>
    <url><loc>https://scoopdogg.net/areas/camarillo</loc></url>
  </urlset>`;
  assert.deepEqual(urlsFromSitemap(xml), ['https://scoopdogg.net/areas/camarillo']);
});

test('sitemap: entities are decoded once, and empty or non-string input is empty', () => {
  const xml = '<urlset><url><loc>https://scoopdogg.net/questions/a?x=1&amp;y=2</loc></url></urlset>';
  assert.deepEqual(urlsFromSitemap(xml), ['https://scoopdogg.net/questions/a?x=1&y=2']);
  assert.deepEqual(urlsFromSitemap(''), []);
  assert.deepEqual(urlsFromSitemap('<urlset></urlset>'), []);
  assert.deepEqual(urlsFromSitemap(undefined), []);
});

test('chunk: order is kept, the last chunk is short, and the 10,000 boundary splits', () => {
  assert.deepEqual(chunk([], 3), []);
  assert.deepEqual(chunk([1, 2, 3], 3), [[1, 2, 3]]);
  assert.deepEqual(chunk([1, 2, 3, 4], 3), [[1, 2, 3], [4]]);
  const tenThousand = Array.from({ length: 10_000 }, (_, i) => i);
  const batches = chunk(tenThousand, 10_000);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 10_000);
  const over = chunk([...tenThousand, 10_000], 10_000);
  assert.equal(over.length, 2);
  assert.deepEqual(over[1], [10_000]);
  assert.throws(() => chunk([1], 0), RangeError);
  assert.throws(() => chunk([1], -1), RangeError);
  assert.throws(() => chunk([1], 1.5), RangeError);
});

test('args: --url accepts a path or a full URL on this host and rejects anything else', () => {
  const opts = parseArgs(['--dry-run', '--url', '/pricing', '--url', 'https://scoopdogg.net/book']);
  assert.equal(opts.dryRun, true);
  assert.equal(opts.urls.length, 2);
  assert.equal(opts.urls[0], 'https://scoopdogg.net/pricing');
  assert.equal(opts.urls[1], 'https://scoopdogg.net/book');
  assert.throws(() => parseArgs(['--url', 'https://example.com/x']));
  assert.throws(() => parseArgs(['--url']));
  assert.throws(() => parseArgs(['--nope']));
});
