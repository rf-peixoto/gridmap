"""GridMap - Super Metroid style maps for tabletop RPGs, with per-player fog of war.

Run locally:      python app.py
Serve publicly:   python serve.py     (see README)
Set password:     python app.py set-password
"""
import getpass
import json
import os
import re
import secrets
import sqlite3
import sys
import time
from datetime import timedelta

from flask import (Flask, Response, abort, g, jsonify, make_response, redirect,
                   render_template, request, session, url_for)
from werkzeug.security import check_password_hash, generate_password_hash
from itsdangerous import BadSignature, URLSafeTimedSerializer

import geometry as geo
import dice
from security import (LOGIN_POW_BITS, PLAYER_POW_BITS, admin_required,
                      apply_security_headers, issue_challenge, rate_limited,
                      verify_pow)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("GRIDMAP_DB", os.path.join(BASE_DIR, "gridmap.db"))
HTTPS = os.environ.get("GRIDMAP_HTTPS") == "1"

app = Flask(__name__)
app.config.update(
    MAX_CONTENT_LENGTH=8 * 1024 * 1024,
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    SESSION_COOKIE_SECURE=HTTPS,
    SESSION_COOKIE_NAME="gm_admin",
    PERMANENT_SESSION_LIFETIME=timedelta(hours=12),
    JSON_SORT_KEYS=False,
)
app.after_request(apply_security_headers)

DEFAULT_SETTINGS = {
    "colors": {
        "background": "#0d0f16", "grid": "#2a2f45", "fog": "#05060a",
        "cellDefault": "#1f4c8f", "cellBorder": "#9fc1ff",
        "exploredTint": "#ffffff", "revealedTint": "#6a7390",
        "secretHatch": "#ff7ab6", "markerDefault": "#ffd166", "markerText": "#111111",
        "doorDefault": "#4fa3ff", "doorOpen": "#7cff9a", "highlight": "#ffffff",
        "roomLabel": "#c9d1ff", "tokenOutline": "#ffffff",
    },
    "doorPalette": ["#4fa3ff", "#ff5d5d", "#7cff9a", "#ffd166", "#c77dff", "#ffffff"],
    "legendVisible": True, "showGrid": True, "showRoomLabels": True,
}
PLAYER_COLORS = ["#ff5d5d", "#7cff9a", "#4fa3ff", "#ffd166", "#c77dff", "#ff9f43", "#5df2ff", "#ffffff"]


# ====================================================================== db
def get_db():
    if "db" not in g:
        g.db = sqlite3.connect(DB_PATH)
        g.db.row_factory = sqlite3.Row
        g.db.execute("PRAGMA foreign_keys=ON")
        g.db.execute("PRAGMA journal_mode=WAL")
        g.db.execute("PRAGMA synchronous=NORMAL")
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    db = g.pop("db", None)
    if db is not None:
        db.close()


SCHEMA = """
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS maps (
  id TEXT PRIMARY KEY, campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL,
  name TEXT NOT NULL, grid_type TEXT NOT NULL DEFAULT 'square',
  width INTEGER NOT NULL, height INTEGER NOT NULL, cell_size INTEGER NOT NULL DEFAULT 32,
  settings TEXT NOT NULL, data TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  name TEXT NOT NULL, color TEXT NOT NULL, radius INTEGER NOT NULL DEFAULT 1,
  current_map_id TEXT, state TEXT NOT NULL, hp INTEGER, hp_max INTEGER,
  created_at REAL NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  name TEXT NOT NULL, state TEXT NOT NULL, created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS rolls (
  id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  who TEXT NOT NULL, color TEXT NOT NULL, expr TEXT NOT NULL, detail TEXT NOT NULL, total INTEGER NOT NULL, crit TEXT, created_at REAL NOT NULL);
CREATE INDEX IF NOT EXISTS idx_rolls_campaign ON rolls(campaign_id, created_at);
CREATE INDEX IF NOT EXISTS idx_maps_campaign ON maps(campaign_id);
CREATE INDEX IF NOT EXISTS idx_players_campaign ON players(campaign_id);
"""


def kv_get(db, k):
    row = db.execute("SELECT v FROM kv WHERE k=?", (k,)).fetchone()
    return row["v"] if row else None


def kv_set(db, k, v):
    db.execute("INSERT INTO kv (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", (k, v))


def init_db():
    db = sqlite3.connect(DB_PATH)
    db.executescript(SCHEMA)
    # migrate v1 databases (no campaign_id column)
    cols = [r[1] for r in db.execute("PRAGMA table_info(maps)")]
    if "campaign_id" not in cols:
        db.execute("ALTER TABLE maps ADD COLUMN campaign_id TEXT REFERENCES campaigns(id) ON DELETE SET NULL")
    pcols = [r[1] for r in db.execute("PRAGMA table_info(players)")]
    if "hp" not in pcols:
        db.execute("ALTER TABLE players ADD COLUMN hp INTEGER")
        db.execute("ALTER TABLE players ADD COLUMN hp_max INTEGER")
    if "ping" not in pcols:
        db.execute("ALTER TABLE players ADD COLUMN ping TEXT")
    rcols = [r[1] for r in db.execute("PRAGMA table_info(rolls)")]
    if "crit" not in rcols:
        db.execute("ALTER TABLE rolls ADD COLUMN crit TEXT")
    secret = kv_get(db, "secret_key")
    if not secret:
        secret = secrets.token_hex(32)
        kv_set(db, "secret_key", secret)
    env_pw = os.environ.get("GRIDMAP_ADMIN_PASSWORD")
    if env_pw:
        kv_set(db, "admin_password", generate_password_hash(env_pw))
    elif not kv_get(db, "admin_password"):
        pw = secrets.token_urlsafe(12)
        kv_set(db, "admin_password", generate_password_hash(pw))
        print("=" * 60)
        print(f"  Admin password (generated, save it now): {pw}")
        print("  Change it any time with:  python app.py set-password")
        print("=" * 60, flush=True)
    db.commit()
    db.close()
    app.secret_key = secret
    return secret


def set_password_cli():
    init_db()
    pw = getpass.getpass("New admin password: ")
    if len(pw) < 8:
        print("Use at least 8 characters.")
        sys.exit(1)
    if pw != getpass.getpass("Repeat: "):
        print("Passwords do not match.")
        sys.exit(1)
    db = sqlite3.connect(DB_PATH)
    kv_set(db, "admin_password", generate_password_hash(pw))
    db.commit()
    db.close()
    print("Password updated.")


# ====================================================================== helpers
def now():
    return time.time()


def new_id(n=12):
    return secrets.token_hex(n // 2)


def clamp_int(v, lo, hi, default):
    try:
        return max(lo, min(hi, int(v)))
    except (TypeError, ValueError):
        return default


def clean_hp(v):
    try:
        return None if v is None or v == "" else max(-999, min(99999, int(v)))
    except (TypeError, ValueError):
        return None


def apply_hp(obj, body):
    if "hp" in body:
        obj["hp"] = clean_hp(body["hp"])
    if "hpMax" in body:
        obj["hpMax"] = clean_hp(body["hpMax"])
    if obj.get("hpMax") is not None and obj.get("hp") is None:
        obj["hp"] = obj["hpMax"]


def clean_color(v, default):
    if isinstance(v, str) and len(v) == 7 and v[0] == "#":
        try:
            int(v[1:], 16)
            return v.lower()
        except ValueError:
            pass
    return default


def merged_settings(user):
    s = json.loads(json.dumps(DEFAULT_SETTINGS))
    if isinstance(user, dict):
        for k, v in user.items():
            if k == "colors" and isinstance(v, dict):
                for ck, cv in v.items():
                    if ck in s["colors"]:
                        s["colors"][ck] = clean_color(cv, s["colors"][ck])
            elif k == "doorPalette" and isinstance(v, list):
                s[k] = [clean_color(c, "#ffffff") for c in v[:12]]
            elif k in ("legendVisible", "showGrid", "showRoomLabels"):
                s[k] = bool(v)
    return s


def clean_data(data, grid_type="square"):
    """Validate the map body coming from the editor. Drops junk, keeps shape stable."""
    out = {"cells": {}, "markers": [], "rooms": []}
    if not isinstance(data, dict):
        return out
    data = dict(data)
    data["_gridType"] = grid_type
    for k, cell in (data.get("cells") or {}).items():
        if not isinstance(cell, dict):
            continue
        try:
            c, r = (int(x) for x in k.split(","))
        except ValueError:
            continue
        nc = {}
        if cell.get("fill"):
            nc["fill"] = clean_color(cell["fill"], "#1f4c8f")
        if cell.get("border"):
            nc["border"] = clean_color(cell["border"], "#9fc1ff")
        if cell.get("borderOn") is False:
            nc["borderOn"] = False
        if cell.get("secret"):
            nc["secret"] = True
        doors = {}
        for e, d in (cell.get("doors") or {}).items():
            if isinstance(d, dict) and str(e).isdigit() and int(e) < 6:
                nd = {"color": clean_color(d.get("color"), "#4fa3ff"), "open": bool(d.get("open")) and not d.get("locked")}
                if d.get("locked"):
                    nd["locked"] = True
                doors[str(int(e))] = nd
        if doors:
            nc["doors"] = doors
        if nc:
            out["cells"][f"{c},{r}"] = nc
    # a door belongs to one edge; if both cells of a shared edge carry one, keep the first and drop the mirror
    grid_type = data.get("_gridType") or "square"
    seen_edges = set()
    for k in sorted(out["cells"]):
        cell = out["cells"][k]
        if not cell.get("doors"):
            continue
        c, r = (int(x) for x in k.split(","))
        for e in list(cell["doors"]):
            nc, nr = geo.neighbor(grid_type, c, r, int(e))
            sig = frozenset([(c, r, int(e)), (nc, nr, geo.opposite_edge(grid_type, int(e)))])
            if sig in seen_edges:
                del cell["doors"][e]
            else:
                seen_edges.add(sig)
        if not cell["doors"]:
            del cell["doors"]
            if not cell:
                del out["cells"][k]
    for m in (data.get("markers") or [])[:5000]:
        if not isinstance(m, dict):
            continue
        try:
            nm = {"id": str(m.get("id") or new_id(8))[:16], "c": int(m["c"]), "r": int(m["r"]),
                  "type": str(m.get("type") or "poi")[:24], "color": clean_color(m.get("color"), "#ffd166"),
                  "label": str(m.get("label") or "")[:80]}
        except (KeyError, TypeError, ValueError):
            continue
        if m.get("hidden"):
            nm["hidden"] = True
        if m.get("hpMax") is not None:
            nm["hpMax"] = clean_hp(m.get("hpMax"))
            nm["hp"] = clean_hp(m.get("hp"))
            if nm["hp"] is None:
                nm["hp"] = nm["hpMax"]
        t = m.get("target")
        if m.get("linkId") or nm["type"] == "link":
            nm["linkId"] = re.sub(r"[^A-Za-z0-9_-]", "", str(m.get("linkId") or ""))[:24] or new_id(8)
            if isinstance(t, dict):
                try:
                    nm["target"] = {"mapId": str(t.get("mapId") or "")[:16], "c": int(t.get("c", 0)), "r": int(t.get("r", 0))}
                except (TypeError, ValueError):
                    pass
        out["markers"].append(nm)
    for room in (data.get("rooms") or [])[:1000]:
        if not isinstance(room, dict):
            continue
        cells = [str(k)[:16] for k in (room.get("cells") or []) if isinstance(k, str)][:20000]
        out["rooms"].append({"id": str(room.get("id") or new_id(8))[:16], "name": str(room.get("name") or "Room")[:60],
                             "cells": cells})
    return out


def row_to_map(row, include_data=True):
    m = {"id": row["id"], "campaignId": row["campaign_id"], "name": row["name"], "gridType": row["grid_type"],
         "width": row["width"], "height": row["height"], "cellSize": row["cell_size"],
         "settings": merged_settings(json.loads(row["settings"])),
         "createdAt": row["created_at"], "updatedAt": row["updated_at"]}
    if include_data:
        m["data"] = json.loads(row["data"])
        m["data"].setdefault("cells", {})
        m["data"].setdefault("markers", [])
        m["data"].setdefault("rooms", [])
    return m


def row_to_player(row, include_state=True):
    p = {"id": row["id"], "campaignId": row["campaign_id"], "name": row["name"], "color": row["color"],
         "radius": row["radius"], "currentMapId": row["current_map_id"], "createdAt": row["created_at"],
         "hp": row["hp"], "hpMax": row["hp_max"], "ping": json.loads(row["ping"]) if row["ping"] else None}
    if include_state:
        p["state"] = json.loads(row["state"])
    return p


def fetch_map(map_id):
    row = get_db().execute("SELECT * FROM maps WHERE id=?", (map_id,)).fetchone()
    if not row:
        abort(404)
    return row_to_map(row)


def fetch_player(pid):
    row = get_db().execute("SELECT * FROM players WHERE id=?", (pid,)).fetchone()
    if not row:
        abort(404)
    return row_to_player(row)


def save_map_data(map_id, data):
    get_db().execute("UPDATE maps SET data=?, updated_at=? WHERE id=?", (json.dumps(data), now(), map_id))


def save_player(p):
    get_db().execute(
        "UPDATE players SET name=?, color=?, radius=?, current_map_id=?, state=?, hp=?, hp_max=?, updated_at=? WHERE id=?",
        (p["name"], p["color"], p["radius"], p["currentMapId"], json.dumps(p["state"]), p.get("hp"), p.get("hpMax"), now(), p["id"]))


def player_map_state(p, map_id):
    maps = p["state"].setdefault("maps", {})
    return maps.setdefault(map_id, {"explored": {}, "token": None, "mapStation": False})


def place_player(p, m, c, r, path=None):
    """Put a player's token on a map cell and reveal around it (and along `path`). Mutates p."""
    ms = player_map_state(p, m["id"])
    ms["token"] = {"c": c, "r": r}
    p["currentMapId"] = m["id"]
    ms["explored"][f"{c},{r}"] = True          # the cell you stand on is always known
    for step in (path or []) + [(c, r)]:
        for k in geo.reveal_from(m, m["data"]["cells"], step, p["radius"], ms["explored"]):
            ms["explored"][k] = True


def resolve_link(link, from_map):
    """Destination (map row, c, r) for a link marker: explicit target, else a marker sharing its linkId elsewhere."""
    db = get_db()
    t = link.get("target") or {}
    row = db.execute("SELECT * FROM maps WHERE id=?", (t.get("mapId"),)).fetchone() if t.get("mapId") else None
    if row and row["id"] != from_map["id"]:
        return row, int(t.get("c", 0)), int(t.get("r", 0))
    lid = link.get("linkId")
    if lid and from_map["campaignId"]:
        for r2 in db.execute("SELECT * FROM maps WHERE campaign_id=? AND id<>?", (from_map["campaignId"], from_map["id"])).fetchall():
            for mk in json.loads(r2["data"]).get("markers", []):
                if is_link(mk) and mk.get("linkId") == lid:
                    return r2, mk["c"], mk["r"]
    return None, 0, 0


def is_link(mk):
    return bool(mk.get("linkId")) or mk.get("type") == "link"


def link_at(m, c, r):
    return next((mk for mk in m["data"]["markers"] if is_link(mk) and mk["c"] == c and mk["r"] == r), None)


def travel_player(p, m, link):
    """Move p through `link` on map m. Returns True if they left the map."""
    row, tc, tr = resolve_link(link, m)
    if not row:
        return False
    target = row_to_map(row)
    if not geo.in_bounds(target, tc, tr):
        tc, tr = 0, 0
    place_player(p, target, tc, tr)
    return True


def roll_rows(cid, limit=25):
    if not cid:
        return []
    rows = get_db().execute("SELECT * FROM rolls WHERE campaign_id=? ORDER BY created_at DESC LIMIT ?", (cid, limit)).fetchall()
    return [{"id": r["id"], "who": r["who"], "color": r["color"], "expr": r["expr"], "detail": r["detail"], "total": r["total"], "crit": r["crit"], "at": r["created_at"]} for r in rows]


def add_roll(cid, who, color, expr):
    total, detail, crit = dice.roll(expr)
    db = get_db()
    db.execute("INSERT INTO rolls (id,campaign_id,who,color,expr,detail,total,crit,created_at) VALUES (?,?,?,?,?,?,?,?,?)",
               (new_id(), cid, who[:60], color, expr.strip()[:120], detail[:400], total, crit, now()))
    db.execute("DELETE FROM rolls WHERE campaign_id=? AND id NOT IN (SELECT id FROM rolls WHERE campaign_id=? ORDER BY created_at DESC LIMIT 200)", (cid, cid))
    return total, detail


def campaign_version(cid, map_id=None):
    """Cheap change counter for polling: newest write among the campaign's players and maps."""
    db = get_db()
    v = 0.0
    if cid:
        row = db.execute("SELECT MAX(updated_at) FROM players WHERE campaign_id=?", (cid,)).fetchone()
        v = max(v, row[0] or 0.0)
        row = db.execute("SELECT MAX(updated_at) FROM maps WHERE campaign_id=?", (cid,)).fetchone()
        v = max(v, row[0] or 0.0)
        row = db.execute("SELECT MAX(created_at) FROM rolls WHERE campaign_id=?", (cid,)).fetchone()
        v = max(v, row[0] or 0.0)
    if map_id:
        row = db.execute("SELECT updated_at FROM maps WHERE id=?", (map_id,)).fetchone()
        v = max(v, row[0] if row else 0.0)
    return repr(v)


def touch_player(pid):
    get_db().execute("UPDATE players SET updated_at=? WHERE id=?", (now(), pid))


def insert_map(body, default_name, campaign_id=None):
    db = get_db()
    name = (str(body.get("name") or default_name)).strip()[:120]
    grid_type = body.get("gridType") if body.get("gridType") in ("square", "hex") else "square"
    width = clamp_int(body.get("width"), 4, 200, 40)
    height = clamp_int(body.get("height"), 4, 200, 24)
    cell_size = clamp_int(body.get("cellSize"), 8, 128, 32)
    settings = merged_settings(body.get("settings"))
    data = clean_data(body.get("data"), grid_type)
    cid = body.get("campaignId") or campaign_id
    if cid and not db.execute("SELECT 1 FROM campaigns WHERE id=?", (cid,)).fetchone():
        cid = None
    map_id = new_id()
    t = now()
    db.execute("INSERT INTO maps (id,campaign_id,name,grid_type,width,height,cell_size,settings,data,created_at,updated_at)"
               " VALUES (?,?,?,?,?,?,?,?,?,?,?)",
               (map_id, cid, name, grid_type, width, height, cell_size, json.dumps(settings), json.dumps(data), t, t))
    db.commit()
    return map_id


# ====================================================================== auth pages
@app.route("/login", methods=["GET"])
def login():
    if session.get("admin"):
        return redirect(url_for("index"))
    return render_template("login.html", bits=LOGIN_POW_BITS)


@app.route("/api/login/challenge")
@rate_limited("login_challenge", 20)
def login_challenge():
    return jsonify(issue_challenge(LOGIN_POW_BITS))


@app.route("/api/login", methods=["POST"])
@rate_limited("login", 8, burst=5)
def login_post():
    body = request.get_json(force=True, silent=True) or {}
    if not verify_pow(body.get("challenge"), body.get("counter"), LOGIN_POW_BITS):
        return jsonify({"error": "Browser check failed. Reload and try again."}), 400
    pw = str(body.get("password") or "")
    db = get_db()
    if not check_password_hash(kv_get(db, "admin_password"), pw):
        time.sleep(0.5)
        return jsonify({"error": "Wrong password."}), 401
    session.clear()
    session.permanent = True
    session["admin"] = True
    nxt = body.get("next") if isinstance(body.get("next"), str) and body.get("next", "").startswith("/") else "/"
    return jsonify({"ok": True, "next": nxt})


@app.route("/logout", methods=["POST"])
def logout():
    session.clear()
    return redirect(url_for("login"))


# ====================================================================== admin pages
@app.route("/")
@admin_required
def index():
    return render_template("index.html")


@app.route("/map/<map_id>")
@admin_required
def editor(map_id):
    fetch_map(map_id)
    return render_template("editor.html", map_id=map_id)


# ====================================================================== admin api: campaigns
@app.route("/api/overview")
@admin_required
def overview():
    db = get_db()
    campaigns = [dict(r) for r in db.execute("SELECT * FROM campaigns ORDER BY name").fetchall()]
    maps = [row_to_map(r, False) for r in db.execute("SELECT * FROM maps ORDER BY updated_at DESC").fetchall()]
    players = [row_to_player(r, False) for r in db.execute("SELECT * FROM players ORDER BY created_at").fetchall()]
    return jsonify({"campaigns": campaigns, "maps": maps, "players": players})


@app.route("/api/campaigns", methods=["POST"])
@admin_required
def create_campaign():
    body = request.get_json(force=True, silent=True) or {}
    cid = new_id()
    t = now()
    get_db().execute("INSERT INTO campaigns (id,name,created_at,updated_at) VALUES (?,?,?,?)",
                     (cid, str(body.get("name") or "New campaign").strip()[:120], t, t))
    get_db().commit()
    return jsonify({"id": cid}), 201


@app.route("/api/campaigns/<cid>", methods=["PUT"])
@admin_required
def rename_campaign(cid):
    body = request.get_json(force=True, silent=True) or {}
    get_db().execute("UPDATE campaigns SET name=?, updated_at=? WHERE id=?",
                     (str(body.get("name") or "Campaign").strip()[:120], now(), cid))
    get_db().commit()
    return jsonify({"ok": True})


@app.route("/api/campaigns/<cid>", methods=["DELETE"])
@admin_required
def delete_campaign(cid):
    get_db().execute("DELETE FROM campaigns WHERE id=?", (cid,))
    get_db().commit()
    return jsonify({"ok": True})


# ====================================================================== admin api: maps
@app.route("/api/maps", methods=["POST"])
@admin_required
def create_map():
    body = request.get_json(force=True, silent=True) or {}
    return jsonify({"id": insert_map(body, "Untitled map")}), 201


@app.route("/api/maps/<map_id>", methods=["GET"])
@admin_required
def get_map(map_id):
    return jsonify(fetch_map(map_id))


@app.route("/api/maps/<map_id>/context", methods=["GET"])
@admin_required
def map_context(map_id):
    """Everything the editor needs in one call."""
    db = get_db()
    m = fetch_map(map_id)
    version = campaign_version(m["campaignId"], map_id)
    if request.args.get("since") == version:
        return jsonify({"unchanged": True, "version": version})
    ctx = {"map": m, "players": [], "campaignMaps": [], "snapshots": [], "campaign": None, "version": version}
    if m["campaignId"]:
        crow = db.execute("SELECT * FROM campaigns WHERE id=?", (m["campaignId"],)).fetchone()
        ctx["campaign"] = dict(crow) if crow else None
        ctx["players"] = [row_to_player(r) for r in db.execute(
            "SELECT * FROM players WHERE campaign_id=? ORDER BY created_at", (m["campaignId"],)).fetchall()]
        ctx["campaignMaps"] = [{"id": r["id"], "name": r["name"]} for r in db.execute(
            "SELECT id,name FROM maps WHERE campaign_id=? ORDER BY name", (m["campaignId"],)).fetchall()]
        ctx["snapshots"] = [{"id": r["id"], "name": r["name"], "createdAt": r["created_at"]} for r in db.execute(
            "SELECT id,name,created_at FROM snapshots WHERE campaign_id=? ORDER BY created_at DESC", (m["campaignId"],)).fetchall()]
    ctx["allMaps"] = [{"id": r["id"], "name": r["name"], "campaignId": r["campaign_id"]} for r in db.execute(
        "SELECT id,name,campaign_id FROM maps ORDER BY name").fetchall()]
    ctx["rolls"] = roll_rows(m["campaignId"])
    ctx["now"] = now()
    return jsonify(ctx)


@app.route("/api/maps/<map_id>", methods=["PUT"])
@admin_required
def update_map(map_id):
    db = get_db()
    old = fetch_map(map_id)
    body = request.get_json(force=True, silent=True) or {}
    name = str(body.get("name") or old["name"]).strip()[:120]
    width = clamp_int(body.get("width"), 4, 200, old["width"])
    height = clamp_int(body.get("height"), 4, 200, old["height"])
    cell_size = clamp_int(body.get("cellSize"), 8, 128, old["cellSize"])
    settings = merged_settings(body["settings"]) if "settings" in body else old["settings"]
    data = clean_data(body["data"], old["gridType"]) if "data" in body else old["data"]
    cid = old["campaignId"]
    if "campaignId" in body:
        cid = body["campaignId"] or None
        if cid and not db.execute("SELECT 1 FROM campaigns WHERE id=?", (cid,)).fetchone():
            cid = None
    db.execute("UPDATE maps SET name=?,campaign_id=?,width=?,height=?,cell_size=?,settings=?,data=?,updated_at=? WHERE id=?",
               (name, cid, width, height, cell_size, json.dumps(settings), json.dumps(data), now(), map_id))
    db.commit()
    return jsonify({"ok": True, "updatedAt": now()})


@app.route("/api/maps/<map_id>", methods=["DELETE"])
@admin_required
def delete_map(map_id):
    db = get_db()
    db.execute("DELETE FROM maps WHERE id=?", (map_id,))
    db.execute("UPDATE players SET current_map_id=NULL WHERE current_map_id=?", (map_id,))
    db.commit()
    return jsonify({"ok": True})


@app.route("/api/maps/<map_id>/duplicate", methods=["POST"])
@admin_required
def duplicate_map(map_id):
    m = fetch_map(map_id)
    m["name"] += " (copy)"
    return jsonify({"id": insert_map(m, m["name"], m["campaignId"])}), 201


@app.route("/api/maps/<map_id>/export", methods=["GET"])
@admin_required
def export_map(map_id):
    m = fetch_map(map_id)
    m.pop("id", None)
    m.pop("campaignId", None)
    m["format"] = "gridmap-v2"
    safe = "".join(ch if ch.isalnum() or ch in "-_ " else "_" for ch in m["name"]).strip() or "map"
    return Response(json.dumps(m, indent=2), mimetype="application/json",
                    headers={"Content-Disposition": f'attachment; filename="{safe}.json"'})


@app.route("/api/maps/import", methods=["POST"])
@admin_required
def import_map():
    body = request.get_json(force=True, silent=True)
    if not isinstance(body, dict) or not isinstance(body.get("data"), dict):
        return jsonify({"error": "Not a GridMap export file."}), 400
    body = dict(body)
    body.pop("id", None)
    return jsonify({"id": insert_map(body, "Imported map", request.args.get("campaign"))}), 201


def apply_reveal(p, map_id, m, action, cell_keys):
    ms = player_map_state(p, map_id)
    if action == "station_on":
        ms["mapStation"] = True
    elif action == "station_off":
        ms["mapStation"] = False
    else:
        keys = list(m["data"]["cells"].keys()) if cell_keys == "all" else [str(k)[:16] for k in cell_keys]
        if action == "reveal":
            for k in keys:
                if k in m["data"]["cells"]:
                    ms["explored"][k] = True
        elif action == "hide":
            for k in keys:
                ms["explored"].pop(k, None)


@app.route("/api/maps/<map_id>/reveal", methods=["POST"])
@admin_required
def bulk_reveal(map_id):
    """Delta updates to players' fog: {players:'all'|[ids], cells:'all'|[keys], action:reveal|hide|station_on|station_off}."""
    m = fetch_map(map_id)
    body = request.get_json(force=True, silent=True) or {}
    action = body.get("action")
    if action not in ("reveal", "hide", "station_on", "station_off"):
        return jsonify({"error": "Unknown action."}), 400
    cells = body.get("cells", "all")
    if cells != "all" and not isinstance(cells, list):
        return jsonify({"error": "cells must be 'all' or a list."}), 400
    db = get_db()
    if body.get("players") == "all":
        rows = db.execute("SELECT * FROM players WHERE campaign_id=?", (m["campaignId"],)).fetchall()
    else:
        ids = [str(i) for i in (body.get("players") or [])][:100]
        rows = [r for i in ids for r in db.execute("SELECT * FROM players WHERE id=? AND campaign_id=?", (i, m["campaignId"])).fetchall()]
    out = []
    for row in rows:
        p = row_to_player(row)
        apply_reveal(p, map_id, m, action, cells)
        save_player(p)
        out.append(p)
    db.commit()
    return jsonify({"players": out, "version": campaign_version(m["campaignId"], map_id)})


@app.route("/api/maps/<map_id>/door", methods=["POST"])
@admin_required
def admin_toggle_door(map_id):
    """Open/close the door on edge e of cell (c,r), wherever it is stored."""
    m = fetch_map(map_id)
    body = request.get_json(force=True, silent=True) or {}
    c, r, e = clamp_int(body.get("c"), 0, 999, -1), clamp_int(body.get("r"), 0, 999, -1), clamp_int(body.get("edge"), 0, 5, -1)
    door = geo.door_on_edge(m["gridType"], m["data"]["cells"], c, r, e)
    if not door:
        return jsonify({"error": "No door on that edge."}), 404
    if "locked" in body and not body["locked"]:
        door.pop("locked", None)
    if "locked" in body:
        if body["locked"]:
            door["locked"] = True
            door["open"] = False
    elif "open" in body:
        door["open"] = bool(body["open"])
    else:
        door["open"] = not door.get("open")
    if door.get("locked") and door.get("open"):
        door["open"] = False
    save_map_data(map_id, m["data"])
    get_db().commit()
    return jsonify({"open": door["open"], "locked": bool(door.get("locked")), "version": campaign_version(m["campaignId"], map_id)})


@app.route("/api/maps/<map_id>/marker", methods=["POST"])
@admin_required
def admin_update_marker(map_id):
    """Small in-place marker update used in Play mode: move it, set HP or label."""
    m = fetch_map(map_id)
    body = request.get_json(force=True, silent=True) or {}
    mk = next((x for x in m["data"]["markers"] if x["id"] == str(body.get("id"))), None)
    if not mk:
        return jsonify({"error": "Marker not found."}), 404
    if "c" in body and "r" in body:
        c, r = clamp_int(body["c"], 0, 999, -1), clamp_int(body["r"], 0, 999, -1)
        if not geo.in_bounds(m, c, r):
            return jsonify({"error": "Out of bounds."}), 400
        mk["c"], mk["r"] = c, r
    if "label" in body:
        mk["label"] = str(body["label"])[:80]
    if "hidden" in body:
        if body["hidden"]:
            mk["hidden"] = True
        else:
            mk.pop("hidden", None)
    apply_hp(mk, body)
    if mk.get("hpMax") is None:
        mk.pop("hp", None)
        mk.pop("hpMax", None)
    save_map_data(map_id, m["data"])
    get_db().commit()
    return jsonify({"marker": mk, "version": campaign_version(m["campaignId"], map_id)})


@app.route("/api/maps/<map_id>/return-link", methods=["POST"])
@admin_required
def create_return_link(map_id):
    """Place a link marker on this map that points back at (fromMapId, c, r) and shares linkId."""
    target = fetch_map(map_id)
    body = request.get_json(force=True, silent=True) or {}
    c, r = clamp_int(body.get("c"), 0, 999, -1), clamp_int(body.get("r"), 0, 999, -1)
    if not geo.in_bounds(target, c, r):
        return jsonify({"error": "Arrival cell is outside the destination map."}), 400
    if any(mk["c"] == c and mk["r"] == r for mk in target["data"]["markers"]):
        return jsonify({"error": "The arrival cell already has a marker."}), 409
    lid = re.sub(r"[^A-Za-z0-9_-]", "", str(body.get("linkId") or ""))[:24] or new_id(8)
    mtype = str(body.get("type") or "link")[:24]
    target["data"]["markers"].append({"id": new_id(8), "c": c, "r": r, "type": mtype, "linkId": lid,
                                      "color": clean_color(body.get("color"), "#ffd166"), "label": str(body.get("label") or "")[:80],
                                      "target": {"mapId": str(body.get("fromMapId") or "")[:16], "c": clamp_int(body.get("fromC"), 0, 999, 0),
                                                 "r": clamp_int(body.get("fromR"), 0, 999, 0)}})
    save_map_data(map_id, target["data"])
    get_db().commit()
    return jsonify({"ok": True})


@app.route("/api/campaigns/<cid>/roll", methods=["POST"])
@admin_required
@rate_limited("admin_roll", 60)
def admin_roll(cid):
    body = request.get_json(force=True, silent=True) or {}
    try:
        total, detail = add_roll(cid, str(body.get("who") or "GM"), "#e8b04b", str(body.get("expr") or ""))
    except dice.DiceError as e:
        return jsonify({"error": str(e)}), 400
    get_db().commit()
    return jsonify({"total": total, "detail": detail, "rolls": roll_rows(cid)})


# ====================================================================== admin api: players
@app.route("/api/campaigns/<cid>/players", methods=["POST"])
@admin_required
def create_player(cid):
    db = get_db()
    if not db.execute("SELECT 1 FROM campaigns WHERE id=?", (cid,)).fetchone():
        abort(404)
    body = request.get_json(force=True, silent=True) or {}
    count = db.execute("SELECT COUNT(*) FROM players WHERE campaign_id=?", (cid,)).fetchone()[0]
    pid = secrets.token_urlsafe(24)
    t = now()
    hp = {}
    apply_hp(hp, body)
    db.execute("INSERT INTO players (id,campaign_id,name,color,radius,current_map_id,state,hp,hp_max,created_at,updated_at)"
               " VALUES (?,?,?,?,?,?,?,?,?,?,?)",
               (pid, cid, str(body.get("name") or f"Player {count + 1}").strip()[:60],
                clean_color(body.get("color"), PLAYER_COLORS[count % len(PLAYER_COLORS)]),
                clamp_int(body.get("radius"), 0, 20, 1), None, json.dumps({"maps": {}}), hp.get("hp"), hp.get("hpMax"), t, t))
    db.commit()
    return jsonify(fetch_player(pid)), 201


@app.route("/api/players/<pid>", methods=["PUT"])
@admin_required
def update_player(pid):
    p = fetch_player(pid)
    body = request.get_json(force=True, silent=True) or {}
    if "name" in body:
        p["name"] = str(body["name"]).strip()[:60] or p["name"]
    if "color" in body:
        p["color"] = clean_color(body["color"], p["color"])
    if "radius" in body:
        p["radius"] = clamp_int(body["radius"], 0, 20, p["radius"])
    if "currentMapId" in body:
        p["currentMapId"] = body["currentMapId"] or None
    apply_hp(p, body)
    if "state" in body and isinstance(body["state"], dict):
        # only accept the per-map shape we know
        maps = {}
        for mid, ms in (body["state"].get("maps") or {}).items():
            if not isinstance(ms, dict):
                continue
            tok = ms.get("token")
            maps[str(mid)[:16]] = {
                "explored": {str(k)[:16]: True for k, v in (ms.get("explored") or {}).items() if v},
                "token": {"c": int(tok["c"]), "r": int(tok["r"])} if isinstance(tok, dict) else None,
                "mapStation": bool(ms.get("mapStation")),
            }
        p["state"] = {"maps": maps}
    save_player(p)
    get_db().commit()
    return jsonify(p)


@app.route("/api/players/<pid>/place", methods=["POST"])
@admin_required
def admin_place_player(pid):
    """Admin puts a token on a map cell (reveals around it)."""
    p = fetch_player(pid)
    body = request.get_json(force=True, silent=True) or {}
    m = fetch_map(str(body.get("mapId") or ""))
    c, r = clamp_int(body.get("c"), 0, 999, -1), clamp_int(body.get("r"), 0, 999, -1)
    if not geo.in_bounds(m, c, r):
        return jsonify({"error": "Out of bounds."}), 400
    place_player(p, m, c, r)
    save_player(p)
    get_db().commit()
    return jsonify(p)


@app.route("/api/players/<pid>", methods=["DELETE"])
@admin_required
def delete_player(pid):
    get_db().execute("DELETE FROM players WHERE id=?", (pid,))
    get_db().commit()
    return jsonify({"ok": True})


# ====================================================================== admin api: snapshots
def campaign_state(cid):
    db = get_db()
    players = {r["id"]: {"currentMapId": r["current_map_id"], "state": json.loads(r["state"])}
               for r in db.execute("SELECT * FROM players WHERE campaign_id=?", (cid,)).fetchall()}
    doors = {}
    for r in db.execute("SELECT id, data FROM maps WHERE campaign_id=?", (cid,)).fetchall():
        d = {}
        for k, cell in (json.loads(r["data"]).get("cells") or {}).items():
            for e, door in (cell.get("doors") or {}).items():
                if door.get("open"):
                    d.setdefault(k, []).append(e)
        doors[r["id"]] = d
    return {"players": players, "doors": doors}


@app.route("/api/campaigns/<cid>/snapshots", methods=["POST"])
@admin_required
def create_snapshot(cid):
    body = request.get_json(force=True, silent=True) or {}
    sid = new_id()
    get_db().execute("INSERT INTO snapshots (id,campaign_id,name,state,created_at) VALUES (?,?,?,?,?)",
                     (sid, cid, str(body.get("name") or "Snapshot").strip()[:80], json.dumps(campaign_state(cid)), now()))
    get_db().commit()
    return jsonify({"id": sid}), 201


@app.route("/api/snapshots/<sid>/restore", methods=["POST"])
@admin_required
def restore_snapshot(sid):
    db = get_db()
    row = db.execute("SELECT * FROM snapshots WHERE id=?", (sid,)).fetchone()
    if not row:
        abort(404)
    st = json.loads(row["state"])
    for pid, ps in st.get("players", {}).items():
        db.execute("UPDATE players SET current_map_id=?, state=?, updated_at=? WHERE id=? AND campaign_id=?",
                   (ps.get("currentMapId"), json.dumps(ps.get("state") or {"maps": {}}), now(), pid, row["campaign_id"]))
    for mid, open_doors in st.get("doors", {}).items():
        mrow = db.execute("SELECT data FROM maps WHERE id=?", (mid,)).fetchone()
        if not mrow:
            continue
        data = json.loads(mrow["data"])
        for k, cell in (data.get("cells") or {}).items():
            for e, door in (cell.get("doors") or {}).items():
                door["open"] = e in (open_doors.get(k) or [])
        save_map_data(mid, data)
    db.commit()
    return jsonify({"ok": True})


@app.route("/api/snapshots/<sid>", methods=["DELETE"])
@admin_required
def delete_snapshot(sid):
    get_db().execute("DELETE FROM snapshots WHERE id=?", (sid,))
    get_db().commit()
    return jsonify({"ok": True})


# ====================================================================== player side
def player_serializer():
    return URLSafeTimedSerializer(app.secret_key, salt="player-session")


def require_player(pid):
    """Valid link + valid short-lived player cookie (issued after proof of work)."""
    row = get_db().execute("SELECT * FROM players WHERE id=?", (pid,)).fetchone()
    if not row:
        abort(404)
    tok = request.cookies.get("gm_player")
    try:
        data = player_serializer().loads(tok or "", max_age=12 * 3600)
    except BadSignature:
        abort(401)
    if data != pid:
        abort(401)
    return row_to_player(row)


@app.route("/p/<pid>")
@rate_limited("player_page", 60)
def player_page(pid):
    row = get_db().execute("SELECT id FROM players WHERE id=?", (pid,)).fetchone()
    if not row:
        abort(404)
    return render_template("player.html", player_id=pid, bits=PLAYER_POW_BITS)


@app.route("/api/p/<pid>/challenge")
@rate_limited("player_challenge", 20)
def player_challenge(pid):
    if not get_db().execute("SELECT 1 FROM players WHERE id=?", (pid,)).fetchone():
        abort(404)
    return jsonify(issue_challenge(PLAYER_POW_BITS))


@app.route("/api/p/<pid>/session", methods=["POST"])
@rate_limited("player_session", 20)
def player_session(pid):
    if not get_db().execute("SELECT 1 FROM players WHERE id=?", (pid,)).fetchone():
        abort(404)
    body = request.get_json(force=True, silent=True) or {}
    if not verify_pow(body.get("challenge"), body.get("counter"), PLAYER_POW_BITS):
        return jsonify({"error": "Browser check failed."}), 400
    resp = make_response(jsonify({"ok": True}))
    resp.set_cookie("gm_player", player_serializer().dumps(pid), max_age=12 * 3600,
                    httponly=True, samesite="Lax", secure=HTTPS, path=f"/api/p/{pid}")
    return resp


def player_view(p):
    """Filter a map down to what this player is allowed to see."""
    empty = {"player": {"name": p["name"], "color": p["color"], "radius": p["radius"], "hp": p.get("hp"), "hpMax": p.get("hpMax")},
             "map": None, "rolls": roll_rows(p["campaignId"]), "version": campaign_version(p["campaignId"])}
    if not p["currentMapId"]:
        return empty
    row = get_db().execute("SELECT * FROM maps WHERE id=?", (p["currentMapId"],)).fetchone()
    if not row:
        return empty
    m = row_to_map(row)
    ms = player_map_state(p, m["id"])
    explored = ms.get("explored") or {}
    station = bool(ms.get("mapStation"))
    cells = {}
    all_cells = m["data"]["cells"]
    for k, cell in all_cells.items():
        if explored.get(k):
            vis = "full"
        elif station and not cell.get("secret"):
            vis = "dim"
        else:
            continue
        cells[k] = {"fill": cell.get("fill"), "border": cell.get("border"), "borderOn": cell.get("borderOn", True),
                    "doors": dict(cell.get("doors") or {}), "vis": vis}
    # doors stored on a hidden neighbour but facing a visible cell: mirror them onto the visible cell
    for k in list(cells.keys()):
        c, r = (int(x) for x in k.split(","))
        for e in range(geo.edge_count(m["gridType"])):
            if str(e) in cells[k]["doors"]:
                continue
            nc, nr = geo.neighbor(m["gridType"], c, r, e)
            nk = f"{nc},{nr}"
            if nk in cells:
                continue
            d = ((all_cells.get(nk) or {}).get("doors") or {}).get(str(geo.opposite_edge(m["gridType"], e)))
            if d:
                cells[k]["doors"][str(e)] = dict(d)
    markers = []
    for mk in m["data"]["markers"]:
        k = f"{mk['c']},{mk['r']}"
        if explored.get(k) and not mk.get("hidden"):
            out = {k2: mk.get(k2) for k2 in ("id", "c", "r", "type", "color", "label", "hp", "hpMax")}
            if is_link(mk):
                out["isLink"] = True
                trow, _, _ = resolve_link(mk, m)
                out["targetName"] = trow["name"] if trow else None
            markers.append(out)
    others, pings = [], []
    for r2 in get_db().execute("SELECT * FROM players WHERE campaign_id=? AND current_map_id=? AND id<>?",
                              (p["campaignId"], m["id"], p["id"])).fetchall():
        st = json.loads(r2["state"]).get("maps", {}).get(m["id"]) or {}
        tok = st.get("token")
        if tok and explored.get(f"{tok['c']},{tok['r']}"):
            others.append({"name": r2["name"], "color": r2["color"], "c": tok["c"], "r": tok["r"], "hp": r2["hp"], "hpMax": r2["hp_max"]})
        ping = json.loads(r2["ping"]) if r2["ping"] else None
        if ping and ping.get("mapId") == m["id"] and now() - ping.get("t", 0) < 10:
            pings.append({"name": r2["name"], "color": r2["color"], "c": ping["c"], "r": ping["r"], "t": ping["t"]})
    own = p.get("ping")
    if own and own.get("mapId") == m["id"] and now() - own.get("t", 0) < 10:
        pings.append({"name": p["name"], "color": p["color"], "c": own["c"], "r": own["r"], "t": own["t"]})
    token = ms.get("token")
    can_travel = None
    doors_here = []
    if token:
        lk = link_at(m, token["c"], token["r"])
        if lk:
            trow, _, _ = resolve_link(lk, m)
            if trow:
                can_travel = {"markerId": lk["id"], "mapName": trow["name"]}
        for e in range(geo.edge_count(m["gridType"])):
            d = geo.door_on_edge(m["gridType"], m["data"]["cells"], token["c"], token["r"], e)
            if d:
                doors_here.append({"edge": e, "open": bool(d.get("open")), "locked": bool(d.get("locked")), "color": d.get("color")})
    return {
        "player": {"name": p["name"], "color": p["color"], "radius": p["radius"], "token": token, "hp": p.get("hp"), "hpMax": p.get("hpMax")},
        "map": {"id": m["id"], "name": m["name"], "gridType": m["gridType"], "width": m["width"],
                "height": m["height"], "cellSize": m["cellSize"],
                "settings": {"colors": m["settings"]["colors"], "showGrid": m["settings"]["showGrid"], "legendVisible": m["settings"]["legendVisible"]},
                "cells": cells, "markers": markers, "mapStation": station},
        "others": others, "pings": pings, "canTravel": can_travel, "doorsHere": doors_here, "now": now(),
        "rolls": roll_rows(p["campaignId"]),
        "version": campaign_version(p["campaignId"], m["id"]),
    }


@app.route("/api/p/<pid>/state")
@rate_limited("player_state", 120)
def player_state(pid):
    p = require_player(pid)
    version = campaign_version(p["campaignId"], p["currentMapId"])
    if request.args.get("since") == version:
        return jsonify({"unchanged": True, "version": version})
    return jsonify(player_view(p))


@app.route("/api/p/<pid>/move", methods=["POST"])
@rate_limited("player_move", 90)
def player_move(pid):
    p = require_player(pid)
    if not p["currentMapId"]:
        return jsonify({"error": "The GM has not placed you on a map yet."}), 400
    m = fetch_map(p["currentMapId"])
    ms = player_map_state(p, m["id"])
    if not ms.get("token"):
        return jsonify({"error": "The GM has not placed your token yet."}), 400
    body = request.get_json(force=True, silent=True) or {}
    c, r = clamp_int(body.get("c"), 0, 999, -1), clamp_int(body.get("r"), 0, 999, -1)
    cur = (ms["token"]["c"], ms["token"]["r"])
    path = geo.find_path(m, m["data"]["cells"], cur, (c, r), explored=ms.get("explored"))
    if path is None:
        return jsonify({"error": "There is no open way to get there."}), 400
    place_player(p, m, c, r, path)
    link = link_at(m, c, r)
    if link:
        travel_player(p, m, link)
    save_player(p)
    get_db().commit()
    return jsonify(player_view(p))


@app.route("/api/p/<pid>/door", methods=["POST"])
@rate_limited("player_door", 60)
def player_door(pid):
    p = require_player(pid)
    if not p["currentMapId"]:
        abort(400)
    m = fetch_map(p["currentMapId"])
    ms = player_map_state(p, m["id"])
    tok = ms.get("token")
    if not tok:
        abort(400)
    body = request.get_json(force=True, silent=True) or {}
    e = clamp_int(body.get("edge"), 0, 5, -1)
    door = geo.door_on_edge(m["gridType"], m["data"]["cells"], tok["c"], tok["r"], e)
    if not door:
        return jsonify({"error": "No door there."}), 400
    if door.get("locked"):
        return jsonify({"error": "That door is locked."}), 400
    door["open"] = not door.get("open")
    save_map_data(m["id"], m["data"])
    if door["open"]:   # opening a door lets you see through it
        place_player(p, m, tok["c"], tok["r"])
        save_player(p)
    get_db().commit()
    return jsonify(player_view(p))


@app.route("/api/p/<pid>/hp", methods=["POST"])
@rate_limited("player_hp", 60)
def player_hp(pid):
    p = require_player(pid)
    body = request.get_json(force=True, silent=True) or {}
    apply_hp(p, body)
    save_player(p)
    get_db().commit()
    return jsonify(player_view(p))


@app.route("/api/p/<pid>/roll", methods=["POST"])
@rate_limited("player_roll", 40)
def player_roll(pid):
    p = require_player(pid)
    body = request.get_json(force=True, silent=True) or {}
    try:
        add_roll(p["campaignId"], p["name"], p["color"], str(body.get("expr") or ""))
    except dice.DiceError as e:
        return jsonify({"error": str(e)}), 400
    get_db().commit()
    return jsonify(player_view(p))


@app.route("/api/p/<pid>/ping", methods=["POST"])
@rate_limited("player_ping", 30)
def player_ping(pid):
    p = require_player(pid)
    if not p["currentMapId"]:
        abort(400)
    body = request.get_json(force=True, silent=True) or {}
    c, r = clamp_int(body.get("c"), 0, 999, -1), clamp_int(body.get("r"), 0, 999, -1)
    m = fetch_map(p["currentMapId"])
    if not geo.in_bounds(m, c, r):
        abort(400)
    get_db().execute("UPDATE players SET ping=?, updated_at=? WHERE id=?",
                     (json.dumps({"mapId": m["id"], "c": c, "r": r, "t": now()}), now(), p["id"]))
    get_db().commit()
    return jsonify({"ok": True})


@app.route("/api/p/<pid>/travel", methods=["POST"])
@rate_limited("player_travel", 30)
def player_travel(pid):
    p = require_player(pid)
    if not p["currentMapId"]:
        abort(400)
    m = fetch_map(p["currentMapId"])
    tok = player_map_state(p, m["id"]).get("token")
    if not tok:
        abort(400)
    link = link_at(m, tok["c"], tok["r"])
    if not link:
        return jsonify({"error": "There is no exit here."}), 400
    if not travel_player(p, m, link):
        return jsonify({"error": "That exit leads nowhere yet."}), 400
    save_player(p)
    get_db().commit()
    return jsonify(player_view(p))


# ====================================================================== errors & misc
@app.errorhandler(404)
def not_found(_e):
    if request.path.startswith("/api/"):
        return jsonify({"error": "Not found."}), 404
    return render_template("error.html", code=404, text="Not Found"), 404


@app.errorhandler(401)
def unauthorized(_e):
    return jsonify({"error": "Unauthorized."}), 401


@app.errorhandler(403)
def forbidden(_e):
    return jsonify({"error": "Forbidden."}), 403


@app.errorhandler(413)
def too_large(_e):
    return jsonify({"error": "Request too large."}), 413


@app.errorhandler(500)
def server_error(_e):
    if request.path.startswith("/api/"):
        return jsonify({"error": "Internal server error."}), 500
    return render_template("error.html", code=500, text="Internal Server Error"), 500


@app.route("/api/defaults")
@admin_required
def defaults():
    return jsonify(DEFAULT_SETTINGS)


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "set-password":
        set_password_cli()
        sys.exit(0)
    init_db()
    app.run(debug=False, threaded=True, host=os.environ.get("GRIDMAP_HOST", "127.0.0.1"), port=int(os.environ.get("GRIDMAP_PORT", "5000")))
else:
    init_db()
