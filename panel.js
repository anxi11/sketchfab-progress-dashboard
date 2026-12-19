'use strict';
const el = id => document.getElementById(id);
const set = (id, v) => { const n = el(id); if (n) n.textContent = v; };
const fmtInt = new Intl.NumberFormat('zh-CN');
const fmtFull = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const fmtHMS = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const fmtHH = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

const n = x => Number.isFinite(x) ? fmtInt.format(Math.round(x)) : '—';
const f1 = x => Number.isFinite(x) ? x.toFixed(1) : '—';
const f2 = x => Number.isFinite(x) ? x.toFixed(2) : '—';
const fmtTime = sec => Number.isFinite(sec) && sec > 0 ? fmtFull.format(sec * 1000).replaceAll('/', '-') : '—';
const fmtClock = sec => Number.isFinite(sec) && sec > 0 ? fmtHMS.format(sec * 1000) : '—';
const fmtHour = sec => Number.isFinite(sec) && sec > 0 ? fmtHH.format(sec * 1000) : '—';
const fmtBytes = b => {
  if (!Number.isFinite(b)) return '—';
  for (const [s, u] of [[1e12, 'TB'], [1e9, 'GB'], [1e6, 'MB'], [1e3, 'KB']]) {
    if (b >= s) return `${(b / s).toFixed(2)} ${u}`;
  }
  return `${Math.round(b)} B`;
};
const fmtRemain = targetEpoch => {
  if (!Number.isFinite(targetEpoch) || targetEpoch <= 0) return '';
  const diff = Math.ceil(targetEpoch - Date.now() / 1000);
  if (diff <= 0) return '已到期';
  const h = Math.floor(diff / 3600);
  const m = Math.floor((diff % 3600) / 60);
  const s = diff % 60;
  if (h > 0) return `剩 ${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
  if (m > 0) return `剩 ${m}m ${String(s).padStart(2, '0')}s`;
  return `剩 ${s}s`;
};

const isLocal = location.hostname === '127.0.0.1' || location.hostname === 'localhost';
const REFRESH_MS = 15000;

let sample = null;
let rtKey = '5m';
let rangeHours = 1;
let chartMode = 'official';
let selectedBar = 23;
let acctFilter = 'all';
let acctSort = 'today_desc';
let acctSearch = '';
let fetching = false;
let lastPoll = 0;

const STATUS_LABEL = {
  leased: '已占用',
  ready: '就绪',
  local429: '429 冷却',
  spacing: '间隔等待',
  other_wait: '全池等待',
  disabled: '禁用',
};

function setBadge(id, text, cls) {
  const node = el(id);
  if (!node) return;
  node.textContent = text;
  node.className = 'badge' + (cls ? ' ' + cls : '');
}

// Lanes are process locks, not evidence that a request can start right now.
function updateLaneStates() {
  if (!sample) return;
  const lanes = sample.job?.lanes || {};
  const q = sample.queue?.capture || {};
  const now = Date.now() / 1000;
  const epoch = v => typeof v === 'string' ? Date.parse(v) / 1000 : v;
  const stale = !sample.generated_at || now - sample.generated_at > (isLocal ? 90 : 660);
  function lane(id, title, key, reason, deadline, recovering = false) {
    const live = lanes[id];
    const timed = Number.isFinite(deadline) && deadline > 0;
    const expired = timed && deadline <= now;
    const tag = !live ? '停止' : expired ? '待新快照' : reason || (recovering ? '逐步恢复' : '运行中');
    const text = stale ? '快照过期' : tag;
    setBadge(`lane-${id}`, `${title} ${text}`, text === '运行中' ? 'ok' : 'warn');
    const msg = el(`rt-${key}-wait`);
    if (!msg) return;
    const until = timed ? `至 ${fmtTime(deadline)}` : '';
    msg.textContent = !live ? '快照时进程未运行' : reason
      ? `${reason}${until}${expired ? ' · 已到期，待新快照确认' : timed ? ' · ' + fmtRemain(deadline) : ''}`
      : recovering ? '429 后逐步恢复，正在控制请求频率' : '';
    msg.hidden = !msg.textContent;
  }
  const global = sample.pool?.global_429_until;
  lane('official', '官方', 'off', global ? '全池 429 冷却' : '', global);
  const rate = epoch(q.rate_until);
  const transport = epoch(q.transport_pause_until);
  const reasons = {
    rate_wait: '429 冷却', transport_wait: '网络或服务暂停', disk_wait: '等待磁盘空间',
    memory_wait: '等待内存', pressure_wait: '等待系统负载降低',
    waiting_for_public_candidates: '等待候选', waiting_for_public_role_candidates: '等待候选',
    stopped: '停止', paused: '暂停',
  };
  const reason = reasons[q.status] || '';
  lane('capture', '抓取', 'cap', reason,
    q.status === 'rate_wait' ? rate : q.status === 'transport_wait' ? transport : null, q.recovering);
  setBadge('lane-catalog', stale ? '补货 快照过期' : lanes.catalog ? '补货 运行中' : '补货 停止', !stale && lanes.catalog ? 'ok' : 'warn');
}

function renderHeader() {
  updateLaneStates();
  set('subtitle', `官方下载、公开预览抓取与 ${n(sample.pool?.total)} 个账号的每日下载及冷却状态。`);
  const d = sample.queue?.disk;
  if (d) {
    const freeStr = d.free_gb >= 1000 ? `${(d.free_gb / 1000).toFixed(1)} TB` : `${d.free_gb} GB`;
    setBadge('disk-badge', `可用 ${freeStr}`, d.used_pct < 90 ? 'ok' : 'warn');
  }
  refreshClock();
  set('refresh-info', isLocal
    ? '北京时间 · 每 15 秒检查更新'
    : '北京时间 · 约 6–7 分钟同步 · 临近更新每 15 秒检查');
}

function refreshClock() {
  if (!sample) return;
  const ageSec = Math.max(0, Math.round(Date.now() / 1000 - (sample.generated_at || 0)));
  set('updated', `快照时间：${fmtTime(sample.generated_at)}（${ageSec < 90 ? ageSec + ' 秒前' : Math.round(ageSec / 60) + ' 分钟前'}）`);
}

function renderRealtime() {
  const w = sample.realtime?.[rtKey] || sample.rolling;
  const off = w?.official || {};
  const cmp = w?.complete || {};
  const prt = w?.partial || {};
  const qOff = sample.queue?.official || {};
  const qCap = sample.queue?.capture || {};

  set('rt-off-rate', `${n(off.per_hour)} 件/h`);
  set('rt-off-detail', `窗口内 ${n(off.count)} 件 · ${fmtBytes(off.bytes)} · ${f2(off.mb_per_s)} MB/s`);
  const ws = qOff.workers || {};
  set('rt-off-slots', `传输中 ${n(qOff.active_transfers)}/${n(qOff.slots)} · 连接中 ${n(ws.starting_transfer || 0)} · 待命 ${n(ws.standby || 0)}`);
  set('rt-off-phases', `申请地址 ${n(ws.requesting_archive || 0)} · 等账号 ${n(ws.waiting_for_accounts || 0)} · 队列 ${n(qOff.ready)}`);

  const capCnt = (cmp.count || 0) + (prt.count || 0);
  set('rt-cap-rate', `${n(w?.preview_per_hour)} 件/h`);
  set('rt-cap-detail', `窗口内 ${n(capCnt)} 件（完整 ${n(cmp.count)} / 部分 ${n(prt.count)}）· ${f2(w?.preview_mb_per_s)} MB/s`);
  set('rt-cap-slots', `抓取槽 ${n(qCap.active)}/${n(qCap.slots)} · 队列 ${n(qCap.queued)} · 累计完整 ${n(qCap.complete_total)}`);

  const td = sample.today || {};
  const tdOff = td.official || {};
  const tdCap = (td.complete?.count || 0) + (td.partial?.count || 0);
  const tdBytes = (tdOff.bytes || 0) + (td.complete?.bytes || 0) + (td.partial?.bytes || 0);
  set('today-title', `今日累计（${sample.pool?.day_beijing || '北京时间'}）`);
  set('today-num', `${n((tdOff.count || 0) + tdCap)} 件`);
  set('today-detail', `官方 ${n(tdOff.count)} 件 · 抓取 ${n(tdCap)} 件（完整 ${n(td.complete?.count)}）`);
  set('today-bytes', `合计落盘 ${fmtBytes(tdBytes)} · 可识别 Mesh ${n(td.mesh_unique)}`);

  const p = sample.pool || {};
  const st = p.statuses || {};
  const cooling = (st.local429 || 0) + (st.other_wait || 0);
  set('pool-429-num', `${n(cooling)} / ${n(p.total)}`);
  set('pool-429-detail', `已占用 ${n(st.leased || 0)} · 就绪 ${n(st.ready || 0)} · 间隔 ${n(st.spacing || 0)} · 禁用 ${n(st.disabled || 0)}`);
  updatePoolCountdowns();
}

function updatePoolCountdowns() {
  if (!sample) return;
  const p = sample.pool || {};
  if (p.global_429_until && p.global_429_until > Date.now() / 1000) {
    set('pool-429-next', `全池冷却至 ${fmtClock(p.global_429_until)}（${fmtRemain(p.global_429_until)}）`);
    set('global-429', `${fmtClock(p.global_429_until)}（${fmtRemain(p.global_429_until)}）`);
  } else if (p.global_429_until) {
    set('pool-429-next', '全池等待已到期，待新快照确认');
    set('global-429', '已到期，待新快照确认');
  } else if (p.next_local && p.next_local > Date.now() / 1000) {
    set('pool-429-next', `最早恢复 ${fmtClock(p.next_local)}（${fmtRemain(p.next_local)}）· 今日 429 共 ${n(p.today_429)} 次`);
    set('global-429', '无全池等待');
  } else {
    set('pool-429-next', `当前无 429 冷却 · 账号今日合计下载 ${n(p.today_completed)} 件`);
    set('global-429', '无全池等待');
  }
}

function renderRangeAndChart() {
  const win = sample.ranges?.[rangeHours - 1] || sample.rolling;
  if (win) {
    const capCnt = (win.complete?.count || 0) + (win.partial?.count || 0);
    const totalBytes = (win.official?.bytes || 0) + (win.complete?.bytes || 0) + (win.partial?.bytes || 0);
    set(
      'range-summary',
      `近 ${rangeHours} 小时：官方 ${n(win.official?.count)} 件（${n(win.official?.per_hour)} 件/h）· 抓取 ${n(capCnt)} 件（完整 ${n(win.complete?.count)} / 部分 ${n(win.partial?.count)}，${n(win.preview_per_hour)} 件/h）· 落盘 ${fmtBytes(totalBytes)}（${f2(win.total_mb_per_s)} MB/s）`,
    );
  }
  const hours = sample.aligned_hours || [];
  const plotEl = el('plot');
  const axisEl = el('axis');
  const legendEl = el('legend');
  plotEl.textContent = '';
  axisEl.textContent = '';

  const vals = hours.map(h => chartMode === 'official'
    ? (h.official?.count || 0)
    : ((h.complete?.count || 0) + (h.partial?.count || 0)));
  const maxVal = Math.max(1, ...vals);

  hours.forEach((h, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'bar';
    btn.setAttribute('aria-pressed', String(idx === selectedBar));
    btn.title = `${fmtHour(h.start)}-${fmtHour(h.end)}`;
    if (chartMode === 'official') {
      const i = document.createElement('i');
      i.className = 'arch';
      const pct = ((h.official?.count || 0) / maxVal) * 100;
      i.style.setProperty('--h', pct > 0 ? `${Math.max(3, pct)}%` : '0%');
      btn.appendChild(i);
    } else {
      const p1 = ((h.complete?.count || 0) / maxVal) * 100;
      const p2 = ((h.partial?.count || 0) / maxVal) * 100;
      const i1 = document.createElement('i');
      i1.className = 'pass';
      i1.style.setProperty('--h', p1 > 0 ? `${Math.max(2, p1)}%` : '0%');
      const i2 = document.createElement('i');
      i2.className = 'part';
      i2.style.setProperty('--h', p2 > 0 ? `${Math.max(2, p2)}%` : '0%');
      btn.append(i1, i2);
    }
    btn.addEventListener('click', () => {
      selectedBar = idx;
      renderRangeAndChart();
    });
    plotEl.appendChild(btn);
  });

  [0, 4, 8, 12, 16, 20, 23].forEach(idx => {
    if (hours[idx]) {
      const sp = document.createElement('span');
      sp.textContent = fmtHour(hours[idx].start);
      axisEl.appendChild(sp);
    }
  });

  legendEl.innerHTML = chartMode === 'official'
    ? '<span><i class="arch"></i>官方下载完成</span>'
    : '<span><i class="pass"></i>抓取完整 (complete)</span><span><i class="part"></i>抓取部分 (partial)</span>';

  const sel = hours[selectedBar];
  if (sel) {
    const capCnt = (sel.complete?.count || 0) + (sel.partial?.count || 0);
    set(
      'chart-detail',
      `${fmtHour(sel.start)}–${fmtHour(sel.end)}：官方 ${n(sel.official?.count)} 件（${fmtBytes(sel.official?.bytes)}）· 抓取 ${n(capCnt)} 件（完整 ${n(sel.complete?.count)} / 部分 ${n(sel.partial?.count)}，${fmtBytes((sel.complete?.bytes || 0) + (sel.partial?.bytes || 0))}）`,
    );
  }
}

function renderDiagnostics() {
  const p = sample.pool || {};
  const http = sample.http || {};
  const qOff = sample.queue?.official || {};
  const qCap = sample.queue?.capture || {};

  set('pool-observed', `账号状态更新于 ${fmtClock(p.observed)}`);
  set('provider-429', `${n(p.provider_accounts || 0)} 个`);
  const apiResp = http.api?.responses || 0;
  const api429 = http.api?.rate_429 || 0;
  const pct = apiResp > 0 ? `（${(api429 * 100 / apiResp).toFixed(1)}%）` : '';
  set('recent-api-429', `${n(api429)} / ${n(apiResp)}${pct}`);

  const c = http.capture;
  set('recent-cap-429', c
    ? `响应 ${n(c.response_429)} · 本地等待 ${n(c.local_rate_wait)}${c.unknown_429 ? ' · 未分类 ' + n(c.unknown_429) : ''}`
    : '暂无分类数据');
  const aLat = http.api?.latency;
  set('api-latency', aLat ? `${f2(aLat.p50)}s / ${f2(aLat.p95)}s（n=${n(aLat.n)}）` : '暂无样本');
  const cLat = http.archive?.latency;
  set('cdn-latency', cLat ? `${f2(cLat.p50)}s / ${f2(cLat.p95)}s（429=${n(http.archive?.rate_429 || 0)}）` : '暂无样本');

  set('off-queue', `${n(qOff.ready)} / ${n(qOff.retry)} / ${n(qOff.complete_total)}`);
  set('cap-queue', `${n(qCap.queued)} / ${n(qCap.retry)} / ${n((qCap.complete_total || 0) + (qCap.partial_total || 0))}`);

  const iss = sample.diagnostics?.archive_issues || {};
  const topIss = Object.entries(iss).sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([k, v]) => `${k}:${v}`).join(' · ');
  set('issues-summary', topIss || '无明显异常');
}

function renderAccounts() {
  const all = sample.accounts || [];
  const p = sample.pool || {};
  const avg = all.length ? (p.today_completed || 0) / all.length : 0;
  set(
    'acct-summary',
    `日期 ${p.day_beijing || '—'} · ${n(p.total ?? all.length)} 个账号今日合计下载 ${n(p.today_completed)} 件（均值 ${f1(avg)} 件/号）· 今日 429 共 ${n(p.today_429)} 次`,
  );

  // Update filter button counts
  const counts = {
    all: all.length,
    local429: all.filter(a => a.status === 'local429').length,
    leased: all.filter(a => a.status === 'leased').length,
    ready: all.filter(a => a.status === 'ready').length,
    active_today: all.filter(a => (a.today || 0) > 0).length,
    disabled: all.filter(a => a.status === 'disabled').length,
  };
  const labels = { all: '全部', local429: '429 冷却', leased: '已占用', ready: '就绪', active_today: '今日有产出', disabled: '禁用' };
  el('acct-filter').querySelectorAll('button[data-filter]').forEach(btn => {
    const k = btn.dataset.filter;
    btn.textContent = `${labels[k]} (${counts[k] ?? 0})`;
    btn.setAttribute('aria-pressed', String(k === acctFilter));
  });

  const q = acctSearch.trim().toLowerCase();
  let rows = all.filter(a => {
    if (acctFilter === 'active_today' && !(a.today > 0)) return false;
    else if (acctFilter !== 'all' && acctFilter !== 'active_today' && a.status !== acctFilter) return false;
    if (q && !a.alias.toLowerCase().includes(q)) return false;
    return true;
  });

  const maxToday = Math.max(1, ...all.map(a => a.today || 0));
  rows.sort((a, b) => {
    if (acctSort === 'today_desc') return (b.today - a.today) || (b.total - a.total) || a.alias.localeCompare(b.alias);
    if (acctSort === 'recover_asc') {
      const ra = a.recover_at || 9e12;
      const rb = b.recover_at || 9e12;
      return (ra - rb) || (b.today_429 - a.today_429) || a.alias.localeCompare(b.alias);
    }
    if (acctSort === 'today_429_desc') return (b.today_429 - a.today_429) || (b.consec_429 - a.consec_429) || a.alias.localeCompare(b.alias);
    if (acctSort === 'total_desc') return (b.total - a.total) || a.alias.localeCompare(b.alias);
    return a.alias.localeCompare(b.alias);
  });

  const tbody = el('acct-tbody');
  tbody.textContent = '';
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.textContent = '没有匹配的账号';
    td.style.textAlign = 'center';
    td.style.color = '#586578';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  const frag = document.createDocumentFragment();
  rows.forEach(a => {
    const tr = document.createElement('tr');

    const tdAlias = document.createElement('td');
    tdAlias.className = 'alias-cell';
    tdAlias.textContent = a.alias;

    const tdStatus = document.createElement('td');
    const pill = document.createElement('span');
    pill.className = 'pill ' + a.status;
    pill.textContent = STATUS_LABEL[a.status] || a.status;
    tdStatus.appendChild(pill);
    if (a.disabled_reason) {
      const sp = document.createElement('span');
      sp.className = 'tag-loc';
      sp.textContent = a.disabled_reason;
      tdStatus.appendChild(sp);
    }

    const tdToday = document.createElement('td');
    tdToday.className = 'num';
    const wrap = document.createElement('span');
    wrap.className = 'bar-cell';
    const numEl = document.createElement('strong');
    numEl.textContent = n(a.today);
    const track = document.createElement('span');
    track.className = 'mini-track';
    const fill = document.createElement('span');
    fill.className = 'mini-fill';
    fill.style.width = `${Math.round(((a.today || 0) / maxToday) * 100)}%`;
    track.appendChild(fill);
    wrap.append(numEl, track);
    tdToday.appendChild(wrap);

    const tdHist = document.createElement('td');
    tdHist.className = 'num';
    tdHist.textContent = `${n(a.yesterday)} / ${n(a.total)}`;

    const tdRec = document.createElement('td');
    if (a.recover_at) {
      const clk = document.createElement('span');
      clk.textContent = fmtClock(a.recover_at);
      const cd = document.createElement('span');
      cd.className = 'countdown';
      cd.dataset.recover = String(a.recover_at);
      const rem = fmtRemain(a.recover_at);
      cd.textContent = rem;
      if (rem === '已到期') cd.classList.add('done');
      const tag = document.createElement('span');
      tag.className = a.provider_wait ? 'tag-prov' : 'tag-loc';
      tag.textContent = a.provider_wait ? '平台' : '本地';
      tdRec.append(clk, cd, tag);
    } else {
      tdRec.textContent = a.last_429_at ? `上次 ${fmtClock(a.last_429_at)}` : '—';
      tdRec.style.color = '#7a8799';
    }

    const td429 = document.createElement('td');
    td429.className = 'num';
    td429.textContent = `${n(a.today_429)} / ${n(a.consec_429)}`;

    const tdLast = document.createElement('td');
    tdLast.textContent = a.last_status ? `HTTP ${a.last_status} · ${a.last_ep || ''}` : '—';
    tdLast.style.color = a.last_status === 429 ? '#9a5412' : (a.last_status === 401 ? '#b43232' : '#586578');

    tr.append(tdAlias, tdStatus, tdToday, tdHist, tdRec, td429, tdLast);
    frag.appendChild(tr);
  });
  tbody.appendChild(frag);
}

function tickCountdowns() {
  if (document.hidden) return;
  refreshClock();
  updateLaneStates();
  updatePoolCountdowns();
  document.querySelectorAll('.countdown[data-recover]').forEach(node => {
    const target = Number(node.dataset.recover);
    const rem = fmtRemain(target);
    node.textContent = rem;
    node.classList.toggle('done', rem === '已到期');
  });
}

function renderAssetTotals() {
  const sec = el('totals-section');
  const a = sample?.assets;
  if (!sec || !a) { if (sec) sec.hidden = true; return; }
  sec.hidden = false;
  const all = a.combined || {};
  const st = a.storage || {};
  const h1 = a.h100 || {};

  set('tot-all-num', `${n(all.total)} 件`);
  set('tot-all-detail', `官方合计 ${n(all.official)} 件 · 抓取合计 ${n(all.capture)} 件`);
  const allComp = (st.official || 0) + (st.capture_complete || 0) + (h1.official || 0) + (h1.capture_complete || 0) - (h1.overlap_official_capture || 0);
  set('tot-all-sub', `其中完整资产约 ${n(Math.max(0, allComp))} 件 · 跨机去重`);

  set('tot-storage-num', `${n(st.total)} 件`);
  set('tot-storage-detail', `官方 ${n(st.official)} 件 · 抓取 ${n(st.capture)} 件`);
  set('tot-storage-sub', `抓取完整 ${n(st.capture_complete)} · 部分 ${n(st.capture_partial)}（实时更新）`);

  set('tot-h100-num', `${n(h1.total)} 件`);
  set('tot-h100-detail', `官方 ${n(h1.official)} 件 · 抓取 ${n(h1.capture)} 件`);
  const h1Meta = [
    h1.overlap_official_capture ? `官方与抓取重叠 ${n(h1.overlap_official_capture)}` : '',
    h1.as_of ? `${h1.as_of} 核账基线` : '停采固定基线',
  ].filter(Boolean).join(' · ');
  set('tot-h100-sub', h1Meta);
}

function renderAll() {
  el('content').hidden = false;
  el('warning').hidden = true;
  renderHeader();
  renderRealtime();
  renderAssetTotals();
  renderRangeAndChart();
  renderDiagnostics();
  renderAccounts();
}

async function loadSnapshot() {
  if (fetching || document.hidden) return;
  fetching = true;
  lastPoll = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  const btn = el('reload');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch(`./snapshot.json?t=${lastPoll}`, { cache: 'no-store', signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (!data || data.schema !== 2 || !Number.isFinite(data.generated_at) || data.generated_at <= 0) throw new Error('快照格式不兼容');
    // An edge cache may briefly lag the last snapshot already shown.
    if (sample && data.generated_at <= sample.generated_at) {
      if (data.generated_at === sample.generated_at) el('warning').hidden = true;
      return;
    }
    const previous = sample;
    sample = data;
    try { renderAll(); } catch (err) { sample = previous; throw err; }
  } catch (err) {
    const w = el('warning');
    w.textContent = `无法读取监控快照：${err.message}`;
    w.hidden = false;
  } finally {
    clearTimeout(timer);
    fetching = false;
    if (btn) btn.disabled = false;
  }
}

el('reload').addEventListener('click', loadSnapshot);
el('rt-switch').addEventListener('click', e => {
  const b = e.target.closest('button[data-rt]');
  if (!b) return;
  rtKey = b.dataset.rt;
  el('rt-switch').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
  if (sample) renderRealtime();
});
el('range-switch').addEventListener('click', e => {
  const b = e.target.closest('button[data-hours]');
  if (!b) return;
  rangeHours = Number(b.dataset.hours);
  el('range-switch').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
  if (sample) renderRangeAndChart();
});
el('official-chart').addEventListener('click', () => {
  chartMode = 'official';
  el('official-chart').setAttribute('aria-pressed', 'true');
  el('preview-chart').setAttribute('aria-pressed', 'false');
  if (sample) renderRangeAndChart();
});
el('preview-chart').addEventListener('click', () => {
  chartMode = 'preview';
  el('official-chart').setAttribute('aria-pressed', 'false');
  el('preview-chart').setAttribute('aria-pressed', 'true');
  if (sample) renderRangeAndChart();
});
el('acct-filter').addEventListener('click', e => {
  const b = e.target.closest('button[data-filter]');
  if (!b) return;
  acctFilter = b.dataset.filter;
  if (sample) renderAccounts();
});
el('acct-search').addEventListener('input', e => {
  acctSearch = e.target.value;
  if (sample) renderAccounts();
});
el('acct-sort').addEventListener('change', e => {
  acctSort = e.target.value;
  if (sample) renderAccounts();
});

loadSnapshot();
setInterval(() => {
  if (document.hidden) return;
  // Pages updates are minutes apart. Poll faster only near the next publication.
  const age = Date.now() / 1000 - (sample?.generated_at || 0);
  if (!isLocal && age >= 0 && age < 330 && Date.now() - lastPoll < 59000) return;
  loadSnapshot();
}, REFRESH_MS);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { tickCountdowns(); loadSnapshot(); }
});
setInterval(tickCountdowns, 1000);
