// TokenGuard dashboard. Reads /admin/stats with the admin token the user types in.
// The token lives in sessionStorage only (gone when the tab closes). Every value is written with
// textContent or SVG attributes (never as HTML), so data cannot inject markup.
'use strict';

(function () {
  const TOKEN_KEY = 'tokenguard.adminToken';
  const SVG = 'http://www.w3.org/2000/svg';
  const $ = (id) => document.getElementById(id);

  const int = new Intl.NumberFormat('en-US');
  const pct = (x) => `${(x * 100).toFixed(x > 0 && x < 0.001 ? 2 : 1)}%`;
  const usd = (x) => (x >= 1 || x === 0 ? `$${x.toFixed(2)}` : `$${x.toPrecision(3)}`);
  const plural = (n, word) => `${int.format(n)} ${word}${n === 1 ? '' : 's'}`;
  const ms = (x) => `${int.format(Math.round(x))} ms`;
  const bucketName = (s) => (s >= 86400 ? 'day' : s >= 3600 ? `${s / 3600} h` : `${s / 60} min`);

  function setStatus(text, isError) {
    $('status').textContent = text;
    $('status').className = isError ? 'error' : '';
  }

  function rows(tbodyId, data, cells) {
    const body = $(tbodyId);
    body.replaceChildren();
    if (data.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.className = 'empty';
      td.colSpan = 5;
      td.textContent = 'No data in this range';
      tr.append(td);
      body.append(tr);
      return;
    }
    for (const item of data) {
      const tr = document.createElement('tr');
      for (const value of cells(item)) {
        const td = document.createElement('td');
        td.textContent = value;
        tr.append(td);
      }
      body.append(tr);
    }
  }

  function el(name, attrs) {
    const node = document.createElementNS(SVG, name);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  }

  /** Bar path with 4px rounded top corners, anchored to the baseline. */
  function barPath(x, y, w, h) {
    const r = Math.min(4, w / 2, h);
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  }

  /** A round tick step (1, 2, 5 × 10^n) so four steps cover v. */
  function niceStep(v) {
    if (v <= 0) return 1;
    const raw = v / 4;
    const p = 10 ** Math.floor(Math.log10(raw));
    return Math.max(1, [1, 2, 5, 10].map((m) => m * p).find((m) => m >= raw));
  }

  function drawTimeline(stats) {
    const plot = $('plot');
    const tooltip = $('tooltip');
    plot.replaceChildren();
    const width = Math.max(320, plot.clientWidth);
    const height = 220;
    const left = 44;
    const bottom = 22;
    const points = stats.timeline;
    const step = niceStep(Math.max(0, ...points.map((p) => p.requests)));
    const max = step * 4;
    const svg = el('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `Requests per ${bucketName(stats.bucket_seconds)}` });
    const plotH = height - bottom - 8;
    const y = (v) => 8 + plotH - (v / max) * plotH;

    for (let i = 0; i <= 4; i++) {
      const v = step * i;
      svg.append(el('line', { class: 'grid', x1: left, x2: width, y1: y(v), y2: y(v) }));
      const label = el('text', { class: 'axis', x: left - 6, y: y(v) + 4, 'text-anchor': 'end' });
      label.textContent = int.format(Math.round(v));
      svg.append(label);
    }

    const slot = (width - left) / Math.max(1, points.length);
    const gap = Math.min(2, slot / 4);
    const fmt = new Intl.DateTimeFormat(undefined, stats.bucket_seconds >= 86400 ? { month: 'short', day: 'numeric' } : { hour: '2-digit', minute: '2-digit' });
    const every = Math.ceil(points.length / 8);
    points.forEach((p, i) => {
      const x = left + i * slot;
      const hit = el('rect', { class: 'hit', x, y: 8, width: slot, height: plotH });
      const h = (p.requests / max) * plotH;
      const bar = el('path', { class: 'bar', d: p.requests > 0 ? barPath(x + gap / 2, y(p.requests), Math.max(1, slot - gap), h) : '' });
      hit.addEventListener('mouseenter', () => {
        bar.classList.add('active');
        tooltip.hidden = false;
        tooltip.textContent = `${new Date(p.start).toLocaleString()} · ${int.format(p.requests)} requests · ${int.format(p.errors)} errors · ${int.format(p.cache_hits)} cache hits · ${usd(p.cost_usd)}`;
        const box = plot.getBoundingClientRect();
        const scale = box.width / width;
        tooltip.style.left = `${Math.min(box.width - tooltip.offsetWidth, Math.max(0, (x + slot / 2) * scale - tooltip.offsetWidth / 2)) + 16}px`;
        tooltip.style.top = `${Math.max(0, y(p.requests) * scale - 8)}px`;
      });
      hit.addEventListener('mouseleave', () => {
        bar.classList.remove('active');
        tooltip.hidden = true;
      });
      svg.append(hit, bar);
      if (i % every === 0) {
        const label = el('text', { class: 'axis', x: x + slot / 2, y: height - 6, 'text-anchor': 'middle' });
        label.textContent = fmt.format(new Date(p.start));
        svg.append(label);
      }
    });
    plot.append(svg);
  }

  function render(s) {
    const t = s.totals;
    $('t-requests').textContent = int.format(t.requests);
    $('t-tokens').textContent = `${int.format(t.prompt_tokens)} in · ${int.format(t.completion_tokens)} out tokens`;
    $('t-errors').textContent = pct(t.error_rate);
    $('t-errors-sub').textContent = `${plural(t.errors, 'error')} · ${int.format(t.rejected)} rejected · ${plural(t.fallbacks, 'fallback')}`;
    $('t-cache').textContent = pct(t.cache_hit_rate);
    $('t-cache-sub').textContent = `${int.format(t.cache_hits_exact)} exact · ${int.format(t.cache_hits_semantic)} semantic of ${int.format(t.cache_lookups)} lookups`;
    $('t-cost').textContent = usd(t.cost_usd);
    $('t-saved').textContent = `${usd(t.cost_saved_usd)} saved by the cache`;
    $('t-latency').textContent = `${ms(s.latency_ms.p50)} / ${ms(s.latency_ms.p95)} / ${ms(s.latency_ms.p99)}`;
    $('t-overhead').textContent = `${ms(s.overhead_ms.p50)} / ${ms(s.overhead_ms.p95)} / ${ms(s.overhead_ms.p99)}`;
    $('bucket').textContent = bucketName(s.bucket_seconds);

    rows('providers', s.providers, (p) => [p.provider, int.format(p.requests), int.format(p.errors), pct(p.error_rate)]);
    rows('models', s.models, (m) => [m.model, int.format(m.requests), usd(m.cost_usd)]);
    const tierTotal = s.route_tiers.reduce((sum, r) => sum + r.requests, 0);
    rows('tiers', s.route_tiers, (r) => [r.tier, int.format(r.requests), pct(r.requests / tierTotal)]);
    rows('pii', Object.entries(s.pii).sort((a, b) => b[1] - a[1]), ([type, n]) => [type, int.format(n)]);
    rows('timeline', s.timeline.filter((p) => p.requests > 0), (p) => [new Date(p.start).toLocaleString(), int.format(p.requests), int.format(p.errors), int.format(p.cache_hits), usd(p.cost_usd)]);

    $('report').hidden = false;
    drawTimeline(s);
  }

  async function load() {
    const token = $('token').value.trim();
    if (!token) return;
    sessionStorage.setItem(TOKEN_KEY, token);
    const to = Date.now();
    const params = new URLSearchParams({ from: String(to - Number($('range').value)), to: String(to) });
    const tenant = $('tenant').value.trim();
    if (tenant) params.set('tenant_id', tenant);
    setStatus('Loading…', false);
    try {
      const res = await fetch(`/admin/stats?${params}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' });
      const body = await res.json();
      if (!res.ok) {
        setStatus(body && body.error ? body.error.message : `Request failed (${res.status})`, true);
        if (res.status === 401) sessionStorage.removeItem(TOKEN_KEY);
        return;
      }
      render(body);
      setStatus(`${tenant ? `Tenant ${tenant}` : 'All tenants'} · ${new Date(body.from).toLocaleString()} – ${new Date(body.to).toLocaleString()}`, false);
    } catch {
      setStatus('Could not reach the gateway.', true);
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    $('token').value = sessionStorage.getItem(TOKEN_KEY) || '';
    $('controls').addEventListener('submit', (e) => {
      e.preventDefault();
      load();
    });
    $('forget').addEventListener('click', () => {
      sessionStorage.removeItem(TOKEN_KEY);
      $('token').value = '';
      $('report').hidden = true;
      setStatus('Token forgotten.', false);
    });
    if ($('token').value) load();
  });
})();
