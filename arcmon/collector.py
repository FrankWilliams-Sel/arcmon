"""Fetch Arc'teryx catalog prices across regions (Outlet + mainline), snapshot them, and detect changes.

Sources
- arcteryx.com / outlet.arcteryx.com: the public product-listing endpoint the category pages call from
  the browser (`/api/catalog.getProductListingPage`). Serves US, CA, UK, EU, CH, SE, NO, DK, PL.
- arcteryx.com.au / arcteryx.jp: distributor-run Shopify stores (mainline only), via the public
  `/products.json` feed. Their SKUs start with the same 10-char model id (e.g. X000010583), so the
  products line up with the other regions.
- Exchange rates: ECB reference rates from frankfurter.dev (fallback: open.er-api.com), refreshed every run.

Requests are sequential with a pause between them.
"""
import gzip
import json
import re
import statistics
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

from . import db

UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"
HOSTS = {"outlet": "outlet.arcteryx.com", "mainline": "arcteryx.com"}
MARKETS = ["outlet", "mainline"]

# vat: share of the shelf price that is VAT/consumption tax (0 = price shown before sales tax)
REGIONS = {
    "ca": {"name": "加拿大", "name_en": "Canada", "flag": "🇨🇦", "kind": "arc", "country": "ca", "currency": "CAD", "vat": 0.0},
    "us": {"name": "美国", "name_en": "United States", "flag": "🇺🇸", "kind": "arc", "country": "us", "currency": "USD", "vat": 0.0},
    "gb": {"name": "英国", "name_en": "United Kingdom", "flag": "🇬🇧", "kind": "arc", "country": "gb", "currency": "GBP", "vat": 0.20},
    "eu": {"name": "欧元区", "name_en": "Euro area", "flag": "🇪🇺", "kind": "arc", "country": "de", "currency": "EUR", "vat": 0.19},
    "ch": {"name": "瑞士", "name_en": "Switzerland", "flag": "🇨🇭", "kind": "arc", "country": "ch", "currency": "CHF", "vat": 0.081},
    "se": {"name": "瑞典", "name_en": "Sweden", "flag": "🇸🇪", "kind": "arc", "country": "se", "currency": "SEK", "vat": 0.25},
    "no": {"name": "挪威", "name_en": "Norway", "flag": "🇳🇴", "kind": "arc", "country": "no", "currency": "NOK", "vat": 0.25},
    "dk": {"name": "丹麦", "name_en": "Denmark", "flag": "🇩🇰", "kind": "arc", "country": "dk", "currency": "DKK", "vat": 0.25},
    "pl": {"name": "波兰", "name_en": "Poland", "flag": "🇵🇱", "kind": "arc", "country": "pl", "currency": "PLN", "vat": 0.23},
    "au": {"name": "澳大利亚", "name_en": "Australia", "flag": "🇦🇺", "kind": "shopify", "host": "arcteryx.com.au", "currency": "AUD", "vat": 0.10},
    "jp": {"name": "日本", "name_en": "Japan", "flag": "🇯🇵", "kind": "shopify", "host": "arcteryx.jp", "currency": "JPY", "vat": 0.10},
}
BASE_REGION = "ca"  # dashboard default and price-index baseline (= 100)
for _r in REGIONS.values():
    _r["markets"] = MARKETS if _r["kind"] == "arc" else ["mainline"]

# Listing pages collected on the arcteryx.com platform, with the gender each implies. Full-price Veilance
# products only appear on their own pages (not under mens / womens); on Outlet they show up in both.
LISTINGS = [("mens", "mens"), ("womens", "womens"), ("mens/veilance", "mens"), ("womens/veilance", "womens")]
CORE_LISTINGS = {"mens", "womens"}   # must succeed; the others are best-effort
LEGACY_SOURCES = {"arc": {"mens", "womens"}, "shopify": {"shopify"}}  # what databases from before source tracking used
PAGE = 100
PAUSE = 0.8  # seconds between requests
LISTING_PASSES = 3     # fetch a listing up to this many times when its pages shifted mid-fetch
COMPLETE_SHARE = 0.98  # a listing with fewer unique items than this share of the site's total is incomplete

# Sale-event heuristics (per region & market, comparing a run with the previous one)
SALE_MIN_ITEMS = 20        # need at least this many items present in both runs
SALE_DROP_SHARE = 0.15     # >=15% of items dropping at once => a promotion started
SALE_AVG_JUMP = 5.0        # or the average discount rose by >= 5 percentage points
NEW_WAVE_MIN = 10          # >= 10 new items in one run => a restock / new-arrival wave

PID_RE = re.compile(r"^(X\d{9})", re.I)

# Size stock. arcteryx.com product pages carry per colour x size stock. Europe is one stock pool (same
# stock for UK / euro area / CH / Nordics / PL, only the size labels differ), so it's fetched once via the
# euro-area site (EU size labels) and copied to the others. Tracked for Outlet items and discounted mainline.
SIZE_POOLS = {"us": ["us"], "ca": ["ca"], "eu": ["eu", "gb", "ch", "se", "no", "dk", "pl"]}
SIZE_MAX_AGE_H = 11        # refresh each item's sizes at least every ~11 h (every other 6-hourly run)
SIZE_PAUSE = 0.5
SIZE_MAX_FAILS = 5         # consecutive failures (e.g. rate limiting) => stop size refresh for this run
STOCK_CODE = {"InStock": 2, "LowStock": 1}  # anything else = 0 (out of stock)
WATCH_SIZE_AGE_H = 5       # followed models: sizes refreshed on every 6-hourly run, in every channel (full price too)

# Health checks after each region/market (see the anomalies table): a listing far smaller than usual is more likely
# a site change or outage than half the catalogue vanishing, so it raises an alert and nothing is marked gone.
ANOMALY_DROP = 0.6         # fewer items than 60% of the recent median ...
ANOMALY_MIN_BASE = 20      # ... when that median is at least 20 items
ANOMALY_LOOKBACK = 5       # runs in the median
SIZE_FAIL_SHARE = 0.5      # size refresh that gets fewer than half of its pages => alert
ONE_SIZE = {"NA", "N/A", "OS", "ONE SIZE", "O/S", ""}


def now_iso():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def log(msg):
    print(f"[{datetime.now():%H:%M:%S}] {msg}", flush=True)


def http_json(url, retries=4):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/json"})
    delay = 5
    for attempt in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=40) as r:
                data = json.load(r)
            time.sleep(PAUSE)
            return data
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503, 504) and attempt < retries - 1:
                log(f"  HTTP {e.code}; retrying in {delay}s")
                time.sleep(delay)
                delay *= 2
                continue
            raise
        except (urllib.error.URLError, TimeoutError):
            if attempt < retries - 1:
                time.sleep(delay)
                delay *= 2
                continue
            raise


# ---------------------------------------------------------------- arcteryx.com platform
def api_listing(host, country, slug, offset=0, filters=None):
    inp = {"json": {"country": country, "language": "en", "limit": PAGE, "offset": offset, "slug": slug,
                    "sort": "", "filters": filters or {}, "url": f"https://{host}/{country}/en/c/{slug}"}}
    url = f"https://{host}/api/catalog.getProductListingPage?input=" + urllib.parse.quote(json.dumps(inp))
    return http_json(url)["result"]["data"]["json"]


def fetch_all(host, country, slug, filters=None):
    """All products of one listing, de-duplicated by id, with the site's total and the first page.
    Offset pages can shift while the site re-sorts its catalogue: some items then appear on two pages and
    others on none (seen on the Swedish site: 211 rows, about 20 repeats, 37 items missing). When rows repeat
    or items are missing, the listing is fetched again and the passes are merged."""
    merged, total, first = {}, 0, None
    for n in range(1, LISTING_PASSES + 1):
        rows, offset = [], 0
        while True:
            d = api_listing(host, country, slug, offset, filters)
            first = first or d
            total = d["pagination"]["totalCount"]
            rows.extend(d["productList"])
            offset += PAGE
            if not d["pagination"].get("hasMore") or offset >= total:
                break
        repeats = len(rows) - len({p["id"] for p in rows})
        for p in rows:
            merged.setdefault(p["id"], p)
        if len(merged) >= total or (not repeats and len(merged) >= total * COMPLETE_SHARE):
            break
        if n < LISTING_PASSES:
            log(f"  {host}/{country}/{slug}: pass {n} had {repeats} repeated rows, "
                f"{len(merged)}/{total} items so far; fetching again")
            time.sleep(PAUSE * 3)
    return list(merged.values()), total, first


def _arc_image(p):
    opts = p.get("colourOptions") or []
    sel = next((o for o in opts if o.get("selected")), opts[0] if opts else None)
    url = (sel.get("thumbnail") or sel.get("image") or {}).get("url") if sel else None
    url = url or (p.get("hoverImage") or {}).get("url")
    if url and url.startswith("https://images.arcteryx.com/"):
        # imgix front of the same bucket serves resized thumbnails
        url = url.replace("https://images.arcteryx.com/", "https://images-dynamic-arcteryx.imgix.net/") + "?w=240&auto=format"
    return url


def collect_arc(region, market, known_cats):
    """Return ({pid: product}, complete, sources) for one region/market on the arcteryx.com platform.
    Category tags are fetched (one filtered request per category) only when many items are untagged."""
    cfg = REGIONS[region]
    host, country = HOSTS[market], cfg["country"]
    products, complete, facets, sources = {}, True, {}, set()
    for slug, gender in LISTINGS:
        try:
            items, total, first = fetch_all(host, country, slug)
        except Exception as e:
            if slug in CORE_LISTINGS:
                raise
            log(f"  {region}/{market}/{slug} skipped: {e}")
            complete = False   # items listed only there must not be marked gone
            continue
        sources.add(slug)
        log(f"{region}/{market}/{slug}: {len(items)}/{total}")
        if len(items) < total * COMPLETE_SHARE:
            complete = False   # don't mark anything gone on a partial listing
        facets[slug] = next((f["items"] for f in (first or {}).get("filterBar", {}).get("filterFacets", [])
                             if f.get("id") == "categories"), [])
        for p in items:
            pr = p.get("priceRange") or {}
            reg = pr.get("regularPrice")
            rec = products.get(p["id"])
            if rec is None:
                rec = products[p["id"]] = {
                    "pid": p["id"],
                    "name": p.get("marketingName") or p.get("analyticsName"),
                    "slug": p.get("slug"),
                    "url": f"https://{host}/{country}/en/shop/{p.get('slug')}",
                    "genders": set(),
                    "categories": set(known_cats.get(p["id"], ())),
                    "collection": p.get("collection") if isinstance(p.get("collection"), str) else None,
                    "image": _arc_image(p),
                    "short_desc": p.get("shortDescription"),
                    "site_new": 1 if p.get("isNew") else 0,
                    "currency": pr.get("currency"),
                    "regular_price": reg,
                    "price_min": pr.get("minDiscountPrice") if pr.get("minDiscountPrice") is not None else reg,
                    "price_max": pr.get("maxDiscountPrice") if pr.get("maxDiscountPrice") is not None else reg,
                    "colours": len(p.get("colourOptions") or []),
                    "_src": set(),
                }
            rec["genders"].add(gender)
            rec["_src"].add(slug)
            if "veilance" in slug:
                rec["collection"] = "veilance"
    untagged = [pid for pid, p in products.items() if not p["categories"]]
    if len(untagged) > max(5, 0.1 * len(products)):
        log(f"  tagging categories for {region}/{market} ({len(untagged)} untagged)")
        for slug in facets:
            for c in facets[slug]:
                try:
                    c_items, _, _ = fetch_all(host, country, slug, {"categories": [c["id"]]})
                except Exception as e:  # best-effort
                    log(f"  category {c['id']} failed: {e}")
                    continue
                for p in c_items:
                    if p["id"] in products:
                        products[p["id"]]["categories"].add(c.get("label") or c["id"])
    return products, complete, sources


# ---------------------------------------------------------------- Shopify regions (AU, JP)
def _gender_shopify(p):
    tags = {t.lower() for t in (p.get("tags") or [])}
    title = p.get("title") or ""
    tl = title.lower()
    g = set()
    if "gender:women" in tags or "women's" in tl or "ウィメンズ" in title or title.endswith(" W"):
        g.add("womens")
    if "gender:men" in tags or ("men's" in tl.replace("women's", "")) or ("メンズ" in title.replace("ウィメンズ", "")) or title.endswith(" M"):
        g.add("mens")
    return g or {"mens", "womens"}


SHOPIFY_TYPES = {
    "Shirts & Tops": "Shirts and Tops", "Dresses & Skirts": "Dresses and Skirts", "Socks": "Accessories",
    "Hats & Caps": "Accessories", "Toques & Beanies": "Accessories", "Gloves": "Accessories", "Mittens": "Accessories",
    "Belts": "Accessories", "Chalk Bags": "Climbing Gear", "Harnesses": "Climbing Gear", "Multiday": "Packs",
    "シャツ／トップス": "Shirts and Tops", "シェルジャケット": "Shell Jackets", "パック": "Packs", "アクセサリ": "Accessories",
    "フットウェア": "Footwear", "フリース": "Fleece", "パンツ": "Pants", "インサレーテッド ジャケット": "Insulated Jackets",
    "ベースレイヤー": "Base Layer", "ドレス/スカート": "Dresses and Skirts", "クライミングギア": "Climbing Gear",
    "ベルトとハーネス": "Climbing Gear", "ショート": "Shorts",
}


def _shopify_cats(product_type):
    cats = set()
    for part in (product_type or "").split(","):
        part = re.sub(r"-(Men|Women|Mens|Womens|Unisex)$", "", part.strip())
        if part:
            cats.add(SHOPIFY_TYPES.get(part, part))
    return cats


def collect_shopify(region, known_cats, known_names):
    cfg = REGIONS[region]
    host = cfg["host"]
    products, page, raw = {}, 1, 0
    while page <= 60:
        d = http_json(f"https://{host}/products.json?limit=250&page={page}")
        batch = d.get("products") or []
        if not batch:
            break
        raw += len(batch)
        for p in batch:
            variants = p.get("variants") or []
            pid = None
            for v in variants:
                m = PID_RE.match(v.get("sku") or "")
                if m:
                    pid = m.group(1).upper()
                    break
            if not pid:
                continue
            avail = [v for v in variants if v.get("available")]
            if not avail:
                continue  # sold out everywhere: treat like the arc listings, which hide sold-out items
            prices = [float(v["price"]) for v in avail]
            regs = [max(float(v["price"]), float(v.get("compare_at_price") or 0)) for v in avail]
            img = (p.get("images") or [{}])[0].get("src") if p.get("images") else None
            if img:
                img += ("&" if "?" in img else "?") + "width=240"
            rec = products.get(pid)
            if rec is None:
                rec = products[pid] = {
                    "pid": pid,
                    "name": known_names.get(pid) or p.get("title"),
                    "slug": p.get("handle"),
                    "url": f"https://{host}/products/{p.get('handle')}",
                    "genders": set(),
                    "categories": set(known_cats.get(pid, ())) or _shopify_cats(p.get("product_type")),
                    "collection": None,
                    "image": img,
                    "short_desc": None,
                    "site_new": 0,
                    "currency": cfg["currency"],
                    "regular_price": max(regs),
                    "price_min": min(prices),
                    "price_max": max(prices),
                    "colours": 0,
                }
            else:  # AU splits colours into separate Shopify products: merge them
                rec["regular_price"] = max(rec["regular_price"], max(regs))
                rec["price_min"] = min(rec["price_min"], min(prices))
                rec["price_max"] = max(rec["price_max"], max(prices))
            rec["genders"] |= _gender_shopify(p)
            rec["colours"] += 1
            names = [(o.get("name") or "").lower() for o in p.get("options") or []]
            ci = next((i + 1 for i, n in enumerate(names) if n in ("colour", "color", "カラー")), None)
            si = next((i + 1 for i, n in enumerate(names) if n in ("size", "サイズ")), None)
            st = rec.setdefault("_sz", {"c": [], "s": [], "v": {}, "cp": {}})
            for v in variants:
                col = (v.get(f"option{ci}") if ci else None) or p.get("title")
                size = v.get(f"option{si}") if si else None
                size = "One Size" if (size or "").strip().upper() in ONE_SIZE else size.strip()
                if col not in st["c"]:
                    st["c"].append(col)
                if size not in st["s"]:
                    st["s"].append(size)
                key = (st["c"].index(col), st["s"].index(size))
                st["v"][key] = max(st["v"].get(key, 0), 2 if v.get("available") else 0)
                if v.get("available"):
                    st["cp"][col] = min(st["cp"].get(col, 1e12), float(v["price"]))
        page += 1
    for rec in products.values():
        st = rec.pop("_sz", None)
        if st:
            # canonical keys: "UK 10 (US 10.5)" -> "10.5" so AU shoes match North American picks
            keys = [(re.search(r"US\s*(\d{1,2}(?:\.5)?)\b", z) or [None, z])[1] for z in st["s"]]
            rec["sizes"] = json.dumps({"c": st["c"], "s": st["s"], "k": keys, "v": [[a, b, c] for (a, b), c in st["v"].items()],
                                       "cp": [st["cp"].get(c) for c in st["c"]]}, ensure_ascii=False, separators=(",", ":"))
    log(f"{region}/mainline: {len(products)} models from {raw} shopify products")
    return products, raw > 0, {"shopify"}


# ---------------------------------------------------------------- size stock (arcteryx.com product pages)
def fetch_html(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Encoding": "gzip", "Accept": "text/html"})
    with urllib.request.urlopen(req, timeout=40) as r:
        raw = r.read()
        return (gzip.decompress(raw) if r.headers.get("Content-Encoding") == "gzip" else raw).decode("utf-8", "replace")


def parse_sizes(html):
    m = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S)
    p = json.loads(m.group(1))["props"]["pageProps"]["product"]
    p = json.loads(p) if isinstance(p, str) else p
    size_opts = (p.get("sizeOptions") or {}).get("options") or []
    size_ids = [o["value"] for o in size_opts]
    sizes = [o["label"] for o in size_opts]
    col_ids = [c["id"] for c in p.get("colourOptions") or []]
    cols = [c.get("label") or c["id"] for c in p.get("colourOptions") or []]
    v_out, cp = {}, {}
    for v in p.get("variants") or []:
        if v.get("colourId") not in col_ids:
            col_ids.append(v.get("colourId"))
            cols.append(str(v.get("colourId")))
        if v.get("sizeId") not in size_ids:
            size_ids.append(v.get("sizeId"))
            sizes.append("One Size" if v.get("sizeId") is None else str(v.get("sizeId")))
        ci, si = col_ids.index(v.get("colourId")), size_ids.index(v.get("sizeId"))
        code = STOCK_CODE.get(v.get("stockStatus"), 0)
        v_out[(ci, si)] = max(v_out.get((ci, si), 0), code)
        price = v.get("discountPrice") if v.get("discountPrice") is not None else v.get("price")
        if code and price is not None:
            cp[ci] = min(cp.get(ci, 1e12), price)
    return {"c": cols, "s": sizes, "id": [None if i is None else str(i) for i in size_ids],
            "v": [[a, b, c] for (a, b), c in v_out.items()], "cp": [cp.get(i) for i in range(len(cols))]}


def refresh_sizes(conn, region, market, changed, ts, force=False, watched=frozenset()):
    """Fetch product pages for items whose size stock is missing, stale or whose price just changed: Outlet and
    on-sale full-price items, plus followed models in any channel. Returns {"done", "todo", "stopped"}."""
    if region not in SIZE_POOLS:
        return {"done": 0, "todo": 0, "stopped": False}
    host, country = HOSTS[market], REGIONS[region]["country"]
    cutoff = (datetime.fromisoformat(ts) - timedelta(hours=SIZE_MAX_AGE_H)).isoformat()
    cutoff_watch = (datetime.fromisoformat(ts) - timedelta(hours=WATCH_SIZE_AGE_H)).isoformat()
    rows = conn.execute("SELECT pid, slug, sizes_at, price_min, regular_price FROM products "
                        "WHERE region=? AND market=? AND active=1", (region, market)).fetchall()
    stale = lambda r, cut: force or r["sizes_at"] is None or r["sizes_at"] < cut or r["pid"] in changed
    todo = [r for r in rows
            if (r["pid"] in watched and stale(r, cutoff_watch))
            or ((market == "outlet" or (r["price_min"] or 0) < (r["regular_price"] or 0)) and stale(r, cutoff))]
    done = fails = 0
    stopped = False
    for r in todo:
        try:
            info = parse_sizes(fetch_html(f"https://{host}/{country}/en/shop/{r['slug']}"))
            fails = 0
        except urllib.error.HTTPError as e:
            fails += 1
            if fails >= SIZE_MAX_FAILS:
                log(f"  sizes {region}/{market}: {fails} failures in a row (last HTTP {e.code}); stopping size refresh")
                stopped = True
                break
            time.sleep(SIZE_PAUSE)
            continue
        except Exception:
            fails += 1
            if fails >= SIZE_MAX_FAILS:
                log(f"  sizes {region}/{market}: {fails} failures in a row; stopping size refresh")
                stopped = True
                break
            continue
        js = json.dumps(info, ensure_ascii=False, separators=(",", ":"))
        for reg in SIZE_POOLS[region]:
            conn.execute("UPDATE products SET sizes=?, sizes_at=? WHERE region=? AND market=? AND pid=?",
                         (js, ts, reg, market, r["pid"]))
        done += 1
        if done % 25 == 0:
            conn.commit()
        time.sleep(SIZE_PAUSE)
    conn.commit()
    log(f"  sizes {region}/{market}: refreshed {done}/{len(todo)} (pool: {', '.join(SIZE_POOLS[region])})")
    return {"done": done, "todo": len(todo), "stopped": stopped}


def recent_median(conn, region, market, n=ANOMALY_LOOKBACK):
    """Median item count of the last n good runs for a region/market (None without history)."""
    totals = [r[0] for r in conn.execute(
        "SELECT rs.total FROM run_stats rs JOIN runs r ON r.id = rs.run_id WHERE rs.region=? AND rs.market=? "
        "AND r.status='ok' ORDER BY rs.run_id DESC LIMIT ?", (region, market, n))]
    return statistics.median(totals) if totals else None


# ---------------------------------------------------------------- FX
def fetch_fx():
    cur = sorted(({r["currency"] for r in REGIONS.values()} | {"CNY"}) - {"USD"})
    try:
        d = http_json("https://api.frankfurter.dev/v1/latest?base=USD&symbols=" + ",".join(cur))
        rates, src = d["rates"], f"ECB {d.get('date')} (frankfurter.dev)"
    except Exception:
        d = http_json("https://open.er-api.com/v6/latest/USD")
        rates, src = {c: d["rates"][c] for c in cur if c in d["rates"]}, "open.er-api.com"
    rates["USD"] = 1.0
    return rates, src


# ---------------------------------------------------------------- diff + store
def _pct(regular, price):
    if not regular or price is None or price >= regular:
        return 0.0
    return round((1 - price / regular) * 100, 1)


def record_market(conn, run_id, ts, region, market, products, complete, quiet=frozenset()):
    """Store one region/market snapshot and derive events. `quiet` = models from a listing source collected for the
    first time: they existed before we looked, so they join the baseline instead of showing up as new arrivals."""
    cur = conn.cursor()
    base_run = cur.execute("SELECT MIN(run_id) FROM run_stats WHERE region = ? AND market = ?", (region, market)).fetchone()[0]
    prev = cur.execute(
        "SELECT rs.run_id, rs.avg_discount FROM run_stats rs JOIN runs r ON r.id = rs.run_id "
        "WHERE rs.region = ? AND rs.market = ? AND r.status = 'ok' AND rs.run_id < ? ORDER BY rs.run_id DESC LIMIT 1",
        (region, market, run_id),
    ).fetchone()
    # state of every model seen in the previous run (products rows still hold the prices from that run)
    prev_snap = {}
    if prev:
        for row in cur.execute("SELECT pid, regular_price, price_min, price_max FROM products "
                               "WHERE region = ? AND market = ? AND last_seen_run = ?", (region, market, prev["run_id"])):
            prev_snap[row["pid"]] = row
    known = {r["pid"] for r in cur.execute("SELECT pid FROM products WHERE region = ? AND market = ?", (region, market))}

    events = []
    for pid, p in products.items():
        old = prev_snap.get(pid)
        if prev is not None:
            if pid not in known:
                if pid not in quiet:
                    events.append((pid, "new", None, p["price_min"], p["name"]))
            elif old is None:
                events.append((pid, "back", None, p["price_min"], p["name"]))
            elif old["price_min"] is not None and p["price_min"] is not None:
                tol = max(0.5, old["price_min"] * 0.002)  # ignore rounding noise (JPY / SEK prices)
                if p["price_min"] < old["price_min"] - tol:
                    was_full = old["regular_price"] and old["price_min"] >= old["regular_price"]
                    kind = "markdown" if (market == "mainline" and was_full) else "drop"
                    events.append((pid, kind, old["price_min"], p["price_min"], p["name"]))
                elif p["price_min"] > old["price_min"] + tol:
                    events.append((pid, "raise", old["price_min"], p["price_min"], p["name"]))
        cur.execute(
            """INSERT INTO products (region, market, pid, name, slug, url, genders, categories, collection, image, short_desc,
                   site_new, currency, regular_price, price_min, price_max, colours,
                   first_seen_run, first_seen_at, last_seen_run, last_seen_at, active, sizes, sizes_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)
               ON CONFLICT(region, market, pid) DO UPDATE SET
                   name=excluded.name, slug=excluded.slug, url=excluded.url, genders=excluded.genders,
                   categories=CASE WHEN excluded.categories <> '' THEN excluded.categories ELSE products.categories END,
                   collection=excluded.collection, image=COALESCE(excluded.image, products.image),
                   short_desc=COALESCE(excluded.short_desc, products.short_desc),
                   site_new=excluded.site_new, currency=excluded.currency, regular_price=excluded.regular_price,
                   price_min=excluded.price_min, price_max=excluded.price_max, colours=excluded.colours,
                   last_seen_run=excluded.last_seen_run, last_seen_at=excluded.last_seen_at, active=1,
                   sizes=COALESCE(excluded.sizes, products.sizes), sizes_at=COALESCE(excluded.sizes_at, products.sizes_at)""",
            (region, market, pid, p["name"], p["slug"], p["url"], ",".join(sorted(p["genders"])),
             ",".join(sorted(p["categories"])), p["collection"], p["image"], p["short_desc"], p["site_new"],
             p["currency"], p["regular_price"], p["price_min"], p["price_max"], p["colours"],
             base_run if (pid in quiet and pid not in known and base_run) else run_id, ts, run_id, ts,
             p.get("sizes"), ts if p.get("sizes") else None),
        )
        # snapshots are change points: first sighting, return after a gap, or any price change
        if old is None or (old["regular_price"], old["price_min"], old["price_max"]) != (
                p["regular_price"], p["price_min"], p["price_max"]):
            cur.execute("INSERT OR REPLACE INTO snapshots VALUES (?,?,?,?,?,?,?)",
                        (run_id, region, market, pid, p["regular_price"], p["price_min"], p["price_max"]))

    gone = []
    if prev is not None and complete:
        for pid, old in prev_snap.items():
            if pid not in products:
                name = cur.execute("SELECT name FROM products WHERE region=? AND market=? AND pid=?",
                                   (region, market, pid)).fetchone()
                gone.append((pid, "gone", old["price_min"], None, name["name"] if name else pid))
                cur.execute("UPDATE products SET active = 0 WHERE region=? AND market=? AND pid=?", (region, market, pid))
    events.extend(gone)

    discounts = [_pct(p["regular_price"], p["price_min"]) for p in products.values()]
    disc_only = [d for d in discounts if d > 0]
    avg_disc = round(statistics.mean(disc_only), 1) if disc_only else 0.0
    n_new = sum(1 for e in events if e[1] == "new")
    n_drop = sum(1 for e in events if e[1] in ("drop", "markdown"))
    cur.execute("INSERT OR REPLACE INTO run_stats VALUES (?,?,?,?,?,?,?,?,?,?)",
                (run_id, region, market, len(products), len(disc_only), avg_disc,
                 max(disc_only) if disc_only else 0.0, n_new, n_drop, len(gone)))

    if prev is not None:
        continuing = sum(1 for pid in products if pid in prev_snap)
        n_raise = sum(1 for e in events if e[1] == "raise")
        prev_avg = prev["avg_discount"] or 0
        jump = avg_disc - prev_avg
        if continuing >= SALE_MIN_ITEMS and (n_drop / continuing >= SALE_DROP_SHARE or jump >= SALE_AVG_JUMP):
            events.append((None, "sale_start", prev_avg, avg_disc, json.dumps({"n": n_drop, "of": continuing})))
        elif continuing >= SALE_MIN_ITEMS and (n_raise / continuing >= SALE_DROP_SHARE or jump <= -SALE_AVG_JUMP):
            events.append((None, "sale_end", prev_avg, avg_disc, json.dumps({"n": n_raise, "of": continuing})))
        if n_new >= NEW_WAVE_MIN:
            events.append((None, "new_wave", None, None, json.dumps({"n": n_new})))

    cur.executemany(
        "INSERT INTO events (run_id, ts, region, market, pid, type, old_price, new_price, detail) VALUES (?,?,?,?,?,?,?,?,?)",
        [(run_id, ts, region, market, pid, t, o, n, d) for pid, t, o, n, d in events],
    )
    changed = {e[0] for e in events if e[0] and e[1] in ("new", "back", "drop", "markdown", "raise")}
    return {"total": len(products), "discounted": len(disc_only), "avg_discount": avg_disc,
            "new": n_new, "drops": n_drop, "gone": len(gone), "baseline": prev is None, "complete": complete,
            "changed": changed}


def run_once(regions=None, markets=None, conn=None, sizes=True, force_sizes=False):
    conn = conn or db.connect()
    regions = [r for r in (regions or list(REGIONS)) if r in REGIONS]
    ts = now_iso()
    run_id = conn.execute("INSERT INTO runs (started_at, regions) VALUES (?, ?)", (ts, ",".join(regions))).lastrowid
    conn.commit()
    log(f"run #{run_id} started ({', '.join(regions)})")
    summary, notes, anomalies = {}, [], []   # anomalies: (region, market, kind, detail)
    status = "failed"
    watched = {r[0] for r in conn.execute("SELECT pid FROM watch")}
    try:
        try:
            rates, src = fetch_fx()
            conn.executemany("INSERT OR REPLACE INTO fx VALUES (?,?,?,?)", [(run_id, c, v, src) for c, v in rates.items()])
            conn.commit()
        except Exception as e:
            notes.append(f"fx: {e}")
            anomalies.append((None, None, "fx", {"error": str(e)[:200]}))
        known_cats, known_names = {}, {}
        for r in conn.execute("SELECT pid, categories, name, region FROM products ORDER BY region = 'us'"):
            if r["categories"]:
                known_cats[r["pid"]] = set(r["categories"].split(","))
            if r["region"] not in ("jp",):
                known_names[r["pid"]] = r["name"]
        for region in regions:
            cfg = REGIONS[region]
            for m in cfg["markets"]:
                if markets and m not in markets:
                    continue
                try:
                    if cfg["kind"] == "arc":
                        products, complete, sources = collect_arc(region, m, known_cats)
                    else:
                        products, complete, sources = collect_shopify(region, known_cats, known_names)
                except Exception as e:
                    notes.append(f"{region}/{m}: {e}")
                    log(f"{region}/{m} failed: {e}")
                    anomalies.append((region, m, "failed", {"error": str(e)[:200]}))
                    continue
                med = recent_median(conn, region, m)
                if med and med >= ANOMALY_MIN_BASE and len(products) < med * ANOMALY_DROP:
                    log(f"  {region}/{m}: only {len(products)} items (recent median {med:g}); nothing is marked gone this run")
                    anomalies.append((region, m, "drop", {"n": len(products), "median": med}))
                    complete = False
                for pid, p in products.items():
                    if p["categories"]:
                        known_cats.setdefault(pid, set()).update(p["categories"])
                    if region != "jp":
                        known_names.setdefault(pid, p["name"])
                known_src = {r[0] for r in conn.execute("SELECT source FROM sources WHERE region=? AND market=?", (region, m))}
                has_history = conn.execute("SELECT 1 FROM run_stats WHERE region=? AND market=? LIMIT 1", (region, m)).fetchone()
                if has_history and not known_src:
                    known_src = LEGACY_SOURCES[cfg["kind"]]
                new_src = (sources - known_src) if has_history else set()
                quiet = {pid for pid, p in products.items() if p.get("_src") and p["_src"] <= new_src}
                if quiet:
                    log(f"  {region}/{m}: {len(quiet)} models from new listing source(s) {sorted(new_src)} join the baseline")
                res = record_market(conn, run_id, ts, region, m, products, complete, quiet)
                conn.executemany("INSERT OR IGNORE INTO sources VALUES (?,?,?,?)", [(region, m, src, run_id) for src in sources])
                conn.commit()
                changed = res.pop("changed")
                summary[f"{region}/{m}"] = res
                log(f"{region}/{m}: {res}")
                if cfg["kind"] == "arc" and sizes:
                    try:
                        sz = refresh_sizes(conn, region, m, changed, ts, force_sizes, watched)
                        if sz["todo"] >= 10 and (sz["stopped"] or sz["done"] < sz["todo"] * SIZE_FAIL_SHARE):
                            anomalies.append((region, m, "sizes", sz))
                    except Exception as e:  # size stock is best-effort; never fail the price run
                        notes.append(f"sizes {region}/{m}: {e}")
        status = "ok" if summary else "failed"
    finally:
        conn.execute("UPDATE runs SET finished_at=?, status=?, note=? WHERE id=?",
                     (now_iso(), status, "; ".join(notes) or None, run_id))
        conn.executemany("INSERT INTO anomalies VALUES (?,?,?,?,?)",
                         [(run_id, r, m, k, json.dumps(d, ensure_ascii=False)) for r, m, k, d in anomalies])
        conn.commit()
        for r, m, k, d in anomalies:   # GitHub Actions shows these on the run page
            print(f"::warning title=Collection anomaly::{r or ''}/{m or ''} {k}: {json.dumps(d, ensure_ascii=False)}")
    log(f"run #{run_id} {status}" + (f" ({'; '.join(notes)})" if notes else ""))
    return run_id, summary
