// Launch Radar dashboard. Reads window.RADAR (data.js, written by main.ts from
// the same board.json the gate reads) and renders the ranked pre-token board,
// the live-token calibration set, and the method with a live sandbox. Farm
// steps are displayed verbatim from the data: the page never regenerates them,
// so what a reader sees is byte-for-byte what board.json carries. The one
// number the page does recompute is implied value, from the raw snapshot
// figures and the model constants in the data, as a visible cross-check.
(function () {
  'use strict';
  var DATA = window.RADAR;
  if (!DATA) return;
  var M = DATA.model;
  var app = document.getElementById('app');
  var state = {
    tab: 'board', q: '', category: 'all', chain: 'all', tier: 'all',
    scope: 'main', sort: 'implied', dir: -1, selected: null,
    launchScale: 1, oddsScale: 1
  };

  var usdFmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return usdFmt.format(n);
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }
  function fmtAge(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + 'y';
    return Math.round(days) + 'd';
  }
  function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }

  // The Huber size curve, recomputed in the page from the row's stored log10
  // contributions. This is the same arithmetic lib/model.ts ran; the detail
  // view compares the two numbers.
  function logTermsOf(row) {
    var m = row.model;
    return m.intercept_term + m.slope_term + m.category_term + m.peer_term +
      m.growth_term + m.logage_term + m.chains_term;
  }
  function launchOf(row, launchScale) {
    return Math.max(1, Math.round(
      1e8 * Math.pow(10, logTermsOf(row)) * row.model.product_factor * (launchScale || 1)));
  }
  function impliedOf(row, launchScale, oddsScale) {
    return Math.max(1, Math.round(launchOf(row, launchScale) * row.odds * (oddsScale || 1)));
  }

  function el(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
        else if (attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, attrs[k]);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child === null || child === undefined || child === false) continue;
      if (Array.isArray(child)) child.forEach(function (c) { if (c) node.appendChild(c); });
      else if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      else node.appendChild(child);
    }
    return node;
  }

  var FLAG_TEXT = {
    FALLING_TVL: 'TVL fell more than 10% in the snapshot week',
    SPIKE: '7-day growth above 60%: momentum is damped, treat with care',
    YOUNG: 'Listed under 120 days ago: short track record',
    SINGLE_CHAIN: 'Active on one chain only',
    NO_AGE_DATA: 'No listing date in the snapshot: category median age used',
    PRODUCT_OF_LIVE: 'Bridge or staking infrastructure: an ecosystem token may already trade, so implied value is discounted 45%',
    BELOW_FLOOR: 'Below the $50M watchlist floor: main board by rule, not a watchlist row',
    NO_GROWTH_DATA: 'No 7-day change reported: momentum treated as flat'
  };
  var WARN_FLAGS = { FALLING_TVL: 1, SPIKE: 1, PRODUCT_OF_LIVE: 1 };

  function readHash() {
    var hash = window.location.hash.replace(/^#/, '');
    if (!hash) return;
    var p = new URLSearchParams(hash);
    if (p.get('tab')) state.tab = p.get('tab');
    if (p.get('q')) state.q = p.get('q');
    if (p.get('cat')) state.category = p.get('cat');
    if (p.get('chain')) state.chain = p.get('chain');
    if (p.get('tier')) state.tier = p.get('tier');
    if (p.get('scope')) state.scope = p.get('scope');
    if (p.get('p')) state.selected = p.get('p');
  }
  function writeHash() {
    var p = new URLSearchParams();
    if (state.tab !== 'board') p.set('tab', state.tab);
    if (state.q) p.set('q', state.q);
    if (state.category !== 'all') p.set('cat', state.category);
    if (state.chain !== 'all') p.set('chain', state.chain);
    if (state.tier !== 'all') p.set('tier', state.tier);
    if (state.scope !== 'main') p.set('scope', state.scope);
    if (state.selected) p.set('p', state.selected);
    var next = p.toString();
    window.history.replaceState(null, '', next ? '#' + next : window.location.pathname + window.location.search);
  }

  function filteredRows() {
    var q = state.q.trim().toLowerCase();
    return DATA.rows.filter(function (r) {
      if (state.scope === 'watchlist' && !r.on_watchlist) return false;
      if (state.scope === 'main' && r.lane !== 'main') return false;
      if (state.scope === 'early' && r.lane !== 'early') return false;
      if (state.category !== 'all' && (r.category || 'Other') !== state.category) return false;
      if (state.chain !== 'all' && (r.chains || []).indexOf(state.chain) < 0) return false;
      if (state.tier !== 'all' && r.tier !== state.tier) return false;
      if (!q) return true;
      var hay = [r.name, r.slug, r.category || '', (r.chains || []).join(' ')].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
  }
  function sortedRows(list) {
    var key = state.sort;
    return list.slice().sort(function (a, b) {
      var av, bv;
      if (key === 'name') { av = a.name.toLowerCase(); bv = b.name.toLowerCase(); }
      else if (key === 'tvl') { av = a.tvl_usd; bv = b.tvl_usd; }
      else if (key === 'growth') { av = a.change_7d === null ? -Infinity : a.change_7d; bv = b.change_7d === null ? -Infinity : b.change_7d; }
      else if (key === 'age') { av = a.age_used; bv = b.age_used; }
      else if (key === 'confidence') { av = a.confidence; bv = b.confidence; }
      else if (key === 'odds') { av = a.odds; bv = b.odds; }
      else if (key === 'net') { av = a.farm_net_per_hour_usd; bv = b.farm_net_per_hour_usd; }
      else if (key === 'priority') { av = a.priority; bv = b.priority; }
      else { av = a.implied_value_usd; bv = b.implied_value_usd; }
      if (av < bv) return -state.dir;
      if (av > bv) return state.dir;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
  }

  function header() {
    return el('header', { class: 'top' },
      el('div', { class: 'brand' },
        el('span', { class: 'radar', 'aria-hidden': 'true' }),
        el('div', null,
          el('div', { class: 'brand-name', text: 'Launch Radar' }),
          el('div', { class: 'brand-sub', text: 'Pre-token protocols ranked by expected launch value' })
        )
      ),
      el('div', { class: 'top-meta' },
        el('span', { class: 'pill' }, 'Snapshot ', el('b', { text: DATA.as_of })),
        el('span', { class: 'pill' }, 'Model ', el('b', { text: DATA.model_version })),
        el('span', { class: 'pill' }, 'Universe ', el('b', { text: String(DATA.universe) }), ' protocols')
      )
    );
  }

  function hero() {
    var bt = DATA.backtest;
    var vt = DATA.value_tests;
    var ot = DATA.odds_tests;
    return el('section', { class: 'hero' },
      el('div', null,
        el('h1', { text: DATA.main_size + ' clean pre-token protocols, ranked by expected launch value.' }),
        el('p', { text: 'Launch value is a Huber size curve — log market cap on log TVL (slope ' + vt.slope.toFixed(2) + ', so value grows slower than TVL) with shrunk category intercepts, fitted on the ' + bt.n + ' live tokens. Token odds are a logistic fit on ' + ot.n + ' clean rows. The board ranks by their product; every row carries a costed farm plan and a verdict netted against its own gas, per hour. The ' + DATA.early_size + ' infrastructure rows sit in the early-finds lane, discounted.' }),
        el('p', { class: 'honest', text: 'Expected value is launch value × odds: it never promises a token comes. "Records no token" is DefiLlama\'s record, not proof that none exists. Every number below is held-out, recomputed by the code from the snapshot.' })
      ),
      el('div', { class: 'kpis' },
        el('div', { class: 'kpi hot' }, el('span', { text: 'Main board · watchlist' }), el('b', { text: DATA.main_size + ' · ' + DATA.watchlist_size + '/' + DATA.watchlist_size }), el('em', { text: 'watchlist rule, no size floor; every house slug ranked' })),
        el('div', { class: 'kpi' }, el('span', { text: 'Value, leave-one-out miss' }), el('b', { text: '×' + vt.loo_median_miss.toFixed(2) }), el('em', { text: 'median |log10 err| ' + vt.loo_median_log10_error.toFixed(3) + ' · walk-forward ×' + vt.wf_median_miss.toFixed(2) + ' · n=' + bt.n + ' live' })),
        el('div', { class: 'kpi' }, el('span', { text: 'Token odds, 10-fold CV' }), el('b', { text: 'AUC ' + ot.cv_auc.toFixed(3) }), el('em', { text: 'Brier ' + ot.cv_brier.toFixed(3) + ' · walk-forward AUC ' + ot.wf_auc.toFixed(3) + ' · n=' + ot.n })),
        el('div', { class: 'kpi' }, el('span', { text: 'Farm verdicts, net/hour' }), el('b', { text: DATA.verdict_counts.FARM + ' FARM' }), el('em', { text: DATA.verdict_counts.MARGINAL + ' marginal · ' + DATA.verdict_counts.SKIP + ' skip, pro-rata share minus gas' }))
      )
    );
  }

  function integrityStrip() {
    var sum = DATA.lanes.reduce(function (a, l) { return a + l.count; }, 0);
    var ok = sum === DATA.universe;
    return el('section', { class: 'strip', 'aria-label': 'Snapshot accounting' },
      el('b', { text: DATA.universe + ' protocols accounted for: ' }),
      DATA.lanes.map(function (l, i) {
        return el('span', null, (i ? ' · ' : ''), el('b', { text: String(l.count) }), ' ' + l.name.toLowerCase());
      }),
      el('span', { class: ok ? 'ok' : 'bad', text: ' — self-check: lanes sum to ' + sum + ' of ' + DATA.universe + (ok ? ' ✓' : ' ✗') + ' (recomputed in your browser)' })
    );
  }

  function farmFirst() {
    var top = DATA.rows.filter(function (r) { return r.verdict === 'FARM'; })
      .slice().sort(function (a, b) { return b.farm_net_per_hour_usd - a.farm_net_per_hour_usd; }).slice(0, 5);
    if (!top.length) return null;
    return el('section', { class: 'farmfirst', 'aria-label': 'Farm first' },
      el('b', { text: 'Farm first (best net per hour): ' }),
      top.map(function (r, i) {
        return el('button', {
          type: 'button', class: 'ffchip',
          onclick: function () { openDetail(r.slug); }
        }, (i + 1) + '. ' + r.name + ' · ' + fmtUsd(r.farm_net_per_hour_usd) + '/h · odds ' + Math.round(r.odds * 100) + '%');
      })
    );
  }

  function tabs() {
    function tab(id, label) {
      return el('button', {
        type: 'button', 'aria-pressed': state.tab === id ? 'true' : 'false', text: label,
        onclick: function () { state.tab = id; writeHash(); render(); }
      });
    }
    return el('nav', { class: 'tabs', 'aria-label': 'Views' },
      tab('board', 'Radar board'), tab('live', 'Live calibration'), tab('method', 'Method & sandbox'));
  }

  function controls() {
    var categories = Array.from(new Set(DATA.rows.map(function (r) { return r.category || 'Other'; }))).sort();
    var chains = Array.from(new Set(DATA.rows.flatMap(function (r) { return r.chains || []; }))).sort();
    var search = el('input', { type: 'search', id: 'q', placeholder: 'Search name, category, chain…', value: state.q, 'aria-label': 'Search the board' });
    search.addEventListener('input', function () { state.q = search.value; writeHash(); renderBoardOnly(); });
    function select(id, label, values, current, onchange) {
      var s = el('select', { id: id, 'aria-label': label },
        values.map(function (v) { return el('option', { value: v[0], text: v[1], selected: v[0] === current ? 'selected' : null }); }));
      s.addEventListener('change', function () { onchange(s.value); writeHash(); render(); });
      return el('div', { class: 'field' }, el('label', { for: id, text: label }), s);
    }
    function segBtn(scope, label) {
      return el('button', {
        type: 'button', 'aria-pressed': state.scope === scope ? 'true' : 'false', text: label,
        onclick: function () { state.scope = scope; writeHash(); render(); }
      });
    }
    return el('div', { class: 'controls' },
      el('div', { class: 'field' }, el('label', { for: 'q', text: 'Search' }), search),
      select('cat', 'Category', [['all', 'All categories']].concat(categories.map(function (c) { return [c, c]; })), state.category, function (v) { state.category = v; }),
      select('chain', 'Chain', [['all', 'All chains']].concat(chains.map(function (c) { return [c, c]; })), state.chain, function (v) { state.chain = v; }),
      select('tier', 'Tier', [['all', 'All tiers'], ['S', 'S — top 5%'], ['A', 'A — next 15%'], ['B', 'B — next 30%'], ['C', 'C — rest']], state.tier, function (v) { state.tier = v; }),
      el('div', { class: 'field' }, el('span', { class: 'lab', text: 'Lane' }),
        el('div', { class: 'seg' },
          segBtn('main', 'Main ' + DATA.main_size),
          segBtn('early', 'Early finds ' + DATA.early_size),
          segBtn('watchlist', 'Watchlist'),
          segBtn('all', 'All ' + DATA.board_size))),
      el('span', { class: 'count', id: 'rowcount', text: '' })
    );
  }

  function sortHeader(key, label) {
    return el('th', { scope: 'col' },
      el('button', {
        type: 'button',
        onclick: function () { if (state.sort === key) state.dir = -state.dir; else { state.sort = key; state.dir = key === 'name' ? 1 : -1; } render(); }
      }, label, state.sort === key ? el('span', { 'aria-hidden': 'true', text: state.dir < 0 ? ' ↓' : ' ↑' }) : null));
  }

  function boardTable() {
    var list = sortedRows(filteredRows());
    var count = document.getElementById('rowcount');
    if (count) count.textContent = list.length + ' of ' + DATA.board_size + ' rows';
    if (list.length === 0) {
      return el('div', { class: 'panel' }, el('div', { class: 'empty' },
        el('h2', { text: 'Nothing on this sweep' }),
        el('p', { text: 'No protocol matches that combination. Clear a filter to widen the radar.' }),
        el('button', { class: 'btn primary', type: 'button', text: 'Clear filters', onclick: function () { state.q = ''; state.category = 'all'; state.chain = 'all'; state.tier = 'all'; state.scope = 'main'; writeHash(); render(); } })
      ));
    }
    var maxLog = Math.log10(Math.max.apply(null, list.map(function (r) { return r.implied_value_usd; })) + 1);
    var tbody = el('tbody');
    list.forEach(function (r) {
      var growthCls = r.change_7d === null ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
      var nameCell = el('div', { class: 'name' },
        el('b', null, r.name,
          r.on_watchlist ? el('span', { class: 'tag watch', text: 'WATCHLIST' }) : null,
          r.is_product ? el('span', { class: 'tag product', text: 'PRODUCT' }) : null),
        el('span', { class: 'sub', text: (r.category || 'Other') + ' · ' + ((r.chains || []).slice(0, 3).join(', ') || 'chain unnamed') + ((r.chains || []).length > 3 ? ' +' + (r.chains.length - 3) : '') }),
        r.flags.length ? el('span', { class: 'flags' }, r.flags.map(function (f) {
          return el('span', { class: 'flag' + (WARN_FLAGS[f] ? ' warn' : ''), text: f, title: FLAG_TEXT[f] || f });
        })) : null
      );
      var tr = el('tr', {
        'data-selected': state.selected === r.slug ? 'true' : 'false',
        class: r.on_watchlist ? 'watch' : null,
        tabindex: '0',
        onclick: function () { openDetail(r.slug); },
        onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.slug); } }
      },
        el('td', null, el('span', { class: 'rank', text: String(state.scope === 'all' ? r.rank : r.lane_rank) }),
          el('span', { class: 'range', text: r.rank_low === r.rank_high ? '' : r.rank_low + '–' + r.rank_high })),
        el('td', null, el('span', { class: 'tier tier-' + r.tier, text: r.tier })),
        el('td', null, nameCell),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num ' + growthCls, text: fmtPct(r.change_7d) }),
        el('td', { class: 'num', text: fmtAge(r.age_days) }),
        el('td', { class: 'num', text: Math.round(r.odds * 100) + '%' }),
        el('td', null, el('div', { class: 'implied' },
          el('div', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + Math.max(4, Math.round((Math.log10(r.implied_value_usd + 1) / maxLog) * 100)) + '%' })),
          el('span', { class: 'num', text: fmtUsd(r.implied_value_usd) }),
          el('span', { class: 'band', text: fmtUsd(r.implied_low_usd) + ' – ' + fmtUsd(r.implied_high_usd) })
        )),
        el('td', null, el('span', { class: 'verdict v-' + r.verdict.toLowerCase(), text: r.verdict }),
          el('span', { class: 'band', text: fmtUsd(r.farm_net_per_hour_usd) + '/h net' })),
        el('td', null, el('span', { class: 'prio' + (r.priority >= 80 ? ' hot' : ''), text: String(r.priority) }))
      );
      tbody.appendChild(tr);
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { text: 'Ranked by expected launch value (Huber launch value × fitted token odds). Amber edge = house watchlist. The small range under each rank is its bootstrap rank range (160 refits of the size curve). Select a row for its full equation, odds and farm verdict. Bar is log-scaled; the band under each value is the model\'s own leave-one-out median miss, both ways.' }),
          el('thead', null, el('tr', null,
            sortHeader('implied', 'Rank'), el('th', { scope: 'col', text: 'Tier' }),
            sortHeader('name', 'Protocol'), sortHeader('tvl', 'TVL'),
            sortHeader('growth', '7d'), sortHeader('age', 'Age'),
            sortHeader('odds', 'Odds'),
            sortHeader('implied', 'Expected value'), sortHeader('net', 'Verdict'),
            sortHeader('priority', 'Priority')
          )),
          tbody
        )
      ),
      el('p', { class: 'note', text: 'Verdict nets each plan\'s expected airdrop share against its own gas, per hour of work (assumptions on the Method tab). Priority blends expected-value percentile (60%) with momentum quality (40%). Rank itself always follows expected value. Confidence, in the detail view, scores how much snapshot evidence stands behind a row.' })
    );
  }

  function liveTable() {
    var byCat = {};
    DATA.live.forEach(function (r) {
      if (!byCat[r.category || 'Other']) byCat[r.category || 'Other'] = [];
      byCat[r.category || 'Other'].push(r.multiple);
    });
    var medians = Object.keys(byCat).filter(function (c) { return byCat[c].length >= 3; }).map(function (c) {
      var xs = byCat[c].slice().sort(function (a, b) { return a - b; });
      var m = Math.floor(xs.length / 2);
      return { cat: c, n: xs.length, med: xs.length % 2 ? xs[m] : (xs[m - 1] + xs[m]) / 2 };
    }).sort(function (a, b) { return b.med - a.med; });
    var tbody = el('tbody');
    DATA.live.forEach(function (r) {
      tbody.appendChild(el('tr', null,
        el('td', null, el('div', { class: 'name' }, el('b', { text: r.name }),
          el('span', { class: 'sub', text: (r.category || 'Other') + ' · ' + ((r.chains || []).slice(0, 2).join(', ') || 'chain unnamed') }))),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num', text: fmtUsd(r.mcap_usd) }),
        el('td', { class: 'num', text: r.multiple.toFixed(3) + 'x' }),
        el('td', { class: 'num ' + (r.change_7d !== null && r.change_7d >= 0 ? 'pos' : 'neg'), text: fmtPct(r.change_7d) })
      ));
    });
    return el('div', null,
      el('div', { class: 'card', style: 'margin:16px 0' },
        el('h2', { text: 'The market sets the curve' }),
        el('p', { text: 'These ' + DATA.live_size + ' protocols already trade, so they are set aside from the ranking — and put to work: they fit the Huber size curve (slope ' + DATA.value_tests.slope.toFixed(2) + ') and its shrunk category intercepts. The chips show each category\'s raw median market-cap/TVL multiple against the global median of ' + DATA.global_peer_median.toFixed(3) + 'x — the dispersion the curve has to explain, and why its median miss is ×' + DATA.value_tests.loo_median_miss.toFixed(2) + ' rather than a promise.' }),
        el('div', { class: 'chips' }, medians.map(function (m) {
          return el('span', { class: 'chip', text: m.cat + ': ' + m.med.toFixed(3) + 'x (n=' + m.n + ')' });
        }))
      ),
      el('div', { class: 'panel' }, el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { text: 'Live-token protocols by market cap. Their multiples are facts from the snapshot, never model output.' }),
          el('thead', null, el('tr', null,
            el('th', { scope: 'col', text: 'Protocol' }), el('th', { scope: 'col', text: 'TVL' }),
            el('th', { scope: 'col', text: 'Market cap' }), el('th', { scope: 'col', text: 'Mcap / TVL' }),
            el('th', { scope: 'col', text: '7d' }))),
          tbody
        )))
    );
  }

  function methodView() {
    var bt = DATA.backtest;
    var wrap = el('div', { class: 'method' });
    wrap.appendChild(el('section', { class: 'card' },
      el('h2', { text: 'One function scores every row' }),
      el('p', { text: 'No name is special-cased and no row is hand-picked. Launch value is a Huber-robust ridge size curve fitted on the live tokens; expected value multiplies it by the fitted token odds. The detail view of every row shows its own log contributions, and this page recomputes each row from them as a cross-check.' }),
      el('div', { class: 'formula' },
        'log10(launch / $100M) = ', el('span', { text: 'a' }), ' + ', el('span', { text: 'b·log10(tvl / $100M)' }),
        ' + ', el('span', { text: 'category' }), ' + ', el('span', { text: 'selected terms' }),
        '  ·  expected = launch × ', el('span', { text: 'product_factor' }), ' × ', el('span', { text: 'token_odds' })),
      el('div', { class: 'factors' },
        factor('Size curve', 'Slope b is below 1: big protocols trade at lower market-cap/TVL multiples than small ones, so launch value grows slower than TVL instead of extrapolating it linearly. Huber weights keep a handful of extreme multiples from bending the curve.'),
        factor('Category intercept', 'Each category gets its own intercept, ridge-shrunk toward the global curve: a category with two live peers borrows strength instead of trusting its own noise.'),
        factor('Selected terms', 'Peer multiple, 7-day growth, log age and chain reach were candidates. A greedy selection kept only terms that improve BOTH held-out value tests; the table on the next card shows every candidate and its deltas, kept or rejected.'),
        factor('Token odds', 'A logistic fit on the snapshot\'s own record (card below): the fitted share of protocols with this record that record a token at all. Expected value is launch value × odds, so a huge protocol nobody expects to launch ranks below a smaller one whose peers mostly launched.'),
        factor('Product factor', 'Bridge and staking infrastructure is discounted to ' + M.product_factor_infra + ' and sits in the early-finds lane: its ecosystem token may already trade, but the infrastructure itself could still launch one. A wrapped or staked asset itself is excluded from the board entirely — it is not a token that does not exist yet — and counted below with the other exclusions.'),
        factor('Evidence band', 'The low–high band on every row is the model\'s own leave-one-out median miss (×' + DATA.value_tests.loo_median_miss.toFixed(2) + ') applied both ways — the error the curve actually made on live tokens, not a decorative range.')
      )
    ));
    var vt = DATA.value_tests;
    var valueTermRows = vt.terms.map(function (t) {
      return el('tr', null,
        el('td', null, el('b', { text: t.name })),
        el('td', { class: 'num', text: (t.loo_delta >= 0 ? '+' : '') + t.loo_delta.toFixed(4) }),
        el('td', { class: 'num', text: (t.wf_delta >= 0 ? '+' : '') + t.wf_delta.toFixed(4) }),
        el('td', null, el('span', { class: 'verdict ' + (t.kept ? 'v-farm' : 'v-skip'), text: t.kept ? 'KEPT' : 'REJECTED' })));
    });
    wrap.appendChild(el('section', { class: 'card' },
      el('h2', { text: 'Value model: Huber size curve, tested held-out three ways' }),
      el('p', { text: 'The snapshot\'s live-token protocols have real market caps. The backtest pretends each of the ' + bt.n + ' is pre-token and predicts its value leave-one-out, refitting the curve without it every time. The walk-forward test fits on the older half of the live set only (train ' + vt.wf_train_n + ') and predicts the newer half (' + vt.wf_test_n + '). The placebo shuffles category labels before the same leave-one-out test. Candidate terms entered only if they improved both held-out errors; the deltas below are against the selected model (positive = the term earns its place).' }),
      el('div', { class: 'bt' },
        kpi('Leave-one-out median miss', '×' + vt.loo_median_miss.toFixed(2), 'median |log10 err| ' + vt.loo_median_log10_error.toFixed(3) + ' · flat 0.25x model ' + bt.flat_median_log10_error.toFixed(3)),
        kpi('Leave-one-out within 3x', Math.round(bt.within_3x * 100) + '%', 'flat model: ' + Math.round(bt.flat_within_3x * 100) + '% · median ratio ' + bt.median_ratio.toFixed(2)),
        kpi('Walk-forward median miss', '×' + vt.wf_median_miss.toFixed(2), 'older → newer, median |log10 err| ' + vt.wf_median_log10_error.toFixed(3)),
        kpi('Placebo (shuffled categories)', vt.placebo_median_log10_error.toFixed(3), 'vs ' + vt.loo_median_log10_error.toFixed(3) + ' real: category signal is real, and modest')
      ),
      el('div', { class: 'table-wrap' }, el('table', { class: 'mini' },
        el('caption', { text: 'Value term selection: change in median |log10 error| from the term (positive = including it helps).' }),
        el('thead', null, el('tr', null,
          el('th', { scope: 'col', text: 'Candidate term' }), el('th', { scope: 'col', text: 'Δ leave-one-out' }),
          el('th', { scope: 'col', text: 'Δ walk-forward' }), el('th', { scope: 'col', text: 'Verdict' }))),
        el('tbody', null, valueTermRows)
      ))
    ));
    var ot2 = DATA.odds_tests;
    var termRows = ot2.terms.map(function (t) {
      return el('tr', null,
        el('td', null, el('b', { text: t.name })),
        el('td', { class: 'num', text: (t.cv_brier_delta >= 0 ? '+' : '') + t.cv_brier_delta.toFixed(4) }),
        el('td', { class: 'num', text: (t.wf_brier_delta >= 0 ? '+' : '') + t.wf_brier_delta.toFixed(4) }),
        el('td', null, el('span', { class: 'verdict ' + (t.kept ? 'v-farm' : 'v-skip'), text: t.kept ? 'KEPT' : 'DROPPED' })));
    });
    wrap.appendChild(el('section', { class: 'card' },
      el('h2', { text: 'Token odds: fitted, then held to two held-out tests' }),
      el('p', { text: 'The odds model trains on the ' + ot2.n + ' clean rows: the ' + DATA.main_size + ' main-board pre-token protocols (label: records no token) plus ' + ot2.live_n + ' eligible protocols that record a token, with exchanges, wrapped/staked products and versioned pools excluded from both sides. Features are snapshot figures only; the category token rate is leave-one-out and recomputed inside every training fold. Greedy selection kept only terms that improve the 10-fold CV Brier score without worsening walk-forward beyond a 0.001 noise band — clock age, for instance, helps CV slightly and wrecks walk-forward, so it is out. Deltas are against the selected model.' }),
      el('div', { class: 'bt' },
        kpi('10-fold CV', 'AUC ' + ot2.cv_auc.toFixed(3), 'Brier ' + ot2.cv_brier.toFixed(3)),
        kpi('Walk-forward (older → newer)', 'AUC ' + ot2.wf_auc.toFixed(3), 'Brier ' + ot2.wf_brier.toFixed(3) + ' · train ' + ot2.wf_train_n + ' / test ' + ot2.wf_test_n),
        kpi('Placebo (shuffled labels)', 'Brier ' + ot2.placebo_brier.toFixed(3), 'base-rate Brier ' + ot2.base_rate_brier.toFixed(3) + ': no signal in noise'),
        kpi('Terms kept', ot2.terms.filter(function (t) { return t.kept; }).length + ' of ' + ot2.terms.length, 'the rest failed a held-out test')
      ),
      el('div', { class: 'table-wrap' }, el('table', { class: 'mini' },
        el('caption', { text: 'Per-term selection: change in Brier score from the term (positive = including it helps).' }),
        el('thead', null, el('tr', null,
          el('th', { scope: 'col', text: 'Term' }), el('th', { scope: 'col', text: 'Δ CV Brier' }),
          el('th', { scope: 'col', text: 'Δ walk-forward Brier' }), el('th', { scope: 'col', text: 'Verdict' }))),
        el('tbody', null, termRows)
      ))
    ));
    var fe2 = DATA.farm_econ;
    wrap.appendChild(el('section', { class: 'card' },
      el('h2', { text: 'Farm verdicts: every plan netted against its own gas' }),
      el('p', { text: 'Each plan\'s verdict assumes a token launches at the row\'s launch value and allocates ' + Math.round(fe2.alloc_share * 100) + '% of it to early users pro-rata to farming capital, against an assumed farming crowd of ' + (fe2.crowd_rate * 100) + '% of TVL. Expected share = launch value × odds × allocation × capital/(capital + crowd). Net subtracts the plan\'s gas; FARM needs a positive net worth at least ' + fmtUsd(fe2.farm_net_per_hour) + ' per hour of work, MARGINAL any positive net, SKIP a negative expectation. The board holds ' + DATA.verdict_counts.FARM + ' FARM, ' + DATA.verdict_counts.MARGINAL + ' MARGINAL and ' + DATA.verdict_counts.SKIP + ' SKIP rows. Change the assumptions and some verdicts flip — the detail view shows each row\'s break-even odds so a reader can re-judge it.' })
    ));
    wrap.appendChild(el('section', { class: 'card' },
      el('h2', { text: 'The ' + DATA.universe + '-protocol ledger' }),
      el('p', { text: 'Coverage: the main board is the watchlist rule with no size floor (' + DATA.main_size + ' rows, all ' + DATA.watchlist_size + ' watchlist slugs among them); the early-finds lane holds the ' + DATA.early_size + ' remaining rankable infrastructure rows, discounted rather than hidden. Every protocol in the snapshot sits in exactly one lane:' }),
      el('div', { class: 'table-wrap' }, el('table', { class: 'mini' },
        el('thead', null, el('tr', null,
          el('th', { scope: 'col', text: 'Lane' }), el('th', { scope: 'col', text: 'Protocols' }), el('th', { scope: 'col', text: 'Why' }))),
        el('tbody', null, DATA.lanes.map(function (l) {
          return el('tr', null, el('td', null, el('b', { text: l.name })), el('td', { class: 'num', text: String(l.count) }), el('td', { text: l.note }));
        }))
      ))
    ));
    var sandbox = el('section', { class: 'card' });
    sandbox.appendChild(el('h2', { text: 'Sandbox: move the model, watch the board move' }));
    sandbox.appendChild(el('p', { text: 'These sliders scale launch value and token odds in your browser — the two fitted quantities, moved independently. The submitted board never changes; the sandbox exists so a reader can see how much of the ranking is value and how much is odds.' }));
    var out = el('div');
    function slider(label, min, max, step, value, fmt, oninput) {
      var val = el('b', { text: fmt(value) });
      var input = el('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': label });
      input.addEventListener('input', function () { var v = parseFloat(input.value); val.textContent = fmt(v); oninput(v); drawSandbox(); });
      return el('div', { class: 'slider' }, el('label', null, label, val), input);
    }
    function drawSandbox() {
      var scored = DATA.rows.map(function (r) {
        return { r: r, v: impliedOf(r, state.launchScale, state.oddsScale) };
      }).sort(function (a, b) { return b.v - a.v || (a.r.slug < b.r.slug ? -1 : 1); });
      var boardTop = {};
      DATA.rows.slice(0, 25).forEach(function (r) { boardTop[r.slug] = 1; });
      var moved = scored.slice(0, 25).filter(function (x) { return !boardTop[x.r.slug]; }).length;
      var tbody = el('tbody');
      scored.slice(0, 10).forEach(function (x, i) {
        tbody.appendChild(el('tr', null,
          el('td', { class: 'num', text: String(i + 1) }),
          el('td', null, el('b', { text: x.r.name })),
          el('td', { class: 'num', text: 'board #' + x.r.rank }),
          el('td', { class: 'num', text: fmtUsd(x.v) }),
          el('td', { class: 'num', text: fmtUsd(x.r.implied_value_usd) })
        ));
      });
      out.textContent = '';
      out.appendChild(el('div', { class: 'panel' }, el('div', { class: 'table-wrap' },
        el('table', { class: 'mini' },
          el('caption', { text: 'Top 10 under the sandbox settings. ' + moved + ' of the sandbox top 25 sit outside the board\'s top 25.' }),
          el('thead', null, el('tr', null,
            el('th', { scope: 'col', text: 'Sandbox rank' }), el('th', { scope: 'col', text: 'Protocol' }),
            el('th', { scope: 'col', text: 'Board rank' }), el('th', { scope: 'col', text: 'Sandbox value' }),
            el('th', { scope: 'col', text: 'Board value' }))),
          tbody))));
    }
    sandbox.appendChild(el('div', { class: 'sliders' },
      slider('Launch value scale', 0.25, 4, 0.05, state.launchScale, function (v) { return v.toFixed(2) + 'x'; }, function (v) { state.launchScale = v; }),
      slider('Token odds scale', 0.25, 2, 0.05, state.oddsScale, function (v) { return v.toFixed(2) + 'x'; }, function (v) { state.oddsScale = v; })
    ));
    sandbox.appendChild(out);
    drawSandbox();
    wrap.appendChild(sandbox);
    wrap.appendChild(el('section', { class: 'card' },
      el('h2', { text: 'Read this before farming anything' }),
      el('p', { text: 'A farm plan is a costed hypothesis, not a promise: a protocol may never launch a token, may launch one that rewards nobody, or may snapshot before you start. Capital figures are sized so a total loss is survivable, gas figures are snapshot-time estimates, and every plan ends with withdrawing and revoking approvals. Nothing here is financial advice.' })
    ));
    return wrap;
    function factor(title, body) {
      return el('div', { class: 'factor' }, el('b', { text: title }), el('p', { text: body }));
    }
    function kpi(label, value, sub) {
      return el('div', { class: 'kpi' }, el('span', { text: label }), el('b', { text: value }), el('em', { text: sub }));
    }
  }

  var dialog = el('dialog', { class: 'detail', id: 'detail', 'aria-labelledby': 'detail-title' });
  dialog.addEventListener('close', function () { state.selected = null; writeHash(); renderBoardOnly(); });

  function eqRow(label, factor, maxFactor) {
    var pct = clamp((factor / maxFactor) * 100, 3, 100);
    return el('div', { class: 'eqrow' },
      el('span', { text: label }),
      el('span', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + pct + '%' })),
      el('b', { text: 'x' + factor.toFixed(3) }));
  }

  function openDetail(slug) {
    var row = DATA.rows.filter(function (r) { return r.slug === slug; })[0];
    if (!row) return;
    state.selected = slug;
    writeHash();
    var m = row.model;
    var recomputedLaunch = launchOf(row, 1);
    var recomputed = impliedOf(row, 1, 1);
    var drift = Math.abs(recomputed - row.implied_value_usd);
    dialog.textContent = '';
    dialog.appendChild(el('div', { class: 'detail-head' },
      el('div', null,
        el('span', { class: 'pill' }, (row.lane === 'main' ? 'Main board #' : 'Early finds #'), el('b', { text: row.lane_rank + ' · overall ' + row.rank + ' of ' + DATA.board_size })),
        el('span', { class: 'tier tier-' + row.tier, text: row.tier, style: 'margin-left:8px' }),
        el('h2', { id: 'detail-title', text: row.name }),
        el('p', { class: 'sub', text: (row.category || 'Other') + ' · ' + ((row.chains || []).join(', ') || 'chain unnamed') + ' · slug ' + row.slug })
      ),
      el('button', { class: 'close', type: 'button', 'aria-label': 'Close details', text: 'Close', onclick: function () { dialog.close(); } })
    ));
    var lo = Math.log10(row.implied_low_usd + 1), hi = Math.log10(row.implied_high_usd + 1), mid = Math.log10(row.implied_value_usd + 1);
    var markPct = hi > lo ? ((mid - lo) / (hi - lo)) * 100 : 50;
    dialog.appendChild(el('section', { class: 'dsec' },
      el('h3', { text: 'Expected launch value' }),
      el('div', { class: 'bandviz' },
        el('div', { class: 'bandtrack' },
          el('span', { class: 'bandfill', style: 'left:0;right:0' }),
          el('span', { class: 'bandmark', style: 'left:calc(' + markPct + '% - 1px)' })),
        el('div', { class: 'bandlabels' },
          el('span', { text: 'low ' + fmtUsd(row.implied_low_usd) }),
          el('span', { text: 'expected ' + fmtUsd(row.implied_value_usd) }),
          el('span', { text: 'high ' + fmtUsd(row.implied_high_usd) }))
      ),
      el('div', { class: 'eq' },
        eqRow('Huber intercept a', Math.pow(10, m.intercept_term), 2),
        eqRow('Size curve b·log10(TVL ' + fmtUsd(row.tvl_usd) + ' / $100M)', Math.pow(10, m.slope_term), 4),
        eqRow('Category intercept (' + (row.category || 'none') + ', shrunk)', Math.pow(10, m.category_term), 2),
        m.chains_term !== 0 ? eqRow('Chain reach (' + (row.chains || []).length + ' chains, selected term)', Math.pow(10, m.chains_term), 2) : null,
        m.peer_term !== 0 ? eqRow('Peer multiple term', Math.pow(10, m.peer_term), 2) : null,
        m.growth_term !== 0 ? eqRow('Growth term', Math.pow(10, m.growth_term), 2) : null,
        m.logage_term !== 0 ? eqRow('Log age term', Math.pow(10, m.logage_term), 2) : null,
        eqRow('Product factor' + (row.product_tier ? ' (' + row.product_tier + ')' : ''), m.product_factor, 2)
      ),
      el('p', { class: 'sub', text: 'Launch value if a token launched on this record: ' + fmtUsd(row.launch_value_usd) + ' (' + fmtUsd(row.launch_low_usd) + ' – ' + fmtUsd(row.launch_high_usd) + ', the leave-one-out median miss ×' + DATA.value_tests.loo_median_miss.toFixed(2) + ' both ways). For reference, its category\'s live peer median is ' + (m.category_median === null ? 'n/a' : m.category_median.toFixed(3) + 'x') + ' over ' + m.peers + ' peers — shown as evidence; the peer term itself was rejected by term selection.' }),
      el('p', { class: 'ok', text: 'Cross-check: this page recomputes launch value ' + fmtUsd(recomputedLaunch) + ' × odds ' + Math.round(row.odds * 100) + '% = ' + fmtUsd(recomputed) + ' — ' + (drift <= 1 ? 'the same number board.json carries.' : 'within $' + drift + ' of board.json (factor rounding).') })
    ));
    var ot = DATA.odds_tests;
    dialog.appendChild(el('section', { class: 'dsec' },
      el('h3', { text: 'Token odds ' + Math.round(row.odds * 100) + '% · bootstrap rank ' + row.rank_low + '–' + row.rank_high }),
      el('p', { class: 'sub', text: 'Fitted on the snapshot\'s own record (' + ot.n + ' clean rows): protocols with this size, age, growth and category record record a token ' + Math.round(row.odds * 100) + '% of the time in the fitted model. Held out, the odds model scores AUC ' + ot.cv_auc.toFixed(3) + ' / Brier ' + ot.cv_brier.toFixed(3) + ' in 10-fold CV and AUC ' + ot.wf_auc.toFixed(3) + ' / Brier ' + ot.wf_brier.toFixed(3) + ' walk-forward (older → newer); a shuffled-label placebo scores Brier ' + ot.placebo_brier.toFixed(3) + ', the base rate. Rank range: 160 bootstrap refits of the Huber size curve, odds held fitted.' })
    ));
    dialog.appendChild(el('section', { class: 'dsec' },
      el('h3', { text: 'Confidence ' + row.confidence + ' / 100 · farm priority ' + row.priority }),
      row.flags.length
        ? el('div', { class: 'flaglist' }, row.flags.map(function (fl) {
            return el('div', null, el('span', { class: 'flag' + (WARN_FLAGS[fl] ? ' warn' : ''), text: fl }), el('span', { text: FLAG_TEXT[fl] || fl }));
          }))
        : el('p', { class: 'sub', text: 'No risk flags: dated listing, reported growth, multi-chain, core protocol.' }),
      el('p', { class: 'sub', text: 'Snapshot facts: listed ' + (row.listed_at || 'date not reported') + ', TVL ' + fmtUsd(row.tvl_usd) + ', 7-day change ' + fmtPct(row.change_7d) + (row.on_watchlist ? ', on the house watchlist.' : row.lane === 'main' ? ', on the main board.' : ', in the early-finds lane.') })
    ));
    var fe = DATA.farm_econ;
    dialog.appendChild(el('section', { class: 'dsec' },
      el('h3', { text: 'Farm verdict: ' + row.verdict }),
      el('div', { class: 'waterfall' },
        el('div', null, el('span', { text: 'Expected airdrop share' }), el('b', { text: fmtUsd(row.farm_gross_ev_usd) })),
        el('div', null, el('span', { text: 'Gas over the plan' }), el('b', { text: '−' + fmtUsd(row.farm_budget_usd - row.farm_capital_usd) })),
        el('div', null, el('span', { text: 'Net expected value' }), el('b', { text: fmtUsd(row.farm_net_ev_usd) })),
        el('div', null, el('span', { text: 'Work' }), el('b', { text: row.farm_hours + ' h → ' + fmtUsd(row.farm_net_per_hour_usd) + '/h' })),
        el('div', null, el('span', { text: 'Break-even odds' }), el('b', { text: row.farm_break_even_odds > 1 ? '>100% (never breaks even)' : Math.round(row.farm_break_even_odds * 100) + '% vs fitted ' + Math.round(row.odds * 100) + '%' }))
      ),
      el('p', { class: 'sub', text: 'Verdict arithmetic: if a token launches at ' + fmtUsd(row.launch_value_usd) + ' and allocates ' + Math.round(fe.alloc_share * 100) + '% to early users pro-rata to farming capital, a ' + fmtUsd(row.farm_capital_usd) + ' wallet against an assumed farming crowd of ' + (fe.crowd_rate * 100) + '% of TVL expects the share above, weighted by the ' + Math.round(row.odds * 100) + '% odds. FARM needs net above $0 and at least ' + fmtUsd(fe.farm_net_per_hour) + '/h; MARGINAL is any positive net; SKIP pays gas for a negative expectation under these assumptions.' })
    ));
    dialog.appendChild(el('section', { class: 'dsec' },
      el('h3', { text: 'Farm plan' }),
      el('div', { class: 'budget' },
        el('div', null, el('span', { text: 'Capital' }), el('b', { text: fmtUsd(row.farm_capital_usd) })),
        el('div', null, el('span', { text: 'Total budget' }), el('b', { text: fmtUsd(row.farm_budget_usd) })),
        el('div', null, el('span', { text: 'Hold window' }), el('b', { text: row.farm_hold_days + ' days' })),
        el('div', null, el('span', { text: 'Steps' }), el('b', { text: String(row.farm_steps.length) }))
      ),
      el('ol', { class: 'steps' }, row.farm_steps.map(function (s) {
        var ci = s.indexOf(' Cost: ');
        var ti = s.indexOf(' Time: ');
        var action = ci >= 0 ? s.slice(0, ci) : s;
        var cost = ci >= 0 && ti > ci ? s.slice(ci + 7, ti) : '';
        var time = ti >= 0 ? s.slice(ti + 7).replace(/\.$/, '') : '';
        return el('li', null, el('div', null,
          el('b', { text: action }),
          el('span', { class: 'chips' },
            cost ? el('span', { class: 'chip cost', text: 'Cost: ' + cost }) : null,
            time ? el('span', { class: 'chip time', text: 'Time: ' + time }) : null)
        ));
      })),
      el('p', { class: 'sub', text: 'Steps are shown exactly as board.json carries them. Gas figures are snapshot-time estimates; verify on-chain before signing anything.' })
    ));
    if (typeof dialog.showModal === 'function') { if (!dialog.open) dialog.showModal(); }
    else dialog.setAttribute('open', '');
  }

  var boardHost = null;
  function renderBoardOnly() {
    if (!boardHost) { render(); return; }
    boardHost.textContent = '';
    boardHost.appendChild(boardTable());
  }

  function render() {
    app.textContent = '';
    var shell = el('div', { class: 'shell' });
    shell.appendChild(header());
    shell.appendChild(hero());
    shell.appendChild(integrityStrip());
    shell.appendChild(tabs());
    if (state.tab === 'board') {
      var ff = farmFirst();
      if (ff) shell.appendChild(ff);
      shell.appendChild(controls());
      boardHost = el('div');
      boardHost.appendChild(boardTable());
      shell.appendChild(boardHost);
    } else if (state.tab === 'live') {
      boardHost = null;
      shell.appendChild(liveTable());
    } else {
      boardHost = null;
      shell.appendChild(methodView());
    }
    shell.appendChild(el('footer', null,
      el('span', { text: 'Source: ' + DATA.source + '. Snapshot as of ' + DATA.as_of + '; the file does not move, and neither does this board.' }),
      el('span', { text: 'Launch Radar model ' + DATA.model_version + '. Implied values are the entry\'s own estimates, never a promise of a launch or a price. Not financial advice.' })
    ));
    app.appendChild(shell);
    app.setAttribute('aria-busy', 'false');
    if (!dialog.isConnected) app.appendChild(dialog);
    if (state.selected) openDetail(state.selected);
  }

  readHash();
  render();
  window.addEventListener('keydown', function (e) { if (e.key === 'Escape' && dialog.open) dialog.close(); });
})();
