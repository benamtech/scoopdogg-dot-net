#!/usr/bin/env python3
"""Weekly AI-answer census: the 40-prompt basket x engines through treg catalog endpoints.

This is a copy of scripts/s2/census.py. s2's version hard-codes data/s2 for its
raw calls and its rebuild; the b4 brief says copy it and do not edit scripts/s2/,
so the weekly loop gets its own copy that takes --out and --ids.

Raw response per call in <out>/raw/census/<engine>/<prompt>-r<n>.json
Normalized rows in <out>/answers.jsonl (rebuilt from ALL raw files every run)
Spend per successful call in <out>/spend.jsonl (rebuilt from raw), lane "weekly"

Cost per engine, measured 2026-12-11 on this catalog (charged on stderr):
  chatgpt 0.0028, gemini/aimode/bingaimode 0.0024, aio 0.00015, pplx 0.00586,
  claude 0.0468-0.0491 (catalog median 0.0245), gptapi 0.0673 (median 0.0292).
The ENGINES table keeps the catalog median; the charged value from stderr wins.

Re-runnable: --resume skips a call whose raw file exists.
  python3 scripts/weekly/census.py --out data/weekly/2026-12-18/census --runs 2 --resume
  python3 scripts/weekly/census.py --out data/weekly/2026-12-18/census --engines claude --ids p01,p03 --runs 2
"""
import argparse, concurrent.futures as cf, datetime as dt, functools, glob, json, os, re, subprocess, sys, time

PLAN = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

ENGINES = {
    "chatgpt":    {"id": "cloro.ai-search.chatgpt.scrape", "cost": 0.0028},
    "gemini":     {"id": "cloro.ai-search.gemini.scrape",  "cost": 0.0024},
    "aimode":     {"id": "cloro.google.serp.ai_mode",      "cost": 0.0024},
    "bingaimode": {"id": "cloro.bing.serp.ai_mode",        "cost": 0.0024},
    "aio":        {"id": "litescrape.google.serp.ai_overview", "cost": 0.00015},
    "pplx":       {"id": "dataforseo.x.ai-optimization-perplexity-llm-responses-live", "cost": 0.00586},
    "claude":     {"id": "dataforseo.x.ai-optimization-claude-llm-responses-live", "cost": 0.0245},
    "gptapi":     {"id": "dataforseo.x.ai-optimization-chat-gpt-llm-responses-live", "cost": 0.0292},
}

def build_cmd(engine, prompt):
    e = ENGINES[engine]
    if engine == "aio":
        return ["treg", "call", e["id"], "--query", "q=" + prompt, "--query", "hl=en", "--query", "gl=us"]
    if engine in ("pplx", "claude", "gptapi"):
        model = {"pplx": "sonar", "claude": "claude-sonnet-5-5", "gptapi": "gpt-4.1"}[engine]
        body = [{"user_prompt": prompt, "model_name": model, "web_search": True,
                 "web_search_country_iso_code": "US", "max_output_tokens": 1024}]
        return ["treg", "call", e["id"], "--method", "POST", "--data", json.dumps(body)]
    if engine == "aimode":
        body = {"prompt": prompt, "gl": "us", "include": {"markdown": True}}
    else:
        body = {"prompt": prompt, "country": "US", "include": {"markdown": True}}
    return ["treg", "call", e["id"], "--method", "POST", "--data", json.dumps(body)]

def domain(u):
    m = re.match(r"https?://([^/]+)", u or "")
    return m.group(1).lower().removeprefix("www.") if m else ""

def aio_text(block):
    """All readable text in an AI Overview block, including list and table blocks.

    The old parser read only `snippet`, so a list block (a list of named businesses with
    title/snippet) and a table block contributed nothing and the mention count under-reported.
    """
    parts = []
    if isinstance(block, str):
        return block
    if isinstance(block, list):
        for item in block:
            parts.append(aio_text(item))
    elif isinstance(block, dict):
        for key in ("snippet", "text", "title", "markdown", "answer"):
            value = block.get(key)
            if isinstance(value, str):
                parts.append(value)
        for key in ("list", "items", "rows", "table", "cells"):
            value = block.get(key)
            if isinstance(value, (list, dict)):
                parts.append(aio_text(value))
    return "\n".join(p for p in parts if p)


def parse(engine, j):
    """(text, sources, cards, entities) from one endpoint's JSON."""
    text, sources, cards, entities = "", [], [], []
    if engine == "aio":
        ov = (j or {}).get("ai_overview") or {}
        text = "\n".join(aio_text(b) for b in ov.get("text_blocks", []))
        for r in ov.get("references", []) or []:
            sources.append({"label": r.get("title"), "url": r.get("url"), "domain": domain(r.get("url")),
                            "position": r.get("index"), "snippet": (r.get("snippet") or "")[:300]})
        return text, sources, cards, entities
    if engine in ("pplx", "claude", "gptapi"):
        try:
            res = j["tasks"][0]["result"][0]
        except Exception:
            return text, sources, cards, entities
        parts = []
        for item in res.get("items", []) or []:
            for sec in item.get("sections", []) or []:
                if sec.get("text"):
                    parts.append(sec["text"])
        text = "\n".join(parts) or res.get("text") or res.get("answer") or ""
        for i, r in enumerate(res.get("search_results", []) or [], 1):
            if isinstance(r, str):
                sources.append({"label": "", "url": r, "domain": domain(r), "position": i})
            else:
                sources.append({"label": r.get("title"), "url": r.get("url"), "domain": domain(r.get("url")),
                                "position": i, "snippet": (r.get("snippet") or "")[:300]})
        return text, sources, cards, entities
    res = (j or {}).get("result") or {}
    text = res.get("text") or res.get("markdown") or ""
    for s in res.get("sources", []) or []:
        sources.append({"label": s.get("label"), "url": s.get("url"), "domain": domain(s.get("url")),
                        "position": s.get("position"), "description": (s.get("description") or "")[:300]})
    for c in res.get("map", []) or []:
        cards.append({"name": c.get("name") or c.get("title"), "position": c.get("position") or c.get("index"),
                      "id": c.get("id") or c.get("placeId"), "rating": c.get("rating"),
                      "reviews": c.get("reviews"), "address": c.get("address"), "type": c.get("type")})
    for e in res.get("entities", []) or []:
        entities.append({"name": e.get("name"), "type": e.get("type")})
    for p in res.get("places", []) or []:
        cards.append({"name": p.get("title"), "position": p.get("index"), "id": p.get("placeId"),
                      "rating": p.get("rating"), "reviews": p.get("reviews"), "address": p.get("address"),
                      "type": p.get("type")})
    seen, out = set(), []
    for c in cards:
        k = (c.get("name"), c.get("id"))
        if k not in seen:
            seen.add(k); out.append(c)
    return text, sources, out, entities

def charged(rec):
    m = re.search(r"charged \$([0-9.]+)", rec.get("stderr") or "")
    return float(m.group(1)) if m else 0.0

def one(out, job):
    prompt_row, engine, run, resume = job
    outdir = os.path.join(out, "raw", "census", engine)
    os.makedirs(outdir, exist_ok=True)
    path = os.path.join(outdir, f"{prompt_row['id']}-r{run}.json")
    if resume and os.path.exists(path):
        return path
    cmd = build_cmd(engine, prompt_row["prompt"])
    rec = {"engine": engine, "prompt_id": prompt_row["id"], "prompt": prompt_row["prompt"],
           "run": run, "fetched_at": dt.datetime.now(dt.timezone.utc).isoformat(), "cmd": cmd}
    attempts = []
    for attempt in (1, 2, 3):
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=240)
            rec.update({"rc": r.returncode, "stdout": r.stdout, "stderr": r.stderr})
            attempts.append({"rc": r.returncode, "stderr": r.stderr})
            if r.returncode == 0:
                break
        except Exception as ex:
            rec.update({"rc": -1, "stdout": "", "stderr": str(ex)})
            attempts.append({"rc": -1, "stderr": str(ex)})
        time.sleep(3 * attempt)
    # Every attempt can be billed (a retry after a partial response); sum them, not the last.
    rec["attempts"] = attempts
    rec["cost_usd"] = sum(charged(a) for a in attempts)
    json.dump(rec, open(path, "w"))
    return path

def rebuild(out, prompts_path):
    # The basket is the only prompt source: the weekly loop never reads data/s2.
    prompts = {p["id"]: p for p in json.load(open(prompts_path))}
    rows = []
    for path in glob.glob(os.path.join(out, "raw", "census", "*", "*.json")):
        rec = json.load(open(path))
        engine = rec["engine"]
        if engine not in ENGINES:
            continue
        try:
            j = json.loads(rec.get("stdout") or "{}")
        except Exception:
            j = {}
        text, sources, cards, entities = parse(engine, j)
        p = prompts.get(rec["prompt_id"], {})
        rows.append({"prompt_id": rec["prompt_id"], "prompt": rec["prompt"], "city": p.get("city"),
                     "service": p.get("service"), "engine": engine, "run": rec["run"], "ok": bool(text),
                     "text": text, "sources": sources, "cards": cards, "entities": entities,
                     "cost_usd": rec.get("cost_usd", charged(rec)),
                     "fetched_at": rec.get("fetched_at"), "raw": path})
    order = {e: i for i, e in enumerate(ENGINES)}
    rows.sort(key=lambda r: (order.get(r["engine"], 99), r["prompt_id"], r["run"]))
    # A weekly date dir does not exist on the first --rebuild-only of the day.
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "answers.jsonl"), "w") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
    with open(os.path.join(out, "spend.jsonl"), "w") as f:
        for r in rows:
            if r["cost_usd"]:
                f.write(json.dumps({"ts": r["fetched_at"], "lane": "weekly", "surface": "census",
                                    "item": f"census {r['engine']} {r['prompt_id']} r{r['run']}",
                                    "usd": r["cost_usd"], "engine": r["engine"], "prompt_id": r["prompt_id"]}) + "\n")
    total = sum(r["cost_usd"] for r in rows)
    print(f"rebuilt {len(rows)} rows, {sum(1 for r in rows if r['ok'])} ok, charged ${total:.4f}", flush=True)
    return rows

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, help="output dir for raw/, answers.jsonl and spend.jsonl")
    ap.add_argument("--engines", default="chatgpt,gemini,aimode,bingaimode,aio,pplx")
    ap.add_argument("--ids", default="", help="comma-separated prompt ids to run (default: all in the basket)")
    ap.add_argument("--runs", type=int, default=1)
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--resume", action="store_true")
    ap.add_argument("--rebuild-only", action="store_true")
    ap.add_argument("--prompts", default="scripts/weekly/basket.json")
    a = ap.parse_args()
    out = os.path.abspath(a.out)
    prompts_path = a.prompts if os.path.isabs(a.prompts) else os.path.join(PLAN, a.prompts)
    if not a.rebuild_only:
        prompts = json.load(open(prompts_path))
        if a.ids:
            want = {x.strip() for x in a.ids.split(",") if x.strip()}
            prompts = [p for p in prompts if p["id"] in want]
        engines = [x for x in a.engines.split(",") if x]
        jobs = [(p, e, r, a.resume) for e in engines for p in prompts for r in range(1, a.runs + 1)]
        print(f"{len(jobs)} calls: {len(prompts)} prompts x {len(engines)} engines x {a.runs} run(s)", flush=True)
        done = 0
        with cf.ThreadPoolExecutor(a.workers) as ex:
            for _ in ex.map(functools.partial(one, out), jobs):
                done += 1
                if done % 10 == 0 or done == len(jobs):
                    print(f"{done}/{len(jobs)}", flush=True)
    rebuild(out, prompts_path)

if __name__ == "__main__":
    main()
