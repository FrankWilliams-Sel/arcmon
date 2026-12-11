"""Promotion tracking: reading the sites' sale messages, start/end events, and the Telegram sale alert."""
import json
import unittest
from unittest import mock

from arcmon import collector, db, notify

from helpers import TempDB, item, new_run, record

SITE = "https://example.test/arcmon/"


def block(*spans):
    return {"_type": "block", "children": [{"_type": "span", "text": s} for s in spans]}


def arc_home(bar=(), extra=(), sale_banner=None):
    """A home page shaped like arcteryx.com's: announcement bar, its drop-down, and a Sale menu banner."""
    nav = {"promoMessage": {"content": [block(*bar)] if bar else [],
                            "additionalContentItems": [{"content": [block(t) for t in extra]},
                                                       {"buttons": [{"label": "Shop", "url": "/c/mens/sale/wid-1"}]}]},
           "navigation": {"navigationItems": [
               {"label": "Men", "banner": [{"promoMessageHeadline": "Gifts for him", "promoMessageText": "Technical outerwear."}]},
               {"label": "Sale", "banner": [{"promoMessageHeadline": "Sale", "promoMessageText": sale_banner,
                                             "ctaLinks": [{"url": "/c/womens/sale/wid-1"}]}]} if sale_banner else {}]}}
    data = {"props": {"pageProps": {"navigationData": [nav]}}}
    return f'<html><script id="__NEXT_DATA__" type="application/json">{json.dumps(data)}</script></html>'


class ParseTest(unittest.TestCase):
    def test_arc_sale_messages_and_links(self):
        html = arc_home(bar=("Gear up to 40% off", " | Free shipping"), extra=("Don't miss the sale",),
                        sale_banner="Select gear, up to 40% off.")
        got = collector.parse_promos(html, "arc", "https://arcteryx.com/ca/en")
        self.assertEqual([p["text"] for p in got], ["Gear up to 40% off", "Don't miss the sale", "Select gear, up to 40% off."])
        self.assertEqual(got[0]["pct"], 40)
        self.assertEqual(got[2]["url"], "https://arcteryx.com/ca/en/c/womens/sale/wid-1")
        self.assertTrue(all(p["url"] for p in got))   # the bar shares the sale page link

    def test_shipping_and_delivery_lines_are_not_sales(self):
        html = arc_home(bar=("Order by 19/12 to get it by 24/12", " | Free Shipping & Returns"))
        self.assertEqual(collector.parse_promos(html, "arc"), [])

    def test_shopify_announcement_bars(self):
        au = ('<style>.announcement-bar{x:1}</style><div class="announcement-bar__links">'
              '<a class="announcement-links__item" href="/collections/sale">Boxing Day: 30% off</a>'
              '<a class="announcement-links__item" href="/pages/shipping">Free express shipping</a></div>')
        got = collector.parse_promos(au, "shopify", "https://arcteryx.com.au")
        self.assertEqual([(p["text"], p["url"], p["pct"]) for p in got],
                         [("Boxing Day: 30% off", "https://arcteryx.com.au/collections/sale", 30)])
        jp = ('<p class="announcement-bar__message announcement-bar__message--active" data-link-url="https://arcteryx.jp/x">'
              '2026秋 | 新着製品</p><p class="announcement-bar__message" data-link-url="https://arcteryx.jp/s">ウィンターセール 最大30％OFF</p>')
        self.assertEqual([p["text"] for p in collector.parse_promos(jp, "shopify")], ["ウィンターセール 最大30％OFF"])

    def test_a_page_without_data_is_an_error(self):
        with self.assertRaises(ValueError):
            collector.parse_promos("<html></html>", "arc")


def promo(text, pct=None, url="https://arcteryx.com/ca/en/c/mens/sale"):
    return {"text": text, "key": text.lower().replace(" ", ""), "url": url, "pct": pct}


class RecordTest(unittest.TestCase):
    def test_baseline_then_start_and_end(self):
        with TempDB() as t:
            c = t.conn
            r1 = new_run(c)
            self.assertEqual(collector.record_promos(c, r1, "2026-12-01T00:00:00+00:00", "ca", "mainline",
                                                     [promo("Free gift")]), [])   # first look: baseline
            r2 = new_run(c)
            self.assertEqual(collector.record_promos(c, r2, "2026-12-02T00:00:00+00:00", "ca", "mainline",
                                                     [promo("Free gift"), promo("Up to 40% off", 40)]), ["promo_start"])
            r3 = new_run(c)
            self.assertEqual(collector.record_promos(c, r3, "2026-12-09T00:00:00+00:00", "ca", "mainline", []),
                             ["promo_end", "promo_end"])
            ev = c.execute("SELECT * FROM events WHERE run_id=? ORDER BY id", (r2,)).fetchone()
            self.assertEqual((ev["type"], ev["pid"], ev["new_price"]), ("promo_start", None, 40))
            self.assertEqual(json.loads(ev["detail"])["text"], "Up to 40% off")
            end = [json.loads(r["detail"]) for r in c.execute("SELECT detail FROM events WHERE run_id=?", (r3,))]
            self.assertIn({"text": "Up to 40% off", "url": "https://arcteryx.com/ca/en/c/mens/sale",
                           "since": "2026-12-02T00:00:00+00:00"}, end)
            self.assertEqual(c.execute("SELECT COUNT(*) FROM promos WHERE active=1").fetchone()[0], 0)
            # the baseline message has no start date, and its end says so by leaving it out
            self.assertIsNone(c.execute("SELECT first_ts FROM promos WHERE key='freegift'").fetchone()[0])
            self.assertIn({"text": "Free gift", "url": "https://arcteryx.com/ca/en/c/mens/sale"}, end)

    def test_old_databases_lose_the_baseline_start_date(self):
        with TempDB() as t:
            c = t.conn
            r1, r2 = new_run(c), new_run(c)
            c.execute("INSERT INTO promos VALUES ('ca','mainline','a','A 40% off',NULL,40,?,'2026-12-11T02:16:00+00:00',?,1)", (r1, r1))
            c.execute("INSERT INTO promos VALUES ('us','mainline','b','B sale',NULL,NULL,?,'2026-12-12T02:16:00+00:00',?,1)", (r2, r2))
            c.execute("PRAGMA user_version = 2")
            c.commit()
            c2 = db.connect(t.path)
            got = dict(c2.execute("SELECT key, first_ts FROM promos").fetchall())
            c2.close()
        self.assertEqual(got, {"a": None, "b": "2026-12-12T02:16:00+00:00"})   # only the first reading run's

    def test_each_region_and_channel_has_its_own_baseline(self):
        with TempDB() as t:
            r1 = new_run(t.conn)
            collector.record_promos(t.conn, r1, "2026-12-01T00:00:00+00:00", "ca", "mainline", [])
            r2 = new_run(t.conn)
            self.assertEqual(collector.record_promos(t.conn, r2, "2026-12-01T06:00:00+00:00", "us", "mainline",
                                                     [promo("Up to 40% off", 40)]), [])


@mock.patch.object(collector, "log", lambda m: None)
@mock.patch.object(collector.time, "sleep", lambda s: None)
@mock.patch.object(collector, "fetch_fx", lambda: ({"CAD": 1.4, "USD": 1.0, "CNY": 7.0}, "ECB test"))
class RunOnceTest(unittest.TestCase):
    def test_home_page_read_after_each_channel(self):
        pages = iter([arc_home(bar=("Free shipping",)), arc_home(bar=("Gear up to 40% off",))])
        urls = []

        def fetch(url):
            urls.append(url)
            return next(pages)
        with TempDB() as t:
            listing = {"X000000001": item("X000000001", 80)}
            with mock.patch.object(collector, "collect_arc", lambda r, m, c: (listing, True, {"mens", "womens"})), \
                    mock.patch.object(collector, "fetch_html", fetch):
                collector.run_once(["ca"], ["mainline"], conn=t.conn, sizes=False)
                run2, _ = collector.run_once(["ca"], ["mainline"], conn=t.conn, sizes=False)
            self.assertEqual(urls, ["https://arcteryx.com/ca/en/"] * 2)
            self.assertEqual([r[0] for r in t.conn.execute("SELECT type FROM events WHERE run_id=? AND pid IS NULL", (run2,))],
                             ["promo_start"])

    def test_a_failed_home_page_is_noted_not_fatal(self):
        def boom(url):
            raise OSError("HTTP 403")
        with TempDB() as t:
            listing = {"X000000001": item("X000000001", 80)}
            with mock.patch.object(collector, "collect_arc", lambda r, m, c: (listing, True, {"mens", "womens"})), \
                    mock.patch.object(collector, "fetch_html", boom), mock.patch("builtins.print"):
                run, summary = collector.run_once(["ca"], ["outlet"], conn=t.conn, sizes=False)
            self.assertIn("ca/outlet", summary)
            self.assertEqual(t.conn.execute("SELECT status FROM runs WHERE id=?", (run,)).fetchone()[0], "ok")
            self.assertEqual([r[0] for r in t.conn.execute("SELECT kind FROM anomalies WHERE run_id=?", (run,))], ["promo"])


class AlertTest(unittest.TestCase):
    def setup_sale(self, c):
        """Canada and the US start the same official sale; Canada's full-price store has two discounted items."""
        record(c, [item("X000000001", 100), item("X000000002", 100)], market="mainline")
        run = record(c, [item("X000000001", 60, name="Big Deal Jacket"), item("X000000002", 90, name="Small Deal Pant")],
                     market="mainline")
        for region in ("ca", "us"):
            collector.record_promos(c, run - 1, "2026-12-01T00:00:00+00:00", region, "mainline", [])
            collector.record_promos(c, run, "2026-12-02T00:00:00+00:00", region, "mainline",
                                    [promo("Gear up to 40% off", 40), promo("Don't miss the sale")])
        return run

    def test_same_sale_in_two_regions_is_one_line_with_deals(self):
        with TempDB() as t:
            run = self.setup_sale(t.conn)
            text = notify.build_promo_alert(t.conn, notify.load_config(t.conn, path=None), [run], SITE)
        self.assertIn("始祖鸟活动提醒", text)
        self.assertIn("官网新活动", text)
        self.assertEqual(text.count("Gear up to 40% off"), 1)
        self.assertIn("加拿大、美国 官网正价区", text)
        self.assertIn("另有 1 条相关文案", text)
        self.assertIn('href="https://arcteryx.com/ca/en/c/mens/sale"', text)
        self.assertIn("加拿大折扣最大的", text)
        self.assertLess(text.index("Big Deal Jacket"), text.index("Small Deal Pant"))   # biggest discount first

    def test_region_choice_and_switch(self):
        with TempDB() as t:
            run = self.setup_sale(t.conn)
            cfg = notify.load_config(t.conn, path=None)
            cfg["promo_regions"] = ["gb"]
            self.assertIsNone(notify.build_promo_alert(t.conn, cfg, [run], SITE))
            cfg["promo_regions"], cfg["notify"]["sales"] = "all", False
            self.assertIsNone(notify.build_promo_alert(t.conn, cfg, [run], SITE))

    def test_end_and_price_based_sale(self):
        with TempDB() as t:
            c = t.conn
            run = self.setup_sale(c)
            run2 = new_run(c)
            collector.record_promos(c, run2, "2026-12-09T00:00:00+00:00", "ca", "mainline", [])
            c.execute("INSERT INTO events (run_id, ts, region, market, pid, type, old_price, new_price, detail) "
                      "VALUES (?, '2026-12-09', 'eu', 'outlet', NULL, 'sale_start', 31, 40, ?)", (run2, json.dumps({"n": 38, "of": 120})))
            text = notify.build_promo_alert(c, notify.load_config(c, path=None), [run2], SITE)
        self.assertIn("活动结束", text)
        self.assertIn("「Gear up to 40% off」", text)
        self.assertIn("12/02 起", text)
        self.assertNotIn("开始监控前", text)
        self.assertIn("价格监测到的促销", text)
        self.assertIn("欧元区 Outlet：38/120 款同时降价，平均折扣 31% → 40%", text)

    def test_end_of_a_sale_already_running_at_the_first_read(self):
        with TempDB() as t:
            c = t.conn
            r1, r2 = new_run(c), new_run(c)
            collector.record_promos(c, r1, "2026-12-01T00:00:00+00:00", "ca", "mainline", [promo("Gear up to 40% off", 40)])
            collector.record_promos(c, r2, "2026-12-09T00:00:00+00:00", "ca", "mainline", [])
            text = notify.build_promo_alert(c, notify.load_config(c, path=None), [r2], SITE)
        self.assertIn("「Gear up to 40% off」（开始监控前就有了）", text)
        self.assertNotIn("12/01", text)

    def test_sent_before_the_digest(self):
        from test_notify import FakeBot
        with TempDB() as t:
            self.setup_sale(t.conn)
            bot = FakeBot()
            with mock.patch("builtins.print"):
                notify.run(conn=t.conn, call=bot, chat_id="1", site=SITE, config_path=None)
            self.assertGreaterEqual(len(bot.sent), 1)
            self.assertIn("始祖鸟活动提醒", bot.sent[0][1])
            self.assertTrue(all("疑似开始促销" not in s for _, s in bot.sent))


if __name__ == "__main__":
    unittest.main()
