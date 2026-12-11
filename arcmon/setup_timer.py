"""Interactive helper: sets up the cron-job.org timer that starts the collection every 6 hours.

GitHub's own schedule is unreliable, so an external timer calls GitHub's "run workflow" API instead. This asks for a
GitHub token that can only run this repository's workflows (the page opens pre-filled), checks it by starting one run
(the workflow skips it when the last collection is recent), then creates or updates the timer through the
cron-job.org API with your cron-job.org API key. Tokens are read without echo and never printed.
"""
import getpass
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
import webbrowser

from .notify import _repo

WORKFLOW = "collect.yml"
HOURS, MINUTE = [0, 6, 12, 18], 17      # UTC; matches the workflow's own cron (17 */6 * * *)
CRON_API = "https://api.cron-job.org"
BODY = {"ref": "main", "inputs": {"timer": "true"}}


def http(method, url, token, body=None, extra=None):
    """(status, parsed body or None). Errors never include the token."""
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json", **(extra or {})}
    req = urllib.request.Request(url, method=method, headers=headers,
                                 data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else None)
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"null")
        except Exception:
            return e.code, None


def token_url(repo):
    q = {"name": "arcmon-timer", "description": f"cron-job.org starts the {repo} collection every 6 hours",
         "target_name": repo.split("/")[0], "expires_in": "366", "actions": "write"}
    return "https://github.com/settings/personal-access-tokens/new?" + urllib.parse.urlencode(q)


def dispatch_url(repo):
    return f"https://api.github.com/repos/{repo}/actions/workflows/{WORKFLOW}/dispatches"


def job_spec(repo, gh_token):
    return {
        "url": dispatch_url(repo), "enabled": True, "title": f"arcmon collect ({repo})", "saveResponses": True,
        "requestMethod": 1,   # POST
        "requestTimeout": 30,
        "schedule": {"timezone": "UTC", "expiresAt": 0, "hours": HOURS, "minutes": [MINUTE],
                     "mdays": [-1], "months": [-1], "wdays": [-1]},
        "extendedData": {"headers": {"Authorization": f"Bearer {gh_token}", "Accept": "application/vnd.github+json",
                                     "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json",
                                     "User-Agent": "arcmon-timer"},
                         "body": json.dumps(BODY)},
        "notification": {"onFailure": True, "onFailureCount": 1, "onSuccess": False, "onDisable": True},
    }


GH_ERRORS = {401: "令牌不对或已过期。", 403: "令牌没有这个仓库的 Actions 写权限（Repository access 要选 arcmon，Actions 选 Read and write）。",
             404: "找不到仓库或工作流：令牌可能没选 arcmon 这个仓库。", 422: "GitHub 不接受这个请求：main 分支上的工作流没有 timer 输入。"}
CRON_ERRORS = {401: "cron-job.org 的 API key 不对。", 403: "这个 API key 限制了 IP，当前网络不在允许列表里（在 cron-job.org 设置里去掉限制或加上本机 IP）。",
               429: "cron-job.org 的 API 调用次数超了，稍等再试。"}


def main():
    repo = _repo()
    print(f"外部定时器设置（仓库 {repo}）\n")
    print("第 1 步：生成 GitHub 令牌。浏览器会打开一个已经填好的页面（名字、有效期 366 天、Actions 读写）。")
    print("  在页面上把 Repository access 选成「Only select repositories」，再选 arcmon，然后点 Generate token。")
    url = token_url(repo)
    print(f"  没自动打开的话，手动打开：{url}\n")
    try:
        webbrowser.open(url)
    except Exception:
        pass
    gh = getpass.getpass("粘贴 github_pat_ 开头的令牌（输入时不会显示）：").strip()
    if not gh:
        sys.exit("没有输入令牌。")
    status, out = http("POST", dispatch_url(repo), gh, BODY,
                       {"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "arcmon-timer"})
    if status != 204:
        sys.exit(f"令牌测试失败（HTTP {status}）：{GH_ERRORS.get(status, (out or {}).get('message', ''))}")
    print("  令牌可以用：刚才用它启动了一次 collect · timer（离上次采集不到 5 小时的话，它只检查一下就结束）。\n")

    print("第 2 步：cron-job.org 的 API key。")
    print("  1. 注册或登录 https://console.cron-job.org （免费）。")
    print("  2. 左边 Settings → API，点 Create API key（不要勾 IP 限制，或者把本机 IP 加进去）。")
    key = getpass.getpass("粘贴 API key（输入时不会显示）：").strip()
    if not key:
        sys.exit("没有输入 API key。")
    status, out = http("GET", f"{CRON_API}/jobs", key)
    if status != 200:
        sys.exit(f"读取 cron-job.org 任务失败（HTTP {status}）：{CRON_ERRORS.get(status, '')}")
    spec = job_spec(repo, gh)
    existing = [j for j in (out or {}).get("jobs", []) if j.get("url") == spec["url"]]
    if existing:
        jid = existing[0]["jobId"]
        status, out = http("PATCH", f"{CRON_API}/jobs/{jid}", key, {"job": spec})
        verb = "更新"
    else:
        status, out = http("PUT", f"{CRON_API}/jobs", key, {"job": spec})
        jid, verb = (out or {}).get("jobId"), "建好"
    if status != 200:
        sys.exit(f"{verb}定时任务失败（HTTP {status}）：{CRON_ERRORS.get(status, '')}")
    status, det = http("GET", f"{CRON_API}/jobs/{jid}", key)
    nxt = ((det or {}).get("jobDetails") or {}).get("nextExecution")
    print(f"\n定时器{verb}了（cron-job.org 任务 #{jid}）：每天 UTC 0:17、6:17、12:17、18:17 启动采集，"
          f"也就是多伦多时间 19:17、1:17、7:17、13:17。失败时 cron-job.org 会发邮件给你。")
    if nxt:
        from datetime import datetime, timezone
        print(f"下一次：{datetime.fromtimestamp(nxt, timezone.utc).astimezone():%m/%d %H:%M}（本机时间）")
    print("GitHub 令牌 366 天后过期，到时候重新运行这个命令就行（会更新同一个任务）。")


if __name__ == "__main__":
    main()
