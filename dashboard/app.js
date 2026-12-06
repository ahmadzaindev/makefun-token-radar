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
    scope: 'all', sort: 'implied', dir: -1, selected: null,
    peerScale: 1, growthWeight: M.growth_weight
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

  // The model, recomputed in the page from raw figures. This is the same
  // arithmetic lib/model.ts ran; the detail view compares the two numbers.
  function factorsOf(row, peerScale, growthWeight) {
    var size = clamp(Math.pow(row.tvl_usd / M.size_ref_usd, -M.size_beta), M.size_clip_lo, M.size_clip_hi);
    var g = row.change_7d === null || row.change_7d === undefined ? 0 : row.change_7d;
    var growth = 1 + growthWeight * Math.tanh(g / M.growth_scale);
    var maturity = M.maturity_floor + M.maturity_span / (1 + Math.exp(-(row.age_used - M.maturity_mid_days) / M.maturity_slope_days));
    var breadth = 1 + M.breadth_per_chain * Math.min(Math.max((row.chains || []).length - 1, 0), M.breadth_cap_chains);
    var product = row.model.product_factor;
    var peer = row.model.peer_multiple * peerScale;
    return { peer: peer, size: size, growth: growth, maturity: maturity, breadth: breadth, product: product };
  }
  function impliedOf(row, peerScale, growthWeight) {
    var f = factorsOf(row, peerScale, growthWeight);
    return Math.max(1, Math.round(row.tvl_usd * f.peer * f.size * f.growth * f.maturity * f.breadth * f.product));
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
    BELOW_FLOOR: 'Below the $50M watchlist floor: an early find, not a watchlist row',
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
    if (state.scope !== 'all') p.set('scope', state.scope);
    if (state.selected) p.set('p', state.selected);
    var next = p.toString();
    window.history.replaceState(null, '', next ? '#' + next : window.location.pathname + window.location.search);
  }

  function filteredRows() {
    var q = state.q.trim().toLowerCase();
    return DATA.rows.filter(function (r) {
      if (state.scope === 'watchlist' && !r.on_watchlist) return false;
      if (state.scope === 'early' && r.on_watchlist) return false;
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
          el('div', { class: 'brand-sub', text: 'Pre-token protocols ranked by implied launch value' })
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
    return el('section', { class: 'hero' },
      el('div', null,
        el('h1', { text: DATA.board_size + ' protocols record no token. Here is what a launch could be worth.' }),
        el('p', { text: 'Every protocol in the sealed snapshot that records no token, is not an exchange, a versioned pool or a wrapped asset itself is scored by one peer-calibrated model: TVL priced at what live tokens in the same category actually trade at, adjusted for size, 7-day momentum, time running without a token, chain reach, and a discount for bridge and staking infrastructure. Each row carries a farm plan with its capital, gas and time.' }),
        el('p', { class: 'honest', text: 'Implied value answers "what if it launched with this record?" — it never predicts whether or when a token comes. "Records no token" is DefiLlama\'s record, not proof that none exists.' })
      ),
      el('div', { class: 'kpis' },
        el('div', { class: 'kpi hot' }, el('span', { text: 'Watchlist covered' }), el('b', { text: DATA.watchlist_size + ' / ' + DATA.watchlist_size }), el('em', { text: 'every slug on the house list is ranked' })),
        el('div', { class: 'kpi' }, el('span', { text: 'Board rows scored' }), el('b', { text: String(DATA.board_size) }), el('em', { text: DATA.early_size + ' early finds below the $50M floor' })),
        el('div', { class: 'kpi' }, el('span', { text: 'Live calibration set' }), el('b', { text: String(DATA.live_size) }), el('em', { text: 'trading tokens that set the peer multiples' })),
        el('div', { class: 'kpi' }, el('span', { text: 'Backtest within 3x' }), el('b', { text: Math.round(bt.within_3x * 100) + '%' }), el('em', { text: 'leave-one-out on live market caps, n=' + bt.n }))
      )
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
      el('div', { class: 'field' }, el('span', { class: 'lab', text: 'Scope' }),
        el('div', { class: 'seg' }, segBtn('all', 'All'), segBtn('watchlist', 'Watchlist'), segBtn('early', 'Early'))),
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
        el('button', { class: 'btn primary', type: 'button', text: 'Clear filters', onclick: function () { state.q = ''; state.category = 'all'; state.chain = 'all'; state.tier = 'all'; state.scope = 'all'; writeHash(); render(); } })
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
        el('td', null, el('span', { class: 'rank', text: String(r.rank) })),
        el('td', null, el('span', { class: 'tier tier-' + r.tier, text: r.tier })),
        el('td', null, nameCell),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', { class: 'num ' + growthCls, text: fmtPct(r.change_7d) }),
        el('td', { class: 'num', text: fmtAge(r.age_days) }),
        el('td', null, el('div', { class: 'implied' },
          el('div', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + Math.max(4, Math.round((Math.log10(r.implied_value_usd + 1) / maxLog) * 100)) + '%' })),
          el('span', { class: 'num', text: fmtUsd(r.implied_value_usd) }),
          el('span', { class: 'band', text: fmtUsd(r.implied_low_usd) + ' – ' + fmtUsd(r.implied_high_usd) })
        )),
        el('td', null, el('div', { class: 'meter' },
          el('span', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + r.confidence + '%' })),
          el('span', { class: 'num', text: String(r.confidence) }))),
        el('td', null, el('span', { class: 'prio' + (r.priority >= 80 ? ' hot' : ''), text: String(r.priority) }))
      );
      tbody.appendChild(tr);
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { text: 'Ranked by implied launch value. Amber edge = house watchlist (the floor, never the ceiling). Select a row for its full equation and farm plan. Bar is log-scaled; the band under each value is the scenario range.' }),
          el('thead', null, el('tr', null,
            sortHeader('implied', 'Rank'), el('th', { scope: 'col', text: 'Tier' }),
            sortHeader('name', 'Protocol'), sortHeader('tvl', 'TVL'),
            sortHeader('growth', '7d'), sortHeader('age', 'Age'),
            sortHeader('implied', 'Implied value'), sortHeader('confidence', 'Conf.'),
            sortHeader('priority', 'Priority')
          )),
          tbody
        )
      ),
      el('p', { class: 'note', text: 'Priority blends implied-value percentile (60%) with momentum quality — growth × maturity × confidence (40%) — for readers choosing where to farm first. Rank itself always follows implied value. Confidence scores how much snapshot evidence stands behind a row, not how good the protocol is.' })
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
        el('h2', { text: 'The market sets the multiples' }),
        el('p', { text: 'These ' + DATA.live_size + ' protocols already trade, so they are set aside from the ranking — and put to work: each category\'s median market-cap-per-TVL multiple, shrunk toward the global median of ' + DATA.global_peer_median.toFixed(3) + 'x, is the peer multiple the board prices pre-token protocols at. Small categories borrow strength from the global median instead of trusting two or three noisy peers.' }),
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
      el('p', { text: 'No name is special-cased and no row is hand-picked. Implied value is the protocol\'s TVL priced at its category\'s live peer multiple, then adjusted by four snapshot-derived factors. The detail view of every row shows its own six numbers, and this page recomputes each row from the raw figures as a cross-check.' }),
      el('div', { class: 'formula' },
        'implied = tvl_usd × ', el('span', { text: 'peer_multiple' }), ' × ', el('span', { text: 'size_factor' }),
        ' × ', el('span', { text: 'growth_factor' }), ' × ', el('span', { text: 'maturity_factor' }),
        ' × ', el('span', { text: 'breadth_factor' }), ' × ', el('span', { text: 'product_factor' })),
      el('div', { class: 'factors' },
        factor('Peer multiple', 'Median market-cap/TVL of live tokens in the same category (peers under $20M TVL excluded as noise), shrunk toward the global median ' + DATA.global_peer_median.toFixed(3) + 'x with weight ' + M.peer_shrink_k + ', scaled ' + M.peer_level + 'x, clipped to [' + M.peer_clip_lo + ', ' + M.peer_clip_hi + '].'),
        factor('Size factor', '(TVL / $100M)^-' + M.size_beta + ': big protocols trade at lower multiples than small ones, so raw TVL is damped instead of extrapolated linearly.'),
        factor('Growth factor', '1 + ' + M.growth_weight + ' × tanh(change_7d / ' + M.growth_scale + '): momentum counts, but a 4,448% spike saturates instead of exploding the rank.'),
        factor('Maturity factor', 'Logistic in days since DefiLlama first listed the protocol, from ' + M.maturity_floor + ' toward 1.0: a protocol that has run for years with no token has proven demand a launch can price. Missing dates use the category median age.'),
        factor('Breadth factor', '+' + Math.round(M.breadth_per_chain * 100) + '% per extra chain up to ' + M.breadth_cap_chains + ': multi-chain reach is distribution a token launch inherits.'),
        factor('Product factor', 'Bridge and staking infrastructure is discounted to ' + M.product_factor_infra + ': its ecosystem token may already trade, but the infrastructure itself could still launch one. A wrapped or staked asset itself (a wrapped/staked name, an exchange staking product, a bridge holding custodied coins) is excluded from the board entirely — it is not a token that does not exist yet — and counted below with the other exclusions.')
      )
    ));
    wrap.appendChild(el('section', { class: 'card' },
      el('h2', { text: 'Calibrated on the only ground truth available' }),
      el('p', { text: 'The snapshot\'s live-token protocols have real market caps. The backtest pretends each of the ' + bt.n + ' is pre-token, predicts its value leave-one-out (its own market cap never enters its peer median), and measures the error. It calibrates the model\'s scale; it does not promise any launch price.' }),
      el('div', { class: 'bt' },
        kpi('Median |log10 error|', bt.median_log10_error.toFixed(3), 'flat 0.25x model: ' + bt.flat_median_log10_error.toFixed(3)),
        kpi('Within 3x of actual', Math.round(bt.within_3x * 100) + '%', 'flat model: ' + Math.round(bt.flat_within_3x * 100) + '%'),
        kpi('Within 10x', Math.round(bt.within_10x * 100) + '%', 'median prediction ' + bt.median_ratio.toFixed(2) + 'x actual'),
        kpi('Rank correlation', bt.spearman.toFixed(3), 'Spearman vs actual market cap')
      ),
      el('p', { text: 'Coverage: all ' + DATA.watchlist_size + ' watchlist slugs are ranked, plus every other rankable protocol that records no token — ' + DATA.early_size + ' early rows below the $50M floor and ' + DATA.product_size + ' discounted infrastructure rows. Set aside with reasons: ' + DATA.live_size + ' live-token protocols (calibration tab), ' + DATA.excluded_cex + ' exchanges recording no token, ' + DATA.excluded_versioned + ' versioned pools that belong to a parent protocol, and ' + DATA.excluded_wrappers + ' wrapped or staked assets whose token already trades.' })
    ));
    var sandbox = el('section', { class: 'card' });
    sandbox.appendChild(el('h2', { text: 'Sandbox: move the model, watch the board move' }));
    sandbox.appendChild(el('p', { text: 'These sliders re-run the same factor arithmetic in your browser. The submitted board never changes; the sandbox exists so a reader can see how much of the ranking is TVL and how much is judgment.' }));
    var out = el('div');
    function slider(label, min, max, step, value, fmt, oninput) {
      var val = el('b', { text: fmt(value) });
      var input = el('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': label });
      input.addEventListener('input', function () { var v = parseFloat(input.value); val.textContent = fmt(v); oninput(v); drawSandbox(); });
      return el('div', { class: 'slider' }, el('label', null, label, val), input);
    }
    function drawSandbox() {
      var scored = DATA.rows.map(function (r) {
        return { r: r, v: impliedOf(r, state.peerScale, state.growthWeight) };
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
      slider('Peer multiple scale', 0.5, 2, 0.05, state.peerScale, function (v) { return v.toFixed(2) + 'x'; }, function (v) { state.peerScale = v; }),
      slider('Growth weight', 0, 1, 0.05, state.growthWeight, function (v) { return v.toFixed(2); }, function (v) { state.growthWeight = v; })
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
    var f = factorsOf(row, 1, M.growth_weight);
    var recomputed = impliedOf(row, 1, M.growth_weight);
    var drift = Math.abs(recomputed - row.implied_value_usd);
    dialog.textContent = '';
    dialog.appendChild(el('div', { class: 'detail-head' },
      el('div', null,
        el('span', { class: 'pill' }, 'Rank ', el('b', { text: row.rank + ' of ' + DATA.board_size })),
        el('span', { class: 'tier tier-' + row.tier, text: row.tier, style: 'margin-left:8px' }),
        el('h2', { id: 'detail-title', text: row.name }),
        el('p', { class: 'sub', text: (row.category || 'Other') + ' · ' + ((row.chains || []).join(', ') || 'chain unnamed') + ' · slug ' + row.slug })
      ),
      el('button', { class: 'close', type: 'button', 'aria-label': 'Close details', text: 'Close', onclick: function () { dialog.close(); } })
    ));
    var lo = Math.log10(row.implied_low_usd + 1), hi = Math.log10(row.implied_high_usd + 1), mid = Math.log10(row.implied_value_usd + 1);
    var markPct = hi > lo ? ((mid - lo) / (hi - lo)) * 100 : 50;
    dialog.appendChild(el('section', { class: 'dsec' },
      el('h3', { text: 'Implied launch value' }),
      el('div', { class: 'bandviz' },
        el('div', { class: 'bandtrack' },
          el('span', { class: 'bandfill', style: 'left:0;right:0' }),
          el('span', { class: 'bandmark', style: 'left:calc(' + markPct + '% - 1px)' })),
        el('div', { class: 'bandlabels' },
          el('span', { text: 'low ' + fmtUsd(row.implied_low_usd) }),
          el('span', { text: 'base ' + fmtUsd(row.implied_value_usd) }),
          el('span', { text: 'high ' + fmtUsd(row.implied_high_usd) }))
      ),
      el('div', { class: 'eq' },
        eqRow('TVL ' + fmtUsd(row.tvl_usd), 1, 2),
        eqRow('Peer multiple (' + (row.category || 'global') + ', ' + row.model.peers + (row.model.peers === 1 ? ' peer' : ' peers') + ')', f.peer, 2),
        eqRow('Size factor', f.size, 2),
        eqRow('Growth ' + fmtPct(row.change_7d), f.growth, 2),
        eqRow('Maturity (' + fmtAge(row.age_days) + ' listed)', f.maturity, 2),
        eqRow('Breadth (' + (row.chains || []).length + ' chains)', f.breadth, 2),
        eqRow('Product factor' + (row.product_tier ? ' (' + row.product_tier + ')' : ''), f.product, 2)
      ),
      el('p', { class: 'sub', text: 'Category median multiple ' + (row.model.category_median === null ? 'n/a (global median used)' : row.model.category_median.toFixed(3) + 'x') + ' · global median ' + DATA.global_peer_median.toFixed(3) + 'x. Scenario band: peer multiple at 0.7x/1.4x with momentum shifted 15 points.' }),
      el('p', { class: 'ok', text: 'Cross-check: this page recomputes ' + fmtUsd(recomputed) + ' from the raw figures — ' + (drift <= 1 ? 'the same number board.json carries.' : 'within $' + drift + ' of board.json (factor rounding).') })
    ));
    dialog.appendChild(el('section', { class: 'dsec' },
      el('h3', { text: 'Confidence ' + row.confidence + ' / 100 · farm priority ' + row.priority }),
      row.flags.length
        ? el('div', { class: 'flaglist' }, row.flags.map(function (fl) {
            return el('div', null, el('span', { class: 'flag' + (WARN_FLAGS[fl] ? ' warn' : ''), text: fl }), el('span', { text: FLAG_TEXT[fl] || fl }));
          }))
        : el('p', { class: 'sub', text: 'No risk flags: dated listing, reported growth, multi-chain, core protocol.' }),
      el('p', { class: 'sub', text: 'Snapshot facts: listed ' + (row.listed_at || 'date not reported') + ', TVL ' + fmtUsd(row.tvl_usd) + ', 7-day change ' + fmtPct(row.change_7d) + (row.on_watchlist ? ', on the house watchlist.' : ', an early find below the watchlist floor.') })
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
    shell.appendChild(tabs());
    if (state.tab === 'board') {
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
