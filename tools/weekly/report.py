#!/usr/bin/env python3
"""Build the weekly measurement report and metrics.csv from one weekly run directory.

The run directory is what scripts/weekly/run.py writes for a date:
  status.json, url_inspection.jsonl, census/answers.jsonl, census/spend.jsonl,
  geogrid/grid_stats.json, geogrid/spend.jsonl, gsc-ga4/*.jsonl, sql/*.jsonl and
  the merged spend.jsonl.

Baselines are the frozen 2026-12-11 files, read only, never edited:
  tools/weekly/baseline/lead/url_inspection.jsonl            62 of 82 URLs indexed
  tools/weekly/baseline/gsc_date.jsonl              479 days, 2025-08-18..2026-12-09
  tools/weekly/baseline/ga4_channel_month.jsonl     months 2026-05..2026-12
  tools/weekly/baseline/lead/funnel_sequences.jsonl          67 sessions, 37 reached a price, 3 booked
  (private repo) db_summary.md                      1 paid / USD 179 all time, 2 active subs (1 trialing); absent here by design
  tools/weekly/baseline/s2/answers.jsonl                     223 ok answers across 8 engines
  tools/weekly/baseline/s3/grid_summary.json 49 points, 40 with results, ARP 1.27

Two rules shape the output:
1. A surface whose status is skipped or failed prints "not measured — <reason>", never a
   zero. A real measured zero (the census ran and found no mentions) is still a zero.
2. A number without its window is not a measurement. GSC has a two-day lag, so the
   trailing windows end at the last date in the export, not today. GA4's export has only
   month grain, so the reading is the latest month to date and the baseline is the same
   month in the frozen file. The weekly SQL counts seven days while the frozen funnel is
   cumulative, so count changes across those two are marked "—" and only rates are
   compared in percentage points.

Outputs: the markdown report (default reports/weekly-<date>.md) and
<run dir>/metrics.csv with one row per metric:
  surface,metric,this_week,baseline,change,unit,n,ci_low,ci_high

  python3 scripts/weekly/report.py --dir data/weekly/2026-12-18
  python3 scripts/weekly/report.py --dir /tmp/wk-report --out /tmp/wk-report/report.md --date 2026-12-18
"""
import argparse
import collections
import csv
import datetime as dt
import json
import math
import os
import re
import statistics
import sys

PLAN = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
# The frozen 2026-12-11 baselines travel with the runner so CI needs nothing from the plan folder.
# WEEKLY_BASELINE points at a different snapshot when comparing against a newer freeze.
BASE = os.environ.get("WEEKLY_BASELINE") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "baseline")
BASELINE = BASE
LEAD = os.path.join(BASE, "lead")
S2_ANSWERS = os.path.join(BASE, "s2", "answers.jsonl")
S3_GRID = os.path.join(BASE, "s3", "grid_summary.json")

BASELINE_DATE = "2026-12-11"
BRAND_RE = re.compile(r"\bscoop\s*dogg\b", re.I)
ENGINE_ORDER = ["chatgpt", "gemini", "aimode", "bingaimode", "aio", "pplx", "claude", "gptapi"]
CHANNEL_ORDER = ["Organic Search", "Direct", "AI Assistant", "Referral",
                 "Organic Social", "Organic Shopping", "Unassigned"]
SURFACE_ORDER = ["gsc", "ga4", "sql", "census", "geogrid"]
SPEND_ORDER = ["census", "geogrid", "gsc", "ga4", "sql"]
# run.py groups funnel_sessions by furthest step. "price" and everything after it saw a
# price; "onetime" is the scheduled booking the frozen funnel calls booked (3 rows).
PRICE_STEPS = {"price", "priced", "booking.priced", "onetime", "consent.recorded", "lane"}
BOOKED_STEPS = {"onetime", "booked", "scheduled"}
METRIC_FIELDS = ["surface", "metric", "this_week", "baseline", "change", "unit", "n", "ci_low", "ci_high"]


# ----------------------------------------------------------------------------- io

def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def read_jsonl(path):
    rows = []
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rows.append(json.loads(line))
                except ValueError:
                    # One bad line should not hide the rest of a surface.
                    continue
    except OSError:
        pass
    return rows


# ----------------------------------------------------------------------- helpers

def slug(value):
    return re.sub(r"[^a-z0-9]+", "_", str(value or "").lower()).strip("_")


def cell(value):
    return str(value).replace("|", "\\|").replace("\n", " ")


def table(headers, rows):
    out = ["| " + " | ".join(cell(h) for h in headers) + " |",
           "|" + "|".join(["---"] * len(headers)) + "|"]
    for row in rows:
        out.append("| " + " | ".join(cell(c) for c in row) + " |")
    return "\n".join(out)


def fmt_num(value, nd=0):
    if value is None:
        return "—"
    return f"{value:,.{nd}f}"


def fmt_int(value):
    return "—" if value is None else f"{int(round(value)):,}"


def fmt_usd(value, nd=4):
    return "—" if value is None else f"${value:,.{nd}f}"


def fmt_rank(value):
    return "—" if value is None else f"{value:.2f}"


def pct_str(k, n):
    if not n:
        return "—"
    return f"{100.0 * k / n:.1f}%"


def signed(value, nd=0):
    if value is None:
        return "—"
    return f"{value:+,.{nd}f}"


def pp_change(this, base):
    if this is None or base is None:
        return "—"
    return f"{this - base:+.1f} pp"


def pos(value):
    try:
        return int(value)
    except (TypeError, ValueError):
        return 10 ** 6


def source_domain(source):
    domain = str(source.get("domain") or "").lower().strip()
    if domain:
        return domain.removeprefix("www.")
    match = re.match(r"https?://([^/]+)", str(source.get("url") or ""))
    return match.group(1).lower().removeprefix("www.") if match else ""


def wilson(k, n, z=1.959963984540054):
    """Wilson 95% interval, as fractions. The s2 census uses the same interval."""
    if not n:
        return (None, None)
    p = k / n
    denom = 1 + z * z / n
    centre = p + z * z / (2 * n)
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return ((centre - half) / denom, (centre + half) / denom)


def mde_pp(p, n=40, alpha=0.05, power=0.8):
    """Minimum detectable effect for two equal proportions of n, in percentage points."""
    if p is None or p <= 0 or p >= 1:
        return None
    z_alpha = statistics.NormalDist().inv_cdf(1 - alpha / 2)
    z_power = statistics.NormalDist().inv_cdf(power)
    return (z_alpha + z_power) * math.sqrt(2 * p * (1 - p) / n) * 100


def surface_state(status, name):
    surfaces = status.get("surfaces") or {}
    value = surfaces.get(name)
    if not isinstance(value, dict):
        return "missing", "not in status.json"
    return str(value.get("status") or "unknown"), str(value.get("reason") or "")


def not_measured(state, reason):
    reason = (reason or "").strip()
    if state == "skipped":
        return f"not measured — {reason or 'skipped'}"
    if state == "failed":
        return f"not measured — failed: {reason or 'see status.json'}"
    if state == "missing":
        return f"not measured — {reason or 'not in status.json'}"
    return f"not measured — {reason or state or 'not run'}"


class Metrics:
    def __init__(self):
        self.rows = []

    def add(self, surface, metric, this_week=None, baseline=None, change=None,
            unit="", n=None, ci_low=None, ci_high=None):
        self.rows.append({"surface": surface, "metric": metric, "this_week": this_week,
                          "baseline": baseline, "change": change, "unit": unit, "n": n,
                          "ci_low": ci_low, "ci_high": ci_high})

    def write(self, path):
        with open(path, "w", newline="") as f:
            writer = csv.DictWriter(f, fieldnames=METRIC_FIELDS)
            writer.writeheader()
            for row in self.rows:
                writer.writerow({key: ("" if row.get(key) is None else row.get(key))
                                 for key in METRIC_FIELDS})


# ---------------------------------------------------------------- 1 index status

def count_indexed(rows):
    # A row carrying an `error` (401/403/429) is not "not indexed"; it is not a measurement.
    valid = [row for row in rows if not row.get("error") and row.get("verdict")]
    total = len(valid)
    indexed = sum(1 for row in valid if str(row.get("verdict") or "").upper() == "PASS")
    return indexed, total


def section_index(out, status, metrics):
    state, reason = surface_state(status, "gsc")
    base_rows = read_jsonl(os.path.join(LEAD, "url_inspection.jsonl"))
    base_indexed, base_total = count_indexed(base_rows)
    base_cell = (f"{base_indexed} of {base_total} ({pct_str(base_indexed, base_total)})"
                 if base_total else "—")

    lines = ["## 1. Index status",
             "",
             "Baseline: `tools/weekly/baseline/lead/url_inspection.jsonl`, frozen 2026-12-11."]

    if state == "ran":
        gsc = (status.get("surfaces") or {}).get("gsc") or {}
        if gsc.get("url_inspection") == "failed":
            this_cell = not_measured("failed", gsc.get("url_inspection_error") or "URL inspection failed")
            lines.append("")
            lines.append(table(["Metric", "This week", "Baseline", "Change"],
                               [["Indexed URLs", this_cell, base_cell, "—"]]))
            metrics.add("index", "indexed", None, base_indexed, None, "urls", base_total)
        else:
            rows = read_jsonl(os.path.join(out, "url_inspection.jsonl"))
            if not rows:
                this_cell = not_measured("missing", "url_inspection.jsonl absent")
                lines.append("")
                lines.append(table(["Metric", "This week", "Baseline", "Change"],
                                   [["Indexed URLs", this_cell, base_cell, "—"]]))
                metrics.add("index", "indexed", None, base_indexed, None, "urls", base_total)
            else:
                indexed, total = count_indexed(rows)
                if total == 0:
                    this_cell = not_measured("failed", "every URL inspection row carries an error")
                    lines.append("")
                    lines.append(table(["Metric", "This week", "Baseline", "Change"],
                                       [["Indexed URLs", this_cell, base_cell, "—"]]))
                    metrics.add("index", "indexed", None, base_indexed, None, "urls", base_total)
                    return "\n".join(lines)
                same_set = total == base_total
                this_cell = f"{indexed} of {total} ({pct_str(indexed, total)})"
                lines.append("")
                lines.append(table(
                    ["Metric", "This week", "Baseline", "Change"],
                    [["Indexed URLs", this_cell, base_cell,
                      signed(indexed - base_indexed) if same_set else "—"],
                     ["Not indexed", fmt_int(total - indexed), fmt_int(base_total - base_indexed),
                      signed((total - indexed) - (base_total - base_indexed)) if same_set else "—"]]))
                metrics.add("index", "indexed", indexed, base_indexed,
                            indexed - base_indexed if same_set else None, "urls", total)
                this_pct = round(100.0 * indexed / total, 1) if total else None
                base_pct = round(100.0 * base_indexed / base_total, 1) if base_total else None
                metrics.add("index", "indexed_pct", this_pct, base_pct,
                            round(this_pct - base_pct, 1) if this_pct is not None and base_pct is not None else None,
                            "%", total)
                metrics.add("index", "not_indexed", total - indexed, base_total - base_indexed,
                            (total - indexed) - (base_total - base_indexed) if same_set else None,
                            "urls", total)
                if not same_set:
                    lines.append("")
                    lines.append(f"The URL set changed ({total} inspected now vs {base_total} in the "
                                 f"baseline), so the count change is blank; compare the shares.")
                unindexed = [r for r in rows if str(r.get("verdict") or "").upper() != "PASS"]
                if unindexed:
                    lines.append("")
                    lines.append("Unindexed URLs:")
                    for row in unindexed:
                        why = row.get("coverage") or row.get("error") or row.get("verdict") or "unknown"
                        lines.append(f"- {row.get('url')} — {why}")
    else:
        this_cell = not_measured(state, reason)
        lines.append("")
        lines.append(table(["Metric", "This week", "Baseline", "Change"],
                           [["Indexed URLs", this_cell, base_cell, "—"]]))
        metrics.add("index", "indexed", None, base_indexed, None, "urls", base_total)

    return "\n".join(lines)


# ------------------------------------------------------------- 2 Search Console

def parse_gsc(rows):
    days = {}
    for row in rows:
        keys = row.get("keys") or []
        if not keys:
            continue
        try:
            day = dt.date.fromisoformat(str(keys[0])[:10])
        except ValueError:
            continue
        bucket = days.setdefault(day, {"clicks": 0.0, "impressions": 0.0})
        bucket["clicks"] += float(row.get("clicks") or 0)
        bucket["impressions"] += float(row.get("impressions") or 0)
    return days


def gsc_window(days, end, n=7):
    start = end - dt.timedelta(days=n - 1)
    clicks = sum(v["clicks"] for d, v in days.items() if start <= d <= end)
    impressions = sum(v["impressions"] for d, v in days.items() if start <= d <= end)
    return {"start": start, "end": end, "clicks": clicks, "impressions": impressions,
            "ctr": (100.0 * clicks / impressions) if impressions else None}


def gsc_stats(rows):
    days = parse_gsc(rows)
    if not days:
        return None
    latest = max(days)
    monthly = collections.defaultdict(float)
    for day, value in days.items():
        monthly[f"{day.year:04d}-{day.month:02d}"] += value["clicks"]
    may_sep = [monthly.get(f"2026-{month:02d}") for month in range(5, 10)]
    present = [v for v in may_sep if v is not None]
    return {"latest": latest,
            "last7": gsc_window(days, latest),
            "prior7": gsc_window(days, latest - dt.timedelta(days=7)),
            "maysep_mean": (sum(present) / len(present)) if present else None,
            "oct": monthly.get("2026-10"), "nov": monthly.get("2026-11")}


def gsc_compact(stats):
    if not stats:
        return "—"
    return (f"last 7d {fmt_int(stats['last7']['clicks'])} clicks / "
            f"{fmt_int(stats['last7']['impressions'])} impressions; "
            f"May-Sep mean {fmt_num(stats['maysep_mean'], 1)} clicks/mo; "
            f"Oct {fmt_num(stats['oct'])}; Nov {fmt_num(stats['nov'])}")


def window_label(window):
    return f"{window['start'].isoformat()}..{window['end'].isoformat()}"


def section_gsc(out, status, metrics):
    state, reason = surface_state(status, "gsc")
    base = gsc_stats(read_jsonl(os.path.join(BASELINE, "gsc_date.jsonl")))
    lines = ["## 2. Search Console",
             "",
             "The exporter ends at today-2, so windows end at the last date in the export. "
             f"Baseline `tools/weekly/baseline/gsc_date.jsonl` is frozen {BASELINE_DATE}: "
             f"May-Sep mean {fmt_num(base['maysep_mean'], 1) if base else '—'} clicks/month, "
             f"Oct {fmt_num(base['oct']) if base else '—'}, "
             f"Nov {fmt_num(base['nov']) if base else '—'}."]

    this = gsc_stats(read_jsonl(os.path.join(out, "gsc-ga4", "gsc_date.jsonl"))) if state == "ran" else None
    if this is None:
        why = not_measured(state, reason) if state != "ran" else not_measured("missing", "gsc_date.jsonl absent")
        lines.append("")
        lines.append(table(["Metric", "This week", "Baseline", "Change"],
                           [["Clicks, impressions, CTR, monthly trend", why, gsc_compact(base), "—"]]))
        if base:
            metrics.add("gsc", "clicks_last7", None, base["last7"]["clicks"], None, "clicks")
            metrics.add("gsc", "impressions_last7", None, base["last7"]["impressions"], None, "impressions")
            metrics.add("gsc", "clicks_prior7", None, base["prior7"]["clicks"], None, "clicks")
            metrics.add("gsc", "clicks_month_may_sep_mean", None, round(base["maysep_mean"], 1) if base["maysep_mean"] is not None else None, None, "clicks")
            metrics.add("gsc", "clicks_month_oct", None, base["oct"], None, "clicks")
            metrics.add("gsc", "clicks_month_nov", None, base["nov"], None, "clicks")
        return "\n".join(lines)

    if not base:
        lines.append("")
        lines.append(table(["Metric", "This week", "Baseline", "Change"],
                           [["Clicks, impressions, CTR, monthly trend", "measured", "baseline file absent", "—"]]))
        return "\n".join(lines)

    rows = []
    for key, label, unit in (("last7", "last 7 days", "clicks"), ("prior7", "prior 7 days", "clicks")):
        tw, bw = this[key], base[key]
        rows.append([f"clicks, {label} ({window_label(tw)})", fmt_int(tw["clicks"]),
                     fmt_int(bw["clicks"]), signed(tw["clicks"] - bw["clicks"])])
    for key, label in (("last7", "last 7 days"), ("prior7", "prior 7 days")):
        tw, bw = this[key], base[key]
        rows.append([f"impressions, {label} ({window_label(tw)})", fmt_int(tw["impressions"]),
                     fmt_int(bw["impressions"]), signed(tw["impressions"] - bw["impressions"])])
    for key, label in (("last7", "last 7 days"), ("prior7", "prior 7 days")):
        tw, bw = this[key], base[key]
        t_ctr, b_ctr = tw["ctr"], bw["ctr"]
        rows.append([f"CTR, {label}", f"{t_ctr:.2f}%" if t_ctr is not None else "—",
                     f"{b_ctr:.2f}%" if b_ctr is not None else "—",
                     pp_change(t_ctr, b_ctr)])
    # The weekly question is "last 7 days vs the 7 before"; this row makes that comparison
    # explicit instead of leaving it to subtraction across two rows.
    rows.append(["clicks, last 7 vs prior 7", fmt_int(this["last7"]["clicks"]),
                 fmt_int(this["prior7"]["clicks"]),
                 signed(this["last7"]["clicks"] - this["prior7"]["clicks"])])
    rows.append(["impressions, last 7 vs prior 7", fmt_int(this["last7"]["impressions"]),
                 fmt_int(this["prior7"]["impressions"]),
                 signed(this["last7"]["impressions"] - this["prior7"]["impressions"])])
    for key, label in (("maysep_mean", "May-Sep mean"), ("oct", "Oct"), ("nov", "Nov")):
        tv, bv = this[key], base[key]
        rows.append([f"clicks/month, {label}", fmt_num(tv, 1), fmt_num(bv, 1),
                     signed(tv - bv, 1) if tv is not None and bv is not None else "—"])

    lines.append("")
    lines.append(table(["Metric", "This week", "Baseline", "Change"], rows))

    for key, label, unit in (("last7", "clicks_last7", "clicks"), ("prior7", "clicks_prior7", "clicks")):
        metrics.add("gsc", label, this[key]["clicks"], base[key]["clicks"],
                    this[key]["clicks"] - base[key]["clicks"], unit)
    for key, label in (("last7", "impressions_last7"), ("prior7", "impressions_prior7")):
        metrics.add("gsc", label, this[key]["impressions"], base[key]["impressions"],
                    this[key]["impressions"] - base[key]["impressions"], "impressions")
    for key, label in (("last7", "ctr_last7"), ("prior7", "ctr_prior7")):
        t_ctr, b_ctr = this[key]["ctr"], base[key]["ctr"]
        metrics.add("gsc", label, round(t_ctr, 2) if t_ctr is not None else None,
                    round(b_ctr, 2) if b_ctr is not None else None,
                    round(t_ctr - b_ctr, 2) if t_ctr is not None and b_ctr is not None else None, "%")
    metrics.add("gsc", "clicks_wow", this["last7"]["clicks"], this["prior7"]["clicks"],
                this["last7"]["clicks"] - this["prior7"]["clicks"], "clicks")
    metrics.add("gsc", "impressions_wow", this["last7"]["impressions"], this["prior7"]["impressions"],
                this["last7"]["impressions"] - this["prior7"]["impressions"], "impressions")
    metrics.add("gsc", "clicks_month_may_sep_mean",
                round(this["maysep_mean"], 1) if this["maysep_mean"] is not None else None,
                round(base["maysep_mean"], 1) if base["maysep_mean"] is not None else None,
                round(this["maysep_mean"] - base["maysep_mean"], 1)
                if this["maysep_mean"] is not None and base["maysep_mean"] is not None else None,
                "clicks")
    metrics.add("gsc", "clicks_month_oct", this["oct"], base["oct"],
                this["oct"] - base["oct"] if this["oct"] is not None and base["oct"] is not None else None,
                "clicks")
    metrics.add("gsc", "clicks_month_nov", this["nov"], base["nov"],
                this["nov"] - base["nov"] if this["nov"] is not None and base["nov"] is not None else None,
                "clicks")
    return "\n".join(lines)


# ------------------------------------------------------------------------ 3 GA4

def parse_ga4(rows):
    months = {}
    for row in rows:
        month = str(row.get("yearMonth") or "")
        if not month:
            continue
        channel = str(row.get("sessionDefaultChannelGroup") or "Unassigned")
        months.setdefault(month, {})[channel] = {
            "sessions": int(float(row.get("sessions") or 0)),
            "keyEvents": int(float(row.get("keyEvents") or 0)),
        }
    return months


def ga4_totals(month):
    return (sum(v["sessions"] for v in month.values()),
            sum(v["keyEvents"] for v in month.values()))


def channel_sort(channel):
    return (CHANNEL_ORDER.index(channel) if channel in CHANNEL_ORDER else 99, channel)


def ga4_compact(months):
    if not months:
        return "—"
    month = max(months)
    sessions, key_events = ga4_totals(months[month])
    top = sorted(months[month].items(), key=lambda kv: -kv[1]["sessions"])[:3]
    detail = ", ".join(f"{name} {value['sessions']}" for name, value in top)
    return (f"{month} MTD: {sessions} sessions, {key_events} key "
            f"event{'s' if key_events != 1 else ''} ({detail})")


def section_ga4(out, status, metrics):
    state, reason = surface_state(status, "ga4")
    base = parse_ga4(read_jsonl(os.path.join(BASELINE, "ga4_channel_month.jsonl")))
    lines = ["## 3. GA4",
             "",
             "The export has month grain only. This week's reading is the latest month to date; "
             "the baseline is the same month in the frozen 2026-12-11 file, so on the first run "
             "the change is the week's gain. The baseline was exported before generate_lead and "
             "phone_call_tap were added (21:16 UTC 2026-12-11), so its keyEvents are near zero by "
             "construction."]

    this = parse_ga4(read_jsonl(os.path.join(out, "gsc-ga4", "ga4_channel_month.jsonl"))) if state == "ran" else {}
    if not this:
        why = not_measured(state, reason) if state != "ran" else not_measured("missing", "ga4_channel_month.jsonl absent")
        lines.append("")
        lines.append(table(["Metric", "This week", "Baseline", "Change"],
                           [["Sessions and key events by channel", why, ga4_compact(base), "—"]]))
        if base:
            month = max(base)
            sessions, key_events = ga4_totals(base[month])
            metrics.add("ga4", "sessions_total", None, sessions, None, "sessions")
            metrics.add("ga4", "key_events_total", None, key_events, None, "events")
        return "\n".join(lines)

    this_month = max(this)
    base_month = this_month if this_month in base else (max(base) if base else None)
    if base_month != this_month:
        lines.append("")
        lines.append(f"Baseline month {this_month} is absent; the table uses the latest baseline "
                     f"month {base_month or '—'}.")

    channels = sorted(set(this.get(this_month, {})) | set(base.get(base_month, {}) if base_month else set()),
                      key=channel_sort)
    rows = []
    for channel in channels:
        this_channel = this[this_month].get(channel, {"sessions": 0, "keyEvents": 0})
        base_channel = (base.get(base_month, {}).get(channel, {"sessions": 0, "keyEvents": 0})
                        if base_month else None)
        for field, label in (("sessions", "Sessions"), ("keyEvents", "Key events")):
            tv = this_channel[field]
            bv = base_channel[field] if base_channel else None
            rows.append([channel, label, fmt_int(tv), fmt_int(bv),
                         signed(tv - bv) if bv is not None else "—"])
            metrics.add("ga4", f"{field.lower()}_{slug(channel)}", tv, bv,
                        tv - bv if bv is not None else None, "sessions" if field == "sessions" else "events")

    t_sessions, t_events = ga4_totals(this[this_month])
    b_sessions, b_events = ga4_totals(base[base_month]) if base_month else (None, None)
    rows.append(["Total", "Sessions", fmt_int(t_sessions), fmt_int(b_sessions),
                 signed(t_sessions - b_sessions) if b_sessions is not None else "—"])
    rows.append(["Total", "Key events", fmt_int(t_events), fmt_int(b_events),
                 signed(t_events - b_events) if b_events is not None else "—"])
    metrics.add("ga4", "sessions_total", t_sessions, b_sessions,
                t_sessions - b_sessions if b_sessions is not None else None, "sessions")
    metrics.add("ga4", "key_events_total", t_events, b_events,
                t_events - b_events if b_events is not None else None, "events")

    lines.append("")
    lines.append(table(["Channel", "Metric", f"This week ({this_month} MTD)",
                        f"Baseline ({base_month or '—'} MTD)", "Change"], rows))
    return "\n".join(lines)


# ------------------------------------------------- 4 funnel, leads, payments

def parse_db_summary(path):
    sections = collections.defaultdict(list)
    current = None
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line.startswith("## "):
                    current = line[3:].strip()
                elif line.startswith("{") and current:
                    try:
                        sections[current].append(json.loads(line))
                    except ValueError:
                        continue
    except OSError:
        pass
    return sections


def baseline_sql():
    rows = read_jsonl(os.path.join(LEAD, "funnel_sequences.jsonl"))
    sessions = len(rows)
    price = sum(1 for row in rows if "booking.priced" in str(row.get("seq") or ""))
    booked = (sum(1 for row in rows if row.get("booked"))
              if any("booked" in row for row in rows)
              else sum(1 for row in rows if "onetime.scheduled" in str(row.get("seq") or "")))
    db = parse_db_summary(os.path.join(BASELINE, "db_summary.md"))
    if not db:
        # The revenue/subscription snapshot is in the private measurements repo, not this public one.
        return {"sessions": sessions, "price": price, "booked": booked,
                "pay_count": None, "pay_usd": None, "active": None, "trialing": None,
                "leads_nov": None, "leads_dec": None, "missing": True}
    payments = db.get("payments by month", [])
    pay_count = sum(int(float(row.get("count") or 0)) for row in payments)
    pay_usd = sum(float(row.get("usd") or 0) for row in payments)
    subs = db.get("subscriptions", [])
    active = sum(1 for row in subs if row.get("state") == "active")
    trialing = sum(1 for row in subs if row.get("payment_state") == "trialing")
    leads_by_month = {row.get("m"): int(float(row.get("count") or 0))
                      for row in db.get("leads per month (AMTECH excluded)", [])}
    return {"sessions": sessions, "price": price, "booked": booked,
            "pay_count": pay_count, "pay_usd": pay_usd, "active": active, "trialing": trialing,
            "leads_nov": leads_by_month.get("2026-11-01"), "leads_dec": leads_by_month.get("2026-12-01")}


def sql_compact(base):
    if base.get("missing"):
        return (f"{base['price']} of {base['sessions']} reached a price; {base['booked']} booked; "
                "revenue baseline absent (private measurements repo)")
    return (f"{base['price']} of {base['sessions']} reached a price; {base['booked']} booked; "
            f"{base['pay_count']} paid ({fmt_usd(base['pay_usd'], 2)} all time); "
            f"{base['active']} active subscriptions ({base['trialing']} trialing)")


def leads_baseline_cell(base):
    bits = []
    if base.get("leads_nov") is not None:
        bits.append(f"{fmt_int(base['leads_nov'])} in Nov")
    if base.get("leads_dec") is not None:
        bits.append(f"{fmt_int(base['leads_dec'])} in Dec to 12-11")
    return "; ".join(bits) or "—"


def step_counts(rows):
    if not rows:
        return {}
    if any("n" in row for row in rows):
        counts = collections.defaultdict(int)
        for row in rows:
            counts[str(row.get("step") or "?")] += int(float(row.get("n") or 0))
        return dict(counts)
    return dict(collections.Counter(str(row.get("step") or "?") for row in rows))


def load_sql(out, name):
    path = os.path.join(out, "sql", name)
    return read_jsonl(path) if os.path.exists(path) else None


def section_sql(out, status, metrics):
    state, reason = surface_state(status, "sql")
    base = baseline_sql()
    lines = ["## 4. Funnel, leads, payments",
             "",
             "The weekly SQL counts the last 7 days. The frozen funnel is the cumulative "
             "67-session export, so count changes across the two are marked \"—\" and only "
             "rates are compared in percentage points. The weekly subscriptions query groups "
             "by state only, so it cannot reproduce the baseline's trialing detail."]

    if state != "ran":
        why = not_measured(state, reason)
        lines.append("")
        lines.append(table(["Metric", "This week", "Baseline", "Change"],
                           [["Funnel, leads, payments, subscriptions", why, sql_compact(base), "—"]]))
        metrics.add("sql", "funnel_sessions", None, base["sessions"], None, "sessions")
        metrics.add("sql", "funnel_price_rate", None,
                    round(100.0 * base["price"] / base["sessions"], 1) if base["sessions"] else None,
                    None, "%")
        metrics.add("sql", "funnel_booked_rate", None,
                    round(100.0 * base["booked"] / base["sessions"], 1) if base["sessions"] else None,
                    None, "%")
        metrics.add("sql", "payments_count", None, base["pay_count"], None, "payments")
        metrics.add("sql", "payments_usd", None, base["pay_usd"], None, "USD")
        metrics.add("sql", "subscriptions_active", None, base["active"], None, "subscriptions")
        metrics.add("sql", "subscriptions_trialing", None, base["trialing"], None, "subscriptions")
        return "\n".join(lines)

    funnel_rows = load_sql(out, "funnel.jsonl")
    lead_rows = load_sql(out, "leads.jsonl")
    payment_rows = load_sql(out, "payments.jsonl")
    sub_rows = load_sql(out, "subscriptions.jsonl")

    if funnel_rows is None:
        funnel_this = not_measured("missing", "sql/funnel.jsonl absent")
        sessions = price = booked = None
    else:
        counts = step_counts(funnel_rows)
        sessions = sum(counts.values())
        price = sum(value for step, value in counts.items() if step in PRICE_STEPS)
        booked = sum(value for step, value in counts.items() if step in BOOKED_STEPS)
        funnel_this = f"{sessions} sessions"

    if lead_rows is None:
        leads_this = not_measured("missing", "sql/leads.jsonl absent")
        leads = None
    else:
        leads = (sum(int(float(row.get("n") or 0)) for row in lead_rows)
                 if any("n" in row for row in lead_rows) else len(lead_rows))
        leads_this = fmt_int(leads)

    if payment_rows is None:
        payments_this = not_measured("missing", "sql/payments.jsonl absent")
        pay_count = pay_usd = None
    else:
        pay_count = (sum(int(float(row.get("n") or 0)) for row in payment_rows)
                     if any("n" in row for row in payment_rows) else len(payment_rows))
        cents = sum(float(row.get("cents") or row.get("amount_cents") or 0) for row in payment_rows)
        pay_usd = cents / 100.0
        payments_this = fmt_int(pay_count)

    if sub_rows is None:
        subs_this = not_measured("missing", "sql/subscriptions.jsonl absent")
        active = trialing = None
    else:
        sub_counts = collections.defaultdict(int)
        for row in sub_rows:
            sub_counts[str(row.get("state") or "?")] += int(float(row.get("n") or 0))
        active = sub_counts.get("active", 0)
        trialing = (sum(int(float(row.get("n") or 0)) for row in sub_rows
                        if row.get("payment_state") == "trialing")
                    if any("payment_state" in row for row in sub_rows) else None)
        subs_this = f"{active} active"

    rows = [
        ["Funnel sessions, last 7 days", funnel_this,
         f"{fmt_int(base['sessions'])} cumulative", "—"],
        ["Reached a price", (f"{price} of {sessions} ({pct_str(price, sessions)})"
                             if sessions is not None else funnel_this),
         f"{base['price']} of {base['sessions']} ({pct_str(base['price'], base['sessions'])})",
         pp_change(100.0 * price / sessions if sessions else None,
                   100.0 * base["price"] / base["sessions"] if base["sessions"] else None)],
        ["Booked", (f"{booked} of {sessions} ({pct_str(booked, sessions)})"
                    if sessions is not None else funnel_this),
         f"{base['booked']} of {base['sessions']} ({pct_str(base['booked'], base['sessions'])})",
         pp_change(100.0 * booked / sessions if sessions else None,
                   100.0 * base["booked"] / base["sessions"] if base["sessions"] else None)],
        ["Leads, last 7 days", leads_this, leads_baseline_cell(base), "—"],
        ["Payments, last 7 days", payments_this, f"{fmt_int(base['pay_count'])} all time", "—"],
        ["Revenue, last 7 days", fmt_usd(pay_usd, 2) if pay_usd is not None else payments_this,
         f"{fmt_usd(base['pay_usd'], 2)} all time", "—"],
        ["Active subscriptions", subs_this,
         (f"{base['active']} ({base['trialing']} trialing)" if base["active"] is not None
          else "in the private repo"),
         signed(active - base["active"]) if active is not None and base["active"] is not None else "—"],
        ["Trialing subscriptions",
         (fmt_int(trialing) if trialing is not None
          else ("not in weekly query" if sub_rows is not None else subs_this)),
         fmt_int(base["trialing"]), "—"],
    ]
    lines.append("")
    lines.append(table(["Metric", "This week", "Baseline", "Change"], rows))

    metrics.add("sql", "funnel_sessions", sessions, base["sessions"], None, "sessions")
    this_price_rate = round(100.0 * price / sessions, 1) if sessions else None
    base_price_rate = round(100.0 * base["price"] / base["sessions"], 1) if base["sessions"] else None
    metrics.add("sql", "funnel_price_rate", this_price_rate, base_price_rate,
                round(this_price_rate - base_price_rate, 1)
                if this_price_rate is not None and base_price_rate is not None else None, "%", sessions)
    this_booked_rate = round(100.0 * booked / sessions, 1) if sessions else None
    base_booked_rate = round(100.0 * base["booked"] / base["sessions"], 1) if base["sessions"] else None
    metrics.add("sql", "funnel_booked_rate", this_booked_rate, base_booked_rate,
                round(this_booked_rate - base_booked_rate, 1)
                if this_booked_rate is not None and base_booked_rate is not None else None, "%", sessions)
    metrics.add("sql", "leads_last7", leads, None, None, "leads")
    metrics.add("sql", "payments_count", pay_count, base["pay_count"], None, "payments")
    metrics.add("sql", "payments_usd", round(pay_usd, 2) if pay_usd is not None else None,
                base["pay_usd"], None, "USD")
    metrics.add("sql", "subscriptions_active", active, base["active"],
                active - base["active"] if active is not None and base["active"] is not None else None,
                "subscriptions")
    metrics.add("sql", "subscriptions_trialing", trialing, base["trialing"], None, "subscriptions")
    return "\n".join(lines)


# ------------------------------------------------------------------- 5 AI census

def mentions_brand(row):
    # The committed baseline carries the two booleans, not the answer text (no third-party phone
    # numbers in the repo). A live census row has no booleans and goes through the parser below.
    if "mentions" in row:
        return bool(row["mentions"])
    if BRAND_RE.search(str(row.get("text") or "")):
        return True
    for card in row.get("cards") or []:
        if BRAND_RE.search(str(card.get("name") or "")):
            return True
    for source in row.get("sources") or []:
        for key in ("label", "url", "domain"):
            if BRAND_RE.search(str(source.get(key) or "")):
                return True
    return False


def first_brand(row):
    if "first" in row:
        return bool(row["first"])
    cards = [card for card in (row.get("cards") or []) if card.get("name")]
    if cards:
        cards = sorted(enumerate(cards), key=lambda pair: (pos(pair[1].get("position")), pair[0]))
        if BRAND_RE.search(str(cards[0][1].get("name") or "")):
            return True
    sources = [source for source in (row.get("sources") or [])
               if source.get("domain") or source.get("url")]
    if sources:
        sources = sorted(enumerate(sources), key=lambda pair: (pos(pair[1].get("position")), pair[0]))
        domain = source_domain(sources[0][1])
        if "scoopdogg" in domain or BRAND_RE.search(domain):
            return True
    return False


def census_stats(rows):
    by_engine = collections.defaultdict(list)
    for row in rows:
        by_engine[str(row.get("engine") or "?")].append(row)
    stats = {}
    for engine, engine_rows in by_engine.items():
        ok = [row for row in engine_rows if row.get("ok")]
        n = len(ok)
        k = sum(1 for row in ok if mentions_brand(row))
        first = sum(1 for row in ok if first_brand(row))
        low, high = wilson(k, n) if n else (None, None)
        stats[engine] = {"n": n, "k": k, "first": first,
                         "rate": (100.0 * k / n) if n else None,
                         "first_rate": (100.0 * first / n) if n else None,
                         "low": (100.0 * low) if low is not None else None,
                         "high": (100.0 * high) if high is not None else None}
    return stats


def census_engines(*groups):
    names = set()
    for group in groups:
        names |= set(group)
    return sorted(names, key=lambda name: (ENGINE_ORDER.index(name) if name in ENGINE_ORDER else 99, name))


def pooled_mention(stats):
    k = sum(value["k"] for value in stats.values())
    n = sum(value["n"] for value in stats.values())
    return k, n, (100.0 * k / n) if n else None


def mde_note(base_stats):
    _, base_n, _ = pooled_mention(base_stats)
    p = (sum(value["k"] for value in base_stats.values()) / base_n) if base_n else None
    mde = mde_pp(p, 40) if p is not None else None
    if mde is None:
        return ""
    return (f"Minimum detectable effect: at n=40 independent prompts, a two-proportion "
            f"test at alpha 0.05 with 80% power and p={p:.3f} pooled baseline detects "
            f"{mde:.1f} pp. The weekly census runs two runs per prompt, so its 80 answers "
            f"are not 80 independent prompts; read the Wilson interval, not the point.")


def section_census(out, status, metrics):
    state, reason = surface_state(status, "census")
    this_rows = read_jsonl(os.path.join(out, "census", "answers.jsonl")) if state == "ran" else []
    # LIKE FOR LIKE. The weekly basket adds 10 Conejo prompts the baseline never saw, so a rate
    # over all 40 would be compared with a rate over the 30 shared ones and the difference would
    # be prompt mix, not the site. Restrict the baseline to the ids this week actually ran.
    this_ids = {row.get("prompt_id") for row in this_rows}
    base_rows = [row for row in read_jsonl(S2_ANSWERS)
                 if not this_ids or row.get("prompt_id") in this_ids]
    base_stats = census_stats(base_rows)
    base_k, base_n, _ = pooled_mention(base_stats)
    lines = ["## 5. AI census",
             "",
             "Mention = \"Scoop Dogg\" (or scoopdogg.net) in the answer text, a card name, or a "
             "source label/URL/domain. First = the first card is Scoop Dogg or the first source "
             "domain is scoopdogg.net. Baseline is `tools/weekly/baseline/s2/answers.jsonl`, computed the same way "
             "on the prompt ids both sides ran for that engine, so the change is not prompt mix. "
             "The 10 new Conejo prompts have no baseline; their rate is in metrics.csv as "
             "`<engine>_mention_rate_all`."]

    this_stats = census_stats(this_rows) if this_rows else {}
    if not this_stats:
        why = not_measured(state, reason) if state != "ran" else not_measured("missing", "census/answers.jsonl absent")
        lines.append("")
        lines.append(table(["Engine", "Metric", "This week", "Baseline", "Change"],
                           [["all engines", "Mentions Scoop Dogg", why,
                             f"{base_k}/{base_n} ({pct_str(base_k, base_n)})", "—"]]))
        for engine in census_engines(base_stats):
            value = base_stats[engine]
            metrics.add("census", f"{engine}_mention_rate", None, round(value["rate"], 1) if value["n"] else None,
                        None, "%", value["n"])
            metrics.add("census", f"{engine}_first_rate", None, round(value["first_rate"], 1) if value["n"] else None,
                        None, "%", value["n"])
            metrics.add("census", f"{engine}_answers_ok", None, value["n"], None, "answers")
        note = mde_note(base_stats)
        if note:
            lines.append("")
            lines.append(note)
        return "\n".join(lines)

    # LIKE FOR LIKE, PER ENGINE. Engines did not run the same baseline prompts (Bing AI Mode
    # only ever ran prompts2, 10 of the 30), so each engine's baseline is restricted to the
    # prompt ids both sides ran. The full-basket rate stays in metrics.csv as
    # <engine>_mention_rate_all, because the 10 Conejo prompts have no baseline to compare to.
    full_stats = dict(this_stats)
    for engine in list(this_stats):
        shared = ({row.get("prompt_id") for row in this_rows if row.get("engine") == engine}
                  & {row.get("prompt_id") for row in base_rows if row.get("engine") == engine})
        if shared:
            this_stats[engine] = census_stats([row for row in this_rows
                                               if row.get("engine") == engine and row.get("prompt_id") in shared]).get(engine)
            base_stats[engine] = census_stats([row for row in base_rows
                                               if row.get("engine") == engine and row.get("prompt_id") in shared]).get(engine)

    engines = census_engines(this_stats, base_stats)
    rows = []
    for engine in engines:
        this = this_stats.get(engine)
        base = base_stats.get(engine)
        if this is None:
            this_n, this_rate, this_first = "not run", "not run", "not run"
        elif this["n"] == 0:
            this_n, this_rate, this_first = "0 ok", "—", "—"
        else:
            this_n = fmt_int(this["n"])
            this_rate = (f"{this['rate']:.1f}% (Wilson 95% CI {this['low']:.1f}-{this['high']:.1f})")
            this_first = f"{this['first_rate']:.1f}%"
        if base and base["n"]:
            base_n_cell = fmt_int(base["n"])
            base_rate_cell = f"{base['rate']:.1f}% (95% CI {base['low']:.1f}-{base['high']:.1f})"
            base_first_cell = f"{base['first_rate']:.1f}%"
        else:
            base_n_cell, base_rate_cell, base_first_cell = "—", "—", "—"
        rows.append([engine, "answers ok", this_n, base_n_cell,
                     signed(this["n"] - base["n"]) if this is not None and base else "—"])
        rows.append([engine, "names Scoop Dogg", this_rate, base_rate_cell,
                     pp_change(this["rate"] if this and this["n"] else None,
                               base["rate"] if base and base["n"] else None)])
        rows.append([engine, "first card or first source", this_first, base_first_cell,
                     pp_change(this["first_rate"] if this and this["n"] else None,
                               base["first_rate"] if base and base["n"] else None)])

        metrics.add("census", f"{engine}_answers_ok", this["n"] if this else None,
                    base["n"] if base else None,
                    this["n"] - base["n"] if this and base else None, "answers",
                    this["n"] if this else None)
        metrics.add("census", f"{engine}_mention_rate",
                    round(this["rate"], 1) if this and this["n"] else None,
                    round(base["rate"], 1) if base and base["n"] else None,
                    round(this["rate"] - base["rate"], 1) if this and this["n"] and base and base["n"] else None,
                    "%", this["n"] if this else None,
                    round(this["low"], 1) if this and this["n"] else None,
                    round(this["high"], 1) if this and this["n"] else None)
        metrics.add("census", f"{engine}_first_rate",
                    round(this["first_rate"], 1) if this and this["n"] else None,
                    round(base["first_rate"], 1) if base and base["n"] else None,
                    round(this["first_rate"] - base["first_rate"], 1)
                    if this and this["n"] and base and base["n"] else None,
                    "%", this["n"] if this else None)
        full = full_stats.get(engine)
        if full and full["n"]:
            metrics.add("census", f"{engine}_mention_rate_all", round(full["rate"], 1), None, None,
                        "%", full["n"], round(full["low"], 1), round(full["high"], 1))

    lines.append("")
    lines.append(table(["Engine", "Metric", "This week", "Baseline", "Change"], rows))
    note = mde_note(base_stats)
    if note:
        lines.append("")
        lines.append(note)
    return "\n".join(lines)


# -------------------------------------------------------------------- 6 geogrid

def baseline_grid():
    rows = read_json(S3_GRID)
    if not isinstance(rows, list) or not rows:
        return None
    points = len(rows)
    with_results = sum(1 for row in rows if int(float(row.get("n") or 0)) > 0)
    ranks = [float(row.get("rank")) for row in rows if row.get("rank") is not None]
    return {"points": with_results, "grid_points": points, "found": len(ranks),
            "top3": sum(1 for rank in ranks if rank <= 3),
            "top10": sum(1 for rank in ranks if rank <= 10),
            "arp": (sum(ranks) / len(ranks)) if ranks else None}


def geogrid_compact(base):
    if not base:
        return "—"
    return (f"Ventura / pooper scooper service: {base['points']}/{base['grid_points']} points "
            f"returned results, {base['found']} found, ARP {fmt_rank(base['arp'])}")


def norm_query(value):
    return re.sub(r"\s+", " ", str(value or "").strip().lower())


def section_geogrid(out, status, metrics):
    state, reason = surface_state(status, "geogrid")
    base = baseline_grid()
    lines = ["## 6. Geogrid",
             "",
             "ARP is the mean rank at points where Scoop Dogg was found (absent points excluded), "
             "the same definition as the s3 baseline (tools/weekly/baseline/s3). grid_stats also "
             "records an arp that counts an absent point as rank 21; the table does not use it. "
             "`points` counts the grid points that returned results; a 7x7 grid has 49 points."]

    stats = read_json(os.path.join(out, "geogrid", "grid_stats.json")) if state == "ran" else None
    cells = (stats or {}).get("cells") or []
    if state != "ran" or not cells:
        why = not_measured(state, reason) if state != "ran" else not_measured("missing", "grid_stats.json has no cells")
        lines.append("")
        lines.append(table(["Metric", "This week", "Baseline", "Change"],
                           [["Points, found, top3, top10, ARP", why, geogrid_compact(base), "—"]]))
        if base:
            metrics.add("geogrid", "ventura__pooper_scooper_service_points", None, base["points"], None, "points")
            metrics.add("geogrid", "ventura__pooper_scooper_service_found", None, base["found"], None, "points")
            metrics.add("geogrid", "ventura__pooper_scooper_service_top3", None, base["top3"], None, "points")
            metrics.add("geogrid", "ventura__pooper_scooper_service_top10", None, base["top10"], None, "points")
            metrics.add("geogrid", "ventura__pooper_scooper_service_arp", None,
                        round(base["arp"], 2) if base["arp"] is not None else None, None, "rank")
        return "\n".join(lines)

    if stats.get("grid"):
        lines.append("")
        lines.append(f"Grid: {stats['grid'].get('size')}x{stats['grid'].get('size')} at zoom "
                     f"{stats['grid'].get('zoom')}.")
    grid_size = None
    if stats.get("grid") and stats["grid"].get("size"):
        try:
            grid_size = int(stats["grid"]["size"])
        except (TypeError, ValueError):
            grid_size = None

    rows = []
    for item in cells:
        city = str(item.get("city") or "")
        query = str(item.get("query") or "")
        points = int(float(item.get("points") or 0))
        found = int(float(item.get("found") or 0))
        top3 = int(float(item.get("top3") or 0))
        top10 = int(float(item.get("top10") or 0))
        # The s3 baseline's ARP is the mean over points where Scoop Dogg was FOUND. grid_stats
        # also carries an arp that counts absent points as 21; comparing that with the baseline
        # would mix two definitions, so mean_rank is the one the table reads.
        arp = item.get("mean_rank")
        if arp is None:
            arp = item.get("arp")
        arp = float(arp) if arp is not None else None
        grid_total = (grid_size * grid_size) if grid_size else points
        is_base = bool(base) and city.lower().replace("-", " ") == "ventura" \
            and norm_query(query) == "pooper scooper service"
        b = base if is_base else None
        rows.append([city, query, "points with results", fmt_int(points),
                     fmt_int(b["points"]) if b else "—",
                     signed(points - b["points"]) if b else "—"])
        rows.append([city, query, "found", f"{found} of {grid_total} ({pct_str(found, grid_total)})",
                     f"{b['found']} of {b['grid_points']} ({pct_str(b['found'], b['grid_points'])})" if b else "—",
                     signed(found - b["found"]) if b else "—"])
        rows.append([city, query, "top3", f"{top3} ({pct_str(top3, grid_total)})",
                     f"{b['top3']} ({pct_str(b['top3'], b['grid_points'])})" if b else "—",
                     signed(top3 - b["top3"]) if b else "—"])
        rows.append([city, query, "top10", f"{top10} ({pct_str(top10, grid_total)})",
                     f"{b['top10']} ({pct_str(b['top10'], b['grid_points'])})" if b else "—",
                     signed(top10 - b["top10"]) if b else "—"])
        rows.append([city, query, "ARP", fmt_rank(arp), fmt_rank(b["arp"]) if b else "—",
                     signed(arp - b["arp"], 2) if b and arp is not None and b["arp"] is not None else "—"])

        key = f"{slug(city)}__{slug(query)}"
        metrics.add("geogrid", f"{key}_points", points, b["points"] if b else None,
                    points - b["points"] if b else None, "points", points)
        metrics.add("geogrid", f"{key}_found", found, b["found"] if b else None,
                    found - b["found"] if b else None, "points", grid_total)
        metrics.add("geogrid", f"{key}_top3", top3, b["top3"] if b else None,
                    top3 - b["top3"] if b else None, "points", grid_total)
        metrics.add("geogrid", f"{key}_top10", top10, b["top10"] if b else None,
                    top10 - b["top10"] if b else None, "points", grid_total)
        metrics.add("geogrid", f"{key}_arp", round(arp, 2) if arp is not None else None,
                    round(b["arp"], 2) if b and b["arp"] is not None else None,
                    round(arp - b["arp"], 2) if b and arp is not None and b["arp"] is not None else None,
                    "rank", found)

    if base and not any(str(item.get("city") or "").lower().replace("-", " ") == "ventura"
                        and norm_query(item.get("query")) == "pooper scooper service" for item in cells):
        lines.append("")
        lines.append("The baseline cell (Ventura / pooper scooper service) is not in this run, "
                     "so its baseline column is blank.")

    lines.append("")
    lines.append(table(["City", "Query", "Metric", "This week", "Baseline", "Change"], rows))
    return "\n".join(lines)


# ---------------------------------------------------------------------- 7 spend

def section_spend(out, status, metrics):
    spend_path = os.path.join(out, "spend.jsonl")
    spend_rows = read_jsonl(spend_path) if os.path.exists(spend_path) else None
    by_surface = collections.defaultdict(float)
    for row in spend_rows or []:
        by_surface[str(row.get("surface") or "?")] += float(row.get("usd") or 0)

    budget = status.get("budget_usd")
    total = sum(by_surface.values()) if spend_rows is not None else status.get("spend_usd")
    surfaces = list(SPEND_ORDER)
    for name in sorted(by_surface):
        if name not in surfaces:
            surfaces.append(name)

    lines = ["## 7. Spend",
             "",
             "Spend is summed from `spend.jsonl`; the cap is `status.json`'s budget. GSC, GA4 "
             "and the SQL reads are free, so a measured $0 there is a real zero, not missing data."]

    rows = []
    for name in surfaces:
        state, reason = surface_state(status, name)
        if state in ("skipped", "failed"):
            value = not_measured(state, reason)
            metrics.add("spend", f"{name}_usd", None, None, None, "USD")
        elif name in by_surface:
            value = fmt_usd(by_surface[name], 5)
            metrics.add("spend", f"{name}_usd", round(by_surface[name], 5), None, None, "USD")
        elif spend_rows is None and name in ("census", "geogrid"):
            value = not_measured("missing", "spend.jsonl absent")
            metrics.add("spend", f"{name}_usd", None, None, None, "USD")
        elif state == "missing":
            value = "—"
            metrics.add("spend", f"{name}_usd", None, None, None, "USD")
        else:
            value = fmt_usd(0.0, 5)
            metrics.add("spend", f"{name}_usd", 0.0, None, None, "USD")
        rows.append([name, value, "—", "—"])

    if total is None:
        total_cell, remaining = "—", "—"
    else:
        total_cell = fmt_usd(total, 5)
        if isinstance(budget, (int, float)):
            left = budget - total
            remaining = f"{fmt_usd(abs(left), 5)} {'under' if left >= 0 else 'over'}"
        else:
            remaining = "—"
    rows.append(["total", total_cell, f"{fmt_usd(budget, 2)} budget" if isinstance(budget, (int, float)) else "—",
                 remaining])

    metrics.add("spend", "total_usd", round(total, 5) if isinstance(total, (int, float)) else None,
                None, None, "USD")
    metrics.add("spend", "budget_usd", None, budget, None, "USD")

    lines.append("")
    lines.append(table(["Surface", "This week", "Baseline", "Change"], rows))
    return "\n".join(lines)


# ---------------------------------------------------------------------- build

def resolve_date(args, status):
    if args.date:
        try:
            dt.date.fromisoformat(args.date)
        except ValueError:
            raise SystemExit(f"--date must be YYYY-MM-DD, got {args.date!r}")
        return args.date
    value = status.get("date")
    if value:
        return str(value)
    base = os.path.basename(os.path.normpath(args.dir))
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", base):
        return base
    return dt.date.today().isoformat()


def build(out, date, status):
    now = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
    budget = status.get("budget_usd")
    spend_rows = read_jsonl(os.path.join(out, "spend.jsonl")) if os.path.exists(os.path.join(out, "spend.jsonl")) else None
    spend = (sum(float(row.get("usd") or 0) for row in spend_rows)
             if spend_rows is not None else status.get("spend_usd"))
    rel = (os.path.relpath(out, PLAN)
           if os.path.abspath(out) == PLAN or os.path.abspath(out).startswith(PLAN + os.sep)
           else out)
    surface_bits = []
    for name in SURFACE_ORDER:
        state, reason = surface_state(status, name)
        surface_bits.append(f"{name} {state}" + (f" [{reason}]" if reason and state != "ran" else ""))

    smoke = os.path.basename(os.path.normpath(out)).startswith("smoke-")
    header = (
        ("> **SMOKE RUN - not a weekly reading.** One prompt, one run, one city, one query; it checks the plumbing "
         "and its numbers must never be compared with a week.\n\n" if smoke else "")
        + f"# Weekly measurement — {date}{' (smoke)' if smoke else ''}\n\n"
        f"Run `{rel}` · generated {now} · budget {fmt_usd(budget, 2) if isinstance(budget, (int, float)) else '—'} "
        f"· spend {fmt_usd(spend, 5) if isinstance(spend, (int, float)) else '—'}\n\n"
        f"Surfaces: {'; '.join(surface_bits)}\n\n"
        "Baselines are the frozen 2026-12-11 files under `tools/weekly/baseline/` "
        "(`lead/`, `s2/`, `s3/`). They are read, never written."
    )

    metrics = Metrics()
    sections = [
        section_index(out, status, metrics),
        section_gsc(out, status, metrics),
        section_ga4(out, status, metrics),
        section_sql(out, status, metrics),
        section_census(out, status, metrics),
        section_geogrid(out, status, metrics),
        section_spend(out, status, metrics),
    ]
    body = header + "\n\n" + "\n\n".join(sections) + "\n\n" \
        + "*Generated by `scripts/weekly/report.py`. `metrics.csv` has one row per metric.*\n"
    return body, metrics


def main():
    parser = argparse.ArgumentParser(
        description="Build the weekly measurement report and metrics.csv from a weekly run directory.",
        epilog="Reads the run's status.json, url_inspection.jsonl, census/, geogrid/, gsc-ga4/ and "
               "sql/, compares each surface with the frozen 2026-12-11 baselines, and writes "
               "metrics.csv into the run directory. A skipped or failed surface prints "
               "'not measured — <reason>', never a zero. The report is one markdown table per "
               "surface with this week, baseline and change.")
    parser.add_argument("--dir", required=True, help="weekly run directory, e.g. data/weekly/2026-12-18")
    parser.add_argument("--out", help="report path (default reports/weekly-<date>.md under the plan)")
    parser.add_argument("--date", help="week label YYYY-MM-DD (default: status.json's date)")
    args = parser.parse_args()

    out = os.path.abspath(args.dir)
    status = read_json(os.path.join(out, "status.json")) or {}
    if not status:
        print(f"[report] no status.json in {out}; every surface will print not measured", file=sys.stderr)
    date = resolve_date(args, status)

    report_path = os.path.abspath(args.out) if args.out else os.path.join(PLAN, "reports", f"weekly-{date}.md")
    os.makedirs(os.path.dirname(report_path), exist_ok=True)
    os.makedirs(out, exist_ok=True)

    text, metrics = build(out, date, status)
    with open(report_path, "w") as f:
        f.write(text)
    metrics_path = os.path.join(out, "metrics.csv")
    metrics.write(metrics_path)

    print(f"wrote {report_path}")
    print(f"wrote {metrics_path} ({len(metrics.rows)} metrics)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
