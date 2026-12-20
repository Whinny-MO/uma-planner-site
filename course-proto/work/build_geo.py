#!/usr/bin/env python3
"""v2_data.json（OSM実測ループ）から本体組み込み用の data/course-geo.json を生成する。

本体の planner-data.json 側にレースデータ（距離・フェイズ・坂）があるため、
geo 側はループ形状と「コースID→ループ」の対応だけを持つ。
"""
import json
import pathlib

ROOT = pathlib.Path(__file__).resolve().parents[2]
v2 = json.loads((ROOT / "course-proto/work/v2_data.json").read_text(encoding="utf-8"))

KEEP = ("pts", "step", "goal", "lap", "published", "straight_found", "note")
loops = {}
for key, lp in v2["loops"].items():
    loops[key] = {k: lp[k] for k in KEEP if k in lp}
geo = {
    "loops": loops,
    "courseLoop": {c["id"]: c["loop"] for c in v2["courses"]},
}
out = ROOT / "data/course-geo.json"
out.write_text(json.dumps(geo, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
print(f"wrote {out} ({out.stat().st_size} bytes), loops={len(loops)}, courses={len(geo['courseLoop'])}")
