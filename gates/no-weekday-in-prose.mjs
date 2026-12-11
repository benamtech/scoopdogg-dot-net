/**
 * A city page may name only the weekdays its area row actually serves.
 *
 *   node gates/no-weekday-in-prose.mjs
 *   node gates/no-weekday-in-prose.mjs --self-test
 *
 * WHY THIS EXISTS. The weekday a crew visits is a row (`service_areas.service_weekdays`), and
 * the city page renders its route days from that row. Prose that names a weekday by hand is a
 * second source of truth: migration b3 moved the old "weekly Tuesday or Thursday route" text
 * out of `local_context` and the city FAQ answers so the sentence and the row cannot disagree.
 * If that migration did not run - or `pull-catalog` did not refresh the snapshot - the page
 * advertises a day the route does not serve, to a reader AND to the FAQPage JSON-LD that Astro
 * builds from the same FAQ rows. No other gate compares prose weekdays against the row.
 *
 * Two detectors, because the defect has two homes:
 *
 *   ROWS     content/catalog.json - every area's `local_context` and every `faqs[].a`. These
 *            must contain ZERO weekday names and ZERO start-time promises ("within 24 hours",
 *            "starting in 3 days", "confirm same day"). This is the proof the migration ran
 *            and the snapshot was refreshed; it needs no build.
 *   RENDERED dist/areas/<slug>/index.html for every catalog area. Every weekday in the page's
 *            `<main>` text or in any parsed ld+json string must be in that area's
 *            `service_weekdays` (0 = Sunday ... 6 = Saturday, matching `weekdayName`). An area
 *            with an empty route may name no weekday at all. Missing pages, pages with no
 *            catalog row, and unparseable JSON-LD are failures too.
 *
 * NEGATIVE CONTROLS run on every invocation and are the only thing `--self-test` runs. A regex
 * that matches nothing would otherwise pass every scan in a repository that is already clean.
 * `--self-test` is for CI/agent use when there is no database and no dist to measure.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';

const CATALOG = 'content/catalog.json';
const DIST = 'dist/areas';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** Singular, plural and possessive ("Sunday", "Sundays", "Sunday's"). */
const WEEKDAY_RE = new RegExp(`\\b(${WEEKDAYS.join('|')})(?:'s|s)?\\b`, 'gi');

/** Canonical weekday names present in a string, in first-seen order, without duplicates. */
function weekdaysIn(text) {
  const found = [];
  for (const m of String(text).matchAll(WEEKDAY_RE)) {
    const day = WEEKDAYS.find((d) => d.toLowerCase() === m[1].toLowerCase());
    if (day && !found.includes(day)) found.push(day);
  }
  return found;
}

/**
 * Start-time promises are the same defect as a named weekday: a date the row cannot promise.
 * `same day` is deliberately not matched on its own - "same day every week" is the cadence, not
 * a start promise - only the confirmation phrasing is.
 */
const START_TIME = [
  { re: /\bwithin\s+\d+\s+(?:hours?|hrs?|days?|business\s+days?|weeks?)\b/i, what: 'within N hours/days' },
  { re: /\bwithin\s+the\s+week\b/i, what: 'within the week' },
  { re: /\bstart(?:s|ing)?\s+(?:in|within)\s+(?:\d+|a\s+few|a\s+couple(?:\s+of)?)\s+(?:hours?|days?|weeks?)\b/i, what: 'start in N days' },
  { re: /\bwithin\s+(?:a\s+few|a\s+couple(?:\s+of)?)\s+(?:hours?|days?|weeks?)\b/i, what: 'within a few days' },
  { re: /\ba\s+couple(?:\s+of)?\s+days\b/i, what: 'a couple days' },
  { re: /\bconfirm(?:s|ing|ed)?\s+(?:your\s+schedule\s+)?(?:the\s+)?same\s+day\b/i, what: 'confirm same day' },
];

function startPromisesIn(text) {
  return START_TIME.filter(({ re }) => re.test(text)).map(({ what }) => what);
}

/** Split prose into sentences so a failure quotes the sentence, not the whole column. */
const sentences = (text) => (String(text).match(/[^.!?]+[.!?]+|[^.!?]+$/g) ?? [String(text)])
  .map((s) => s.trim()).filter(Boolean);

/**
 * Check A. A catalog area row's prose. Returns one finding per offending sentence, each with
 * the city, the field and the sentence - which is what a migration author needs to fix it.
 */
function scanRowProse(row) {
  const out = [];
  const fields = [['local_context', row.local_context]];
  (row.faqs ?? []).forEach((f, i) => fields.push([`faqs[${i}].a`, f?.a]));
  for (const [field, value] of fields) {
    if (typeof value !== 'string' || !value.trim()) continue;
    for (const sentence of sentences(value)) {
      const days = weekdaysIn(sentence);
      const starts = startPromisesIn(sentence);
      if (!days.length && !starts.length) continue;
      out.push({ slug: row.slug, field, sentence, why: [...days, ...starts].join(', ') });
    }
  }
  return out;
}

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'");
/** Same `<main>`-only, script-free reading as gates/city-pages.mjs. */
const strip = (h) => decode(h.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function mainHtmlOf(html) {
  const open = html.search(/<main\b[^>]*>/i);
  if (open < 0) return null;
  const start = html.indexOf('>', open) + 1;
  const end = html.lastIndexOf('</main>');
  return end > start ? html.slice(start, end) : null;
}

function ldJsonBlocks(html) {
  return [...String(html).matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
}

function stringsIn(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => stringsIn(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => stringsIn(v, out));
  return out;
}

const DAY_Q = /what days do you (service|visit|work)|which days do you (service|visit|work)/i;
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

/** What startDates() will actually offer: the area's route days, else schedule.service_days. */
function allowedDays(area, serviceDays = ALL_DAYS) {
  const route = (area.service_weekdays ?? []).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  return [...new Set(route.length ? route : serviceDays)];
}

/** Every Question/Answer pair in the page's JSON-LD, whatever block it sits in. */
function faqQuestions(value, out = []) {
  if (Array.isArray(value)) { value.forEach((v) => faqQuestions(v, out)); return out; }
  if (value && typeof value === 'object') {
    if (value['@type'] === 'Question' && typeof value.name === 'string') {
      const answer = value.acceptedAnswer?.text ?? value.suggestedAnswer?.[0]?.text ?? '';
      out.push({ name: value.name, answer: String(answer) });
    }
    Object.values(value).forEach((v) => faqQuestions(v, out));
  }
  return out;
}

/** Check B for one page. Shared by the live scan and every rendered negative control. */
function checkRenderedPage(area, html, serviceDays = ALL_DAYS) {
  const out = [];
  const allowed = new Set(allowedDays(area, serviceDays).map((n) => WEEKDAYS[n]));
  const main = mainHtmlOf(html);
  if (main === null) {
    out.push({ slug: area.slug, where: 'text', detail: 'no <main> region to read' });
  } else {
    for (const day of weekdaysIn(strip(main))) {
      if (!allowed.has(day)) out.push({ slug: area.slug, weekday: day, where: 'text' });
    }
  }
  const parsedLd = [];
  ldJsonBlocks(html).forEach((raw, i) => {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      out.push({ slug: area.slug, where: 'JSON-LD', detail: `block ${i + 1} is not JSON: ${e.message}` });
      return;
    }
    parsedLd.push(parsed);
    for (const text of stringsIn(parsed)) {
      for (const day of weekdaysIn(text)) {
        if (!allowed.has(day)) out.push({ slug: area.slug, weekday: day, where: 'JSON-LD' });
      }
    }
  });

  // The day question must answer with the row's days (or, for a city with no route, with what
  // startDates() really allows). Visible FAQ and FAQPage JSON-LD must carry the same answer.
  const dayQ = parsedLd.flatMap((o) => faqQuestions(o)).find((q) => DAY_Q.test(q.name));
  if (dayQ) {
    const answer = dayQ.answer.replace(/\s+/g, ' ').trim();
    const names = allowedDays(area, serviceDays).map((n) => WEEKDAYS[n]);
    const anyDay = allowed.size === 7 && /\b(any day|every day|seven days|all week)\b/i.test(answer);
    const missing = names.filter((d) => !new RegExp(`\\b${d}s?\\b`, 'i').test(answer));
    if (!anyDay && missing.length) {
      out.push({ slug: area.slug, where: 'FAQ', detail: `day answer does not name ${missing.join(', ')}: "${answer.slice(0, 100)}"` });
    }
    const visible = strip(main || '');
    if (answer && !visible.includes(answer)) {
      out.push({ slug: area.slug, where: 'FAQ', detail: 'visible FAQ answer differs from the JSON-LD answer' });
    }
  }
  return dedupe(out);
}

const dedupe = (findings) => {
  const seen = new Set();
  return findings.filter((f) => {
    const key = JSON.stringify(f);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/** Negative controls. Each calls the real detector against a planted fault. */
function runControls() {
  const rows = [];
  const ok = (name) => rows.push(['PASS', name]);
  const no = (name, why) => rows.push(['FAIL', name, why]);

  const ventura = { slug: 'ventura', service_weekdays: [2, 4] }; // Tuesday and Thursday
  const page = ({ text = '', ld = null } = {}) => `<!doctype html><html><head>${
    ld ? `<script type="application/ld+json">${JSON.stringify(ld)}</script>` : ''
  }</head><body><main><p>${text}</p></main></body></html>`;

  const fridayText = checkRenderedPage(ventura, page({ text: 'We are in Ventura on Friday.' }));
  fridayText.some((f) => f.weekday === 'Friday' && f.where === 'text')
    ? ok('rendered text naming Friday for Ventura (row days Tue/Thu) fails')
    : no('rendered text naming Friday for Ventura (row days Tue/Thu) fails', 'detector blind');

  const tuesdayText = checkRenderedPage(ventura, page({ text: 'We are in Ventura on Tuesday.' }));
  tuesdayText.length === 0
    ? ok('rendered text naming Tuesday for Ventura passes')
    : no('rendered text naming Tuesday for Ventura passes', JSON.stringify(tuesdayText));

  const rowDay = scanRowProse({ slug: 'ventura', local_context: 'Our crews visit every Tuesday.', faqs: [] });
  rowDay.length > 0
    ? ok('row prose naming Tuesday fails')
    : no('row prose naming Tuesday fails', 'detector blind');

  const rowClean = scanRowProse({
    slug: 'ventura',
    local_context: 'Our crews visit every week.',
    faqs: [{ a: 'Your day stays the same every week.' }],
  });
  rowClean.length === 0
    ? ok('clean row prose passes')
    : no('clean row prose passes', JSON.stringify(rowClean));

  const faqFriday = checkRenderedPage(ventura, page({
    text: 'We are in Ventura on Tuesday.',
    ld: {
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: [{
        '@type': 'Question',
        name: 'What days do you visit?',
        acceptedAnswer: { '@type': 'Answer', text: 'We can visit on Friday.' },
      }],
    },
  }));
  faqFriday.some((f) => f.weekday === 'Friday' && f.where === 'JSON-LD')
    ? ok('JSON-LD FAQ answer naming Friday for Ventura fails')
    : no('JSON-LD FAQ answer naming Friday for Ventura fails', 'detector blind');

  const faqLd = (q, a) => ({
    '@context': 'https://schema.org', '@type': 'FAQPage',
    mainEntity: [{ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } }],
  });

  const dayNoDay = checkRenderedPage(ventura, page({
    text: 'We will confirm your day when you book.',
    ld: faqLd('What days do you service Ventura?', 'We will confirm your day when you book.'),
  }));
  dayNoDay.some((f) => f.where === 'FAQ' && /day answer does not name/.test(f.detail))
    ? ok('a day question with no day in its answer fails')
    : no('a day question with no day in its answer fails', JSON.stringify(dayNoDay));

  const dayOk = checkRenderedPage(ventura, page({
    text: 'We run Ventura routes on Tuesday and Thursday.',
    ld: faqLd('What days do you service Ventura?', 'We run Ventura routes on Tuesday and Thursday.'),
  }));
  dayOk.length === 0
    ? ok('a day answer naming the row days passes')
    : no('a day answer naming the row days passes', JSON.stringify(dayOk));

  const malibu = { slug: 'malibu', service_weekdays: [] };
  const emptyAnswer = 'We can schedule Malibu visits on any day of the week, weekends included.';
  const emptyAny = checkRenderedPage(malibu, page({
    text: emptyAnswer,
    ld: faqLd('What days do you service Malibu?', emptyAnswer),
  }), [0, 1, 2, 3, 4, 5, 6]);
  emptyAny.length === 0
    ? ok('an empty-route city saying "any day of the week" passes (the engine allows all seven)')
    : no('an empty-route city saying "any day of the week" passes (the engine allows all seven)', JSON.stringify(emptyAny));

  const emptyNoDay = checkRenderedPage(malibu, page({
    text: 'We will confirm your day when you book.',
    ld: faqLd('What days do you service Malibu?', 'We will confirm your day when you book.'),
  }), [0, 1, 2, 3, 4, 5, 6]);
  emptyNoDay.some((f) => f.where === 'FAQ')
    ? ok('an empty-route city with no day allowance in its answer fails')
    : no('an empty-route city with no day allowance in its answer fails', 'detector blind');

  const hiddenAnswer = checkRenderedPage(ventura, page({
    text: 'Something else entirely.',
    ld: faqLd('What days do you service Ventura?', 'We run Ventura routes on Tuesday and Thursday.'),
  }));
  hiddenAnswer.some((f) => f.where === 'FAQ' && /visible FAQ answer differs/.test(f.detail))
    ? ok('a JSON-LD day answer that is not visible on the page fails')
    : no('a JSON-LD day answer that is not visible on the page fails', JSON.stringify(hiddenAnswer));

  return rows;
}

const args = new Set(process.argv.slice(2));
const SELF_TEST = args.has('--self-test');

const controlRows = runControls();
const blind = controlRows.filter(([status]) => status === 'FAIL');
for (const [status, name, why] of controlRows) {
  console.log(`  ${status}  negative control: ${name}${why ? ` — ${why}` : ''}`);
}
console.log(blind.length
  ? `  negative controls: BLIND on ${blind.map(([, name]) => name).join(', ')}`
  : `  negative controls: all ${controlRows.length} fire`);

if (SELF_TEST) {
  console.log(blind.length
    ? `FAIL ${blind.length} negative control(s) did not fire`
    : `PASS ${controlRows.length}/${controlRows.length} negative controls`);
  process.exit(blind.length ? 1 : 0);
}

if (!existsSync(DIST)) {
  console.log('FAIL — no dist/areas. Run `npm run build` first.');
  process.exit(1);
}
if (!existsSync(CATALOG)) {
  console.log(`FAIL — ${CATALOG} is missing. Run node scripts/pull-catalog.mjs first.`);
  process.exit(1);
}

const catalog = JSON.parse(readFileSync(CATALOG, 'utf8'));
const areas = catalog.areas ?? [];
const serviceDays = Array.isArray(catalog.settings?.['schedule.service_days'])
  ? catalog.settings['schedule.service_days'] : [0, 1, 2, 3, 4, 5, 6];
const rowFindings = [];
const renderFindings = [];

// A. The rows - the static proof the migration ran and the snapshot was refreshed.
for (const area of areas) {
  for (const f of scanRowProse(area)) {
    rowFindings.push(`${f.slug} ${f.field} [${f.why}] — "${f.sentence}"`);
  }
}

// B. The rendered pages - text and every ld+json string, against the row's route days.
const rendered = new Set(readdirSync(DIST, { withFileTypes: true })
  .filter((d) => d.isDirectory()).map((d) => d.name));
const catalogSlugs = new Set(areas.map((a) => a.slug));
let ldBlocks = 0;
for (const area of areas) {
  const file = `${DIST}/${area.slug}/index.html`;
  if (!rendered.has(area.slug) || !existsSync(file)) {
    renderFindings.push(`${area.slug}: catalog area has no rendered page (${file})`);
    continue;
  }
  const html = readFileSync(file, 'utf8');
  ldBlocks += ldJsonBlocks(html).length;
  for (const f of checkRenderedPage(area, html, serviceDays)) {
    renderFindings.push(f.detail
      ? `${f.slug}: ${f.where} — ${f.detail}`
      : `${f.slug}: ${f.weekday} named in ${f.where} — not in service_weekdays [${(area.service_weekdays ?? []).join(',')}]`);
  }
}
for (const slug of rendered) {
  if (!catalogSlugs.has(slug)) renderFindings.push(`${slug}: rendered page has no catalog row`);
}
if (!areas.length) rowFindings.push(`${CATALOG}: no area rows`);

console.log(`  scanned: ${areas.length} area rows, ${rendered.size} rendered pages, ${ldBlocks} ld+json blocks`);
console.log(`  rows: ${rowFindings.length} finding(s); rendered: ${renderFindings.length} finding(s)`);
for (const f of rowFindings.slice(0, 30)) console.log(`    ${f}`);
if (rowFindings.length > 30) console.log(`    ... and ${rowFindings.length - 30} more row finding(s)`);
for (const f of renderFindings.slice(0, 30)) console.log(`    ${f}`);
if (renderFindings.length > 30) console.log(`    ... and ${renderFindings.length - 30} more rendered finding(s)`);

const total = rowFindings.length + renderFindings.length;
const pass = !blind.length && total === 0;
console.log(pass
  ? 'PASS 0 weekday or start-time promises outside the row'
  : `FAIL ${total} weekday/start-time finding(s)${blind.length ? `, ${blind.length} blind control(s)` : ''}`);
process.exit(pass ? 0 : 1);
