"""Build web-ready data for the heat viewer (viewer/index.html) from the 2.5 m
GeoTIFFs written by export_all_2p5m.py.

Each GeoTIFF is reprojected to Web Mercator (EPSG:3857) at ~20 m ground
resolution (average resampling) and stored as raw little-endian uint16 in
hundredths of a degree F (65535 = NoData). A manifest.json describes the grid,
time slices, variables, colour domains and per-frame statistics.

Each model date gets its own folder, viewer/data/<YYYY-MM-DD>. Folders come
from paths.local.json (see local_paths.py). Full rebuild of one date:
    python export_all_2p5m.py 2025-09-19     (GeoTIFFs)
    python build_viewer_data.py 2025-09-19
    python build_viewer_wind.py 2025-09-19
    python build_viewer_city.py              (city mask + stats, all dates)
    python build_viewer_index.py             (datasets.json + shared colour scales)

Usage:
    python build_viewer_data.py [run | tif_dir out_dir] [ground_res_m]
"""
import json
import math
import re
import sys
from pathlib import Path

import numpy as np
import rasterio
from rasterio.warp import (Resampling, calculate_default_transform, reproject,
                           transform_bounds)

from local_paths import folder, viewer_dir

_ARG = sys.argv[1] if len(sys.argv) > 1 else None
TIF_DIR = folder(_ARG, "tif_dir")
if viewer_dir(_ARG):            # run name (or default run): viewer/data/<run>
    OUT_DIR, _REST = viewer_dir(_ARG), sys.argv[2:]
elif len(sys.argv) > 2:         # explicit folders
    OUT_DIR, _REST = Path(sys.argv[2]), sys.argv[3:]
else:
    raise SystemExit("Give an output folder after the GeoTIFF folder")
GROUND_RES_M = float(_REST[0]) if _REST else 20.0

DST_CRS = "EPSG:3857"
SCALE = 0.01          # stored value * SCALE = degF
NODATA = 65535
VARIABLES = {
    "temperature": "Air temperature",
    "heat_index": "Heat index",
    "wbgt": "Wet bulb globe temperature",
}
# e.g. graspOutBlended3PM.003_heat_index_2p5m.tif or joulesBlended3PM.003_wbgt_2p5m.tif
NAME_RE = re.compile(r"[A-Za-z]+Blended(\d{1,2})(AM|PM)\.\d+_(\w+?)_2p5m\.tif$", re.I)


def hour_24(h: str, ampm: str) -> int:
    h = int(h) % 12
    return h + 12 if ampm.upper() == "PM" else h


def find_files() -> dict:
    """Return {variable: [(hour, path), ...]} sorted by hour."""
    found = {v: [] for v in VARIABLES}
    for p in TIF_DIR.glob("*Blended*_2p5m.tif"):
        m = NAME_RE.search(p.name)
        if m and m.group(3) in found:
            found[m.group(3)].append((hour_24(m.group(1), m.group(2)), p))
    for v, items in found.items():
        if not items:
            raise SystemExit(f"No {v} GeoTIFFs found in {TIF_DIR}")
        items.sort()
    hours = [[h for h, _ in items] for items in found.values()]
    if any(h != hours[0] for h in hours):
        raise SystemExit(f"Variables do not share the same time slices: {hours}")
    return found


def main() -> None:
    files = find_files()
    hours = [h for h, _ in files["temperature"]]
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    # Target grid, shared by every file (all exports use the same source grid).
    with rasterio.open(files["temperature"][0][1]) as src:
        src_crs, src_transform, src_shape = src.crs, src.transform, (src.height, src.width)
        w, s, e, n = transform_bounds(src.crs, "EPSG:4326", *src.bounds)
        lat_c = (s + n) / 2
        res = GROUND_RES_M / math.cos(math.radians(lat_c))  # Mercator metres per pixel
        dst_transform, dst_w, dst_h = calculate_default_transform(
            src.crs, DST_CRS, src.width, src.height, *src.bounds, resolution=res)
    west, north = dst_transform.c, dst_transform.f
    east, south = west + dst_w * res, north - dst_h * res
    lon_w, lat_s, lon_e, lat_n = transform_bounds(DST_CRS, "EPSG:4326", west, south, east, north)
    pixel_area_km2 = (res * math.cos(math.radians(lat_c))) ** 2 / 1e6
    print(f"Grid {dst_w} x {dst_h} at {res:.2f} m (Mercator) ~ {GROUND_RES_M} m ground")

    manifest = {
        "title": "GRASP urban heat model, 2.5 m above ground",
        "date": None,
        "grid": {"width": dst_w, "height": dst_h, "crs": DST_CRS, "west": west,
                 "north": north, "res": res, "pixel_area_km2": pixel_area_km2,
                 "ground_res_m": GROUND_RES_M},
        "bounds_latlon": [[lat_s, lon_w], [lat_n, lon_e]],
        "scale": SCALE, "nodata": NODATA,
        "times": [], "variables": {},
    }

    for var, label in VARIABLES.items():
        entry = {"label": label, "units": "°F", "files": [], "stats": []}
        samples = []
        for i, (hour, path) in enumerate(files[var]):
            with rasterio.open(path) as src:
                if (src.crs, src.transform, (src.height, src.width)) != (src_crs, src_transform, src_shape):
                    raise SystemExit(f"{path.name} is on a different grid")
                arr = src.read(1)
                nd = src.nodata
                valid_time = src.tags().get("valid_time", "")
            dst = np.full((dst_h, dst_w), np.nan, dtype="float32")
            reproject(arr, dst, src_transform=src_transform, src_crs=src_crs, src_nodata=nd,
                      dst_transform=dst_transform, dst_crs=DST_CRS, dst_nodata=np.nan,
                      resampling=Resampling.average)
            del arr

            valid = dst[np.isfinite(dst)]
            q = np.full(dst.shape, NODATA, dtype="<u2")
            ok = np.isfinite(dst)
            q[ok] = np.clip(np.round(dst[ok] / SCALE), 0, NODATA - 1).astype("<u2")
            name = f"{var}_{hour:02d}.bin"
            q.tofile(OUT_DIR / name)

            entry["files"].append(name)
            entry["stats"].append({
                "min": round(float(valid.min()), 2), "max": round(float(valid.max()), 2),
                "mean": round(float(valid.mean()), 2),
                "p95": round(float(np.percentile(valid, 95)), 2),
                "valid_cells": int(valid.size)})
            samples.append(valid[::7])

            if var == "temperature":
                manifest["times"].append({"hour": hour, "valid_time": valid_time})
                if valid_time and not manifest["date"]:
                    manifest["date"] = valid_time.split()[0]
            print(f"  {name}: {valid.size} cells, {valid.min():.1f}-{valid.max():.1f} degF, "
                  f"valid_time '{valid_time}'")

        allv = np.concatenate(samples)
        entry["domain"] = [math.floor(np.percentile(allv, 0.5)), math.ceil(np.percentile(allv, 99.5))]
        manifest["variables"][var] = entry

    # Keep sections added later by build_viewer_wind/city/index.py (wind, city,
    # layers). Per-variable city stats and shared colour scales are recomputed
    # by re-running build_viewer_city.py and build_viewer_index.py.
    old = OUT_DIR / "manifest.json"
    if old.exists():
        prev = json.loads(old.read_text(encoding="utf-8"))
        for k, val in prev.items():
            manifest.setdefault(k, val)
    with open(OUT_DIR / "manifest.json", "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=1, ensure_ascii=False)
    print(f"Wrote {OUT_DIR / 'manifest.json'}")


if __name__ == "__main__":
    main()
