#!/usr/bin/env python3
"""cards_raw.json の効果テキストを構造化して web/cards.js を作る。

効果テキストを
  能力（【登場時】【アタック時】… / 特殊能力 / バースト）
    └ コスト部分（〈ソウルフレア1〉-… など ▶ より前）
    └ 効果の文（。■「その後、」などで区切る）
に分け、文ごとに
  動作（破壊・手札に戻す・ドロー…）× 対象の持ち主（相手・自分・誰でも・全員）× 範囲（1体・すべて）
を判定する。さらにカードごとに、シナジー計算用の
  provides（このカードが供給するもの）/ wants（このカードが欲しがるもの）
を付ける。

使い方:  python3 trinity/tools/build.py        （web/cards.js を出力）
         python3 trinity/tools/build.py --dump  （判定結果を人が読める形で表示）
"""
import json, re, sys, pathlib, collections
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import rate as R

ROOT = pathlib.Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "cards_raw.json"
OVR = ROOT / "data" / "overrides.json"
OUT = ROOT / "web" / "cards.js"

SPECIES = ["戦騎", "ドラゴン", "ビースト", "ナイトメア", "マシン", "ヴァルキリア", "エレメンタル",
           "サメ", "アビス", "カオス", "イデア", "ガイア", "ヴォイド"]
COLORS = ["赤", "黄", "青", "紫"]

# ---------------------------------------------------------------- 正規化
def norm(t: str) -> str:
    t = t.replace("［", "[").replace("］", "]").replace("（", "(").replace("）", ")")
    t = t.replace("−", "-").replace("－", "-").replace("ー", "ー")
    t = t.replace("【BURST】", "【バースト】")
    # トリニティカウンターの表記ゆれ
    t = re.sub(r"[▽]?[〈【]?▽?トリニティカウンター[〉】]?", "▽トリニティカウンター", t)
    t = re.sub(r"▽+", "▽", t)
    # 種族・サブタイプを（ ）にそろえる
    for w in SPECIES + ["設置", "装備", "ショット", "シャドー"]:
        t = re.sub(r"[《〈【]" + w + r"[》〉】]", "(" + w + ")", t)
    t = t.replace("〈任意〉", "【任意】").replace("[任意]", "【任意】")
    t = re.sub(r"[〈\[]ターン(\d)[〉\]]", r"【ターン\1】", t)
    t = re.sub(r"[〈【]((?:ソウルフレア|ブラッディドライブ|アビスゲート|カウンターフレア|オーバーカウント|オーバードライブ|鎮魂|神羅召喚|カラーシフト)\d*)[〉】]", r"〈\1〉", t)
    t = re.sub(r"[〈【](カウンターヴォルテックス|ライフイーター|合体!?|錬金)[〉】]", r"〈\1〉", t)
    t = re.sub(r"\[(有利|不利)\]", r"【\1】", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t

TIMINGS = ["登場時", "アタック時", "破壊時", "起動", "墓地起動", "常時", "誘発"]

def split_abilities(card):
    """カード → 能力のリスト [{src, timing, text}]"""
    out = []
    for raw in card["tp"]:
        t = norm(raw)
        if not t or t.startswith("【EPICルール】"):
            continue
        if re.match(r"^【(ショット|装備|設置)】.*(使用後|コストを支払い戦場に出す|コストを支払い)", t) and "▶" not in t:
            continue  # サブタイプの定型説明
        if t.startswith("【装備ユニットは以下の修正を受ける】"):
            out.append({"src": "本体", "timing": "装備補正", "text": t})
            continue
        if re.match(r"^【(クイック|スカイ|バッド|スティール)オーラ】\(", t):
            continue
        # 1つの文字列に複数の能力が入っていることがある（【登場時】… 【起動】…）
        parts = re.split(r"\s+(?=【(?:登場時|アタック時|破壊時|起動|墓地起動|常時|誘発)】)", t)
        for p in parts:
            p = p.strip()
            if not p:
                continue
            m = re.match(r"^【(登場時|アタック時|破壊時|起動|墓地起動|常時|誘発)】\s*(.*)$", p)
            if m:
                out.append({"src": "本体", "timing": m.group(1), "text": m.group(2)})
            elif card["ty"] in ("スペル", "シャドースペル") and card["sty"] in ("ショット", ""):
                out.append({"src": "本体", "timing": "ショット" if card["sty"] == "ショット" else "使用時", "text": p})
            elif card["ty"].startswith("シャドー") and card["sty"] == "":
                out.append({"src": "本体", "timing": "使用時", "text": p})
            else:
                out.append({"src": "本体", "timing": "その他", "text": p})
    for raw in card["ef"]:
        t = norm(raw)
        m = re.match(r"^[【〈]([^】〉]+)[】〉]\s*(.*)$", t)
        if m:
            name = re.sub(r"\d+$", "", m.group(1))
            out.append({"src": "特殊", "timing": name, "text": t})
        elif t.startswith("(シャドー)"):
            out.append({"src": "特殊", "timing": "シャドー条件", "text": t})
        else:
            out.append({"src": "特殊", "timing": "その他", "text": t})
    for raw in card["bt"]:
        out.append({"src": "バースト", "timing": "バースト", "text": norm(raw)})
    return out

# ---------------------------------------------------------------- 文の解析
def split_cost(text):
    """'〈ソウルフレア1〉-このカードのソウルを1枚墓地に送る ▶効果' → (cost, effect)"""
    m = re.search(r"▶(?!から)", text)
    if m:
        i = m.start()
        return text[:i].strip(), text[i + 1:].strip()
    return "", text

def clauses(text):
    # 括弧内の注釈は判定に使わない（「(これは破壊ではない)」など）が、別に残す
    keep = set(SPECIES + ["設置", "装備", "ショット", "シャドー", "レスト"])
    text = re.sub(r"\(([^()]*)\)", lambda m: m.group(0) if m.group(1) in keep else "", text)
    text = re.sub(r"\[[^\[\]]*\]|\{[^{}]*\}", "X", text)  # [計算される値] {…} は判定に使わない
    parts = re.split(r"。|■|その後、|そうしたなら、?|それ以外の場合は", text)
    return [p.strip(" 、") for p in parts if p.strip(" 、")]

OPP = r"(対戦相手|相手の|相手ユニット|各対戦相手|ダメージを受けたプレイヤー)"
SELF = r"(自分の|自分は|これ以外の自分|このユニット|このカード|装備中のユニット|自分のユニット)"

def owner_of(obj):
    if re.search(r"すべてのプレイヤー|各プレイヤー", obj):
        return "全員"
    if re.search(r"選ばれていない|選ばれたカードを除いた|(この|これ)(カード|ユニット)以外の(、|戦場)", obj):
        return "全体"
    if re.search(OPP, obj):
        return "相手"
    if re.search(r"^(この|これを)", obj) or re.search(r"(このユニット|このカード)を?$", obj):
        return "自身"
    if re.search(SELF, obj):
        return "自分"
    return "誰でも"

def scope_of(obj):
    if re.search(r"すべて|全て|それぞれ", obj):
        return "すべて"
    m = re.search(r"(\d+)(体|枚)まで", obj)
    if m and int(m.group(1)) > 1:
        return "複数"
    m = re.search(r"(\d+)(体|枚)", obj)
    if m and int(m.group(1)) > 1:
        return "複数"
    return "1つ"

def target_kind(obj):
    for k, pat in [("シャドーゾーン", r"シャドーゾーン"), ("設置/装備", r"\((設置|装備)\)|【(装備|設置)】"),
                   ("ユニット", r"ユニット|\((" + "|".join(SPECIES) + r")\)"), ("ソウル", r"ソウル"), ("カード", r"カード")]:
        if re.search(pat, obj):
            return k
    return ""

def filters_of(obj):
    f = []
    for m in re.finditer(r"(パワー|コスト|ブレイク)\s*[「\"]?(\d+)[」\"]?\s*(以下|以上)?", obj):
        f.append(m.group(1) + m.group(2) + (m.group(3) or ""))
    if re.search(r"(パワー|ブレイク|コスト)が(一番|1番)(高い|低い)", obj):
        f.append(re.search(r"(パワー|ブレイク|コスト)が(一番|1番)(高い|低い)", obj).group(0))
    for c in COLORS:
        if re.search(c + r"の(カード|ユニット)", obj):
            f.append(c)
    for s in SPECIES:
        if "(" + s + ")ではない" in obj:
            f.append(s + "以外")
        elif "(" + s + ")" in obj:
            f.append(s)
    return f

# 動作の定義：(id, 表示名, 正規表現, 目的語を取るか)
ACTIONS = [
    ("destroy", "破壊", r"破壊する|破壊し(?!て)|を破壊$", True),
    ("bounce", "手札に戻す(戦場から)", r"(持ち主の)?手札に戻す|手札に戻し(?!た)", True),
    ("tograve", "墓地に送る(戦場から)", r"墓地に送る|墓地へ送る|墓地に送り", True),
    ("rest", "レストさせる", r"\(?レスト\)?\s*(レスト)?(する|させる)|レストさせ", True),
    ("powerdown", "パワーを下げる", r"パワー(を|が)?\s*-\s*\d+|パワー「1000」として扱う", True),
    ("steal", "コントロールを得る", r"コントロールを得る", True),
    ("toshadow", "シャドーゾーンに裏向きで置く", r"裏向きにして(持ち主の)?(シャドーゾーン)?に?置く|裏向きにして置く", True),
    ("battle", "バトルさせる", r"バトルさせ", True),
    ("noblock", "ブロックされない", r"ブロックされない", False),
    ("draw", "カードを引く", r"カードを\d+枚引く|カードを引く|まで(カードを)?引く|枚数のカードを引く|カードを1枚引く", False),
    ("tutor", "山札から探す(サーチ)", r"山札から.*探し", False),
    ("recur", "墓地から手札に戻す", r"墓地から.*手札に(戻す|加える)|墓地にある.*手札に戻す|墓地の.*手札に戻す", False),
    ("reanimate", "墓地から戦場に出す", r"墓地から.*戦場に出す|選ばれなかったユニットを戦場に出す|墓地.*から選び、戦場に出す|墓地から選び、戦場に出す", False),
    ("cheat", "手札から戦場に出す", r"手札から.*戦場に出す|手札から.*1体、戦場に出す", False),
    ("decksummon", "山札から戦場に出す", r"山札.*戦場に出す|それが\(ドラゴン\)なら戦場に出す", False),
    ("soulsummon", "ソウルから戦場に出す", r"ソウルから.*戦場に出す", False),
    ("dmg", "プレイヤー/ウォールにダメージ", r"ダメージを与える", False),
    ("counter+", "▽カウンターを増やす", r"▽トリニティカウンター\s*\+\d|▽トリニティカウンターを追加|▽トリニティカウンターを\d+個追加|カウンターを追加|個数を倍|「5個」にする", False),
    ("counter-", "相手の▽カウンターを減らす", r"(各対戦相手|プレイヤー)の?リザーブから.*取り除く", False),
    ("color+", "カラーを増やす", r"基本カラーを?\d?枚?(加える|追加)|基本カラーカードをアクティブ|カラーゾーンのカードを\d+枚まで選び、アクティブ", False),
    ("soul+", "ソウルに入れる", r"ソウルに入れ|ソウルに好きなように入れる", False),
    ("mill", "山札から墓地に送る", r"山札の上から(カードを)?\d+枚を?墓地", False),
    ("discard", "手札を捨てる", r"手札を(\d+枚|すべて)捨て", False),
    ("untap", "アクティブにする", r"アクティブにする", True),
    ("pump", "パワー/ブレイクを上げる", r"パワー\s*\+|ブレイク\s*\+|パワー\d+・ブレイク\d+のカードとして扱う|ブレイクは\+", True),
    ("indestructible", "破壊されても戦場を離れない", r"破壊されても戦場を離れない|効果で破壊されない", False),
    ("untargetable", "選ばれない", r"選ばれない", False),
    ("fog", "アタックされない/ダメージ無効", r"アタックされない|ダメージがヒットしない", False),
    ("extraturn", "追加ターン", r"追加の1ターン", False),
    ("cantblock", "ブロックできない", r"ブロックできない", False),
    ("copyburst", "他のバースト効果を使う", r"【バースト】効果を(1つ選び、)?(自分が)?使用|バースト】効果を使用", False),
    ("copyetb", "【登場時】を再使用", r"【登場時】を(▶から)?使用|【登場時】を1つ選び、使用|【登場時】は効果が2回|【破壊時】から、いずれか1つを選び使用", False),
    ("main2", "直ちにメインフェイズ2", r"直ちにメインフェイズ2", False),
    ("selfdmg", "自分がダメージを受ける", r"ダメージを受ける|自分は\d+ダメージを受ける", False),
    ("equip", "装備する", r"装備する", False),
    ("costup", "コストを変える", r"コストを\d+大きく|コストが\d+大きく", True),
]

def classify_clause(c, timing, context=""):
    """1つの文 → 判定結果のリスト。context は同じ能力の、この文より前の部分（コスト含む）"""
    res = []
    for aid, label, pat, has_obj in ACTIONS:
        m = re.search(pat, c)
        if not m:
            continue
        obj = c[:m.start()]
        # 目的語は直前の「、」で区切られた2つ分まで（「戦場のユニットを1体選び、破壊する」）
        segs = [s for s in re.split(r"、", obj) if s]
        obj_near = "、".join(segs[-2:]) if segs else ""
        r = {"a": aid}
        if aid == "tograve":
            # 墓地に送る：戦場のカードを送るものだけを除去として数える
            if re.search(r"山札|ソウル|手札|このカードの持ち主の墓地|このカードを墓地|使用後", c):
                if re.search(r"山札の上から", c):
                    continue  # mill で拾う
                if "このカードを" in obj_near or "このカードの持ち主" in c:
                    continue
                if "ソウル" in obj_near:
                    r["a"] = "soulmill"
                else:
                    continue
            elif not re.search(r"戦場|ユニット|カード", obj_near):
                continue
        if aid == "destroy" and re.search(r"バッドオーラを持つユニットは", c):
            continue
        if aid == "bounce" and re.search(r"墓地", obj_near):
            continue  # recur 側
        if aid == "untap" and re.search(r"カラーゾーン|基本カラー", c):
            continue
        if aid == "draw":
            r["o"] = "全員" if re.search(r"すべてのプレイヤーは(カードを|.*引く)", c) else "自分"
            res.append(r)
            continue
        if aid == "dmg" and re.search(r"受ける", c[m.start():m.end() + 3]):
            continue
        if aid == "selfdmg" and not re.search(r"自分|【有利】|自分は|受ける", c):
            continue
        if has_obj or aid in ("discard", "draw", "dmg", "counter-"):
            o = r.get("o") or owner_of(obj_near if obj_near else obj)
            if aid == "battle":
                o = owner_of(re.sub(r"、?このユニットと", "", obj_near))
            if (re.search(r"(その|それ)(ユニット|カード)?(同士)?を$", obj_near) or re.match(r"^(選んだ|選ばれた)", obj_near)) and o not in ("相手", "全員", "全体"):
                # 指示語：前の文・コストで選んだものの持ち主
                prev = re.split(r"。|■", context)
                o = "誰でも"
                for pv in reversed([x for x in prev if x.strip()]):
                    o2 = owner_of(pv)
                    if o2 != "誰でも":
                        o = "自分" if o2 == "自身" and not re.search(r"(この|これ)(ユニット|カード)を?$", pv) else o2
                        break
            elif o == "誰でも":
                m2 = re.search(r"(各対戦相手|対戦相手|すべてのプレイヤー|ダメージを受けたプレイヤー)は", obj)
                if m2:
                    o = "全員" if "すべて" in m2.group(1) else "相手"
            if aid == "discard":
                o = owner_of(obj) if re.search(OPP, obj) else "自分"
            if aid == "dmg":
                o = "相手" if re.search(r"対戦相手|【不利】|各対戦相手|プレイヤーを", c) or True else "誰でも"
            r["o"] = o
            r["s"] = scope_of(obj_near if obj_near else obj)
            k = target_kind(obj_near if obj_near else obj)
            if k:
                r["k"] = k
            f = filters_of(obj_near if obj_near else obj)
            if f:
                r["f"] = f
        res.append(r)
    # 「ソウルから戦場」「墓地から戦場」などで、単なる「戦場に出す」重複を整理
    ids = {r["a"] for r in res}
    if "reanimate" in ids or "soulsummon" in ids or "decksummon" in ids:
        res = [r for r in res if r["a"] != "cheat"]
    if "recur" in ids:
        res = [r for r in res if r["a"] != "bounce"]
    return res

def analyze_ability(ab):
    text = ab["text"]
    cost, eff = split_cost(text)
    kw = re.findall(r"〈([^〉]+)〉", text)
    cond = re.findall(r"【(任意|ターン\d|オーバードライブ\d*|オーバーカウント\d*|有利|不利)】", text)
    eff_parts = []
    trig = ""
    if ab["timing"] == "誘発" and cost:
        trig = cost
    ctx = cost
    for c in clauses(eff if ab["timing"] not in ("神羅召喚", "軽減召喚", "ZERO召喚", "シャドー条件", "ジゴクバック") else text):
        eff_parts.extend(classify_clause(c, ab["timing"], ctx))
        ctx += "。" + c
    # コスト部分の動作（自傷・自壊・カウンター消費など）
    costs = []
    if cost:
        if re.search(r"ブラッディドライブ|ダメージを受ける", cost):
            costs.append("自傷")
        if re.search(r"ソウルフレア", cost):
            costs.append("ソウル消費")
        if re.search(r"カウンターフレア|カウンターヴォルテックス|▽トリニティカウンターを\d+個取り除く", cost):
            costs.append("カウンター消費")
        if re.search(r"アビスゲート", cost):
            costs.append("墓地消費")
        if re.search(r"錬金|自分の\(?装備\)?か\(?設置\)?を1枚選び、破壊", cost):
            costs.append("設置/装備を破壊")
        if re.search(r"手札を\d+枚捨て", cost):
            costs.append("手札を捨てる")
        if re.search(r"合体", cost):
            costs.append("合体")
    return {"src": ab["src"], "t": ab["timing"], "text": text, "cost": cost, "trig": trig,
            "fx": dedupe(eff_parts), "costs": costs, "kw": kw}

def dedupe(lst):
    seen, out = set(), []
    for r in lst:
        k = json.dumps(r, sort_keys=True, ensure_ascii=False)
        if k not in seen:
            seen.add(k)
            out.append(r)
    return out

# ---------------------------------------------------------------- シナジー（供給と要求）
# 各タグ: (id, 表示名, 説明)
SYN = {
    "soul":       ("ソウル", "ソウルを溜める ⇄ ソウルフレアで使う"),
    "grave_unit": ("墓地のユニット", "墓地にユニットを落とす ⇄ 墓地のユニットを使う"),
    "grave_spell":("墓地のスペル", "スペルを墓地に貯める ⇄ 墓地のスペルを使う"),
    "grave_any":  ("墓地肥やし", "山札・手札から墓地へ送る ⇄ 墓地を参照・再利用する"),
    "jigoku":     ("ジゴクバック", "山札から墓地に送る ⇄ 【ジゴクバック】で戦場へ"),
    "dies":       ("破壊・墓地送り", "自分のユニットを破壊/墓地送りする ⇄ 【破壊時】・鎮魂・破壊された時に誘発"),
    "counter":    ("▽トリニティカウンター", "カウンターを増やす ⇄ オーバーカウント・カウンターフレアで使う"),
    "counter_use":("カウンターの増減で誘発", "カウンターを消費する ⇄ 減少時に誘発"),
    "selfdmg":    ("自傷", "ブラッディドライブで自分にダメージ ⇄ ダメージを受けた時に誘発"),
    "cheap_units":("神羅召喚の素材", "低コストのユニットを並べる ⇄ 神羅召喚で重ねる"),
    "shinra":     ("神羅召喚", "神羅召喚する ⇄ 神羅召喚した時に誘発"),
    "machine":    ("マシン・設置（合体）", "(マシン)/(設置)を並べる ⇄ 合体"),
    "install":    ("設置", "(設置)を出す ⇄ 設置を参照・回収する"),
    "equip":      ("装備", "(装備)を出す ⇄ 装備を参照・回収する"),
    "equip_unit": ("装備先のユニット", "ユニット ⇄ 装備"),
    "shadow":     ("シャドー", "シャドーをセットする ⇄ シャドーを参照する"),
    "burst":      ("バースト効果", "バースト効果の強いカード ⇄ バーストを場から使う"),
    "etb":        ("【登場時】", "強い【登場時】⇄ 登場時を再使用・2回発生"),
    "shot":       ("ショット", "(ショット) ⇄ ショットを強化・回収"),
    "overdrive":  ("オーバードライブ", "早く相手にダメージ ⇄ オーバードライブ"),
    "rest_untap": ("アクティブ化", "アタックで横になる強いユニット ⇄ アクティブにする"),
    "aura_bad":   ("バッドオーラ", "バッドオーラ"),
    "charge":     ("カラーチャージ", "鬼チャージ ⇄ カラーチャージした時に誘発"),
    "big":        ("大型ユニット", "コストを軽減・踏み倒す ⇄ 高コストのユニット"),
    "lowcost_recur": ("低コストのユニット", "低コストのユニット ⇄ 低コストのユニットを墓地・ソウルから出す"),
    "hand":       ("手札", "手札を増やす ⇄ 手札を捨てて使う"),
    "units_wide": ("ユニットの数", "ユニットを並べる ⇄ ユニットの数を参照"),
    "dragon_top": ("山札の上", "山札の上を参照"),
}
for s in SPECIES:
    SYN["sp:" + s] = ("(" + s + ")", "(" + s + ")のユニット ⇄ (" + s + ")を参照する")
for c in COLORS:
    SYN["col:" + c] = (c + "のカード", c + "のカード ⇄ " + c + "を参照する")

def synergy_tags(card, abil):
    """カード → (provides: {tag: 重み}, wants: {tag: 重み})"""
    P, W = collections.Counter(), collections.Counter()
    alltext = " ".join(a["text"] for a in abil)
    main_text = " ".join(a["text"] for a in abil if a["src"] != "バースト")
    burst_text = " ".join(a["text"] for a in abil if a["src"] == "バースト")
    sp = [s for s in card["sp"].split("/") if s]
    ty, sty, cost = card["ty"], card["sty"], card["c"]
    is_unit = "ユニット" in ty

    # 種族：持っているものを供給、本文で参照しているものを要求
    for s in sp:
        P["sp:" + s] += 1
    for s in SPECIES:
        if "(" + s + ")" in main_text and s not in ("設置", "装備"):
            # 破壊対象として参照しているもの（「戦場の(ナイトメア)か(戦騎)を1枚選び、破壊する」）は除く
            if re.search(r"\(" + s + r"\)[^。]{0,12}(を1枚選び、破壊|ではない)", main_text):
                continue
            W["sp:" + s] += 3
    # 色の参照
    for c in COLORS:
        if re.search(c + r"の(ユニット|カード)", main_text) and not re.search(r"戦場の" + c + r"のカードを1枚選び、破壊", main_text):
            W["col:" + c] += 2
    for c in card["col"].split("/"):
        if c in COLORS:
            P["col:" + c] += 1

    # ソウル
    if re.search(r"ソウルに入れ", main_text) and not re.search(r"〈アビスゲート", main_text) or re.search(r"〈合体", main_text):
        P["soul"] += 2
    if re.search(r"自分のユニットのソウルに好きなように入れる", main_text):
        P["soul"] += 1
    if re.search(r"〈ソウルフレア", main_text) or re.search(r"ソウルを持つ|ソウル1枚につき|ソウルにある", main_text):
        W["soul"] += 3
    # 墓地
    if re.search(r"山札の上から(カードを)?\d+枚を?墓地|山札の上から\d+枚を墓地", alltext):
        P["grave_any"] += 2; P["jigoku"] += 3; P["grave_unit"] += 1
    if re.search(r"山札から.*?\d*枚探し、墓地", alltext):
        P["grave_any"] += 1; P["jigoku"] += 2
    if re.search(r"手札を\d+枚捨て|手札をすべて捨て", main_text):
        P["grave_any"] += 1
    if re.search(r"〈アビスゲート", main_text):
        if re.search(r"アビスゲート\d+〉-(スペル|\(ショット\))", main_text):
            W["grave_spell"] += 3
        elif re.search(r"アビスゲート\d+〉-ユニット", main_text):
            W["grave_unit"] += 3
        else:
            W["grave_any"] += 3
    if re.search(r"墓地(に|にある)スペル|墓地スペル", alltext):
        W["grave_spell"] += 3
    if re.search(r"墓地にあるユニット|墓地ユニット|墓地から.*ユニット.*戦場に出す|墓地のユニット", main_text):
        W["grave_unit"] += 2
    if re.search(r"【墓地起動】", main_text) or card["v"] and re.search(r"【墓地起動】", " ".join(card["tp"])):
        W["grave_any"] += 1
    if re.search(r"ジゴクバック", " ".join(card["ef"])):
        W["jigoku"] += 3
    if re.search(r"【ジゴクバック】を持つ", main_text):
        W["jigoku"] += 2
    if "スペル" in ty:
        P["grave_spell"] += 1
    if is_unit:
        P["grave_unit"] += 0.5
    # 破壊・死亡
    if re.search(r"自分の(戦場の)?(、エピックでない)?(ユニット|カード)を1(体|枚)(選び、|墓地に送る)|自分の戦場のカードを1枚墓地|これ以外の自分のユニット.*破壊|自分の戦場の、エピックでないユニットを1体選ぶ", main_text) or re.search(r"\(装備:自分の戦場のユニットを1体墓地", main_text):
        P["dies"] += 2
    if re.search(r"戦場のすべてのユニットを(破壊|墓地)|すべてのカードを破壊|選ばれていないすべてのユニットを破壊", main_text):
        P["dies"] += 1
    if is_unit and re.search(r"このユニットを破壊", main_text):
        P["dies"] += 1
    if re.search(r"【破壊時】|〈鎮魂|鎮魂\d|ユニットが破壊された時|破壊された時|墓地に送られているなら", main_text):
        W["dies"] += 3
    if re.search(r"【破壊時】", main_text):
        P["dies_payoff_self"] += 0  # placeholder
    # カウンター
    if re.search(r"▽トリニティカウンター\s*\+\d|▽トリニティカウンターを(\d+個)?追加|個数を倍|「5個」にする|カウンターを\d+個追加", alltext):
        P["counter"] += 2
    if re.search(r"〈オーバーカウント|〈カウンターフレア|〈カウンターヴォルテックス|▽トリニティカウンター1個ごと|カウンターが追加された時|▽トリニティカウンターが\d+個以(上|下)", main_text):
        W["counter"] += 3
    if re.search(r"〈カウンターフレア|〈カウンターヴォルテックス", main_text):
        P["counter_use"] += 2
    if re.search(r"減少した時", main_text):
        W["counter_use"] += 3
    # 自傷
    if re.search(r"〈ブラッディドライブ", main_text):
        P["selfdmg"] += 2
    if re.search(r"自分にダメージが発生した時|ダメージを受けた時", main_text):
        W["selfdmg"] += 3
    # 神羅召喚
    if re.search(r"神羅召喚\d+", " ".join(card["ef"])):
        W["cheap_units"] += 2
        P["shinra"] += 2
    if is_unit and cost is not None and cost <= 3 and not ty.startswith("シャドー"):
        P["cheap_units"] += 1
    if re.search(r"【神羅召喚】をした時|〈神羅召喚〉をした時|【神羅召喚】のコストとして", main_text):
        W["shinra"] += 3
    # 合体・設置・装備
    if re.search(r"〈合体", main_text):
        W["machine"] += 3
        if "シャドー" in main_text:
            W["shadow"] += 2
    if "マシン" in sp or sty == "設置":
        P["machine"] += 1
    if sty == "設置":
        P["install"] += 2
    if sty == "装備":
        P["equip"] += 2
        W["equip_unit"] += 1
    if is_unit:
        P["equip_unit"] += 0.5
    if re.search(r"\(設置\)を.*手札に戻す|\(設置\).*(1枚ごと|参照)|\(設置\)としても扱う|【装備】か【設置】が破壊された時|\(装備\)や\(設置\)を", main_text):
        W["install"] += 3
    if re.search(r"\(装備\)が装備されている|\(装備\)を1枚選び、手札|\(装備\)や\(設置\)を|装備されているなら", main_text):
        W["equip"] += 3
    if re.search(r"〈錬金|自分の\(?装備\)?か\(?設置\)?を1枚選び、破壊", main_text):
        W["install"] += 2; W["equip"] += 2
    # シャドー
    if ty.startswith("シャドー"):
        P["shadow"] += 2
    if re.search(r"シャドーゾーン(のカード|にあるカード)の枚数|自分の墓地にあるシャドー|シャドーカード.*参照|シャドーゾーンにセット", main_text) and not ty.startswith("シャドー"):
        W["shadow"] += 2
    # バースト
    if re.search(r"【バースト】効果を|バースト】効果を使用|【バースト】が使用されている", main_text):
        W["burst"] += 3
    if burst_text:
        P["burst"] += 1
    # 登場時
    if re.search(r"【登場時】は効果が2回|【登場時】を1つ選び、使用|【登場時】は効果が発生しない", main_text):
        W["etb"] += 3
    if any(a["t"] == "登場時" and a["src"] == "本体" for a in abil):
        P["etb"] += 1
    # ショット
    if sty == "ショット":
        P["shot"] += 2
    if re.search(r"\(ショット\)をすべて手札|【ショット】は効果が2回|\(ショット\)を1枚|ショットを", main_text):
        W["shot"] += 3
    # オーバードライブ：相手にダメージを与えるカード（ブレイク大・スティールオーラ・直接ダメージ）
    if re.search(r"オーバードライブ", main_text):
        W["overdrive"] += 2
    if re.search(r"オーバードライブ】はすべて発動", alltext):
        P["overdrive"] += 3
    if "スティールオーラ" in card["au"] or re.search(r"ブレイク\s*\+\d", main_text) or (card["bk"] and card["bk"].isdigit() and int(card["bk"]) >= 4):
        P["overdrive"] += 1
    # アクティブ化
    if re.search(r"(自分の|これ以外の自分の)(戦場の)?ユニットを(1体|すべて)?(選び、)?アクティブ|ユニットをすべてアクティブ", main_text):
        P["rest_untap"] += 2
    if re.search(r"〈ライフイーター|【アタック時】", main_text) and is_unit:
        W["rest_untap"] += 1
    # カラーチャージ
    if re.search(r"鬼チャージ", " ".join(card["ef"])):
        P["charge"] += 2
    if re.search(r"カラーチャージをした時", main_text):
        W["charge"] += 3
    # 大型
    if re.search(r"自分の手札からコスト(\d+)以下のユニット", main_text):
        n = int(re.search(r"自分の手札からコスト(\d+)以下のユニット", main_text).group(1))
        if n >= 5:
            W["big"] += 3
    if re.search(r"墓地.*コスト(\d)以下のユニット.*(戦場|ソウル)|コスト(2|3)以下のユニットを\d体まで選び", main_text):
        W["lowcost_recur"] += 3
    if is_unit and cost is not None and cost >= 7:
        P["big"] += 1
    if is_unit and cost is not None and cost <= 3:
        P["lowcost_recur"] += 1
    # 手札
    if re.search(r"手札を\d+枚捨てても|手札を\d+枚捨てる ▶|手札をすべて捨て|手札を\d+枚捨て", alltext):
        W["hand"] += 1
    if re.search(r"カードを[2-9]枚引く|手札が\d枚になるまで", main_text):
        P["hand"] += 1
    # ユニットの数
    if re.search(r"ユニット1体ごと|カード1枚につき|種族を持つカード1枚につき|ユニットが\d体以上", main_text):
        W["units_wide"] += 2
    del P["dies_payoff_self"]
    return {k: v for k, v in P.items() if v}, {k: v for k, v in W.items() if v}

# ---------------------------------------------------------------- 役割（デッキ構築の目安）
def roles(card, abil):
    r = set()
    fx = [(a, f) for a in abil for f in a["fx"]]
    main = [(a, f) for a, f in fx if a["src"] != "バースト"]
    burst = [(a, f) for a, f in fx if a["src"] == "バースト"]
    def has(lst, aid, owners=None):
        return any(f["a"] == aid and (owners is None or f.get("o") in owners) for a, f in lst)
    rm = ("destroy", "bounce", "tograve", "steal", "toshadow", "battle")
    if any(f["a"] in rm and f.get("o") in ("相手", "誰でも", "全体") for a, f in main):
        r.add("除去")
    if any(f["a"] in rm and f.get("s") == "すべて" and f.get("o") in ("全体", "誰でも", "全員") for a, f in main):
        r.add("全体除去")
    if has(main, "draw") or has(main, "tutor") or has(main, "recur"):
        r.add("ドロー・回収")
    if has(main, "counter+"):
        r.add("カウンター")
    if has(main, "color+"):
        r.add("カラー加速")
    if any(f["a"] in rm and f.get("o") in ("相手", "誰でも", "全体", "全員") for a, f in burst):
        r.add("バースト除去")
    if burst and any(re.search(r"これを戦場に出して|これを手札に加えて", a["text"]) for a, f in burst) or \
       any(a["src"] == "バースト" and re.search(r"これを戦場に出して|これを手札に加えて", a["text"]) for a in abil):
        r.add("バースト展開")
    return sorted(r)

# ---------------------------------------------------------------- ライフデッキ向き度
def burst_score(card, abil):
    """バースト効果の強さの目安（0〜5）。説明可能な単純ルール"""
    bt = " ".join(a["text"] for a in abil if a["src"] == "バースト")
    if not bt:
        return 0, "バースト効果なし"
    if "【裏切り】" in bt or re.search(r"自分は\d+ダメージを受ける", bt):
        return -2, "自分がダメージを受ける（ヴォイド）"
    s, why = 1, []
    if re.search(r"破壊|手札に戻す|コントロールを得る|墓地に送る", bt) and not re.search(r"自分のユニットを1体選び、手札に戻す", bt):
        s += 2; why.append("除去")
    if re.search(r"これを戦場に出して", bt):
        s += 2; why.append("そのまま戦場に出る")
    if re.search(r"これを手札に加えて|山札から好きなカード", bt):
        s += 1; why.append("手札に加わる")
    if re.search(r"カードを[2-9]枚引く|手札が\d枚になるまで", bt):
        s += 1; why.append("複数ドロー")
    elif re.search(r"カードを1枚引く", bt):
        s += 0.5; why.append("1ドロー")
    if re.search(r"直ちにメインフェイズ2", bt):
        s += 1; why.append("相手のターンを短縮")
    if re.search(r"アタックされない|ダメージがヒットしない", bt):
        s += 1; why.append("攻撃を止める")
    if re.search(r"戦場に出す", bt) and "これを戦場" not in bt:
        s += 1; why.append("ユニットを出す")
    if re.search(r"手札を\d+枚捨ててもよい", bt):
        s -= 0.5; why.append("手札を捨てる条件付き")
    return min(5, s), "・".join(why) or "その他"

# ---------------------------------------------------------------- メイン
def build():
    raw = json.loads(RAW.read_text(encoding="utf-8"))
    ovr = json.loads(OVR.read_text(encoding="utf-8")) if OVR.exists() else {}
    out = []
    for i, c in enumerate(raw):
        if c["ty"] == "共通パーツ":
            continue
        abil = [analyze_ability(a) for a in split_abilities(c)]
        P, W = synergy_tags(c, abil)
        o = ovr.get(c["no"], {})
        for k, v in o.get("provides", {}).items():
            if v: P[k] = v
            else: P.pop(k, None)
        for k, v in o.get("wants", {}).items():
            if v: W[k] = v
            else: W.pop(k, None)
        bs, bwhy = burst_score(c, abil)
        if "burst" in P:
            P["burst"] = round(max(0, bs) / 2, 2) or 0
            if not P["burst"]:
                del P["burst"]
        out.append({
            "id": c["no"], "set": c["vj"], "img": c["f"], "name": c["n"], "ruby": c["ruby"],
            "rar": c["rj"], "rk": c["r"], "col": [x for x in c["col"].split("/") if x],
            "type": c["ty"], "sub": c["sty"], "cost": c["c"], "pow": c["p"], "brk": c["bk"],
            "sp": [s for s in c["sp"].split("/") if s], "aura": c["au"], "kw": c["kw"],
            "ab": abil, "P": P, "W": W, "roles": roles(c, abil) + o.get("roles", []),
            "bs": bs, "bwhy": bwhy, "note": o.get("note", ""),
        })
        ms, ls, mi, li = R.rate(c, abil)
        if "main" in o.get("rate", {}):
            mi.append(("手で補正（overrides.json）", round(o["rate"]["main"] - ms, 2))); ms = o["rate"]["main"]
        if "life" in o.get("rate", {}):
            li.append(("手で補正（overrides.json）", round(o["rate"]["life"] - ls, 2))); ls = o["rate"]["life"]
        out[-1].update({"rm": ms, "rl": ls, "rmi": mi, "rli": li})
    gm = R.grade_all(out, "rm")
    withb = [c for c in out if c["rli"] and c["rli"][0][0] != "バースト効果なし"]
    gl = R.grade_all(withb, "rl")
    for c in out:
        c["gm"] = gm(c["rm"])
        c["gl"] = gl(c["rl"]) if c in withb else "-"
    return out

LABEL = {a[0]: a[1] for a in ACTIONS}
LABEL["soulmill"] = "ソウルを墓地に送る"

def dump(cards, only=None):
    for c in cards:
        if only and not re.search(only, c["name"] + c["id"]):
            continue
        print(f"## {c['id']} {c['name']} [{'/'.join(c['col'])} {c['type']} {c['sub']} C{c['cost']}] {c['roles']} bs={c['bs']}")
        for a in c["ab"]:
            fx = ", ".join(f"{LABEL[f['a']]}" + (f"<{f.get('o','')}/{f.get('s','')}{'/'+f['k'] if 'k' in f else ''}{' '+','.join(f['f']) if 'f' in f else ''}>" if 'o' in f else "") for f in a["fx"])
            print(f"  [{a['src']}:{a['t']}] cost={a['costs']} :: {fx}")
            print(f"      {a['text'][:110]}")
        print("  P:", dict(c["P"]), " W:", dict(c["W"]))

if __name__ == "__main__":
    cards = build()
    if "--dump" in sys.argv:
        i = sys.argv.index("--dump")
        dump(cards, sys.argv[i + 1] if len(sys.argv) > i + 1 else None)
    else:
        meta = {"syn": {k: list(v) for k, v in SYN.items()}, "actions": LABEL}
        OUT.write_text("// 自動生成: trinity/tools/build.py\nwindow.TD_META=" + json.dumps(meta, ensure_ascii=False)
                       + ";\nwindow.TD_CARDS=[\n" + ",\n".join(json.dumps(c, ensure_ascii=False, separators=(",", ":")) for c in cards) + "\n];\n",
                       encoding="utf-8")
        print(f"{len(cards)} cards -> {OUT} ({OUT.stat().st_size // 1024} KB)")
