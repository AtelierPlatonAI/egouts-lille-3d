"""Download the whole MEL gravity sewer network (mel_plu:ass_gravit) to data/raw/ass_gravit.geojson.

Sequential pages of 5000 features, 3 tries per page with a pause. MultiLineStrings are split into
several LineString features. Only code_obj, type_label_lvl1 and the geometry are kept.
"""
import json
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "raw" / "ass_gravit.geojson"
BASE = ("https://data.lillemetropole.fr/geoserver/ogc/features/v1/collections/"
        "mel_plu:ass_gravit/items")
PAGE = 5000
TRIES = 3


def fetch_page(start):
    url = f"{BASE}?f=application/geo%2Bjson&limit={PAGE}&startIndex={start}"
    last = None
    for attempt in range(1, TRIES + 1):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "egouts-lille-3d-fetch/1.0"})
            with urllib.request.urlopen(req, timeout=120) as resp:
                return json.loads(resp.read())
        except Exception as exc:  # network or JSON error: retry
            last = exc
            print(f"  page {start} attempt {attempt} failed: {exc}", file=sys.stderr)
            time.sleep(5 * attempt)
    raise RuntimeError(f"page {start} failed after {TRIES} tries: {last}")


def main():
    OUT.parent.mkdir(parents=True, exist_ok=True)
    seen = set()
    out_features = []
    start = 0
    total = None
    while True:
        page = fetch_page(start)
        total = page.get("numberMatched", total)
        feats = page["features"]
        if not feats:
            break
        for f in feats:
            fid = f.get("id")
            if fid in seen:
                continue
            seen.add(fid)
            geom = f.get("geometry") or {}
            props = f.get("properties") or {}
            if geom.get("type") == "LineString":
                lines = [geom["coordinates"]]
            elif geom.get("type") == "MultiLineString":
                lines = geom["coordinates"]
            else:
                continue
            for k, coords in enumerate(lines):
                if len(coords) < 2:
                    continue
                out_features.append({
                    "type": "Feature",
                    "properties": {"code_obj": str(props.get("code_obj")) + (f"_{k}" if len(lines) > 1 else ""),
                                   "type_label_lvl1": props.get("type_label_lvl1")},
                    "geometry": {"type": "LineString", "coordinates": coords},
                })
        start += len(feats)
        print(f"fetched {start}/{total} ({len(out_features)} lines)", flush=True)
        if total is not None and start >= total:
            break
        time.sleep(0.5)
    with open(OUT, "w") as fh:
        json.dump({"type": "FeatureCollection", "features": out_features}, fh, separators=(",", ":"))
    print(f"wrote {OUT} with {len(out_features)} lines (source features seen: {len(seen)}, matched: {total})")


if __name__ == "__main__":
    main()
