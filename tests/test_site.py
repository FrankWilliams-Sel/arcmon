"""Static export and the dashboard page: what GitHub Pages serves."""
import json
import os
import re
import shutil
import tempfile
import unittest
from unittest import mock

from arcmon import server

from helpers import TempDB, item, record

WEB = server.WEB_DIR
# elements the script creates itself (inside the product dialog and the size picker)
DYNAMIC_IDS = {"chartHist", "dRangeSeg", "sizeMore", "sizeClear", "sizeDone"}


def read(*parts):
    with open(os.path.join(*parts), encoding="utf-8") as f:
        return f.read()


class ExportTest(unittest.TestCase):
    def test_export_writes_the_site(self):
        out = tempfile.mkdtemp(prefix="arcmon-site-")
        try:
            with TempDB() as t:
                record(t.conn, [item("X000000001", 80)])
                t.conn.execute("INSERT INTO watch VALUES ('X000000001', '2026-01-01', 'telegram')")
                t.conn.commit()
                with mock.patch("builtins.print"):
                    server.export_static(out, "owner/repo")
            page = read(out, "index.html")
            self.assertIn('"repo": "owner/repo"', page)
            self.assertNotIn("window.ARCMON_STATIC = null;", page)
            self.assertRegex(page, r'src="app\.js\?v=[0-9a-f]{10}"')
            # the version follows the code, not the publish time, so data-only publishes don't look like new builds
            self.assertIn(f'app.js?v={server.site_version()}"', page)
            meta = json.loads(read(out, "data", "meta.json"))
            self.assertEqual(meta["watch"], ["X000000001"])
            self.assertIn("anomalies", meta)
            self.assertIn("telegram_bot", meta)
            products = json.loads(read(out, "data", "products-ca.json"))
            self.assertEqual([p["pid"] for p in products], ["X000000001"])
            self.assertTrue(os.path.exists(os.path.join(out, "data", "h", "X000000001.json")))
        finally:
            shutil.rmtree(out, ignore_errors=True)


class PageTest(unittest.TestCase):
    def test_every_element_the_script_looks_up_is_in_the_page(self):
        js = read(WEB, "app.js")
        html = read(WEB, "index.html")
        wanted = set(re.findall(r"""\$\(['"]#([A-Za-z][\w-]*)""", js)) - DYNAMIC_IDS
        missing = sorted(i for i in wanted if f'id="{i}"' not in html)
        self.assertEqual(missing, [])

    def test_every_translation_key_exists_in_both_languages(self):
        js = read(WEB, "app.js")
        html = read(WEB, "index.html")
        i18n = read(WEB, "i18n.js")
        zh, en = i18n.split("\n  en: {", 1)
        keys = set(re.findall(r"""\bt\(['"]([\w.]+)['"]""", js)) | set(re.findall(r'data-i18n="([\w.]+)"', html))
        top = lambda k: k.split(".")[0]
        missing = sorted(k for k in keys if not re.search(rf"\b{top(k)}:", zh) or not re.search(rf"\b{top(k)}:", en))
        self.assertEqual(missing, [])

    def test_alert_rules_file_is_valid(self):
        cfg = json.loads(read(os.path.dirname(WEB), "alerts.json"))
        self.assertTrue(set(cfg) - {k for k in cfg if k.startswith("_")} <= set(__import__("arcmon.notify").notify.DEFAULTS))


if __name__ == "__main__":
    unittest.main()
