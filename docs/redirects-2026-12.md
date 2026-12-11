# Legacy redirects, December 2026

Old-site URLs that still earn Google impressions and were 404ing on production, measured
2026-12-11 from the GSC page export (`data/baseline/gsc_page.jsonl` in the 2026-12-11
SCOOPDOGG-SEARCH plan folder). All four are `permanent: true` (308) in `vercel.json`.

| Source | Impressions | Clicks | Target | Why |
|--------|------------:|-------:|--------|-----|
| `/menu` | 4,204 | 14 | `/` | `/` owns the generic cleanup cluster this URL ranked for, so the home page is the closest true answer. |
| `/weekly-service-pricing` | 612 | 1 | `/services/weekly-pooper-scooper-service` | It carried cost queries; the weekly plan page is the exact equivalent and states the price. |
| `/home` | 56 | 0 | `/` | `/` owns the generic cleanup cluster this URL ranked for, so the home page is the closest true answer. |
| `/terms-and-conditions` | 257 | 2 | `/privacy` | No terms page is published; `/privacy` is the only legal page, so it is the only honest destination. |

Totals: 5,129 impressions, 17 clicks. The manifest in `gates/legacy-redirects.json` is the
source of truth these rows are checked against.

`node gates/predecessor-redirects.mjs` now enforces three things. Check 1 resolves every URL in
`gates/predecessor-routes.json` through the ordered `vercel.json` rules and requires the result
to exist in `dist/`; check 2 requires an `/areas/<city>/...` source to keep `<city>` in its
destination; check 3 requires every source in `gates/legacy-redirects.json` to have a
`permanent: true` rule to exactly the recorded destination and to arrive there in exactly one
hop, with that destination present in `dist/`. A chain, a later broad rule that wins the match,
a missing rule, a dropped `permanent` flag or a missing target page each fail check 3, and its
negative controls plant a two-hop chain and prove the detector rejects it. Run it after a build,
from the repo root:

```sh
npm run build
node gates/predecessor-redirects.mjs
```

The gate exits non-zero on any failure, so it can run in CI beside the other `gates/*.mjs`
scripts.
