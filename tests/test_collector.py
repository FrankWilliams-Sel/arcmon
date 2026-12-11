"""Collector: listing pagination, completeness, product-page sizes, change events and health checks."""
import json
import unittest
from unittest import mock

from arcmon import collector

from helpers import TempDB, item, record, sizes_json


def fake_listing(total, passes):
    """api_listing stand-in. passes: per pass, a function (page index, all ids) -> ids on that page."""
    calls = {"pass": 0}
    ids = [f"X{i:09d}" for i in range(total)]

    def api(host, country, slug, offset=0, filters=None):
        if offset == 0:
            calls["pass"] += 1
        fn = passes[min(calls["pass"], len(passes)) - 1]
        return {"pagination": {"totalCount": total, "hasMore": offset + collector.PAGE < total},
                "productList": [{"id": i} for i in fn(offset // collector.PAGE, ids)]}
    return api, calls


def clean(page, ids):
    return ids[page * collector.PAGE:(page + 1) * collector.PAGE]


def drift(page, ids):   # page 2 repeats 20 rows of page 1 and skips 20 others (the Swedish site did this once)
    return ids[80:100] + ids[120:200] if page == 1 else clean(page, ids)


@mock.patch.object(collector.time, "sleep", lambda s: None)
@mock.patch.object(collector, "log", lambda m: None)
class FetchAllTest(unittest.TestCase):
    def run_listing(self, total, passes):
        api, calls = fake_listing(total, passes)
        with mock.patch.object(collector, "api_listing", api):
            items, tot, _ = collector.fetch_all("arcteryx.com", "se", "mens")
        return items, tot, calls["pass"]

    def test_clean_listing_takes_one_pass(self):
        items, tot, passes = self.run_listing(211, [clean])
        self.assertEqual((len(items), tot, passes), (211, 211, 1))

    def test_shifted_pages_are_fetched_again_and_merged(self):
        items, _, passes = self.run_listing(211, [drift, clean])
        self.assertEqual(len({p["id"] for p in items}), 211)
        self.assertEqual(passes, 2)

    def test_listing_short_on_every_pass_stays_short(self):
        items, tot, passes = self.run_listing(211, [drift, drift, drift])
        self.assertEqual((len(items), passes), (191, 3))
        self.assertLess(len(items), tot * collector.COMPLETE_SHARE)

    def test_site_total_off_by_one_is_accepted(self):
        items, _, passes = self.run_listing(211, [lambda page, ids: [i for i in clean(page, ids) if i != ids[5]]])
        self.assertEqual((len(items), passes), (210, 1))


@mock.patch.object(collector, "log", lambda m: None)
class CollectArcTest(unittest.TestCase):
    def test_failed_veilance_listing_makes_the_market_incomplete(self):
        def fetch(host, country, slug, filters=None):
            if slug == "mens/veilance":
                raise RuntimeError("HTTP 500")
            rows = [{"id": f"{slug}-{i}", "marketingName": "x", "priceRange": {"regularPrice": 100, "currency": "SEK"}} for i in range(5)]
            return rows, 5, {"filterBar": {"filterFacets": []}}
        with mock.patch.object(collector, "fetch_all", fetch):
            products, complete, sources = collector.collect_arc("se", "mainline", {})
        self.assertFalse(complete)
        self.assertNotIn("mens/veilance", sources)
        self.assertEqual(len(products), 15)

    def test_listing_under_98_percent_is_incomplete(self):
        fetch = lambda h, c, s, f=None: ([{"id": f"{s}-{i}", "priceRange": {}} for i in range(90)], 100, {})
        with mock.patch.object(collector, "fetch_all", fetch):
            _, complete, _ = collector.collect_arc("se", "mainline", {})
        self.assertFalse(complete)


class ParseSizesTest(unittest.TestCase):
    def test_reads_colours_sizes_stock_and_colour_prices(self):
        product = {
            "sizeOptions": {"options": [{"value": 11, "label": "S"}, {"value": 12, "label": "M"}, {"value": 13, "label": "L"}]},
            "colourOptions": [{"id": 1, "label": "Black"}, {"id": 2, "label": "Orca"}],
            "variants": [
                {"colourId": 1, "sizeId": 11, "stockStatus": "InStock", "price": 500, "discountPrice": 350},
                {"colourId": 1, "sizeId": 12, "stockStatus": "LowStock", "price": 500, "discountPrice": 350},
                {"colourId": 2, "sizeId": 13, "stockStatus": "OutOfStock", "price": 500, "discountPrice": 300},
            ]}
        html = ('<script id="__NEXT_DATA__" type="application/json">'
                + json.dumps({"props": {"pageProps": {"product": product}}}) + "</script>")
        out = collector.parse_sizes(html)
        self.assertEqual(out["c"], ["Black", "Orca"])
        self.assertEqual(out["s"], ["S", "M", "L"])
        self.assertEqual(out["id"], ["11", "12", "13"])
        self.assertEqual(sorted(out["v"]), [[0, 0, 2], [0, 1, 1], [1, 2, 0]])
        self.assertEqual(out["cp"], [350, None])   # a colour with nothing in stock has no price


class RecordMarketTest(unittest.TestCase):
    def test_events_after_the_baseline(self):
        with TempDB() as t:
            c = t.conn
            record(c, [item("X000000001", 80), item("X000000002", 70), item("X000000003", 60)])
            run2 = record(c, [item("X000000001", 60), item("X000000002", 75), item("X000000004", 50)])
            got = sorted((r["pid"], r["type"]) for r in c.execute("SELECT pid, type FROM events WHERE run_id=?", (run2,)))
            self.assertEqual(got, [("X000000001", "drop"), ("X000000002", "raise"), ("X000000003", "gone"), ("X000000004", "new")])

    def test_first_run_is_a_quiet_baseline(self):
        with TempDB() as t:
            run1 = record(t.conn, [item("X000000001", 80)])
            self.assertEqual(t.conn.execute("SELECT COUNT(*) FROM events WHERE run_id=?", (run1,)).fetchone()[0], 0)

    def test_full_price_item_going_on_sale_is_a_markdown(self):
        with TempDB() as t:
            record(t.conn, [item("X000000001", 100)], market="mainline")
            run2 = record(t.conn, [item("X000000001", 70)], market="mainline")
            types = [r[0] for r in t.conn.execute("SELECT type FROM events WHERE run_id=?", (run2,))]
            self.assertEqual(types, ["markdown"])

    def test_incomplete_listing_marks_nothing_gone(self):
        with TempDB() as t:
            record(t.conn, [item("X000000001", 80), item("X000000002", 70)])
            run2 = record(t.conn, [item("X000000001", 80)], complete=False)
            self.assertEqual(t.conn.execute("SELECT COUNT(*) FROM events WHERE run_id=? AND type='gone'", (run2,)).fetchone()[0], 0)


@mock.patch.object(collector, "log", lambda m: None)
@mock.patch.object(collector, "fetch_fx", lambda: ({"CAD": 1.4, "USD": 1.0, "CNY": 7.0}, "ECB test"))
class AnomalyTest(unittest.TestCase):
    def collect(self, conn, n):
        listing = {f"X{i:09d}": item(f"X{i:09d}", 50) for i in range(n)}
        with mock.patch.object(collector, "collect_arc", lambda region, market, cats: (listing, True, {"mens", "womens"})):
            return collector.run_once(["ca"], ["outlet"], conn=conn, sizes=False, promos=False)[0]

    def test_a_collapsed_listing_alerts_and_marks_nothing_gone(self):
        with TempDB() as t:
            for _ in range(3):
                self.collect(t.conn, 100)
            with mock.patch("builtins.print"):
                run = self.collect(t.conn, 30)
            rows = t.conn.execute("SELECT kind, detail FROM anomalies WHERE run_id=?", (run,)).fetchall()
            self.assertEqual([r["kind"] for r in rows], ["drop"])
            self.assertEqual(json.loads(rows[0]["detail"]), {"n": 30, "median": 100})
            self.assertEqual(t.conn.execute("SELECT COUNT(*) FROM events WHERE run_id=? AND type='gone'", (run,)).fetchone()[0], 0)

    def test_normal_runs_raise_no_anomaly(self):
        with TempDB() as t:
            for n in (100, 98, 101):
                self.collect(t.conn, n)
            self.assertEqual(t.conn.execute("SELECT COUNT(*) FROM anomalies").fetchone()[0], 0)

    def test_a_failed_market_is_recorded(self):
        with TempDB() as t:
            def boom(region, market, cats):
                raise RuntimeError("HTTP 503")
            with mock.patch.object(collector, "collect_arc", boom), mock.patch("builtins.print"):
                run, summary = collector.run_once(["ca"], ["outlet"], conn=t.conn, sizes=False, promos=False)
            self.assertEqual(summary, {})
            self.assertEqual([r[0] for r in t.conn.execute("SELECT kind FROM anomalies WHERE run_id=?", (run,))], ["failed"])
            self.assertEqual(t.conn.execute("SELECT status FROM runs WHERE id=?", (run,)).fetchone()[0], "failed")


@mock.patch.object(collector, "log", lambda m: None)
@mock.patch.object(collector.time, "sleep", lambda s: None)
class WatchedSizesTest(unittest.TestCase):
    def test_followed_full_price_items_get_size_stock(self):
        page = ('<script id="__NEXT_DATA__">' + json.dumps({"props": {"pageProps": {"product": {
            "sizeOptions": {"options": [{"value": 1, "label": "M"}]}, "colourOptions": [{"id": 9, "label": "Black"}],
            "variants": [{"colourId": 9, "sizeId": 1, "stockStatus": "InStock", "price": 100}]}}}}) + "</script>")
        with TempDB() as t:
            record(t.conn, [item("X000000001", 100), item("X000000002", 100)], market="mainline")   # both at full price
            ts = collector.now_iso()
            with mock.patch.object(collector, "fetch_html", lambda url: page):
                skipped = collector.refresh_sizes(t.conn, "ca", "mainline", set(), ts)
                followed = collector.refresh_sizes(t.conn, "ca", "mainline", set(), ts, watched={"X000000002"})
            self.assertEqual(skipped["todo"], 0)                     # full price: normally no size tracking
            self.assertEqual((followed["todo"], followed["done"]), (1, 1))
            got = t.conn.execute("SELECT pid FROM products WHERE sizes IS NOT NULL").fetchall()
            self.assertEqual([r[0] for r in got], ["X000000002"])


if __name__ == "__main__":
    unittest.main()
