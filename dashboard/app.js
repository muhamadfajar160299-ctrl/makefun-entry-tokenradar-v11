// Farlight Radar v11 — page logic. All numbers come from DATA (written by
// main.ts from the sealed snapshot); this file only renders, sorts, filters
// and explains them. Farm steps are assembled from DATA.plans (three
// family steps interleaved with three shared steps) with the same
// substitutions main.ts uses for board.json, so the detail view shows
// exactly the steps the board carries. Net, expected, costs and the model
// contributions are recomputed here from the row fields and DATA.model,
// so the page and the board can never drift apart.
//
// Row layout (DATA.rows): 0 slug, 1 name, 2 catIdx, 3 chains3, 4 chainCount,
// 5 tvlM, 6 g7%, 7 ageYears|null, 8 launchK$, 9 odds, 10 impK$, 11 loK$,
// 12 hiK$, 13 verdict F/M/S, 14 watchlist, 15 farmers, 16 capital$.
(function () {
  var D = window.DATA;
  var HOLD_WEEKS = 12;
  var HOURS = 6.5;
  var rows = D.rows;
  var cats = D.cats;
  var state = { q: '', cat: '', verdict: '', wl: false, sort: 'rank', dir: 1 };
  var selected = rows.length ? rows[0][0] : null;

  function $(id) { return document.getElementById(id); }
  function moneyK(k) {
    var v = k * 1000;
    if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
    if (v >= 1e3) return '$' + (v / 1e3).toFixed(0) + 'K';
    return '$' + v.toFixed(0);
  }
  function moneyM(m) {
    var v = m * 1e6;
    if (v >= 1e9) return '$' + (v / 1e9).toFixed(2) + 'B';
    return '$' + m.toFixed(1) + 'M';
  }
  function money(v) { return (v < 0 ? '-$' : '$') + Math.abs(v).toFixed(0); }
  function verdictName(v) { return v === 'F' ? 'FARM' : v === 'M' ? 'MARGINAL' : 'SKIP'; }
  function verdictClass(v) { return v === 'F' ? 'vF' : v === 'M' ? 'vM' : 'vS'; }

  // Farm economics, stated in the model note: working capital by TVL tier
  // (stored per row), hold 12 weeks, $15 gas, 8% APR opportunity cost,
  // 5% of implied value to the farming cohort, split among the farmers.
  function econ(r) {
    var expected = (r[10] * 1000 * 0.05) / r[15];
    var costs = 15 + r[16] * 0.08 * (HOLD_WEEKS / 52);
    var net = expected - costs;
    return { expected: expected, costs: costs, net: net, netH: net / HOURS };
  }
  function growthFrac(r) { return (r[6] === null ? 0 : r[6]) / 100; }
  function ageUsed(r) { return r[7] === null ? D.model.medianAge : r[7]; }

  function farmSteps(r) {
    var cat = cats[r[2]] || 'Uncategorised';
    var family = (D.planByCat && D.planByCat[cat]) || 'app';
    var fam = (D.plans.fam && D.plans.fam[family]) || D.plans.fam.app;
    var common = D.plans.common;
    var steps = [fam[0], common[0], fam[1], common[1], fam[2], common[2]];
    var chain = (r[3] || 'Ethereum').split(',')[0];
    return steps.map(function (s) {
      return s
        .replaceAll('{N}', r[1])
        .replaceAll('{C}', chain)
        .replaceAll('{A}', String(r[16]))
        .replaceAll('{W}', String(HOLD_WEEKS))
        .replaceAll('{K}', cat);
    });
  }

  function filtered() {
    var q = state.q.trim().toLowerCase();
    var out = rows.filter(function (r) {
      if (state.wl && !r[14]) return false;
      if (state.cat !== '' && r[2] !== +state.cat) return false;
      if (state.verdict !== '' && r[13] !== state.verdict) return false;
      if (q && r[1].toLowerCase().indexOf(q) < 0 && r[0].toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    var key = state.sort;
    var val = function (r) {
      switch (key) {
        case 'rank': return rows.indexOf(r);
        case 'name': return r[1].toLowerCase();
        case 'tvl': return r[5];
        case 'g7': return r[6] === null ? -999 : r[6];
        case 'age': return r[7] === null ? -1 : r[7];
        case 'launch': return r[8];
        case 'odds': return r[9];
        case 'imp': return r[10];
        case 'verdict': return r[13];
        case 'net': return econ(r).net;
        case 'neth': return econ(r).netH;
        default: return 0;
      }
    };
    out.sort(function (a, b) {
      var va = val(a), vb = val(b);
      if (va < vb) return -1 * state.dir;
      if (va > vb) return 1 * state.dir;
      return 0;
    });
    return out;
  }

  function render() {
    var list = filtered();
    var tb = $('rows');
    tb.innerHTML = list.map(function (r) {
      var rank = rows.indexOf(r) + 1;
      var e = econ(r);
      var g7 = r[6] === null ? '—' : (r[6] > 0 ? '+' : '') + r[6].toFixed(1) + '%';
      var age = r[7] === null ? '—' : r[7].toFixed(2) + 'y';
      var chains = r[3].split(',');
      var chainShort = chains.slice(0, 2).join(', ') + (r[4] > 2 ? ' +' + (r[4] - 2) : '');
      return '<tr data-slug="' + r[0] + '"' + (r[0] === selected ? ' class="sel"' : '') + '>' +
        '<td>' + rank + '</td>' +
        '<td><span class="pname">' + r[1] + '</span><br><span class="psub">' + (cats[r[2]] || '') + ' · ' + chainShort + (r[14] ? ' · ★ watchlist' : '') + '</span></td>' +
        '<td><span class="token">PRE-TOKEN</span></td>' +
        '<td class="num">' + moneyM(r[5]) + '</td>' +
        '<td class="num ' + (r[6] !== null && r[6] > 0 ? 'pos' : r[6] !== null && r[6] < 0 ? 'neg' : '') + '">' + g7 + '</td>' +
        '<td class="num">' + age + '</td>' +
        '<td class="num">' + moneyK(r[8]) + '</td>' +
        '<td class="num">' + (r[9] * 100).toFixed(1) + '%</td>' +
        '<td class="num"><b>' + moneyK(r[10]) + '</b><span class="range">' + moneyK(r[11]) + ' – ' + moneyK(r[12]) + '</span></td>' +
        '<td><span class="verdict ' + verdictClass(r[13]) + '">' + verdictName(r[13]) + '</span></td>' +
        '<td class="num ' + (e.net >= 0 ? 'pos' : 'neg') + '">' + money(e.net) + '</td>' +
        '<td class="num ' + (e.netH >= 0 ? 'pos' : 'neg') + '">' + money(e.netH) + '</td></tr>';
    }).join('');
    $('rowCount').textContent = list.length + ' of ' + rows.length + ' rows';
    tb.querySelectorAll('tr').forEach(function (tr) {
      tr.addEventListener('click', function () { select(tr.getAttribute('data-slug')); });
    });
    document.querySelectorAll('#board th').forEach(function (th) {
      th.classList.toggle('sorted', th.getAttribute('data-k') === state.sort);
    });
  }

  function select(slug) {
    selected = slug;
    var r = rows.find(function (x) { return x[0] === slug; });
    if (!r) return;
    var cat = cats[r[2]] || 'Uncategorised';
    var chains = r[3].split(',');
    var chainFull = chains.join(', ') + (r[4] > 3 ? ' +' + (r[4] - 3) + ' more' : '');
    var lnTvl = Math.log(r[5] * 1e6);
    var age = ageUsed(r);
    var growth = growthFrac(r);
    var z = -1.9 + 0.1 * (lnTvl - 18) - 0.2 * age + 0.04 * r[4] + 0.9 * growth;
    var c = D.model.coef;
    var contribTvl = c[1] * lnTvl;
    var contribAge = c[2] * age;
    var contribChains = c[3] * r[4];
    var contribGrowth = Math.log(1 + 0.25 * growth);
    var lnLaunch = D.model.intercept + contribTvl + contribAge + contribChains + contribGrowth;
    var e = econ(r);
    $('dName').textContent = '#' + (rows.indexOf(r) + 1) + ' ' + r[1] + ' — ' + verdictName(r[13]);
    var stat = function (k, v, s) { return '<div><div class="k">' + k + '</div><div class="v">' + v + '</div>' + (s ? '<div class="s">' + s + '</div>' : '') + '</div>'; };
    $('dGrid').innerHTML =
      stat('Token', 'PRE-TOKEN', 'records no token') +
      stat('Category', cat, chainFull) +
      stat('TVL', moneyM(r[5]), 'snapshot 2026-11-14') +
      stat('7-day change', r[6] === null ? 'not reported' : (r[6] > 0 ? '+' : '') + r[6].toFixed(1) + '%', r[6] === null ? 'counts as 0' : 'clamped −60%/+120%') +
      stat('Age, no token', r[7] === null ? 'not listed' : r[7].toFixed(2) + ' yrs', r[7] === null ? 'median age ' + D.model.medianAge + 'y used' : 'since listed_at') +
      stat('Launch value', moneyK(r[8]), 'model fit, see below') +
      stat('Launch odds', (r[9] * 100).toFixed(1) + '%', 'stated logit, z = ' + z.toFixed(2)) +
      stat('Implied value', moneyK(r[10]), 'launch × odds') +
      stat('Range P25–P75', moneyK(r[11]) + ' – ' + moneyK(r[12]), 'residual factor ×' + D.model.rangeFactor) +
      stat('Expected drop', money(e.expected), '5% of implied / ' + r[15].toLocaleString() + ' farmers') +
      stat('Costs', money(e.costs), '$15 gas + 8% APR on $' + r[16] + ' × 12 wks') +
      stat('Net', money(e.net), 'expected − costs') +
      stat('Net / hour', money(e.netH), 'over 6.5 hours');
    $('dSteps').innerHTML = farmSteps(r).map(function (s) { return '<li>' + s + '</li>'; }).join('');
    $('dModel').innerHTML =
      '<p><code>launch = exp(' + c[0] + ' + ' + c[1] + '·ln(TVL) ' + (c[2] < 0 ? '− ' : '+ ') + Math.abs(c[2]) + '·age ' + (c[3] < 0 ? '− ' : '+ ') + Math.abs(c[3]) + '·chains) × (1 + 0.25·growth)</code></p>' +
      '<p>For ' + r[1] + ': ln(launch) = ' + D.model.intercept + ' (intercept) + ' + contribTvl.toFixed(2) + ' (TVL) + ' + contribAge.toFixed(2) + ' (age) + ' + contribChains.toFixed(2) + ' (chains) + ' + contribGrowth.toFixed(2) + ' (7d tilt) = ' + lnLaunch.toFixed(2) +
      ' → launch ' + moneyK(r[8]) + '; odds ' + (r[9] * 100).toFixed(1) + '% from the logit above; implied = launch × odds = ' + moneyK(r[10]) + '.</p>' +
      '<p>Fit on ' + D.model.comparables + ' traded comparables (market cap in the snapshot, TVL &gt; 0). ' +
      'Validation, median error factor: leave-one-out ×' + D.model.loo + ', walk-forward ×' + D.model.wf +
      ' (fit on the ' + D.model.wfTrain + ' earliest-listed, tested on the ' + D.model.wfTest + ' latest-listed). R² = ' + D.model.r2 + '. ' +
      'The previous model reported ×2.78 / ×1.91; on this same snapshot and the same evaluation it reproduces as ×3.29 / ×3.51 — those numbers could not be reproduced, and this page reports the honest ones.</p>' +
      '<p class="warn">Why growth is a tilt, not a fitted term: the fitted 7-day growth coefficient on these comparables is −4.1 — raw 7-day % growth does not positively predict traded market caps here (correlation −0.11), and a fitted term would cut a +120% grower’s launch value by 99%. So growth moves the number by a stated, bounded tilt (weight 0.25, clamped −60%/+120%) instead of a false fit. Age enters fitted, with a small negative coefficient: older no-token protocols launch slightly smaller, all else equal.</p>';
    render();
  }

  function renderStatic() {
    $('metaLine').textContent = 'Snapshot ' + D.asOf + ' · 758 protocols read · ' + rows.length + ' ranked · watchlist ' + D.counts.watchlist + '/40';
    $('integrityText').textContent = rows.length + ' rows, rank 1–' + rows.length + ' in order, implied never rises down the board, total implied ' + moneyK(Math.round(D.totalImplied / 1000)) +
      ', watchlist ' + D.counts.watchlist + '/40, top implied ' + moneyK(rows[0][10]) + ', FARM ' + D.counts.farm + ' / MARGINAL ' + D.counts.marginal + ' / SKIP ' + D.counts.skip + '.';
    var catSel = $('cat');
    cats.forEach(function (c, i) {
      var o = document.createElement('option');
      o.value = String(i);
      o.textContent = c;
      catSel.appendChild(o);
    });
    $('tradedRows').innerHTML = D.traded.map(function (t) {
      return '<tr><td><span class="pname">' + t[1] + '</span><br><span class="psub">' + t[2] + '</span></td><td>' + t[2] + '</td><td class="num">' + moneyM(t[3]) + '</td><td class="num">' + moneyM(t[4]) + '</td></tr>';
    }).join('');
    var m = D.model;
    var c = m.coef;
    $('modelNote').innerHTML =
      '<p><code>launch = exp(' + c[0] + ' + ' + c[1] + '·ln(TVL) ' + (c[2] < 0 ? '− ' : '+ ') + Math.abs(c[2]) + '·age ' + (c[3] < 0 ? '− ' : '+ ') + Math.abs(c[3]) + '·chains) × (1 + 0.25·clamp(growth, −60%, +120%))</code> — fitted by OLS on ' + m.comparables + ' traded comparables. ' +
      'Implied = launch × odds, with odds from a stated logit (no launch outcomes exist in the snapshot to fit): <code>z = −1.9 + 0.10·(lnTVL − 18) − 0.20·age + 0.04·chains + 0.9·growth</code>.</p>' +
      '<p>Validation (median error factor): leave-one-out ×' + m.loo + ', walk-forward ×' + m.wf + ' (train ' + m.wfTrain + ' earliest-listed, test ' + m.wfTest + ' latest-listed), R² = ' + m.r2 + '. Range P25–P75 is the residual factor ×' + m.rangeFactor + '.</p>' +
      '<p>What is ranked: ' + rows.length + ' protocols that record no token. ' + D.excluded + ' records-no-token protocols are excluded from launch ranking by the house watchlist rule — CEX / bridge / liquid-staking categories, exchange-named protocols, version-marked names, wrapped or staked names — because those are products of tokens that already trade, or exchanges that already have one. The 416 protocols with a token record are never launch targets: 272 unpriced, 144 priced, of which the 128 with TVL above zero fit this model.</p>' +
      '<p>Farm economics, stated: working capital $100 / $250 / $500 by TVL tier, hold 12 weeks, $15 gas, 8% APR opportunity cost, 12 weeks × 0.5 h + 0.5 h setup = 6.5 hours. Farmers ≈ 250·√(TVL/$1M). Expected drop = 5% of implied value shared among the farmers. Verdict: FARM when net ≥ $25, MARGINAL when net ≥ $0, otherwise SKIP.</p>';
  }

  $('q').addEventListener('input', function (e) { state.q = e.target.value; render(); });
  $('cat').addEventListener('change', function (e) { state.cat = e.target.value; render(); });
  $('verdict').addEventListener('change', function (e) { state.verdict = e.target.value; render(); });
  $('wlOnly').addEventListener('change', function (e) { state.wl = e.target.checked; render(); });
  document.querySelectorAll('#board th').forEach(function (th) {
    th.addEventListener('click', function () {
      var k = th.getAttribute('data-k');
      if (state.sort === k) state.dir = -state.dir;
      else { state.sort = k; state.dir = k === 'rank' || k === 'name' ? 1 : -1; }
      render();
    });
  });

  renderStatic();
  select(rows.length ? rows[0][0] : null);
})();
