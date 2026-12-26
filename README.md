# GridMap

Super Metroid–style grid maps for tabletop RPGs. Square or flat-top hex grids,
per-player fog of war, movable player tokens, doors that block movement and
sight, generic markers, map links between levels, rooms, campaigns, snapshots,
and full control over colors.

## Quick start (local)

```bash
pip install -r requirements.txt
python app.py
```

On first run the console prints a generated admin password. Open
http://127.0.0.1:5000, sign in, create a campaign, create a map inside it.

Change the password any time:

```bash
python app.py set-password
# or set it from the environment at startup:
GRIDMAP_ADMIN_PASSWORD='long random string' python app.py
```

## Running on the internet

Use `serve.py` (waitress) behind a TLS-terminating reverse proxy such as nginx
or Caddy:

```bash
GRIDMAP_HTTPS=1 GRIDMAP_TRUST_PROXY=1 GRIDMAP_PORT=8000 python serve.py
```

- `GRIDMAP_HTTPS=1` marks cookies `Secure`. Only set it when the app is really
  served over https, or nobody will be able to sign in.
- `GRIDMAP_TRUST_PROXY=1` makes rate limiting use `X-Forwarded-For`. Only set
  it when a proxy you control is in front; otherwise clients could spoof it.
- `GRIDMAP_SERVER_IDENT` changes the `Server` header (default `nginx`). Both
  the dev server and waitress send this value instead of a Python banner.
- `GRIDMAP_DB` sets the SQLite path (default `gridmap.db` next to `app.py`).
- `GRIDMAP_LOGIN_POW_BITS` / `GRIDMAP_PLAYER_POW_BITS` tune the hashcash
  difficulty (defaults 13 / 11; each +1 doubles the client's work).

Minimal nginx location block:

```
location / {
    proxy_pass http://127.0.0.1:8000;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Host $host;
}
```

### What the hardening does

- **Admin authentication** on every GM page and API route (password hash with
  werkzeug/scrypt, signed HttpOnly SameSite cookie, 12 h lifetime). A player
  link never grants access to any admin page or endpoint.
- **Hashcash proof of work**: the login form and the first load of a player
  link must solve a SHA-256 challenge in the browser (one-time, expires in
  5 min). Player pages then get a signed, path-scoped cookie for 12 h.
- **Rate limits** per IP on login, player session creation, player moves,
  door toggles, travel and state polling (in-memory token buckets; 429 with
  `Retry-After` when exhausted).
- **CSRF guard**: every state-changing admin request must carry
  `X-Requested-With: GridMap`, which browsers can't add cross-site.
- **Server-side filtering**: the player API only ever returns the cells that
  player has explored (plus dimmed non-secret cells if their map station is
  on), markers on explored cells, and other players' tokens standing on
  explored cells. Secret cells, room names, GM tools and unexplored areas
  never leave the server. Movement is validated on the server too
  (adjacent room cell, no closed door in between).
- **Headers**: `Server: nginx`, strict CSP (no inline scripts), `nosniff`,
  `X-Frame-Options: DENY`, referrer and permissions policies; generic
  nginx-style error pages; 8 MB request cap; all incoming map data is
  validated and re-shaped before storage.

## Using it

### Home page
Everything lives inside campaigns. Each campaign panel has **New map**
(square/hex, size, or import a JSON export), **Add player** (name, token
color, view radius, optional max health) and a player list with **Copy link**
(the link you give to a player). The "More…" menu on a map card duplicates,
exports, moves or deletes it.

### Generating maps
Each campaign has **Generate map**: pick square or hex, size, and one of three
styles — *Rooms & corridors* (rectangular/hex-blob rooms joined by straight
corridors), *Rooms & winding passages* (roguelike "rooms and mazes": rooms
connected by twisting corridors with dead ends pruned), or, on hex grids
only, *Caves* (cellular automata, one connected cave system). Hex maps are
generated without doors. A live preview updates as you change
options; the seed field reproduces a map exactly. Doors are optional, placed
only where a corridor meets a room, always on the room cell facing the
corridor. Generated rooms can be grouped as named Rooms. Advanced options:
room count and size, wall thickness, extra connections, corridor width and
max length, windiness, dead-end removal, cave fill/smoothing/pocket size.

### Edit mode (GM)
- **Paint / Rectangle / Erase**: build rooms. Any fill and border color.
  `Ctrl+Z` undoes edits.
- **Secret**: hidden areas. Neither the map station nor a player walking
  nearby ever reveals them; only you can, with the Reveal brush, Reveal a
  room, or the inspector.
- **Door**: click near an edge to add a door of the selected color; click
  again to remove. Closed doors block players and their sight. Locked doors
  (inspector, or Shift+click with the Play-mode Doors tool) can't be opened by
  players at all until you unlock them.
- **Marker**: 13 generic markers with color, label and optional health (give
  an enemy a max HP and it shows a `4/10` counter that turns yellow, orange
  and red as it drops). Drag a marker to move it; click one to edit it. Any
  marker can **lead to another map**: tick the box, pick the destination map,
  arrival cell and a *link ID*; tick "also create the return link" and the
  matching marker is placed on the other map. Two links sharing an ID always find each other, even if you move
  one. A player who arrives on a link cell is moved to the other map
  immediately (the Travel button stays for players you place on a link by
  hand). Markers can be **hidden from players** (inspector) until you show them.
- **Room**: drag over cells and give them a name. Names show on the map (toggle
  in sidebar) and rooms can be revealed in one click in Play mode.
- **Select**: inspect a cell (secret flag, doors, marker label, room).

### Play mode (GM)
- **Viewing as**: *GM overview* shows everything plus every token on this map.
  Pick a player to see exactly what they see and to edit their exploration.
- **Reveal / Hide**: drag to paint that player's explored cells (brush 1–5).
  Changes are sent as deltas, so they never overwrite a move the player made
  in the meantime.
- **Doors**: click any door to open or close it (from either side);
  Shift+click locks/unlocks it.
- **Follow**: with a player selected, ticking Follow makes your screen jump
  to whatever map that player travels to.
- **Dice**: Roll20-style expressions (`4d6 + 2 - 1d8`, `2d20kh1`, `(1d4+1)*3`)
  rolled on the server; every roll shows in the log for you and all players.
  A result equal to the best possible outcome is green, the worst is red.
- Players can double-click a cell to **ping** it; a pulse shows on your map and
  on the other players' maps for a few seconds.
- **Markers**: drag enemies and loot around during combat, click one to change
  its health (−/+ buttons) or label. Players see the changes on their next poll.
- **Token**: click a room cell to put the selected player's token there; the
  map reveals around it using that player's **view radius** (per player, in the
  Players panel). Radius reveal walks through connected rooms and stops at
  closed doors and walls.
- **Map station used** (per player): every non-secret cell shows dimmed
  (layout only, no markers).
- **Reveal all / Hide all / Reveal a room** exist twice: for the selected
  player and, under *Everyone*, for every player in the campaign. The "all"
  variants ask for confirmation.
- `Tab` cycles through GM view and the players.
- **Players**: add (with name, color, radius, max HP), rename, recolor, set
  radius and health, copy link, remove. Clicking the active player pill jumps
  the view to their token.
- **Snapshots** (per campaign): save every player's map, position and
  exploration plus every door state; restore or delete later.
- The GM view polls every 1.5 s with a cheap version check, so player moves
  and door changes show up live without re-downloading the map.

### Player page
Players open their link once (a short browser check runs), then see their own
fog of war. Drag the token, or click any room it can reach: a dotted path
preview shows the route, the server walks it (revealing along the way) and
refuses routes through walls or closed doors. Click a door next to the token
to open/close it, or use the buttons in the sidebar; a *Travel* button appears
on map links. Arrow keys step one cell. Players set their own health in the
sidebar (the GM can too); everyone's HP shows under their token, white →
yellow → orange → red as it drops. The page polls every second. Players can't see the editor, other players' exploration, or
anything the GM hasn't revealed to them.

### Everywhere
- Scroll to zoom, right-drag or space+drag to pan, `F` fits the map, minimap
  bottom-left (click or drag to jump), legend bottom-right (toggle).
- Keyboard: P paint/reveal, R rectangle, E erase/hide, I eyedropper, S secret,
  D door, M marker, G room, T token, V select, Esc deselect, Ctrl+Z undo,
  Tab cycle "viewing as".
- Colors & settings: every color, door palette, grid lines, campaign, map size.
- Export JSON (re-importable) and PNG. The PNG dialog lets you choose grid
  lines, cell borders, room names, transparent background and scale; the
  image is cropped to the painted area and renders the current view, so a
  player-view export is safe to hand out.
- The status bar under the map shows the cell under the cursor, its room,
  marker and door state — handy for entering link arrival coordinates.

Autosaves about a second after each change.

## Files

- `app.py` – Flask app, schema, admin and player APIs
- `security.py` – auth decorator, hashcash, rate limiting, headers
- `dice.py` – dice expression parser/roller
- `static/procgen.js` – procedural map generator
- `geometry.py` – server-side grid adjacency, door blocking, BFS reveal
- `serve.py` – waitress entry point for production
- `templates/` – login, home, editor, player, error pages
- `static/gridcore.js` – shared geometry + canvas renderer + viewport/minimap
- `static/editor.js`, `static/player.js`, `static/home.js`, `static/login.js`
- `static/pow.js` – browser-side proof of work
- `static/api.js` – fetch wrapper with CSRF header and toasts
