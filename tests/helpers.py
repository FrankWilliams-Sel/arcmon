"""Shared fixtures: a throwaway database and product records shaped like the collector's."""
import json
import os
import shutil
import tempfile

from arcmon import collector, db


class TempDB:
    """A fresh SQLite database in a temp folder; db.DB_PATH points at it while in use."""

    def __enter__(self):
        self.dir = tempfile.mkdtemp(prefix="arcmon-test-")
        self.path = os.path.join(self.dir, "arcmon.db")
        self._old = db.DB_PATH
        db.DB_PATH = self.path
        self.conn = db.connect(self.path)
        return self

    def __exit__(self, *exc):
        self.conn.close()
        db.DB_PATH = self._old
        shutil.rmtree(self.dir, ignore_errors=True)


def item(pid, price, regular=100.0, name=None, cats=("Shell Jackets",), genders=("mens",), src=("mens",)):
    return {"pid": pid, "name": name or f"Item {pid}", "slug": f"mens/item-{pid.lower()}", "url": f"https://example.test/{pid}",
            "genders": set(genders), "categories": set(cats), "collection": None, "image": None, "short_desc": None,
            "site_new": 0, "currency": "CAD", "regular_price": regular, "price_min": price, "price_max": price,
            "colours": 1, "_src": set(src)}


def new_run(conn, status="ok"):
    run_id = conn.execute("INSERT INTO runs (started_at, regions, status) VALUES (?, 'ca', ?)",
                          (collector.now_iso(), status)).lastrowid
    conn.commit()
    return run_id


def record(conn, products, market="outlet", region="ca", complete=True):
    """One finished run holding these products; returns its id."""
    run_id = new_run(conn, "running")
    collector.record_market(conn, run_id, collector.now_iso(), region, market, {p["pid"]: p for p in products}, complete)
    conn.execute("UPDATE runs SET status='ok', finished_at=? WHERE id=?", (collector.now_iso(), run_id))
    conn.commit()
    return run_id


def sizes_json(labels, in_stock):
    """Product-page size data for one colour: labels with 2 (in stock) or 0 for each."""
    return json.dumps({"c": ["Black"], "s": labels, "id": [str(100 + i) for i in range(len(labels))],
                       "v": [[0, i, 2 if lab in in_stock else 0] for i, lab in enumerate(labels)], "cp": [None]})
