#!/usr/bin/env python3
"""GSC URL Inspection for every sitemap URL of scoopdogg.net -> data/lead/url_inspection.jsonl (lead-only: gcloud impersonation)."""
import json, os, subprocess, urllib.request, urllib.error, re, sys, pathlib, datetime
out = pathlib.Path(sys.argv[1])
# GitHub Actions gets the token from google-github-actions/auth (WIF); the laptop impersonates.
try:
    tok = os.environ.get("GOOGLE_ACCESS_TOKEN") or subprocess.check_output(["gcloud","auth","print-access-token","--impersonate-service-account=search-console@amtech-search-console.iam.gserviceaccount.com",
      "--scopes=https://www.googleapis.com/auth/webmasters.readonly"], stderr=subprocess.DEVNULL, text=True).strip()
except Exception as e:
    print(f"NO GOOGLE TOKEN: {str(e).splitlines()[0][:160] if str(e) else type(e).__name__}", file=sys.stderr)
    sys.exit(1)
req = urllib.request.Request("https://scoopdogg.net/sitemap-0.xml", headers={"x-scoopdogg-verifier": "gate"})
sm = urllib.request.urlopen(req).read().decode()
urls = re.findall(r"<loc>([^<]+)</loc>", sm)
errors = 0
with out.open("w") as f:
    for u in urls:
        body = json.dumps({"inspectionUrl": u, "siteUrl": "sc-domain:scoopdogg.net"}).encode()
        r = urllib.request.Request("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", body, {"Authorization": f"Bearer {tok}", "content-type": "application/json"})
        try: d = json.load(urllib.request.urlopen(r)).get("inspectionResult", {})
        except urllib.error.HTTPError as e:
            d = {"error": e.code, "body": e.read()[:300].decode()}
        if d.get("error"):
            errors += 1
        ix = d.get("indexStatusResult", {})
        row = {"url": u, "verdict": ix.get("verdict"), "coverage": ix.get("coverageState"), "lastCrawl": ix.get("lastCrawlTime"),
               "googleCanonical": ix.get("googleCanonical"), "userCanonical": ix.get("userCanonical"), "robots": ix.get("robotsTxtState"),
               "indexing": ix.get("indexingState"), "fetched_at": datetime.datetime.now(datetime.UTC).isoformat(), "error": d.get("error")}
        f.write(json.dumps(row) + "\n")
print(f"urls {len(urls)} errors {errors}")
# One stray 429 is not a failed surface; an auth/scope failure (every row) or >5% errors is.
if errors and (errors == len(urls) or errors / max(len(urls), 1) > 0.05):
    print(f"INSPECTION FAILED: {errors} of {len(urls)} URLs errored", file=sys.stderr)
    sys.exit(1)
