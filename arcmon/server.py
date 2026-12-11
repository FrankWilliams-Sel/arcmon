"""Dashboard web server: static page + JSON API, with an optional background collection timer."""
import hashlib
import json
import os
import re
import threading
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from . import collector, db

WEB_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "web")
_lock = threading.Lock()
_state = {"running": False, "last_error": None, "next_run": None, "regions": None}


def _rows(conn, sql, args=()):
    return [dict(r) for r in conn.execute(sql, args)]


def _since(days):
    return (datetime.now(timezone.utc) - timedelta(days=days)).replace(microsecond=0).isoformat()


def meta(conn):
    last = conn.execute("SELECT * FROM runs WHERE status='ok' ORDER BY id DESC LIMIT 1").fetchone()
    fx_run = conn.execute("SELECT MAX(run_id) FROM fx").fetchone()[0]
    fx = {r["currency"]: r["per_usd"] for r in conn.execute("SELECT * FROM fx WHERE run_id=?", (fx_run,))} if fx_run else {}
    fx_src = conn.execute("SELECT source FROM fx WHERE run_id=? LIMIT 1", (fx_run,)).fetchone() if fx_run else None
    have = {r[0] for r in conn.execute("SELECT DISTINCT region FROM products")}
    latest_any = conn.execute("SELECT MAX(id) FROM runs").fetchone()[0]   # health of the latest run, even a failed one
    regions = [{"code": k, **{x: v[x] for x in ("name", "name_en", "flag", "currency", "vat", "markets", "kind")},
                "has_data": k in have, "size_pool": next((p for p, m in collector.SIZE_POOLS.items() if k in m), None)}
               for k, v in collector.REGIONS.items()]
    return {
        "regions": regions,
        "base": collector.BASE_REGION,
        "fx": fx,
        "fx_source": fx_src["source"] if fx_src else None,
        "last_run": dict(last) if last else None,
        "runs": conn.execute("SELECT COUNT(*) FROM runs WHERE status='ok'").fetchone()[0],
        "collector": {k: _state[k] for k in ("running", "last_error", "next_run")},
        "anomalies": _rows(conn, "SELECT region, market, kind, detail FROM anomalies WHERE run_id = ?", (latest_any,)),
        "watch": [r[0] for r in conn.execute("SELECT pid FROM watch ORDER BY added_at")],   # followed from Telegram / alerts.json
        "telegram_bot": db.kv_get(conn, "tg_bot"),   # bot username, for "follow in Telegram" links
    }


def overview(conn, region):
    series = _rows(conn, "SELECT rs.*, r.started_at AS ts FROM run_stats rs JOIN runs r ON r.id = rs.run_id "
                         "WHERE r.status='ok' AND rs.region=? ORDER BY rs.run_id", (region,))
    latest = {}
    for s in series:
        latest[s["market"]] = s
    week = {r["type"]: r["n"] for r in conn.execute(
        "SELECT type, COUNT(*) n FROM events WHERE ts >= ? AND region=? GROUP BY type", (_since(7), region))}
    week_m = {}  # same, split by channel (Outlet / full-price), for the per-section KPIs
    for r in conn.execute("SELECT market, type, COUNT(*) n FROM events WHERE ts >= ? AND region=? GROUP BY market, type",
                          (_since(7), region)):
        week_m.setdefault(r["market"], {})[r["type"]] = r["n"]
    # latest stats per region/market (for the cross-region summary)
    summary = _rows(conn, """SELECT rs.* FROM run_stats rs JOIN runs r ON r.id = rs.run_id
                             WHERE r.status='ok' AND rs.run_id = (SELECT MAX(run_id) FROM run_stats x
                               WHERE x.region = rs.region AND x.market = rs.market)""")
    # active promotions anywhere: latest sale_start/sale_end per region+market is a start within 14 days
    active_sales = []
    for r in conn.execute("SELECT DISTINCT region, market FROM events WHERE type IN ('sale_start','sale_end')"):
        ev = conn.execute("SELECT * FROM events WHERE region=? AND market=? AND type IN ('sale_start','sale_end') "
                          "ORDER BY id DESC LIMIT 1", (r["region"], r["market"])).fetchone()
        if ev and ev["type"] == "sale_start" and ev["ts"] >= _since(14):
            active_sales.append(dict(ev))
    # the official site's own sale messages showing right now (Outlet and full price), in page order
    promos = _rows(conn, "SELECT market, text, url, pct, first_ts AS since FROM promos WHERE region=? AND active=1 "
                         "ORDER BY market = 'mainline', first_run, rowid", (region,))
    return {"latest": latest, "series": series, "week": week, "week_m": week_m, "summary": summary,
            "active_sales": active_sales, "promos": promos}


NA_REGIONS = ("ca", "us")
UNIVERSAL_SIZE = re.compile(r"(X{0,4}S|M|X{0,4}L|One Size|NA|N/A|OS|O/S)", re.I)


def _na_maps(conn):
    """Per model: size id -> North American label, taken from the same model's CA/US product page.
    (Size ids are only consistent within a model: id 12463 is a men's 7 on one shoe and an 8 on another.)"""
    out = {}
    for r in conn.execute("SELECT pid, sizes FROM products WHERE region IN ('ca', 'us') AND sizes IS NOT NULL "
                          "ORDER BY region = 'ca'"):  # CA rows last, so Canada wins
        sz = json.loads(r["sizes"])
        m = out.setdefault(r["pid"], {})
        for i, lab in zip(sz.get("id") or [], sz["s"]):
            if i:
                m[i] = lab
    return out


def _size_summary(js, region, na):
    """-> (size grid with canonical keys "k", in-stock labels, in-stock canonical keys, low-stock labels).
    Canonical key = the North American label of that size (so EU 42 2/3 and US 9 match). A foreign label that
    can't be mapped gets a "?" prefix so it never matches a pick; letter sizes are universal."""
    if not js:
        return None, None, None, None
    sz = json.loads(js)
    if "k" not in sz:  # Shopify regions store their own keys
        if region in NA_REGIONS:
            sz["k"] = list(sz["s"])
        else:
            ids = sz.get("id") or [None] * len(sz["s"])
            sz["k"] = [na[i] if i in na else (lab if UNIVERSAL_SIZE.fullmatch(lab) else "?" + lab)
                       for i, lab in zip(ids, sz["s"])]
    best = {}
    for _, si, st in sz["v"]:
        best[si] = max(best.get(si, 0), st)
    n = range(len(sz["s"]))
    return (sz, [sz["s"][i] for i in n if best.get(i, 0) > 0], [sz["k"][i] for i in n if best.get(i, 0) > 0],
            [sz["s"][i] for i in n if best.get(i, 0) == 1])


def products(conn, region):
    hist = defaultdict(list)
    for r in conn.execute("SELECT market, pid, price_min FROM snapshots WHERE region=? ORDER BY run_id", (region,)):
        hist[(r["market"], r["pid"])].append(r["price_min"])
    last_change = {}
    for r in conn.execute("SELECT market, pid, type, old_price, new_price, ts FROM events WHERE region=? AND "
                          "pid IS NOT NULL AND type IN ('drop','markdown','raise','new','back') ORDER BY id", (region,)):
        last_change[(r["market"], r["pid"])] = dict(r)
    rows = _rows(conn, "SELECT * FROM products WHERE region=?", (region,))
    na = _na_maps(conn)
    by_key = {(r["market"], r["pid"]): r for r in rows}
    baseline_run = {m: conn.execute("SELECT MIN(run_id) FROM run_stats WHERE region=? AND market=?", (region, m)).fetchone()[0]
                    for m in collector.MARKETS}
    out = []
    for r in rows:
        k = (r["market"], r["pid"])
        h = [x for x in hist.get(k, []) if x is not None]
        other = by_key.get(("mainline" if r["market"] == "outlet" else "outlet", r["pid"]))
        sz, in_sizes, in_keys, low_sizes = _size_summary(r.pop("sizes", None), region, na.get(r["pid"], {}))
        r.update({
            "sz": sz, "in_sizes": in_sizes, "in_keys": in_keys, "low_sizes": low_sizes,
            "spark": h[-40:],
            "lowest": min(h) if h else r["price_min"],
            "highest": max(h) if h else r["price_min"],
            "observations": len(h),
            "last_change": last_change.get(k),
            "is_baseline": r["first_seen_run"] == baseline_run.get(r["market"]),
            "other": {"market": other["market"], "price_min": other["price_min"], "regular_price": other["regular_price"],
                      "active": other["active"], "url": other["url"]} if other else None,
        })
        out.append(r)
    return out


def compare(conn):
    """Every active model with its current price in each region/market (original currency)."""
    items, na = {}, _na_maps(conn)
    for r in conn.execute("SELECT * FROM products WHERE active=1 ORDER BY region='ca' DESC, region='us' DESC, region='gb' DESC"):
        it = items.get(r["pid"])
        if it is None:
            it = items[r["pid"]] = {"pid": r["pid"], "name": r["name"], "image": r["image"], "categories": r["categories"],
                                    "genders": r["genders"], "p": {}}
        if not it["categories"] and r["categories"]:
            it["categories"] = r["categories"]
        if not it["image"] and r["image"]:
            it["image"] = r["image"]
        _, labels, keys, _ = _size_summary(r["sizes"], r["region"], na.get(r["pid"], {}))
        it["p"].setdefault(r["region"], {})[r["market"][0]] = [r["regular_price"], r["price_min"], r["url"], labels, keys]
    return list(items.values())  # single-region items too: the detail dialog needs them; the matrix filters by region count


def events(conn, region, days=30, limit=400):
    where, args = "e.ts >= ?", [_since(days)]
    if region != "all":
        where += " AND e.region = ?"
        args.append(region)
    return _rows(conn, f"""SELECT e.*, p.name AS pname, p.image, p.url, p.regular_price, p.currency,
                                  p.price_min AS cur_price, p.active AS cur_active
                           FROM events e LEFT JOIN products p ON p.region = e.region AND p.market = e.market AND p.pid = e.pid
                           WHERE {where} ORDER BY e.id DESC LIMIT ?""", (*args, limit))


def _history(conn, pid=None):
    """Price change points per model, each series closed with a point at the time it was last seen."""
    where, args = ("WHERE s.pid = ?", (pid,)) if pid else ("", ())
    out = defaultdict(list)
    for r in conn.execute(f"""SELECT s.pid, s.region, s.market, s.regular_price, s.price_min, s.price_max, r.started_at AS ts
                              FROM snapshots s JOIN runs r ON r.id = s.run_id {where} ORDER BY s.run_id""", args):
        d = dict(r)
        out[d.pop("pid")].append(d)
    ends = conn.execute(f"SELECT pid, region, market, regular_price, price_min, price_max, last_seen_at AS ts FROM products "
                        f"{'WHERE pid = ?' if pid else ''}", args)
    for e in ends:
        rows = out.get(e["pid"])
        last = next((x for x in reversed(rows or []) if x["region"] == e["region"] and x["market"] == e["market"]), None)
        if last and e["ts"] > last["ts"]:
            d = dict(e)
            d.pop("pid")
            rows.append(d)
    for rows in out.values():
        rows.sort(key=lambda x: x["ts"])
    return out


def history(conn, pid):
    return _history(conn, pid).get(pid, [])


def trigger_collect():
    if not _lock.acquire(blocking=False):
        return False

    def work():
        _state["running"] = True
        try:
            collector.run_once(_state["regions"])
            _state["last_error"] = None
        except Exception as e:  # keep the server alive; surface the error in the UI
            _state["last_error"] = str(e)
        finally:
            _state["running"] = False
            _lock.release()

    threading.Thread(target=work, daemon=True).start()
    return True


def scheduler(every_hours):
    """Wall-clock timer anchored on the last collection start (any run, manual or automatic), checked every minute,
    so a server restart doesn't reset the clock and a run missed while the Mac slept happens right after waking."""
    period = timedelta(hours=every_hours)
    while True:
        try:
            conn = db.connect()
            row = conn.execute("SELECT started_at FROM runs WHERE status IN ('ok', 'running') ORDER BY id DESC LIMIT 1").fetchone()
            conn.close()
            last = datetime.fromisoformat(row["started_at"]) if row else None
            due = (last + period) if last else datetime.now(timezone.utc)
            _state["next_run"] = due.replace(microsecond=0).isoformat()
            if datetime.now(timezone.utc) >= due and not _state["running"]:
                trigger_collect()
        except Exception as e:  # never let the timer thread die
            _state["last_error"] = f"scheduler: {e}"
        time.sleep(60)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        region = q.get("region", collector.BASE_REGION)
        if region not in collector.REGIONS and region != "all":
            region = "us"
        if u.path.startswith("/api/"):
            conn = db.connect()
            try:
                if u.path == "/api/meta":
                    return self._json(meta(conn))
                if u.path == "/api/overview":
                    return self._json(overview(conn, region))
                if u.path == "/api/products":
                    return self._json(products(conn, region))
                if u.path == "/api/compare":
                    return self._json(compare(conn))
                if u.path == "/api/events":
                    return self._json(events(conn, region, int(q.get("days", 30)), int(q.get("limit", 400))))
                if u.path == "/api/changes":  # full change log for the Trends view (no row cap)
                    return self._json(events(conn, region, int(q.get("days", 400)), 1_000_000))
                if u.path == "/api/history":
                    return self._json(history(conn, q.get("pid", "")))
                return self._json({"error": "not found"}, 404)
            finally:
                conn.close()
        path = "index.html" if u.path in ("/", "") else u.path.lstrip("/")
        full = os.path.realpath(os.path.join(WEB_DIR, path))
        if not full.startswith(os.path.realpath(WEB_DIR)) or not os.path.isfile(full):
            self.send_error(404)
            return
        ctype = {"html": "text/html", "js": "text/javascript", "css": "text/css"}.get(full.rsplit(".", 1)[-1], "application/octet-stream")
        with open(full, "rb") as f:
            body = f.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if urlparse(self.path).path == "/api/collect":
            started = trigger_collect()
            return self._json({"started": started, "running": True})
        self.send_error(404)


def _next_tick(every_hours, minute):
    """Next scheduled GitHub Actions run for cron 'minute */every_hours * * *' (UTC)."""
    now = datetime.now(timezone.utc)
    t = now.replace(hour=(now.hour // every_hours) * every_hours, minute=minute, second=0, microsecond=0)
    while t <= now:
        t += timedelta(hours=every_hours)
    return t.isoformat()


def export_static(out_dir, repo=None, every_hours=6, minute=17):
    """Write the dashboard as a static site (index.html + data/*.json) for GitHub Pages."""
    conn = db.connect()
    data_dir = os.path.join(out_dir, "data")
    os.makedirs(os.path.join(data_dir, "h"), exist_ok=True)

    def dump(name, obj):
        with open(os.path.join(data_dir, name), "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))

    m = meta(conn)
    m["collector"] = {"running": False, "last_error": None, "next_run": _next_tick(every_hours, minute)}
    dump("meta.json", m)
    for code in collector.REGIONS:
        dump(f"overview-{code}.json", overview(conn, code))
        dump(f"products-{code}.json", products(conn, code))
        dump(f"events-{code}.json", events(conn, code, 60, 400))
        dump(f"changes-{code}.json", events(conn, code, 400, 1_000_000))
    dump("events-all.json", events(conn, "all", 60, 400))
    dump("compare.json", compare(conn))
    hist = _history(conn)
    for pid, rows in hist.items():
        dump(f"h/{pid}.json", rows)
    built = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    flag = {"repo": repo, "workflow": "collect.yml", "built_at": built}
    version = site_version()
    for name in os.listdir(WEB_DIR):
        src = os.path.join(WEB_DIR, name)
        if not os.path.isfile(src) or name.startswith("."):
            continue
        with open(src, encoding="utf-8") as f:
            text = f.read()
        if name == "index.html":
            text = text.replace("window.ARCMON_STATIC = null;", "window.ARCMON_STATIC = " + json.dumps(flag) + ";", 1)
            for asset in ("app.css", "i18n.js", "app.js"):  # cache-bust assets whenever the code changes
                text = text.replace(f'"{asset}"', f'"{asset}?v={version}"')
        with open(os.path.join(out_dir, name), "w", encoding="utf-8") as f:
            f.write(text)
    open(os.path.join(out_dir, ".nojekyll"), "w").close()
    conn.close()
    print(f"exported static site to {out_dir} ({len(hist)} price histories)")


def site_version():
    """Short hash of the page's own files: changes only when the code does, not on every data publish.
    The open page compares it with the published one to offer a reload."""
    h = hashlib.sha1()
    for name in sorted(os.listdir(WEB_DIR)):
        src = os.path.join(WEB_DIR, name)
        if os.path.isfile(src) and not name.startswith("."):
            h.update(name.encode())
            with open(src, "rb") as f:
                h.update(f.read())
    return h.hexdigest()[:10]


def serve(host="127.0.0.1", port=8765, every=0, regions=None):
    _state["regions"] = regions
    db.connect().close()
    if every and every > 0:
        threading.Thread(target=scheduler, args=(every,), daemon=True).start()
        print(f"auto-collect every {every}h")
    httpd = ThreadingHTTPServer((host, port), Handler)
    print(f"看板已启动：http://{host}:{port}")
    httpd.serve_forever()
