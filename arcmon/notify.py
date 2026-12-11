"""Telegram alerts for the price monitor.

After each collection `python -m arcmon notify` sends what changed that matters to you. A sale gets a message of its
own, sent first: the official sites' sale messages that just appeared or were taken down (in every region by default)
and price-based sale starts, with the best deals in your regions. The second message covers followed models (price
moves, your size back in stock, gone), new Outlet arrivals, full-price items that just went on sale and price drops,
plus collection health warnings. Bot commands (follow a model, set sizes or a minimum discount)
are read during each collection: the bot has no server of its own, so replies arrive with the next run.

Needs the TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID secrets (README explains how to get them); without them it does
nothing. Rules live in alerts.json; sizes and the minimum discount set from Telegram override the file.
"""
import getpass
import html
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

from . import collector, db, server

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONFIG_PATH = os.path.join(ROOT, "alerts.json")
DEFAULTS = {
    "regions": ["ca"],          # regions whose changes are alerted
    "promo_regions": "all",     # regions whose sales are alerted (a list of region codes, or "all")
    "sizes": [],                # size picks like "top:M", "pant:32", "shoe:9"; empty = any size
    "min_discount": 30,         # new arrivals, markdowns and drops below this discount (%) are left out
    "min_drop": 10,             # price drops smaller than this (%) are left out (followed models: any change)
    "categories": [],           # e.g. ["Shell Jackets", "Insulated Jackets"]; empty = all
    "genders": [],              # ["mens"] or ["womens"]; empty = both
    "notify": {"watched": True, "new_outlet": True, "markdown": True, "drops": True, "sales": True, "anomalies": True},
    "watch": [],                # model ids to follow, on top of those followed from Telegram
    "max_per_section": 8,
    "promo_deals": 5,           # best deals listed with a sale that starts in one of your regions
}
PID_RE = re.compile(r"X\d{9}", re.I)
MAX_WATCH = 40
MAX_LEN = 3800                  # Telegram allows 4096 characters per message
TOP_ORDER = ["XXXS", "XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL", "XXXXL"]
SYM = {"USD": "US$", "CAD": "C$", "GBP": "£", "EUR": "€", "CHF": "CHF ", "AUD": "A$", "JPY": "JP¥", "CNY": "¥"}
SUFFIX = {"SEK": " kr", "NOK": " kr", "DKK": " kr", "PLN": " zł"}
MARKET = {"outlet": "Outlet", "mainline": "正价"}
HELP = ("这是你的始祖鸟价格提醒。每次采集后（大约每 6 小时）有值得看的变化，我会发到这里。\n\n"
        "/watch 商品编号或看板里的商品链接：关注这款，降价、补码、下架都会提醒\n"
        "/unwatch 商品编号：取消关注\n"
        "/list：看你关注的款和现价\n"
        "/sizes M 32 9：只提醒有你尺码的款（32 是裤腰，9 是鞋码）；/sizes clear 清除\n"
        "/discount 40：只提醒折扣不低于 40% 的款\n\n"
        "命令在下一次采集时处理，所以回复会晚一些（最多约 6 小时）。")


# ---------------------------------------------------------------- small helpers
def _num(s):
    return f"{float(s):g}"


def size_pick(key):
    """Canonical size pick "group:value", the same rule as classify() in web/app.js."""
    k = str(key or "").strip()
    u = k.upper()
    if u in TOP_ORDER:
        return "top:" + u
    m = re.fullmatch(r"(\d{1,2})-(S|R|T)", k, re.I)
    if m:
        return "pant:" + m.group(1)
    if re.fullmatch(r"\d{2}", k) and 24 <= int(k) <= 50:
        return "pant:" + k
    if re.fullmatch(r"\d{1,2}(\.5)?", k) and 3 <= float(k) < 20:
        return "shoe:" + _num(k)
    if re.fullmatch(r"one size|na|n/a|os|o/s", k, re.I):
        return "top:One Size"
    return "other:" + k


def parse_size_args(args):
    """/sizes arguments -> picks. "M" top, "32" pants waist, "9" shoe; 腰32 / W32 and 鞋9 are explicit too."""
    picks = []
    for a in args:
        a = a.strip().strip(",，、")
        if not a:
            continue
        m = re.fullmatch(r"(top|pant|shoe|other):(.+)", a, re.I)
        if m:
            picks.append(m.group(1).lower() + ":" + m.group(2))
            continue
        m = re.fullmatch(r"(?:腰|w)(\d{2})", a, re.I)
        if m:
            picks.append("pant:" + m.group(1))
            continue
        m = re.fullmatch(r"(?:鞋|shoe|us)(\d{1,2}(?:\.5)?)", a, re.I)
        if m:
            picks.append("shoe:" + _num(m.group(1)))
            continue
        picks.append(size_pick(a))
    return list(dict.fromkeys(picks))


def pick_label(p):
    g, v = p.split(":", 1)
    return {"pant": "腰 " + v, "shoe": "鞋 " + v}.get(g, "均码" if v == "One Size" else v)


def money(v, cur):
    if v is None:
        return "–"
    big = cur in ("JPY", "SEK", "NOK", "DKK", "CNY") or abs(v) >= 1000
    n = f"{round(v):,}" if big else f"{v:,.2f}".rstrip("0").rstrip(".")
    return n + SUFFIX[cur] if cur in SUFFIX else SYM.get(cur, f"{cur} ") + n


def pct(regular, price):
    return 0 if not regular or price is None or price >= regular else round((1 - price / regular) * 100)


def rname(code):
    return collector.REGIONS.get(code, {}).get("name", code or "")


def dash_link(site, region, market, pid):
    if not site:
        return None
    return f"{site}#v=region&r={region}&s={'outlet' if market == 'outlet' else 'full'}&p={pid}&m={market}"


def name_of(conn, pid, region=None):
    row = conn.execute("SELECT name FROM products WHERE pid = ? ORDER BY region = ? DESC, region = 'ca' DESC LIMIT 1",
                       (pid, region or collector.BASE_REGION)).fetchone()
    return row["name"] if row else pid


def item_line(row, site, note="", region_too=False):
    name = html.escape(row["name"] or row["pid"], quote=False)
    link = dash_link(site, row["region"], row["market"], row["pid"])
    title = f'<a href="{html.escape(link)}">{name}</a>' if link else name
    d, cur = pct(row["regular_price"], row["price_min"]), row["currency"]
    price = f"<b>{money(row['price_min'], cur)}</b>" + (f" <s>{money(row['regular_price'], cur)}</s> −{d}%" if d else "")
    where = MARKET[row["market"]] + (f"，{rname(row['region'])}" if region_too else "")
    return f"• {title}（{where}）{price}{note}"


def matcher(conn, cfg):
    """(picks, fits): a product's in-stock size picks (None = not tracked), and whether it passes your rules
    (category, gender and, if you set sizes, one of your sizes in stock)."""
    mine = set(cfg.get("sizes") or [])
    cats, gens = set(cfg.get("categories") or []), set(cfg.get("genders") or [])
    na = server._na_maps(conn)

    def picks(row):
        _, _, keys, _ = server._size_summary(row["sizes"], row["region"], na.get(row["pid"], {}))
        return None if keys is None else {size_pick(k) for k in keys}

    def fits(row):
        if cats and not cats & set((row["categories"] or "").split(",")):
            return False
        if gens and not gens & set((row["genders"] or "").split(",")):
            return False
        if mine:
            p = picks(row)
            return p is not None and bool(p & mine)
        return True
    return picks, fits


# ---------------------------------------------------------------- settings
def load_config(conn=None, path=CONFIG_PATH):
    cfg = json.loads(json.dumps(DEFAULTS))
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            for k, v in json.load(f).items():
                if k == "notify" and isinstance(v, dict):
                    cfg["notify"].update(v)
                elif k in cfg:   # keys starting with "_" are comments
                    cfg[k] = v
    if conn is not None:      # sizes and minimum discount set from Telegram win over the file
        sizes = db.kv_get(conn, "alert_sizes")
        if sizes is not None:
            cfg["sizes"] = sizes
        md = db.kv_get(conn, "alert_min_discount")
        if md is not None:
            cfg["min_discount"] = md
    return cfg


def sync_config_watch(conn, cfg):
    """Models listed in alerts.json are followed; removing them from the file unfollows them (Telegram ones stay)."""
    want = {p.upper() for p in cfg.get("watch") or [] if PID_RE.fullmatch(str(p))}
    have = {r[0] for r in conn.execute("SELECT pid FROM watch WHERE source = 'config'")}
    for pid in want - have:
        conn.execute("INSERT OR IGNORE INTO watch VALUES (?, ?, 'config')", (pid, collector.now_iso()))
    for pid in have - want:
        conn.execute("DELETE FROM watch WHERE pid = ? AND source = 'config'", (pid,))


# ---------------------------------------------------------------- Telegram
def tg(token, method, **params):
    """Call the Bot API. Errors never include the token (it is part of the URL)."""
    req = urllib.request.Request(f"https://api.telegram.org/bot{token}/{method}", data=json.dumps(params).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=int(params.get("timeout", 0)) + 30) as r:
            out = json.loads(r.read())
    except urllib.error.HTTPError as e:
        try:
            out = json.loads(e.read())
        except Exception:
            raise RuntimeError(f"telegram {method}: HTTP {e.code}") from None
    if not out.get("ok"):
        raise RuntimeError(f"telegram {method}: {out.get('description')}")
    return out["result"]


def resolve(conn, args):
    """Model ids from ids, dashboard links (…&p=X000007082) or official product links (…/shop/<slug>)."""
    pids, missing = [], []
    for a in args:
        found = [m.upper() for m in PID_RE.findall(a)]
        if not found and "/shop/" in a:
            slug = a.split("/shop/", 1)[1].split("?")[0].split("#")[0].strip("/")
            row = conn.execute("SELECT pid FROM products WHERE slug = ? LIMIT 1", (slug,)).fetchone()
            found = [row["pid"]] if row else []
        found = [p for p in found if conn.execute("SELECT 1 FROM products WHERE pid = ? LIMIT 1", (p,)).fetchone()]
        if found:
            pids.extend(found)
        else:
            missing.append(a)
    return list(dict.fromkeys(pids)), missing


def watch_cmd(conn, args):
    pids, missing = resolve(conn, args)
    count = conn.execute("SELECT COUNT(*) FROM watch").fetchone()[0]
    added, full = [], False
    for pid in pids:
        if conn.execute("SELECT 1 FROM watch WHERE pid = ?", (pid,)).fetchone():
            added.append(pid)
            continue
        if count >= MAX_WATCH:
            full = True
            break
        conn.execute("INSERT INTO watch VALUES (?, ?, 'telegram')", (pid, collector.now_iso()))
        count += 1
        added.append(pid)
    lines = []
    if added:
        lines.append("已关注：" + "、".join(html.escape(name_of(conn, p), quote=False) for p in added) + "。降价、补码和下架都会提醒你。")
    if full:
        lines.append(f"最多关注 {MAX_WATCH} 款，先用 /unwatch 取消一些。")
    if missing:
        lines.append("没找到：" + "、".join(html.escape(m) for m in missing) + "。发商品编号（比如 X000007082）或看板里的商品链接。")
    return "\n".join(lines)


def unwatch_cmd(conn, args):
    pids, missing = resolve(conn, args)
    gone = [p for p in pids if conn.execute("DELETE FROM watch WHERE pid = ?", (p,)).rowcount]
    for p in gone:
        conn.execute("DELETE FROM watch_state WHERE pid = ?", (p,))
    lines = ["已取消关注：" + "、".join(html.escape(name_of(conn, p), quote=False) for p in gone) + "。"] if gone else []
    if missing or (pids and not gone):
        lines.append("这些本来就没有关注：" + "、".join(html.escape(x) for x in missing + [p for p in pids if p not in gone]))
    return "\n".join(lines) or "用法：/unwatch 商品编号"


def list_cmd(conn, cfg, site):
    rows = conn.execute("SELECT pid FROM watch ORDER BY added_at").fetchall()
    if not rows:
        return "还没有关注任何款。在看板的商品详情里点「Telegram 提醒」，或发 /watch 商品编号。"
    region = (cfg.get("regions") or [collector.BASE_REGION])[0]
    out = [f"你关注的 {len(rows)} 款（{rname(region)}现价）："]
    for (pid,) in rows:
        prices = []
        for m in collector.MARKETS:
            p = conn.execute("SELECT * FROM products WHERE region = ? AND market = ? AND pid = ? AND active = 1",
                             (region, m, pid)).fetchone()
            if p:
                d = pct(p["regular_price"], p["price_min"])
                prices.append(f"{MARKET[m]} {money(p['price_min'], p['currency'])}" + (f"（−{d}%）" if d else ""))
        name = html.escape(name_of(conn, pid, region), quote=False)
        link = dash_link(site, region, "outlet", pid)
        title = f'<a href="{html.escape(link)}">{name}</a>' if link else name
        out.append(f"• {title}　" + ("，".join(prices) if prices else f"{rname(region)}暂时没有在卖"))
    return "\n".join(out)


def sizes_cmd(conn, args):
    if not args:
        cur = load_config(conn).get("sizes") or []
        return ("现在只提醒有这些尺码的款：" + "、".join(pick_label(p) for p in cur) + "。") if cur else "现在不按尺码过滤。用法：/sizes M 32 9"
    if args[0].lower() in ("clear", "清除", "none"):
        db.kv_set(conn, "alert_sizes", [])
        return "已清除尺码：所有尺码都会提醒。"
    picks = parse_size_args(args)
    db.kv_set(conn, "alert_sizes", picks)
    return "好的，只提醒有这些尺码的款：" + "、".join(pick_label(p) for p in picks) + "。"


def discount_cmd(conn, args):
    try:
        v = int(re.sub(r"[^\d]", "", args[0]))
        assert 0 <= v <= 90
    except Exception:
        return "用法：/discount 40（0 到 90）"
    db.kv_set(conn, "alert_min_discount", v)
    return f"好的，新上架、开始打折和降价，只提醒折扣不低于 {v}% 的款。"


def handle_command(conn, text, cfg, site=None):
    parts = text.split()
    cmd, args = parts[0].split("@")[0].lower(), parts[1:]
    if cmd == "/start":
        if args and args[0].lower().startswith("w_"):   # deep link from the dashboard: t.me/<bot>?start=w_<pid>
            return watch_cmd(conn, [args[0][2:]])
        return HELP
    if cmd == "/help":
        return HELP
    if cmd == "/watch":
        return watch_cmd(conn, args) if args else "用法：/watch 商品编号或看板里的商品链接，比如 /watch X000007082"
    if cmd == "/unwatch":
        return unwatch_cmd(conn, args)
    if cmd == "/list":
        return list_cmd(conn, cfg, site)
    if cmd == "/sizes":
        return sizes_cmd(conn, args)
    if cmd in ("/discount", "/min"):
        return discount_cmd(conn, args) if args else "用法：/discount 40"
    if not cmd.startswith("/") and (PID_RE.search(text) or "/shop/" in text):   # a pasted link or id
        return watch_cmd(conn, parts)
    return "没看懂这条命令，发 /help 看看能做什么。"


def process_commands(conn, call, chat_id, cfg, site=None):
    """Read new bot messages since the last run and answer the owner's commands; other chats are ignored."""
    offset = db.kv_get(conn, "tg_offset", 0)
    try:
        updates = call("getUpdates", offset=offset + 1 if offset else 0, timeout=0, allowed_updates=["message"])
    except Exception as e:
        print(f"Telegram: could not read commands ({e})")
        return 0
    answered = 0
    for u in updates:
        db.kv_set(conn, "tg_offset", u["update_id"])
        msg = u.get("message") or {}
        chat, text = (msg.get("chat") or {}).get("id"), (msg.get("text") or "").strip()
        if chat is None or not text or str(chat) != str(chat_id):
            continue
        reply = handle_command(conn, text, cfg, site)
        if reply:
            send(call, chat, reply)
            answered += 1
    conn.commit()
    return answered


def send(call, chat_id, text):
    try:
        call("sendMessage", chat_id=chat_id, text=text, parse_mode="HTML", disable_web_page_preview=True)
    except Exception as e:   # malformed markup should never cost the alert: retry as plain text
        print(f"Telegram: HTML message rejected ({e}); sending plain text")
        call("sendMessage", chat_id=chat_id, text=re.sub(r"<[^>]+>", "", html.unescape(text)), disable_web_page_preview=True)


# ---------------------------------------------------------------- the digest
def build_digest(conn, cfg, run_ids, site, watched):
    """One message for the given runs, or None when nothing is worth sending. Also records, per followed model, which
    of your sizes were in stock, so the next digest can say when one comes back."""
    regions = [r for r in cfg.get("regions") or [] if r in collector.REGIONS] or [collector.BASE_REGION]
    mine, on = set(cfg.get("sizes") or []), cfg["notify"]
    md, mdrop, maxn = cfg.get("min_discount") or 0, cfg.get("min_drop") or 0, cfg.get("max_per_section") or 8
    rows, multi = {}, len(regions) > 1
    picks, fits = matcher(conn, cfg)

    def prod(region, market, pid):
        k = (region, market, pid)
        if k not in rows:
            rows[k] = conn.execute("SELECT * FROM products WHERE region=? AND market=? AND pid=?", k).fetchone()
        return rows[k]

    def lowest(e):
        m = conn.execute("SELECT MIN(price_min) FROM snapshots WHERE region=? AND market=? AND pid=? AND run_id < ?",
                         (e["region"], e["market"], e["pid"], e["run_id"])).fetchone()[0]
        return m is not None and e["new_price"] is not None and e["new_price"] < m

    def line(row, note=""):
        return item_line(row, site, note, multi)

    def my_sizes(row):
        p = picks(row) or set()
        hit = sorted(p & mine) if mine else []
        return f"　有 {'、'.join(pick_label(x) for x in hit)}" if hit else ""

    ph_runs, ph_reg = ",".join("?" * len(run_ids)), ",".join("?" * len(regions))
    evs = conn.execute(f"SELECT * FROM events WHERE run_id IN ({ph_runs}) AND region IN ({ph_reg}) ORDER BY id",
                       (*run_ids, *regions)).fetchall()
    sec = {"watched": [], "new": [], "markdown": [], "drops": []}
    for e in evs:
        if e["pid"] is None:   # sales have their own message (build_promo_alert)
            continue
        row = prod(e["region"], e["market"], e["pid"])
        if row is None:
            continue
        cur, d = row["currency"], pct(row["regular_price"], row["price_min"])
        if e["pid"] in watched:
            if not on.get("watched"):
                continue
            if e["type"] in ("drop", "markdown"):
                low = "，监控以来最低" if lowest(e) else ""
                sec["watched"].append(line(row, f"　降价：原来 {money(e['old_price'], cur)}{low}"))
            elif e["type"] == "raise":
                sec["watched"].append(line(row, f"　涨价：原来 {money(e['old_price'], cur)}"))
            elif e["type"] in ("new", "back"):
                sec["watched"].append(line(row, "　上架了" + my_sizes(row)))
            elif e["type"] == "gone":
                sec["watched"].append(f"• {html.escape(row['name'] or row['pid'], quote=False)}（{MARKET[row['market']]}）下架或卖完了")
            continue
        if e["type"] in ("new", "back") and e["market"] == "outlet" and on.get("new_outlet") and d >= md and fits(row):
            sec["new"].append((d, line(row, my_sizes(row))))
        elif e["type"] == "markdown" and on.get("markdown") and d >= md and fits(row):
            sec["markdown"].append((d, line(row, my_sizes(row))))
        elif (e["type"] == "drop" and on.get("drops") and d >= md and e["old_price"] and e["new_price"] is not None
              and (e["old_price"] - e["new_price"]) / e["old_price"] * 100 >= mdrop and fits(row)):
            low = "，监控以来最低" if lowest(e) else ""
            sec["drops"].append((d, line(row, f"　原来 {money(e['old_price'], cur)}{low}{my_sizes(row)}")))

    # your sizes coming back for followed models (state is kept even without sizes set, so it's ready when you set them)
    for pid in sorted(watched):
        for region in regions:
            for market in collector.MARKETS:
                row = prod(region, market, pid)
                if row is None or not row["active"]:
                    continue
                now = picks(row)
                if now is None:
                    continue
                st = conn.execute("SELECT picks FROM watch_state WHERE pid=? AND region=? AND market=?",
                                  (pid, region, market)).fetchone()
                if st is not None and mine and on.get("watched"):
                    back = (now & mine) - set(json.loads(st["picks"] or "[]"))
                    if back:
                        sec["watched"].append(line(row, f"　有你的尺码了：{'、'.join(pick_label(x) for x in sorted(back))}"))
                conn.execute("INSERT OR REPLACE INTO watch_state VALUES (?,?,?,?)", (pid, region, market, json.dumps(sorted(now))))

    health = []
    if on.get("anomalies"):
        for a in conn.execute(f"SELECT * FROM anomalies WHERE run_id IN ({ph_runs})", run_ids):
            d, where = json.loads(a["detail"] or "{}"), f"{rname(a['region'])} {MARKET.get(a['market'], '')}".strip()
            if a["kind"] == "drop":
                health.append(f"• {where} 这次只抓到 {d.get('n')} 款（最近一般约 {round(d.get('median') or 0)} 款），"
                              "可能是官网改版或临时故障。这次没有记录下架。")
            elif a["kind"] == "failed":
                health.append(f"• {where} 这次没采集成功：{html.escape(str(d.get('error', '')))[:120]}")
            elif a["kind"] == "sizes":
                health.append(f"• {where} 的尺码库存大多没抓到（{d.get('done')}/{d.get('todo')}），可能被官网限流了。")
            elif a["kind"] == "fx":
                health.append("• 汇率这次没更新，沿用上一次的汇率。")
        for r in conn.execute(f"SELECT * FROM runs WHERE id IN ({ph_runs}) AND status = 'failed'", run_ids):
            health.append(f"• 第 {r['id']} 次采集失败：{html.escape(r['note'] or '没有拿到任何数据')[:160]}")

    blocks = []
    def add(title, items, total=None):
        if not items:
            return
        more = f"\n还有 {total - len(items)} 款，打开看板查看" if total and total > len(items) else ""
        blocks.append(f"<b>{title}</b>\n" + "\n".join(items) + more)
    add("你关注的", sec["watched"][: maxn * 2])
    for key, title in (("new", "Outlet 新上架"), ("markdown", "官网开始打折"), ("drops", "降价")):
        ordered = [x for _, x in sorted(sec[key], key=lambda t: -t[0])]
        add(title + ("（有你的尺码）" if mine and key != "watched" else ""), ordered[:maxn], len(ordered))
    add("采集异常", health)
    if not blocks:
        return None
    head = f"<b>始祖鸟价格提醒</b>　{'、'.join(rname(r) for r in regions)}"
    foot = f'\n\n<a href="{html.escape(site)}">打开看板</a>' if site else ""
    text = head
    for b in blocks:   # whole blocks only: cutting through markup would make Telegram reject the message
        if len(text) + len(b) + len(foot) + 2 > MAX_LEN:
            text += "\n\n内容太多，只列出一部分，完整的看看板。"
            break
        text += "\n\n" + b
    return text + foot


# ---------------------------------------------------------------- the sale alert
def build_promo_alert(conn, cfg, run_ids, site):
    """A message of its own when a sale is spotted, or None. Official sale messages that appeared or were taken down
    (regions showing the same messages share a line), sales seen in the prices (many items dropping at once), and for
    a sale starting in one of your regions its best deals that fit your rules."""
    if not cfg["notify"].get("sales") or not run_ids:
        return None
    pr = cfg.get("promo_regions")
    regions = list(collector.REGIONS) if pr in (None, "all", ["all"]) else [r for r in pr if r in collector.REGIONS]
    home = [r for r in cfg.get("regions") or [] if r in collector.REGIONS] or [collector.BASE_REGION]
    if not regions:
        return None
    ph_runs, ph_reg = ",".join("?" * len(run_ids)), ",".join("?" * len(regions))
    evs = conn.execute(f"SELECT * FROM events WHERE run_id IN ({ph_runs}) AND region IN ({ph_reg}) AND pid IS NULL "
                       "AND type IN ('promo_start', 'promo_end', 'sale_start') ORDER BY id", (*run_ids, *regions)).fetchall()
    if not evs:
        return None
    picks, fits = matcher(conn, cfg)
    mine, ndeals = set(cfg.get("sizes") or []), cfg.get("promo_deals", 5) or 0

    def esc(t):
        return html.escape(t or "", quote=False)

    def where(rs, market):
        rs = sorted(set(rs), key=list(collector.REGIONS).index)
        return f"{'、'.join(rname(r) for r in rs)} {'Outlet' if market == 'outlet' else '官网正价区'}"

    def deals(rs, market):
        r = next((x for x in home if x in rs), None)
        if r is None or not ndeals:
            return []
        rows = conn.execute("SELECT * FROM products WHERE region=? AND market=? AND active=1 AND regular_price > 0 "
                            "AND price_min < regular_price ORDER BY (1.0 * price_min / regular_price), price_min",
                            (r, market)).fetchall()
        out = []
        for row in rows:
            if fits(row):
                hit = sorted((picks(row) or set()) & mine) if mine else []
                out.append("　" + item_line(row, site, f"　有 {'、'.join(pick_label(x) for x in hit)}" if hit else ""))
                if len(out) >= ndeals:
                    break
        if not out:
            return []
        label = f"{rname(r)}折扣最大的" + ("（有你的尺码）" if mine else "")
        return [f"　{label}："] + out

    # official messages: per region and channel, the texts that appeared / went away
    msgs = {}   # (type, region, market) -> [detail]
    sales = []  # price-based sale starts
    for e in evs:
        if e["type"] == "sale_start":
            sales.append(e)
        else:
            msgs.setdefault((e["type"], e["region"], e["market"]), []).append(json.loads(e["detail"] or "{}"))
    groups = {}  # (type, market, texts) -> {"regions": [...], "url": ..., "since": ...}
    for (typ, region, market), ds in msgs.items():
        texts = tuple(d.get("text", "") for d in ds)
        g = groups.setdefault((typ, market, texts), {"regions": [], "url": None, "since": None})
        g["regions"].append(region)
        if region in home or not g["url"]:
            g["url"] = next((d.get("url") for d in ds if d.get("url")), g["url"])
        g["since"] = g["since"] or next((d.get("since") for d in ds if d.get("since")), None)
        g["before"] = g.get("before") or any(not d.get("since") for d in ds)   # up since before monitoring began

    def official(typ):
        out = []
        for (t, market, texts), g in groups.items():
            if t != typ:
                continue
            main = f"「{esc(texts[0])}」" + (f"（另有 {len(texts) - 1} 条相关文案：{'；'.join(esc(x) for x in texts[1:3])}）"
                                              if len(texts) > 1 else "")
            link = f'　<a href="{html.escape(g["url"])}">去官网看</a>' if g["url"] and typ == "promo_start" else ""
            since = "" if typ != "promo_end" else "（开始监控前就有了）" if g["before"] or not g["since"] \
                else f"（{g['since'][5:10].replace('-', '/')} 起）"
            out.append(f"• {where(g['regions'], market)}：{main}{since}{link}")
            if typ == "promo_start":
                out += deals(g["regions"], market)
        return out

    started, ended = official("promo_start"), official("promo_end")
    priced = []
    covered = {(r, m) for (t, m, _), g in groups.items() if t == "promo_start" for r in g["regions"]}
    for e in sales:
        d = json.loads(e["detail"] or "{}")
        priced.append(f"• {where([e['region']], e['market'])}：{d.get('n')}/{d.get('of')} 款同时降价，"
                      f"平均折扣 {round(e['old_price'] or 0)}% → {round(e['new_price'] or 0)}%")
        if (e["region"], e["market"]) not in covered:
            priced += deals([e["region"]], e["market"])
    blocks = [f"<b>{title}</b>\n" + "\n".join(items) for title, items in
              (("官网新活动", started), ("价格监测到的促销", priced), ("活动结束", ended)) if items]
    if not blocks:
        return None
    head = "<b>始祖鸟活动提醒</b>"
    foot = f'\n\n<a href="{html.escape(site)}">打开看板</a>' if site else ""
    text = head
    for b in blocks:
        lines = b.split("\n")
        while len(text) + len("\n".join(lines)) + len(foot) + 40 > MAX_LEN and len(lines) > 2:
            lines.pop()   # trim deals from the end rather than drop the block
        text += "\n\n" + "\n".join(lines)
    return text + foot


# ---------------------------------------------------------------- entry points
def run(conn=None, token=None, chat_id=None, site=None, call=None, config_path=CONFIG_PATH):
    token = (token or os.environ.get("TELEGRAM_BOT_TOKEN") or "").strip()
    chat_id = (chat_id or os.environ.get("TELEGRAM_CHAT_ID") or "").strip()
    site = site if site is not None else (os.environ.get("SITE_URL") or "").strip()
    if call is None and not (token and chat_id):
        print("Telegram alerts are off: add the TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID secrets to turn them on.")
        return 0
    conn = conn or db.connect()
    call = call or (lambda method, **params: tg(token, method, **params))
    cfg = load_config(conn, config_path)
    sync_config_watch(conn, cfg)
    try:
        db.kv_set(conn, "tg_bot", call("getMe").get("username"))   # the dashboard links to the bot with this
    except Exception as e:
        print(f"Telegram alerts skipped: the bot token was rejected or Telegram is unreachable ({e})")
        conn.commit()
        return 0
    process_commands(conn, call, chat_id, cfg, site)
    cfg = load_config(conn, config_path)   # commands may have changed sizes or the minimum discount
    watched = {r[0] for r in conn.execute("SELECT pid FROM watch")}
    last = db.kv_get(conn, "tg_last_run", 0)
    latest = conn.execute("SELECT MAX(id) FROM runs").fetchone()[0]
    run_ids = ([latest] if latest else []) if not last else \
        [r[0] for r in conn.execute("SELECT id FROM runs WHERE id > ? ORDER BY id DESC LIMIT 4", (last,))]
    if run_ids:
        promo = build_promo_alert(conn, cfg, run_ids, site)
        if promo:
            send(call, chat_id, promo)
            print(f"Telegram: sent the sale alert for run(s) {sorted(run_ids)}")
        text = build_digest(conn, cfg, run_ids, site, watched)
        if text:
            send(call, chat_id, text)
            print(f"Telegram: sent alerts for run(s) {sorted(run_ids)}")
        else:
            print("Telegram: nothing worth a message this time")
        db.kv_set(conn, "tg_last_run", max(run_ids))
    conn.commit()
    return 0


def _repo():
    try:
        url = subprocess.run(["git", "config", "--get", "remote.origin.url"], capture_output=True, text=True, cwd=ROOT).stdout
        m = re.search(r"github\.com[:/]([^/]+/[^/.]+)", url)
        return m.group(1) if m else "<owner>/<repo>"
    except Exception:
        return "<owner>/<repo>"


def read_secret(what, pattern=None):
    """A token from the clipboard: copy it, press Enter. Nothing is typed or pasted into the terminal, so nothing can be
    echoed or left behind in its scrollback, and the clipboard is cleared afterwards. Without pbpaste (not a Mac) it falls
    back to a hidden prompt."""
    for _ in range(5):
        if shutil.which("pbpaste"):
            input(f"复制{what}，然后回到这里按回车（直接从剪贴板读取，不要粘贴到这里）：")
            value = subprocess.run(["pbpaste"], capture_output=True, text=True).stdout.strip()
        else:
            value = getpass.getpass(f"粘贴{what}（输入时不会显示）：").strip()
        if value and (pattern is None or re.fullmatch(pattern, value)):
            if shutil.which("pbcopy"):
                subprocess.run(["pbcopy"], input="", text=True)
            print("  已读取，剪贴板已清空。")
            return value
        print("  剪贴板里不是" + what + "，请重新复制后再按回车。")
    sys.exit("读取失败次数太多，退出。")


def ask_yes(question):
    """Yes/no that ignores stray keys (e.g. paste control codes): asks again until the answer is clear."""
    while True:
        ans = re.sub(r"\x1b\[[0-9;~]*[A-Za-z~]?|[^\w]", "", input(question)).lower()
        if ans in ("", "y", "yes", "是", "好"):
            return True
        if ans in ("n", "no", "否", "不"):
            return False
        print("  请输入 y 或 n。")


def setup():
    """Interactive helper: checks a bot token, finds your chat id when you message the bot, sends a test message."""
    print("Telegram 提醒设置\n")
    token = read_secret(" BotFather 给你的 bot token", r"\d+:[A-Za-z0-9_-]{30,}")
    call = lambda method, **p: tg(token, method, **p)
    try:
        me = call("getMe")
    except Exception as e:
        sys.exit(f"token 不对，或者连不上 Telegram（{e}）。")
    print(f"\n机器人：@{me['username']}\n现在在 Telegram 里打开 https://t.me/{me['username']} ，点「开始」或随便发一句话……")
    chat, offset, deadline = None, 0, time.time() + 180
    while chat is None and time.time() < deadline:
        for u in call("getUpdates", offset=offset, timeout=20, allowed_updates=["message"]):
            offset = u["update_id"] + 1
            chat = ((u.get("message") or {}).get("chat") or {}).get("id", chat)
    if chat is None:
        sys.exit("3 分钟内没收到消息。重新运行一次，记得在 Telegram 里给机器人发消息。")
    call("getUpdates", offset=offset, timeout=0)   # mark them read, so the first alert run starts clean
    call("sendMessage", chat_id=chat, text="设置成功。以后每次采集后，有值得看的变化会发到这里。发 /help 看看能做什么。")
    repo = _repo()
    print(f"\n收到了，测试消息已经发到 Telegram。你的 chat id：{chat}\n")
    if ask_yes(f"现在把 token 和 chat id 存成 {repo} 的 GitHub 密钥吗？[Y/n] "):
        ok = True
        for name, value in (("TELEGRAM_BOT_TOKEN", token), ("TELEGRAM_CHAT_ID", str(chat))):
            # the value goes in on stdin, so it never shows up in the process list or the terminal
            r = subprocess.run(["gh", "secret", "set", name, "-R", repo], input=value, text=True, capture_output=True)
            ok = ok and r.returncode == 0
            print(f"  {name}：{'已保存' if r.returncode == 0 else '没存上（' + (r.stderr.strip()[:200] or '未知错误') + '）'}")
        if ok:
            print("\n设置完成。下一次云端采集后，有值得看的变化就会发到 Telegram。")
            return
    print("自己保存的话，在终端里运行（按提示粘贴 token）：")
    print(f"  gh secret set TELEGRAM_BOT_TOKEN -R {repo}")
    print(f"  gh secret set TELEGRAM_CHAT_ID -R {repo} --body {chat}")


if __name__ == "__main__":
    sys.exit(run())
