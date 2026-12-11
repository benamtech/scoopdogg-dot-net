import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILD_DATE, isoDay, newestDay, questionDay, sitemapEntries } from '../src/lib/lastmod.ts';

test('BUILD_DATE is a UTC day even when Vite never injected one', () => {
  assert.match(BUILD_DATE, /^\d{4}-\d{2}-\d{2}$/);
});

test('isoDay reads Dates and date/datetime strings as a UTC day', () => {
  assert.equal(isoDay('2026-02-03'), '2026-02-03');
  assert.equal(isoDay('2026-02-03T23:30:00-08:00'), '2026-02-04');
  assert.equal(isoDay('2026-02-03 10:00:00+00'), '2026-02-03');
  assert.equal(isoDay(new Date('2026-02-03T10:00:00Z')), '2026-02-03');
});

test('isoDay returns null for missing and unparseable dates', () => {
  assert.equal(isoDay(null), null);
  assert.equal(isoDay(undefined), null);
  assert.equal(isoDay(''), null);
  assert.equal(isoDay('   '), null);
  assert.equal(isoDay('not a date'), null);
  assert.equal(isoDay(new Date('not a date')), null);
  assert.equal(isoDay(1234567890), null);
});

test('newestDay ignores empty entries and picks the latest day', () => {
  assert.equal(newestDay(['2026-01-02', null, '2026-03-04', undefined]), '2026-03-04');
  assert.equal(newestDay([]), null);
  assert.equal(newestDay([null, 'nope']), null);
});

test('a static path gets the build date', () => {
  const entries = sitemapEntries({
    staticPaths: ['/'],
    services: [],
    areas: [],
    questions: [],
    articles: [],
    buildDate: '2026-01-02',
  });
  assert.deepEqual(entries, [{ path: '/', lastmod: '2026-01-02' }]);
});

test('a service uses its own updated_at', () => {
  const entries = sitemapEntries({
    staticPaths: [],
    services: [{ slug: 'weekly-pooper-scooper-service', updated_at: '2026-02-03T10:00:00+00:00' }],
    areas: [],
    questions: [],
    articles: [],
    buildDate: '2026-01-02',
  });
  assert.deepEqual(entries, [{ path: '/services/weekly-pooper-scooper-service', lastmod: '2026-02-03' }]);
});

test('an area uses its own updated_at', () => {
  const entries = sitemapEntries({
    staticPaths: [],
    services: [],
    areas: [{ slug: 'ventura', updated_at: '2026-04-05T23:30:00-07:00' }],
    questions: [],
    articles: [],
    buildDate: '2026-01-02',
  });
  assert.deepEqual(entries, [{ path: '/areas/ventura', lastmod: '2026-04-06' }]);
});

test('a question uses the newest service/area row its facts name', () => {
  const entries = sitemapEntries({
    staticPaths: [],
    services: [{ slug: 'weekly', updated_at: '2026-03-04T12:00:00Z' }],
    areas: [{ slug: 'ventura', updated_at: '2026-05-06T12:00:00Z' }],
    questions: [
      { slug: 'cost', facts: [{ key: 'service:weekly.what_includes' }, { key: 'area:ventura.faqs' }] },
      { slug: 'service-only', facts: [{ key: 'service:weekly.what_includes' }] },
    ],
    articles: [],
    buildDate: '2026-01-02',
  });
  assert.equal(entries.find((e) => e.path === '/questions/cost')?.lastmod, '2026-05-06');
  assert.equal(entries.find((e) => e.path === '/questions/service-only')?.lastmod, '2026-03-04');
});

test('a question whose facts name no dated row falls back to the newest row date, then the build date', () => {
  const withRows = sitemapEntries({
    staticPaths: [],
    services: [{ slug: 'weekly', updated_at: '2026-03-04T12:00:00Z' }],
    areas: [{ slug: 'ventura', updated_at: '2026-05-06T12:00:00Z' }],
    questions: [
      { slug: 'offer-only', facts: [{ key: 'offer:spring.value' }, { key: 'setting:business.name' }] },
      { slug: 'unknown-row', facts: [{ key: 'service:retired.what_includes' }] },
    ],
    articles: [],
    buildDate: '2026-01-02',
  });
  assert.equal(withRows.find((e) => e.path === '/questions/offer-only')?.lastmod, '2026-05-06');
  assert.equal(withRows.find((e) => e.path === '/questions/unknown-row')?.lastmod, '2026-05-06');

  const noRows = sitemapEntries({
    staticPaths: [],
    services: [],
    areas: [],
    questions: [{ slug: 'offer-only', facts: [{ key: 'offer:spring.value' }] }],
    articles: [],
    buildDate: '2026-01-02',
  });
  assert.equal(noRows.find((e) => e.path === '/questions/offer-only')?.lastmod, '2026-01-02');
});

test('a resource uses the article updatedDate', () => {
  const entries = sitemapEntries({
    staticPaths: [],
    services: [],
    areas: [],
    questions: [],
    articles: [{ slug: 'turf-odor', updatedDate: '2026-06-07' }],
    buildDate: '2026-01-02',
  });
  assert.deepEqual(entries, [{ path: '/resources/turf-odor', lastmod: '2026-06-07' }]);
});

test('missing and invalid row dates fall back to the build date', () => {
  const entries = sitemapEntries({
    staticPaths: [],
    services: [{ slug: 'no-date' }, { slug: 'bad-date', updated_at: 'not a date' }],
    areas: [{ slug: 'null-date', updated_at: null }],
    questions: [{ slug: 'q', facts: [{ key: 'service:no-date.what_includes' }] }],
    articles: [{ slug: 'article', updatedDate: '' }],
    buildDate: '2026-07-08',
  });
  assert.deepEqual(entries, [
    { path: '/areas/null-date', lastmod: '2026-07-08' },
    { path: '/questions/q', lastmod: '2026-07-08' },
    { path: '/resources/article', lastmod: '2026-07-08' },
    { path: '/services/bad-date', lastmod: '2026-07-08' },
    { path: '/services/no-date', lastmod: '2026-07-08' },
  ]);
});

test('questionDay reads service and area facts only', () => {
  const serviceDays = new Map([['weekly', '2026-03-04']]);
  const areaDays = new Map([['ventura', '2026-05-06']]);
  assert.equal(
    questionDay([{ key: 'service:weekly.what_includes' }, { key: 'area:ventura.faqs' }], serviceDays, areaDays, '2026-01-01'),
    '2026-05-06',
  );
  assert.equal(
    questionDay([{ key: 'offer:spring.value' }, { key: 'package:weekly.monthly_price_cents' }], serviceDays, areaDays, '2026-01-01'),
    '2026-01-01',
  );
});

test('entries are deduped by path and sorted, with the newest date winning a collision', () => {
  const entries = sitemapEntries({
    staticPaths: ['/z', '/a', '/a', '/services/weekly'],
    services: [{ slug: 'weekly', updated_at: '2026-02-02T00:00:00Z' }],
    areas: [],
    questions: [],
    articles: [],
    buildDate: '2026-01-01',
  });
  assert.deepEqual(entries, [
    { path: '/a', lastmod: '2026-01-01' },
    { path: '/services/weekly', lastmod: '2026-02-02' },
    { path: '/z', lastmod: '2026-01-01' },
  ]);
});
