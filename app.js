/* Long Tail Agent — rule-based autonomous analyst for Solana markets.
   Static site, no backend. The agent briefing is produced by
   scripts/agent-run.py (CoinGecko Pro API, every 10 min) and written to
   agent.json; this page renders that briefing first, then refreshes the
   analysis live in the background from the public CoinGecko API.
   The analysis rules here are the same deterministic rules the agent
   script uses — no LLM anywhere. Thresholds:
   SURGE: trending pool +100% 24h AND vol 24h > $1M
   DUMP:  trending pool -50% 24h or worse
   RWA:   tokenized stock with |24h change| > 10%
   FRESH: new pool, vol 24h > $5K AND age < 60 min
   FLOW:  buy/sell ratio > 1.3 or < 0.8 across trending pools
   Score 0-100 = 100 * (0.55*magnitude + 0.30*volume + 0.15*recency);
   severity: >= 75 high, >= 50 medium, else low.
   Regime: risk-on when >=60% of trending pools are up and buys/sells
   >= 1.15; risk-off when >=60% are down and buys/sells <= 0.9;
   otherwise neutral.
   Endpoints used (live, no key):
   - /onchain/networks/solana/trending_pools
   - /onchain/networks/solana/new_pools
   - /simple/price?ids=solana,bitcoin
   - /coins/markets?vs_currency=usd&per_page=50
   - /coins/top_gainers_losers (Pro key only)
*/
(function () {
  'use strict';

  var API_PUBLIC = 'https://api.coingecko.com/api/v3';
  var API_PRO = 'https://pro-api.coingecko.com/api/v3';
  var CACHE_KEY = 'lta_cache_v1';
  var CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
  var KEY_STORE = 'lta_cg_key';
  var SNAPSHOT_MAX_AGE_MS = 60 * 60 * 1000; // agent.json valid for 60 min
  var RUN_INTERVAL_MS = 10 * 60 * 1000; // agent runs every 10 minutes

  var SURGE_MIN_CHG = 100, SURGE_MIN_VOL = 1000000;
  var DUMP_MAX_CHG = -50, RWA_MIN_ABS_CHG = 10;
  var FRESH_MIN_VOL = 5000, FRESH_MAX_AGE_MIN = 60;
  var FLOW_BUY_RATIO = 1.3, FLOW_SELL_RATIO = 0.8;

  var RWA_TICKERS = new Set(['TTWO', 'AAPL', 'NVDA', 'TSLA', 'MSFT', 'AMZN', 'GOOGL', 'GOOG', 'META', 'AMD', 'NFLX', 'SPY', 'QQQ', 'GLD', 'MSTR', 'COIN', 'HOOD', 'PLTR']);
  var RWA_SYMBOLS = new Set(['NVDAx', 'TTWO', 'BRK.Bx', 'SPYx', 'QQQx', 'TSLAx', 'AAPLx', 'MSFTx', 'GOOGLx', 'AMZNx', 'METAx']);

  /* ---------- helpers ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function num(v) { var n = parseFloat(v); return isNaN(n) ? 0 : n; }
  function fmtUsd(n) {
    n = num(n);
    if (n === 0) return '$0';
    if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return '$' + (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return '$' + (n / 1e3).toFixed(1) + 'K';
    if (n >= 1) return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 2 });
    return '$' + n.toPrecision(3);
  }
  function fmtPrice(n) {
    n = num(n);
    if (n === 0) return '—';
    if (n >= 1000) return '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
    if (n >= 1) return '$' + n.toFixed(2);
    if (n >= 0.01) return '$' + n.toFixed(4);
    return '$' + n.toPrecision(3);
  }
  function fmtPct(n) {
    if (n == null || isNaN(n)) return '—';
    return (n >= 0 ? '+' : '') + num(n).toFixed(2) + '%';
  }
  function fmtInt(n) { return Math.round(num(n)).toLocaleString('en-US'); }
  function fmtCompact(n) {
    n = num(n);
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    return fmtInt(n);
  }
  function fmtClock(ts) {
    return new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  }
  function fmtClockSec(ts) {
    return new Date(ts).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  function fmtAgeMin(m) {
    if (m == null || isNaN(m)) return '—';
    if (m < 1) return 'just now';
    if (m < 60) return Math.floor(m) + 'm old';
    return (m / 60).toFixed(1).replace(/\.0$/, '') + 'h old';
  }
  function slug(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }
  function dexLabel(id) {
    if (!id) return '—';
    return id.replace(/-/g, ' ').replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  }
  function isTokenizedStock(name) {
    var parts = String(name || '').split(' / ');
    for (var i = 0; i < parts.length; i++) {
      var s = (parts[i] || '').trim();
      if (RWA_SYMBOLS.has(s)) return true;
      if (/^[A-Z]{2,5}x$/.test(s)) return true;
      if (RWA_TICKERS.has(s.toUpperCase())) return true;
    }
    return false;
  }

  /* ---------- API ---------- */
  function getKey() {
    try { return localStorage.getItem(KEY_STORE) || ''; } catch (e) { return ''; }
  }
  function sleep(ms) { return new Promise(function (res) { setTimeout(res, ms); }); }
  function apiFetch(path, allowKey) {
    var key = allowKey && getKey();
    var headers = { 'Accept': 'application/json' };
    if (key) headers['x-cg-pro-api-key'] = key;
    var publicHeaders = { 'Accept': 'application/json' };
    var fellBack = false;
    function attempt(n) {
      var usePro = key && !fellBack;
      return fetch((usePro ? API_PRO : API_PUBLIC) + path, { headers: usePro ? headers : publicHeaders }).then(function (r) {
        if (r.ok) return r.json();
        if (r.status === 401 && key && !fellBack) { fellBack = true; return attempt(n); }
        if ((r.status === 401 || r.status === 429) && n < 2) {
          return sleep(n === 0 ? 1200 : 2400).then(function () { return attempt(n + 1); });
        }
        throw new Error('CoinGecko API error ' + r.status + ' for ' + path);
      });
    }
    return attempt(0);
  }
  function readCache() {
    try {
      var raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      var c = JSON.parse(raw);
      if (!c || !c.ts || !c.payload) return null;
      return c;
    } catch (e) { return null; }
  }
  function writeCache(payload) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), payload: payload })); } catch (e) { /* storage full/blocked */ }
  }
  function fetchAll() {
    var failed = [];
    function guard(name, fallback, p) {
      return p.catch(function () { failed.push(name); return fallback; });
    }
    var requests = [
      guard('trending pools', [], apiFetch('/onchain/networks/solana/trending_pools', true).then(function (j) { return j.data || []; })),
      guard('new pools', [], apiFetch('/onchain/networks/solana/new_pools', true).then(function (j) { return j.data || []; })),
      guard('SOL / BTC prices', {}, apiFetch('/simple/price?ids=solana,bitcoin&vs_currencies=usd&include_24hr_change=true', true)),
      guard('large-cap markets', [], apiFetch('/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=50&page=1&price_change_percentage=24h', true))
    ];
    if (getKey()) {
      requests.push(apiFetch('/coins/top_gainers_losers?vs_currency=usd', true).catch(function () { return null; }));
    } else {
      requests.push(Promise.resolve(null));
    }
    return Promise.all(requests).then(function (res) {
      return { trending: res[0], newPools: res[1], prices: res[2], markets: res[3], topGainersLosers: res[4], failed: failed };
    });
  }

  /* ---------- analysis (same rules as scripts/agent-run.py) ---------- */
  function poolStats(p) {
    var a = p.attributes || {};
    var chg = a.price_change_percentage || {};
    var vol = a.volume_usd || {};
    var tx = a.transactions || {};
    var tx24 = tx.h24 || {};
    var created = a.pool_created_at || null;
    var ageMin = null;
    if (created) {
      var t = Date.parse(created);
      if (!isNaN(t)) ageMin = Math.max(0, (Date.now() - t) / 60000);
    }
    return {
      name: a.name || '—', address: a.address || '',
      price: num(a.base_token_price_usd),
      chg24: chg.h24 == null ? null : num(chg.h24),
      chg1h: chg.h1 == null ? null : num(chg.h1),
      vol24: num(vol.h24), reserve: num(a.reserve_in_usd),
      createdAt: created, ageMin: ageMin,
      dex: (p.relationships && p.relationships.dex && p.relationships.dex.data && p.relationships.dex.data.id) || '',
      buys: num(tx24.buys), sells: num(tx24.sells)
    };
  }
  function scoreFinding(kind, chg, vol, ageMin, h1, ratio) {
    var mag;
    if (kind === 'SURGE') mag = Math.min(Math.abs(chg) / 300, 1);
    else if (kind === 'DUMP') mag = Math.min(Math.abs(chg) / 100, 1);
    else if (kind === 'RWA') mag = Math.min(Math.abs(chg) / 50, 1);
    else if (kind === 'FRESH') mag = Math.min(vol / 50000, 1);
    else mag = Math.min(Math.abs((ratio || 1) - 1), 1);
    var volf = Math.min(Math.max(Math.log10(vol + 1), 0) / 7, 1);
    var recf;
    if (kind === 'FRESH') recf = (ageMin == null || ageMin > 60) ? 0.7 : ageMin <= 10 ? 1 : ageMin <= 30 ? 0.85 : 0.7;
    else if (kind === 'FLOW') recf = 0.8;
    else if (h1 == null) recf = 0.75;
    else recf = ((h1 >= 0) === (chg >= 0)) ? 1 : 0.5;
    return Math.max(5, Math.min(99, Math.round(100 * (0.55 * mag + 0.30 * volf + 0.15 * recf))));
  }
  function severityFor(score) { return score >= 75 ? 'high' : score >= 50 ? 'medium' : 'low'; }

  function analyze(data) {
    var trending = data.trending.map(poolStats);
    var newPools = data.newPools.map(poolStats);
    var prices = data.prices || {};
    var chgs = trending.filter(function (p) { return p.chg24 != null; }).map(function (p) { return p.chg24; }).sort(function (a, b) { return a - b; });
    var gainers = chgs.filter(function (c) { return c > 0; }).length;
    var losers = chgs.filter(function (c) { return c < 0; }).length;
    var medianMove = chgs.length ? chgs[Math.floor(chgs.length / 2)] : 0;
    var totalVol = trending.reduce(function (s, p) { return s + p.vol24; }, 0);
    var buys = trending.reduce(function (s, p) { return s + p.buys; }, 0);
    var sells = trending.reduce(function (s, p) { return s + p.sells; }, 0);
    var ratio = sells ? buys / sells : 0;
    var regime;
    if (gainers >= 0.6 * Math.max(1, chgs.length) && ratio >= 1.15) regime = 'risk-on';
    else if (losers >= 0.6 * Math.max(1, chgs.length) && ratio <= 0.9) regime = 'risk-off';
    else regime = 'neutral';
    var breadth = {
      gainers: gainers, losers: losers, flat: chgs.length - gainers - losers,
      poolsChecked: chgs.length, medianMove: Math.round(medianMove * 100) / 100,
      totalVolumeUsd: Math.round(totalVol * 100) / 100,
      buys: Math.round(buys), sells: Math.round(sells),
      buySellRatio: Math.round(ratio * 100) / 100
    };

    var byName = {};
    function addFinding(kind, p, title, detail, reasoning, evidence) {
      var score = scoreFinding(kind, p.chg24 == null ? 0 : p.chg24, p.vol24, p.ageMin, p.chg1h);
      var f = {
        id: kind.toLowerCase() + '-' + slug(p.name), type: kind,
        severity: severityFor(score), score: score,
        title: title, detail: detail, reasoning: reasoning,
        evidence: evidence, pool: p.name, change: 'live', prevChg: null
      };
      if (!byName[p.name] || score > byName[p.name].score) byName[p.name] = f;
    }
    trending.forEach(function (p) {
      if (p.chg24 == null) return;
      var ev = { chg24: p.chg24, chg1h: p.chg1h, vol24: Math.round(p.vol24 * 100) / 100, priceUsd: p.price, buys24h: Math.round(p.buys), sells24h: Math.round(p.sells), dex: p.dex };
      if (p.chg24 >= SURGE_MIN_CHG && p.vol24 > SURGE_MIN_VOL) {
        addFinding('SURGE', p,
          'SURGE: ' + p.name + ' ' + fmtPct(p.chg24) + ' on ' + fmtUsd(p.vol24) + ' volume',
          p.name + ' is up ' + fmtPct(p.chg24) + ' in 24h with ' + fmtUsd(p.vol24) + ' of volume — the largest surge in today\'s trending pools.',
          'Flagged because ' + p.name + ' is up ' + fmtPct(p.chg24) + ' in 24h on ' + fmtUsd(p.vol24) + ' of volume — a move this large with real volume is a surge, not noise.',
          ev);
      }
      if (p.chg24 <= DUMP_MAX_CHG) {
        addFinding('DUMP', p,
          'DUMP: ' + p.name + ' ' + fmtPct(p.chg24) + ' on ' + fmtUsd(p.vol24) + ' volume',
          p.name + ' is down ' + fmtPct(p.chg24) + ' in 24h with ' + fmtUsd(p.vol24) + ' of volume — a drop of 50% or more.',
          'Flagged because ' + p.name + ' is down ' + fmtPct(p.chg24) + ' in 24h on ' + fmtUsd(p.vol24) + ' of volume — a drop of 50% or more is a dump signal.',
          ev);
      }
      if (isTokenizedStock(p.name) && Math.abs(p.chg24) > RWA_MIN_ABS_CHG) {
        addFinding('RWA', p,
          'RWA: ' + p.name + ' ' + fmtPct(p.chg24) + ' in 24h',
          p.name + ' is a tokenized stock moving ' + fmtPct(p.chg24) + ' in 24h on ' + fmtUsd(p.vol24) + ' of volume — real-world assets onchain.',
          'Flagged because ' + p.name + ' is a tokenized stock moving ' + fmtPct(p.chg24) + ' in 24h — real-world assets rarely move this far this fast onchain.',
          ev);
      }
    });
    newPools.forEach(function (p) {
      if (p.vol24 > FRESH_MIN_VOL && p.ageMin != null && p.ageMin < FRESH_MAX_AGE_MIN) {
        addFinding('FRESH', p,
          'FRESH: ' + p.name + ' — ' + fmtUsd(p.vol24) + ' volume, ' + fmtAgeMin(p.ageMin),
          p.name + ' launched ' + fmtAgeMin(p.ageMin) + ' and already did ' + fmtUsd(p.vol24) + ' of 24h volume.',
          'Flagged because ' + p.name + ' launched ' + fmtAgeMin(p.ageMin) + ' and already did ' + fmtUsd(p.vol24) + ' of 24h volume — early volume this fast is worth watching.',
          { chg24: p.chg24, vol24: Math.round(p.vol24 * 100) / 100, priceUsd: p.price, ageMin: Math.round(p.ageMin * 10) / 10, buys24h: Math.round(p.buys), sells24h: Math.round(p.sells), dex: p.dex });
      }
    });
    var findings = Object.keys(byName).map(function (k) { return byName[k]; });
    findings.sort(function (a, b) { return b.score - a.score; });
    if (ratio > FLOW_BUY_RATIO || (ratio > 0 && ratio < FLOW_SELL_RATIO)) {
      var direction = ratio > 1 ? 'net buying' : 'net selling';
      var fscore = scoreFinding('FLOW', 0, totalVol, null, null, ratio);
      findings.push({
        id: 'flow-tape', type: 'FLOW', severity: severityFor(fscore), score: fscore,
        title: 'FLOW: tape is ' + direction + ' — buys are ' + ratio.toFixed(2) + '× sells',
        detail: 'Across today\'s trending pools there were ' + fmtInt(buys) + ' buys against ' + fmtInt(sells) + ' sells — the tape leans ' + direction + '.',
        reasoning: 'Flagged because buys outnumber sells ' + ratio.toFixed(2) + '× across trending pools — the tape is ' + direction + '.',
        evidence: { buys24h: Math.round(buys), sells24h: Math.round(sells), buySellRatio: Math.round(ratio * 100) / 100, totalVolumeUsd: Math.round(totalVol * 100) / 100 },
        pool: null, change: 'live', prevChg: null
      });
      findings.sort(function (a, b) { return b.score - a.score; });
    }

    var ignored = [];
    var surgeMiss = trending.filter(function (p) { return p.chg24 != null && p.chg24 >= 50 && p.chg24 < SURGE_MIN_CHG && p.vol24 > SURGE_MIN_VOL; }).sort(function (a, b) { return b.chg24 - a.chg24; });
    if (surgeMiss.length) ignored.push({ item: surgeMiss[0].name, reason: 'Ignored: up ' + fmtPct(surgeMiss[0].chg24) + ' — below the +100% surge bar despite ' + fmtUsd(surgeMiss[0].vol24) + ' of volume.' });
    var dumpMiss = trending.filter(function (p) { return p.chg24 != null && p.chg24 > DUMP_MAX_CHG && p.chg24 <= -25; }).sort(function (a, b) { return a.chg24 - b.chg24; });
    if (dumpMiss.length) ignored.push({ item: dumpMiss[0].name, reason: 'Ignored: down ' + fmtPct(dumpMiss[0].chg24) + ' — above the -50% dump bar.' });
    var freshMiss = newPools.filter(function (p) { return p.vol24 > 1000 && p.vol24 <= FRESH_MIN_VOL && p.ageMin != null && p.ageMin < FRESH_MAX_AGE_MIN; }).sort(function (a, b) { return b.vol24 - a.vol24; });
    if (freshMiss.length) ignored.push({ item: freshMiss[0].name, reason: 'Ignored: new pool, only ' + fmtUsd(freshMiss[0].vol24) + ' of volume — below the $5,000 fresh bar.' });
    var rwaMiss = trending.filter(function (p) { return isTokenizedStock(p.name) && p.chg24 != null && Math.abs(p.chg24) <= RWA_MIN_ABS_CHG; }).sort(function (a, b) { return Math.abs(b.chg24) - Math.abs(a.chg24); });
    if (rwaMiss.length) ignored.push({ item: rwaMiss[0].name, reason: 'Ignored: tokenized stock moving only ' + fmtPct(rwaMiss[0].chg24) + ' — below the 10% RWA bar.' });
    if (!ignored.length) ignored.push({ item: '—', reason: 'Nothing was close to a bar this run — every checked pool was either a clear signal or clearly below every threshold.' });

    var byAbs = trending.filter(function (p) { return p.chg24 != null; }).sort(function (a, b) { return Math.abs(b.chg24) - Math.abs(a.chg24); });
    var watch = [];
    byAbs.slice(0, 3).forEach(function (p) { watch.push({ name: p.name, chg24: p.chg24, vol24: Math.round(p.vol24 * 100) / 100, kind: 'mover', note: 'live' }); });
    trending.filter(function (p) { return isTokenizedStock(p.name) && p.chg24 != null; }).sort(function (a, b) { return Math.abs(b.chg24) - Math.abs(a.chg24); }).slice(0, 2).forEach(function (p) {
      if (!watch.some(function (w) { return w.name === p.name; })) watch.push({ name: p.name, chg24: p.chg24, vol24: Math.round(p.vol24 * 100) / 100, kind: 'tokenized stock', note: 'live' });
    });

    var sol = prices.solana || {}, btc = prices.bitcoin || {};
    var regimeWord = { 'risk-on': 'Risk-on', 'risk-off': 'Risk-off', 'neutral': 'Neutral' }[regime];
    var lean = ratio >= 1 ? 'buyers' : ratio ? 'sellers' : 'neither side';
    var briefing = {
      regime: regimeWord + ': ' + gainers + ' of ' + chgs.length + ' trending pools are up (median move ' + fmtPct(medianMove) + '), and buys outnumber sells ' + ratio.toFixed(2) + '× — breadth favors ' + lean + '. SOL is ' + fmtPrice(sol.usd) + ' (' + fmtPct(sol.usd_24h_change) + '), BTC is ' + fmtPrice(btc.usd) + ' (' + fmtPct(btc.usd_24h_change) + ').',
      topSignal: '', freshListings: '', risks: ''
    };
    if (findings.length) {
      var top = findings[0];
      briefing.topSignal = 'Top signal (score ' + top.score + '/100): ' + top.title + '. ' + top.reasoning;
    } else {
      briefing.topSignal = 'No pool cleared any detection bar this run — the market is quiet by the agent\'s rules.';
    }
    var fresh = findings.filter(function (f) { return f.type === 'FRESH'; });
    if (fresh.length) {
      briefing.freshListings = fresh.length + ' new pool' + (fresh.length !== 1 ? 's' : '') + ' cleared the $5,000 bar in the last hour, led by ' + fresh[0].pool + ' — ' + fresh[0].detail.replace(/\.$/, '') + '.';
    } else {
      briefing.freshListings = 'No new pool cleared the $5,000 volume bar in the last hour; ' + newPools.length + ' new pools were checked.';
    }
    var dumps = findings.filter(function (f) { return f.type === 'DUMP'; });
    if (dumps.length) {
      var worst = dumps[0];
      briefing.risks = worst.pool + ' is down ' + fmtPct(worst.evidence.chg24) + ' on ' + fmtUsd(worst.evidence.vol24) + ' of volume, and ' + dumps.length + ' pool' + (dumps.length !== 1 ? 's are' : ' is') + ' down 50% or more. Size positions accordingly — this is not financial advice.';
    } else {
      var losersSorted = trending.filter(function (p) { return p.chg24 != null; }).sort(function (a, b) { return a.chg24 - b.chg24; });
      briefing.risks = losersSorted.length
        ? 'No dump signal — the steepest loser is ' + losersSorted[0].name + ' at ' + fmtPct(losersSorted[0].chg24) + ' on ' + fmtUsd(losersSorted[0].vol24) + ' of volume.'
        : 'No dump signal and no losing pool in the trending list.';
    }

    var tgl = data.topGainersLosers || null;
    var crossCheck = null;
    if (tgl && tgl.top_gainers && tgl.top_gainers.length && tgl.top_losers && tgl.top_losers.length) {
      crossCheck = {
        topGainer: { name: tgl.top_gainers[0].name, chg24: num(tgl.top_gainers[0].usd_24h_change) },
        topLoser: { name: tgl.top_losers[0].name, chg24: num(tgl.top_losers[0].usd_24h_change) }
      };
    }

    return {
      regime: regime,
      regimeRule: 'risk-on when >=60% of trending pools are up and buys/sells >= 1.15; risk-off when >=60% are down and buys/sells <= 0.9; otherwise neutral',
      briefing: briefing, breadth: breadth, findings: findings, ignored: ignored,
      watchlist: watch, crossCheck: crossCheck, resolved: [],
      prices: prices,
      runLog: {
        checked: { trendingPools: data.trending.length, newPools: data.newPools.length, markets: data.markets.length, topGainersLosers: tgl ? ((tgl.top_gainers || []).length + (tgl.top_losers || []).length) : 0 },
        found: findings.length, ignored: ignored.length, failed: data.failed || []
      },
      generatedAt: new Date().toISOString(),
      runs: []
    };
  }


  /* ---------- state ---------- */
  var current = null;      // analysis object currently on screen
  var currentRuns = [];    // run-history entries currently on screen
  var currentSource = '';  // 'snapshot' | 'live' | 'cache'
  var generatedAtMs = 0;
  var filters = { sev: 'all', type: 'all', sort: 'score' };
  var countdownTimer = null;
  var refetchScheduled = false;

  function setStatus(text, cls) {
    var el = $('statusBar');
    el.textContent = text;
    el.className = 'status' + (cls ? ' ' + cls : '');
  }
  function renderHeader(prices) {
    var sol = (prices || {}).solana || {};
    var btc = (prices || {}).bitcoin || {};
    $('solChip').innerHTML = 'SOL ' + fmtPrice(sol.usd) + ' <span class="' + (num(sol.usd_24h_change) >= 0 ? 'pct-up' : 'pct-down') + '">' + fmtPct(sol.usd_24h_change) + '</span>';
    $('btcChip').innerHTML = 'BTC ' + fmtPrice(btc.usd) + ' <span class="' + (num(btc.usd_24h_change) >= 0 ? 'pct-up' : 'pct-down') + '">' + fmtPct(btc.usd_24h_change) + '</span>';
  }

  function renderHero(a) {
    var badge = $('regimeBadge');
    var word = { 'risk-on': 'Risk-On', 'risk-off': 'Risk-Off', 'neutral': 'Neutral' }[a.regime] || a.regime;
    badge.textContent = word;
    badge.className = 'regime-badge ' + a.regime;
    $('regimeRule').textContent = a.regimeRule || '';
    var b = a.breadth || {};
    $('breadthStats').innerHTML =
      '<div><dd>' + b.gainers + ' / ' + b.poolsChecked + '</dd><dt>gainers in trending</dt></div>' +
      '<div><dd>' + b.losers + '</dd><dt>losers in trending</dt></div>' +
      '<div><dd>' + fmtPct(b.medianMove) + '</dd><dt>median 24h move</dt></div>' +
      '<div><dd>' + fmtUsd(b.totalVolumeUsd) + '</dd><dt>total 24h volume</dt></div>' +
      '<div><dd>' + (b.buySellRatio != null ? b.buySellRatio.toFixed(2) + '×' : '—') + '</dd><dt>buy / sell ratio</dt></div>' +
      '<div><dd>' + fmtCompact(b.buys) + ' / ' + fmtCompact(b.sells) + '</dd><dt>buys / sells (24h)</dt></div>';
    var parts = [
      ['Regime', a.briefing.regime],
      ['Top signal', a.briefing.topSignal],
      ['Fresh listings', a.briefing.freshListings],
      ['Risks to watch', a.briefing.risks]
    ];
    $('briefingParts').innerHTML = parts.map(function (p) {
      return '<div class="brief-part"><div class="brief-label">' + p[0] + '</div><p class="brief-text">' + esc(p[1]) + '</p></div>';
    }).join('');
    $('briefingTime').textContent = generatedAtMs ? fmtClock(generatedAtMs) : '—';
    var top = (a.findings || [])[0];
    if (top) {
      $('topScore').textContent = top.score;
      $('topSeverity').textContent = top.severity + ' severity';
      $('topSignalTitle').textContent = top.title;
      $('topSignalDetail').textContent = top.detail;
      var ch = $('topSignalChange');
      ch.textContent = changeNote(top);
      ch.className = 'top-change ' + (top.change || 'steady');
    } else {
      $('topScore').textContent = '—';
      $('topSeverity').textContent = 'no signals';
      $('topSignalTitle').textContent = 'No signal cleared a bar this run.';
      $('topSignalDetail').textContent = 'The agent checked the market and found nothing above its thresholds.';
      $('topSignalChange').textContent = '';
    }
  }

  function changeNote(f) {
    if (!f) return '';
    if (f.change === 'live') return 'Computed live just now';
    if (f.change === 'new') return 'NEW this run';
    if (f.change === 'heating') return 'Heating: ' + fmtPct(f.prevChg) + ' → ' + fmtPct(f.evidence && f.evidence.chg24);
    if (f.change === 'cooling') return 'Cooling: ' + fmtPct(f.prevChg) + ' → ' + fmtPct(f.evidence && f.evidence.chg24);
    return 'Steady since last run';
  }

  var EVIDENCE_LABELS = [
    ['chg24', '24h change', function (v) { return fmtPct(v); }],
    ['chg1h', '1h change', function (v) { return fmtPct(v); }],
    ['vol24', '24h volume', function (v) { return fmtUsd(v); }],
    ['priceUsd', 'Price (USD)', function (v) { return fmtPrice(v); }],
    ['ageMin', 'Pool age', function (v) { return fmtAgeMin(v); }],
    ['buys24h', 'Buys (24h)', function (v) { return fmtInt(v); }],
    ['sells24h', 'Sells (24h)', function (v) { return fmtInt(v); }],
    ['buySellRatio', 'Buy / sell ratio', function (v) { return num(v).toFixed(2) + '×'; }],
    ['totalVolumeUsd', 'Total trending volume', function (v) { return fmtUsd(v); }],
    ['dex', 'DEX', function (v) { return dexLabel(v); }]
  ];
  function findingCard(f) {
    var rows = EVIDENCE_LABELS.filter(function (row) {
      return f.evidence && f.evidence[row[0]] != null && f.evidence[row[0]] !== '';
    }).map(function (row) {
      return '<tr><td>' + row[0] + '</td><td>' + esc(row[2](f.evidence[row[0]])) + '</td></tr>';
    }).join('');
    return '<article class="finding sev-' + f.severity + '" data-type="' + esc(f.type) + '" data-sev="' + f.severity + '">' +
      '<div class="finding-head"><div><span class="type-tag">' + esc(f.type) + '</span>' +
      '<h3 class="finding-title">' + esc(f.title) + '</h3></div>' +
      '<div class="finding-badges"><span class="score-badge">' + f.score + ' / 100</span>' +
      '<span class="sev-badge ' + f.severity + '">' + f.severity + '</span></div></div>' +
      '<p class="finding-detail">' + esc(f.detail) + '</p>' +
      '<p class="change-note ' + (f.change || 'steady') + '">' + esc(changeNote(f)) + '</p>' +
      '<details><summary>Evidence &amp; reasoning</summary><div class="evidence">' +
      '<p>' + esc(f.reasoning) + '</p>' +
      (rows ? '<table><tbody>' + rows + '</tbody></table>' : '') +
      '</div></details></article>';
  }
  function renderFindings() {
    if (!current) return;
    var list = (current.findings || []).filter(function (f) {
      if (filters.sev !== 'all' && f.severity !== filters.sev) return false;
      if (filters.type !== 'all' && f.type !== filters.type) return false;
      return true;
    });
    if (filters.sort === 'severity') {
      var rank = { high: 0, medium: 1, low: 2 };
      list = list.slice().sort(function (a, b) { return (rank[a.severity] - rank[b.severity]) || (b.score - a.score); });
    } else {
      list = list.slice().sort(function (a, b) { return b.score - a.score; });
    }
    $('findingCount').textContent = '(' + (current.findings || []).length + ' signals · showing ' + list.length + ')';
    $('findingsList').innerHTML = list.length ? list.map(findingCard).join('') : '';
    $('noFindings').hidden = list.length > 0;
  }

  function noteClass(note) {
    if (!note) return '';
    if (note.indexOf('new') === 0) return 'note-new';
    if (note.indexOf('heating') === 0) return 'note-heating';
    if (note.indexOf('cooling') === 0) return 'note-cooling';
    return 'note-steady';
  }
  function renderWatchlist(a) {
    var rows = (a.watchlist || []).map(function (w) {
      var cls = (w.chg24 != null && w.chg24 >= 0) ? 'pct-up' : 'pct-down';
      return '<tr><td>' + esc(w.name) + '<br><span style="color:var(--faint);font-size:12.5px">' + esc(w.kind || '') + '</span></td>' +
        '<td class="num ' + cls + '">' + fmtPct(w.chg24) + '</td>' +
        '<td class="num">' + fmtUsd(w.vol24) + '</td>' +
        '<td class="' + noteClass(w.note) + '">' + esc(w.note || '—') + '</td></tr>';
    }).join('');
    $('watchlistBody').innerHTML = rows || '<tr><td colspan="4" class="loading">No watchlist entries this run.</td></tr>';
  }
  function renderRunLog(a) {
    var c = (a.runLog && a.runLog.checked) || {};
    var failed = (a.runLog && a.runLog.failed) || [];
    $('runLogBody').innerHTML =
      '<p class="run-line">Checked <strong>' + (c.trendingPools || 0) + '</strong> trending pools, <strong>' + (c.newPools || 0) + '</strong> new pools, <strong>' + (c.markets || 0) + '</strong> large-cap markets and <strong>' + (c.topGainersLosers || 0) + '</strong> top gainers/losers.</p>' +
      '<p class="run-line">Found <strong>' + ((a.runLog && a.runLog.found) || 0) + '</strong> signals, passed over <strong>' + ((a.runLog && a.runLog.ignored) || 0) + '</strong> near-misses' +
      ((a.runLog && a.runLog.durationMs) ? ', in <strong>' + (a.runLog.durationMs / 1000).toFixed(1) + 's</strong>' : '') + '.</p>' +
      (failed.length ? '<p class="run-line">Failed endpoints: <strong>' + esc(failed.join(', ')) + '</strong> (safe fallbacks used).</p>' : '<p class="run-line">No endpoint failed.</p>');
    var cc = a.crossCheck;
    $('crossCheck').textContent = cc
      ? 'Cross-check (all coins): top gainer ' + cc.topGainer.name + ' ' + fmtPct(cc.topGainer.chg24) + ', top loser ' + cc.topLoser.name + ' ' + fmtPct(cc.topLoser.chg24) + '.'
      : '';
    var items = (a.ignored || []).map(function (g) {
      return '<li><strong>' + esc(g.item) + '</strong> — ' + esc(g.reason) + '</li>';
    }).join('');
    $('ignoredList').innerHTML = items || '<li>Nothing passed over.</li>';
    var res = a.resolved || [];
    $('resolvedSection').hidden = res.length === 0;
    $('resolvedList').innerHTML = res.map(function (r) {
      return '<li><strong>' + esc(r.name) + '</strong> (' + esc(r.type) + ') — was ' + fmtPct(r.prevChg) + ' (score ' + (r.prevScore || '—') + '). ' + esc(r.note || '') + '</li>';
    }).join('');
  }
  function renderRuns(runs) {
    var el = $('runHistory');
    if (!runs || !runs.length) { el.innerHTML = '<p class="loading">No run history yet.</p>'; return; }
    el.innerHTML = runs.slice().reverse().map(function (r) {
      var live = r.live ? ' live' : '';
      return '<div class="run-chip' + live + '"><span class="rtime">' + fmtClock(r.generatedAt) + (r.live ? ' · live' : '') + '</span> ' +
        '<span class="rregime ' + esc(r.regime) + '">' + esc(r.regime) + '</span>' +
        '<span class="rcount">' + r.found + ' signals · top ' + r.topScore + '/100</span></div>';
    }).join('');
  }

  function renderAll(a, source) {
    current = a;
    currentSource = source;
    renderHeader(a.prices || {});
    renderHero(a);
    renderFindings();
    renderWatchlist(a);
    renderRunLog(a);
    renderRuns(currentRuns);
    $('lastUpdated').textContent = 'Last updated: ' + (generatedAtMs ? fmtClockSec(generatedAtMs) + ' (local)' : '—');
    $('lastRun').textContent = generatedAtMs ? fmtClock(generatedAtMs) : '—';
    $('cacheState').textContent = source === 'snapshot' ? 'agent briefing ' + fmtClock(generatedAtMs) : source === 'live' ? 'live analysis' : 'cached analysis';
  }


  /* ---------- snapshot + live loading ---------- */
  function validSnapshot(j) {
    if (!j || typeof j !== 'object') return false;
    if (!j.generatedAt || !j.briefing || typeof j.briefing !== 'object') return false;
    var age = Date.now() - Date.parse(j.generatedAt);
    if (isNaN(age) || age < 0 || age > SNAPSHOT_MAX_AGE_MS) return false;
    return true;
  }
  function fetchSnapshot() {
    return fetch('agent.json', { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('agent.json HTTP ' + r.status);
      return r.json();
    });
  }
  function startCountdown() {
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = setInterval(function () { tickCountdown(); }, 1000);
    tickCountdown();
  }
  function tickCountdown() {
    var el = $('nextRun');
    if (!generatedAtMs) { el.textContent = '—'; return; }
    var next = generatedAtMs + RUN_INTERVAL_MS;
    var left = next - Date.now();
    if (left <= 0) {
      el.textContent = 'due — checking…';
      if (!refetchScheduled) {
        refetchScheduled = true;
        setTimeout(function () { refetchSnapshot(); }, 1500);
      }
      return;
    }
    var s = Math.floor(left / 1000);
    var mm = Math.floor(s / 60), ss = s % 60;
    el.textContent = (mm < 10 ? '0' : '') + mm + ':' + (ss < 10 ? '0' : '') + ss;
  }
  function refetchSnapshot() {
    fetchSnapshot().then(function (j) {
      refetchScheduled = false;
      if (validSnapshot(j) && Date.parse(j.generatedAt) > generatedAtMs) {
        generatedAtMs = Date.parse(j.generatedAt);
        currentRuns = j.runs || currentRuns;
        renderAll(j, 'snapshot');
        setStatus('Showing agent briefing from ' + fmtClock(generatedAtMs) + ' — refreshing live data…', '');
        loadLive();
      } else {
        // No newer briefing yet — check again in a minute.
        generatedAtMs = Date.now() - RUN_INTERVAL_MS + 60000;
        startCountdown();
      }
    }).catch(function () {
      refetchScheduled = false;
      generatedAtMs = Date.now() - RUN_INTERVAL_MS + 60000;
      startCountdown();
    });
  }
  function recordLiveRun(a) {
    var top = a.findings[0];
    var liveRun = {
      generatedAt: a.generatedAt, regime: a.regime, found: a.findings.length,
      ignored: a.ignored.length, resolved: 0,
      topScore: top ? top.score : 0, topFinding: top ? top.title : null, live: true
    };
    currentRuns = [liveRun].concat(currentRuns.filter(function (r) { return !r.live; })).slice(0, 8);
  }
  function loadLive() {
    fetchAll().then(function (data) {
      var coreFailed = (data.failed || []).indexOf('trending pools') !== -1 ||
        (data.failed || []).indexOf('SOL / BTC prices') !== -1;
      if (coreFailed) {
        setStatus('Live refresh failed — still showing the agent briefing snapshot from ' + fmtClock(generatedAtMs) + '. Data: CoinGecko API', 'warn');
        return;
      }
      var a = analyze(data);
      generatedAtMs = Date.parse(a.generatedAt);
      recordLiveRun(a);
      writeCache(a);
      renderAll(a, 'live');
      setStatus('Live analysis updated ' + fmtClock(generatedAtMs) + ' · Data: CoinGecko API', 'ok');
      startCountdown();
    }).catch(function () {
      setStatus('Live refresh failed — still showing the agent briefing snapshot from ' + fmtClock(generatedAtMs) + '. Data: CoinGecko API', 'warn');
    });
  }
  function load() {
    $('agentStatus').innerHTML = '<span class="dot"></span>Online';
    fetchSnapshot().then(function (j) {
      if (validSnapshot(j)) {
        generatedAtMs = Date.parse(j.generatedAt);
        currentRuns = j.runs || [];
        renderAll(j, 'snapshot');
        setStatus('Showing agent briefing from ' + fmtClock(generatedAtMs) + ' — refreshing live data…', '');
        startCountdown();
        loadLive();
        return;
      }
      throw new Error('stale snapshot');
    }).catch(function () {
      var c = readCache();
      if (c && (Date.now() - c.ts) < CACHE_TTL_MS && validSnapshot(c.payload)) {
        generatedAtMs = Date.parse(c.payload.generatedAt);
        currentRuns = c.payload.runs || [];
        renderAll(c.payload, 'cache');
        setStatus('Showing cached analysis from ' + fmtClock(generatedAtMs) + ' — refreshing live data…', 'warn');
        startCountdown();
        loadLive();
        return;
      }
      setStatus('Loading live analysis from CoinGecko…', '');
      fetchAll().then(function (data) {
        var coreFailed = (data.failed || []).indexOf('trending pools') !== -1 ||
          (data.failed || []).indexOf('SOL / BTC prices') !== -1;
        if (coreFailed) {
          $('agentStatus').innerHTML = '<span class="dot"></span>Offline';
          $('agentStatus').classList.add('off');
          setStatus('Could not load the agent briefing or live data — CoinGecko was busy. Please reload to retry.', 'err');
          return;
        }
        var a = analyze(data);
        generatedAtMs = Date.parse(a.generatedAt);
        recordLiveRun(a);
        writeCache(a);
        renderAll(a, 'live');
        setStatus('Live analysis updated ' + fmtClock(generatedAtMs) + ' · Data: CoinGecko API', 'ok');
        startCountdown();
      }).catch(function () {
        $('agentStatus').innerHTML = '<span class="dot"></span>Offline';
        $('agentStatus').classList.add('off');
        setStatus('Could not load the agent briefing or live data — please reload to retry.', 'err');
      });
    });
  }

  /* ---------- filters + key settings ---------- */
  function bindUI() {
    $('sevFilters').addEventListener('click', function (e) {
      var b = e.target.closest('[data-sev]');
      if (!b) return;
      filters.sev = b.getAttribute('data-sev');
      var btns = $('sevFilters').querySelectorAll('.chip-btn');
      for (var i = 0; i < btns.length; i++) btns[i].classList.toggle('active', btns[i] === b);
      renderFindings();
    });
    $('typeFilter').addEventListener('change', function (e) { filters.type = e.target.value; renderFindings(); });
    $('sortSelect').addEventListener('change', function (e) { filters.sort = e.target.value; renderFindings(); });
    var input = $('apiKeyInput');
    function refreshKeyStatus() {
      var k = getKey();
      $('keyStatus').textContent = k
        ? 'API key saved in this browser — live refresh uses the Pro API.'
        : 'No API key saved — using public endpoints.';
      input.value = k;
    }
    $('saveKey').addEventListener('click', function () {
      var v = input.value.trim();
      try {
        if (v) localStorage.setItem(KEY_STORE, v); else localStorage.removeItem(KEY_STORE);
      } catch (e) { /* storage blocked */ }
      refreshKeyStatus();
      loadLive();
    });
    $('clearKey').addEventListener('click', function () {
      try { localStorage.removeItem(KEY_STORE); } catch (e) { /* storage blocked */ }
      refreshKeyStatus();
      loadLive();
    });
    refreshKeyStatus();
  }

  document.addEventListener('DOMContentLoaded', function () {
    bindUI();
    load();
  });
})();
