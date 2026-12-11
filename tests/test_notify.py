"""Telegram alerts: size picks, bot commands and the digest."""
import json
import unittest
from unittest import mock

from arcmon import db, notify

from helpers import TempDB, item, new_run, record, sizes_json

SITE = "https://example.test/arcmon/"


class FakeBot:
    """Stands in for the Bot API: serves queued updates and records what was sent."""

    def __init__(self, updates=()):
        self.updates, self.sent = list(updates), []

    def __call__(self, method, **p):
        if method == "getMe":
            return {"username": "test_bot"}
        if method == "getUpdates":
            return [u for u in self.updates if u["update_id"] >= (p.get("offset") or 0)]
        if method == "sendMessage":
            self.sent.append((p["chat_id"], p["text"]))
            return {}
        raise AssertionError(method)


def msg(update_id, text, chat=1):
    return {"update_id": update_id, "message": {"chat": {"id": chat}, "text": text}}


class SizePickTest(unittest.TestCase):
    def test_matches_the_dashboard_classification(self):
        cases = {"M": "top:M", "xl": "top:XL", "32": "pant:32", "32-R": "pant:32", "30-T": "pant:30",
                 "9": "shoe:9", "9.5": "shoe:9.5", "One Size": "top:One Size", "NA": "top:One Size", "42 2/3": "other:42 2/3"}
        for key, want in cases.items():
            self.assertEqual(notify.size_pick(key), want, key)

    def test_size_arguments(self):
        self.assertEqual(notify.parse_size_args(["M", "32", "9", "腰30", "鞋10.5", "W34"]),
                         ["top:M", "pant:32", "shoe:9", "pant:30", "shoe:10.5", "pant:34"])

    def test_money(self):
        self.assertEqual(notify.money(1150, "CAD"), "C$1,150")
        self.assertEqual(notify.money(15.75, "CAD"), "C$15.75")
        self.assertEqual(notify.money(2000, "SEK"), "2,000 kr")


class CommandTest(unittest.TestCase):
    def setUp(self):
        self.t = TempDB().__enter__()
        record(self.t.conn, [item("X000000001", 60, name="Beta AR Jacket Men's"), item("X000000002", 70)])
        self.cfg = notify.load_config(self.t.conn, path=None)

    def tearDown(self):
        self.t.__exit__(None, None, None)

    def say(self, text):
        return notify.handle_command(self.t.conn, text, self.cfg, SITE)

    def watched(self):
        return [r[0] for r in self.t.conn.execute("SELECT pid FROM watch ORDER BY pid")]

    def test_watch_by_id_by_dashboard_link_and_deep_link(self):
        self.assertIn("Beta AR Jacket Men's", self.say("/watch X000000001"))
        self.say(f"/watch {SITE}#v=region&r=ca&s=outlet&p=X000000002&m=outlet")
        self.assertEqual(self.watched(), ["X000000001", "X000000002"])
        self.say("/unwatch X000000001")
        self.say("/start w_X000000001")
        self.assertEqual(self.watched(), ["X000000001", "X000000002"])

    def test_unknown_ids_are_reported(self):
        self.assertIn("没找到", self.say("/watch X999999999"))
        self.assertEqual(self.watched(), [])

    def test_sizes_and_discount_settings(self):
        self.assertIn("腰 32", self.say("/sizes M 32 9"))
        self.assertEqual(notify.load_config(self.t.conn, path=None)["sizes"], ["top:M", "pant:32", "shoe:9"])
        self.say("/sizes clear")
        self.assertEqual(notify.load_config(self.t.conn, path=None)["sizes"], [])
        self.assertIn("用法", self.say("/discount lots"))
        self.say("/discount 45")
        self.assertEqual(notify.load_config(self.t.conn, path=None)["min_discount"], 45)

    def test_list_and_help(self):
        self.assertIn("还没有关注", self.say("/list"))
        self.say("/watch X000000001")
        self.assertIn("Beta AR Jacket Men's", self.say("/list"))
        self.assertIn("/watch", self.say("/help"))
        self.assertIn("/help", self.say("/whatever"))

    def test_only_the_owner_chat_is_answered(self):
        bot = FakeBot([msg(5, "/watch X000000001", chat=999), msg(6, "/list", chat=1)])
        notify.process_commands(self.t.conn, bot, "1", self.cfg, SITE)
        self.assertEqual([c for c, _ in bot.sent], [1])
        self.assertEqual(self.watched(), [])
        self.assertEqual(db.kv_get(self.t.conn, "tg_offset"), 6)


class DigestTest(unittest.TestCase):
    def test_digest_sections_and_filters(self):
        with TempDB() as t:
            c = t.conn
            labels = ["S", "M", "L"]
            record(c, [item("X000000001", 80, name="Followed Jacket"), item("X000000002", 60)])
            record(c, [item("X000000009", 100, name="Full Price Pant")], market="mainline")
            c.execute("INSERT INTO watch VALUES ('X000000001', '2026-01-01', 'telegram')")
            c.execute("UPDATE products SET sizes=? WHERE pid='X000000001'", (sizes_json(labels, {"S"}),))
            cfg = notify.load_config(c, path=None)
            cfg["sizes"], cfg["min_discount"] = ["top:M"], 30
            notify.build_digest(c, cfg, [1], SITE, {"X000000001"})   # records that M was out of stock
            # next run: the followed jacket drops and its M comes back; a new Outlet item in M; a shallow markdown
            run2 = record(c, [item("X000000001", 60, name="Followed Jacket"), item("X000000002", 60),
                              item("X000000003", 40, name="New In M")])
            run3 = record(c, [item("X000000009", 85, name="Full Price Pant")], market="mainline")
            c.execute("UPDATE products SET sizes=? WHERE pid='X000000001'", (sizes_json(labels, {"S", "M"}),))
            c.execute("UPDATE products SET sizes=? WHERE pid='X000000003'", (sizes_json(labels, {"M"}),))
            c.execute("INSERT INTO anomalies VALUES (?, 'ca', 'outlet', 'drop', ?)", (run2, json.dumps({"n": 30, "median": 100})))
            text = notify.build_digest(c, cfg, [run2, run3], SITE, {"X000000001"})
        self.assertIn("你关注的", text)
        self.assertIn("Followed Jacket", text)
        self.assertIn("监控以来最低", text)           # 60 is below every earlier price
        self.assertIn("有你的尺码了：M", text)
        self.assertIn("Outlet 新上架（有你的尺码）", text)
        self.assertIn("New In M", text)
        self.assertNotIn("Full Price Pant", text)      # a 15% markdown is under the 30% minimum
        self.assertIn("采集异常", text)
        self.assertIn(f"{SITE}#v=region&amp;r=ca&amp;s=outlet&amp;p=X000000003&amp;m=outlet", text)

    def test_nothing_new_means_no_message(self):
        with TempDB() as t:
            record(t.conn, [item("X000000001", 80)])
            run2 = record(t.conn, [item("X000000001", 80)])
            cfg = notify.load_config(t.conn, path=None)
            self.assertIsNone(notify.build_digest(t.conn, cfg, [run2], SITE, set()))

    def test_failed_collection_is_reported(self):
        with TempDB() as t:
            run = new_run(t.conn, "failed")
            t.conn.execute("UPDATE runs SET note='ca/outlet: HTTP 503' WHERE id=?", (run,))
            text = notify.build_digest(t.conn, notify.load_config(t.conn, path=None), [run], SITE, set())
        self.assertIn("采集失败", text)
        self.assertIn("HTTP 503", text)


class SetupInputTest(unittest.TestCase):
    def test_secret_comes_from_the_clipboard_and_is_cleared(self):
        runs = []

        def fake_run(cmd, **kw):
            runs.append(cmd[0])
            return mock.Mock(stdout="123456:" + "a" * 35 + "\n" if cmd[0] == "pbpaste" else "")
        with mock.patch.object(notify.shutil, "which", lambda c: "/usr/bin/" + c), \
                mock.patch.object(notify.subprocess, "run", fake_run), \
                mock.patch("builtins.input", return_value=""), mock.patch("builtins.print"):
            self.assertEqual(notify.read_secret("token", r"\d+:\w{30,}"), "123456:" + "a" * 35)
        self.assertEqual(runs, ["pbpaste", "pbcopy"])

    def test_yes_no_ignores_paste_codes(self):
        with mock.patch("builtins.input", side_effect=["\x1b[201~", "?", "n"]), mock.patch("builtins.print"):
            self.assertTrue(notify.ask_yes("? "))          # a stray paste code alone counts as Enter
        with mock.patch("builtins.input", side_effect=["maybe", "n"]), mock.patch("builtins.print"):
            self.assertFalse(notify.ask_yes("? "))


class RunTest(unittest.TestCase):
    def test_off_without_secrets(self):
        with mock.patch.dict("os.environ", {}, clear=True), mock.patch("builtins.print") as out:
            self.assertEqual(notify.run(), 0)
        self.assertIn("off", out.call_args[0][0])

    def test_one_digest_per_run_and_bot_name_saved(self):
        with TempDB() as t:
            record(t.conn, [item("X000000001", 80)])
            record(t.conn, [item("X000000001", 50)])
            t.conn.execute("INSERT INTO watch VALUES ('X000000001', '2026-01-01', 'config')")
            bot = FakeBot()
            with mock.patch("builtins.print"):
                notify.run(conn=t.conn, call=bot, chat_id="1", site=SITE, config_path=None)
                notify.run(conn=t.conn, call=bot, chat_id="1", site=SITE, config_path=None)
            self.assertEqual(len(bot.sent), 1)          # the second run has nothing new to report
            self.assertEqual(db.kv_get(t.conn, "tg_bot"), "test_bot")


if __name__ == "__main__":
    unittest.main()
