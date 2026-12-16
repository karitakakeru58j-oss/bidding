#!/usr/bin/env python3
"""公式カード検索ページ (https://trinitydraft.com/cards/) に埋め込まれている
window.__CARDS を取り出して data/cards_raw.json に保存する。

使い方:  python3 trinity/tools/fetch_cards.py
"""
import json, re, sys, urllib.request, pathlib

URL = "https://trinitydraft.com/cards/"
OUT = pathlib.Path(__file__).resolve().parent.parent / "data" / "cards_raw.json"

def main():
    req = urllib.request.Request(URL, headers={"User-Agent": "Mozilla/5.0 (deck-helper)"})
    html = urllib.request.urlopen(req, timeout=30).read().decode("utf-8")
    m = re.search(r"window\.__CARDS\s*=\s*(\[.*?\]);", html, re.S)
    if not m:
        sys.exit("window.__CARDS が見つかりません（公式ページの構造が変わった可能性）")
    cards = json.loads(m.group(1))
    OUT.write_text("[\n" + ",\n".join(json.dumps(c, ensure_ascii=False) for c in cards) + "\n]\n", encoding="utf-8")
    print(f"{len(cards)} cards -> {OUT}")

if __name__ == "__main__":
    main()
