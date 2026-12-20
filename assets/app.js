// 前端逻辑：全局日期区间 + 分组卡片 + ECharts 主图（单指标 / 多指标归一化对比）
(function () {
  'use strict';

  var DATA = window.MACRO_DATA;
  var $ = function (id) {
    return document.getElementById(id);
  };

  var els = {
    updated: $('updated'),
    banner: $('banner'),
    start: $('start'),
    end: $('end'),
    quick: $('quick'),
    compare: $('compare'),
    clear: $('clear'),
    chartTitle: $('chartTitle'),
    chartStats: $('chartStats'),
    chart: $('chart'),
    groups: $('groups'),
    refresh: $('refresh'),
  };

  if (!DATA || !DATA.series) {
    els.groups.innerHTML = '<p class="empty">没有找到数据文件，请先运行 <code>npm run update</code> 生成 data/indicators.js。</p>';
    return;
  }

  var SERIES = DATA.series;
  var ORDER = (DATA.order || Object.keys(SERIES)).filter(function (id) {
    return SERIES[id] && !SERIES[id].hidden;
  });
  var GROUPS = (DATA.groups || []).slice();

  // 兜底：分组表里没有的指标归到「其他」
  var knownGroups = GROUPS.map(function (g) {
    return g.id;
  });
  var otherIds = ORDER.filter(function (id) {
    return knownGroups.indexOf(SERIES[id].group) < 0;
  });
  if (otherIds.length) GROUPS.push({ id: '__other__', name: '其他', desc: '' });

  var minDate = '9999-12-31';
  var maxDate = '0000-01-01';
  ORDER.forEach(function (id) {
    var d = SERIES[id].d || [];
    if (!d.length) return;
    if (d[0] < minDate) minDate = d[0];
    if (d[d.length - 1] > maxDate) maxDate = d[d.length - 1];
  });
  if (minDate > maxDate) {
    minDate = maxDate = new Date().toISOString().slice(0, 10);
  }

  var state = { start: minDate, end: maxDate, selected: [], compare: false };
  var chart = null;
  var PALETTE = ['#2f6fed', '#e0562b', '#12996a', '#9b59d0', '#d99a1c', '#0d8fa8', '#c73d6b', '#5b6b7a'];

  // ---------- 小工具 ----------
  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function addMonths(dateStr, n) {
    var d = new Date(dateStr + 'T00:00:00Z');
    d.setUTCMonth(d.getUTCMonth() + n);
    return d.toISOString().slice(0, 10);
  }

  function addYears(dateStr, n) {
    var d = new Date(dateStr + 'T00:00:00Z');
    d.setUTCFullYear(d.getUTCFullYear() + n);
    return d.toISOString().slice(0, 10);
  }

  function clampDate(s) {
    return s < minDate ? minDate : s > maxDate ? maxDate : s;
  }

  function fmtValue(v, s) {
    if (v == null || !isFinite(v)) return '—';
    var txt = Number(v).toFixed(s.decimals == null ? 2 : s.decimals);
    if (s.unit === '%') return txt + '%';
    if (s.unit === '倍') return txt + ' 倍';
    if (s.unit) return txt + ' ' + s.unit;
    return txt;
  }

  function fmtSigned(v, digits) {
    return (v > 0 ? '+' : '') + Number(v).toFixed(digits);
  }

  // 相对涨跌幅：基数为 0 或负数时没有意义（利差、同比等），返回 null 不展示
  function relPct(base, last) {
    return base > 0 ? (last / base - 1) * 100 : null;
  }

  // 区间变化：利率类（单位 %）只给百分点，避免「收益率涨了 19%」这种误读
  function fmtChange(first, last, s) {
    var txt = fmtSigned(last - first, s.decimals);
    if (s.unit === '%') return txt + ' 个百分点';
    var pct = relPct(first, last);
    return pct == null ? txt : txt + '（' + fmtSigned(pct, 2) + '%）';
  }

  function pointsInRange(s) {
    var d = s.d || [];
    var v = s.v || [];
    var out = [];
    for (var i = 0; i < d.length; i++) {
      if (d[i] < state.start) continue;
      if (d[i] > state.end) break;
      out.push([d[i], v[i]]);
    }
    return out;
  }

  function fmtTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  }

  // ---------- 区间控制 ----------
  var QUICK = [
    { label: '近1月', start: function (e) { return addMonths(e, -1); } },
    { label: '近3月', start: function (e) { return addMonths(e, -3); } },
    { label: '近6月', start: function (e) { return addMonths(e, -6); } },
    { label: '近1年', start: function (e) { return addYears(e, -1); } },
    { label: '近3年', start: function (e) { return addYears(e, -3); } },
    { label: '近5年', start: function (e) { return addYears(e, -5); } },
    { label: '全部', start: function () { return minDate; } },
  ];

  function renderQuick() {
    els.quick.innerHTML = QUICK.map(function (q, i) {
      return '<button type="button" data-idx="' + i + '">' + q.label + '</button>';
    }).join('');
  }

  function markQuickActive(start) {
    var btns = els.quick.querySelectorAll('button');
    QUICK.forEach(function (q, i) {
      var expect = clampDate(q.start(state.end));
      btns[i].classList.toggle('active', expect === start);
    });
  }

  function setRange(start, end) {
    var s = clampDate(start || minDate);
    var e = clampDate(end || maxDate);
    if (s > e) {
      var t = s;
      s = e;
      e = t;
    }
    state.start = s;
    state.end = e;
    els.start.value = s;
    els.end.value = e;
    markQuickActive(s);
    render();
  }

  // ---------- 卡片 ----------
  function sparkline(pts, dir) {
    var w = 140;
    var h = 36;
    var pad = 2;
    if (pts.length < 2) return '<svg class="spark" viewBox="0 0 ' + w + ' ' + h + '"></svg>';
    var min = Infinity;
    var max = -Infinity;
    for (var i = 0; i < pts.length; i++) {
      if (pts[i][1] < min) min = pts[i][1];
      if (pts[i][1] > max) max = pts[i][1];
    }
    var span = max - min || 1;
    var step = (w - pad * 2) / (pts.length - 1);
    var path = '';
    for (var j = 0; j < pts.length; j++) {
      var x = pad + j * step;
      var y = h - pad - ((pts[j][1] - min) / span) * (h - pad * 2);
      path += (j === 0 ? 'M' : 'L') + x.toFixed(1) + ',' + y.toFixed(1);
    }
    var color = dir === 'up' ? 'var(--up)' : dir === 'down' ? 'var(--down)' : 'var(--flat)';
    return (
      '<svg class="spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none">' +
      '<path d="' + path + '" fill="none" stroke="' + color + '" stroke-width="1.5" ' +
      'vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/></svg>'
    );
  }

  function cardHTML(id) {
    var s = SERIES[id];
    var pts = pointsInRange(s);
    var cls = ['card'];
    if (state.selected.indexOf(id) >= 0) cls.push('selected');

    var badge = '';
    if (s.stale) {
      badge = '<span class="badge warn" title="' + escapeHtml(s.error || '') + '">未更新</span>';
    } else if (s.error) {
      badge = '<span class="badge err" title="' + escapeHtml(s.error || '') + '">无数据</span>';
    }

    var body;
    if (pts.length) {
      var first = pts[0][1];
      var last = pts[pts.length - 1][1];
      var abs = last - first;
      var dir = abs > 0 ? 'up' : abs < 0 ? 'down' : 'flat';
      cls.push(dir);
      body =
        '<div class="card-value">' + fmtValue(last, s) + '</div>' +
        '<div class="card-change">' + fmtChange(first, last, s) + '</div>' +
        '<div class="card-spark">' + sparkline(pts, dir) + '</div>' +
        '<div class="card-foot"><span>' + escapeHtml(s.source) + '</span><span>' + pts[pts.length - 1][0] + '</span></div>';
    } else {
      body =
        '<div class="card-value">—</div>' +
        '<div class="card-change">该区间无数据</div>' +
        '<div class="card-spark">' + sparkline([], 'flat') + '</div>' +
        '<div class="card-foot"><span>' + escapeHtml(s.source) + '</span><span>' + escapeHtml(s.lastDate || '') + '</span></div>';
    }

    return (
      '<button type="button" class="' + cls.join(' ') + '" data-id="' + escapeHtml(id) + '" title="' + escapeHtml(s.desc || '') + '">' +
      '<div class="card-head"><span class="card-name">' + escapeHtml(s.name) + '</span>' + badge + '</div>' +
      body +
      '</button>'
    );
  }

  function renderGroups() {
    var html = '';
    GROUPS.forEach(function (g) {
      var ids = ORDER.filter(function (id) {
        return g.id === '__other__' ? knownGroups.indexOf(SERIES[id].group) < 0 : SERIES[id].group === g.id;
      });
      if (!ids.length) return;
      html +=
        '<section class="group"><h2>' + escapeHtml(g.name) +
        (g.desc ? '<small>' + escapeHtml(g.desc) + '</small>' : '') + '</h2>' +
        '<div class="cards">' + ids.map(cardHTML).join('') + '</div></section>';
    });
    els.groups.innerHTML = html;
  }

  // ---------- 主图 ----------
  function selectedList() {
    return state.selected
      .filter(function (id) { return SERIES[id]; })
      .map(function (id) { return { id: id, s: SERIES[id], pts: pointsInRange(SERIES[id]) }; })
      .filter(function (x) { return x.pts.length > 0; });
  }

  function renderStats(list, normalized) {
    if (!list.length) {
      els.chartStats.innerHTML = '';
      return;
    }
    if (list.length === 1 && !normalized) {
      var x = list[0];
      var s = x.s;
      var pts = x.pts;
      var first = pts[0];
      var last = pts[pts.length - 1];
      var max = -Infinity;
      var min = Infinity;
      pts.forEach(function (p) {
        if (p[1] > max) max = p[1];
        if (p[1] < min) min = p[1];
      });
      var items = [
        ['起点 ' + first[0], fmtValue(first[1], s)],
        ['终点 ' + last[0], fmtValue(last[1], s)],
        ['区间涨跌', fmtChange(first[1], last[1], s)],
        ['最高', fmtValue(max, s)],
        ['最低', fmtValue(min, s)],
        ['数据点', pts.length + (s.freq === 'M' ? '（月频）' : '（日频）')],
        ['来源', s.source],
      ];
      els.chartStats.innerHTML = items
        .map(function (it) {
          return '<div class="stat"><span>' + escapeHtml(it[0]) + '</span><b>' + escapeHtml(it[1]) + '</b></div>';
        })
        .join('');
      els.chartTitle.textContent = s.name + (s.desc ? ' · ' + s.desc : '');
      return;
    }

    var rows = list
      .map(function (x2) {
        var s2 = x2.s;
        var p0 = x2.pts[0];
        var p1 = x2.pts[x2.pts.length - 1];
        var pct2 = relPct(p0[1], p1[1]);
        var cls = pct2 > 0 ? 'up' : pct2 < 0 ? 'down' : '';
        return (
          '<tr><td>' + escapeHtml(s2.name) + '</td><td>' + fmtValue(p0[1], s2) + '</td><td>' + fmtValue(p1[1], s2) +
          '</td><td class="' + cls + '">' + (pct2 == null ? '—' : fmtSigned(pct2, 2) + '%') + '</td></tr>'
        );
      })
      .join('');
    els.chartStats.innerHTML =
      '<table class="cmp"><thead><tr><th>指标</th><th>区间起点</th><th>区间终点</th><th>涨跌幅</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table>';
    var rawCount = list.filter(function (x3) { return !(x3.pts[0][1] > 0); }).length;
    els.chartTitle.textContent =
      '对比：区间起点归一化为 100' +
      (rawCount ? '（' + rawCount + ' 个指标起点非正，按原始值显示）' : '');
  }

  function renderChart() {
    var list = selectedList();
    var normalized = state.compare && list.length > 1;
    renderStats(list, normalized);

    if (typeof echarts === 'undefined') {
      els.chart.innerHTML = '<p class="empty">图表库未加载（assets/vendor/echarts.min.js）。</p>';
      return;
    }
    if (!chart) chart = echarts.init(els.chart);
    if (!list.length) {
      chart.clear();
      if (!state.selected.length) els.chartTitle.textContent = '点击下方指标查看曲线';
      return;
    }

    var normById = {};
    var series = list.map(function (x, i) {
      var color = PALETTE[i % PALETTE.length];
      var base = x.pts[0][1];
      var norm = normalized && base > 0;
      normById[x.id] = norm;
      return {
        id: x.id,
        name: x.s.name,
        type: 'line',
        showSymbol: false,
        sampling: 'lttb',
        lineStyle: { width: 1.8, color: color },
        itemStyle: { color: color },
        data: x.pts.map(function (p) {
          var val = norm ? (p[1] / base) * 100 : p[1];
          return [p[0], Math.round(val * 10000) / 10000, p[1]];
        }),
      };
    });

    chart.setOption(
      {
        animation: false,
        color: PALETTE,
        grid: { left: 62, right: 24, top: 42, bottom: 72 },
        tooltip: {
          trigger: 'axis',
          backgroundColor: 'rgba(20,24,32,0.92)',
          borderWidth: 0,
          textStyle: { color: '#fff', fontSize: 12 },
          formatter: function (params) {
            if (!params || !params.length) return '';
            var html = '<div style="font-weight:600;margin-bottom:4px">' + escapeHtml(params[0].axisValueLabel) + '</div>';
            params.forEach(function (p) {
              var s = SERIES[p.seriesId] || {};
              var raw = p.data && p.data.length > 2 ? p.data[2] : p.value[1];
              var tail = normById[p.seriesId] ? '（' + Number(p.value[1]).toFixed(2) + '）' : '';
              html +=
                '<div style="display:flex;justify-content:space-between;gap:18px"><span>' + p.marker +
                escapeHtml(p.seriesName) + '</span><span>' + fmtValue(raw, s) + tail + '</span></div>';
            });
            return html;
          },
        },
        legend: { show: list.length > 1, top: 6, type: 'scroll', textStyle: { fontSize: 12, color: '#5b6675' } },
        xAxis: {
          type: 'time',
          axisLine: { lineStyle: { color: '#c9d1dc' } },
          axisLabel: { color: '#5b6675', hideOverlap: true },
        },
        yAxis: {
          type: 'value',
          scale: true,
          axisLabel: {
            color: '#5b6675',
            formatter: function (v) {
              return String(Math.round(v * 1000) / 1000);
            },
          },
          splitLine: { lineStyle: { color: '#eef1f5' } },
        },
        dataZoom: [
          { type: 'inside', start: 0, end: 100 },
          { type: 'slider', height: 24, bottom: 18, start: 0, end: 100, borderColor: '#e2e7ee' },
        ],
        series: series,
      },
      true
    );
  }

  function render() {
    renderGroups();
    renderChart();
  }

  // ---------- 事件 ----------
  els.groups.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('.card') : null;
    if (!btn) return;
    var id = btn.getAttribute('data-id');
    if (state.compare) {
      var i = state.selected.indexOf(id);
      if (i >= 0) state.selected.splice(i, 1);
      else state.selected.push(id);
    } else {
      state.selected = [id];
    }
    render();
  });

  els.quick.addEventListener('click', function (e) {
    var btn = e.target.closest ? e.target.closest('button') : null;
    if (!btn) return;
    var q = QUICK[Number(btn.getAttribute('data-idx'))];
    if (!q) return;
    setRange(q.start(state.end), state.end);
  });

  els.start.addEventListener('change', function () {
    setRange(els.start.value || minDate, state.end);
  });

  els.end.addEventListener('change', function () {
    setRange(state.start, els.end.value || maxDate);
  });

  els.compare.addEventListener('change', function () {
    state.compare = els.compare.checked;
    if (!state.compare && state.selected.length > 1) {
      state.selected = [state.selected[state.selected.length - 1]];
    }
    render();
  });

  els.clear.addEventListener('click', function () {
    state.selected = [];
    render();
  });

  els.refresh.addEventListener('click', function () {
    window.location.reload();
  });

  window.addEventListener('resize', function () {
    if (chart) chart.resize();
  });

  // ---------- 初始化 ----------
  els.updated.textContent = '数据更新：' + fmtTime(DATA.generatedAt) + '（北京时间）';
  els.start.min = minDate;
  els.start.max = maxDate;
  els.end.min = minDate;
  els.end.max = maxDate;

  var bad = ORDER.filter(function (id) {
    return SERIES[id].stale || SERIES[id].error;
  });
  if (bad.length) {
    els.banner.hidden = false;
    els.banner.textContent =
      '有 ' + bad.length + ' 个指标本次未取到新数据（已保留历史）：' +
      bad
        .map(function (id) {
          return SERIES[id].name;
        })
        .join('、');
  }

  renderQuick();
  var defaultId = ORDER.indexOf('us10y') >= 0 ? 'us10y' : ORDER[0];
  state.selected = defaultId ? [defaultId] : [];
  setRange(addYears(maxDate, -1), maxDate);
})();
