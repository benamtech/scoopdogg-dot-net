#!/usr/bin/env python3
"""Export Scoop Dogg's Search Console and GA4 baseline into data/ (lead-only: needs gcloud impersonation)."""
import json, os, subprocess, time, urllib.request, urllib.error, sys, pathlib, datetime
OUT = pathlib.Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
# GitHub Actions gets the token from google-github-actions/auth (WIF); the laptop impersonates.
try:
    tok = os.environ.get("GOOGLE_ACCESS_TOKEN") or subprocess.check_output(["gcloud","auth","print-access-token",
      "--impersonate-service-account=search-console@amtech-search-console.iam.gserviceaccount.com",
      "--scopes=https://www.googleapis.com/auth/webmasters.readonly,https://www.googleapis.com/auth/analytics.readonly"],
      stderr=subprocess.DEVNULL, text=True).strip()
except Exception as e:
    print(f"NO GOOGLE TOKEN: {str(e).splitlines()[0][:160] if str(e) else type(e).__name__}", file=sys.stderr)
    sys.exit(1)
errors = []
TRANSIENT = {429, 500, 502, 503, 504}

def post(url, body):
    r = urllib.request.Request(url, json.dumps(body).encode(), {"Authorization": f"Bearer {tok}", "content-type": "application/json"})
    for attempt in (1, 2):
        try:
            return json.load(urllib.request.urlopen(r))
        except urllib.error.HTTPError as e:
            if e.code in TRANSIENT and attempt == 1:
                time.sleep(2)
                continue
            errors.append(e.code)
            return {}
GSC = "https://searchconsole.googleapis.com/webmasters/v3/sites/sc-domain%3Ascoopdogg.net/searchAnalytics/query"
end = (datetime.date.today() - datetime.timedelta(days=2)).isoformat()
start = (datetime.date.today() - datetime.timedelta(days=480)).isoformat()
for name, dims in [] if "--ga-only" in sys.argv else [("gsc_query_page", ["query","page"]), ("gsc_page", ["page"]), ("gsc_query", ["query"]),
                   ("gsc_date", ["date"]), ("gsc_query_month", ["query","date"]), ("gsc_device_country", ["device","country"])]:
    rows, s = [], 0
    while True:
        d = post(GSC, {"startDate": start, "endDate": end, "dimensions": dims, "rowLimit": 25000, "startRow": s})
        got = d.get("rows", []); rows += got; s += len(got)
        if len(got) < 25000: break
    (OUT / f"{name}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    print(name, len(rows))
GA = "https://analyticsdata.googleapis.com/v1beta/properties/537927796:runReport"
reports = {
 "ga4_landing_source": {"dimensions": ["landingPagePlusQueryString","sessionSource","sessionMedium","sessionDefaultChannelGroup"], "metrics": ["sessions","totalUsers","engagedSessions","keyEvents"]},
 "ga4_channel_month": {"dimensions": ["yearMonth","sessionDefaultChannelGroup"], "metrics": ["sessions","totalUsers","engagedSessions","keyEvents"]},
 "ga4_source_month": {"dimensions": ["yearMonth","sessionSource"], "metrics": ["sessions","engagedSessions","keyEvents"]},
 "ga4_events": {"dimensions": ["eventName","sessionSource"], "metrics": ["eventCount"]},
 "ga4_city": {"dimensions": ["city","sessionDefaultChannelGroup"], "metrics": ["sessions","engagedSessions"]},
}
for name, spec in reports.items():
    d = post(GA, {"dateRanges": [{"startDate": "2026-01-01", "endDate": "yesterday"}], "limit": 100000, "dimensions": [{"name": x} for x in spec["dimensions"]], "metrics": [{"name": x} for x in spec["metrics"]]})
    rows = [dict(zip(spec["dimensions"] + spec["metrics"], [v["value"] for v in r["dimensionValues"]] + [v["value"] for v in r["metricValues"]])) for r in d.get("rows", [])]
    (OUT / f"{name}.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows)); print(name, len(rows))

if errors:
    print(f"EXPORT FAILED: {len(errors)} Google API error(s): {sorted(set(errors))}", file=sys.stderr)
    sys.exit(1)
