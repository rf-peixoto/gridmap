/* Home page: campaigns, maps, players. */
(() => {
'use strict';
const $ = id => document.getElementById(id);
const PLAYER_COLORS = ['#ff5d5d', '#7cff9a', '#4fa3ff', '#ffd166', '#c77dff', '#ff9f43', '#5df2ff', '#ffffff'];
let OV = null;

function dialog(id, onOk, focusId) {
  const d = $(id); d.returnValue = '';
  d.onclose = () => { if (d.returnValue === 'ok') onOk(); };
  d.showModal(); if (focusId) $(focusId).focus();
}

async function load() {
  OV = await api('/api/overview');
  const root = $('campaigns'); root.innerHTML = '';
  if (!OV.campaigns.length && !OV.maps.length) {
    root.innerHTML = '<section class="panel empty"><h2>Start with a campaign</h2><p class="muted">A campaign holds your maps and your players. Create one, add a map, add players, copy their links.</p></section>';
    root.querySelector('section').appendChild(Object.assign(document.createElement('button'), { className: 'primary', textContent: 'New campaign', onclick: newCampaign }));
  }
  for (const c of OV.campaigns) root.appendChild(campaignSection(c, OV.maps.filter(m => m.campaignId === c.id), OV.players.filter(p => p.campaignId === c.id)));
  const loose = OV.maps.filter(m => !m.campaignId);
  if (loose.length) root.appendChild(campaignSection(null, loose, []));
}

function mapCard(m) {
  const card = document.createElement('div'); card.className = 'map-card';
  const a = document.createElement('a'); a.className = 'map-name'; a.href = '/map/' + m.id; a.textContent = m.name;
  const meta = document.createElement('div'); meta.className = 'meta';
  const d = new Date(m.updatedAt * 1000);
  meta.textContent = `${m.gridType === 'hex' ? 'Hex' : 'Square'} · ${m.width}×${m.height} · ${d.toLocaleDateString()}`;
  const acts = document.createElement('div'); acts.className = 'row tight';
  const open = document.createElement('a'); open.className = 'btn small'; open.href = '/map/' + m.id; open.textContent = 'Open';
  const more = document.createElement('select'); more.className = 'small'; more.title = 'More actions';
  more.innerHTML = '<option value="">More…</option><option value="dup">Duplicate</option><option value="export">Export JSON</option>' +
    (OV.campaigns.length ? '<optgroup label="Move to">' + '<option value="mv:">No campaign</option>' + OV.campaigns.map(c => `<option value="mv:${c.id}">${escapeHtml(c.name)}</option>`).join('') + '</optgroup>' : '') +
    '<option value="del">Delete</option>';
  more.onchange = async () => {
    const v = more.value; more.value = '';
    if (v === 'dup') { await api(`/api/maps/${m.id}/duplicate`, 'POST', {}); load(); }
    else if (v === 'export') location.href = `/api/maps/${m.id}/export`;
    else if (v.startsWith('mv:')) { await api(`/api/maps/${m.id}`, 'PUT', { campaignId: v.slice(3) || null }); load(); }
    else if (v === 'del' && confirm(`Delete "${m.name}"? This cannot be undone.`)) { await api(`/api/maps/${m.id}`, 'DELETE'); load(); }
  };
  acts.append(open, more);
  card.append(a, meta, acts);
  return card;
}

function campaignSection(c, maps, players) {
  const node = document.importNode($('tpl-campaign').content, true);
  const sec = node.querySelector('section');
  const name = node.querySelector('.campaign-name');
  if (c) {
    name.textContent = c.name;
    name.onblur = async () => { const n = name.textContent.trim(); if (n && n !== c.name) { await api(`/api/campaigns/${c.id}`, 'PUT', { name: n }); c.name = n; toast('Campaign renamed.'); } else name.textContent = c.name; };
    name.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); name.blur(); } };
    node.querySelector('.add-player').onclick = () => newPlayer(c, players.length);
    node.querySelector('.del-campaign').onclick = () => { if (confirm(`Delete "${c.name}"? Its maps are kept (unassigned); its players, their links and snapshots are deleted.`)) api(`/api/campaigns/${c.id}`, 'DELETE').then(load); };
  } else {
    name.textContent = 'Maps without a campaign'; name.contentEditable = 'false'; name.title = '';
    node.querySelector('.add-player').remove(); node.querySelector('.del-campaign').remove();
    node.querySelector('.players-col').remove();
    sec.classList.add('loose');
  }
  node.querySelector('.new-map').onclick = () => newMap(c);
  node.querySelector('.gen-map').onclick = () => genMap(c);
  const grid = node.querySelector('.map-grid');
  if (!maps.length) grid.innerHTML = '<p class="muted">No maps yet. Create one to start drawing.</p>';
  for (const m of maps) grid.appendChild(mapCard(m));
  const pl = node.querySelector('.player-list');
  if (pl) {
    if (!players.length) pl.innerHTML = '<li class="muted">No players yet.</li>';
    for (const p of players) {
      const li = document.createElement('li');
      const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = p.color;
      const nm = document.createElement('span'); nm.className = 'map-name'; nm.textContent = p.name;
      const meta = document.createElement('span'); meta.className = 'meta';
      const where = p.currentMapId ? OV.maps.find(m => m.id === p.currentMapId) : null;
      meta.textContent = (where ? 'On ' + where.name : 'Not placed yet') + (p.hpMax != null ? ` · ${p.hp ?? p.hpMax}/${p.hpMax} hp` : '') + ` · radius ${p.radius}`;
      const acts = document.createElement('span'); acts.className = 'actions';
      const cp = document.createElement('button'); cp.textContent = 'Copy link'; cp.className = 'small';
      cp.onclick = async () => { const url = `${location.origin}/p/${p.id}`; try { await navigator.clipboard.writeText(url); toast('Player link copied.'); } catch { prompt('Player link', url); } };
      const del = document.createElement('button'); del.className = 'danger small'; del.textContent = '✕'; del.title = 'Remove player';
      del.onclick = async () => { if (confirm(`Remove ${p.name}? Their link stops working.`)) { await api(`/api/players/${p.id}`, 'DELETE'); load(); } };
      acts.append(cp, del);
      const head = document.createElement('span'); head.className = 'row tight'; head.append(sw, nm);
      li.append(head, meta, acts); pl.appendChild(li);
    }
  }
  return sec;
}

function newCampaign() {
  $('cd-name').value = '';
  dialog('campaign-dialog', async () => { const n = $('cd-name').value.trim() || 'New campaign'; await api('/api/campaigns', 'POST', { name: n }); load(); }, 'cd-name');
}
function newMap(c) {
  $('md-title').textContent = c ? `New map in ${c.name}` : 'New map';
  $('md-name').value = '';
  $('md-file').value = '';
  $('md-import').onclick = () => $('md-file').click();
  $('md-file').onchange = async e => {
    const f = e.target.files[0]; if (!f) return;
    try { const r = await api('/api/maps/import?campaign=' + encodeURIComponent(c ? c.id : ''), 'POST', await f.text()); location.href = '/map/' + r.id; }
    catch (err) { toast(err.message); }
  };
  dialog('map-dialog', async () => {
    const r = await api('/api/maps', 'POST', { name: $('md-name').value || 'Untitled map', gridType: $('md-grid').value, width: +$('md-w').value, height: +$('md-h').value, cellSize: +$('md-cs').value, campaignId: c ? c.id : null });
    location.href = '/map/' + r.id;
  }, 'md-name');
}
function newPlayer(c, count) {
  $('pd-name').value = ''; $('pd-color').value = PLAYER_COLORS[count % PLAYER_COLORS.length]; $('pd-radius').value = 1; $('pd-hp').value = '';
  dialog('player-dialog', async () => {
    const p = await api(`/api/campaigns/${c.id}/players`, 'POST', { name: $('pd-name').value.trim(), color: $('pd-color').value, radius: +$('pd-radius').value, hpMax: +$('pd-hp').value || null });
    await load(); toast(`${p.name} added. Copy their link from the campaign panel.`);
  }, 'pd-name');
}
// ---------------------------------------------------------------- generator dialog
const GEN = { out: null, timer: null };
function genOpts() {
  return {
    gridType: $('gd-grid').value, algo: $('gd-algo').value, width: +$('gd-w').value, height: +$('gd-h').value, seed: $('gd-seed').value.trim(),
    doors: $('gd-doors').checked, doorChance: +$('gd-doorchance').value, groupRooms: $('gd-rooms').checked,
    roomCount: +$('gd-roomcount').value, roomMin: +$('gd-roommin').value, roomMax: +$('gd-roommax').value, wallGap: +$('gd-gap').value,
    loops: +$('gd-loops').value, corridorWidth: +$('gd-cwidth').value, corridorMax: +$('gd-cmax').value,
    windiness: +$('gd-windy').value, deadEnds: +$('gd-deadends').value,
    caveFill: +$('gd-fill').value, caveSmooth: +$('gd-smooth').value, caveMinBlob: +$('gd-minblob').value,
  };
}
function genConstrain() {
  const hex = $('gd-grid').value === 'hex';
  $('gd-algo-caves').disabled = !hex;
  if (!hex && $('gd-algo').value === 'caves') $('gd-algo').value = 'rooms';
  $('gd-door-opts').hidden = hex || $('gd-algo').value === 'caves';
  $('gd-room-opts').hidden = $('gd-algo').value === 'caves';
}
function genPreview() {
  clearTimeout(GEN.timer);
  genConstrain();
  GEN.timer = setTimeout(() => {
    const o = genOpts();
    if (o.gridType === 'hex') o.doors = false;
    if (o.width < 12 || o.height < 12) return;
    $('gd-stats').textContent = 'Generating…';
    GEN.out = GridGen.generate(o);
    const map = { gridType: o.gridType, width: o.width, height: o.height, cellSize: 16,
      settings: { colors: { background: '#0d0f16', grid: '#2a2f45', fog: '#05060a', cellBorder: '#9fc1ff', revealedTint: '#6a7390', exploredTint: '#fff', secretHatch: '#f7b', doorDefault: '#4fa3ff', doorOpen: '#7cff9a', roomLabel: '#c9d1ff', markerDefault: '#ffd166', markerText: '#111', tokenOutline: '#fff', highlight: '#fff' }, showGrid: false },
      data: { cells: GEN.out.cells, markers: [], rooms: GEN.out.rooms } };
    const cv = $('gd-canvas'), g = cv.getContext('2d'), G = GridCore.geom(map), { w, h } = G.mapPixelSize();
    const scale = Math.min(cv.width / w, cv.height / h);
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, cv.width, cv.height);
    g.setTransform(scale, 0, 0, scale, (cv.width - w * scale) / 2, (cv.height - h * scale) / 2);
    GridCore.renderScene(g, map, { mode: 'edit', rooms: false }, { pixel: false, forExport: true, borders: scale > 0.5 });
    const doors = Object.values(GEN.out.cells).reduce((n, c) => n + (c.doors ? Object.keys(c.doors).length : 0), 0);
    $('gd-stats').textContent = `${Object.keys(GEN.out.cells).length} cells · ${GEN.out.rooms.length} rooms · ${doors} doors · seed ${GEN.out.seed}`;
    document.querySelectorAll('.gen-adv').forEach(d => d.hidden = !d.dataset.for.split(' ').includes(o.algo));
  }, 60);
}
for (const id of ['gd-grid', 'gd-algo', 'gd-w', 'gd-h', 'gd-seed', 'gd-doors', 'gd-doorchance', 'gd-rooms', 'gd-roomcount', 'gd-roommin', 'gd-roommax', 'gd-gap', 'gd-loops', 'gd-cwidth', 'gd-cmax', 'gd-windy', 'gd-deadends', 'gd-fill', 'gd-smooth', 'gd-minblob']) {
  $(id).addEventListener('input', genPreview);
}
for (const [id, suffix] of [['gd-doorchance', '%'], ['gd-loops', '%'], ['gd-windy', '%'], ['gd-deadends', '%'], ['gd-fill', '%']]) $(id).addEventListener('input', () => $(id + '-val').textContent = $(id).value + suffix);
$('gd-regen').onclick = () => { $('gd-seed').value = ''; genPreview(); };
function genMap(c) {
  $('gd-title').textContent = c ? `Generate map in ${c.name}` : 'Generate map';
  $('gd-name').value = ''; $('gd-seed').value = '';
  genPreview();
  dialog('gen-dialog', async () => {
    if (!GEN.out) return;
    const o = genOpts();
    const r = await api('/api/maps', 'POST', { name: $('gd-name').value || `Generated ${o.algo} ${GEN.out.seed}`, gridType: o.gridType, width: o.width, height: o.height, cellSize: +$('gd-cs').value,
      campaignId: c ? c.id : null, data: { cells: GEN.out.cells, markers: [], rooms: GEN.out.rooms } });
    location.href = '/map/' + r.id;
  }, 'gd-name');
}
$('btn-new-campaign').onclick = newCampaign;
load().catch(e => { if (e.message !== 'auth') toast(e.message); });
})();
