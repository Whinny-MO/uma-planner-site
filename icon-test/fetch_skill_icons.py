#!/usr/bin/env python3
"""UMA PLANNER用スキルアイコン取得と planner-data.json への icon 付与。

出典と手順（2026-12-20 初回実施）:
1. アイコン画像（全129種）: umamusume.wiki の MediaWiki API。
   - 一覧: action=query&list=allimages&aiprefix=Game Skill Icon
   - 実URL: action=query&prop=imageinfo&iiprop=url （File:Game Skill Icon {iconId}.png）
   - 保存先: img/skill/{iconId}.png（256x256 PNG）
   - 注意: iconId 20326 / 20366 / 20376 は実施時点で wiki 未収録（master側には存在）。
     該当スキルは icon を持つが画像が無く、表示側の onerror で自動的に隠れる。
2. スキル→iconId 対応表: GitHub mackoz/uma-tools の skill_meta.json
   （形式は {skillId: {groupId, groupRate, iconId, baseCost, order}}。
    mikumifa/uma-tools の skill_data.json と同形式として DeepWiki にも記載あり）
   - この環境では raw.githubusercontent からの直接DLが空応答だったため、
     リポジトリの同ファイルからテキスト抽出した icon-test/skill_meta_extract.json を
     ローカル入力として使う（無ければ DL を試みる）。
3. 対応表に無いスキル（対応表より新しいスキル）は導出で埋める。優先順:
   a. 9桁派生idの先頭6桁（baseスキル）が対応表にある場合、その iconId
   b. 特徴タプル (effect, effectCode, rarity, zone, trigger, 主効果target, 値の符号) が
      対応表カバー済みスキルで一意に決まる場合、その iconId
   c. (effect, effectCode, rarity) の最頻 iconId
   d. (effect, rarity) の最頻 iconId
   導出件数は exact 件数と分けて標準出力に報告する。
4. 出力: data/planner-data.json の各 skill に "icon"（文字列）を追加。
   iconId が "0" のスキル（マスタ側でアイコン無し）はフィールドを付けない。
   あわせて index.html の fetch 用 ?v= を新しいファイルの md5 先頭10桁に更新する。
"""
import json, os, re, sys, time, urllib.request, urllib.parse, hashlib
from collections import Counter, defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
UA = {"User-Agent": "Mozilla/5.0"}
WIKI_API = "https://umamusu.wiki/w/api.php"
META_URL = "https://raw.githubusercontent.com/mackoz/uma-tools/master/skill_meta.json"
EXTRACT = os.path.join(ROOT, "icon-test", "skill_meta_extract.json")


def wiki_api(params):
    url = WIKI_API + "?" + urllib.parse.urlencode(params)
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as r:
        return json.load(r)


def download_icons():
    d = wiki_api({"action": "query", "format": "json", "list": "allimages",
                  "aiprefix": "Game Skill Icon", "ailimit": "500"})
    titles = [i["title"] for i in d["query"]["allimages"]]
    urls = {}
    for i in range(0, len(titles), 50):
        d = wiki_api({"action": "query", "format": "json", "prop": "imageinfo",
                      "iiprop": "url", "titles": "|".join(titles[i:i + 50])})
        for p in d["query"]["pages"].values():
            cid = p["title"].replace("File:Game Skill Icon ", "").replace(".png", "")
            urls[cid] = p["imageinfo"][0]["url"]
    os.makedirs(os.path.join(ROOT, "img", "skill"), exist_ok=True)
    ok = 0
    for cid, url in urls.items():
        out = os.path.join(ROOT, "img", "skill", f"{cid}.png")
        if os.path.exists(out):
            ok += 1
            continue
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as r:
            open(out, "wb").write(r.read())
        ok += 1
        time.sleep(0.05)
    print(f"icons: {ok}/{len(urls)}")
    # wiki未収録の3種はGameTora配信（64x64）で補完する（2026-12-20確認）
    for cid in ("20326", "20366", "20376"):
        if cid in urls:
            continue
        out = os.path.join(ROOT, "img", "skill", f"{cid}.png")
        if not os.path.exists(out):
            url = f"https://media.gametora.com/umamusume/skills/icon/{cid}.png"
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=30) as r:
                open(out, "wb").write(r.read())
        urls[cid] = "gametora"
    return set(urls)


def load_meta():
    if os.path.exists(EXTRACT):
        return json.load(open(EXTRACT))
    with urllib.request.urlopen(urllib.request.Request(META_URL, headers=UA), timeout=60) as r:
        return json.load(r)


def feats(s):
    tgt = sign = None
    eps = s.get("ep") or []
    if eps and eps[0].get("effects"):
        e = eps[0]["effects"][0]
        tgt = e.get("target")
        sign = "+" if (e.get("value") or 0) >= 0 else "-"
    return (s["effect"], s.get("effectCode"), s["rarity"], s.get("zone"), s.get("trigger"), tgt, sign)


def build_map(skills, meta):
    learn, learn2, learn3 = defaultdict(Counter), defaultdict(Counter), defaultdict(Counter)
    for s in skills:
        m = meta.get(s["id"])
        if m and m["iconId"] != "0":
            learn[feats(s)][m["iconId"]] += 1
            learn2[(s["effect"], s.get("effectCode"), s["rarity"])][m["iconId"]] += 1
            learn3[(s["effect"], s["rarity"])][m["iconId"]] += 1
    result, stats = {}, Counter()
    for s in skills:
        sid = s["id"]
        m = meta.get(sid)
        if m:
            if m["iconId"] == "0":
                result[sid] = {"icon": None, "source": "exact_none"}
                stats["exact_icon0"] += 1
            else:
                result[sid] = {"icon": m["iconId"], "source": "exact"}
                stats["exact"] += 1
            continue
        base = sid[:6]
        if len(sid) > 6 and base in meta and meta[base]["iconId"] != "0":
            result[sid] = {"icon": meta[base]["iconId"], "source": "base"}
            stats["base"] += 1
            continue
        c = learn.get(feats(s), Counter())
        if len(c) == 1:
            result[sid] = {"icon": next(iter(c)), "source": "derived_unique"}
            stats["derived_unique"] += 1
            continue
        c2 = learn2.get((s["effect"], s.get("effectCode"), s["rarity"]), Counter())
        if c2:
            result[sid] = {"icon": c2.most_common(1)[0][0], "source": "derived_mode"}
            stats["derived_mode"] += 1
            continue
        c3 = learn3.get((s["effect"], s["rarity"]), Counter())
        if c3:
            result[sid] = {"icon": c3.most_common(1)[0][0], "source": "derived_mode2"}
            stats["derived_mode2"] += 1
            continue
        result[sid] = {"icon": None, "source": "none"}
        stats["none"] += 1
    return result, stats


def main():
    icon_ids = download_icons()
    meta = load_meta()
    data_path = os.path.join(ROOT, "data", "planner-data.json")
    data = json.load(open(data_path))
    skills = data["skills"]
    result, stats = build_map(skills, meta)
    for s in skills:
        ic = result[s["id"]]["icon"]
        if ic:
            s["icon"] = ic
        elif "icon" in s:
            del s["icon"]
    raw = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
    open(data_path, "w").write(raw)
    json.dump(result, open(os.path.join(ROOT, "icon-test", "skill_icon_map.json"), "w"),
              ensure_ascii=False)
    # index.html の ?v= を更新
    v = hashlib.md5(raw.encode()).hexdigest()[:10]
    idx_path = os.path.join(ROOT, "index.html")
    idx = open(idx_path).read()
    idx2 = re.sub(r"data/planner-data\.json\?v=[0-9a-f]+", f"data/planner-data.json?v={v}", idx)
    if idx2 != idx:
        open(idx_path, "w").write(idx2)
    have = {f[:-4] for f in os.listdir(os.path.join(ROOT, "img", "skill"))}
    noimg = Counter(r["icon"] for r in result.values() if r["icon"] and r["icon"] not in have)
    print("coverage:", dict(stats), "total:", len(skills))
    print("icons referenced but image missing:", dict(noimg))
    print("data ?v= ->", v)


if __name__ == "__main__":
    sys.exit(main())
