#!/usr/bin/env python3
"""GSC URL Inspection for every sitemap URL of scoopdogg.net -> data/lead/url_inspection.jsonl (lead-only: gcloud impersonation)."""
import json, os, subprocess, urllib.request, urllib.error, re, sys, pathlib, datetime
out = pathlib.Path(sys.argv[1])
# GitHub Actions gets the token from google-github-actions/auth (WIF); the laptop impersonates.
tok = os.environ.get("GOOGLE_ACCESS_TOKEN") or subprocess.check_output(["gcloud","auth","print-access-token","--impersonate-service-account=search-console@amtech-search-console.iam.gserviceaccount.com",
  "--scopes=https://www.googleapis.com/auth/webmasters.readonly"], stderr=subprocess.DEVNULL, text=True).strip()
req = urllib.request.Request("https://scoopdogg.net/sitemap-0.xml", headers={"x-scoopdogg-verifier": "gate"})
sm = urllib.request.urlopen(req).read().decode()
urls = re.findall(r"<loc>([^<]+)</loc>", sm)
with out.open("w") as f:
    for u in urls:
        body = json.dumps({"inspectionUrl": u, "siteUrl": "sc-domain:scoopdogg.net"}).encode()
        r = urllib.request.Request("https://searchconsole.googleapis.com/v1/urlInspection/index:inspect", body, {"Authorization": f"Bearer {tok}", "content-type": "application/json"})
        try: d = json.load(urllib.request.urlopen(r)).get("inspectionResult", {})
        except urllib.error.HTTPError as e: d = {"error": e.code, "body": e.read()[:300].decode()}
        ix = d.get("indexStatusResult", {})
        row = {"url": u, "verdict": ix.get("verdict"), "coverage": ix.get("coverageState"), "lastCrawl": ix.get("lastCrawlTime"),
               "googleCanonical": ix.get("googleCanonical"), "userCanonical": ix.get("userCanonical"), "robots": ix.get("robotsTxtState"),
               "indexing": ix.get("indexingState"), "fetched_at": datetime.datetime.utcnow().isoformat(), "error": d.get("error")}
        f.write(json.dumps(row) + "\n")
print(len(urls))
