#!/usr/bin/env python3
"""バトルデータベース チャンピオンズ（https://champs.pokedb.tokyo/）から最新シーズンの
使用率・種族値・技・特性・性格・持ち物・能力ポイントを取り込み、pokechamp/data/pokedb.json に書き出す。

使い方:  python3 pokechamp/tools/update_data.py [--top 60] [--season N]
標準ライブラリだけで動く。サイトに負担をかけないよう 1 リクエストごとに待つ。
「倒したポケモン・倒されたポケモン」は使用数に引っ張られるので取り込まない。
"""
import argparse, html, json, os, re, sys, time, urllib.request
from datetime import datetime, timezone, timedelta

BASE = 'https://champs.pokedb.tokyo'
UA = 'Mozilla/5.0 (compatible; pokechamp-lab-updater/1.0)'
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'data', 'pokedb.json')
JST = timezone(timedelta(hours=9))


def get(url, tries=4):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept-Language': 'ja'})
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read().decode('utf-8')
        except Exception as e:  # noqa: BLE001
            if i == tries - 1:
                raise
            time.sleep(2 * (i + 1))


def xdata(s):
    """x-data="name({...})" の JSON を取り出す"""
    out = []
    for m in re.finditer(r'x-data="([^"]*)"', s):
        v = html.unescape(m.group(1))
        mm = re.match(r'\s*(?:window\.)?([A-Za-z_]+)\((.*)\)\s*$', v, re.S)
        if not mm:
            continue
        try:
            out.append((mm.group(1), json.loads(mm.group(2))))
        except ValueError:
            pass
    return out


def text(s):
    return re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', ' ', s))).strip()


STAT_KEYS = [('hp', 'h'), ('attack', 'a'), ('defense', 'b'), ('sp_attack', 'c'), ('sp_defense', 'd'), ('speed', 's')]
NAT_LETTER = {'A': 'a', 'B': 'b', 'C': 'c', 'D': 'd', 'S': 's'}


def parse_list(rule, season=None):
    url = f'{BASE}/pokemon/list?rule={rule}' + (f'&season={season}' if season else '')
    s = get(url)
    items = re.findall(r'<a href="/pokemon/show/([0-9]{4}-[0-9]{2})\?season=(\d+)&(?:amp;)?rule=\d+" class="list-pokemon[^"]*">\s*'
                       r'<div class="pokemon-rank[^"]*">\s*([0-9]+|-)\s*</div>.*?<div class="pokemon-name">(.*?)</div>', s, re.S)
    ranking = [{'rank': int(r), 'key': k, 'name': text(n)} for k, sn, r, n in items if r != '-']
    season_no = int(items[0][1]) if items else season
    m = re.search(r'シーズンM-%d\s*\((M-[A-Z])\)\s*([0-9/]+)\s*-\s*([0-9/]+)' % season_no, text(s)) if season_no else None
    upd = re.search(r'更新日\s*([0-9/]+ [0-9:]+)', text(s))
    reg = re.search(r'レギュレーションM-[A-Z]\s*(.*?)\s*シングルバトル', text(s))
    info = {'season': season_no, 'label': f'M-{season_no}' if season_no else '', 'regulation': m.group(1) if m else '',
            'from': m.group(2) if m else '', 'to': m.group(3) if m else '', 'updated': upd.group(1) if upd else '',
            'regulation_note': reg.group(1) if reg else ''}
    return info, ranking


def parse_spreads(s):
    i = s.find("statViewMode === 'aggregated'\">")
    if i < 0:
        return []
    j = s.find("statViewMode === 'raw'\"", i)
    block = s[i:j if j > 0 else i + 200000]
    out = []
    # 先頭に順位が付いている項目だけが「合算」の行
    for m in re.finditer(r'<span class="usage-rank[^"]*">\s*(\d+)\s*</span>\s*<div class="usage-list-item__inner">(.*?)(?=<span class="usage-rank|\Z)', block, re.S):
        body = m.group(2)
        name = re.search(r'usage-name--stats">(.*?)</span>', body, re.S)
        rate = re.search(r'usage-rate[^"]*">\s*([0-9.]+)%', body)
        spread = re.search(r'<div class="pokemon-stat-spread">(.*?)</div>', body, re.S)
        sp = {}
        if spread:
            for lab, val in re.findall(r'__label">\s*([A-Z+])\s*</span>\s*<span class="pokemon-stat-spread__value[^"]*">\s*([^<]+?)\s*</span>', spread.group(1)):
                mnum = re.match(r'(\d+)', val.strip())  # 「31+」のような表記もある
                if lab in 'HABCDS' and mnum:
                    sp[lab.lower()] = min(32, int(mnum.group(1)))
        if name and rate:
            out.append({'label': text(name.group(1)), 'rate': float(rate.group(1)), 'sp': sp})
    return out


def parse_show(key, rule, season):
    s = get(f'{BASE}/pokemon/show/{key}?season={season}&rule={rule}')
    xs = xdata(s)
    basis = next((d for n, d in xs if n == 'pokemonShowBasis'), None)
    forms = []
    if basis:
        for fk, f in basis['forms'].items():
            forms.append({'key': fk, 'name': f['display_name'], 'form': f.get('form_name', ''),
                          'types': [t['name'] for t in f['types']],
                          'base': [f['stats'][k]['base'] for k, _ in STAT_KEYS],
                          'abilities': [a['name'] for a in f['abilities']]})
    moves = []
    for raw in re.findall(r'data-move-detail="([^"]*)"', s):
        d = json.loads(html.unescape(raw))
        moves.append({'name': d['name'], 'rate': d['rate'], 'type': d['type']['name'], 'cat': d.get('category_label', ''),
                      'power': d.get('power', ''), 'range': d.get('range', ''), 'tags': d.get('tags', [])})
    pies = [d for n, d in xs if n == 'usagePieChart']
    abilities, natures, items = [], [], []
    for p in pies:
        if not p:
            continue
        if 'ability_key' in p[0]:
            abilities = [{'name': x['name'], 'rate': x['rate']} for x in p]
        elif 'personality_key' in p[0]:
            for x in p:
                dec = text(x.get('decoration', ''))
                up = re.search(r'([ABCDS])↑', dec)
                dn = re.search(r'([ABCDS])↓', dec)
                natures.append({'name': x['name'], 'rate': x['rate'], 'up': NAT_LETTER[up.group(1)] if up else None,
                                'down': NAT_LETTER[dn.group(1)] if dn else None})
        elif 'item_key' in p[0]:
            items = [{'name': x['name'], 'rate': x['rate']} for x in p]
    return {'forms': forms, 'active': basis.get('activeKey') if basis else key, 'moves': moves, 'abilities': abilities,
            'natures': natures, 'items': items, 'spreads': parse_spreads(s)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--top', type=int, default=60)
    ap.add_argument('--season', type=int)
    ap.add_argument('--sleep', type=float, default=0.8)
    a = ap.parse_args()
    data = {'source': BASE, 'fetched_at': datetime.now(JST).strftime('%Y-%m-%d %H:%M'), 'rules': {}, 'pokemon': {}, 'moves': {}}
    season = a.season
    for rule, rname in [(0, 'single'), (1, 'double')]:
        info, ranking = parse_list(rule, season)
        season = season or info['season']
        data['season'] = info
        data['rules'][rname] = {'ranking': ranking[:a.top]}
        print(f'{rname}: シーズン{info["label"]} 更新{info["updated"]} {len(ranking)}体', file=sys.stderr)
        time.sleep(a.sleep)
        for r in ranking[:a.top]:
            k = r['key']
            try:
                d = parse_show(k, rule, season)
            except Exception as e:  # noqa: BLE001
                print(f'  ! {r["name"]} ({k}) を取れませんでした: {e}', file=sys.stderr)
                continue
            p = data['pokemon'].setdefault(k, {'key': k, 'name': r['name'], 'forms': d['forms'], 'active': d['active'], 'usage': {}})
            p['usage'][rname] = {k2: d[k2] for k2 in ('moves', 'abilities', 'natures', 'items', 'spreads')}
            for mv in d['moves']:
                data['moves'][mv['name']] = {x: mv[x] for x in ('type', 'cat', 'power', 'range', 'tags')}
            print(f'  {r["rank"]:>3} {r["name"]}', file=sys.stderr)
            time.sleep(a.sleep)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, separators=(',', ':'))
    print(f'書き出し: {os.path.normpath(OUT)} ({os.path.getsize(OUT)//1024} KB)', file=sys.stderr)


if __name__ == '__main__':
    main()
