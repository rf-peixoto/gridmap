/* GridMap player view: sees only what the server sends, moves own token by dragging or clicking. */
(() => {
'use strict';
const { key, geom, tracePoly, drawMarker, renderScene, makeViewport, MARKER_BY_ID, MARKER_TYPES, doorOnEdge, findPath, drawPing } = GridCore;
const PID = document.body.dataset.playerId;
const $ = id => document.getElementById(id);
const canvas = $('map'), ctx2d = canvas.getContext('2d'), wrap = $('canvas-wrap');
const scene = document.createElement('canvas'), sctx = scene.getContext('2d');
const mini = document.createElement('canvas'), mctx = mini.getContext('2d');
const S = { st: null, map: null, explored: new Set(), hover: null, drag: null, spaceDown: false, busy: false, legend: true,
            fitted: false, lastMapId: null, sceneDirty: true, sceneZoom: 1, frame: null, version: null, pathCache: null, ghost: null, rollsSig: '', pingFrame: null, lastTap: 0 };
const vp = makeViewport(canvas, wrap, $('minimap'), () => S.map);
$('minimap').addEventListener('minimap-move', requestDraw);

async function post(path, body) {
  const res = await fetch(`/api/p/${PID}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { location.reload(); throw new Error('session'); }
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
function status(t, ms) { $('p-status').textContent = t; if (ms) setTimeout(() => { if ($('p-status').textContent === t) $('p-status').textContent = ''; }, ms); }

// ---------------------------------------------------------------- state
function applyState(st) {
  S.st = st; S.version = st.version; S.ghost = null; S.pathCache = null; if (st.now) S.clockSkew = Date.now() / 1000 - st.now;
  $('p-name').textContent = st.player.name;
  if (st.rolls) renderRolls(st.rolls);
  if (!st.map) { S.map = null; $('p-map').textContent = ''; $('p-help').textContent = 'The game master has not placed you on a map yet. This page updates on its own.'; renderActions(); invalidate(); return; }
  $('p-map').textContent = st.map.name;
  $('p-help').textContent = st.player.token ? 'Drag your token, or click any room you can reach. Doors on your cell can be opened below or by clicking them.' : 'Waiting for the game master to place your token.';
  const m = st.map;
  S.map = { gridType: m.gridType, width: m.width, height: m.height, cellSize: m.cellSize,
    settings: { colors: m.settings.colors, showGrid: m.settings.showGrid },
    data: { cells: m.cells, markers: m.markers, rooms: [] } };
  S.explored = new Set(Object.keys(m.cells).filter(k => m.cells[k].vis === 'full'));
  if (!S.fitted || S.lastMapId !== m.id) { vp.fit(); S.fitted = true; S.lastMapId = m.id; }
  renderActions(); renderLegend(); invalidate();
}
function token() { return S.ghost || (S.st && S.st.player.token); }
function view() {
  const tokens = (S.st.others || []).map(o => ({ ...o, me: false }));
  const t = token();
  if (t) tokens.push({ c: t.c, r: t.r, color: S.st.player.color, name: S.st.player.name, me: true, hp: S.st.player.hp, hpMax: S.st.player.hpMax });
  return { mode: 'player', explored: S.explored, mapStation: !!S.st.map.mapStation, tokens };
}
function pathTo(cell) {
  const t = S.st.player.token; if (!t || !cell) return null;
  const k = key(cell.c, cell.r);
  if (S.pathCache && S.pathCache.k === k) return S.pathCache.path;
  const path = findPath(geom(S.map), S.map.data.cells, t, cell);
  S.pathCache = { k, path };
  return path;
}

// ---------------------------------------------------------------- drawing
function invalidate() { S.sceneDirty = true; requestDraw(); }
function requestDraw() { if (!S.frame) S.frame = requestAnimationFrame(() => { S.frame = null; draw(); }); }
function draw() {
  const dpr = window.devicePixelRatio || 1, W = wrap.clientWidth, H = wrap.clientHeight;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
  ctx2d.setTransform(1, 0, 0, 1, 0, 0);
  ctx2d.fillStyle = S.map ? S.map.settings.colors.fog : '#05060a'; ctx2d.fillRect(0, 0, canvas.width, canvas.height);
  if (!S.map) return;
  const v = view(), pixel = false, G = geom(S.map), { w, h } = G.mapPixelSize();
  if (S.sceneDirty || Math.abs(vp.zoom - S.sceneZoom) > 0.5) {
    const q = Math.min(3, Math.max(1, Math.ceil(vp.zoom * dpr)));
    const ow = Math.ceil(w * q), oh = Math.ceil(h * q);
    if (scene.width !== ow || scene.height !== oh) { scene.width = ow; scene.height = oh; }
    sctx.setTransform(q, 0, 0, q, 0, 0); sctx.clearRect(0, 0, w, h); renderScene(sctx, S.map, v, { pixel }); scene._q = q;
    const { MW, MH, scale } = vp.minimapSize();
    if (mini.width !== MW || mini.height !== MH) { mini.width = MW; mini.height = MH; }
    mctx.setTransform(scale, 0, 0, scale, 0, 0); mctx.clearRect(0, 0, w, h); renderScene(mctx, S.map, v, { pixel: false, grid: false, borders: false, forExport: true });
    S.sceneDirty = false; S.sceneZoom = vp.zoom;
  }
  ctx2d.setTransform(dpr * vp.zoom, 0, 0, dpr * vp.zoom, Math.round(vp.panX * dpr), Math.round(vp.panY * dpr));
  ctx2d.imageSmoothingEnabled = !pixel;
  const q = scene._q || 1; ctx2d.drawImage(scene, 0, 0, scene.width / q, scene.height / q);

  // path preview to hovered / dragged-over cell
  const target = S.drag && S.drag.token ? S.hover : (S.hover && !S.busy ? S.hover : null);
  const path = target ? pathTo(target) : null;
  if (path && path.length) {
    const t = S.st.player.token;
    ctx2d.strokeStyle = 'rgba(255,255,255,.75)'; ctx2d.lineWidth = 2.5 / vp.zoom; ctx2d.setLineDash([5 / vp.zoom, 4 / vp.zoom]); ctx2d.lineJoin = 'round';
    ctx2d.beginPath(); const s0 = G.cellCenter(t.c, t.r); ctx2d.moveTo(s0.x, s0.y);
    for (const p of path) { const c = G.cellCenter(p.c, p.r); ctx2d.lineTo(c.x, c.y); }
    ctx2d.stroke(); ctx2d.setLineDash([]);
    ctx2d.strokeStyle = S.map.settings.colors.highlight; ctx2d.lineWidth = 2 / vp.zoom;
    tracePoly(ctx2d, G.cellCorners(target.c, target.r), false); ctx2d.stroke();
  } else if (S.hover && S.explored.has(key(S.hover.c, S.hover.r))) {
    ctx2d.strokeStyle = 'rgba(255,255,255,.3)'; ctx2d.lineWidth = 1.5 / vp.zoom;
    tracePoly(ctx2d, G.cellCorners(S.hover.c, S.hover.r), false); ctx2d.stroke();
  }
  if (S.drag && S.drag.token && S.drag.pt) {   // token following the pointer
    const d = G.cs * 0.7;
    GridCore.drawToken(ctx2d, S.drag.pt.x, S.drag.pt.y, d, { color: S.st.player.color, name: S.st.player.name, me: true }, S.map.settings.colors, false);
  }
  const nowS = Date.now() / 1000; let activePing = false;
  for (const pg of S.st.pings || []) { const age = nowS - (S.clockSkew || 0) - pg.t; if (age < 0 || age > 10) continue; activePing = true; const { x, y } = G.cellCenter(pg.c, pg.r); drawPing(ctx2d, x, y, G.cs, pg.color, age); }
  if (activePing && !S.pingFrame) S.pingFrame = setTimeout(() => { S.pingFrame = null; requestDraw(); }, 60);
  const hl = hoverLabel();
  if (hl) {
    const { x, y } = G.cellCenter(hl.c, hl.r), size = G.cs;
    ctx2d.font = `${Math.max(9, Math.round(size * 0.38))}px sans-serif`; ctx2d.textAlign = 'center'; ctx2d.textBaseline = 'top';
    const tw = ctx2d.measureText(hl.text).width + 8;
    ctx2d.fillStyle = 'rgba(0,0,0,.78)'; ctx2d.fillRect(x - tw / 2, y + size * 0.4, tw, size * 0.45);
    ctx2d.fillStyle = '#fff'; ctx2d.fillText(hl.text, x, y + size * 0.42);
  }
  vp.drawMinimap(mini);
}
function hoverLabel() {
  if (!S.hover || !S.map) return null;
  const mk = S.map.data.markers.find(x => x.c === S.hover.c && x.r === S.hover.r); if (!mk) return null;
  const parts = []; if (mk.label) parts.push(mk.label); if (mk.isLink) parts.push('→ ' + (mk.targetName || 'somewhere'));
  return parts.length ? { c: mk.c, r: mk.r, text: parts.join(' · ') } : null;
}

// ---------------------------------------------------------------- sidebar
function renderHp() {
  const el = $('p-hp'); el.innerHTML = '';
  if (!S.st) return;
  const p = S.st.player;
  const lab = document.createElement('span'); lab.textContent = 'Health'; lab.className = 'hint';
  const hp = document.createElement('input'); hp.type = 'number'; hp.value = p.hp ?? ''; hp.placeholder = 'hp'; hp.className = 'radius'; hp.title = 'Current health';
  const max = document.createElement('input'); max.type = 'number'; max.value = p.hpMax ?? ''; max.placeholder = 'max'; max.min = 1; max.className = 'radius'; max.title = 'Max health';
  const sync = () => { const m = +max.value || null; act('hp', { hp: m ? (hp.value === '' ? m : +hp.value) : null, hpMax: m }); };
  hp.onchange = sync; max.onchange = sync;
  const minus = document.createElement('button'); minus.textContent = '−'; minus.className = 'small'; minus.title = 'Take 1 damage';
  minus.onclick = () => { if (p.hpMax != null) { hp.value = (p.hp ?? p.hpMax) - 1; sync(); } };
  const plus = document.createElement('button'); plus.textContent = '+'; plus.className = 'small'; plus.title = 'Heal 1';
  plus.onclick = () => { if (p.hpMax != null) { hp.value = (p.hp ?? p.hpMax) + 1; sync(); } };
  if (p.hpMax != null) hp.style.color = GridCore.hpColor(p.hp ?? p.hpMax, p.hpMax);
  el.append(lab, minus, hp, plus, document.createTextNode('/'), max);
}
function renderActions() {
  renderHp();
  const el = $('p-actions'); el.innerHTML = '';
  if (!S.st || !S.st.map) return;
  const G = geom(S.map);
  for (const d of S.st.doorsHere || []) {
    const b = document.createElement('button'); b.textContent = d.locked ? `${G.edgeNames[d.edge]} door is locked` : `${d.open ? 'Close' : 'Open'} ${G.edgeNames[d.edge].toLowerCase()} door`; b.disabled = !!d.locked;
    const dot = document.createElement('span'); dot.className = 'dot'; dot.style.background = d.color; b.prepend(dot);
    b.onclick = () => act('door', { edge: d.edge }); el.appendChild(b);
  }
  if (S.st.canTravel) { const b = document.createElement('button'); b.className = 'primary'; b.textContent = `Travel to ${S.st.canTravel.mapName}`; b.onclick = () => act('travel'); el.appendChild(b); }
  const r = document.createElement('p'); r.className = 'hint'; r.textContent = `View radius: ${S.st.player.radius}`; el.appendChild(r);
  const others = S.st.others || [];
  if (others.length) {
    const h = document.createElement('p'); h.className = 'hint'; h.textContent = 'Nearby: ' + others.map(o => o.name + (o.hpMax != null ? ` (${o.hp ?? o.hpMax}/${o.hpMax})` : '')).join(', ');
    el.appendChild(h);
  }
}
function renderLegend() {
  const el = $('legend'); el.hidden = !S.legend; el.innerHTML = '';
  if (el.hidden || !S.map) return;
  const groups = new Map(), col = S.map.settings.colors;
  for (const m of S.map.data.markers) { const k = m.type + '|' + (m.color || col.markerDefault); groups.set(k, (groups.get(k) || 0) + 1); }
  if (!groups.size) return;
  const h = document.createElement('h4'); h.textContent = 'Legend'; el.appendChild(h);
  for (const [k, n] of groups) {
    const [type, color] = k.split('|');
    const row = document.createElement('div'); row.className = 'legend-row';
    const cv = document.createElement('canvas'); cv.width = 36; cv.height = 36; drawMarker(cv.getContext('2d'), 18, 18, 26, type, color, col.markerText, false);
    const sp = document.createElement('span'); sp.textContent = (MARKER_BY_ID[type] || MARKER_TYPES[0]).name;
    const ct = document.createElement('span'); ct.className = 'count'; ct.textContent = '×' + n;
    row.append(cv, sp, ct); el.appendChild(row);
  }
}
$('legend-toggle').onchange = e => { S.legend = e.target.checked; renderLegend(); };
function renderRolls(rolls) {
  const sig = rolls.length ? rolls[0].id + rolls.length : '';
  if (sig === S.rollsSig) return;
  S.rollsSig = sig;
  const el = $('roll-log'); el.innerHTML = '';
  rolls.forEach(r => {
    const row = document.createElement('div'); row.className = 'roll';
    const who = document.createElement('span'); who.className = 'who'; who.textContent = r.who; who.style.color = r.color;
    const det = document.createElement('span'); det.className = 'detail';
    det.innerHTML = String(r.detail).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/~~(\d+)~~/g, '<s>$1</s>');
    const tot = document.createElement('span'); tot.className = 'total' + (r.crit ? ' ' + r.crit : ''); tot.textContent = r.total; tot.title = r.crit === 'max' ? 'Maximum possible!' : r.crit === 'min' ? 'Minimum possible' : r.expr;
    row.append(who, det, tot); el.appendChild(row);
  });
  if (!rolls.length) el.innerHTML = '<p class="hint">No rolls yet.</p>';
}
async function rollDice(expr) { if (!expr.trim()) return; await act('roll', { expr }); $('dice-expr').value = ''; }
$('dice-roll').onclick = () => rollDice($('dice-expr').value);
$('dice-expr').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); rollDice($('dice-expr').value); } });
for (const d of ['d4', 'd6', 'd8', 'd10', 'd12', 'd20', 'd100']) { const b = document.createElement('button'); b.textContent = d; b.onclick = () => rollDice(d); $('dice-quick').appendChild(b); }
async function ping(cell) {
  if (!cell) return;
  S.st.pings = (S.st.pings || []).concat([{ c: cell.c, r: cell.r, t: Date.now() / 1000 - (S.clockSkew || 0), color: S.st.player.color, name: S.st.player.name }]); requestDraw();
  try { await post('ping', cell); } catch (e) { status(e.message, 2000); }
}

async function act(path, body) {
  if (S.busy) return; S.busy = true;
  try { applyState(await post(path, body)); } catch (e) { S.ghost = null; invalidate(); status(e.message, 3000); }
  S.busy = false;
}
function moveTo(cell) {
  if (!cell || !S.st.player.token) return;
  const path = pathTo(cell);
  if (!path || !path.length) return;
  S.ghost = { c: cell.c, r: cell.r }; invalidate();   // optimistic
  act('move', { c: cell.c, r: cell.r });
}

// ---------------------------------------------------------------- pointer
canvas.addEventListener('contextmenu', e => e.preventDefault());
canvas.addEventListener('pointerdown', ev => {
  canvas.setPointerCapture(ev.pointerId);
  const { sx, sy } = vp.canvasPoint(ev), pt = vp.screenToMap(sx, sy);
  const pan = ev.button === 1 || ev.button === 2 || S.spaceDown;
  const t = S.st && S.st.player.token, cell = S.map ? geom(S.map).pointToCell(pt.x, pt.y) : null;
  const onToken = !pan && t && cell && cell.c === t.c && cell.r === t.r;
  S.drag = { sx, sy, px: vp.panX, py: vp.panY, moved: false, token: onToken, tap: !pan, pt };
  canvas.classList.toggle('panning', pan);
});
canvas.addEventListener('pointermove', ev => {
  const { sx, sy } = vp.canvasPoint(ev), pt = vp.screenToMap(sx, sy);
  S.hover = S.map ? geom(S.map).pointToCell(pt.x, pt.y) : null;
  if (S.drag) {
    if (Math.hypot(sx - S.drag.sx, sy - S.drag.sy) > 6) S.drag.moved = true;
    if (S.drag.token) S.drag.pt = pt;
    else if (S.drag.moved) { vp.panX = S.drag.px + (sx - S.drag.sx); vp.panY = S.drag.py + (sy - S.drag.sy); }
  }
  requestDraw();
});
canvas.addEventListener('pointerup', ev => {
  const d = S.drag; S.drag = null; canvas.classList.remove('panning');
  if (d && S.map) {
    const { sx, sy } = vp.canvasPoint(ev), pt = vp.screenToMap(sx, sy), cell = geom(S.map).pointToCell(pt.x, pt.y);
    const t = S.st.player.token;
    if (d.tap && !d.moved) { const nowMs = Date.now(); if (nowMs - S.lastTap < 350 && cell) { S.lastTap = 0; ping(cell); requestDraw(); return; } S.lastTap = nowMs; }
    if (d.token && d.moved) moveTo(cell);                                  // dropped the token
    else if (d.tap && !d.moved && cell && t && cell.c === t.c && cell.r === t.r) {   // tapped own cell: toggle nearest door
      const G = geom(S.map), e = G.nearestEdge(t.c, t.r, pt.x, pt.y);
      if (doorOnEdge(G, S.map.data.cells, t.c, t.r, e)) act('door', { edge: e });
    } else if (d.tap && !d.moved) moveTo(cell);                            // clicked a reachable room
  }
  requestDraw();
});
canvas.addEventListener('pointerleave', () => { S.hover = null; requestDraw(); });
canvas.addEventListener('wheel', ev => { ev.preventDefault(); const { sx, sy } = vp.canvasPoint(ev); vp.zoomAt(sx, sy, Math.exp(-ev.deltaY * 0.0015)); requestDraw(); }, { passive: false });
const ARROWS = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
window.addEventListener('keydown', ev => {
  if (ev.target.matches('input, textarea, select')) return;
  if (ev.code === 'Space') { S.spaceDown = true; canvas.classList.add('panning'); ev.preventDefault(); }
  if (ev.key.toLowerCase() === 'f' && S.map) { vp.fit(); invalidate(); }
  if (ARROWS[ev.key] && S.map && S.st.player.token && !S.busy) {
    ev.preventDefault();
    const t = S.st.player.token, G = geom(S.map), [dc, dr] = ARROWS[ev.key];
    let target = { c: t.c + dc, r: t.r + dr };
    if (G.hex) {   // pick the neighbour whose centre lies most in the pressed direction
      let best = null, bestDot = 0.3;
      for (let e = 0; e < G.edgeCount; e++) { const n = G.neighbor(t.c, t.r, e), a = G.cellCenter(t.c, t.r), b = G.cellCenter(n.c, n.r); const vx = b.x - a.x, vy = b.y - a.y, len = Math.hypot(vx, vy); const dot = (vx * dc + vy * dr) / len; if (dot > bestDot) { bestDot = dot; best = n; } }
      target = best;
    }
    if (target) moveTo(target);
  }
});
window.addEventListener('keyup', ev => { if (ev.code === 'Space') { S.spaceDown = false; canvas.classList.remove('panning'); } });
new ResizeObserver(() => requestDraw()).observe(wrap);

// ---------------------------------------------------------------- boot: proof of work -> session -> state, then poll
async function boot() {
  const ov = $('overlay'), txt = $('overlay-text');
  try {
    const ch = await (await fetch(`/api/p/${PID}/challenge`)).json();
    const counter = await GridPow.solve(ch.challenge, ch.bits, n => { txt.textContent = `Checking your browser… (${n})`; });
    await post('session', { challenge: ch.challenge, counter });
    ov.hidden = true;
    await refresh(true);
    setInterval(() => refresh(false), 1000);
  } catch (e) { txt.textContent = 'Could not start: ' + e.message + '. Reload to try again.'; }
}
async function refresh(force) {
  if (!force && (document.hidden || S.busy || S.drag)) return;
  try {
    const res = await fetch(`/api/p/${PID}/state?since=${encodeURIComponent(force ? '' : (S.version || ''))}`);
    if (res.status === 401) { location.reload(); return; }
    if (!res.ok) return;
    const st = await res.json();
    if (!st.unchanged) applyState(st);
  } catch { /* transient */ }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(true); });
boot();
})();
