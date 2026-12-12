# tools/weekly — the weekly measurement loop in CI

One command reads the week's Search Console, GA4, site SQL, AI-answer census and Maps grid, compares each
number with the frozen 2026-12-11 baseline, and writes one dated report. It is the CI copy of the runner
that lived in the plan folder (`scripts/weekly/`); the plan folder keeps the research notes, this copy runs
on GitHub Actions.

## What runs

| Surface | Source | Needs |
|---|---|---|
| `gsc`, `ga4` | Search Console + GA4 APIs (`export_baseline.py`) | `GOOGLE_ACCESS_TOKEN` (Actions) or gcloud impersonation (laptop) |
| `gsc` URL inspection | `url_inspect.py`, one row per sitemap URL | same token |
| `sql` | `scripts/sql-read.mjs` in this repo, read-only transaction | `DATABASE_URL` |
| `census` | 40-prompt basket × engines through the `treg` CLI | `treg login --token` |
| `geogrid` | 7×7 Maps grid per city × query through the `treg` CLI | same |

A surface whose prerequisite is missing is **skipped with the reason in the report**, never faked as zero.
Cost is checked against `--budget` (default USD 1.50) before any paid call; `--yes` overrides.

## Local run

```bash
python3 tools/weekly/run.py --date 2026-12-18 --dry-run          # plan + estimate, no calls
python3 tools/weekly/run.py --date 2026-12-18 --skip census,geogrid
python3 tools/weekly/run.py --date 2026-12-18                    # full loop
```

The laptop path uses `gcloud auth print-access-token --impersonate-service-account=…` exactly as before.
With `GOOGLE_ACCESS_TOKEN` set (the Actions path), that env var wins and gcloud is not called.

## CI

`.github/workflows/weekly-measure.yml` runs Mondays 14:00 UTC and on `workflow_dispatch` (optional `date`
and `budget` inputs). It:

1. signs in to Google with Workload Identity Federation (`google-github-actions/auth@v2`, no key file),
   scopes `webmasters.readonly` and `analytics.readonly`;
2. installs the `treg` CLI from PyPI (`tools-registry[proxy]`) and signs in with `TREG_TOKEN`;
3. runs the loop with `DATABASE_URL` from repo secrets and a USD 1.50 cap;
4. publishes `data/weekly/<date>/` and the report to the **private** repo
   `benamtech/scoopdogg-measurements` over SSH (write deploy key `MEASUREMENTS_DEPLOY_KEY`), never to this
   public repo and never as a public artifact;
5. fails the job when any surface in `status.json` is `failed`.

Secrets: `TREG_TOKEN`, `DATABASE_URL`, `MEASUREMENTS_DEPLOY_KEY`. Permissions: `id-token: write` (WIF) and
`contents: read` (the site repo). The job refuses to run on forks.

### Smoke run
`gh workflow run weekly-measure.yml -f smoke=true` runs one prompt, one run, one city and one query (about USD 0.07-0.12)
into `data/weekly/smoke-<date>/` and `reports/weekly-smoke-<date>.md` in the private repo, with a banner saying it is not a
weekly reading. Anything that reads weeks (`data/weekly/*/metrics.csv`) must skip `smoke-*` directories.

## Baselines

`tools/weekly/baseline/` is the frozen 2026-12-11 snapshot the report compares against. The census baseline
is a **derived, PII-free summary** — `{engine, prompt_id, ok, mentions, first}` per answer — not the raw AI
answer text (which carries third-party phone numbers). `report.py` uses the booleans when present and parses
a live census row otherwise. `WEEKLY_BASELINE=<dir>` points the report at a newer freeze.

Files:

- `gsc_date.jsonl`, `ga4_channel_month.jsonl`
- `lead/url_inspection.jsonl`, `lead/funnel_sequences.jsonl`
- `s2/answers.jsonl` (derived summary), `s3/grid_summary.json`

The revenue/subscription baseline (`db_summary.md`) is **not** in this public repo; it lives in the private
measurements repo. The report prints this week's counts and says "baseline absent" for the revenue comparison.

## Output

- `data/weekly/<date>/` — raw responses, `status.json`, `spend.jsonl`, `metrics.csv`
- `reports/weekly-<date>.md` — the report, published to the private measurements repo
