"""The cron-job.org timer helper: the job it creates, and that it updates rather than duplicates."""
import json
import os
import unittest
import urllib.parse
from unittest import mock

from arcmon import setup_timer as st

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class SpecTest(unittest.TestCase):
    def test_job_matches_the_workflow(self):
        spec = st.job_spec("me/arcmon", "TOKEN")
        self.assertEqual(spec["url"], "https://api.github.com/repos/me/arcmon/actions/workflows/collect.yml/dispatches")
        self.assertEqual(spec["requestMethod"], 1)
        self.assertEqual(spec["schedule"]["hours"], [0, 6, 12, 18])
        self.assertEqual(spec["schedule"]["minutes"], [17])
        self.assertEqual(spec["extendedData"]["headers"]["Authorization"], "Bearer TOKEN")
        self.assertEqual(json.loads(spec["extendedData"]["body"]), {"ref": "main", "inputs": {"timer": "true"}})
        wf = open(os.path.join(ROOT, ".github", "workflows", "collect.yml")).read()
        self.assertIn("timer:", wf)                 # the input the timer sends exists
        self.assertIn("17 */6 * * *", wf)           # same times as the workflow's own schedule

    def test_token_page_is_prefilled(self):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(st.token_url("me/arcmon")).query)
        self.assertEqual(q["actions"], ["write"])
        self.assertEqual(q["target_name"], ["me"])
        self.assertEqual(q["expires_in"], ["366"])


class FlowTest(unittest.TestCase):
    def run_main(self, jobs):
        calls = []

        def http(method, url, token, body=None, extra=None):
            calls.append((method, url, token))
            if "api.github.com" in url:
                return 204, None
            if method == "GET" and url.endswith("/jobs"):
                return 200, {"jobs": jobs}
            if method == "PUT":
                return 200, {"jobId": 7}
            return 200, {"jobDetails": {}}
        with mock.patch.object(st, "http", http), mock.patch.object(st, "_repo", lambda: "me/arcmon"), \
                mock.patch.object(st.getpass, "getpass", side_effect=["GH", "KEY"]), \
                mock.patch.object(st.webbrowser, "open"), mock.patch("builtins.print") as out:
            st.main()
        printed = " ".join(str(c.args[0]) for c in out.call_args_list if c.args)
        self.assertNotIn("GH", printed.replace("GitHub", ""))   # tokens are never printed
        self.assertNotIn("KEY", printed)
        return [(m, urllib.parse.urlparse(u).path) for m, u, _ in calls]

    def test_creates_a_new_job(self):
        self.assertIn(("PUT", "/jobs"), self.run_main([]))

    def test_updates_the_existing_job(self):
        url = st.dispatch_url("me/arcmon")
        calls = self.run_main([{"jobId": 3, "url": url}])
        self.assertIn(("PATCH", "/jobs/3"), calls)
        self.assertNotIn(("PUT", "/jobs"), calls)


if __name__ == "__main__":
    unittest.main()
