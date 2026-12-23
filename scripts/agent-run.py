#!/usr/bin/env python3
"""Long Tail Agent — rule-based autonomous analyst agent for Solana markets.

The agent runs on a schedule (every 10 minutes), fetches live market data
from the CoinGecko Pro API through the custom.coingecko helper (which
authenticates through the secure vault — this script never sees, prints or
stores any API key), applies deterministic detection rules to the numbers,
and writes agent.json into the repo root. The static site renders that
briefing first and only uses live fetching as a background refresh.

HONESTY: this agent is RULE-BASED. It runs fixed detection rules over live
numbers and writes plain-language findings from those numbers. It does not
use a large language model, and nothing in this repo claims otherwise.

Detection rules (all computed from live numbers, nothing hardcoded):
  SURGE  trending pool +100% in 24h AND 24h volume > $1,000,000
  DUMP   trending pool -50% in 24h or worse
  RWA    tokenized stock (NVDAx, TTWO, BRK.Bx, SPYx, QQQx, TSLAx, AAPLx,
         MSFTx, GOOGLx, AMZNx, METAx) with |24h change| > 10%
  FRESH  new pool, 24h volume > $5,000 AND age < 60 minutes
  FLOW   buy/sell ratio > 1.3 (net buying) or < 0.8 (net selling) across
         trending pools

Signal score 0-100 (per finding):
  score = 100 * (0.55*magnitude + 0.30*volume + 0.15*recency)
  magnitude: |24h change| normalized per type — SURGE caps at 300%,
             DUMP caps at 100% (a -50% move is already severe), RWA caps
             at 50%, FRESH uses volume (caps at $50,000), FLOW uses
             |ratio - 1| (caps at 1.0).
  volume:    log10(24h volume) / 7 — $10M scores 1.0, $1M scores ~0.86.
  recency:   FRESH pools score 1.0 if < 10 min old, 0.85 if < 30 min,
             0.7 if < 60 min. SURGE/DUMP/RWA score 1.0 when the 1h move
             agrees in sign with the 24h move, 0.5 when it disagrees,
             0.75 when unknown. FLOW scores 0.8 (no recency).
  severity:  score >= 75 high, >= 50 medium, otherwise low.

Market regime (breadth rule):
  risk-on:  >= 60% of trending pools are up AND buy/sell ratio >= 1.15
  risk-off: >= 60% of trending pools are down AND buy/sell ratio <= 0.9
  neutral:  anything else.

Memory: if a previous agent.json exists, findings are compared with the
previous run — NEW findings, RESOLVED findings (a token that flagged last
run but no longer meets the bar), and cooling/heating trends (a mover whose
|24h change| rose or fell by more than 10%) are recorded.

Usage (from anywhere):
  python3 scripts/agent-run.py

Exit code: 0 on success; non-zero if a core endpoint (prices or trending
pools) failed after retries. Prints exactly one summary line to stdout.
"""

import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone

HELPER = os.path.expanduser(
    "~/workspace/custom-connectors/custom.coingecko/bin/coingecko.py"
)
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_PATH = os.path.join(REPO_ROOT, "agent.json")

MAX_ATTEMPTS = 3  # initial attempt + 2 retries
RETRY_DELAYS = (2, 4)  # seconds before retry 1 and retry 2
CALL_TIMEOUT = 60  # seconds per helper invocation

# (snapshot key, failed-name, helper argv, extract)
ENDPOINTS = [
    (
        "prices",
        "SOL / BTC prices",
        ["simple-price", "--ids", "solana,bitcoin"],
        lambda r: r if isinstance(r, dict) else {},
    ),
    (
        "trending",
        "trending pools",
        ["trending-pools", "--network", "solana", "--limit", "20"],
        lambda r: r.get("data", []) if isinstance(r, dict) else [],
    ),
    (
        "newPools",
        "new pools",
        ["new-pools", "--network", "solana", "--limit", "20"],
        lambda r: r.get("data", []) if isinstance(r, dict) else [],
    ),
    (
        "markets",
        "large-cap markets",
        ["coins-markets", "--per-page", "50"],
        lambda r: r if isinstance(r, list) else [],
    ),
    (
        "topGainersLosers",
        "top gainers/losers",
        ["top-gainers-losers"],
        lambda r: r if isinstance(r, dict) else None,
    ),
]

FALLBACKS = {
    "prices": {},
    "trending": [],
    "newPools": [],
    "markets": [],
    "topGainersLosers": None,
}

CORE_KEYS = ("prices", "trending")

# Detection thresholds — the rules, in one place.
SURGE_MIN_CHG = 100.0
SURGE_MIN_VOL = 1_000_000
DUMP_MAX_CHG = -50.0
RWA_MIN_ABS_CHG = 10.0
FRESH_MIN_VOL = 5_000
FRESH_MAX_AGE_MIN = 60
FLOW_BUY_RATIO = 1.3
FLOW_SELL_RATIO = 0.8

RWA_TICKERS = {
    "NVDAX", "TTWO", "BRK.BX", "SPYX", "QQQX", "TSLAX", "AAPLX",
    "MSFTX", "GOOGLX", "AMZNX", "METAX",
}
RWA_SYMBOLS = {"NVDAx", "TTWO", "BRK.Bx", "SPYx", "QQQx", "TSLAx", "AAPLx",
               "MSFTx", "GOOGLx", "AMZNx", "METAx"}

HISTORY_KEEP = 8  # runs kept in the run-history strip


def num(v, default=0.0):
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def slug(name):
    return re.sub(r"[^a-z0-9]+", "-", str(name).lower()).strip("-")


def pool_stats(pool):
    a = pool.get("attributes") or {}
    chg = a.get("price_change_percentage") or {}
    vol = a.get("volume_usd") or {}
    tx = a.get("transactions") or {}
    tx24 = tx.get("h24") or {}
    created = a.get("pool_created_at")
    age_min = None
    if created:
        try:
            t = datetime.fromisoformat(str(created).replace("Z", "+00:00"))
            age_min = max(0.0, (datetime.now(timezone.utc) - t).total_seconds() / 60.0)
        except ValueError:
            age_min = None
    return {
        "name": a.get("name") or "—",
        "address": a.get("address") or "",
        "price": num(a.get("base_token_price_usd")),
        "chg24": num(chg.get("h24")) if chg.get("h24") is not None else None,
        "chg1h": num(chg.get("h1")) if chg.get("h1") is not None else None,
        "vol24": num(vol.get("h24")),
        "reserve": num(a.get("reserve_in_usd")),
        "createdAt": created,
        "ageMin": age_min,
        "dex": ((pool.get("relationships") or {}).get("dex") or {}).get("data", {}).get("id", ""),
        "buys": num(tx24.get("buys")),
        "sells": num(tx24.get("sells")),
    }


def is_tokenized_stock(name):
    parts = [p.strip() for p in str(name or "").split(" / ")]
    for s in parts:
        if s in RWA_SYMBOLS:
            return True
        if re.match(r"^[A-Z]{2,5}x$", s):
            return True
        if s.upper() in RWA_TICKERS:
            return True
    return False


def fetch_one(argv):
    """Run one helper command; return parsed JSON or None on any failure."""
    for attempt in range(MAX_ATTEMPTS):
        try:
            proc = subprocess.run(
                [sys.executable, HELPER] + argv,
                capture_output=True,
                text=True,
                timeout=CALL_TIMEOUT,
            )
        except (subprocess.TimeoutExpired, OSError):
            proc = None
        if proc is not None and proc.returncode == 0:
            try:
                return json.loads(proc.stdout)
            except (json.JSONDecodeError, ValueError):
                pass
        if attempt < MAX_ATTEMPTS - 1:
            time.sleep(RETRY_DELAYS[attempt])
    return None


def fmt_usd(n):
    n = num(n)
    if n == 0:
        return "$0"
    if n >= 1e9:
        return "$" + format(n / 1e9, ".2f") + "B"
    if n >= 1e6:
        return "$" + format(n / 1e6, ".2f") + "M"
    if n >= 1e3:
        return "$" + format(n / 1e3, ".1f") + "K"
    if n >= 1:
        return "$" + format(n, ",.2f")
    return "$" + format(n, ".3g")


def fmt_pct(n):
    if n is None:
        return "—"
    return ("+" if n >= 0 else "") + format(num(n), ".2f") + "%"


def fmt_price_usd(n):
    n = num(n)
    if n == 0:
        return "—"
    if n >= 1000:
        return "$" + format(n, ",.0f")
    if n >= 1:
        return "$" + format(n, ".2f")
    return "$" + format(n, ".4f")


def fmt_age(age_min):
    if age_min is None:
        return "—"
    if age_min < 1:
        return "just now"
    if age_min < 60:
        return "{}m old".format(int(age_min))
    return "{:.1f}h old".format(age_min / 60.0)


def score_finding(kind, chg, vol, age_min=None, h1=None, ratio=None):
    """Signal score 0-100 from magnitude x volume x recency (see docstring)."""
    if kind in ("SURGE",):
        mag = min(abs(chg) / 300.0, 1.0)
    elif kind == "DUMP":
        mag = min(abs(chg) / 100.0, 1.0)
    elif kind == "RWA":
        mag = min(abs(chg) / 50.0, 1.0)
    elif kind == "FRESH":
        mag = min(vol / 50000.0, 1.0)
    else:  # FLOW
        mag = min(abs((ratio or 1.0) - 1.0), 1.0)
    volf = min(max(math.log10(vol + 1.0), 0.0) / 7.0, 1.0)
    if kind == "FRESH":
        recf = 1.0 if (age_min or 999) <= 10 else 0.85 if (age_min or 999) <= 30 else 0.7
    elif kind == "FLOW":
        recf = 0.8
    else:
        if h1 is None:
            recf = 0.75
        elif (h1 >= 0) == (chg >= 0):
            recf = 1.0
        else:
            recf = 0.5
    return max(5, min(99, round(100 * (0.55 * mag + 0.30 * volf + 0.15 * recf))))


def severity_for(score):
    if score >= 75:
        return "high"
    if score >= 50:
        return "medium"
    return "low"


def analyze(snapshot):
    """Apply the detection rules to fetched data. Returns the agent output
    (everything except generatedAt / history, which main() adds)."""
    trending = [pool_stats(p) for p in snapshot["trending"]]
    new_pools = [pool_stats(p) for p in snapshot["newPools"]]
    prices = snapshot["prices"] if isinstance(snapshot["prices"], dict) else {}

    # ---- breadth: the agent reads the whole market, not just the outliers
    chgs = sorted(p["chg24"] for p in trending if p["chg24"] is not None)
    gainers = sum(1 for c in chgs if c > 0)
    losers = sum(1 for c in chgs if c < 0)
    median_move = chgs[len(chgs) // 2] if chgs else 0.0
    total_vol = sum(p["vol24"] for p in trending)
    buys = sum(p["buys"] for p in trending)
    sells = sum(p["sells"] for p in trending)
    ratio = (buys / sells) if sells else 0.0

    if gainers >= 0.6 * max(1, len(chgs)) and ratio >= 1.15:
        regime = "risk-on"
    elif losers >= 0.6 * max(1, len(chgs)) and ratio <= 0.9:
        regime = "risk-off"
    else:
        regime = "neutral"
    regime_rule = (
        "risk-on when >=60% of trending pools are up and buys/sells >= 1.15; "
        "risk-off when >=60% are down and buys/sells <= 0.9; otherwise neutral"
    )

    breadth = {
        "gainers": gainers,
        "losers": losers,
        "flat": len(chgs) - gainers - losers,
        "poolsChecked": len(chgs),
        "medianMove": round(median_move, 2),
        "totalVolumeUsd": round(total_vol, 2),
        "buys": int(buys),
        "sells": int(sells),
        "buySellRatio": round(ratio, 2),
    }

    # ---- findings (dedupe by pool name: the strongest signal wins)
    by_name = {}

    def add_finding(kind, pool, title, detail, reasoning, evidence):
        score = score_finding(
            kind,
            pool["chg24"] if pool["chg24"] is not None else 0.0,
            pool["vol24"],
            age_min=pool["ageMin"],
            h1=pool["chg1h"],
        )
        f = {
            "id": kind.lower() + "-" + slug(pool["name"]),
            "type": kind,
            "severity": severity_for(score),
            "score": score,
            "title": title,
            "detail": detail,
            "reasoning": reasoning,
            "evidence": evidence,
            "pool": pool["name"],
        }
        prev = by_name.get(pool["name"])
        if prev is None or score > prev["score"]:
            by_name[pool["name"]] = f

    for p in trending:
        if p["chg24"] is None:
            continue
        ev = {
            "chg24": p["chg24"],
            "chg1h": p["chg1h"],
            "vol24": round(p["vol24"], 2),
            "priceUsd": p["price"],
            "buys24h": int(p["buys"]),
            "sells24h": int(p["sells"]),
            "dex": p["dex"],
        }
        if p["chg24"] >= SURGE_MIN_CHG and p["vol24"] > SURGE_MIN_VOL:
            add_finding(
                "SURGE", p,
                "SURGE: {} {} on {} volume".format(p["name"], fmt_pct(p["chg24"]), fmt_usd(p["vol24"])),
                "{} is up {} in 24h with {} of volume — the largest surge in today's trending pools.".format(
                    p["name"], fmt_pct(p["chg24"]), fmt_usd(p["vol24"])),
                "Flagged because {} is up {} in 24h on {} of volume — a move this large with real volume is a surge, not noise.".format(
                    p["name"], fmt_pct(p["chg24"]), fmt_usd(p["vol24"])),
                ev,
            )
        if p["chg24"] <= DUMP_MAX_CHG:
            add_finding(
                "DUMP", p,
                "DUMP: {} {} on {} volume".format(p["name"], fmt_pct(p["chg24"]), fmt_usd(p["vol24"])),
                "{} is down {} in 24h with {} of volume — a drop of 50% or more.".format(
                    p["name"], fmt_pct(p["chg24"]), fmt_usd(p["vol24"])),
                "Flagged because {} is down {} in 24h on {} of volume — a drop of 50% or more is a dump signal.".format(
                    p["name"], fmt_pct(p["chg24"]), fmt_usd(p["vol24"])),
                ev,
            )
        if is_tokenized_stock(p["name"]) and abs(p["chg24"]) > RWA_MIN_ABS_CHG:
            add_finding(
                "RWA", p,
                "RWA: {} {} in 24h".format(p["name"], fmt_pct(p["chg24"])),
                "{} is a tokenized stock moving {} in 24h on {} of volume — real-world assets onchain.".format(
                    p["name"], fmt_pct(p["chg24"]), fmt_usd(p["vol24"])),
                "Flagged because {} is a tokenized stock moving {} in 24h — real-world assets rarely move this far this fast onchain.".format(
                    p["name"], fmt_pct(p["chg24"])),
                ev,
            )

    for p in new_pools:
        if p["vol24"] > FRESH_MIN_VOL and p["ageMin"] is not None and p["ageMin"] < FRESH_MAX_AGE_MIN:
            ev = {
                "chg24": p["chg24"],
                "vol24": round(p["vol24"], 2),
                "priceUsd": p["price"],
                "ageMin": round(p["ageMin"], 1),
                "buys24h": int(p["buys"]),
                "sells24h": int(p["sells"]),
                "dex": p["dex"],
            }
            add_finding(
                "FRESH", p,
                "FRESH: {} — {} volume, {}".format(p["name"], fmt_usd(p["vol24"]), fmt_age(p["ageMin"])),
                "{} launched {} and already did {} of 24h volume.".format(
                    p["name"], fmt_age(p["ageMin"]), fmt_usd(p["vol24"])),
                "Flagged because {} launched {} and already did {} of 24h volume — early volume this fast is worth watching.".format(
                    p["name"], fmt_age(p["ageMin"]), fmt_usd(p["vol24"])),
                ev,
            )

    findings = sorted(by_name.values(), key=lambda f: f["score"], reverse=True)

    # FLOW is a market-wide finding, not a pool — scored on total volume.
    if ratio > FLOW_BUY_RATIO or (0 < ratio < FLOW_SELL_RATIO):
        direction = "net buying" if ratio > 1 else "net selling"
        score = score_finding("FLOW", 0.0, total_vol, ratio=ratio)
        findings.append({
            "id": "flow-tape",
            "type": "FLOW",
            "severity": severity_for(score),
            "score": score,
            "title": "FLOW: tape is {} — buys are {:.2f}x sells".format(direction, ratio),
            "detail": "Across today's trending pools there were {:,} buys against {:,} sells — the tape leans {}.".format(
                int(buys), int(sells), direction),
            "reasoning": "Flagged because buys outnumber sells {:.2f}x across trending pools — the tape is {}.".format(
                ratio, direction),
            "evidence": {
                "buys24h": int(buys), "sells24h": int(sells),
                "buySellRatio": round(ratio, 2), "totalVolumeUsd": round(total_vol, 2),
            },
            "pool": None,
        })
        findings.sort(key=lambda f: f["score"], reverse=True)

    # ---- ignored: near-misses, with the reason each one was passed over
    ignored = []
    surge_miss = sorted(
        (p for p in trending if p["chg24"] is not None and 50 <= p["chg24"] < SURGE_MIN_CHG and p["vol24"] > SURGE_MIN_VOL),
        key=lambda p: -p["chg24"],
    )
    for p in surge_miss[:1]:
        ignored.append({"item": p["name"], "reason": "Ignored: up {} — below the +100% surge bar despite {} of volume.".format(fmt_pct(p["chg24"]), fmt_usd(p["vol24"]))})
    dump_miss = sorted(
        (p for p in trending if p["chg24"] is not None and DUMP_MAX_CHG < p["chg24"] <= -25),
        key=lambda p: p["chg24"],
    )
    for p in dump_miss[:1]:
        ignored.append({"item": p["name"], "reason": "Ignored: down {} — above the -50% dump bar.".format(fmt_pct(p["chg24"]))})
    fresh_miss = sorted(
        (p for p in new_pools if 1000 < p["vol24"] <= FRESH_MIN_VOL and p["ageMin"] is not None and p["ageMin"] < FRESH_MAX_AGE_MIN),
        key=lambda p: -p["vol24"],
    )
    for p in fresh_miss[:1]:
        ignored.append({"item": p["name"], "reason": "Ignored: new pool, only {} of volume — below the $5,000 fresh bar.".format(fmt_usd(p["vol24"]))})
    rwa_miss = sorted(
        (p for p in trending if is_tokenized_stock(p["name"]) and p["chg24"] is not None and abs(p["chg24"]) <= RWA_MIN_ABS_CHG),
        key=lambda p: -abs(p["chg24"]),
    )
    for p in rwa_miss[:1]:
        ignored.append({"item": p["name"], "reason": "Ignored: tokenized stock moving only {} — below the 10% RWA bar.".format(fmt_pct(p["chg24"]))})
    if not ignored:
        ignored.append({"item": "—", "reason": "Nothing was close to a bar this run — every checked pool was either a clear signal or clearly below every threshold."})

    # ---- watchlist: top 3 movers + top 2 tokenized stocks
    by_abs = sorted((p for p in trending if p["chg24"] is not None), key=lambda p: -abs(p["chg24"]))
    watch = []
    for p in by_abs[:3]:
        watch.append({"name": p["name"], "chg24": p["chg24"], "vol24": round(p["vol24"], 2), "kind": "mover"})
    rwa = sorted((p for p in trending if is_tokenized_stock(p["name"]) and p["chg24"] is not None), key=lambda p: -abs(p["chg24"]))
    for p in rwa[:2]:
        if not any(w["name"] == p["name"] for w in watch):
            watch.append({"name": p["name"], "chg24": p["chg24"], "vol24": round(p["vol24"], 2), "kind": "tokenized stock"})

    # ---- briefing: 4 labeled parts, written from the actual numbers
    sol = prices.get("solana", {}) if isinstance(prices, dict) else {}
    btc = prices.get("bitcoin", {}) if isinstance(prices, dict) else {}
    regime_word = {"risk-on": "Risk-on", "risk-off": "Risk-off", "neutral": "Neutral"}[regime]
    lean = "buyers" if ratio >= 1 else "sellers" if ratio else "neither side"
    briefing = {
        "regime": "{}: {} of {} trending pools are up (median move {}), and buys outnumber sells {:.2f}x — breadth favors {}. SOL is {} ({}), BTC is {} ({}).".format(
            regime_word, gainers, len(chgs), fmt_pct(median_move), ratio, lean,
            fmt_price_usd(sol.get("usd")) if sol.get("usd") else "—", fmt_pct(sol.get("usd_24h_change")),
            fmt_price_usd(btc.get("usd")) if btc.get("usd") else "—", fmt_pct(btc.get("usd_24h_change"))),
        "topSignal": "",
        "freshListings": "",
        "risks": "",
    }
    if findings:
        top = findings[0]
        briefing["topSignal"] = "Top signal (score {}/100): {}. {}".format(top["score"], top["title"], top["reasoning"])
    else:
        briefing["topSignal"] = "No pool cleared any detection bar this run — the market is quiet by the agent's rules."
    fresh = [f for f in findings if f["type"] == "FRESH"]
    if fresh:
        briefing["freshListings"] = "{} new pool{} cleared the $5,000 bar in the last hour, led by {} — {}.".format(
            len(fresh), "s" if len(fresh) != 1 else "", fresh[0]["pool"], fresh[0]["detail"].rstrip("."))
    else:
        briefing["freshListings"] = "No new pool cleared the $5,000 volume bar in the last hour; {} new pools were checked.".format(len(new_pools))
    dumps = [f for f in findings if f["type"] == "DUMP"]
    if dumps:
        worst = dumps[0]
        briefing["risks"] = "{} is down {} on {} of volume, and {} pool{} are down 50% or more. Size positions accordingly — this is not financial advice.".format(
            worst["pool"], fmt_pct(worst["evidence"]["chg24"]), fmt_usd(worst["evidence"]["vol24"]),
            len(dumps), "s" if len(dumps) != 1 else "")
    else:
        losers_sorted = sorted((p for p in trending if p["chg24"] is not None), key=lambda p: p["chg24"])
        if losers_sorted:
            worst = losers_sorted[0]
            briefing["risks"] = "No dump signal — the steepest loser is {} at {} on {} of volume.".format(
                worst["name"], fmt_pct(worst["chg24"]), fmt_usd(worst["vol24"]))
        else:
            briefing["risks"] = "No dump signal and no losing pool in the trending list."

    tgl = snapshot["topGainersLosers"] if isinstance(snapshot.get("topGainersLosers"), dict) else {}
    tg = tgl.get("top_gainers") or []
    tl = tgl.get("top_losers") or []
    cross_check = None
    if tg and tl:
        cross_check = {
            "topGainer": {"name": tg[0].get("name"), "chg24": num(tg[0].get("usd_24h_change"))},
            "topLoser": {"name": tl[0].get("name"), "chg24": num(tl[0].get("usd_24h_change"))},
        }

    return {
        "regime": regime,
        "regimeRule": regime_rule,
        "briefing": briefing,
        "breadth": breadth,
        "prices": {
            "solana": {"usd": sol.get("usd"), "usd_24h_change": sol.get("usd_24h_change")},
            "bitcoin": {"usd": btc.get("usd"), "usd_24h_change": btc.get("usd_24h_change")},
        },
        "findings": findings,
        "ignored": ignored,
        "watchlist": watch,
        "crossCheck": cross_check,
        "runLog": {
            "checked": {
                "trendingPools": len(snapshot["trending"]),
                "newPools": len(snapshot["newPools"]),
                "markets": len(snapshot["markets"]),
                "topGainersLosers": (len(tg) + len(tl)) if (tg or tl) else 0,
            },
            "found": len(findings),
            "ignored": len(ignored),
            "failed": list(snapshot["failed"]),
        },
    }


def apply_memory(result, prev):
    """Compare with the previous run: NEW / RESOLVED / cooling / heating."""
    if not prev or not isinstance(prev, dict):
        for f in result["findings"]:
            f["change"] = "new"
            f["prevChg"] = None
        for w in result["watchlist"]:
            w["note"] = "new"
        result["resolved"] = []
        return
    prev_findings = {}
    for f in prev.get("findings") or []:
        prev_findings[(f.get("type"), f.get("pool"))] = f
    current_keys = set()
    for f in result["findings"]:
        key = (f["type"], f["pool"])
        current_keys.add(key)
        old = prev_findings.get(key)
        if old is None:
            f["change"] = "new"
            f["prevChg"] = None
        else:
            f["prevChg"] = old.get("evidence", {}).get("chg24")
            old_abs = abs(num(old.get("evidence", {}).get("chg24")))
            new_abs = abs(num(f["evidence"].get("chg24")))
            if old_abs > 0 and new_abs > old_abs * 1.1:
                f["change"] = "heating"
            elif old_abs > 0 and new_abs < old_abs * 0.9:
                f["change"] = "cooling"
            else:
                f["change"] = "steady"
    resolved = []
    for key, old in prev_findings.items():
        if key not in current_keys:
            resolved.append({
                "name": old.get("pool"),
                "type": old.get("type"),
                "prevChg": old.get("evidence", {}).get("chg24"),
                "prevScore": old.get("score"),
                "note": "No longer meets the bar — it flagged last run and is gone now.",
            })
    result["resolved"] = sorted(resolved, key=lambda r: -(r["prevScore"] or 0))

    prev_watch = {w.get("name"): w for w in prev.get("watchlist") or []}
    for w in result["watchlist"]:
        old = prev_watch.get(w["name"])
        if old is None:
            w["note"] = "new"
        else:
            old_chg = num(old.get("chg24"))
            new_chg = num(w["chg24"])
            if old_chg and abs(new_chg) > abs(old_chg) * 1.1:
                w["note"] = "heating: {} → {}".format(fmt_pct(old_chg), fmt_pct(new_chg))
            elif old_chg and abs(new_chg) < abs(old_chg) * 0.9:
                w["note"] = "cooling: {} → {}".format(fmt_pct(old_chg), fmt_pct(new_chg))
            else:
                w["note"] = "steady"


def load_prev():
    try:
        with open(DATA_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def main():
    started = time.time()
    generated_at = datetime.now(timezone.utc).isoformat()
    snapshot = {"fetchedAt": generated_at, "failed": []}
    failed_keys = []
    for key, failed_name, argv, extract in ENDPOINTS:
        result = fetch_one(argv)
        if result is None:
            snapshot[key] = FALLBACKS[key]
            snapshot["failed"].append(failed_name)
            failed_keys.append(key)
        else:
            snapshot[key] = extract(result)

    prev = load_prev()
    result = analyze(snapshot)
    apply_memory(result, prev)

    top = result["findings"][0] if result["findings"] else None
    run_summary = {
        "generatedAt": generated_at,
        "regime": result["regime"],
        "found": len(result["findings"]),
        "ignored": len(result["ignored"]),
        "resolved": len(result["resolved"]),
        "topScore": top["score"] if top else 0,
        "topFinding": top["title"] if top else None,
    }
    runs = list((prev or {}).get("runs") or [])
    runs.append(run_summary)
    result["runs"] = runs[-HISTORY_KEEP:]
    result["generatedAt"] = generated_at
    result["runLog"]["durationMs"] = int((time.time() - started) * 1000)

    # Atomic write: temp file in the same directory, then replace.
    fd, tmp_path = tempfile.mkstemp(dir=REPO_ROOT, prefix="agent.json.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, separators=(",", ":"))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, DATA_PATH)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise

    sol = snapshot["prices"].get("solana", {}) if isinstance(snapshot["prices"], dict) else {}
    print(
        "agent run generatedAt={} regime={} SOL={} findings={} ignored={} resolved={} "
        "topScore={} failed={}".format(
            generated_at,
            result["regime"],
            ("$" + str(sol.get("usd"))) if sol.get("usd") is not None else "—",
            len(result["findings"]),
            len(result["ignored"]),
            len(result["resolved"]),
            top["score"] if top else 0,
            ",".join(snapshot["failed"]) if snapshot["failed"] else "none",
        )
    )
    if any(k in failed_keys for k in CORE_KEYS):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
