/* GridCore: geometry + rendering shared by the GM editor and the player view. */
window.GridCore = (() => {
'use strict';
const SQRT3 = Math.sqrt(3);

const MARKER_TYPES = [
  { id: 'poi',       name: 'Point of interest', shape: 'circle',   glyph: '?' },
  { id: 'loot',      name: 'Loot / item',       shape: 'diamond',  glyph: ''  },
  { id: 'danger',    name: 'Danger / enemy',    shape: 'triangle', glyph: '!' },
  { id: 'boss',      name: 'Boss / major foe',  shape: 'ring',     glyph: 'X' },
  { id: 'rest',      name: 'Rest / safe spot',  shape: 'square',   glyph: 'Z' },
  { id: 'shop',      name: 'Shop / vendor',     shape: 'square',   glyph: '$' },
  { id: 'exit',      name: 'Exit / stairs',     shape: 'chevron',  glyph: ''  },
  { id: 'link',      name: 'Portal / stairs',   shape: 'portal',   glyph: ''  },
  { id: 'key',       name: 'Key / unlock',      shape: 'circle',   glyph: 'K' },
  { id: 'npc',       name: 'NPC / contact',     shape: 'circle',   glyph: 'N' },
  { id: 'trap',      name: 'Trap / hazard',     shape: 'tridown',  glyph: 'T' },
  { id: 'objective', name: 'Objective',         shape: 'star',     glyph: ''  },
  { id: 'note',      name: 'Note',              shape: 'square',   glyph: 'i' },
];
const MARKER_BY_ID = Object.fromEntries(MARKER_TYPES.map(t => [t.id, t]));
const SQUARE_EDGES = ['North', 'East', 'South', 'West'];
const HEX_EDGES = ['South-east', 'South', 'South-west', 'North-west', 'North', 'North-east'];
const SQUARE_OFFSETS = [[0, -1], [1, 0], [0, 1], [-1, 0]];
const HEX_OFF_EVEN = [[1, 0], [0, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const HEX_OFF_ODD = [[1, 1], [0, 1], [-1, 1], [-1, 0], [0, -1], [1, 0]];

const key = (c, r) => `${c},${r}`;
function hexToRgb(hex) { const n = parseInt(hex.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
function mix(a, b, t) {
  const A = hexToRgb(a), B = hexToRgb(b);
  const m = A.map((v, i) => Math.round(v + (B[i] - v) * t));
  return `rgb(${m[0]},${m[1]},${m[2]})`;
}

// ---------------------------------------------------------------- geometry
function geom(map) {
  const hex = map.gridType === 'hex';
  const cs = map.cellSize;
  const R = cs / 2;
  const g = {
    hex, cs,
    edgeCount: hex ? 6 : 4,
    edgeNames: hex ? HEX_EDGES : SQUARE_EDGES,
    inBounds: (c, r) => c >= 0 && r >= 0 && c < map.width && r < map.height,
    mapPixelSize() {
      if (!hex) return { w: map.width * cs, h: map.height * cs };
      return { w: R * 1.5 * (map.width - 1) + 2 * R, h: R * SQRT3 * (map.height + 0.5) };
    },
    cellCenter(c, r) {
      if (!hex) return { x: (c + 0.5) * cs, y: (r + 0.5) * cs };
      return { x: R + R * 1.5 * c, y: R * SQRT3 / 2 + R * SQRT3 * (r + 0.5 * (c & 1)) };
    },
    cellCorners(c, r) {
      const { x, y } = g.cellCenter(c, r);
      if (!hex) { const h = cs / 2; return [{ x: x - h, y: y - h }, { x: x + h, y: y - h }, { x: x + h, y: y + h }, { x: x - h, y: y + h }]; }
      const pts = [];
      for (let i = 0; i < 6; i++) { const a = Math.PI / 3 * i; pts.push({ x: x + R * Math.cos(a), y: y + R * Math.sin(a) }); }
      return pts;
    },
    edgePoints(c, r, e) { const p = g.cellCorners(c, r); return [p[e], p[(e + 1) % p.length]]; },
    neighbor(c, r, e) {
      const off = hex ? ((c & 1) ? HEX_OFF_ODD : HEX_OFF_EVEN)[e] : SQUARE_OFFSETS[e];
      return { c: c + off[0], r: r + off[1] };
    },
    pointToCell(x, y) {
      if (!hex) { const c = Math.floor(x / cs), r = Math.floor(y / cs); return g.inBounds(c, r) ? { c, r } : null; }
      const px = x - R, py = y - R * SQRT3 / 2;
      const q = (2 / 3 * px) / R, rr = (-1 / 3 * px + SQRT3 / 3 * py) / R;
      let cx = q, cz = rr, cy = -cx - cz;
      let rx = Math.round(cx), ry = Math.round(cy), rz = Math.round(cz);
      const dx = Math.abs(rx - cx), dy = Math.abs(ry - cy), dz = Math.abs(rz - cz);
      if (dx > dy && dx > dz) rx = -ry - rz; else if (dy > dz) ry = -rx - rz; else rz = -rx - ry;
      const c = rx, r = rz + (rx - (rx & 1)) / 2;
      return g.inBounds(c, r) ? { c, r } : null;
    },
    nearestEdge(c, r, x, y) {
      let best = 0, bestD = Infinity;
      for (let e = 0; e < g.edgeCount; e++) {
        const [a, b] = g.edgePoints(c, r, e);
        const d = ((a.x + b.x) / 2 - x) ** 2 + ((a.y + b.y) / 2 - y) ** 2;
        if (d < bestD) { bestD = d; best = e; }
      }
      return best;
    },
    cellDistance(a, b) {
      if (!hex) return Math.max(Math.abs(a.c - b.c), Math.abs(a.r - b.r));
      const cube = p => { const x = p.c, z = p.r - (p.c - (p.c & 1)) / 2; return { x, y: -x - z, z }; };
      const A = cube(a), B = cube(b);
      return Math.max(Math.abs(A.x - B.x), Math.abs(A.y - B.y), Math.abs(A.z - B.z));
    },
    brushCells(center, size) {
      const out = [], rad = size - 1;
      for (let c = center.c - rad; c <= center.c + rad; c++)
        for (let r = center.r - rad - 1; r <= center.r + rad + 1; r++)
          if (g.inBounds(c, r) && g.cellDistance(center, { c, r }) <= rad) out.push({ c, r });
      return out;
    },
    centroid(keys) {
      let x = 0, y = 0, n = 0;
      for (const k of keys) { const [c, r] = k.split(',').map(Number); const p = g.cellCenter(c, r); x += p.x; y += p.y; n++; }
      return n ? { x: x / n, y: y / n } : null;
    },
  };
  return g;
}

// ---------------------------------------------------------------- drawing primitives
function tracePoly(g, pts, snap) {
  g.beginPath();
  pts.forEach((p, i) => { const x = snap ? Math.round(p.x) : p.x, y = snap ? Math.round(p.y) : p.y; i ? g.lineTo(x, y) : g.moveTo(x, y); });
  g.closePath();
}

function drawDoor(g, a, b, door, vis, pixel, size, col) {
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
  const ux = dx / len, uy = dy / len, half = len * 0.28;
  const base = door.color || col.doorDefault;
  g.lineCap = 'butt';
  g.lineWidth = Math.max(2, pixel ? Math.round(size / 6) : size / 6);
  g.strokeStyle = vis === 'dim' ? mix(base, col.revealedTint, 0.5) : base;
  const seg = (t0, t1) => { g.beginPath(); g.moveTo(Math.round(mx + ux * t0), Math.round(my + uy * t0)); g.lineTo(Math.round(mx + ux * t1), Math.round(my + uy * t1)); g.stroke(); };
  if (door.open) {
    seg(-half, -half * 0.35); seg(half * 0.35, half);
    g.strokeStyle = col.doorOpen; g.lineWidth = Math.max(1, g.lineWidth / 3); seg(-half * 0.3, half * 0.3);
  } else seg(-half, half);
  if (door.locked === true) {   // crossbar perpendicular to the door, in the door's own color
    const nx = -uy, ny = ux, bar = Math.max(4, size * 0.22);
    g.strokeStyle = vis === 'dim' ? mix(base, col.revealedTint, 0.5) : base; g.lineWidth = Math.max(2, size / 10); g.lineCap = 'round';
    g.beginPath(); g.moveTo(mx - nx * bar, my - ny * bar); g.lineTo(mx + nx * bar, my + ny * bar); g.stroke();
    g.lineCap = 'butt';
  }
}

function drawMarker(g, x, y, d, typeId, color, textColor, pixel) {
  const t = MARKER_BY_ID[typeId] || MARKER_TYPES[0];
  const h = d / 2, R = v => pixel ? Math.round(v) : v;
  g.fillStyle = color; g.strokeStyle = color; g.lineWidth = Math.max(1.5, d / 6);
  g.beginPath();
  switch (t.shape) {
    case 'circle': g.arc(R(x), R(y), R(h), 0, Math.PI * 2); g.fill(); break;
    case 'ring': g.arc(R(x), R(y), R(h), 0, Math.PI * 2); g.stroke(); g.beginPath(); g.arc(R(x), R(y), R(h * 0.55), 0, Math.PI * 2); g.fill(); break;
    case 'portal': g.arc(R(x), R(y), R(h), 0, Math.PI * 2); g.stroke(); g.beginPath(); g.arc(R(x), R(y), R(h * 0.6), 0, Math.PI * 2); g.stroke();
      g.beginPath(); g.arc(R(x), R(y), R(h * 0.22), 0, Math.PI * 2); g.fill(); break;
    case 'diamond': g.moveTo(R(x), R(y - h)); g.lineTo(R(x + h), R(y)); g.lineTo(R(x), R(y + h)); g.lineTo(R(x - h), R(y)); g.closePath(); g.fill(); break;
    case 'triangle': g.moveTo(R(x), R(y - h)); g.lineTo(R(x + h), R(y + h * 0.8)); g.lineTo(R(x - h), R(y + h * 0.8)); g.closePath(); g.fill(); break;
    case 'tridown': g.moveTo(R(x), R(y + h)); g.lineTo(R(x + h), R(y - h * 0.8)); g.lineTo(R(x - h), R(y - h * 0.8)); g.closePath(); g.fill(); break;
    case 'square': g.fillRect(R(x - h * 0.85), R(y - h * 0.85), R(h * 1.7), R(h * 1.7)); break;
    case 'chevron':
      g.moveTo(R(x), R(y - h)); g.lineTo(R(x + h), R(y)); g.lineTo(R(x + h * 0.45), R(y)); g.lineTo(R(x + h * 0.45), R(y + h));
      g.lineTo(R(x - h * 0.45), R(y + h)); g.lineTo(R(x - h * 0.45), R(y)); g.lineTo(R(x - h), R(y)); g.closePath(); g.fill(); break;
    case 'star':
      for (let i = 0; i < 10; i++) { const rr = i % 2 ? h * 0.45 : h, a = -Math.PI / 2 + i * Math.PI / 5; const px = x + rr * Math.cos(a), py = y + rr * Math.sin(a); i ? g.lineTo(R(px), R(py)) : g.moveTo(R(px), R(py)); }
      g.closePath(); g.fill(); break;
  }
  if (t.glyph) {
    g.fillStyle = textColor; g.font = `bold ${Math.round(d * 0.62)}px ${pixel ? 'monospace' : 'sans-serif'}`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    const yOff = t.shape === 'triangle' ? h * 0.2 : t.shape === 'tridown' ? -h * 0.2 : 0;
    g.fillText(t.glyph, R(x), R(y + yOff + d * 0.04));
  }
}

function hpColor(hp, max) {
  if (max == null || max <= 0) return '#ffffff';
  const r = hp / max;
  return r > 0.6 ? '#ffffff' : r > 0.35 ? '#ffd166' : r > 0.15 ? '#ff9f43' : '#ff5d5d';
}
function drawHp(g, x, y, size, hp, max, pixel) {
  if (max == null) return;
  const text = `${hp == null ? max : hp}/${max}`;
  g.font = `bold ${Math.max(8, Math.round(size * 0.3))}px ${pixel ? 'monospace' : 'sans-serif'}`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  const tw = g.measureText(text).width + 4, th = size * 0.32;
  const bx = Math.round(x - tw / 2), by = Math.round(y - th / 2);
  g.fillStyle = 'rgba(0,0,0,.7)'; g.fillRect(bx, by, Math.round(tw), Math.round(th));
  g.fillStyle = hpColor(hp == null ? max : hp, max); g.fillText(text, Math.round(x), Math.round(y + 1));
}
function drawToken(g, x, y, d, tok, col, pixel) {
  const R = v => pixel ? Math.round(v) : v;
  g.beginPath(); g.arc(R(x), R(y), R(d / 2), 0, Math.PI * 2);
  g.fillStyle = tok.color; g.fill();
  g.lineWidth = Math.max(1.5, d / 8); g.strokeStyle = tok.me ? col.tokenOutline : 'rgba(0,0,0,.6)'; g.stroke();
  g.fillStyle = '#111'; g.font = `bold ${Math.round(d * 0.55)}px ${pixel ? 'monospace' : 'sans-serif'}`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText((tok.name || '?').trim().charAt(0).toUpperCase(), R(x), R(y + d * 0.04));
  drawHp(g, x, y + d * 0.72, d, tok.hp, tok.hpMax, pixel);
}

// ---------------------------------------------------------------- scene
/* view = { mode: 'edit'|'gm'|'player', explored: Set|null, mapStation: bool,
            tokens: [{c,r,color,name,me}], hoverLabel: {c,r,text}|null, rooms: bool } */
function visibility(view, k, cell) {
  if (view.mode !== 'player') return 'full';
  if (!cell) return 'hidden';
  if (view.explored && view.explored.has(k)) return 'full';
  if (view.mapStation && !cell.secret) return 'dim';
  return 'hidden';
}

function renderScene(g, map, view, opts) {
  const { pixel, forExport } = opts;
  const G = geom(map), col = map.settings.colors, snap = pixel, size = G.cs;
  const cells = map.data.cells, { w, h } = G.mapPixelSize();
  g.imageSmoothingEnabled = !pixel; g.lineJoin = 'miter';
  g.fillStyle = view.mode === 'edit' ? col.background : col.fog;
  g.fillRect(0, 0, Math.ceil(w), Math.ceil(h));

  const showGrid = opts.grid === undefined ? map.settings.showGrid : opts.grid;
  if (showGrid) {
    g.strokeStyle = col.grid; g.lineWidth = 1;
    if (!G.hex) {
      g.beginPath();
      for (let c = 0; c <= map.width; c++) { const x = snap ? Math.round(c * size) + 0.5 : c * size; g.moveTo(x, 0); g.lineTo(x, h); }
      for (let r = 0; r <= map.height; r++) { const y = snap ? Math.round(r * size) + 0.5 : r * size; g.moveTo(0, y); g.lineTo(w, y); }
      g.stroke();
    } else {
      g.beginPath();
      for (let c = 0; c < map.width; c++) for (let r = 0; r < map.height; r++) {
        const p = G.cellCorners(c, r);
        p.forEach((pt, i) => { const x = snap ? Math.round(pt.x) : pt.x, y = snap ? Math.round(pt.y) : pt.y; i ? g.lineTo(x, y) : g.moveTo(x, y); });
        g.closePath();
      }
      g.stroke();
    }
  }

  for (const k in cells) {
    const cell = cells[k]; if (!cell) continue;
    const [c, r] = k.split(',').map(Number);
    if (!G.inBounds(c, r)) continue;
    const vis = visibility(view, k, cell);
    if (vis === 'hidden') continue;
    const corners = G.cellCorners(c, r);
    if (cell.fill) {
      let fill = cell.fill;
      if (vis === 'dim') fill = mix(cell.fill, col.revealedTint, 0.65);
      else if (view.mode === 'player') fill = mix(cell.fill, col.exploredTint, 0.10);
      tracePoly(g, corners, snap); g.fillStyle = fill; g.fill();
      if (cell.borderOn !== false && opts.borders !== false) {
        const b = cell.border || col.cellBorder;
        g.strokeStyle = vis === 'dim' ? mix(b, col.revealedTint, 0.5) : b;
        g.lineWidth = Math.max(1, pixel ? Math.round(size / 16) : size / 16); g.stroke();
      }
    }
    if (cell.secret && view.mode === 'edit') {
      g.save(); tracePoly(g, corners, snap); g.clip();
      g.strokeStyle = col.secretHatch; g.lineWidth = pixel ? 1 : 1.2;
      const cx = corners.reduce((s, p) => s + p.x, 0) / corners.length, cy = corners.reduce((s, p) => s + p.y, 0) / corners.length;
      const step = Math.max(3, Math.round(size / 6));
      for (let d = -size; d <= size; d += step) { g.beginPath(); g.moveTo(cx - size + d, cy - size); g.lineTo(cx + size + d, cy + size); g.stroke(); }
      g.restore();
    }
  }

  const rank = { hidden: 0, dim: 1, full: 2 };
  for (const k in cells) {
    const cell = cells[k]; if (!cell || !cell.doors) continue;
    const [c, r] = k.split(',').map(Number);
    if (!G.inBounds(c, r)) continue;
    const visA = visibility(view, k, cell);
    for (const e in cell.doors) {
      // a door is visible from either side of the wall
      const n = G.neighbor(c, r, +e), nk = key(n.c, n.r);
      const visB = G.inBounds(n.c, n.r) ? visibility(view, nk, cells[nk]) : 'hidden';
      const vis = rank[visA] >= rank[visB] ? visA : visB;
      if (vis === 'hidden') continue;
      const [a, b] = G.edgePoints(c, r, +e); drawDoor(g, a, b, cell.doors[e], vis, pixel, size, col);
    }
  }

  if (view.rooms && map.data.rooms && opts.roomNames !== false) {
    g.fillStyle = col.roomLabel; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = `${pixel ? 'bold ' : ''}${Math.max(8, Math.round(size * 0.34))}px ${pixel ? 'monospace' : 'sans-serif'}`;
    for (const room of map.data.rooms) {
      const ctr = G.centroid(room.cells);
      if (ctr) g.fillText(room.name, Math.round(ctr.x), Math.round(ctr.y));
    }
  }

  for (const m of map.data.markers) {
    if (!G.inBounds(m.c, m.r)) continue;
    if (visibility(view, key(m.c, m.r), cells[key(m.c, m.r)]) !== 'full') continue;
    if (m.hidden && view.mode === 'player') continue;
    const { x, y } = G.cellCenter(m.c, m.r);
    if (m.hidden) g.globalAlpha = 0.45;
    drawMarker(g, x, y, size * 0.62, m.type, m.color || col.markerDefault, col.markerText, pixel);
    if (m.hpMax != null) drawHp(g, x, y + size * 0.45, size * 0.62, m.hp, m.hpMax, pixel);
    if (m.hidden) {
      g.globalAlpha = 1; g.strokeStyle = col.highlight; g.lineWidth = Math.max(1, size / 20); g.setLineDash([3, 2]);
      g.beginPath(); g.arc(Math.round(x), Math.round(y), size * 0.4, 0, Math.PI * 2); g.stroke(); g.setLineDash([]);
    }
  }

  for (const t of (view.tokens || [])) {
    if (!G.inBounds(t.c, t.r)) continue;
    if (view.mode === 'player' && visibility(view, key(t.c, t.r), cells[key(t.c, t.r)]) !== 'full') continue;
    const { x, y } = G.cellCenter(t.c, t.r);
    drawToken(g, x, y, size * 0.7, t, col, pixel);
  }

  if (!forExport && view.hoverLabel && view.hoverLabel.text) {
    const { x, y } = G.cellCenter(view.hoverLabel.c, view.hoverLabel.r);
    g.font = `${pixel ? 'bold ' : ''}${Math.max(9, Math.round(size * 0.38))}px ${pixel ? 'monospace' : 'sans-serif'}`;
    g.textAlign = 'center'; g.textBaseline = 'top';
    const tw = g.measureText(view.hoverLabel.text).width + 8;
    g.fillStyle = 'rgba(0,0,0,.78)';
    g.fillRect(Math.round(x - tw / 2), Math.round(y + size * 0.4), Math.round(tw), Math.round(size * 0.45));
    g.fillStyle = '#fff'; g.fillText(view.hoverLabel.text, Math.round(x), Math.round(y + size * 0.42));
  }
}

// ---------------------------------------------------------------- pings & bounds
function drawPing(g, x, y, size, color, age) {   // age in seconds, animates for ~8s
  const t = (age % 1.6) / 1.6;
  g.strokeStyle = color; g.globalAlpha = Math.max(0, 1 - t) * Math.max(0.2, 1 - age / 9);
  g.lineWidth = Math.max(2, size / 8);
  g.beginPath(); g.arc(x, y, size * (0.25 + t * 0.9), 0, Math.PI * 2); g.stroke();
  g.globalAlpha = Math.max(0.2, 1 - age / 9);
  g.fillStyle = color; g.beginPath(); g.arc(x, y, size * 0.12, 0, Math.PI * 2); g.fill();
  g.globalAlpha = 1;
}
function paintedBounds(map, margin = 1) {   // pixel rectangle around painted cells
  const G = geom(map); let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const k in map.data.cells) {
    const cell = map.data.cells[k]; if (!cell || !cell.fill) continue;
    const [c, r] = k.split(',').map(Number); if (!G.inBounds(c, r)) continue;
    for (const p of G.cellCorners(c, r)) { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }
  }
  const { w, h } = G.mapPixelSize();
  if (minX === Infinity) return { x: 0, y: 0, w, h };
  const m = margin * G.cs;
  const x = Math.max(0, minX - m), y = Math.max(0, minY - m);
  return { x, y, w: Math.min(w, maxX + m) - x, h: Math.min(h, maxY + m) - y };
}

// ---------------------------------------------------------------- movement helpers (mirror of geometry.py)
function doorOnEdge(G, cells, c, r, e) {
  const own = ((cells[key(c, r)] || {}).doors || {})[e];
  if (own) return own;
  const n = G.neighbor(c, r, e), opp = G.hex ? (e + 3) % 6 : (e + 2) % 4;
  return ((cells[key(n.c, n.r)] || {}).doors || {})[opp] || null;
}
function passable(G, cells, a, b) {
  const cell = cells[key(b.c, b.r)];
  if (!G.inBounds(b.c, b.r) || !cell || !cell.fill) return false;
  for (let e = 0; e < G.edgeCount; e++) {
    const n = G.neighbor(a.c, a.r, e);
    if (n.c === b.c && n.r === b.r) { const d = doorOnEdge(G, cells, a.c, a.r, e); return !(d && !d.open); }
  }
  return false;
}
function findPath(G, cells, start, goal, maxLen = 120) {
  if (start.c === goal.c && start.r === goal.r) return [];
  const sk = key(start.c, start.r), prev = new Map([[sk, null]]);
  let frontier = [start], depth = 0;
  while (frontier.length && depth < maxLen) {
    const next = [];
    for (const cur of frontier) for (let e = 0; e < G.edgeCount; e++) {
      const nb = G.neighbor(cur.c, cur.r, e), nk = key(nb.c, nb.r);
      if (prev.has(nk) || !passable(G, cells, cur, nb)) continue;
      prev.set(nk, cur);
      if (nb.c === goal.c && nb.r === goal.r) {
        const path = []; let p = nb;
        while (p && key(p.c, p.r) !== sk) { path.push(p); p = prev.get(key(p.c, p.r)); }
        return path.reverse();
      }
      next.push(nb);
    }
    frontier = next; depth++;
  }
  return null;
}

// ---------------------------------------------------------------- viewport helper (zoom/pan/minimap)
function makeViewport(canvas, wrap, minimapCanvas, getMap) {
  const vp = { zoom: 1, panX: 0, panY: 0 };
  vp.screenToMap = (sx, sy) => ({ x: (sx - vp.panX) / vp.zoom, y: (sy - vp.panY) / vp.zoom });
  vp.canvasPoint = ev => { const b = canvas.getBoundingClientRect(); return { sx: ev.clientX - b.left, sy: ev.clientY - b.top }; };
  vp.fit = () => {
    const G = geom(getMap()), { w, h } = G.mapPixelSize();
    const W = wrap.clientWidth, H = wrap.clientHeight;
    vp.zoom = Math.max(0.05, Math.min((W - 40) / w, (H - 40) / h));
    vp.panX = (W - w * vp.zoom) / 2; vp.panY = (H - h * vp.zoom) / 2;
  };
  vp.zoomAt = (sx, sy, factor) => {
    const m = vp.screenToMap(sx, sy);
    vp.zoom = Math.min(12, Math.max(0.05, vp.zoom * factor));
    vp.panX = sx - m.x * vp.zoom; vp.panY = sy - m.y * vp.zoom;
  };
  vp.centerOn = (x, y) => { vp.panX = wrap.clientWidth / 2 - x * vp.zoom; vp.panY = wrap.clientHeight / 2 - y * vp.zoom; };
  vp.minimapSize = () => {
    const map = getMap(); const { w, h } = geom(map).mapPixelSize();
    const MW = 180, MH = Math.max(40, Math.round(MW * h / w));
    return { MW, MH, scale: MW / w };
  };
  vp.drawMinimap = (miniScene) => {
    if (!minimapCanvas) return;
    const map = getMap(); if (!map) return;
    const { w } = geom(map).mapPixelSize();
    const { MW, MH } = vp.minimapSize();
    const dpr = window.devicePixelRatio || 1;
    if (minimapCanvas.width !== MW * dpr || minimapCanvas.height !== MH * dpr) { minimapCanvas.width = MW * dpr; minimapCanvas.height = MH * dpr; minimapCanvas.style.width = MW + 'px'; minimapCanvas.style.height = MH + 'px'; }
    const g = minimapCanvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, MW, MH);
    g.imageSmoothingEnabled = true;
    g.drawImage(miniScene, 0, 0, MW, MH);
    const s = MW / w;
    const vx = -vp.panX / vp.zoom * s, vy = -vp.panY / vp.zoom * s;
    const vw = wrap.clientWidth / vp.zoom * s, vh = wrap.clientHeight / vp.zoom * s;
    g.strokeStyle = 'rgba(255,255,255,.9)'; g.lineWidth = 1.5;
    g.strokeRect(Math.max(0, vx), Math.max(0, vy), Math.min(MW, vw), Math.min(MH, vh));
    vp._mmScale = s;
  };
  if (minimapCanvas) {
    let down = false;
    const jump = ev => {
      const b = minimapCanvas.getBoundingClientRect();
      const s = vp._mmScale || 1;
      vp.centerOn((ev.clientX - b.left) / s, (ev.clientY - b.top) / s);
      minimapCanvas.dispatchEvent(new CustomEvent('minimap-move'));
    };
    minimapCanvas.addEventListener('pointerdown', ev => { down = true; minimapCanvas.setPointerCapture(ev.pointerId); jump(ev); });
    minimapCanvas.addEventListener('pointermove', ev => { if (down) jump(ev); });
    minimapCanvas.addEventListener('pointerup', () => { down = false; });
  }
  return vp;
}

return { MARKER_TYPES, MARKER_BY_ID, key, mix, geom, tracePoly, drawMarker, drawToken, drawDoor, drawHp, hpColor, drawPing, paintedBounds, renderScene, visibility, makeViewport, doorOnEdge, passable, findPath };
})();
