#!/usr/bin/env python3
"""The weekly measurement loop: one command, one dated report (WORKPLAN 9.1, card b4).

    python3 tools/weekly/run.py --date 2026-12-18
    python3 tools/weekly/run.py --date 2026-12-18 --skip gsc,ga4,sql
    python3 tools/weekly/run.py --date 2026-12-18 --dry-run      # plan + cost, no calls

WHAT IT WRITES
  data/weekly/<date>/            every raw response, the merged spend, status.json
  reports/weekly-<date>.md       the report (one table per surface)
  data/weekly/<date>/metrics.csv one row per metric

WHY A RUNNER AND NOT A NOTEBOOK. The loop's whole value is that a number is read against the
same number last week and against the frozen baseline, not against memory. So every surface
writes into a dated directory, a surface that cannot run says why, and the report is generated
from those files rather than typed.

WHAT IT REUSES, AND WHY IT DOES NOT REWRITE THEM
  tools/weekly/export_baseline.py   GSC + GA4 (GOOGLE_ACCESS_TOKEN, else gcloud impersonation)
  tools/weekly/url_inspect.py       GSC URL Inspection, one row per sitemap URL (same token)
  scripts/sql-read.mjs         read-only SQL in the site repo (needs the DB env)
  tools/weekly/census.py     a COPY of scripts/s2/census.py: the original hardcodes data/s2
                               and the brief says copy, do not edit. Same engines and parser.
  tools/weekly/geogrid.py    7x7 Maps grid at ll=@lat,lon,12z via litescrape

COST (measured 2026-12-11, treg catalog; the cap for this card is USD 1.50)
  census 40 prompts x 2 runs x (chatgpt .0028, gemini/aimode/bingaimode .0024, aio .00015,
  pplx .005861) = USD 1.2809; claude on the 2 fidelity prompts (p01, p03) x 1 run = USD 0.049;
  geogrid 6 cities x 2 queries x 49 points x .00015 = USD 0.0882. Total estimate USD 1.4181.
  Claude is a fidelity row, not a full basket: 40 prompts x 2 runs of Claude alone is USD 1.96,
  which is why s2 measured it on 2 prompts. The estimate is checked against --budget before
  anything is called; --yes overrides.
"""
import argparse
import datetime as dt
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time

PLAN = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
# In the repo this file lives at tools/weekly/run.py, so PLAN is the site repo itself and the
# SQL reader is scripts/sql-read.mjs in the same checkout. The laptop copy passed --repo.
REPO_DEFAULT = os.environ.get("WEEKLY_REPO") or PLAN

# treg catalog prices, 2026-12-11. Claude is the MEAN actually charged in s2 ($0.0959 over 2
# calls = $0.048), not the catalog median: the estimate must not run under the cap by accident.
PRICES = {"chatgpt": 0.0028, "gemini": 0.0024, "aimode": 0.0024, "bingaimode": 0.0024,
          "aio": 0.00015, "pplx": 0.005861, "claude": 0.048}
APP_ENGINES = "chatgpt,gemini,aimode,bingaimode,aio,pplx"
CLAUDE_IDS = "p01,p03"
GEO_CITIES = 6
GEO_QUERIES = 2
GEO_POINTS = 49
GEO_PRICE = 0.00015
BUDGET = 1.50

SURFACES = ("gsc", "ga4", "sql", "census", "geogrid")


KEEP_ENV = ("PATH", "HOME", "LANG", "LC_ALL", "TZ", "TERM", "USER", "LOGNAME", "SHELL", "TMPDIR",
            "WEEKLY_BASELINE", "LD_LIBRARY_PATH")


def base_env():
    """The environment a treg child needs, and nothing else: no DATABASE_URL, no Google token."""
    env = {k: os.environ[k] for k in KEEP_ENV if k in os.environ}
    env.update({k: v for k, v in os.environ.items() if k.startswith("LC_")})
    return env


def env_with(**values):
    env = base_env()
    env.update({k: v for k, v in values.items() if v})
    return env


def sh(cmd, timeout=1800, cwd=PLAN, env=None):
    """Run a command, return (rc, stdout, stderr). Never raises on a non-zero exit.
    `env` is explicit at every call site: production secrets go only to the child that needs them."""
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, cwd=cwd,
                           env=env if env is not None else os.environ)
        return r.returncode, r.stdout, r.stderr
    except subprocess.TimeoutExpired as e:
        return -1, e.stdout or "", f"timeout after {timeout}s"
    except Exception as e:  # missing binary, permissions
        return -1, "", str(e)


def tail(text, n=400):
    text = (text or "").strip()
    return text[-n:] if text else ""


def read_jsonl(path):
    if not os.path.exists(path):
        return []
    rows = []
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def has_lead_token():
    """GSC/GA4 auth: the GitHub Actions access token when present, else the laptop's gcloud
    impersonation. Detect before calling: the exporter otherwise fails deep inside gcloud with a
    traceback, which reads like a bug."""
    if os.environ.get("GOOGLE_ACCESS_TOKEN"):
        return True, ""
    if not shutil.which("gcloud"):
        return False, "gcloud is not installed in this sandbox"
    rc, _, err = sh(["gcloud", "auth", "print-access-token",
                     "--impersonate-service-account=search-console@amtech-search-console.iam.gserviceaccount.com",
                     "--scopes=https://www.googleapis.com/auth/webmasters.readonly,https://www.googleapis.com/auth/analytics.readonly"],
                    timeout=45)
    if rc != 0:
        # One line, not the whole gcloud lecture: the reason lands in a table cell.
        first = next((line.strip() for line in (err or "").splitlines()
                      if line.strip() and not line.strip().startswith("WARNING")), "no detail")
        return False, "needs lead token (gcloud impersonation refused: " + first[:160] + ")"
    return True, ""


def has_db_env(repo):
    if os.environ.get("DATABASE_URL") or os.environ.get("PGHOST"):
        return True, ""
    envfile = os.path.join(repo, ".env.local")
    if os.path.exists(envfile):
        # Another seat's checkout can be readable-but-not-openable; a permission error is a
        # missing prerequisite, not a crash in the weekly job.
        try:
            text = open(envfile, errors="replace").read()
        except OSError as e:
            return False, f"needs DB env (cannot read {envfile}: {e.strerror})"
        if re.search(r"^\s*(DATABASE_URL|PGHOST)\s*=", text, re.M):
            return True, ""
    return False, "needs DB env (DATABASE_URL or PGHOST in the environment or the site repo's .env.local)"


def estimate(args):
    prompts = len(json.load(open(os.path.join(PLAN, "tools/weekly/basket.json"))))
    if args.smoke:
        prompts = min(prompts, args.smoke)
    app = [e for e in args.engines.split(",") if e]
    runs = 1 if args.smoke else args.runs
    claude = [x for x in (args.claude_ids or "").split(",") if x]
    census = prompts * runs * sum(PRICES.get(e, 0) for e in app)
    census += len(claude) * (1 if args.smoke else args.claude_runs) * PRICES["claude"]
    cities = 1 if args.smoke else len([c for c in args.cities.split(",") if c])
    queries = 1 if args.smoke else len([q for q in args.queries.split("|") if q])
    geo = cities * queries * GEO_POINTS * GEO_PRICE
    return {"census": round(census, 4), "geogrid": round(geo, 4), "total": round(census + geo, 4),
            "prompts": prompts, "runs": runs, "claude_calls": len(claude) * (1 if args.smoke else args.claude_runs)}


def main():
    ap = argparse.ArgumentParser(
        description="One command, one weekly report: GSC, GA4, the site's funnel and payments, the AI census, the Maps geogrid.",
        epilog="Surfaces: gsc, ga4, sql, census, geogrid. A surface whose prerequisite is missing "
               "(lead token, DB env) is SKIPPED with the reason in the report, never faked as zero. "
               "Cost is checked against --budget before any paid call; --yes overrides.")
    ap.add_argument("--date", required=True, help="the week's label, YYYY-MM-DD (the run covers the 7 days before it)")
    ap.add_argument("--skip", action="append", default=[], help="surface to skip; repeatable or comma-separated (gsc,ga4,sql,census,geogrid)")
    ap.add_argument("--budget", type=float, default=BUDGET, help=f"USD cap for this run (default {BUDGET})")
    ap.add_argument("--yes", action="store_true", help="run even when the estimate exceeds --budget")
    ap.add_argument("--dry-run", action="store_true", help="print the plan and the estimate; make no calls and write nothing")
    ap.add_argument("--out", help="output dir (default data/weekly/<date>)")
    ap.add_argument("--report", help="report path (default reports/weekly-<date>.md)")
    ap.add_argument("--repo", default=os.environ.get("WEEKLY_REPO", REPO_DEFAULT), help="the site repo that has scripts/sql-read.mjs")
    ap.add_argument("--engines", default=APP_ENGINES, help="census engines (default the 6 app surfaces)")
    ap.add_argument("--runs", type=int, default=2, help="census runs per prompt (default 2)")
    ap.add_argument("--claude-ids", default=CLAUDE_IDS, help="prompt ids for the Claude fidelity row (default p01,p03; empty string to skip)")
    ap.add_argument("--claude-runs", type=int, default=1, help="runs for the Claude fidelity row (default 1)")
    ap.add_argument("--cities", default="ventura,oxnard,camarillo,simi-valley,thousand-oaks,santa-barbara", help="geogrid city slugs")
    ap.add_argument("--queries", default="pooper scooper service|dog poop removal", help="geogrid queries, pipe-separated")
    ap.add_argument("--workers", type=int, default=6, help="census workers (default 6)")
    ap.add_argument("--geo-workers", type=int, default=4, help="geogrid workers (default 4; 429s are retried)")
    ap.add_argument("--resume", action="store_true", help="reuse raw files already in the run dir")
    ap.add_argument("--smoke", type=int, metavar="N", help="cheap end-to-end check: first N prompts, 1 run, 1 city, 1 query")
    args = ap.parse_args()

    try:
        dt.date.fromisoformat(args.date)
    except ValueError:
        sys.exit(f"--date must be YYYY-MM-DD, got {args.date!r}")
    skip = {s.strip() for item in args.skip for s in item.split(",") if s.strip()}
    unknown = skip - set(SURFACES)
    if unknown:
        sys.exit(f"unknown --skip value(s): {', '.join(sorted(unknown))} (known: {', '.join(SURFACES)})")

    if not math.isfinite(args.budget) or args.budget <= 0 or args.budget > BUDGET:
        sys.exit(f"[weekly] ABORT: --budget must be a finite number in (0, {BUDGET:.2f}], got {args.budget!r}")

    out = args.out or os.path.join(PLAN, "data", "weekly", args.date)
    report = args.report or os.path.join(PLAN, "reports", f"weekly-{args.date}.md")
    est = estimate(args)

    print(f"[weekly] {args.date}  ->  {os.path.relpath(out, PLAN)}")
    print(f"[weekly] plan: census {est['prompts']} prompts x {est['runs']} runs (+{est['claude_calls']} Claude calls), "
          f"geogrid {'1 city x 1 query' if args.smoke else f'{GEO_CITIES} cities x {GEO_QUERIES} queries'} x {GEO_POINTS} points")
    print(f"[weekly] estimate: census ${est['census']:.4f} + geogrid ${est['geogrid']:.4f} = ${est['total']:.4f} (budget ${args.budget:.2f})")
    if est["total"] > args.budget and not args.yes:
        sys.exit(f"[weekly] ABORT: estimate ${est['total']:.4f} exceeds the ${args.budget:.2f} cap. "
                 "Reduce --runs/--engines, raise --budget, or pass --yes.")
    if args.dry_run:
        for s in SURFACES:
            print(f"[weekly]   {s:8s} {'skip' if s in skip else 'run'}")
        print("[weekly] dry run: nothing called, nothing written")
        return

    os.makedirs(out, exist_ok=True)
    os.makedirs(os.path.dirname(report), exist_ok=True)
    started = dt.datetime.now(dt.timezone.utc).isoformat()
    status_path = os.path.join(out, "status.json")
    prior = {}
    if os.path.exists(status_path):
        try:
            prior = json.load(open(status_path))
        except (OSError, ValueError):
            prior = {}
    status = {"date": args.date, "started_at": prior.get("started_at") or started,
              "budget_usd": args.budget, "estimate_usd": est,
              "surfaces": dict(prior.get("surfaces") or {})}
    status["reruns"] = list(prior.get("reruns") or []) + [{"started_at": started}]

    def files_for(surface):
        """Whether this surface's files exist, so a skipped rerun can keep a prior ran reading."""
        if surface == "gsc":
            return (os.path.exists(os.path.join(out, "gsc-ga4", "gsc_date.jsonl"))
                    or os.path.exists(os.path.join(out, "url_inspection.jsonl")))
        if surface == "ga4":
            return os.path.exists(os.path.join(out, "gsc-ga4", "ga4_channel_month.jsonl"))
        if surface == "sql":
            d = os.path.join(out, "sql")
            return os.path.isdir(d) and any(f.endswith(".jsonl") for f in os.listdir(d))
        if surface == "census":
            return os.path.exists(os.path.join(out, "census", "answers.jsonl"))
        if surface == "geogrid":
            return os.path.exists(os.path.join(out, "geogrid", "grid_stats.json"))
        return False

    def mark(surface, state, **extra):
        prev = status["surfaces"].get(surface) or {}
        if state == "skipped" and prev.get("status") == "ran" and files_for(surface):
            status["surfaces"][surface] = {**prev, "reused": True,
                                           "kept_from": prev.get("started_at") or status.get("started_at")}
            print(f"[weekly] {surface:8s} ran (reused from {status['surfaces'][surface]['kept_from']})")
            return
        status["surfaces"][surface] = {"status": state, "started_at": started, **extra}
        print(f"[weekly] {surface:8s} {state}" + (f" — {extra.get('reason')}" if extra.get("reason") else ""))

    # ---- GSC + GA4: one exporter writes both, so they share one prerequisite ------------------
    if "gsc" in skip or "ga4" in skip:
        for s in ("gsc", "ga4"):
            if s in skip:
                mark(s, "skipped", reason="--skip")
        run_exports = False
    else:
        ok, why = has_lead_token()
        run_exports = ok
        if not ok:
            mark("gsc", "skipped", reason=why)
            mark("ga4", "skipped", reason=why)
    google_env = env_with(GOOGLE_ACCESS_TOKEN=os.environ.get("GOOGLE_ACCESS_TOKEN"))
    if run_exports:
        dest = os.path.join(out, "gsc-ga4")
        rc, so, se = sh([sys.executable, "tools/weekly/export_baseline.py", dest], timeout=1800, env=google_env)
        expected = [os.path.join(dest, "gsc_date.jsonl"), os.path.join(dest, "ga4_channel_month.jsonl")]
        empty = [os.path.basename(p) for p in expected if not os.path.exists(p) or os.path.getsize(p) == 0]
        if rc != 0:
            mark("gsc", "failed", reason=tail(se))
            mark("ga4", "failed", reason=tail(se))
        elif empty:
            mark("gsc", "failed", reason="empty export: " + ", ".join(empty))
            mark("ga4", "failed", reason="empty export: " + ", ".join(empty))
        else:
            mark("gsc", "ran", files=sorted(f for f in os.listdir(dest) if f.startswith("gsc_")))
            mark("ga4", "ran", files=sorted(f for f in os.listdir(dest) if f.startswith("ga4_")))
        rc, so, se = sh([sys.executable, "tools/weekly/url_inspect.py", os.path.join(out, "url_inspection.jsonl")],
                        timeout=1800, env=google_env)
        status["surfaces"].setdefault("gsc", {})
        status["surfaces"]["gsc"]["url_inspection"] = "ran" if rc == 0 else "failed"
        if rc != 0:
            status["surfaces"]["gsc"]["url_inspection_error"] = tail(se)

    # ---- the site's own funnel, leads, payments (read-only SQL) -------------------------------
    if "sql" in skip:
        mark("sql", "skipped", reason="--skip")
    else:
        ok, why = has_db_env(args.repo)
        if not ok:
            mark("sql", "skipped", reason=why)
        elif not os.path.exists(os.path.join(args.repo, "scripts/sql-read.mjs")):
            mark("sql", "skipped", reason=f"no scripts/sql-read.mjs under {args.repo}")
        else:
            lo = f"'{args.date}'::date - 7"
            hi = f"'{args.date}'::date"
            queries = {
                # 'gate' and 'gate-retro' are verifier walks (server/lib/funnel.ts); the baseline
                # counts the same exclusion, so a week's number is comparable to it.
                "funnel": ("select step, count(*)::int as n from funnel_sessions "
                           f"where started_at >= {lo} and started_at < {hi} "
                           "and coalesce(source,'') not in ('gate','gate-retro') group by step order by n desc"),
                "leads": ("select count(*)::int as n from leads "
                          f"where created_at >= {lo} and created_at < {hi} and email not ilike '%amtech%'"),
                "payments": ("select count(*)::int as n, coalesce(sum(amount_cents),0)::int as cents "
                             "from payments where state='succeeded' and kind='charge' "
                             f"and created_at >= {lo} and created_at < {hi}"),
                "subscriptions": "select state, count(*)::int as n from subscriptions group by state order by state",
            }
            os.makedirs(os.path.join(out, "sql"), exist_ok=True)
            failed = []
            for name, sql in queries.items():
                sql_env = env_with(DATABASE_URL=os.environ.get("DATABASE_URL"),
                                   PGHOST=os.environ.get("PGHOST"), PGUSER=os.environ.get("PGUSER"),
                                   PGPASSWORD=os.environ.get("PGPASSWORD"), PGDATABASE=os.environ.get("PGDATABASE"))
                rc, so, se = sh(["node", "scripts/sql-read.mjs", sql], cwd=args.repo, timeout=120, env=sql_env)
                if rc != 0:
                    failed.append(f"{name}: failed (exit {rc})")
                    continue
                with open(os.path.join(out, "sql", f"{name}.jsonl"), "w") as f:
                    f.write(so)
            mark("sql", "failed" if failed else "ran", reason="; ".join(failed) or None)

    # ---- AI census ---------------------------------------------------------------------------
    if "census" in skip:
        mark("census", "skipped", reason="--skip")
    else:
        cdest = os.path.join(out, "census")
        runs = 1 if args.smoke else args.runs
        prompts = os.path.join(PLAN, "tools/weekly/basket.json")
        if args.smoke:
            # A smoke run needs a basket prefix; write it inside the run dir, not over the frozen one.
            basket = json.load(open(prompts))[: args.smoke]
            prompts = os.path.join(cdest, "basket-smoke.json")
            os.makedirs(cdest, exist_ok=True)
            json.dump(basket, open(prompts, "w"))
        engines = args.engines if not args.smoke else args.engines
        cmd = [sys.executable, "tools/weekly/census.py", "--out", cdest, "--prompts", prompts,
               "--engines", engines, "--runs", str(runs), "--workers", str(args.workers)]
        if args.resume:
            cmd.append("--resume")
        rc, so, se = sh(cmd, timeout=3600, env=base_env())
        claude_ok = True
        if args.claude_ids:
            ccmd = [sys.executable, "tools/weekly/census.py", "--out", cdest, "--prompts", prompts,
                    "--engines", "claude", "--runs", str(1 if args.smoke else args.claude_runs),
                    "--workers", "2", "--ids", args.claude_ids]
            if args.resume:
                ccmd.append("--resume")
            crc, cso, cse = sh(ccmd, timeout=1800, env=base_env())
            claude_ok = crc == 0
        if rc != 0:
            mark("census", "failed", reason=tail(se))
        elif not claude_ok:
            mark("census", "failed", reason="app surfaces ok; claude row failed: " + tail(cse, 200))
        else:
            rows = read_jsonl(os.path.join(cdest, "answers.jsonl"))
            ok = sum(1 for r in rows if r.get("ok"))
            if ok == 0:
                mark("census", "failed", reason="0 ok answers (every treg call failed)")
            else:
                mark("census", "ran", answers=len(rows), ok=ok)

    # ---- geogrid -----------------------------------------------------------------------------
    # Claude's charge varies (catalog p90 $0.056, max $0.29 against a $0.048 estimate), so the
    # estimate alone cannot guarantee the cap. Read what the census actually charged before
    # starting the grid; the grid is the cheap surface and the one to drop.
    spent = sum(float(r.get("usd") or 0) for r in read_jsonl(os.path.join(out, "census", "spend.jsonl")))
    cities_n = 1 if args.smoke else len([c for c in args.cities.split(",") if c])
    queries_n = 1 if args.smoke else len([q for q in args.queries.split("|") if q])
    geo_est = cities_n * queries_n * GEO_POINTS * GEO_PRICE
    if "geogrid" in skip:
        mark("geogrid", "skipped", reason="--skip")
    elif spent + geo_est > args.budget or spent > args.budget:
        # --yes overrides the pre-run estimate, never the hard cap: the grid is the surface to drop.
        mark("geogrid", "skipped",
             reason=f"census ${spent:.4f} + grid ${geo_est:.4f} would exceed the ${args.budget:.2f} cap")
    else:
        gdest = os.path.join(out, "geogrid")
        cities = "ventura" if args.smoke else args.cities
        queries = "pooper scooper service" if args.smoke else args.queries
        gcmd = [sys.executable, "tools/weekly/geogrid.py", "--out", gdest, "--workers", str(args.geo_workers),
                "--cities", cities, "--queries", queries]
        if args.resume:
            gcmd.append("--resume")
        rc, so, se = sh(gcmd, timeout=5400, env=base_env())
        if rc != 0:
            mark("geogrid", "failed", reason=tail(se))
        else:
            stats = os.path.join(gdest, "grid_stats.json")
            cells = json.load(open(stats)).get("cells", []) if os.path.exists(stats) else []
            mark("geogrid", "ran", cells=len(cells))

    # ---- merged spend + status + report ------------------------------------------------------
    spend = []
    for surface in ("census", "geogrid"):
        for row in read_jsonl(os.path.join(out, surface, "spend.jsonl")):
            spend.append({"ts": row.get("ts"), "surface": surface, "item": row.get("item"),
                          "usd": float(row.get("usd") or 0)})
    with open(os.path.join(out, "spend.jsonl"), "w") as f:
        for row in spend:
            f.write(json.dumps(row) + "\n")
    total = round(sum(r["usd"] for r in spend), 4)
    status.update({"finished_at": dt.datetime.now(dt.timezone.utc).isoformat(), "spend_usd": total})
    json.dump(status, open(os.path.join(out, "status.json"), "w"), indent=1)

    rc, so, se = sh([sys.executable, "tools/weekly/report.py", "--dir", out, "--out", report,
                     "--date", args.date], timeout=600, env=base_env())
    if rc != 0:
        print(f"[weekly] report FAILED: {tail(se)}")
    def rel(path):
        # A --out under /tmp is a smoke run; show it as given rather than as ../../../tmp.
        return os.path.relpath(path, PLAN) if os.path.abspath(path).startswith(PLAN + os.sep) else path

    over = total > args.budget
    print(f"[weekly] spend ${total:.4f} of ${args.budget:.2f}; report {rel(report)}")
    print(f"[weekly] status {rel(os.path.join(out, 'status.json'))}")
    if over:
        print(f"[weekly] FAIL: spend ${total:.4f} exceeds the ${args.budget:.2f} cap")
    return 0 if rc == 0 and not over else 1


if __name__ == "__main__":
    sys.exit(main())
