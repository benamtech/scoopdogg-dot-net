#!/usr/bin/env python3
"""Weekly geogrid: a 7x7 Google Maps grid per city x query through treg litescrape.

One grid = 49 point queries at `ll=@lat,lon,12z`; i = row*7+col, row 0 = southmost.
For each point the script finds Scoop Dogg in the results and records its 1-based rank
(null when it is not in that point's results).

WHY LITESCRAPE AND WHY 49 POINTS. s3 measured 2026-12-11: `litescrape.google.serp.maps`
answered 49/49 calls at USD 0.00015 each (USD 0.00735 per city grid), while the routed
`treg.google.serp.maps` ignores `ll` (two coordinates returned byte-identical output), so
it cannot produce a grid. Zoom 12 is the baseline's zoom: rank is zoom-sensitive, and the
weekly series must stay comparable to `data/s3/raw/vet/geogrid/`.

WHAT IT WRITES (the frozen contract run.py/report.py read)
  <out>/grid_stats.json    generated_at, grid{size,dlat,dlon,zoom}, queries, cities, cells, spend_usd
  <out>/grid_summary.json  one row per point: city, query, i, lat, lon, rank, n, top
  <out>/points/<city-slug>__<query-slug>/<i>.json   the raw treg response body per point
  <out>/spend.jsonl        one row per point fetch: ts, lane "weekly", item, usd, surface
                           "geogrid", city, query, point

Re-runnable: --resume skips a point whose raw file exists and parses.
  python3 scripts/weekly/geogrid.py --out data/weekly/2026-12-18/geogrid --dry-run
  python3 scripts/weekly/geogrid.py --out data/weekly/2026-12-18/geogrid --workers 3
  python3 scripts/weekly/geogrid.py --out data/weekly/2026-12-18/geogrid --cities ventura --queries "pooper scooper service" --resume

A response with no results is a valid point (rank null), not an error. A call that still
fails after 3 attempts is left without a point file so --resume retries exactly that point.
"""
import argparse
import concurrent.futures as cf
import datetime as dt
import json
import os
import re
import subprocess
import sys
import threading
import time

PLAN = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

ENDPOINT = "litescrape.google.serp.maps"
# Measured 2026-12-11 on this endpoint: every successful call charged USD 0.00015
# (49 calls = USD 0.00735, s3 lane). Used only for --dry-run; the ledger uses stderr.
PRICE = 0.00015

CITIES = [
    {"slug": "ventura",       "city": "Ventura",       "lat": 34.2746, "lon": -119.2290},
    {"slug": "oxnard",        "city": "Oxnard",        "lat": 34.1975, "lon": -119.1771},
    {"slug": "camarillo",     "city": "Camarillo",     "lat": 34.2164, "lon": -119.0376},
    {"slug": "simi-valley",   "city": "Simi Valley",   "lat": 34.2694, "lon": -118.7815},
    {"slug": "thousand-oaks", "city": "Thousand Oaks", "lat": 34.1706, "lon": -118.8704},
    {"slug": "santa-barbara", "city": "Santa Barbara", "lat": 34.4208, "lon": -119.6982},
]
QUERIES = ["pooper scooper service", "dog poop removal"]

GRID_SIZE = 7
GRID_ZOOM = 12
# Steps measured from the baseline Ventura grid (data/s3/raw/vet/geogrid/00.json and 48.json,
# 2026-12-11): 34.17315..34.37605 over 6 rows and -119.35177..-119.10623 over 6 columns.
# The brief rounds these to 0.03383/0.04092, but 5dp would put the south row 4e-5 deg
# (~4 m) off the baseline, so the exact span/6 is kept here.
D_LAT = 0.0338166666666667
D_LON = 0.0409233333333333

MAX_ATTEMPTS = 3
CALL_TIMEOUT = 180
SPEND_LOCK = threading.Lock()


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def grid_points(lat, lon):
    """[(i, lat, lon)] for the 7x7 grid centred on the city; i = row*7+col, row 0 south."""
    pts = []
    for row in range(GRID_SIZE):
        for col in range(GRID_SIZE):
            pts.append((row * GRID_SIZE + col,
                        round(lat + (row - GRID_SIZE // 2) * D_LAT, 5),
                        round(lon + (col - GRID_SIZE // 2) * D_LON, 5)))
    return pts


def build_cmd(query, lat, lon):
    # GET: the endpoint takes its parameters as --query k=v pairs (no --method/--data).
    return ["treg", "call", ENDPOINT,
            "--query", "q=" + query,
            "--query", "ll=@" + f"{lat},{lon},{GRID_ZOOM}z",
            "--query", "type=search",
            "--query", "gl=us",
            "--query", "hl=en",
            "--query", "google_domain=google.com"]


def charged(stderr):
    """The `charged $X` treg prints on stderr, or None when the attempt was not billed."""
    m = re.search(r"charged \$([0-9.]+)", stderr or "")
    return float(m.group(1)) if m else None


def results_of(body):
    """The result list for this provider: `local_results`, or the single `place_results`."""
    lr = (body or {}).get("local_results") or []
    if lr:
        return lr
    pr = (body or {}).get("place_results")
    if isinstance(pr, dict):
        return [pr]
    if isinstance(pr, list):
        return pr
    return []


def rank_of(results):
    """1-based rank of Scoop Dogg in this point's results, or None.

    `local_results` carries `position`; the older `place_results` body does not, and there
    the only result is by definition #1. 9 of the 49 baseline points are `place_results`
    (data/s3/raw/vet/geogrid, 2026-12-11), so both shapes must count as found.
    """
    for idx, r in enumerate(results, 1):
        title = r.get("title") or r.get("name") or ""
        if re.search(r"scoop\s*dogg", title, re.I):
            pos = r.get("position")
            try:
                pos = int(pos)
            except (TypeError, ValueError):
                return idx
            return pos if pos > 0 else idx
    return None


def valid_point(path):
    try:
        body = json.load(open(path))
    except Exception:
        return False
    return isinstance(body, dict) and any(
        k in body for k in ("search_metadata", "local_results", "place_results", "search_information"))


def bad_body(body):
    """True when the parsed JSON is an error payload rather than a maps response."""
    if not isinstance(body, dict) or not body:
        return True
    if body.get("error"):
        return True
    status = (body.get("search_metadata") or {}).get("status")
    if status and str(status).lower() != "success":
        return True
    return False


def append_spend(out, row):
    # One row per point, written as soon as the point settles: a killed run keeps its ledger.
    with SPEND_LOCK:
        with open(os.path.join(out, "spend.jsonl"), "a") as f:
            f.write(json.dumps(row) + "\n")


def fetch_one(out, city, query, i, lat, lon, resume):
    """Fetch one grid point; write its raw body, its spend row, and return a result dict."""
    qslug = slug(query)
    pdir = os.path.join(out, "points", f"{city['slug']}__{qslug}")
    path = os.path.join(pdir, f"{i}.json")
    if resume and valid_point(path):
        return {"status": "skip", "cost": 0.0, "i": i, "city": city, "query": query}

    os.makedirs(pdir, exist_ok=True)
    cmd = build_cmd(query, lat, lon)
    cost, rc, err, body, out_text = 0.0, -1, "", None, ""
    for attempt in range(1, MAX_ATTEMPTS + 1):
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=CALL_TIMEOUT)
            rc, out_text, err = r.returncode, r.stdout, r.stderr
        except Exception as ex:  # missing binary, timeout, permissions
            rc, out_text, err = -1, "", str(ex)
        c = charged(err)
        if c is not None:
            cost += c  # a retried call can bill twice; the ledger records what was charged
        try:
            body = json.loads(out_text)
        except Exception:
            body = None
        # Retry on a non-zero exit, a 429/5xx, unparseable output, or an error payload.
        transient = rc != 0 or body is None or bad_body(body) or re.search(r"\b(429|5\d\d)\b", err or "")
        if not transient:
            break
        if attempt < MAX_ATTEMPTS:
            time.sleep(2 * attempt)  # 2 s, then 4 s; litescrape recovers from short 429 bursts

    if rc == 0 and body is not None and not bad_body(body):
        with open(path, "w") as f:
            json.dump(body, f)  # compact like the s3 baseline raws
        if cost:
            append_spend(out, {
                "ts": dt.datetime.now(dt.timezone.utc).isoformat(),
                "lane": "weekly",
                "item": f"maps {city['city']} {query} p{i:02d}",
                "usd": round(cost, 6),
                "surface": "geogrid",
                "city": city["city"],
                "query": query,
                "point": i,
            })
        return {"status": "ok", "cost": cost, "i": i, "city": city, "query": query}

    # Money can be spent on a failed call; keep it in the ledger even though no point file
    # is written (so --resume retries this point rather than treating it as "absent").
    if cost:
        append_spend(out, {
            "ts": dt.datetime.now(dt.timezone.utc).isoformat(),
            "lane": "weekly",
            "item": f"maps {city['city']} {query} p{i:02d} (failed)",
            "usd": round(cost, 6),
            "surface": "geogrid",
            "city": city["city"],
            "query": query,
            "point": i,
        })
    return {"status": "fail", "cost": cost, "i": i, "city": city, "query": query,
            "err": (err or "").strip()[-200:]}


def build_outputs(out, cities, queries):
    """Rebuild grid_stats.json and grid_summary.json from every point file on disk."""
    cells, summary = [], []
    for city in cities:
        for query in queries:
            qslug = slug(query)
            present, ranks = 0, []
            top_name = None
            for i, lat, lon in grid_points(city["lat"], city["lon"]):
                path = os.path.join(out, "points", f"{city['slug']}__{qslug}", f"{i}.json")
                results = []
                if os.path.exists(path):
                    try:
                        body = json.load(open(path))
                    except Exception:
                        body = None
                    if isinstance(body, dict):
                        present += 1
                        results = results_of(body)
                rank = rank_of(results)
                n = len(results)
                top = (results[0].get("title") or results[0].get("name")) if results else None
                if results and top_name is None:
                    top_name = top
                if rank is not None:
                    ranks.append(rank)
                summary.append({"city": city["city"], "query": query, "i": i,
                                "lat": lat, "lon": lon, "rank": rank, "n": n, "top": top})

            found = len(ranks)
            arp = round((sum(ranks) + (present - found) * 21) / present, 2) if present else None
            cells.append({
                "city": city["city"],
                "query": query,
                "points": present,
                "found": found,
                "top3": sum(1 for r in ranks if r <= 3),
                "top10": sum(1 for r in ranks if r <= 10),
                "mean_rank": round(sum(ranks) / found, 2) if found else None,
                "arp": arp,
                "top_name": top_name,
            })

    spend = 0.0
    spend_path = os.path.join(out, "spend.jsonl")
    if os.path.exists(spend_path):
        for line in open(spend_path):
            line = line.strip()
            if line:
                try:
                    spend += float(json.loads(line).get("usd") or 0)
                except Exception:
                    pass

    stats = {
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
        "grid": {"size": GRID_SIZE, "dlat": round(D_LAT, 6), "dlon": round(D_LON, 6),
                 "zoom": GRID_ZOOM},
        "queries": list(queries),
        "cities": [{"slug": c["slug"], "city": c["city"], "lat": c["lat"], "lon": c["lon"]}
                   for c in cities],
        "cells": cells,
        "spend_usd": round(spend, 6),
    }
    with open(os.path.join(out, "grid_stats.json"), "w") as f:
        json.dump(stats, f, indent=1)
    with open(os.path.join(out, "grid_summary.json"), "w") as f:
        json.dump(summary, f, indent=1)
    return stats


def parse_list(text, sep):
    return [x.strip() for x in re.split(sep, text or "") if x.strip()]


def main():
    ap = argparse.ArgumentParser(
        formatter_class=argparse.RawDescriptionHelpFormatter,
        description="Weekly 7x7 Google Maps geogrid per city x query (litescrape via treg).",
        epilog="""\
OUTPUT (all under --out)
  grid_stats.json    per city x query cell: points, found, top3, top10, mean_rank,
                     arp (missing rank counts as 21), top_name; plus grid geometry and spend
  grid_summary.json  one row per point: city, query, i, lat, lon, rank, n, top
  points/<city-slug>__<query-slug>/<i>.json   raw treg response body for point i
  spend.jsonl        ts, lane, item, usd, surface, city, query, point

EXAMPLES
  python3 scripts/weekly/geogrid.py --out data/weekly/2026-12-18/geogrid --dry-run
  python3 scripts/weekly/geogrid.py --out data/weekly/2026-12-18/geogrid --workers 3
  python3 scripts/weekly/geogrid.py --out data/weekly/2026-12-18/geogrid --resume
  python3 scripts/weekly/geogrid.py --out /tmp/g --cities ventura,oxnard \\
      --queries "pooper scooper service|dog poop removal"
""")
    ap.add_argument("--out", required=True, help="output dir (grid_stats.json, points/, spend.jsonl)")
    ap.add_argument("--cities", default=",".join(c["slug"] for c in CITIES),
                    help="comma-separated city slugs (default: all 6)")
    ap.add_argument("--queries", default="|".join(QUERIES),
                    help="queries separated by '|' or ',' (default: pooper scooper service|dog poop removal)")
    ap.add_argument("--workers", type=int, default=3,
                    help="parallel treg calls (default 3; litescrape 429s under higher concurrency)")
    ap.add_argument("--resume", action="store_true",
                    help="skip a point whose raw file already exists and parses")
    ap.add_argument("--dry-run", action="store_true",
                    help="print the call count, estimated USD and grid corners; make no calls")
    a = ap.parse_args()

    if a.workers < 1:
        ap.error("--workers must be >= 1")
    by_slug = {c["slug"]: c for c in CITIES}
    cities = []
    for s in parse_list(a.cities, ","):
        if s not in by_slug:
            ap.error(f"unknown city slug {s!r}; choose from {', '.join(by_slug)}")
        cities.append(by_slug[s])
    if not cities:
        ap.error("--cities is empty")
    queries = parse_list(a.queries, r"[|,]")
    if not queries:
        ap.error("--queries is empty")

    n_calls = len(cities) * len(queries) * GRID_SIZE * GRID_SIZE
    if a.dry_run:
        print(f"{len(cities)} cities x {len(queries)} queries x {GRID_SIZE * GRID_SIZE} points "
              f"= {n_calls} calls, est USD {n_calls * PRICE:.4f}")
        for c in cities:
            pts = grid_points(c["lat"], c["lon"])
            print(f"{c['slug']} grid: first {pts[0][1]:.5f},{pts[0][2]:.5f} "
                  f"last {pts[-1][1]:.5f},{pts[-1][2]:.5f}")
        print("dry run: nothing called, nothing written")
        return 0

    out = os.path.abspath(os.path.expanduser(a.out))
    os.makedirs(out, exist_ok=True)
    jobs = []
    for city in cities:
        for query in queries:
            for i, lat, lon in grid_points(city["lat"], city["lon"]):
                jobs.append((city, query, i, lat, lon, a.resume))

    print(f"[geogrid] {len(jobs)} points: {len(cities)} cities x {len(queries)} queries x "
          f"{GRID_SIZE * GRID_SIZE}; workers {a.workers}", flush=True)
    done, ok, skipped, failed, spent = 0, 0, 0, [], 0.0
    with cf.ThreadPoolExecutor(max_workers=a.workers) as ex:
        futures = {ex.submit(fetch_one, out, *job): job for job in jobs}
        for fut in cf.as_completed(futures):
            try:
                res = fut.result()
            except Exception as e:  # disk full, permissions: one point fails, not the run
                city, query, i = futures[fut][:3]
                res = {"status": "fail", "cost": 0.0, "i": i, "city": city,
                       "query": query, "err": str(e)}
            done += 1
            spent += res["cost"]
            if res["status"] == "ok":
                ok += 1
            elif res["status"] == "skip":
                skipped += 1
            else:
                failed.append(res)
            if done % 25 == 0 or done == len(jobs):
                print(f"[geogrid] {done}/{len(jobs)} points, {ok} ok, {skipped} resumed, "
                      f"{len(failed)} failed, charged ${spent:.4f}", flush=True)

    stats = build_outputs(out, cities, queries)
    for cell in stats["cells"]:
        print(f"[geogrid] {cell['city']} / {cell['query']}: {cell['points']} points, "
              f"found {cell['found']}, top3 {cell['top3']}, top10 {cell['top10']}, "
              f"ARP {cell['arp']}, top {cell['top_name']}", flush=True)
    print(f"[geogrid] wrote {os.path.join(out, 'grid_stats.json')}; "
          f"charged ${stats['spend_usd']:.4f}", flush=True)

    if failed:
        print(f"[geogrid] WARNING: {len(failed)} point(s) failed after {MAX_ATTEMPTS} attempts; "
              f"rerun with --resume. First: {failed[0]['city']['city']} / {failed[0]['query']} "
              f"p{failed[0]['i']}: {failed[0].get('err', '')}", flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
