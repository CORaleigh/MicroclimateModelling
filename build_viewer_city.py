"""Add the city-limits mask and the figure-ground layer references to every
model date in the heat viewers' data (viewer/data/<YYYY-MM-DD>/manifest.json).

Buildings and impervious surfaces are NOT copied: the viewers read them live
from the City of Raleigh's ArcGIS Online feature services listed below.
The city limits are fetched once because the heat layer needs a per-cell mask.
All dates share one heat grid, so the mask is stored once in viewer/data:
  data/citymask.bin      uint8 on the heat grid, 1 = inside city limits
  data/city_limits.json  outline rings (lon/lat) used for the boundary line
Per-frame statistics inside the city limits are added for each date.

Run build_viewer_data.py (and build_viewer_wind.py) first, then this, then
build_viewer_index.py. Re-run this after the city limits change.

Usage:
    python build_viewer_city.py
"""
import json
from pathlib import Path

import numpy as np
import requests
from rasterio.features import rasterize
from rasterio.transform import from_origin

DATA = Path(__file__).parent / "viewer" / "data"
BASE = "https://services.arcgis.com/v400IkDOw1ad7Yad/arcgis/rest/services"
CITY_LIMITS = f"{BASE}/Updated_City_Limits/FeatureServer/165"
IMPERVIOUS_WHERE = "IMPERVIOUS = 'YES'"
LAYERS = {
    "buildings": [{"url": f"{BASE}/Building_Footprints/FeatureServer/0", "where": "1=1"}],
    "impervious": [
        {"url": f"{BASE}/Roads/FeatureServer/0", "where": IMPERVIOUS_WHERE},
        {"url": f"{BASE}/Miscellaneous_Planimetric_Features/FeatureServer/0", "where": IMPERVIOUS_WHERE},
        {"url": f"{BASE}/Parking_Planimetrics/FeatureServer/0", "where": IMPERVIOUS_WHERE},
    ],
}
GRID_KEYS = ("width", "height", "west", "north", "res")


def query(url, **params):
    r = requests.get(f"{url}/query", params={"where": "1=1", "returnGeometry": "true", "f": "json", **params},
                     timeout=120, headers={"User-Agent": "heat-viewer-build/1.0"})
    r.raise_for_status()
    j = r.json()
    if "error" in j:
        raise RuntimeError(j["error"])
    return j


def main():
    dates = sorted(p.parent for p in DATA.glob("*/manifest.json"))
    if not dates:
        raise SystemExit(f"No <date>/manifest.json folders in {DATA}; run build_viewer_data.py first")
    manifests = {d: json.loads((d / "manifest.json").read_text(encoding="utf-8")) for d in dates}
    g = manifests[dates[0]]["grid"]
    for d, M in manifests.items():
        if any(abs(M["grid"][k] - g[k]) > 1e-6 for k in GRID_KEYS):
            raise SystemExit(f"{d.name} is on a different heat grid than {dates[0].name}; "
                             "the shared city mask would not line up")

    # Check each referenced layer exists, is public and has the filter field.
    for name, specs in LAYERS.items():
        for s in specs:
            n = query(s["url"], where=s["where"], returnCountOnly="true", returnGeometry="false")["count"]
            print(f"{name}: {s['url'].split('/services/')[1]}  where {s['where']}  -> {n} features")

    # City limits -> mask on the heat grid (even-odd fill handles holes / parts).
    cl = query(CITY_LIMITS, outSR=3857)
    rings = [r for f in cl["features"] for r in f["geometry"]["rings"]]
    mask = rasterize([({"type": "Polygon", "coordinates": rings}, 1)], out_shape=(g["height"], g["width"]),
                     transform=from_origin(g["west"], g["north"], g["res"], g["res"]), fill=0, dtype="uint8")
    mask.tofile(DATA / "citymask.bin")
    ll = query(CITY_LIMITS, outSR=4326, maxAllowableOffset=0.00003, geometryPrecision=6)
    rings_ll = [r for f in ll["features"] for r in f["geometry"]["rings"]]
    (DATA / "city_limits.json").write_text(json.dumps({"source": CITY_LIMITS, "rings": rings_ll}), encoding="utf-8")
    inside = int(mask.sum())
    print(f"City limits: {len(rings_ll)} rings; {inside} of {mask.size} heat cells inside "
          f"({inside * g['pixel_area_km2']:.0f} km2)")

    m = mask.ravel().astype(bool)
    for d, M in manifests.items():
        for var, entry in M["variables"].items():
            entry["stats_city"] = []
            for f in entry["files"]:
                q = np.fromfile(d / f, dtype="<u2")
                v = q[m & (q != M["nodata"])] / 100.0
                entry["stats_city"].append({"min": round(float(v.min()), 2), "max": round(float(v.max()), 2),
                                            "mean": round(float(v.mean()), 2),
                                            "p95": round(float(np.percentile(v, 95)), 2),
                                            "p999": round(float(np.percentile(v, 99.9)), 2),
                                            "valid_cells": int(v.size)})
            print(f"{d.name} {var}: city means " + ", ".join(f"{s['mean']:.1f}" for s in entry["stats_city"]))
        # Paths are relative to the date folder.
        M["city"] = {"mask": "../citymask.bin", "outline": "../city_limits.json", "source": CITY_LIMITS}
        M["layers"] = LAYERS
        (d / "manifest.json").write_text(json.dumps(M, indent=1, ensure_ascii=False), encoding="utf-8")
        print(f"Updated {d.name}/manifest.json")


if __name__ == "__main__":
    main()
