"""CLI:  python3 -m arcmon collect [--region us ...]  |  serve [--port 8765] [--every 6]  |  export --out site
      |  notify (Telegram alerts after a collection)  |  telegram-setup (find your chat id, send a test message)
      |  timer-setup (create the cron-job.org timer that starts the cloud collection every 6 hours)"""
import argparse
import sys

from . import collector, notify, server, setup_timer


def main():
    regions = list(collector.REGIONS)
    ap = argparse.ArgumentParser(prog="arcmon", description="始祖鸟价格监控（多区）")
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("collect", help="采集一次（默认全部区域，Outlet + 主线）")
    c.add_argument("--region", action="append", choices=regions, help="只采某些区域，可重复；默认全部")
    c.add_argument("--market", action="append", choices=collector.MARKETS, help="只采 outlet 或 mainline，可重复")
    c.add_argument("--no-sizes", action="store_true", help="跳过尺码库存（只采价格，更快）")
    c.add_argument("--force-sizes", action="store_true", help="忽略更新间隔，重新抓取所有尺码")
    s = sub.add_parser("serve", help="启动看板（可选：后台定时采集）")
    s.add_argument("--port", type=int, default=8765)
    s.add_argument("--host", default="127.0.0.1")
    s.add_argument("--every", type=float, default=0, help="每隔 N 小时自动采集一次；0 = 不自动采集")
    s.add_argument("--region", action="append", choices=regions, help="定时/手动采集的区域；默认全部")
    e = sub.add_parser("export", help="导出静态看板（GitHub Pages 用）")
    e.add_argument("--out", default="site")
    e.add_argument("--repo", default=None, help="owner/name，用于看板上的「手动采集」链接")
    sub.add_parser("notify", help="发 Telegram 提醒（需要 TELEGRAM_BOT_TOKEN 和 TELEGRAM_CHAT_ID）")
    sub.add_parser("telegram-setup", help="设置 Telegram 提醒：检查 token、找到你的 chat id、发一条测试消息、存 GitHub 密钥")
    sub.add_parser("timer-setup", help="设置 cron-job.org 外部定时器（每 6 小时启动一次云端采集）")
    a = ap.parse_args()
    if a.cmd == "collect":
        _, summary = collector.run_once(a.region, a.market, sizes=not a.no_sizes, force_sizes=a.force_sizes)
        if not summary:
            sys.exit("collection failed: no region/market returned data")
    elif a.cmd == "export":
        server.export_static(a.out, a.repo)
    elif a.cmd == "notify":
        sys.exit(notify.run())
    elif a.cmd == "telegram-setup":
        notify.setup()
    elif a.cmd == "timer-setup":
        setup_timer.main()
    else:
        server.serve(a.host, a.port, a.every, a.region)


if __name__ == "__main__":
    main()
