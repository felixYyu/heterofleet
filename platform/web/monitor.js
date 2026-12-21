/* HAMi-WebUI 四页 1:1 复刻（平台原生实现，数据全部来自 /cp/monitor/hami 代理的 HAMi-WebUI 实时接口）
   覆盖：集群概览 / 节点管理 / 算力管理 / 工作负载 + 节点详情 / 加速卡详情 / 工作负载详情 / 容器详情 */
(function () {
  'use strict';

  const HU_API = '/cp/monitor/hami/';
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  async function huGet(path, params) {
    let qs = '';
    if (params) {
      const sp = new URLSearchParams();
      Object.entries(params).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') sp.set(k, String(v)); });
      const s = sp.toString();
      if (s) qs = '?' + s;
    }
    return api('GET', HU_API + path + qs);
  }

  const HU = {
    overview: { range: '1h', customStart: '', customEnd: '', invTab: 'nodes', autoRotate: false, data: null, trend: null },
    nodes: { keyword: '', status: '', type: '', page: 1, pageSize: 10, hidden: [], sort: null, pop: null, data: null },
    acc: { keyword: '', status: '', type: '', node: '', page: 1, pageSize: 10, hidden: [], sort: null, pop: null, top: { compute: 'alloc', memory: 'alloc' }, data: null },
    wl: { keyword: '', status: '', namespace: '', node: '', page: 1, pageSize: 10, hidden: [], sort: null, pop: null, view: 'group', nsMetric: 'memory', topMetric: 'memory', data: null, containers: null },
    nodeDetail: { datas: {}, trend: null, range: '1h', customStart: '', customEnd: '' },
    accDetail: { datas: {}, trend: null, range: '1h', customStart: '', customEnd: '' },
    wlDetail: { datas: {}, view: 'topology' },
    cDetail: { datas: {}, trend: null, range: '1h', customStart: '', customEnd: '' },
  };
  window.HU = HU;

  function huCurrentFn() {
    const r = S.route;
    if (PAGES[r]) return PAGES[r];
    if (/^monitor\/nodes\/[^/]+$/.test(r)) return pageMonNodeDetail;
    if (/^monitor\/accelerators\/[^/]+$/.test(r)) return pageMonAccDetail;
    if (/^monitor\/workloads\/[^/]+\/containers\/[^/]+$/.test(r)) return pageMonContainerDetail;
    if (/^monitor\/workloads\/[^/]+$/.test(r)) return pageMonWorkloadDetail;
    return null;
  }
  async function huRerender() { const fn = huCurrentFn(); if (fn) await fn(); }

  const HU_LABEL = {
    ranges: { '1h': '1小时', '3h': '3小时', '6h': '6小时', '24h': '24小时', '7d': '7天', '30d': '30天' },
    timeRange: { '1h': 3600e3, '3h': 10800e3, '6h': 21600e3, '24h': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3 },
    mode: { 'hami-core': 'HAMi-core 模式', mig: 'MIG', template: '模板切分' },
    wlState: {
      success: ['运行中', 'ok'], pending: ['待调度', 'neutral'], waiting: ['启动中', 'neutral'],
      closed: ['已完成', 'neutral'], not_ready: ['异常', 'bad'], error: ['异常', 'bad'],
      failed: ['异常', 'bad'], terminating: ['终止中', 'neutral'], unknown: ['异常', 'bad'],
    },
  };

  /* ------------------------------- 基础组件 ------------------------------- */
  const ICON = {
    search: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
    filter: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 5h18l-7 8v6l-4-2v-4z"/></svg>',
    eye: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M1.5 12S5.5 5 12 5s10.5 7 10.5 7-4 7-10.5 7S1.5 12 1.5 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    refresh: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M20 11a8 8 0 1 0-2.3 6.3"/><path d="M20 4v7h-7"/></svg>',
    node: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="4" y="4" width="16" height="6" rx="1.5"/><rect x="4" y="14" width="16" height="6" rx="1.5"/><circle cx="7.5" cy="7" r=".8" fill="currentColor"/><circle cx="7.5" cy="17" r=".8" fill="currentColor"/></svg>',
    task: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/></svg>',
    card: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/></svg>',
    chip: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/></svg>',
    core: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="4" y="4" width="16" height="16" rx="3"/><rect x="9" y="9" width="6" height="6" rx="1"/></svg>',
    mem: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3" y="7" width="18" height="10" rx="2"/><path d="M7 10v4M11 10v4M15 10v4"/></svg>',
    back: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 12H5M11 6l-6 6 6 6"/></svg>',
    ext: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
    more: '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>',
  };

  const trim2 = (n) => {
    const v = Number(n);
    if (!Number.isFinite(v)) return '--';
    return String(Math.round(v * 100) / 100);
  };
  const fmtNum = (n, d = 1) => Number(n || 0).toLocaleString('zh-CN', { maximumFractionDigits: d });
  const gib = (mib) => {
    const v = Number(mib);
    if (!Number.isFinite(v)) return '--';
    return `${trim2(v / 1024)} GiB`;
  };
  const huTime = (s) => {
    if (!s) return '--';
    const d = new Date(s);
    if (isNaN(d)) return String(s);
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const isAscend = (v) => String(v || '') === 'Ascend';
  const vendorWord = (v) => (isAscend(v) ? 'NPU' : 'GPU');
  const modelWord = (v) => (isAscend(v) ? 'NPU' : 'GPU');

  /* 环形图配色：与 HAMi-WebUI vendor-colors 一致 */
  const PALETTE = { NVIDIA: [88, 40, 48], Ascend: [4, 54, 56], MLU: [212, 48, 55], Hygon: [344, 39, 46], Metax: [279, 34, 52] };
  const NEUTRAL = [212, 9, 56];
  const vendorGroup = (p) => (p === 'DCU' || p === 'HCU' ? 'Hygon' : p);
  function donutColors(rows) {
    const groups = new Map();
    rows.forEach((r) => {
      const pal = PALETTE[vendorGroup(r.vendor)] || NEUTRAL;
      const key = pal.join(',');
      if (!groups.has(key)) groups.set(key, { pal, names: [] });
      groups.get(key).names.push(r.name);
    });
    const map = new Map();
    groups.forEach(({ pal, names }) => {
      const sorted = [...new Set(names)].sort();
      sorted.forEach((name, i) => {
        const offset = sorted.length === 1 ? 0 : (24 * i) / (sorted.length - 1) - 12;
        map.set(name, `hsl(${pal[0]}, ${pal[1]}%, ${Math.round(pal[2] + offset)}%)`);
      });
    });
    return map;
  }

  function donut(rows, opts = {}) {
    const size = opts.size || 132, stroke = opts.stroke || 16;
    const total = rows.reduce((s, r) => s + (Number(r.value) || 0), 0) || 1;
    const r = (size - stroke) / 2, c = 2 * Math.PI * r;
    let off = 0, segs = '';
    rows.forEach((row, i) => {
      const len = ((Number(row.value) || 0) / total) * c;
      segs += `<circle class="hu-donut-seg" data-idx="${i}" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke="${row.color}" stroke-width="${stroke}" stroke-dasharray="${len.toFixed(2)} ${(c - len).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" />`;
      off += len;
    });
    return `<div class="hu-donut" style="width:${size}px;height:${size}px"><svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><g transform="rotate(-90 ${size / 2} ${size / 2})">${segs}</g></svg><div class="hu-donut-center"><b>${esc(opts.main != null ? opts.main : total)}</b><span>${esc(opts.sub || '')}</span></div></div>`;
  }

  function bindDonuts() {
    document.querySelectorAll('.hu-page [data-donut]').forEach((g) => {
      const segs = Array.from(g.querySelectorAll('.hu-donut-seg'));
      const rows = Array.from(g.querySelectorAll('[data-legend-idx]'));
      const set = (idx) => {
        segs.forEach((s, i) => s.classList.toggle('is-dim', idx != null && i !== idx));
        rows.forEach((r) => r.classList.toggle('is-dim', idx != null && Number(r.dataset.legendIdx) !== idx));
      };
      segs.forEach((s, i) => { s.addEventListener('mouseenter', () => set(i)); s.addEventListener('mouseleave', () => set(null)); });
      rows.forEach((r) => { const i = Number(r.dataset.legendIdx); r.addEventListener('mouseenter', () => set(i)); r.addEventListener('mouseleave', () => set(null)); });
    });
  }

  function legendRow(i, name, valueText, color, extra = {}) {
    const click = extra.onclick ? ` onclick="${extra.onclick}"` : '';
    return `<div class="hu-legend-row ${extra.onclick ? '' : 'is-static'}" data-legend-idx="${i}"${click} title="${esc(name)}"><span class="dot" style="background:${color}"></span><span class="lname">${esc(name)}</span><span class="lval">${esc(valueText)}</span></div>`;
  }

  function card(title, body, opts = {}) {
    const help = opts.help ? `<span class="hu-help" title="${esc(opts.help)}">?</span>` : '';
    const extra = opts.extra ? `<div class="hu-card-extra">${opts.extra}</div>` : '';
    return `<section class="hu-card ${opts.cls || ''}"><div class="hu-card-head"><div class="hu-card-title">${title}${help}</div>${extra}</div>${body}</section>`;
  }

  function seg(id, options, active, fn) {
    return `<div class="hu-seg" data-seg="${id}">${options.map((o) => `<button type="button" class="${o.value === active ? 'is-active' : ''}" onclick="${fn}('${esc(o.value)}')">${esc(o.label)}</button>`).join('')}</div>`;
  }

  function giChips(page, options, active) {
    return `<div class="hu-seg">${options.map((o) => `<button type="button" class="${o.value === active ? 'is-active' : ''}" onclick="huSetStatus('${page}','${esc(o.value)}')">${esc(o.label)} ${o.count == null ? '' : `<span style="margin-left:3px">${o.count}</span>`}</button>`).join('')}</div>`;
  }

  function th(page, key, label, st, sortable = true) {
    const active = st.sort && st.sort.key === key;
    const arrow = active ? ` <span style="font-size:9px;color:#0052d9">${st.sort.dir === 'desc' ? '▼' : '▲'}</span>` : '';
    return `<th${sortable ? ` style="cursor:pointer;user-select:none" onclick="huSort('${page}','${key}')"` : ''}>${label}${arrow}</th>`;
  }

  function statusDot(state) {
    const pair = HU_LABEL.wlState[state] || [state || '未知', 'neutral'];
    return `<span class="hu-status ${pair[1]}"><span class="ic">${pair[1] === 'ok' ? '✓' : pair[1] === 'bad' ? '!' : '·'}</span>${esc(pair[0])}</span>`;
  }

  function pager(total, st, key) {
    const pages = Math.max(1, Math.ceil(total / st.pageSize));
    const cur = Math.min(st.page, pages);
    return `<div class="hu-pager"><span class="total">共 ${total} 条数据</span><div class="ctrl">
      <span class="hu-page-size"><select onchange="huSetSize('${key}',this.value)">${[10, 20, 50, 100].map((n) => `<option value="${n}" ${n === st.pageSize ? 'selected' : ''}>${n} 条/页</option>`).join('')}</select></span>
      <button class="hu-prev" ${cur <= 1 ? 'disabled' : ''} onclick="huSetPage('${key}',${cur - 1})">‹</button>
      <span class="hu-page-num">${cur}</span>
      <button class="hu-next" ${cur >= pages ? 'disabled' : ''} onclick="huSetPage('${key}',${cur + 1})">›</button>
    </div></div>`;
  }

  const huAllStates = () => ['overview', 'nodes', 'acc', 'wl', 'nodeDetail', 'accDetail', 'wlDetail', 'cDetail'];
  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('.hu-pop-wrap')) return;
    let changed = false;
    ['overview', 'nodes', 'acc', 'wl'].forEach((k) => { if (HU[k] && HU[k].pop) { HU[k].pop = null; changed = true; } });
    if (changed && String(S.route).startsWith('monitor/')) {
      huRerender();
    }
  });

  function rangeMs(st) {
    const now = Date.now();
    if (st.range === 'custom') {
      const s = st.customStart ? new Date(st.customStart).getTime() : NaN;
      const e = st.customEnd ? new Date(st.customEnd).getTime() : NaN;
      if (Number.isFinite(s) && Number.isFinite(e) && e > s && s < now) return [s, Math.min(e, now)];
      return [now - 3600e3, now];
    }
    return [now - (HU_LABEL.timeRange[st.range] || 3600e3), now];
  }

  function timeBar(key, st) {
    const preset = Object.keys(HU_LABEL.ranges).map((r) => `<button type="button" class="${st.range === r ? 'is-active' : ''}" onclick="huSetRange('${key}','${r}')">${HU_LABEL.ranges[r]}</button>`).join('');
    const custom = st.range === 'custom'
      ? `<span class="hu-custom-range"><input type="datetime-local" value="${esc(st.customStart)}" onchange="HU['${key}'].customStart=this.value"><span>至</span><input type="datetime-local" value="${esc(st.customEnd)}" onchange="HU['${key}'].customEnd=this.value"><button class="hu-btn" onclick="huReload('${key}')">确定</button></span>`
      : '';
    return `<div class="hu-timebar"><span class="cap">时间范围</span><div class="hu-seg">${preset}<button type="button" class="${st.range === 'custom' ? 'is-active' : ''}" onclick="huSetRange('${key}','custom')">自定义</button></div>${custom}<span class="spacer"></span><button class="hu-icon-btn" title="刷新趋势" onclick="huRefreshTrends('${key}')">${ICON.refresh}</button></div>`;
  }

  async function fetchTrends(scope, metrics, startMs, endMs, extra = {}) {
    const out = {};
    await Promise.all(metrics.map(async (m) => {
      try {
        const r = await huGet('telemetry/trends', Object.assign({ scope, metric: m, start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() }, extra));
        const s = (r.series || []).find((x) => x.metric === m) || (r.series || [])[0] || {};
        out[m] = (s.points || []).map((p) => {
          const raw = p.value !== undefined && p.value !== null ? p.value : (p.v !== undefined ? p.v : p.y);
          const num = raw === null || raw === undefined || raw === '' ? NaN : Number(raw);
          return { at: p.at, v: Number.isFinite(num) ? num : null };
        });
      } catch (e) { out[m] = []; }
    }));
    return out;
  }

  function trendSvg(lines) {
    const W = 600, H = 220, pl = 34, pr = 12, pt = 12, pb = 22;
    const pts = lines.flatMap((s) => s.points.filter((p) => p.v != null).map((p) => ({ t: new Date(p.at).getTime(), v: p.v })));
    if (!pts.length) return '';
    const xs = pts.map((p) => p.t);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const maxY = Math.max(100, ...pts.map((p) => p.v));
    const sx = (t) => pl + ((t - minX) / ((maxX - minX) || 1)) * (W - pl - pr);
    const sy = (v) => pt + (1 - v / maxY) * (H - pt - pb);
    let grid = '';
    for (let i = 0; i <= 4; i++) {
      const y = pt + ((H - pt - pb) * i) / 4;
      grid += `<line x1="${pl}" y1="${y}" x2="${W - pr}" y2="${y}" stroke="#eef2f6"/><text x="${pl - 6}" y="${y + 3}" font-size="9" fill="#9aa6b2" text-anchor="end">${Math.round(maxY * (1 - i / 4))}</text>`;
    }
    const paths = lines.map((s) => {
      const arr = s.points.filter((p) => p.v != null);
      if (!arr.length) return '';
      return `<polyline fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" points="${arr.map((p) => `${sx(new Date(p.at).getTime()).toFixed(1)},${sy(p.v).toFixed(1)}`).join(' ')}"/>`;
    }).join('');
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${grid}${paths}</svg>`;
  }

  function trendCard(title, lines, emptyText) {
    const has = lines.some((s) => s.points.some((p) => p.v != null));
    const legend = lines.map((s) => `<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join('');
    return `<section class="hu-card"><div class="hu-card-head"><div class="hu-card-title">${esc(title)}</div><div class="hu-card-extra"><div class="hu-trend-legend" style="position:static">${legend}</div></div></div><div class="hu-trend-body">${has ? trendSvg(lines) : `<div class="hu-trend-empty">${esc(emptyText || '暂无指标数据')}</div>`}</div></section>`;
  }

  /* 设备合并（库存物理卡 + 注册设备） */
  function mergeCards(inv, regs) {
    const regList = (regs && regs.list) || [];
    const nodeUid = new Map(((inv && inv.nodes) || []).map((n) => [n.name, n.uid]));
    const regBy = new Map();
    regList.forEach((r) => { regBy.set(`${r.nodeName}|${r.uuid}`, r); });
    return ((inv && inv.devices) || []).map((d) => {
      const id = d.deviceId;
      let reg = regBy.get(`${d.node}|${id}`);
      if (!reg && id.startsWith('HCU-')) reg = regBy.get(`${d.node}|${id.replace(/^HCU-/, '')}`);
      if (!reg) reg = regList.find((r) => r.nodeName === d.node && (r.uuid === id || id.endsWith(r.uuid)));
      const card = {
        key: `${d.node}|${id}`,
        displayId: id,
        detailKey: reg ? reg.uuid : id,
        nodeName: d.node,
        nodeUid: nodeUid.get(d.node) || (reg && reg.nodeUid) || '',
        vendor: d.provider,
        model: d.model,
        health: d.healthy,
        type: d.model,
        utilizationRatio: d.utilizationRatio,
        memoryUsageRatio: d.memoryUsageRatio,
        temperatureCelsius: d.temperatureCelsius,
        powerWatts: d.powerWatts,
        coreUsed: reg ? reg.coreUsed : null,
        coreTotal: reg ? reg.coreTotal : null,
        memoryUsed: reg ? reg.memoryUsed : null,
        memoryTotal: reg ? reg.memoryTotal : null,
        coreUsedKnown: reg ? reg.coreUsedKnown !== false : false,
        vgpuUsed: reg ? reg.vgpuUsed : null,
        vgpuTotal: reg ? reg.vgpuTotal : null,
        mode: reg ? reg.mode || '' : '',
        unconfigured: reg ? !!reg.unconfigured : false,
      };
      return card;
    });
  }

  function corePct(c) {
    if (c.unconfigured || c.coreUsedKnown === false || c.coreUsed == null || !c.coreTotal) return null;
    return Math.max(0, (Number(c.coreUsed) / Number(c.coreTotal)) * 100);
  }
  function memPct(c) {
    if (c.unconfigured || c.memoryUsed == null || !c.memoryTotal) return null;
    return Math.max(0, (Number(c.memoryUsed) / Number(c.memoryTotal)) * 100);
  }
  const healthLabel = (h) => (h === true ? '正常' : h === false ? '异常' : '未知');
  const healthClass = (h) => (h === true ? 'ok' : h === false ? 'bad' : 'neutral');

  function vendorMark(vendor) {
    const g = vendorGroup(vendor);
    const bg = { NVIDIA: '#5c9a2f', Ascend: '#c2452d', Hygon: '#a34355', MLU: '#3b73b9', Metax: '#7a5bb5' }[g] || '#64748b';
    const label = { NVIDIA: 'N', Ascend: 'A', Hygon: 'H', MLU: 'M', Metax: 'X' }[g] || String(vendor || '?').slice(0, 1);
    return `<span class="hu-vendor-mark"><span style="background:${bg}">${label}</span></span>`;
  }

  function circlePct(pct) {
    if (pct == null || !Number.isFinite(pct)) return '<span class="hu-muted">--</span>';
    const p = Math.max(0, Math.min(100, pct));
    const r = 9, c = 2 * Math.PI * r;
    const col = p >= 85 ? '#d94b4b' : p >= 60 ? '#e6a23c' : '#00a870';
    return `<span class="hu-progress-cell"><svg class="hu-circle" viewBox="0 0 24 24"><circle cx="12" cy="12" r="${r}" stroke="#e5e7eb"/><circle cx="12" cy="12" r="${r}" stroke="${col}" stroke-linecap="round" stroke-dasharray="${((c * p) / 100).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 12 12)"/></svg><span>${trim2(p)}%</span></span>`;
  }

  function sortRows(rows, sort, getters) {
    if (!sort || !sort.key || !getters[sort.key]) return rows;
    const g = getters[sort.key];
    const d = sort.dir === 'desc' ? -1 : 1;
    return rows.slice().sort((a, b) => String(g(a) ?? '').localeCompare(String(g(b) ?? ''), 'zh-CN') * d);
  }

  /* ----------------------------- 交互全局函数 ----------------------------- */
  window.huSetPage = async (key, p) => { HU[key].page = Math.max(1, Number(p) || 1); await huRerender(); };
  window.huSetSize = async (key, n) => { HU[key].pageSize = Number(n) || 10; HU[key].page = 1; await huRerender(); };
  window.huSetStatus = async (page, val) => { HU[page].status = val; HU[page].page = 1; HU[page].pop = null; await huRerender(); };
  window.huSetKw = async (page, val) => {
    HU[page].keyword = val; HU[page].page = 1;
    await huRerender();
    const el = document.getElementById('hu-' + page + '-kw');
    if (el) { el.focus(); try { el.setSelectionRange(val.length, val.length); } catch (e) { /* noop */ } }
  };
  window.huSort = async (page, key) => {
    const st = HU[page];
    if (!st.sort || st.sort.key !== key) st.sort = { key, dir: 'asc' };
    else st.sort.dir = st.sort.dir === 'asc' ? 'desc' : 'asc';
    await huRerender();
  };
  window.huPop = async (page, which) => {
    const st = HU[page];
    st.pop = st.pop === which ? null : which;
    await huRerender();
  };
  window.huToggleCol = async (page, key) => {
    const st = HU[page];
    const i = st.hidden.indexOf(key);
    if (i >= 0) st.hidden.splice(i, 1); else st.hidden.push(key);
    await huRerender();
  };
  window.huReload = async (key) => {
    const st = HU[key];
    if (st) {
      if ('data' in st) st.data = null;
      if ('trend' in st) st.trend = null;
      if ('containers' in st) st.containers = null;
      if ('datas' in st) st.datas = {};
    }
    if (key === 'nodes') HU.nodes.data = null;
    await huRerender();
    if (key !== 'overview' && key !== 'nodes' && key !== 'acc' && key !== 'wl') toast('已刷新');
  };
  window.huRefreshTrends = window.huReload;
  window.huSetRange = async (key, r) => { HU[key].range = r; HU[key].trend = null; await huRerender(); };

  /* =============================== 集群概览 =============================== */
  async function pageMonOverview(force) {
    const st = HU.overview;
    if (!st.data || force) {
      const [inv, wl, dc] = await Promise.all([
        huGet('overview/inventory'),
        huGet('workloads', { page: 1, page_size: 1 }).catch(() => ({})),
        huGet('device-config').catch(() => null),
      ]);
      st.data = { inv: inv || {}, wl: wl || {}, dc };
    }
    const { inv, wl, dc } = st.data;
    const nodes = inv.nodes || [];
    const devices = inv.devices || [];
    const sched = nodes.filter((n) => n.ready && n.schedulable).length;
    const health = { healthy: 0, unhealthy: 0, unknown: 0 };
    devices.forEach((d) => { if (d.healthy === true) health.healthy++; else if (d.healthy === false) health.unhealthy++; else health.unknown++; });
    const byModel = {};
    devices.forEach((d) => {
      const name = (d.model || '').trim() || '未知型号';
      if (!byModel[name]) byModel[name] = { name, vendor: d.provider, value: 0 };
      byModel[name].value++;
    });
    const modelRows = Object.values(byModel).sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
    const totalDev = devices.length;
    const colors = donutColors(modelRows.map((m) => ({ name: m.name, vendor: m.vendor })));
    modelRows.forEach((m) => { m.color = colors.get(m.name) || '#94a3b8'; });

    const wlTotal = Number(wl.total || 0);
    const sc = wl.statusCounts || {};
    const wlSuccess = Number(sc.success || 0);
    const wlAbnormal = Number(sc.abnormal || 0);
    const wlOther = Math.max(0, wlTotal - wlSuccess - wlAbnormal);

    const summary = inv.summary || {};
    const pct = (v) => (typeof v === 'number' && v >= 0 ? v * 100 : null);
    const gauges = [
      { title: '算力分配率', help: '已分配算力份额 ÷ 可分配算力份额。只统计两项数据都可用的卡。', pct: pct(summary.computeAllocatedRatio != null && summary.computeCapacityRatio ? summary.computeAllocatedRatio / summary.computeCapacityRatio : null), unit: '%' },
      { title: '显存分配率', help: '已分配显存 ÷ 可调度显存（含超配容量）。只统计两项数据都可用的卡。', pct: summary.memoryAllocatedBytes != null && summary.memoryCapacityBytes ? (summary.memoryAllocatedBytes / summary.memoryCapacityBytes) * 100 : null, unit: '%' },
      { title: '算力利用率', help: '当前物理卡算力利用率的平均值。只统计有读数的卡。', pct: pct(summary.utilizationRatio), unit: '%' },
      { title: '显存占用率', help: '已用物理显存 ÷ 物理显存总量。只统计两项数据都可用的卡。', pct: summary.memoryUsedBytes != null && summary.memoryPhysicalBytes ? (summary.memoryUsedBytes / summary.memoryPhysicalBytes) * 100 : null, unit: '%' },
    ];
    const gaugeHtml = gauges.map((g) => {
      const ok = g.pct != null && Number.isFinite(g.pct);
      return `<div class="hu-gauge"><div class="hu-gauge-title">${esc(g.title)}<span class="hu-help" title="${esc(g.help)}">?</span></div>
        <div class="hu-gauge-main">${ok ? `<span class="hu-gauge-num">${g.pct.toFixed(1)}</span><span class="hu-gauge-aside">${g.unit}</span>` : '<span class="hu-gauge-num is-empty">—</span><span class="hu-gauge-aside">暂无指标数据</span>'}</div>
        <div class="hu-gauge-progress"><i style="width:${ok ? Math.max(0, Math.min(100, g.pct)).toFixed(1) : 0}%"></i></div></div>`;
    }).join('');

    const tab = st.invTab;
    let resPanel = '';
    if (tab === 'nodes') {
      resPanel = `<div class="hu-res-panel"><div class="hu-res-panel-head"><h3>节点状态 <span class="hu-help" title="这些节点可能未处于就绪状态、已暂停调度（cordon），或状态信息不可用。进入节点列表可查看具体原因。">?</span></h3><span class="hu-link" onclick="huOpenNodes('')">全部 ${ICON.more}</span></div>
        <div class="hu-status-grid cols2">
          <div class="hu-status-box success" onclick="huOpenNodes('schedulable')"><span class="sl">可调度</span><span class="sc">${sched}</span></div>
          <div class="hu-status-box" onclick="huOpenNodes('temporarilyUnschedulable')"><span class="sl">暂不可调度</span><span class="sc">${Math.max(0, nodes.length - sched)}</span></div>
        </div></div>`;
    } else if (tab === 'gpus') {
      const items = [
        `<div class="hu-status-box success" onclick="huOpenAcc('healthy')"><span class="sl">正常</span><span class="sc">${health.healthy}</span></div>`,
        `<div class="hu-status-box ${health.unhealthy > 0 ? 'danger' : ''}" onclick="huOpenAcc('unhealthy')"><span class="sl">异常</span><span class="sc">${health.unhealthy}</span></div>`,
      ];
      if (health.unknown > 0) items.push(`<div class="hu-status-box" onclick="huOpenAcc('unknown')"><span class="sl">健康未知</span><span class="sc">${health.unknown}</span></div>`);
      resPanel = `<div class="hu-res-panel"><div class="hu-res-panel-head"><h3>GPU 状态 <span class="hu-help" title="按物理卡统计最近上报的健康状态。">?</span></h3><span class="hu-link" onclick="huOpenAcc('')">全部 ${ICON.more}</span></div>
        <div class="hu-status-grid cols${items.length}">${items.join('')}</div></div>`;
    } else {
      resPanel = `<div class="hu-res-panel"><div class="hu-res-panel-head"><h3>工作负载状态 <span class="hu-help" title="按工作负载分组统计。其他包括待调度、等待中/部分就绪和已结束的工作负载。">?</span></h3><span class="hu-link" onclick="huOpenWl('')">全部 ${ICON.more}</span></div>
        <div class="hu-status-grid cols3">
          <div class="hu-status-box success" onclick="huOpenWl('success')"><span class="sl">运行中</span><span class="sc">${wlSuccess}</span></div>
          <div class="hu-status-box ${wlAbnormal > 0 ? 'danger' : ''}" onclick="huOpenWl('abnormal')"><span class="sl">异常</span><span class="sc">${wlAbnormal}</span></div>
          <div class="hu-status-box" onclick="huOpenWl('')"><span class="sl">其他</span><span class="sc">${wlOther}</span></div>
        </div></div>`;
    }

    /* 趋势数据 */
    if (!st.trend) {
      const [sMs, eMs] = rangeMs(st);
      const m = await fetchTrends('cluster', ['compute_allocation_percent', 'compute_utilization_percent', 'memory_allocation_percent', 'memory_utilization_percent'], sMs, eMs);
      st.trend = m;
    }
    const t = st.trend;
    const computeCard = trendCard('GPU 算力趋势', [
      { name: '分配率', color: '#5b8ff9', points: t.compute_allocation_percent || [] },
      { name: '利用率', color: '#42c090', points: t.compute_utilization_percent || [] },
    ]);
    const memCard = trendCard('GPU 显存趋势', [
      { name: '分配率', color: '#5b8ff9', points: t.memory_allocation_percent || [] },
      { name: '占用率', color: '#42c090', points: t.memory_utilization_percent || [] },
    ]);

    /* GPU 使用分布 */
    const usageGroups = {};
    devices.forEach((d) => {
      const key = (d.model || '').trim() || '未知型号';
      if (!usageGroups[key]) usageGroups[key] = { model: key, vendor: d.provider, count: 0, util: [], memUtil: [] };
      usageGroups[key].count++;
      if (typeof d.utilizationRatio === 'number') usageGroups[key].util.push(d.utilizationRatio * 100);
      if (typeof d.memoryUsageRatio === 'number') usageGroups[key].memUtil.push(d.memoryUsageRatio * 100);
    });
    const usageRows = Object.values(usageGroups).sort((a, b) => b.count - a.count || a.model.localeCompare(b.model));
    const usageCell = (arr) => (arr.length ? `<b>${(arr.reduce((s, v) => s + v, 0) / arr.length).toFixed(1)}%</b>` : '无数据');
    const usageHtml = usageRows.length ? `<div class="hu-usage-head"><span>GPU 型号</span><div><span>算力利用率</span><div class="axis"><span>0</span><span>50</span><span>100%</span></div></div><div><span>显存占用率</span><div class="axis"><span>0</span><span>50</span><span>100%</span></div></div></div>
      ${usageRows.map((g) => `<div class="hu-usage-row"><div class="hu-usage-model"><b><span class="dot" style="width:8px;height:8px;border-radius:2px;display:inline-block;background:${(colors.get(g.model) || '#94a3b8')}"></span>${esc(g.model)}</b><span>${g.count} 张卡</span></div><div class="hu-usage-cell">${usageCell(g.util)}</div><div class="hu-usage-cell">${usageCell(g.memUtil)}</div></div>`).join('')}`
      : '<div class="hu-empty">暂无 GPU 设备</div>';

    const alert = dc && dc.state && dc.state !== 'disabled'
      ? `<div class="hu-card" style="border-color:#f5d9a8;background:#fffaf0;padding:12px 16px;font-size:12.5px;color:#8a5a12">HAMi 设备配置：${esc(dc.state)}${dc.reason ? ' · ' + esc(dc.reason) : ''}（昇腾模板切分算力占比可能显示为 --）</div>`
      : '';
    const titleState = nodes.some((n) => n.ready === false) || health.unhealthy > 0
      ? `<span class="hu-warn">${ICON.filter} ${Math.max(nodes.filter((n) => n.ready === false).length, health.unhealthy)} 个节点有异常</span>`
      : '<span class="hu-ok" title="未发现节点与设备异常">●</span>';

    $('view').innerHTML = `<div class="hu-page">
      <div class="hu-title">集群概览 ${titleState}</div>
      ${alert}
      ${card('GPU 资源', `<div class="hu-gauges">${gaugeHtml}</div>`, { extra: `<span class="hu-link" onclick="go('monitor/accelerators')">全部 ${ICON.more}</span>` })}
      <div class="hu-ov-row">
        ${card('资源概览', `
          <div class="hu-res-tabs">
            <button class="hu-res-tab ${tab === 'nodes' ? 'is-active' : ''}" onclick="huSetInvTab('nodes')"><span class="c">${nodes.length}</span><span class="l">节点数量</span></button>
            <button class="hu-res-tab ${tab === 'gpus' ? 'is-active' : ''}" onclick="huSetInvTab('gpus')"><span class="c">${totalDev}</span><span class="l">GPU 数量</span></button>
            <button class="hu-res-tab ${tab === 'workloads' ? 'is-active' : ''}" onclick="huSetInvTab('workloads')"><span class="c">${wlTotal}</span><span class="l">工作负载数量</span></button>
          </div>
          ${resPanel}`, { extra: `<button class="hu-rot ${st.autoRotate ? 'is-on' : ''}" onclick="huToggleRotate()"><span>自动轮播</span><span class="hu-rot-track"><i></i></span></button>` })}
        ${card('GPU 型号分布', `<div class="hu-donut-row" data-donut>
          ${donut(modelRows, { size: 132, stroke: 16, main: fmtNum(totalDev), sub: `${modelRows.length} 种型号` })}
          <div class="hu-legend">${modelRows.map((m, i) => legendRow(i, m.name, `${fmtNum(m.value)} (${totalDev ? Math.round((m.value * 100) / totalDev) : 0}%)`, m.color, { onclick: `huPickModel('${esc(m.name).replace(/'/g, '')}')` })).join('') || '<div class="hu-empty">暂无数据</div>'}</div>
        </div>`, { extra: `<span class="hu-link" onclick="go('monitor/accelerators')">全部 ${ICON.more}</span>` })}
      </div>
      ${timeBar('overview', st)}
      <div class="hu-trend-grid">${computeCard}${memCard}</div>
      ${card('GPU 使用分布', usageHtml, { help: '按型号展示物理卡最近一次上报的算力利用率与显存占用率均值；无 exporter 的模拟卡使用基线遥测。' })}
    </div>`;
    bindDonuts();
  }

  window.huToggleRotate = async () => { HU.overview.autoRotate = !HU.overview.autoRotate; await huRerender(); };
  window.huSetInvTab = async (t) => { HU.overview.invTab = t; await huRerender(); };
  window.huPickModel = async (name) => { HU.acc.type = name; HU.acc.status = ''; HU.acc.keyword = ''; HU.acc.page = 1; HU.acc.pop = null; go('monitor/accelerators'); };
  window.huOpenNodes = (status) => { HU.nodes.status = status || ''; HU.nodes.type = ''; HU.nodes.keyword = ''; HU.nodes.page = 1; go('monitor/nodes'); };
  window.huOpenAcc = (status) => { HU.acc.status = status || ''; HU.acc.type = ''; HU.acc.node = ''; HU.acc.keyword = ''; HU.acc.page = 1; go('monitor/accelerators'); };
  window.huOpenWl = (status) => { HU.wl.status = status || ''; HU.wl.keyword = ''; HU.wl.namespace = ''; HU.wl.node = ''; HU.wl.page = 1; go('monitor/workloads'); };

  /* =============================== 节点管理 =============================== */
  const NODE_COLS = [
    { key: 'name', label: '节点名称' }, { key: 'status', label: '状态' }, { key: 'ip', label: '节点 IP' },
    { key: 'core', label: '算力分配' }, { key: 'mem', label: '显存分配' },
  ];

  async function pageMonNodes(force) {
    const st = HU.nodes;
    if (!st.data || force) {
      const r = await huGet('nodes');
      if (!r || r.inventoryCoverage?.entity !== 'node') throw new Error('节点库存覆盖信息缺失');
      st.data = { nodes: r.list || [] };
    }
    const all = st.data.nodes;
    /* 厂商分布 */
    const vend = {};
    all.forEach((n) => { [...new Set((n.providers || []).map((p) => String(p || '').trim()).filter(Boolean))].forEach((p) => { vend[p] = (vend[p] || 0) + 1; }); });
    const vendRows = Object.entries(vend).map(([name, value]) => ({ name, vendor: name, value })).sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
    const vColors = donutColors(vendRows);
    vendRows.forEach((r) => { r.color = vColors.get(r.name) || '#94a3b8'; });
    const vendTotal = vendRows.reduce((s, r) => s + r.value, 0);
    const donutCard = `<section class="hu-card hu-preview-card"><div class="hu-card-head"><div class="hu-card-title">节点 GPU 厂商分布</div></div><div class="hu-card-body">${vendRows.length ? `<div class="hu-donut-row" data-donut>${donut(vendRows, { size: 120, stroke: 15, main: fmtNum(all.length), sub: `${vendRows.length} 家厂商` })}<div class="hu-legend">${vendRows.map((r, i) => legendRow(i, r.name, `${fmtNum(r.value)} (${vendTotal ? Math.round((r.value * 100) / vendTotal) : 0}%)`, r.color)).join('')}</div></div>` : '<div class="hu-empty">暂无数据</div>'}</div></section>`;

    const rankCard = (key, title, titleSuffix) => {
      const metric = st.top ? st.top[key] : 'alloc';
      const field = key === 'compute'
        ? (metric === 'alloc' ? 'coreAllocationPercent' : 'computeUtilizationPercent')
        : (metric === 'alloc' ? 'memoryAllocationPercent' : 'memoryUsagePercent');
      const rows = all.filter((n) => typeof n[field] === 'number' && Number.isFinite(n[field]) && n[field] >= 0)
        .sort((a, b) => b[field] - a[field] || String(a.name).localeCompare(String(b.name))).slice(0, 5);
      const metricTabs = `<div class="hu-seg"><button class="${metric === 'alloc' ? 'is-active' : ''}" onclick="huNodeRankMetric('${key}','alloc')">分配率</button><button class="${metric === 'usage' ? 'is-active' : ''}" onclick="huNodeRankMetric('${key}','usage')">${key === 'compute' ? '利用率' : '占用率'}</button></div>`;
      return card(title, rows.length ? `<div class="hu-top-list">${rows.map((n, i) => `<div class="hu-top-item" onclick="go('monitor/nodes/${encodeURIComponent(n.uid || n.name)}')"><div class="hu-top-rank">${i + 1}</div><div class="hu-top-body"><div class="hu-top-line"><span class="hu-top-name"><b>${esc(n.name)}</b></span><span class="hu-top-val">${trim2(n[field])}%</span></div><div class="hu-top-bar"><i style="width:${Math.max(0, Math.min(100, n[field])).toFixed(1)}%"></i></div></div></div>`).join('')}</div>` : '<div class="hu-empty">暂无数据</div>', { cls: 'hu-preview-card', extra: metricTabs });
    };

    const kw = (st.keyword || '').trim().toLowerCase();
    const kwParts = kw.split(/\s+/).filter(Boolean);
    const matchKw = (n) => kwParts.every((k) => [n.name, n.ip, n.uid, ...(n.type || [])].some((v) => String(v || '').toLowerCase().includes(k)));
    const hasType = (n, type) => !type || (n.type || []).includes(type);
    const eligible = (n) => !!(n.isReady && n.isSchedulable);
    const kwFiltered = all.filter(matchKw);
    const typeFiltered = kwFiltered.filter((n) => hasType(n, st.type));
    const countStatus = (s) => (s === '' ? typeFiltered.length : typeFiltered.filter((n) => (s === 'schedulable' ? eligible(n) : !eligible(n))).length);
    const visible = typeFiltered.filter((n) => (st.status === '' ? true : st.status === 'schedulable' ? eligible(n) : !eligible(n)));
    const sorted = sortRows(visible, st.sort, { name: (n) => n.name, ip: (n) => n.ip, status: (n) => (eligible(n) ? '0' : '1') });
    const total = sorted.length;
    const start = (st.page - 1) * st.pageSize;
    const pageRows = sorted.slice(start, start + st.pageSize);
    const typeOptions = [...new Set(all.flatMap((n) => n.type || []).filter(Boolean))].sort();

    const activeTags = st.type ? `<div class="hu-facets"><span class="hu-facet-tag"><b>GPU 型号：</b>${esc(st.type)}<button onclick="huNodesClearType()">×</button></span></div>` : '';

    const tableHtml = () => {
      const show = (k) => !st.hidden.includes(k);
      const heads = [
        show('name') ? th('nodes', 'name', '节点名称', st) : '',
        show('status') ? th('nodes', 'status', '状态', st) : '',
        show('ip') ? th('nodes', 'ip', '节点 IP', st) : '',
        show('core') ? `<th>算力分配</th>` : '',
        show('mem') ? `<th>显存分配</th>` : '',
      ].join('');
      const rowsHtml = pageRows.map((n) => {
        const ok = eligible(n);
        const to = `monitor/nodes/${encodeURIComponent(n.uid || n.name)}`;
        return `<tr class="is-click" onclick="go('${to}')">
          ${show('name') ? `<td><div class="hu-name-cell"><span class="hu-icon-card v-node">${ICON.node}</span><span class="hu-name-text"><span class="hu-name-link" onclick="event.stopPropagation();go('${to}')">${esc(n.name)}</span></span></div></td>` : ''}
          ${show('status') ? `<td><span class="hu-status ${ok ? 'ok' : 'neutral'}"><span class="ic">${ok ? '✓' : '!'}</span>${ok ? '可调度' : '暂不可调度'}</span></td>` : ''}
          ${show('ip') ? `<td>${esc(n.ip || '--')}</td>` : ''}
          ${show('core') ? `<td>${circlePct(typeof n.coreAllocationPercent === 'number' ? n.coreAllocationPercent : null)}</td>` : ''}
          ${show('mem') ? `<td>${circlePct(typeof n.memoryAllocationPercent === 'number' ? n.memoryAllocationPercent : null)}</td>` : ''}
        </tr>`;
      }).join('') || `<tr><td colspan="${NODE_COLS.length - st.hidden.length}"><div class="hu-empty">${kw || st.type || st.status ? '没有符合筛选条件的节点' : '暂无数据'}</div></td></tr>`;
      const filterPop = st.pop === 'filter' ? `<div class="hu-pop-wrap"><div class="hu-pop" onclick="event.stopPropagation()"><h4>GPU 型号</h4>
        <label onclick="huNodesPickType('')"><span>全部 GPU 型号</span><span class="n">${kwFiltered.filter((n) => hasType(n, '') && (st.status === '' ? true : st.status === 'schedulable' ? eligible(n) : !eligible(n))).length}</span></label>
        ${typeOptions.map((t) => `<label onclick="huNodesPickType('${esc(t)}')"><span>${esc(t)}</span><span class="n">${kwFiltered.filter((n) => hasType(n, t) && (st.status === '' ? true : st.status === 'schedulable' ? eligible(n) : !eligible(n))).length}</span></label>`).join('')}
        </div></div>` : '';
      const colPop = st.pop === 'cols' ? `<div class="hu-pop right" onclick="event.stopPropagation()">${NODE_COLS.map((c) => `<label><span>${c.label}</span><input type="checkbox" ${st.hidden.includes(c.key) ? '' : 'checked'} onchange="huToggleCol('nodes','${c.key}')"></label>`).join('')}</div>` : '';
      return `<div class="hu-toolbar">
        <div class="hu-filters">
          ${giChips('nodes', [{ value: '', label: '全部', count: countStatus('') }, { value: 'schedulable', label: '可调度', count: countStatus('schedulable') }, { value: 'temporarilyUnschedulable', label: '暂不可调度', count: countStatus('temporarilyUnschedulable') }], st.status)}
          <div class="hu-search"><span class="si">${ICON.search}</span><input id="hu-nodes-kw" value="${esc(st.keyword)}" placeholder="搜索名称、IP 或型号" oninput="huSetKw('nodes',this.value)"></div>
          <div class="hu-pop-wrap"><button class="hu-btn ${st.pop === 'filter' ? 'is-active' : ''}" onclick="event.stopPropagation();huPop('nodes','filter')">${ICON.filter} 筛选</button>${filterPop}</div>
        </div>
        <div class="hu-tools">
          <div class="hu-pop-wrap"><button class="hu-icon-btn" title="列设置" onclick="event.stopPropagation();huPop('nodes','cols')">${ICON.eye}</button>${colPop}</div>
          <button class="hu-icon-btn" title="刷新" onclick="huReload('nodes')">${ICON.refresh}</button>
        </div>
      </div>${activeTags}
      <div class="hu-table-wrap"><table class="hu-table"><thead><tr>${heads}</tr></thead><tbody>${rowsHtml}</tbody></table></div>
      ${pager(total, st, 'nodes')}`;
    };

    $('view').innerHTML = `<div class="hu-page"><div class="hu-title">节点管理</div>
      <div class="hu-admin">
        <div class="hu-top-grid">${donutCard}${rankCard('compute', '节点算力 Top5')}${rankCard('memory', '节点显存 Top5')}</div>
        <div class="hu-panel">${tableHtml()}</div>
      </div></div>`;
    bindDonuts();
  }

  window.huNodeRankMetric = async (k, v) => { HU.nodes.top = Object.assign({}, HU.nodes.top, { [k]: v }); await huRerender(); };
  window.huNodesPickType = async (t) => { HU.nodes.type = t || ''; HU.nodes.pop = null; HU.nodes.page = 1; await huRerender(); };
  window.huNodesClearType = async () => { HU.nodes.type = ''; HU.nodes.page = 1; await huRerender(); };

  /* =============================== 算力管理 =============================== */
  const ACC_COLS = [
    { key: 'uuid', label: 'GPU UUID' }, { key: 'health', label: '状态' }, { key: 'temp', label: '温度' },
    { key: 'mode', label: '切分方式' }, { key: 'node', label: '所属节点' },
    { key: 'coreRem', label: '算力余/总量' }, { key: 'coreAlloc', label: '算力分配' },
    { key: 'memRem', label: '显存余/总量' }, { key: 'memAlloc', label: '显存分配' },
  ];

  async function pageMonAccelerators(force) {
    const st = HU.acc;
    if (!st.data || force) {
      const [inv, regs] = await Promise.all([huGet('overview/inventory'), huGet('devices').catch(() => null)]);
      st.data = { inv: inv || {}, cards: mergeCards(inv, regs || { list: [] }) };
    }
    const { cards } = st.data;
    const totalDev = cards.length;
    /* 型号分布 */
    const byModel = {};
    cards.forEach((c) => {
      const name = (c.model || '').trim() || '未知型号';
      if (!byModel[name]) byModel[name] = { name, vendor: c.vendor, value: 0 };
      byModel[name].value++;
    });
    const modelRows = Object.values(byModel).sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
    const mColors = donutColors(modelRows.map((m) => ({ name: m.name, vendor: m.vendor })));
    modelRows.forEach((m) => { m.color = mColors.get(m.name) || '#94a3b8'; });
    const donutCard = `<section class="hu-card hu-preview-card"><div class="hu-card-head"><div class="hu-card-title">GPU 型号分布</div></div><div class="hu-card-body">${modelRows.length ? `<div class="hu-donut-row" data-donut>${donut(modelRows, { size: 120, stroke: 15, main: fmtNum(totalDev), sub: `${modelRows.length} 种型号` })}<div class="hu-legend">${modelRows.map((m, i) => legendRow(i, m.name, `${fmtNum(m.value)} (${totalDev ? Math.round((m.value * 100) / totalDev) : 0}%)`, m.color, { onclick: `huAccPickType('${esc(m.name).replace(/'/g, '')}')` })).join('')}</div></div>` : '<div class="hu-empty">暂无数据</div>'}</div></section>`;

    const rankCard = (key, title) => {
      const metric = st.top[key];
      const values = cards.map((c) => {
        let raw;
        if (key === 'compute') raw = metric === 'alloc' ? corePct(c) : (typeof c.utilizationRatio === 'number' ? c.utilizationRatio * 100 : null);
        else raw = metric === 'alloc' ? memPct(c) : (typeof c.memoryUsageRatio === 'number' ? c.memoryUsageRatio * 100 : null);
        return { c, value: raw };
      }).filter((x) => x.value != null && Number.isFinite(x.value))
        .sort((a, b) => b.value - a.value || a.c.key.localeCompare(b.c.key)).slice(0, 5);
      const metricTabs = `<div class="hu-seg"><button class="${metric === 'alloc' ? 'is-active' : ''}" onclick="huAccRankMetric('${key}','alloc')">分配率</button><button class="${metric === 'usage' ? 'is-active' : ''}" onclick="huAccRankMetric('${key}','usage')">${key === 'compute' ? '利用率' : '占用率'}</button></div>`;
      return card(title, values.length ? `<div class="hu-top-list">${values.map((x, i) => `<div class="hu-top-item" onclick="go('monitor/accelerators/${encodeURIComponent(x.c.detailKey)}')"><div class="hu-top-rank">${i + 1}</div><div class="hu-top-body"><div class="hu-top-line"><span class="hu-top-name"><b>${esc(x.c.displayId)}</b></span><span class="hu-top-val">${trim2(x.value)}%</span></div><div class="hu-top-bar"><i style="width:${Math.max(0, Math.min(100, x.value)).toFixed(1)}%"></i></div></div></div>`).join('')}</div>` : '<div class="hu-empty">暂无数据</div>', { cls: 'hu-preview-card', extra: metricTabs });
    };

    const kw = (st.keyword || '').trim().toLowerCase();
    const kwParts = kw.split(/\s+/).filter(Boolean);
    const matchKw = (c) => kwParts.every((k) => [c.displayId, c.model, c.nodeName, c.vendor, c.detailKey].some((v) => String(v || '').toLowerCase().includes(k)));
    const matchHealth = (c, s) => (s === '' ? true : s === 'healthy' ? c.health === true : s === 'unhealthy' ? c.health === false : c.health !== true && c.health !== false);
    const kwFiltered = cards.filter(matchKw);
    const baseFiltered = kwFiltered.filter((c) => (st.type ? c.model === st.type : true) && (st.node ? c.nodeName === st.node : true));
    const countHealth = (s) => baseFiltered.filter((c) => matchHealth(c, s)).length;
    const visible = baseFiltered.filter((c) => matchHealth(c, st.status));
    const sorted = sortRows(visible, st.sort, { uuid: (c) => c.displayId, health: (c) => healthLabel(c.health), node: (c) => c.nodeName, mode: (c) => c.mode || '' });
    const total = sorted.length;
    const pageRows = sorted.slice((st.page - 1) * st.pageSize, (st.page - 1) * st.pageSize + st.pageSize);
    const types = [...new Set(cards.map((c) => c.model).filter(Boolean))].sort();
    const nodes = [...new Set(cards.map((c) => c.nodeName).filter(Boolean))].sort();

    const tags = [];
    if (st.type) tags.push(`<span class="hu-facet-tag"><b>GPU 型号：</b>${esc(st.type)}<button onclick="huAccClear('type')">×</button></span>`);
    if (st.node) tags.push(`<span class="hu-facet-tag"><b>所属节点：</b>${esc(st.node)}<button onclick="huAccClear('node')">×</button></span>`);
    const activeTags = tags.length ? `<div class="hu-facets">${tags.join('')}</div>` : '';

    const filterPop = st.pop === 'filter' ? `<div class="hu-pop" onclick="event.stopPropagation()"><h4>GPU 型号</h4>
      <label onclick="huAccPickType('')"><span>全部 GPU 型号</span><span class="n">${kwFiltered.filter((c) => (st.node ? c.nodeName === st.node : true)).length}</span></label>
      ${types.map((t) => `<label onclick="huAccPickType('${esc(t)}')"><span>${esc(t)}</span><span class="n">${kwFiltered.filter((c) => c.model === t && (st.node ? c.nodeName === st.node : true)).length}</span></label>`).join('')}
      <div class="hu-pop-sep"></div><h4>所属节点</h4>
      <label onclick="huAccPickNode('')"><span>全部节点</span><span class="n">${kwFiltered.filter((c) => (st.type ? c.model === st.type : true)).length}</span></label>
      ${nodes.map((n) => `<label onclick="huAccPickNode('${esc(n)}')"><span>${esc(n)}</span><span class="n">${kwFiltered.filter((c) => c.nodeName === n && (st.type ? c.model === st.type : true)).length}</span></label>`).join('')}
      </div>` : '';
    const colPop = st.pop === 'cols' ? `<div class="hu-pop right" onclick="event.stopPropagation()">${ACC_COLS.map((c) => `<label><span>${c.label}</span><input type="checkbox" ${st.hidden.includes(c.key) ? '' : 'checked'} onchange="huToggleCol('acc','${c.key}')"></label>`).join('')}</div>` : '';

    const show = (k) => !st.hidden.includes(k);
    const heads = [
      show('uuid') ? th('acc', 'uuid', 'GPU UUID', st) : '',
      show('health') ? th('acc', 'health', '状态', st) : '',
      show('temp') ? `<th>温度</th>` : '',
      show('mode') ? th('acc', 'mode', '切分方式', st) : '',
      show('node') ? th('acc', 'node', '所属节点', st) : '',
      show('coreRem') ? `<th>算力余/总量</th>` : '',
      show('coreAlloc') ? `<th>算力分配</th>` : '',
      show('memRem') ? `<th>显存余/总量</th>` : '',
      show('memAlloc') ? `<th>显存分配</th>` : '',
    ].join('');
    const rowsHtml = pageRows.map((c) => {
      const toDev = `monitor/accelerators/${encodeURIComponent(c.detailKey)}`;
      const toNode = c.nodeUid ? `monitor/nodes/${encodeURIComponent(c.nodeUid)}` : '';
      const cp = corePct(c), mp = memPct(c);
      const modeText = HU_LABEL.mode[c.mode] || '';
      const coreRem = (c.unconfigured || c.coreUsedKnown === false || !c.coreTotal) ? '--' : `<div class="hu-dev-stat">${trim2(Math.max(0, c.coreTotal - c.coreUsed) / 100)}/${trim2(c.coreTotal / 100)}<span class="tip">可分配 / 总量</span></div>`;
      const memRem = (c.unconfigured || !c.memoryTotal) ? '--' : `<div class="hu-dev-stat">${trim2(Math.max(0, c.memoryTotal - c.memoryUsed) / 1024)}/${trim2(c.memoryTotal / 1024)} GiB<span class="tip">可分配 / 总量</span></div>`;
      return `<tr>
        ${show('uuid') ? `<td><div class="hu-name-cell">${vendorMark(c.vendor)}<span class="hu-name-text"><span class="hu-name-link" onclick="go('${toDev}')">${esc(c.displayId)}</span><span class="hu-name-sub">${modelWord(c.vendor)} 型号：${esc(c.model || '--')}</span></span></div></td>` : ''}
        ${show('health') ? `<td><span class="hu-status ${healthClass(c.health)}"><span class="ic">${c.health === true ? '✓' : c.health === false ? '!' : '·'}</span>${healthLabel(c.health)}</span>${c.unconfigured ? ' <span class="hu-name-sub">未配置</span>' : ''}</td>` : ''}
        ${show('temp') ? `<td>${typeof c.temperatureCelsius === 'number' && Number.isFinite(c.temperatureCelsius) ? trim2(c.temperatureCelsius) + ' ℃' : '<span class="hu-muted">--</span>'}</td>` : ''}
        ${show('mode') ? `<td>${modeText ? `<span class="hu-mode-cell">${modeText === 'HAMi-core 模式' ? '<span style="color:#0052d9">◫</span>' : ''}${esc(modeText)}</span>` : '<span class="hu-muted">--</span>'}</td>` : ''}
        ${show('node') ? `<td>${c.nodeName ? `<span class="hu-name-link" onclick="go('${toNode}')">${esc(c.nodeName)}</span>` : '--'}</td>` : ''}
        ${show('coreRem') ? `<td>${coreRem}</td>` : ''}
        ${show('coreAlloc') ? `<td>${circlePct(cp)}</td>` : ''}
        ${show('memRem') ? `<td>${memRem}</td>` : ''}
        ${show('memAlloc') ? `<td>${circlePct(mp)}</td>` : ''}
      </tr>`;
    }).join('') || `<tr><td colspan="${ACC_COLS.length - st.hidden.length}"><div class="hu-empty">没有符合筛选条件的设备</div></td></tr>`;

    $('view').innerHTML = `<div class="hu-page"><div class="hu-title">算力管理</div>
      <div class="hu-admin">
        <div class="hu-top-grid">${donutCard}${rankCard('compute', 'GPU 算力 Top5')}${rankCard('memory', 'GPU 显存 Top5')}</div>
        <div class="hu-panel">
          <div class="hu-toolbar">
            <div class="hu-filters">
              ${giChips('acc', [{ value: '', label: '全部', count: countHealth('') }, { value: 'healthy', label: '正常', count: countHealth('healthy') }, { value: 'unhealthy', label: '异常', count: countHealth('unhealthy') }], st.status)}
              <div class="hu-search"><span class="si">${ICON.search}</span><input id="hu-acc-kw" value="${esc(st.keyword)}" placeholder="搜索设备 ID、型号或节点" oninput="huSetKw('acc',this.value)"></div>
              <div class="hu-pop-wrap"><button class="hu-btn ${st.pop === 'filter' ? 'is-active' : ''}" onclick="event.stopPropagation();huPop('acc','filter')">${ICON.filter} 筛选</button>${filterPop}</div>
            </div>
            <div class="hu-tools">
              <div class="hu-pop-wrap"><button class="hu-icon-btn" title="列设置" onclick="event.stopPropagation();huPop('acc','cols')">${ICON.eye}</button>${colPop}</div>
              <button class="hu-icon-btn" title="刷新" onclick="huReload('acc')">${ICON.refresh}</button>
            </div>
          </div>
          ${activeTags}
          <div class="hu-table-wrap"><table class="hu-table"><thead><tr>${heads}</tr></thead><tbody>${rowsHtml}</tbody></table></div>
          ${pager(total, st, 'acc')}
        </div>
      </div></div>`;
    bindDonuts();
  }

  window.huAccRankMetric = async (k, v) => { HU.acc.top = Object.assign({}, HU.acc.top, { [k]: v }); await huRerender(); };
  window.huAccPickType = async (t) => { HU.acc.type = t || ''; HU.acc.pop = null; HU.acc.page = 1; await huRerender(); };
  window.huAccPickNode = async (n) => { HU.acc.node = n || ''; HU.acc.pop = null; HU.acc.page = 1; await huRerender(); };
  window.huAccClear = async (k) => { HU.acc[k] = ''; HU.acc.page = 1; await huRerender(); };

  /* =============================== 工作负载 =============================== */
  const WL_COLS = [
    { key: 'name', label: '工作负载' }, { key: 'status', label: '状态' }, { key: 'alloc', label: '算力配置' },
    { key: 'node', label: '节点' }, { key: 'create', label: '创建时间' },
  ];
  const WL_COLS_CONTAINER = [
    { key: 'name', label: '工作负载' }, { key: 'status', label: '状态' }, { key: 'alloc', label: '算力配置' },
    { key: 'shape', label: '切分方式' }, { key: 'node', label: '节点' }, { key: 'create', label: '创建时间' },
  ];

  async function pageMonWorkloads(force) {
    const st = HU.wl;
    if (!st.data || force || (st.view === 'container' && !st.containers)) {
      const reqs = [huGet('workloads', { page: 1, page_size: 200 })];
      reqs.push(st.view === 'container' || !st.containers ? huGet('containers', { page: 1, page_size: 200 }).catch(() => ({ items: [] })) : Promise.resolve(st.containers));
      const [wl, cts] = await Promise.all(reqs);
      st.data = wl || {};
      st.containers = cts || { items: [] };
    }
    const data = st.data;
    const items = data.items || [];
    const nsAlloc = data.namespaceAllocations || [];
    const capacity = data.clusterCapacity || null;

    /* 顶部左卡：命名空间 GPU 分配分布 */
    const nsMetric = st.nsMetric;
    const nsTotal = nsAlloc.reduce((s, r) => s + (nsMetric === 'memory' ? Number(r.memoryMib || 0) / 1024 : Number(r.computeCores || 0) / 100), 0);
    const nsColors = ['#5b8ff9', '#42c090', '#f59e0b', '#8b7ce8', '#38bdf8', '#94a3b8'];
    const nsRows = nsAlloc.slice().sort((a, b) => (nsMetric === 'memory' ? Number(b.memoryMib || 0) - Number(a.memoryMib || 0) : Number(b.computeCores || 0) - Number(a.computeCores || 0))).map((r, i) => ({
      namespace: r.namespace || 'default', workloads: Number(r.workloads || 0),
      value: nsMetric === 'memory' ? Number(r.memoryMib || 0) / 1024 : Number(r.computeCores || 0) / 100,
      partial: nsMetric === 'memory' ? r.memoryKnown === false : r.coresKnown === false,
      color: nsColors[i % nsColors.length],
      active: st.namespace === (r.namespace || 'default'),
    }));
    const nsValDisplay = (v) => (nsMetric === 'memory' ? `${trim2(v)} GiB` : `${trim2(v)} 卡等效`);
    const nsCenterSub = capacity ? '' : '按已分配总量';
    const nsDonutRows = nsRows.map((r) => ({ name: r.namespace, value: r.value, color: r.color }));
    const nsBody = nsRows.length ? `<div class="hu-donut-row" data-donut>
        ${donut(nsDonutRows, { size: 150, stroke: 18, main: trim2(nsTotal), sub: nsMetric === 'memory' ? 'GiB' : '卡等效' })}
        <div class="hu-legend">
          ${nsRows.map((r, i) => `<div class="hu-legend-row ${r.active ? '' : ''}" data-legend-idx="${i}" onclick="huWlPickNs('${esc(r.namespace)}')" title="${esc(r.namespace)}"><span class="dot" style="background:${r.color}"></span><span class="lname"><b style="font-weight:500">${esc(r.namespace)}</b> <span style="color:#8a97a5;font-size:11px">${r.workloads} 个工作负载</span></span><span class="lval">${nsValDisplay(r.value)}</span><span class="lval" style="color:#8a97a5;margin-left:4px">${nsTotal ? Math.round((r.value * 100) / nsTotal) : 0}%</span></div>`).join('')}
          ${capacity ? '' : '<div style="font-size:11px;color:#9aa6b2;margin-top:2px">集群总容量暂不可确认，按已分配总量占比</div>'}
        </div>
      </div>` : '<div class="hu-empty">暂无分配数据</div>';
    const nsCard = card('命名空间 GPU 分配分布', nsBody, {
      help: '按命名空间统计已分配的 GPU 显存或算力。',
      extra: `<div class="hu-seg"><button class="${nsMetric === 'memory' ? 'is-active' : ''}" onclick="huWlMetric('nsMetric','memory')">显存</button><button class="${nsMetric === 'compute' ? 'is-active' : ''}" onclick="huWlMetric('nsMetric','compute')">算力</button></div>`,
    });

    /* 顶部右卡：工作负载 GPU 分配 Top5 */
    const topMetric = st.topMetric;
    const topRows = items.map((w) => {
      const a = w.allocated || {};
      const val = topMetric === 'memory' ? Number(a.memoryMib || 0) / 1024 : Number(a.computeCores || 0) / 100;
      return { w, val, name: (w.owner && w.owner.name) || '--', ns: w.namespace || '', uid: (w.owner && w.owner.uid) || '' };
    }).filter((x) => x.val > 0).sort((a, b) => b.val - a.val).slice(0, 5);
    const topMax = topRows.length ? topRows[0].val : 1;
    const topCard = card('工作负载 GPU 分配 Top5', topRows.length ? `<div class="hu-top-list">${topRows.map((x, i) => `<div class="hu-top-item" onclick="go('monitor/workloads/${encodeURIComponent(x.uid)}')"><div class="hu-top-rank">${i + 1}</div><div class="hu-top-body"><div class="hu-top-line"><span class="hu-top-name"><b>${esc(x.name)}</b> ${esc(x.ns)}</span><span class="hu-top-val">${topMetric === 'memory' ? `${trim2(x.val)} GiB` : `${trim2(x.val)} 卡等效`}</span></div><div class="hu-top-bar"><i style="width:${Math.max(0, Math.min(100, (x.val / topMax) * 100)).toFixed(1)}%"></i></div></div></div>`).join('')}</div>` : '<div class="hu-empty">暂无数据</div>', {
      help: '按工作负载已分配显存或算力排序。',
      extra: `<div class="hu-seg"><button class="${topMetric === 'memory' ? 'is-active' : ''}" onclick="huWlMetric('topMetric','memory')">显存</button><button class="${topMetric === 'compute' ? 'is-active' : ''}" onclick="huWlMetric('topMetric','compute')">算力</button></div>`,
    });

    /* 列表（组视图 / 容器视图） */
    const groupView = st.view === 'group';
    const cols = groupView ? WL_COLS : WL_COLS_CONTAINER;
    const showCol = (k) => cols.some((c) => c.key === k) && !st.hidden.includes(k);
    const sc = data.statusCounts || {};
    const rowState = (w) => {
      if (['pending', 'waiting', 'success', 'closed', 'not_ready', 'error', 'failed', 'terminating', 'unknown'].includes(w.status)) return w.status;
      return 'unknown';
    };
    const matchStatus = (s) => {
      if (!st.status) return true;
      if (st.status === 'abnormal') return ['not_ready', 'error', 'failed', 'unknown', 'terminating'].includes(s);
      return s === st.status;
    };
    const kw = (st.keyword || '').trim().toLowerCase();
    const kwParts = kw.split(/\s+/).filter(Boolean);
    const groupMatchKw = (w) => kwParts.every((k) => [w.owner && w.owner.name, w.namespace, ...(w.nodes || []).map((n) => n.name)].some((v) => String(v || '').toLowerCase().includes(k)));
    const groupBase = items.filter((w) => kwParts.every((k) => [w.owner && w.owner.name, w.namespace, ...(w.nodes || []).map((n) => n.name)].some((v) => String(v || '').toLowerCase().includes(k))) && (st.namespace ? w.namespace === st.namespace : true) && (st.node ? (w.nodes || []).some((n) => n.name === st.node) : true));
    const groupVisible = groupBase.filter((w) => matchStatus(rowState(w)));

    const cItems = (st.containers && st.containers.items) || [];
    const cBase = cItems.filter((c) => kwParts.every((k) => [c.name, c.appName, c.namespace, c.nodeName, c.type, ...(c.deviceIds || [])].some((v) => String(v || '').toLowerCase().includes(k))) && (st.namespace ? c.namespace === st.namespace : true) && (st.node ? c.nodeName === st.node : true));
    const cVisible = cBase.filter((c) => matchStatus(rowState(c)));

    const countFor = (val) => {
      if (groupView) return val === '' ? groupBase.length : groupBase.filter((w) => matchStatus.call(null, rowState(w)) && (val === 'abnormal' ? ['not_ready', 'error', 'failed', 'unknown', 'terminating'].includes(rowState(w)) : rowState(w) === val)).length;
      return val === '' ? cBase.length : cBase.filter((w) => val === 'abnormal' ? ['not_ready', 'error', 'failed', 'unknown', 'terminating'].includes(rowState(w)) : rowState(w) === val).length;
    };
    /* 状态计数：优先使用接口 statusCounts，再按本地数据补齐 */
    const statusCount = (val) => {
      const local = countFor(val);
      if (val === '') return Number(sc.all != null ? sc.all : local);
      if (val === 'abnormal') return Number(sc.abnormal != null ? sc.abnormal : local);
      if (sc[val] != null) return Number(sc[val]);
      return local;
    };
    const statusChips = giChips('wl', [
      { value: '', label: '全部', count: statusCount('') },
      { value: 'pending', label: '待调度', count: statusCount('pending') },
      { value: 'waiting', label: '启动中', count: statusCount('waiting') },
      { value: 'success', label: '运行中', count: statusCount('success') },
      { value: 'abnormal', label: '异常', count: statusCount('abnormal') },
      { value: 'closed', label: '已完成', count: statusCount('closed') },
    ], st.status);

    const namespaces = [...new Set([...items.map((w) => w.namespace), ...cItems.map((c) => c.namespace)].filter(Boolean))].sort();
    const nodeNames = [...new Set([...items.flatMap((w) => (w.nodes || []).map((n) => n.name)), ...cItems.map((c) => c.nodeName)].filter(Boolean))].sort();
    const tags = [];
    if (st.namespace) tags.push(`<span class="hu-facet-tag"><b>命名空间：</b>${esc(st.namespace)}<button onclick="huWlClear('namespace')">×</button></span>`);
    if (st.node) tags.push(`<span class="hu-facet-tag"><b>节点：</b>${esc(st.node)}<button onclick="huWlClear('node')">×</button></span>`);
    const activeTags = tags.length ? `<div class="hu-facets">${tags.join('')}</div>` : '';

    const filterPop = st.pop === 'filter' ? `<div class="hu-pop" onclick="event.stopPropagation()"><h4>命名空间</h4>
      <label onclick="huWlPick('namespace','')"><span>全部命名空间</span><span class="n">${items.length}</span></label>
      ${namespaces.map((n) => `<label onclick="huWlPick('namespace','${esc(n)}')"><span>${esc(n)}</span><span class="n">${items.filter((w) => w.namespace === n).length}</span></label>`).join('')}
      <div class="hu-pop-sep"></div><h4>节点</h4>
      <label onclick="huWlPick('node','')"><span>全部节点</span><span class="n">${items.length}</span></label>
      ${nodeNames.map((n) => `<label onclick="huWlPick('node','${esc(n)}')"><span>${esc(n)}</span><span class="n">${items.filter((w) => (w.nodes || []).some((x) => x.name === n)).length}</span></label>`).join('')}
      </div>` : '';
    const colPop = st.pop === 'cols' ? `<div class="hu-pop right" onclick="event.stopPropagation()">${cols.map((c) => `<label><span>${c.label}</span><input type="checkbox" ${st.hidden.includes(c.key) ? '' : 'checked'} onchange="huToggleCol('wl','${c.key}')"></label>`).join('')}</div>` : '';

    const sortGetters = groupView
      ? { name: (w) => (w.owner && w.owner.name) || '', status: (w) => rowState(w), node: (w) => ((w.nodes || [])[0] || {}).name || '' }
      : { name: (c) => c.appName || c.name || '', status: (c) => c.status || '', node: (c) => c.nodeName || '' };
    const filteredRows = groupView ? sortRows(groupVisible, st.sort, sortGetters) : sortRows(cVisible, st.sort, sortGetters);
    const total = filteredRows.length;
    const pageRows = filteredRows.slice((st.page - 1) * st.pageSize, (st.page - 1) * st.pageSize + st.pageSize);

    const allocPill = (count, cores, coresKnown, memMib) => {
      const parts = [];
      if (count != null) parts.push(`${count}`);
      if (coresKnown !== false && cores != null) parts.push(trim2(Number(cores) / 100));
      if (memMib != null && Number(memMib) > 0) parts.push(gib(memMib));
      return `<span class="hu-pill"><span class="pi">${ICON.chip}</span>${parts.map((p, i) => `<span>${esc(p)}</span>`).join('<span class="sep">·</span>')}</span>`;
    };

    let rowsHtml = '';
    if (groupView) {
      rowsHtml = pageRows.map((w) => {
        const owner = w.owner || {};
        const uid = owner.uid || '';
        const to = `monitor/workloads/${encodeURIComponent(uid)}`;
        const a = w.allocated || {};
        const nodes = w.nodes || [];
        const nodeText = nodes.length ? nodes.map((n) => esc(n.name)).join('、') : '--';
        const nodeUid = nodes.length ? nodes[0].uid : '';
        return `<tr>
          ${showCol('name') ? `<td><div class="hu-name-cell"><span class="hu-icon-card v-task">${ICON.task}</span><span class="hu-name-text"><span class="hu-name-link" onclick="go('${to}')">${esc(owner.name || '--')}</span><span class="hu-name-sub">${esc(owner.kind || 'Workload')} / ${esc(w.namespace || '--')}</span></span></div></td>` : ''}
          ${showCol('status') ? `<td>${statusDot(rowState(w))}</td>` : ''}
          ${showCol('alloc') ? `<td>${a.hasAllocation === false ? '<span class="hu-muted">--</span>' : allocPill(a.cardCount, a.computeCores, a.coresKnown, a.memoryMib)}</td>` : ''}
          ${showCol('node') ? `<td>${nodeUid ? `<span class="hu-name-link" onclick="go('monitor/nodes/${encodeURIComponent(nodeUid)}')">${nodeText}</span>` : nodeText}</td>` : ''}
          ${showCol('create') ? `<td>${w.createTime ? esc(huTime(w.createTime)) : '--'}</td>` : ''}
        </tr>`;
      }).join('') || `<tr><td colspan="${cols.length - st.hidden.length}"><div class="hu-empty">没有符合条件的工作负载</div></td></tr>`;
    } else {
      rowsHtml = pageRows.map((c) => {
        const to = `monitor/workloads/${encodeURIComponent(c.podUid || '')}/containers/${encodeURIComponent(c.name || '')}`;
        const shapeKey = c.allocationShape || '';
        const shapeText = shapeKey === 'soft' ? 'HAMi-core 模式' : shapeKey === 'whole' ? '整卡' : shapeKey === 'mig' ? 'MIG' : shapeKey === 'template' ? '模板切分' : '';
        const podShort = c.appName || '--';
        const identity = `${podShort} / ${c.name || '--'}`;
        return `<tr>
          ${showCol('name') ? `<td><div class="hu-name-cell"><span class="hu-icon-card v-task">${ICON.task}</span><span class="hu-name-text"><span class="hu-name-link" onclick="go('${to}')" title="${esc(identity)}">${esc(identity)}</span><span class="hu-name-sub">${esc(c.namespace || '--')}</span></span></div></td>` : ''}
          ${showCol('status') ? `<td>${statusDot(rowState(c))}</td>` : ''}
          ${showCol('alloc') ? `<td>${allocPill(c.allocatedDevices, c.allocatedCores, c.allocatedCoresKnown, c.allocatedMem)}</td>` : ''}
          ${showCol('shape') ? `<td>${shapeText ? `<span class="hu-mode-cell">${shapeText === 'HAMi-core 模式' ? '<span style="color:#0052d9">◫</span>' : ''}${shapeText}</span>` : '<span class="hu-muted">--</span>'}</td>` : ''}
          ${showCol('node') ? `<td>${c.nodeUid ? `<span class="hu-name-link" onclick="go('monitor/nodes/${encodeURIComponent(c.nodeUid)}')">${esc(c.nodeName || '--')}</span>` : esc(c.nodeName || '--')}</td>` : ''}
          ${showCol('create') ? `<td>${c.createTime ? esc(huTime(c.createTime)) : '--'}</td>` : ''}
        </tr>`;
      }).join('') || `<tr><td colspan="${cols.length - st.hidden.length}"><div class="hu-empty">没有符合条件的容器</div></td></tr>`;
    }

    const heads = [
      showCol('name') ? th('wl', 'name', groupView ? '工作负载' : '工作负载', st) : '',
      showCol('status') ? th('wl', 'status', '状态', st) : '',
      showCol('alloc') ? `<th>算力配置</th>` : '',
      showCol('shape') ? `<th>切分方式</th>` : '',
      showCol('node') ? th('wl', 'node', '节点', st) : '',
      showCol('create') ? `<th>创建时间</th>` : '',
    ].join('');

    $('view').innerHTML = `<div class="hu-page"><div class="hu-title">工作负载</div>
      <div class="hu-admin">
        <div class="hu-top-grid" style="grid-template-columns:minmax(0,1fr) minmax(0,1fr)">
          ${nsCard}${topCard}
        </div>
        <div class="hu-panel">
          <div class="hu-toolbar">
            <div class="hu-filters">
              ${statusChips}
              <div class="hu-search"><span class="si">${ICON.search}</span><input id="hu-wl-kw" value="${esc(st.keyword)}" placeholder="搜索名称或命名空间" oninput="huSetKw('wl',this.value)"></div>
              <div class="hu-pop-wrap"><button class="hu-btn ${st.pop === 'filter' ? 'is-active' : ''}" onclick="event.stopPropagation();huPop('wl','filter')">${ICON.filter} 筛选</button>${filterPop}</div>
            </div>
            <div class="hu-tools">
              <span class="hu-switch ${groupView ? '' : 'is-on'}" onclick="huWlToggleView()"><span>容器视图</span><span class="track"><i></i></span></span>
              <div class="hu-pop-wrap"><button class="hu-icon-btn" title="列设置" onclick="event.stopPropagation();huPop('wl','cols')">${ICON.eye}</button>${colPop}</div>
              <button class="hu-icon-btn" title="刷新" onclick="huReload('wl')">${ICON.refresh}</button>
            </div>
          </div>
          ${activeTags}
          <div class="hu-table-wrap"><table class="hu-table"><thead><tr>${heads}</tr></thead><tbody>${rowsHtml}</tbody></table></div>
          ${pager(total, st, 'wl')}
        </div>
      </div></div>`;
    bindDonuts();
  }

  window.huWlMetric = async (key, v) => { HU.wl[key] = v; await huRerender(); };
  window.huWlPickNs = async (ns) => { HU.wl.namespace = HU.wl.namespace === ns ? '' : ns; HU.wl.page = 1; await huRerender(); };
  window.huWlPick = async (key, v) => { HU.wl[key] = v || ''; HU.wl.pop = null; HU.wl.page = 1; await huRerender(); };
  window.huWlClear = async (key) => { HU.wl[key] = ''; HU.wl.page = 1; await huRerender(); };
  window.huWlToggleView = async () => { HU.wl.view = HU.wl.view === 'group' ? 'container' : 'group'; HU.wl.page = 1; HU.wl.sort = null; HU.wl.hidden = []; await huRerender(); };

  /* =============================== 节点详情 =============================== */
  function detailHead(backTo, title, statusText, statusKind, extra) {
    return `<div class="hu-detail-head"><button class="hu-back" onclick="go('${backTo}')">${ICON.back} 返回</button><span class="divider"></span><h1>${title}</h1><span class="run ${statusKind || ''}"><span class="ic">${statusKind === 'bad' ? '!' : statusKind === 'neutral' ? '·' : '✓'}</span>${esc(statusText)}</span><span class="spacer"></span>${extra || ''}</div>`;
  }

  function kv(k, v, mono) {
    return `<div class="hu-kv"><div class="k">${esc(k)}</div><div class="v ${mono ? 'mono' : ''}">${v}</div></div>`;
  }

  function resCardMini(icon, value, sub, items) {
    return `<div class="hu-res-card"><div class="rc-head"><span class="rc-ic">${icon}</span><div><div class="rc-val">${esc(value)}</div><div class="rc-sub">${esc(sub)}</div></div></div><div class="rc-foot">${items.map((it) => `<div class="rc-item"><div class="l">${esc(it.label)}${it.help ? `<span class="hu-help" title="${esc(it.help)}">?</span>` : ''}</div><div class="v">${it.value}</div></div>`).join('')}</div></div>`;
  }

  function deviceBar(label, pct, right) {
    return `<div class="mem-bar"><span style="width:28px;flex:none">${esc(label)}</span><span class="track"><i style="width:${Math.max(0, Math.min(100, pct || 0)).toFixed(1)}%"></i></span><span class="val">${right}</span></div>`;
  }

  async function pageMonNodeDetail(force) {
    const uid = decodeURIComponent(S.route.split('/')[2] || '');
    const st = HU.nodeDetail;
    $('crumb').innerHTML = '控制台 / <b>资源池监控 / 节点详情</b>';
    if (!st.datas[uid] || force) {
      const node = await huGet('nodes/' + encodeURIComponent(uid));
      const [inv, regs, nc] = await Promise.all([
        huGet('overview/inventory').catch(() => null),
        huGet('devices').catch(() => null),
        huGet('nodes/' + encodeURIComponent(uid) + '/containers', { node_name: node.name }).catch(() => ({ items: [] })),
      ]);
      st.datas[uid] = { node, inv, regs, nc: nc || { items: [] }, cards: mergeCards(inv || {}, regs || { list: [] }).filter((c) => c.nodeName === node.name) };
    }
    const d = st.datas[uid];
    const node = d.node;
    const ok = !!(node.isReady && node.isSchedulable);
    const vendor = (node.providers || [])[0] || (node.type && node.type[0] || '').startsWith('Ascend') ? 'Ascend' : ((node.providers || [])[0] || '');
    const vendorRaw = (node.providers || [])[0] || '';
    const summary = node.summary || (d.inv && d.inv.summary) || {};
    const computeAlloc = summary.computeAllocatedRatio != null && summary.computeCapacityRatio ? (summary.computeAllocatedRatio / summary.computeCapacityRatio) * 100 : null;
    const computeUse = summary.utilizationRatio != null ? summary.utilizationRatio * 100 : null;
    const memAlloc = summary.memoryAllocatedBytes != null && summary.memoryCapacityBytes ? (summary.memoryAllocatedBytes / summary.memoryCapacityBytes) * 100 : null;
    const memUse = summary.memoryUsedBytes != null && summary.memoryPhysicalBytes ? (summary.memoryUsedBytes / summary.memoryPhysicalBytes) * 100 : null;

    /* 趋势 */
    if (!st.trend || st.trend.uid !== uid || st.trend.range !== st.range) {
      const [sMs, eMs] = rangeMs(st);
      const series = await fetchTrends('node', ['compute_allocation_percent', 'compute_utilization_percent', 'memory_allocation_percent', 'memory_utilization_percent'], sMs, eMs, { node: node.name, node_uid: node.uid || uid });
      st.trend = Object.assign({ uid, range: st.range }, series);
    }
    const t = st.trend;
    const word = vendorWord(vendorRaw);
    const computeTrend = trendCard(`${word} 算力趋势`, [
      { name: '分配率', color: '#5b8ff9', points: t.compute_allocation_percent || [] },
      { name: '利用率', color: '#42c090', points: t.compute_utilization_percent || [] },
    ]);
    const memTrend = trendCard(`${word} 显存趋势`, [
      { name: '分配率', color: '#5b8ff9', points: t.memory_allocation_percent || [] },
      { name: '占用率', color: '#42c090', points: t.memory_utilization_percent || [] },
    ]);

    const allocContainers = (d.nc && d.nc.items) || [];
    const deviceHtml = d.cards.length ? d.cards.map((c) => {
      const usedGiB = c.memoryUsed != null && c.memoryTotal ? `${trim2(c.memoryUsed / 1024)} GiB / ${trim2(c.memoryTotal / 1024)} GiB` : '--';
      const coreTxt = c.coreUsed != null && c.coreTotal ? `${trim2((c.coreUsed / c.coreTotal) * 100)}% / 100%` : '--';
      const memP = memPct(c) || 0, coreP = corePct(c) || 0;
      const modeText = HU_LABEL.mode[c.mode] || '';
      const owners = allocContainers.filter((ct) => (ct.deviceIds || []).includes(c.displayId) || (ct.deviceIds || []).includes(c.detailKey));
      return `<div class="hu-dev-alloc">
        <div class="hu-dev-alloc-row">${vendorMark(c.vendor)}<div class="hu-dev-alloc-main"><div class="hu-dev-alloc-title"><b>${esc(c.model || '--')}</b>${modeText ? `<span class="tag">${esc(modeText)}</span>` : ''}<span class="muted">${esc(c.displayId)}</span></div></div></div>
        ${deviceBar('显存', memP, usedGiB)}
        ${deviceBar('算力', coreP, coreTxt)}
        <div class="hu-dev-alloc-foot">${owners.length ? `已识别 ${owners.length} 个工作负载` : '暂无分配'}</div>
      </div>`;
    }).join('') : '<div class="hu-empty">暂无此节点的设备记录</div>';

    $('view').innerHTML = `<div class="hu-page">
      ${detailHead('monitor/nodes', `节点详情：${esc(node.name)}`, ok ? '可调度' : '暂不可调度', ok ? '' : 'neutral')}
      <div class="hu-detail-grid">
        ${card('节点概览', `<div class="hu-kv-grid">
          ${kv('节点 IP', esc(node.ip || '--'))}
          ${kv('容器运行时', esc(node.containerRuntimeVersion || '--'))}
          ${kv('节点 UUID', esc(node.uid || '--'), true)}
          ${kv('架构', esc(node.architecture || '--'))}
          ${kv('操作系统', esc(node.osImage || '--'))}
          ${kv('Kernel 版本', esc(node.kernelVersion || '--'))}
          ${kv('kubelet 版本', esc(node.kubeletVersion || '--'))}
          ${kv('创建时间', esc(node.creationTimestamp || '--'))}
        </div>`)}
        ${card('资源概览', `<div class="hu-res-cards">
          ${resCardMini(ICON.core, summary.computeCapacityRatio != null ? trim2(summary.computeCapacityRatio) : '--', '算力总量', [
            { label: '分配率', value: circlePct(computeAlloc), help: '已分配算力份额 ÷ 可分配算力份额。' },
            { label: '利用率', value: circlePct(computeUse), help: '当前物理卡算力利用率的平均值。' },
          ])}
          ${resCardMini(ICON.mem, summary.memoryCapacityBytes ? gib(summary.memoryCapacityBytes / 1048576) : '--', `可调度 ${word} 显存`, [
            { label: '分配率', value: circlePct(memAlloc), help: '已分配显存 ÷ 可调度显存。' },
            { label: '占用率', value: circlePct(memUse), help: '已用物理显存 ÷ 物理显存总量。' },
          ])}
        </div>`)}
      </div>
      ${card(`<span class="hu-card-title">设备分配</span>`.replace(/<[^>]+>/g, ''), `<div style="display:flex;flex-direction:column;gap:10px">${deviceHtml}</div>`, { extra: `<button class="hu-icon-btn" title="刷新设备分配" onclick="huReload('nodeDetail')">${ICON.refresh}</button>` })}
      ${timeBar('nodeDetail', st)}
      <div class="hu-trend-grid">${computeTrend}${memTrend}</div>
    </div>`;
    bindDonuts();
  }

  /* =============================== 加速卡详情 =============================== */
  async function pageMonAccDetail(force) {
    const key = decodeURIComponent(S.route.split('/')[2] || '');
    const st = HU.accDetail;
    $('crumb').innerHTML = '控制台 / <b>资源池监控 / 加速卡详情</b>';
    if (!st.datas[key] || force) {
      const [inv, regs] = await Promise.all([huGet('overview/inventory').catch(() => null), huGet('devices').catch(() => null)]);
      const cards = mergeCards(inv || {}, regs || { list: [] });
      let card = cards.find((c) => c.detailKey === key || c.uuid === key || c.displayId === key) || cards.find((c) => c.displayId === key || (key.startsWith('HCU-') && c.detailKey === key.replace(/^HCU-/, '')));
      let regId = card ? card.detailKey : key;
      let device = null;
      try { device = await huGet('device', { id: regId }); } catch (e) { device = null; }
      if (!device) {
        try { device = await huGet('device', { id: key.replace(/^HCU-/, '') }); regId = key.replace(/^HCU-/, ''); } catch (e) { device = null; }
      }
      if (!card && device) {
        const node = ((inv && inv.nodes) || []).find((n) => n.name === device.nodeName) || {};
        card = { key: `${device.nodeName}|${key}`, displayId: key, detailKey: regId, nodeName: device.nodeName, nodeUid: device.nodeUid, vendor: device.vendor, model: device.type, health: device.health, coreUsed: device.coreUsed, coreTotal: device.coreTotal, memoryUsed: device.memoryUsed, memoryTotal: device.memoryTotal, coreUsedKnown: device.coreUsedKnown, vgpuUsed: device.vgpuUsed, vgpuTotal: device.vgpuTotal, mode: device.mode || '', unconfigured: device.unconfigured };
      }
      if (!card) throw new Error('未找到该加速卡');
      const containers = await huGet('containers', { device_id: card.displayId, page: 1, page_size: 50 }).catch(() => ({ items: [] }));
      st.datas[key] = { card, inv, containers: containers || { items: [] }, regId, device };
    }
    const d = st.datas[key];
    const c = d.card;
    const dev = d.device || {};
    const containers = (d.containers && d.containers.items) || [];
    const ok = c.health === true;
    const word = vendorWord(c.vendor);
    const cp = corePct(c), mp = memPct(c);
    const cardUtil = typeof dev.utilizationRatio === 'number' ? dev.utilizationRatio : c.utilizationRatio;
    const cardMemUse = typeof dev.memoryUsageRatio === 'number' ? dev.memoryUsageRatio
      : (dev.memoryUsedBytes != null && dev.memoryPhysicalBytes ? Number(dev.memoryUsedBytes) / Number(dev.memoryPhysicalBytes) : c.memoryUsageRatio);
    const utilPct = typeof cardUtil === 'number' && Number.isFinite(cardUtil) ? cardUtil * 100 : null;
    const memUsePct = typeof cardMemUse === 'number' && Number.isFinite(cardMemUse) ? cardMemUse * 100 : null;
    const tempVal = typeof dev.temperatureCelsius === 'number' ? dev.temperatureCelsius : c.temperatureCelsius;
    const powerVal = typeof dev.powerWatts === 'number' ? dev.powerWatts : c.powerWatts;
    const coreTotalTxt = c.coreTotal != null ? trim2(c.coreTotal / 100) : '--';
    const memTotalTxt = c.memoryTotal != null ? gib(c.memoryTotal) : '--';
    const coreUsedTxt = c.coreUsed != null && c.coreTotal ? `${trim2(c.coreUsed / 100)} (${cp != null ? trim2(cp) + '%' : '0%'})` : '--';
    const memUsedTxt = c.memoryUsed != null && c.memoryTotal ? `${gib(c.memoryUsed)} (${mp != null ? trim2(mp) + '%' : '0%'})` : '--';
    const modeText = HU_LABEL.mode[c.mode] || '';

    if (!st.trend || st.trend.key !== key || st.trend.range !== st.range) {
      const [sMs, eMs] = rangeMs(st);
      const series = await fetchTrends('device', ['compute_allocation_percent', 'compute_utilization_percent', 'memory_allocation_percent', 'memory_utilization_percent', 'temperature_celsius', 'power_watts'], sMs, eMs, { device_id: (d.device && d.device.telemetryDeviceId) || c.displayId });
      st.trend = Object.assign({ key, range: st.range }, series);
    }
    const t = st.trend;
    const computeTrend = trendCard(`${word} 算力趋势`, [
      { name: '分配率', color: '#5b8ff9', points: t.compute_allocation_percent || [] },
      { name: '利用率', color: '#42c090', points: t.compute_utilization_percent || [] },
    ]);
    const memTrend = trendCard(`${word} 显存趋势`, [
      { name: '分配率', color: '#5b8ff9', points: t.memory_allocation_percent || [] },
      { name: '占用率', color: '#42c090', points: t.memory_utilization_percent || [] },
    ]);
    const tempTrend = trendCard(`${word} 温度趋势（℃）`, [{ name: '温度', color: '#e6a23c', points: t.temperature_celsius || [] }]);
    const powerTrend = trendCard(`${word} 功率趋势 (W)`, [{ name: '功率', color: '#8b7ce8', points: t.power_watts || [] }]);
    const toNode = c.nodeUid ? `monitor/nodes/${encodeURIComponent(c.nodeUid)}` : '';
    const usageRows = containers.map((ct) => `<div class="hu-status-box" style="cursor:pointer;margin-top:8px" onclick="go('monitor/workloads/${encodeURIComponent(ct.podUid || '')}/containers/${encodeURIComponent(ct.name || '')}')"><span class="sl">${esc(ct.namespace || '')} / ${esc(ct.appName || '')} · ${fmtNum(ct.allocatedCores)}% 算力 · ${esc(gib(ct.allocatedMem))}</span><span class="sc" style="font-size:12px">本工作负载</span></div>`).join('');

    $('view').innerHTML = `<div class="hu-page">
      ${detailHead('monitor/accelerators', `${word}：${esc(c.displayId)}`, healthLabel(c.health), ok ? '' : 'bad')}
      ${card('基本信息', `<div class="hu-kv-grid" style="grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;padding:0">
        <div style="display:flex;align-items:center;gap:10px">${vendorMark(c.vendor)}<div><div style="font-size:14px;font-weight:500">${esc(c.model || '--')}</div><div class="hu-name-sub">${modelWord(c.vendor)} 型号</div></div></div>
        <div><div class="k" style="font-size:12px;color:#8a97a5">所属节点</div><div class="v" style="margin-top:4px">${c.nodeName ? `<span class="hu-name-link" onclick="go('${toNode}')">${esc(c.nodeName)}</span>` : '--'}</div></div>
        <div><div class="k" style="font-size:12px;color:#8a97a5">切分方式</div><div class="v" style="margin-top:4px">${modeText || '--'}</div></div>
        <div style="display:flex;gap:26px"><div><div class="k" style="font-size:12px;color:#8a97a5">温度</div><div class="v" style="margin-top:4px">${typeof tempVal === 'number' && Number.isFinite(tempVal) ? trim2(tempVal) + ' ℃' : '--'}</div></div><div><div class="k" style="font-size:12px;color:#8a97a5">功率</div><div class="v" style="margin-top:4px">${typeof powerVal === 'number' && Number.isFinite(powerVal) ? trim2(powerVal) + ' W' : '--'}</div></div></div>
      </div>`)}
      ${card('资源概览', `<div class="hu-res-cards">
        ${resCardMini(ICON.core, coreTotalTxt, '算力总量', [
          { label: '已分配', value: `${coreUsedTxt} ${circlePct(cp)}`, help: '已分配给工作负载的算力份额 ÷ 可分配算力份额。' },
          { label: '已用', value: circlePct(utilPct), help: '物理卡最近一次上报的算力利用率。' },
        ])}
        ${resCardMini(ICON.mem, memTotalTxt, `可调度 ${word} 显存`, [
          { label: '已分配', value: `${memUsedTxt} ${circlePct(mp)}`, help: '已分配给工作负载的显存 ÷ 可调度显存。' },
          { label: '已用', value: circlePct(memUsePct), help: '物理显存占用率。' },
        ])}
      </div>`)}
      ${card('切分与占用', `<div class="hu-dev-alloc">
        <div style="font-size:12px;color:#5b6b7c">已分配 ${mp != null ? trim2((c.memoryUsed || 0) / 1024) : 0} GiB / ${c.memoryTotal ? trim2(c.memoryTotal / 1024) : 0} GiB</div>
        ${usageRows || '<div class="hu-dev-alloc-foot">暂无工作负载占用这台设备。</div>'}
      </div>`)}
      ${timeBar('accDetail', st)}
      <div class="hu-trend-grid">${computeTrend}${memTrend}${tempTrend}${powerTrend}</div>
    </div>`;
  }

  /* =============================== 工作负载详情 =============================== */
  function wlStateInfo(state) {
    return HU_LABEL.wlState[state] || [state || '未知', 'neutral'];
  }

  async function pageMonWorkloadDetail(force) {
    const uid = decodeURIComponent(S.route.split('/')[2] || '');
    const st = HU.wlDetail;
    $('crumb').innerHTML = '控制台 / <b>资源池监控 / 工作负载详情</b>';
    if (!st.datas[uid] || force) {
      const data = await huGet('workloads/' + encodeURIComponent(uid));
      st.datas[uid] = data || {};
    }
    const d = st.datas[uid];
    const s = d.summary || {};
    const owner = s.owner || {};
    const pods = d.pods || [];
    const cards = d.cards || [];
    const alloc = s.allocated || {};
    const [label, kindCls] = wlStateInfo(s.status);
    const topoView = st.view === 'topology';
    const segTabs = `<div class="hu-tabs"><button class="${topoView ? 'is-active' : ''}" onclick="huWlDetailView('topology')">拓扑</button><button class="${topoView ? '' : 'is-active'}" onclick="huWlDetailView('members')">成员</button></div>`;

    let body = '';
    if (topoView) {
      const podMembers = pods.map((p) => {
        const pa = p.allocated || {};
        const cont = (p.containers || [])[0];
        const to = `monitor/workloads/${encodeURIComponent(p.podUid || '')}/containers/${encodeURIComponent(cont ? cont.name : 'server')}`;
        return `<div class="member"><span class="nm"><span class="hu-status ${p.ready ? 'ok' : 'neutral'}"><span class="ic">${p.ready ? '✓' : '·'}</span></span><span class="hu-name-link" style="font-weight:400;font-size:12.5px" onclick="go('${to}')" title="${esc(p.name)}">${esc(p.name)}</span></span><span class="mem">${pa.memoryMib ? gib(pa.memoryMib) : ''}</span></div>`;
      }).join('');
      const cardsByNode = {};
      cards.forEach((cd) => { (cardsByNode[cd.nodeName] = cardsByNode[cd.nodeName] || []).push(cd); });
      const cardsHtml = Object.keys(cardsByNode).length ? Object.entries(cardsByNode).map(([nodeName, list]) => `<div style="font-size:12px;color:#5b6b7c;margin:2px 0 8px;display:flex;justify-content:space-between"><span>${esc(nodeName)}</span><span>${list.length} 卡</span></div>${list.map((cd) => {
        const total = Number(cd.memoryTotalMib || 0), own = Number(cd.cardMemoryMib || cd.memoryMib || 0);
        const pct = total ? Math.min(100, (own / total) * 100) : 0;
        const toDev = `monitor/accelerators/${encodeURIComponent(cd.deviceId)}`;
        return `<div class="hu-topo-card" style="margin-bottom:8px"><div style="display:flex;align-items:center;gap:8px">${vendorMark(cd.vendor)}<div><div style="font-size:12.5px;font-weight:500">${esc(cd.model || '--')}</div><div class="hu-name-sub">${esc(cd.deviceId)}</div></div></div><div style="display:flex;justify-content:space-between;font-size:11.5px;color:#5b6b7c;margin-top:8px"><span>本负载分配 ${own ? gib(own) : '--'}</span><span>${own ? trim2(own / 1024) : 0} GiB / ${total ? trim2(total / 1024) : 0} GiB</span></div><div class="hu-top-bar" style="margin-top:5px"><i style="width:${pct.toFixed(1)}%"></i></div></div>`;
      }).join('')}`).join('') : '<div class="hu-empty">暂未分配算力卡</div>';

      body = card('拓扑', `<div class="hu-topo">
        <div><div class="hu-topo-col-title">工作负载</div>
          <div class="hu-topo-card"><div class="t"><span class="hu-icon-card v-task" style="width:26px;height:26px;box-shadow:none;background:#eef4ff">${ICON.task}</span>${esc(owner.name || '--')}</div>
            <div class="sub">${esc(owner.kind || 'ReplicaSet')} / ${esc(s.namespace || '--')} <span class="hu-help" title="由 ${esc(owner.kind || '')} ${esc(owner.name || '')} 创建">?</span></div>
            <div class="stats">
              <div class="s"><div class="k">算力卡</div><div class="v">${alloc.cardCount != null ? alloc.cardCount : '--'}</div></div>
              <div class="s"><div class="k">已分配显存</div><div class="v">${alloc.memoryMib ? gib(alloc.memoryMib) : '--'}</div></div>
              <div class="s"><div class="k">已分配算力</div><div class="v">${alloc.computeCores != null && alloc.coresKnown !== false ? `${trim2(alloc.computeCores / 100)} 卡等效` : '--'}</div></div>
            </div>
          </div>
        </div>
        <div><div class="hu-topo-col-title" style="display:flex;justify-content:space-between"><span>成员</span><span>${s.readyPods || 0}/${s.pods || 0}</span></div>
          <div class="hu-topo-card"><div class="t" style="font-weight:400;font-size:12px;color:#5b6b7c;justify-content:space-between"><span>实例</span><span>${s.readyPods || 0}/${s.pods || 0}</span></div>${podMembers || '<div class="hu-empty">暂无成员</div>'}</div>
        </div>
        <div><div class="hu-topo-col-title">占用的算力卡</div>${cardsHtml}</div>
      </div>`, { extra: `<button class="hu-icon-btn" title="刷新" onclick="huReload('wlDetail')">${ICON.refresh}</button>` });
    } else {
      const rows = pods.map((p) => {
        const pa = p.allocated || {};
        const conts = (p.containers || []);
        const contLinks = conts.map((ct) => `<span class="hu-name-link" style="font-weight:400" onclick="go('monitor/workloads/${encodeURIComponent(p.podUid || '')}/containers/${encodeURIComponent(ct.name || '')}')">${esc(ct.name || '--')}</span>`).join('、') || '--';
        const stPair = wlStateInfo(p.status);
        return `<tr>
          <td><span class="hu-name-link" style="font-weight:500">${esc(p.name || '--')}</span></td>
          <td><span class="hu-status ${stPair[1]}"><span class="ic">${stPair[1] === 'ok' ? '✓' : stPair[1] === 'bad' ? '!' : '·'}</span>${esc(stPair[0])}</span></td>
          <td>${p.nodeUid ? `<span class="hu-name-link" onclick="go('monitor/nodes/${encodeURIComponent(p.nodeUid)}')">${esc(p.nodeName || '--')}</span>` : esc(p.nodeName || '--')}</td>
          <td>${allocPillStatic(pa.cardCount, pa.computeCores, pa.memoryMib)}</td>
          <td>${contLinks}</td>
        </tr>`;
      }).join('') || '<tr><td colspan="5"><div class="hu-empty">暂无成员</div></td></tr>';
      body = card('成员', `<div class="hu-table-wrap" style="margin-top:0"><table class="hu-table"><thead><tr><th>实例</th><th>状态</th><th>节点</th><th>算力配置</th><th>容器</th></tr></thead><tbody>${rows}</tbody></table></div>`, { extra: `<button class="hu-icon-btn" title="刷新" onclick="huReload('wlDetail')">${ICON.refresh}</button>` });
    }

    $('view').innerHTML = `<div class="hu-page">
      ${detailHead('monitor/workloads', `${esc(owner.kind || 'Workload')}：${esc(owner.name || '--')}`, label, kindCls, segTabs)}
      ${body}
    </div>`;
  }

  function allocPillStatic(count, cores, memMib) {
    const parts = [];
    if (count != null) parts.push(`${count}`);
    if (cores != null) parts.push(trim2(Number(cores) / 100));
    if (memMib != null && Number(memMib) > 0) parts.push(gib(memMib));
    return `<span class="hu-pill"><span class="pi">${ICON.chip}</span>${parts.map((p) => `<span>${esc(p)}</span>`).join('<span class="sep">·</span>')}</span>`;
  }
  window.huWlDetailView = async (v) => { HU.wlDetail.view = v; await huRerender(); };

  /* =============================== 容器详情 =============================== */
  async function pageMonContainerDetail(force) {
    const parts = S.route.split('/');
    const podUid = decodeURIComponent(parts[2] || '');
    const container = decodeURIComponent(parts[4] || '');
    const key = `${podUid}|${container}`;
    const st = HU.cDetail;
    $('crumb').innerHTML = '控制台 / <b>资源池监控 / 容器详情</b>';
    if (!st.datas[key] || force) {
      const [detail, inv, regs] = await Promise.all([
        huGet('containers/' + encodeURIComponent(podUid) + '/' + encodeURIComponent(container)),
        huGet('overview/inventory').catch(() => null),
        huGet('devices').catch(() => null),
      ]);
      st.datas[key] = { detail, inv, regs };
    }
    const d = st.datas[key];
    const ct = d.detail;
    const [label, kindCls] = wlStateInfo(ct.status);
    const word = vendorWord(ct.vendor);
    const owner = ct.owner || {};
    const shapeText = ct.allocationShape === 'soft' ? 'HAMi-core 模式' : ct.allocationShape === 'whole' ? '整卡' : ct.allocationShape === 'mig' ? 'MIG' : ct.allocationShape === 'template' ? '模板切分' : '';
    const invDevices = ((d.inv && d.inv.devices) || []);
    const invCards = mergeCards(d.inv || {}, d.regs || { list: [] });
    const devList = (ct.devices || []).map((dv) => {
      const id = dv.id;
      const invCard = invCards.find((x) => x.displayId === id || x.detailKey === id || (id.startsWith('HCU-') && x.detailKey === id.replace(/^HCU-/, '')));
      const res = { memoryUsed: dv.allocatedMem, memoryTotal: invCard ? invCard.memoryTotal : null, coreUsed: dv.allocatedCores, coreTotal: invCard ? invCard.coreTotal : 100, vgpuTotal: invCard ? invCard.vgpuTotal : null };
      const mp = res.memoryTotal ? Math.min(100, (Number(res.memoryUsed) / res.memoryTotal) * 100) : 0;
      const cp = res.coreTotal ? Math.min(100, (Number(res.coreUsed) / res.coreTotal) * 100) : 0;
      return `<div class="hu-dev-alloc">
        <div class="hu-dev-alloc-row">${vendorMark(ct.vendor)}<div class="hu-dev-alloc-main"><div class="hu-dev-alloc-title"><b>${esc(invCard ? invCard.model : dv.type || '--')}</b>${shapeText ? `<span class="tag">${esc(shapeText)}</span>` : ''}<span class="muted">${esc(id)}</span></div></div><span class="hu-name-sub">共享 ${ct.allocatedDevices || 1} / ${res.vgpuTotal || '--'}</span></div>
        ${deviceBar('显存', mp, `${trim2(res.memoryUsed / 1024)} GiB / ${res.memoryTotal ? trim2(res.memoryTotal / 1024) : '--'} GiB`)}
        ${deviceBar('算力', cp, `${fmtNum(res.coreUsed)}% / 100%`)}
        <div class="hu-dev-alloc-foot" style="background:#e8f1ff;border-radius:5px;padding:6px 10px;color:#1f4fa8">● ${gib(ct.allocatedMem)}　算力 ${fmtNum(ct.allocatedCores)}%　${esc(ct.namespace || '')} / ${esc(owner.name || '')}　<span style="color:#0052d9">本工作负载</span></div>
      </div>`;
    }).join('');

    if (!st.trend || st.trend.key !== key || st.trend.range !== st.range) {
      const [sMs, eMs] = rangeMs(st);
      const series = await fetchTrends('container', ['compute_utilization_percent', 'memory_utilization_percent'], sMs, eMs, { namespace: ct.namespace || '', pod: ct.appName || '', container: ct.name || container, pod_uid: ct.podUid || podUid });
      st.trend = Object.assign({ key, range: st.range }, series);
    }
    const t = st.trend;
    const NO_MON = '当前时间范围内没有完整的工作负载监控数据';
    const computeTrend = trendCard(`${word} 算力利用率（%）`, [{ name: '算力利用率', color: '#5b8ff9', points: t.compute_utilization_percent || [] }], NO_MON);
    const memTrend = trendCard(`${word} 显存占用率（%）`, [{ name: '显存占用率', color: '#5b8ff9', points: t.memory_utilization_percent || [] }], NO_MON);
    const memLimit = ct.memoryLimitBytes ? `${trim2(Number(ct.memoryLimitBytes) / (1024 ** 3))} GiB` : '--';
    const toGroup = owner.uid ? `monitor/workloads/${encodeURIComponent(owner.uid)}` : '';
    const toNode = ct.nodeUid ? `monitor/nodes/${encodeURIComponent(ct.nodeUid)}` : '';

    $('view').innerHTML = `<div class="hu-page">
      ${detailHead('monitor/workloads', `容器：${esc(ct.appName || '--')} / ${esc(ct.name || '--')}`, label, kindCls)}
      ${card('基本信息', `
        <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-bottom:16px">
          <div class="hu-res-card" style="padding:10px 12px"><div style="font-size:13px;font-weight:500">${esc(ct.namespace || '--')}</div><div class="hu-name-sub">命名空间</div></div>
          <div class="hu-res-card" style="padding:10px 12px"><div style="font-size:13px;font-weight:500">${ct.nodeName ? `<span class="hu-name-link" onclick="go('${toNode}')">${esc(ct.nodeName)}</span>` : '--'}</div><div class="hu-name-sub">所属节点</div></div>
          <div class="hu-res-card" style="padding:10px 12px"><div style="font-size:13px;font-weight:500">${esc(word)} 型号：${esc(ct.devices && ct.devices[0] ? (invCards.find((x) => x.displayId === ct.devices[0].id) || {}).model || ct.devices[0].type || '--' : '--')} × ${ct.allocatedDevices || 1}</div><div class="hu-name-sub">${modelWord(ct.vendor)} 型号</div></div>
          <div class="hu-res-card" style="padding:10px 12px"><div style="font-size:13px;font-weight:500">共 ${ct.allocatedDevices || 1} 张</div><div class="hu-name-sub">关联 GPU</div></div>
        </div>
        <div class="hu-kv-grid">
          ${kv('所属工作负载', owner.name ? `<span class="hu-name-link" onclick="go('${toGroup}')">${esc(owner.kind || '')} / ${esc(owner.name)}</span>` : '--')}
          ${kv('Pod 名称', esc(ct.appName || '--'))}
          ${kv('容器名称', esc(ct.name || '--'))}
          ${kv('镜像', esc((ct.images || []).join(', ') || '--'))}
          ${kv('创建时间', esc(ct.createTime ? huTime(ct.createTime) : '--'))}
          ${kv('切分方式', shapeText ? esc(shapeText) : '--')}
        </div>`)}
      ${card('资源概览', `<div class="hu-res-cards" style="grid-template-columns:repeat(5,minmax(0,1fr))">
        ${resCardMini(ICON.card, String(ct.allocatedDevices != null ? ct.allocatedDevices : '--'), 'GPU 数量', [])}
        ${resCardMini(ICON.core, ct.allocatedCores != null ? trim2(ct.allocatedCores / 100) : '--', '算力限制', [])}
        ${resCardMini(ICON.mem, gib(ct.allocatedMem), '单卡显存', [])}
        ${resCardMini(ICON.core, ct.cpuLimitCores != null ? fmtNum(ct.cpuLimitCores) + ' Core' : '--', 'CPU 限制', [])}
        ${resCardMini(ICON.mem, memLimit, '内存限制', [])}
      </div>`)}
      ${card('切分与占用', `<div style="display:flex;flex-direction:column;gap:10px">${devList || '<div class="hu-empty">暂无设备分配信息</div>'}</div>`)}
      ${timeBar('cDetail', st)}
      <div class="hu-trend-grid">${computeTrend}${memTrend}</div>
    </div>`;
  }

  /* 覆盖 app.js 中旧版监控页引用 */
  Object.assign(PAGES, {
    'monitor/overview': pageMonOverview,
    'monitor/nodes': pageMonNodes,
    'monitor/accelerators': pageMonAccelerators,
    'monitor/workloads': pageMonWorkloads,
  });
  window.pageMonNodeDetail = pageMonNodeDetail;
  window.pageMonAccDetail = pageMonAccDetail;
  window.pageMonWorkloadDetail = pageMonWorkloadDetail;
  window.pageMonContainerDetail = pageMonContainerDetail;
})();
