"""カードの強さの目安（アドバンテージ量の数値化）。

単位は「カード1枚分」。例：カードを2枚引く = +2、相手のユニットを1体破壊 = +1。
  メイン評価 = 本体（ユニットの体）+ 本体の効果 + 特殊能力（鬼チャージ・神羅召喚など） − コストの重さ
  ライフ評価 = バースト効果の価値（ライフデッキはコストも色も関係ないので、これだけ）
効果ごとに「条件の厳しさ」で割り引く（オーバードライブ8 なら獲得ライフ8枚以上が必要 → 0.45倍 など）。
すべての項目は (説明, 値) の内訳として残し、画面に表示する。
"""
import re

def clamp(x, lo, hi):
    return max(lo, min(hi, x))

def num(pat, text, default=1):
    m = re.search(pat, text)
    return int(m.group(1)) if m else default

# ---------------------------------------------------------------- 条件・コストの割引
def condition_factor(text, card):
    """能力のテキスト → (倍率, 説明リスト)"""
    f, why = 1.0, []
    m = re.search(r"オーバードライブ(\d+)", text)
    if m and "すべて発動" not in text:
        n = int(m.group(1)); k = clamp(1.15 - n / 11, 0.15, 1)
        f *= k; why.append(f"オーバードライブ{n}（獲得ライフ{n}枚以上）×{k:.2f}")
    m = re.search(r"オーバーカウント(\d+)", text)
    if m:
        n = int(m.group(1)); k = clamp(1.1 - n / 12, 0.3, 1)
        f *= k; why.append(f"オーバーカウント{n} ×{k:.2f}")
    m = re.search(r"鎮魂(\d+)", text)
    if m:
        n = int(m.group(1)); k = clamp(1 - n * 0.2, 0.3, 1)
        f *= k; why.append(f"鎮魂{n} ×{k:.2f}")
    m = re.search(r"アビスゲート(\d+)", text)
    if m:
        n = int(m.group(1)); k = clamp(1.05 - n / 12, 0.2, 1)
        f *= k; why.append(f"アビスゲート{n}（墓地を使う）×{k:.2f}")
    m = re.search(r"ソウルフレア(\d+)", text)
    if m:
        n = int(m.group(1))
        tp = " ".join(card["tp"])
        own = re.search(r"山札の上から\d+枚を(公開し、)?(このカードの)?ソウル|ソウルに好きなように", tp)
        fuse = "〈合体" in tp
        base, lab = (1.0, "（自分でソウルを溜める）") if own else (0.7, "（合体でソウルを溜める）") if fuse else (0.75, "（ソウルが必要）")
        k = clamp(base - (n - 1) * 0.15, 0.35, 1)
        f *= k; why.append(f"ソウルフレア{n}{lab} ×{k:.2f}")
    if "カウンターヴォルテックス" in text:
        f *= 0.35; why.append("カウンター10個を消費 ×0.35")
    else:
        m = re.search(r"カウンターフレア(\d+)", text)
        if m:
            n = int(m.group(1)); k = clamp(1 - n * 0.1, 0.4, 1)
            f *= k; why.append(f"カウンターフレア{n} ×{k:.2f}")
    if re.search(r"セットされているこのカードが破壊された時", text):
        f *= 0.3; why.append("セット中に破壊された時だけ ×0.3")
    if "ライフイーター" in text:
        f *= 0.6; why.append("攻撃がライフにヒットした時だけ ×0.6")
    if re.search(r"戦場にカードが合計10枚以上", text):
        f *= 0.6; why.append("戦場に10枚以上 ×0.6")
    if re.search(r"ターン中すでに、【バースト】が使用", text):
        f *= 0.7; why.append("バーストの後だけ ×0.7")
    return f, why

def cost_penalty(cost_text):
    """▶より前のコスト → (減点, 説明)"""
    p, why = 0.0, []
    m = re.search(r"ブラッディドライブ(\d+)", cost_text)
    if m:
        n = int(m.group(1)); p += 0.25 * n; why.append(f"自分に{n}ダメージ −{0.25 * n:.2f}")
    m = re.search(r"手札(?:から[^▶]*?)?を(\d+)枚捨て", cost_text)
    if m:
        n = int(m.group(1)); p += 0.8 * n; why.append(f"手札を{n}枚捨てる −{0.8 * n:.1f}")
        if re.search(r"手札から〈?[^〈]*〉?を持つカード", cost_text):
            p += 0.5; why.append("特定のカードが手札に必要 −0.5")
    if re.search(r"錬金|自分の\(?装備\)?か\(?設置\)?を1枚選び、破壊", cost_text):
        p += 0.5; why.append("自分の設置/装備を破壊 −0.5")
    if re.search(r"自分の戦場の、?エピックでないユニットを1体選ぶ|自分の戦場のユニットを1体墓地に送る", cost_text):
        p += 0.7; why.append("自分のユニットを失う −0.7")
    return p, why

# ---------------------------------------------------------------- 効果の価値
def removal_value(f, text):
    """1つの除去の価値（相手1人分）"""
    k, flt = f.get("k", ""), f.get("f", [])
    v, note = 1.0, ""
    if k == "設置/装備":
        v, note = 0.45, "設置/装備"
    elif k == "シャドーゾーン":
        v, note = 0.45, "シャドー"
    elif k == "ソウル":
        v, note = 0.25, "ソウル"
    for x in flt:
        m = re.match(r"パワー(\d+)(以下|以上)?", x)
        if m:
            n = int(m.group(1))
            if m.group(2) == "以下":
                v *= clamp(n / 7000, 0.3, 1); note += f"パワー{n}以下"
            elif m.group(2) == "以上":
                v *= 0.5; note += f"パワー{n}以上"
            else:
                v *= 0.3; note += f"パワー{n}だけ"
        m = re.match(r"コスト(\d+)(以下|以上)?", x)
        if m:
            n = int(m.group(1))
            v *= clamp(n / 6, 0.25, 1) if m.group(2) != "以上" else 0.7; note += f"コスト{n}{m.group(2) or ''}"
        if x in ("赤", "黄", "青", "紫"):
            v *= 0.45; note += f"{x}だけ"
        if "一番" in x or "1番" in x:
            v *= 0.75; note += x
    if [x for x in flt if x in ("戦騎", "ドラゴン", "ビースト", "ナイトメア", "マシン", "ヴァルキリア", "エレメンタル", "サメ", "アビス", "カオス", "イデア", "ガイア")]:
        v *= 0.5; note += "種族指定"
    if "【クイックオーラ】を持つ" in text or "【ジゴクバック】を持つ" in text:
        v *= 0.35; note += "能力持ちだけ"
    return v, note

REMOVE = {"destroy": ("破壊", 1.0), "tograve": ("墓地送り", 1.0), "steal": ("奪取", 0.8), "toshadow": ("シャドー送り", 0.9),
          "bounce": ("手札に戻す", 0.55), "battle": ("バトル", 0.55), "powerdown": ("パワー低下", 0.35), "rest": ("レスト", 0.25),
          "soulmill": ("ソウルを墓地へ", 0.25)}

def effect_value(ab, card):
    """1つの能力 → [(説明, 値)]"""
    items = []
    text = ab["text"]
    m = re.search(r"▶(?!から)", text)
    eff = text[m.end():] if m else text
    seen = set()
    for f in ab["fx"]:
        a, o, s = f["a"], f.get("o"), f.get("s")
        key = (a, o, s, tuple(f.get("f", [])))
        if key in seen:
            continue
        seen.add(key)
        if a in REMOVE:
            label, base = REMOVE[a]
            if o in ("自分", "自身"):
                continue
            v, note = removal_value(f, eff)
            v *= base
            if o == "相手" and re.search(r"各対戦相手は|それぞれ自身|手番順に", eff):
                n = num(r"カードを(\d+)枚選び", eff, 1)
                v *= 0.6 * 2 * (1 if s != "すべて" else 1) * (min(n, 3) if s == "複数" else 1)
                note += "各相手が自分で選ぶ×2人"
            elif s == "すべて":
                if "パワー「1000」" in eff:
                    v = 0.6 * base
                elif o in ("全体", "誰でも", "全員"):
                    v *= 1.8; note += "全体（自分も巻き込む）"
                else:
                    v *= 2.2; note += "相手すべて"
            elif s == "複数":
                v *= 1.6
            if a == "powerdown" and s == "すべて":
                v = 1.0
            elif a == "powerdown":
                m = re.search(r"-\s*(\d+)", eff)
                if m and int(m.group(1)) >= 4000:
                    v = 0.75
            items.append((f"{label}{'（' + note + '）' if note else ''}", v))
        elif a == "draw":
            if o == "全員":
                items.append(("全員がカードを引く", 0.3)); continue
            m = re.search(r"手札が(\d+)枚になるまで", eff)
            if m:
                n = int(m.group(1)) - 2
                items.append((f"手札が{m.group(1)}枚になるまで引く", max(0.5, n))); continue
            parts = re.split(r"。|その後、", eff)
            n = sum(int(x) for pt in parts if not re.search(r"対戦相手", pt) for x in re.findall(r"カードを(\d+)枚引く", pt)) or 1
            opp = sum(int(x) for pt in parts if re.search(r"各対戦相手は", pt) for x in re.findall(r"カードを(\d+)枚引く", pt))
            if opp:
                items.append((f"各相手も{opp}枚引く", -0.4 * opp * 2))
            if re.search(r"アクティブにした枚数と同じ数", eff):
                n = 2
            if re.search(r"種族を持つカード1枚につき", eff):
                n = 2
            items.append((f"{n}枚引く", n))
        elif a == "discard":
            m = re.search(r"手札を(\d+)枚捨てる", eff)
            if m and "てもよい" not in eff:
                n = int(m.group(1)); items.append((f"手札を{n}枚捨てる（質は上がる）", -0.75 * n))
        elif a == "tutor":
            if re.search(r"探し、?(公開してから)?(手札|墓地)", eff) or "探し、手札" in eff or "手札に加える" in eff:
                items.append(("山札から探して手札へ", 1.2 if "好きなカード" in eff else 1.0))
            elif "墓地" in eff:
                items.append(("山札から探して墓地へ", 0.3))
        elif a == "recur":
            n = 2 if "すべて" in eff else num(r"(\d+)枚まで", eff, 1)
            items.append((f"墓地から手札へ{n}枚", 0.8 * n))
        elif a == "reanimate":
            n = num(r"(\d+)体まで", eff, 1)
            m = re.search(r"コスト「?(\d+)」?以下", eff)
            q = clamp(int(m.group(1)) / 6, 0.3, 1.2) if m else 0.9
            items.append((f"墓地からユニットを戦場へ{'×' + str(n) if n > 1 else ''}", 1.1 * q * n))
        elif a == "cheat":
            m = re.search(r"コスト「?(\d+)」?以下", eff)
            q = clamp(int(m.group(1)) / 7, 0.4, 1) if m else 0.8
            items.append(("手札からユニットを踏み倒す", 0.8 * q))
        elif a == "decksummon":
            items.append(("山札からユニットを戦場へ", 1.2))
        elif a == "soulsummon":
            items.append(("ソウルからユニットを戦場へ", 0.9))
        elif a == "dmg":
            n = num(r"(\d+)ダメージを与える", eff, 1)
            mult = 2 if re.search(r"それぞれ|各対戦相手", eff) else 1
            items.append((f"相手に{n}ダメージ{'×2人' if mult == 2 else ''}", 0.3 * n * mult))
        elif a == "counter+":
            m = re.search(r"▽トリニティカウンター\s*\+\s*(\d+)", eff) or re.search(r"(\d+)個追加", eff)
            n = int(m.group(1)) if m else 2
            if "倍" in eff: n = 3
            if "「5個」" in eff: n = 3
            items.append((f"▽カウンター+{n}", 0.12 * n))
        elif a == "counter-":
            items.append(("相手の▽カウンターを減らす", 0.3))
        elif a == "color+":
            m = re.search(r"基本カラーを(\d+)枚", eff)
            n = int(m.group(1)) if m else 1
            if "アクティブ" in eff:
                items.append(("カラーをアクティブにする", 0.4))
            else:
                items.append((f"カラー+{n}", 0.5 * n))
        elif a == "soul+":
            items.append(("ソウルを溜める", 0.15 * num(r"(\d+)枚", eff, 2)))
        elif a == "mill":
            items.append(("山札を墓地に送る", 0.1 * num(r"上から(?:カードを)?(\d+)枚", eff, 2)))
        elif a == "untap":
            if o == "自身":
                items.append(("このユニットをアクティブに（もう一度攻撃）", 0.4))
            elif s == "すべて":
                items.append(("自分のユニットをすべてアクティブに", 0.7))
            else:
                items.append(("ユニットをアクティブに", 0.3))
        elif a == "pump":
            v = 0.6 if s == "すべて" else 0.2
            if re.search(r"戦場を離れるまで|パワー\d+・ブレイク\d+のカードとして扱う", eff):
                v = 0.8
            items.append(("パワー/ブレイクを上げる", v))
        elif a == "indestructible":
            items.append(("破壊されても残る", 0.35))
        elif a == "untargetable":
            items.append(("選ばれない", 0.5))
        elif a == "noblock":
            items.append(("ブロックされない", 0.3))
        elif a == "fog":
            items.append(("攻撃・ダメージを止める", 0.5))
        elif a == "extraturn":
            items.append(("追加ターン", 3.0))
        elif a in ("copyetb", "copyburst"):
            if not re.search(r"このカードの(【登場時】|効果|【バースト】)", eff):
                items.append(("他のカードの効果をもう一度使う", 0.8))
        elif a == "costup":
            items.append(("コスト操作", 0.15))
    return items

TIMING_MULT = {"登場時": 1.0, "ショット": 1.0, "使用時": 1.0, "アタック時": 1.3, "起動": 1.3, "誘発": 0.8,
               "破壊時": 0.75, "墓地起動": 1.0, "常時": 1.0, "その他": 0.8, "鬼チャージ": 0.8, "装備補正": 1.0}

def expected_power(cost):
    return min(900 * cost, 11000)

def body_value(card):
    """ユニットの体の価値"""
    items = []
    if "ユニット" not in card["ty"]:
        return items
    p = card["p"] or 0
    brk = int(card["bk"]) if (card["bk"] or "").lstrip("+").isdigit() else 2
    items.append(("ユニットの体", 1.0))
    if card["c"] is not None:
        d = (p - expected_power(card["c"])) / 1000 * 0.25
        if abs(d) >= 0.05:
            items.append((f"パワー{p}（コスト{card['c']}の標準{expected_power(card['c'])}）", d))
    if brk != 2:
        items.append((f"ブレイク{brk}", 0.2 * (brk - 2)))
    for a in card["au"]:
        items.append((f"【{a}】", {"クイックオーラ": 0.35, "スカイオーラ": 0.3, "スティールオーラ": 0.35, "バッドオーラ": 0.3}.get(a, 0.2)))
    t = " ".join(card["tp"])
    if re.search(r"このユニットはブロックできない", t):
        items.append(("ブロックできない", -0.3))
    if re.search(r"このユニットを破壊する", t) and re.search(r"5個以下なら", t):
        items.append(("条件を満たさないと自壊", -0.8))
    return items

def special_value(card):
    """特殊な出し方（神羅召喚・ZERO召喚・軽減召喚・シャドー）"""
    items = []
    ef = " ".join(card["ef"])
    if re.search(r"神羅召喚(\d+)", ef):
        items.append(("神羅召喚（重ねて出せる）", 0.4 if (card["c"] or 0) >= 6 else 0.2))
    if "ZERO召喚" in ef:
        items.append(("ZERO召喚（条件でコスト0）", 0.6))
    if "軽減召喚" in ef:
        items.append(("軽減召喚", 0.5))
    if "ジゴクバック" in ef:
        items.append(("ジゴクバック（墓地に落ちると無料で出る）", 0.4))
    if "怒涛" in " ".join(card["tp"]):
        items.append(("怒涛（コスト4でも出せる）", 0.6))
    if card["ty"].startswith("シャドー"):
        items.append(("シャドー（コスト不要・相手ターンにも使える）", 0.6))
    return items

def cost_burden(card):
    """コストの重さ（同じアドバンテージなら軽いほど良い）"""
    c = card["c"]
    if c is None:
        return []
    if "ユニット" in card["ty"]:
        return []  # ユニットはパワーの基準にコストを入れているので二重に引かない
    return [(f"コスト{c}", -0.07 * (c - 3))] if c != 3 else []

def equip_value(card):
    t = " ".join(card["tp"])
    m = re.search(r"POWER\+(\d+)", t)
    if not m:
        return []
    n = int(m.group(1))
    return [(f"装備：パワー+{n}（付け替え可能）", 0.15 * n / 1000 + 0.2)]

ROUGH = ("常時", "起動", "誘発", "その他", "ショット", "使用時", "登場時", "アタック時")

def rate(card, abil):
    main, life = [], []
    main += equip_value(card)
    main += body_value(card)
    main += special_value(card)
    main += cost_burden(card)
    for ab in abil:
        if ab["t"] in ("神羅召喚", "軽減召喚", "ZERO召喚", "シャドー条件", "ジゴクバック", "その他") and ab["src"] == "特殊":
            continue
        vals = effect_value(ab, card)
        bfac, bwhy, bpen, bpwhy = 1.0, [], 0.0, []
        if ab["src"] == "バースト" and re.search(r"このカードの(【登場時】|効果)を(▶から)?使用", ab["text"]):
            base = [x for a2 in abil if a2["src"] == "本体" and a2["t"] in ("登場時", "ショット", "使用時") for x in effect_value(a2, card)]
            vals = vals + base
            srcs = [a2["text"] for a2 in abil if a2["src"] == "本体" and a2["t"] in ("登場時", "ショット", "使用時")]
            if "▶から" in ab["text"]:  # ▶から使う＝コスト（ソウルフレア・カウンター消費など）を払わない
                srcs = [re.split(r"▶(?!から)", x, 1)[-1] for x in srcs]
            bfac, bwhy = condition_factor(" ".join(srcs), card)
        if ab["src"] == "バースト":
            m = re.search(r"手札を(\d+)枚捨ててもよい。そうしたなら", ab["text"])
            if m and not re.search(r"手札(?:から[^▶]*?)?を\d+枚捨て", ab["cost"]):
                n = int(m.group(1)); bpen = 0.8 * n; bpwhy = [f"手札を{n}枚捨てる −{0.8 * n:.1f}"]
        if not vals:
            t = ab["text"]
            if ab["src"] == "本体":
                if re.search(r"このユニットを破壊する", t):
                    main.append((f"[{ab['t']}] 条件しだいで自分を破壊してしまう", -0.6)); continue
                if "毎ターン、アタックしなければならない" in t:
                    main.append(("毎ターン攻撃しなければならない", -0.3)); continue
                m = re.search(r"調整(\d)", t)
                if m:
                    main.append((f"[{ab['t']}] 調整{m.group(1)}（山札の上を整える）", 0.1 * int(m.group(1)) * (1.3 if ab["t"] == "アタック時" else 1))); continue
                m = re.match(r"^(スカイ|スティール|クイック|バッド)オーラ", t)
                if m:
                    if m.group(1) + "オーラ" not in card["au"]:
                        main.append((f"【{m.group(1)}オーラ】", 0.3))
                    continue
                if re.search(r"コストを支払わずに、装備する|そのユニットを破壊する$|このユニットはブロックできない|^\(コストX|^\(シャドーカードでない|としても扱う。?$", t) and "すべて" not in t:
                    continue
            if ab["src"] == "本体" and ab["t"] in ROUGH and not re.search(r"^\(?(ショット|設置|装備)\)?使用後|^\((装備|設置)\)|^【装備ユニット|装備する、はずす|【EPICルール】", ab["text"]):
                main.append((f"[{ab['t']}] 数えられない効果（要確認）：{ab['text'][:28]}…", 0.4))
            continue
        fac, fwhy = condition_factor(ab["text"], card)
        pen, pwhy = cost_penalty(ab["cost"])
        tm = TIMING_MULT.get(ab["t"], 1.0) if ab["src"] != "バースト" else 1.0
        if ab["t"] == "起動" and not re.search(r"\(?レスト\)?する ▶|コストなし|装備", ab["text"]):
            tm = 1.0
        if re.search(r"【ターン1】", ab["text"]) and ab["t"] in ("起動", "アタック時"):
            tm = min(tm, 1.15)
        fac, fwhy, pen, pwhy = fac * bfac, fwhy + bwhy, pen + bpen, pwhy + bpwhy
        mult = fac * tm
        tag = {"本体": ab["t"], "特殊": ab["t"], "バースト": "バースト"}[ab["src"]]
        out = life if ab["src"] == "バースト" else main
        for lbl, v in vals:
            out.append((f"[{tag}] {lbl}" + (f"（×{mult:.2f}）" if abs(mult - 1) > 0.01 else ""), v * mult))
        for w in fwhy:
            out.append((f"　└ {w}", 0.0))
        if pen:
            out.append((f"[{tag}] コスト：{'・'.join(pwhy)}", -pen))
    # ライフ（バースト）専用の項目
    bt = " ".join(card["bt"])
    if bt:
        if re.search(r"これを戦場に出して", bt):
            body = sum(v for _, v in body_value(card)) or 0.8
            life.append(("[バースト] そのまま戦場に出る（墓地1枚と交換）", body * 0.9))
        if re.search(r"これを手札に加えて", bt):
            life.append(("[バースト] 手札に加わる（墓地1枚と交換）", 0.8))
        if "直ちにメインフェイズ2" in bt:
            life.append(("[バースト] 相手のターンをメインフェイズ2に飛ばす", 0.8))
        if re.search(r"アタックされない", bt):
            life.append(("[バースト] このターンもう攻撃されない", 0.7))
        if re.search(r"【裏切り】|自分は\d+ダメージを受ける", bt):
            life.append(("[バースト] 自分がダメージを受ける（ヴォイド）", -1.5))
    elif "ユニット" in card["ty"] or "スペル" in card["ty"]:
        life.append(("バースト効果なし", 0.0))
    ms, ls = sum(v for _, v in main), sum(v for _, v in life)
    return round(ms, 2), round(ls, 2), [(k, round(v, 2)) for k, v in main], [(k, round(v, 2)) for k, v in life]

GRADES = [("S", 0.92), ("A", 0.72), ("B", 0.42), ("C", 0.15), ("D", 0.0)]

def grade_all(cards, key):
    vals = sorted(c[key] for c in cards)
    n = len(vals)
    def g(v):
        r = sum(1 for x in vals if x < v) / max(1, n - 1)
        for name, th in GRADES:
            if r >= th:
                return name
        return "D"
    return g
