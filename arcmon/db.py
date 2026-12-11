"""SQLite storage for the Arc'teryx price monitor (multi-region)."""
import json
import os
import sqlite3

DB_PATH = os.environ.get(
    "ARCMON_DB", os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "arcmon.db")
)

SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    regions TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    note TEXT
);
-- exchange rates captured with each run: units of `currency` per 1 USD
CREATE TABLE IF NOT EXISTS fx (
    run_id INTEGER NOT NULL,
    currency TEXT NOT NULL,
    per_usd REAL NOT NULL,
    source TEXT,
    PRIMARY KEY (run_id, currency)
);
-- per-run, per-region, per-market aggregate figures (drive the trend charts)
CREATE TABLE IF NOT EXISTS run_stats (
    run_id INTEGER NOT NULL,
    region TEXT NOT NULL,
    market TEXT NOT NULL,
    total INTEGER NOT NULL,
    discounted INTEGER NOT NULL,
    avg_discount REAL,
    max_discount REAL,
    new_count INTEGER NOT NULL DEFAULT 0,
    drop_count INTEGER NOT NULL DEFAULT 0,
    gone_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (run_id, region, market)
);
CREATE TABLE IF NOT EXISTS products (
    region TEXT NOT NULL,
    market TEXT NOT NULL,
    pid TEXT NOT NULL,
    name TEXT,
    slug TEXT,
    url TEXT,
    genders TEXT,
    categories TEXT,
    collection TEXT,
    image TEXT,
    short_desc TEXT,
    site_new INTEGER DEFAULT 0,
    currency TEXT,
    regular_price REAL,
    price_min REAL,
    price_max REAL,
    colours INTEGER,
    sizes TEXT,                  -- JSON size/colour stock: {"c": colours, "s": sizes, "v": [[ci, si, 2|1|0]], "cp": colour prices}
    sizes_at TEXT,
    first_seen_run INTEGER,
    first_seen_at TEXT,
    last_seen_run INTEGER,
    last_seen_at TEXT,
    active INTEGER DEFAULT 1,
    PRIMARY KEY (region, market, pid)
);
CREATE INDEX IF NOT EXISTS idx_products_pid ON products (pid);
CREATE TABLE IF NOT EXISTS snapshots (
    run_id INTEGER NOT NULL,
    region TEXT NOT NULL,
    market TEXT NOT NULL,
    pid TEXT NOT NULL,
    regular_price REAL,
    price_min REAL,
    price_max REAL,
    PRIMARY KEY (run_id, region, market, pid)
);
CREATE INDEX IF NOT EXISTS idx_snap_pid ON snapshots (pid);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id INTEGER NOT NULL,
    ts TEXT NOT NULL,
    region TEXT NOT NULL,
    market TEXT NOT NULL,
    pid TEXT,                    -- NULL for market-wide events (sale_start / sale_end / new_wave)
    type TEXT NOT NULL,          -- new | drop | raise | gone | back | markdown | sale_start | sale_end | new_wave
    old_price REAL,
    new_price REAL,
    detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events (ts);
-- listing pages collected per region/market; items from a source added later join the baseline quietly
CREATE TABLE IF NOT EXISTS sources (
    region TEXT NOT NULL,
    market TEXT NOT NULL,
    source TEXT NOT NULL,
    first_run INTEGER,
    PRIMARY KEY (region, market, source)
);
-- collection health problems found after a run (shown on the dashboard, sent to Telegram)
CREATE TABLE IF NOT EXISTS anomalies (
    run_id INTEGER NOT NULL,
    region TEXT,
    market TEXT,
    kind TEXT NOT NULL,          -- drop | failed | sizes | fx | promo
    detail TEXT                  -- JSON
);
CREATE INDEX IF NOT EXISTS idx_anomalies_run ON anomalies (run_id);
-- models the owner follows (Telegram commands or alerts.json): alerts, and size stock tracked in every channel
CREATE TABLE IF NOT EXISTS watch (
    pid TEXT PRIMARY KEY,
    added_at TEXT,
    source TEXT                  -- telegram | config
);
-- in-stock size picks per followed model and channel at the last alert, to spot sizes coming back
CREATE TABLE IF NOT EXISTS watch_state (
    pid TEXT NOT NULL,
    region TEXT NOT NULL,
    market TEXT NOT NULL,
    picks TEXT,                  -- JSON list of "group:value" size picks in stock
    PRIMARY KEY (pid, region, market)
);
-- the official sites' own sale messages (announcement bar, sale menu banner), read from each region's home page
CREATE TABLE IF NOT EXISTS promos (
    region TEXT NOT NULL,
    market TEXT NOT NULL,
    key TEXT NOT NULL,           -- normalised text, to tell messages apart
    text TEXT NOT NULL,
    url TEXT,
    pct INTEGER,                 -- the biggest "N%" in the text, if any
    first_run INTEGER,           -- run that saw it first (this time round)
    first_ts TEXT,               -- when it appeared; empty when it was already running at the first read
    last_run INTEGER,            -- last run that still saw it
    active INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (region, market, key)
);
-- small settings store for the notifier: Telegram update offset, last alerted run, sizes, minimum discount
CREATE TABLE IF NOT EXISTS kv (
    k TEXT PRIMARY KEY,
    v TEXT
);
"""


def kv_get(conn, key, default=None):
    row = conn.execute("SELECT v FROM kv WHERE k = ?", (key,)).fetchone()
    return json.loads(row[0]) if row else default


def kv_set(conn, key, value):
    conn.execute("INSERT OR REPLACE INTO kv VALUES (?, ?)", (key, json.dumps(value, ensure_ascii=False)))


def _migrate_single_region(conn):
    """v1 databases had no region column (US only). Move their rows into the multi-region tables as 'us'."""
    cols = [r[1] for r in conn.execute("PRAGMA table_info(products)")]
    if not cols or "region" in cols:
        return
    for t in ("runs", "run_stats", "products", "snapshots", "events"):
        conn.execute(f"ALTER TABLE {t} RENAME TO old_{t}")
    conn.executescript(SCHEMA.replace("CREATE INDEX IF NOT EXISTS idx_", "CREATE INDEX IF NOT EXISTS v2_idx_"))
    conn.execute("INSERT INTO runs (id, started_at, finished_at, regions, status, note) "
                 "SELECT id, started_at, finished_at, country, status, note FROM old_runs")
    conn.execute("INSERT INTO run_stats SELECT run_id, 'us', market, total, discounted, avg_discount, max_discount, "
                 "new_count, drop_count, gone_count FROM old_run_stats")
    conn.execute("""INSERT INTO products SELECT 'us', market, pid, name, slug,
                    'https://' || CASE market WHEN 'outlet' THEN 'outlet.arcteryx.com' ELSE 'arcteryx.com' END || '/us/en/shop/' || slug,
                    genders, categories, collection, image, short_desc, site_new, currency, regular_price, price_min, price_max,
                    colours, NULL, NULL, first_seen_run, first_seen_at, last_seen_run, last_seen_at, active FROM old_products""")
    conn.execute("INSERT INTO snapshots SELECT run_id, 'us', market, pid, regular_price, price_min, price_max FROM old_snapshots")
    conn.execute("INSERT INTO events (id, run_id, ts, region, market, pid, type, old_price, new_price, detail) "
                 "SELECT id, run_id, ts, 'us', market, pid, type, old_price, new_price, detail FROM old_events")
    for t in ("runs", "run_stats", "products", "snapshots", "events"):
        conn.execute(f"DROP TABLE old_{t}")
    conn.commit()


def _compact_snapshots(conn):
    """v2 stores a snapshot only when a model's price changes (plus first sighting / return).
    Drop rows from older databases that repeat the previous row of the same region/market/model."""
    conn.execute("""
        DELETE FROM snapshots WHERE rowid IN (
          SELECT rowid FROM (
            SELECT rowid, regular_price, price_min, price_max,
                   LAG(run_id) OVER w AS prev_run, LAG(regular_price) OVER w AS pr,
                   LAG(price_min) OVER w AS pm, LAG(price_max) OVER w AS px
            FROM snapshots WINDOW w AS (PARTITION BY region, market, pid ORDER BY run_id))
          WHERE prev_run IS NOT NULL AND pr IS regular_price AND pm IS price_min AND px IS price_max)""")
    conn.commit()
    conn.execute("VACUUM")


def connect(path=None):
    path = path or DB_PATH
    os.makedirs(os.path.dirname(path), exist_ok=True)
    conn = sqlite3.connect(path, timeout=30, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    _migrate_single_region(conn)
    conn.executescript(SCHEMA)
    cols = [r[1] for r in conn.execute("PRAGMA table_info(products)")]
    for col in ("sizes", "sizes_at"):
        if col not in cols:
            conn.execute(f"ALTER TABLE products ADD COLUMN {col} TEXT")
    if conn.execute("PRAGMA user_version").fetchone()[0] < 2:
        _compact_snapshots(conn)
        conn.execute("PRAGMA user_version = 2")
    if conn.execute("PRAGMA user_version").fetchone()[0] < 3:
        # promotions found by the first run that read the home pages were already running: their start is unknown
        # (databases from before this rule stored that run's time as the start)
        conn.execute("UPDATE promos SET first_ts = NULL WHERE first_run = (SELECT MIN(first_run) FROM promos)")
        conn.execute("PRAGMA user_version = 3")
        conn.commit()
    return conn
