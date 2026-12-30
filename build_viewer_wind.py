"""Add 2.5 m wind (u, v) to the heat viewer's data (viewer/data).

Reads the u/v wind components at the 2.5 m level from each GRASP NetCDF file,
reprojects them onto a coarser copy of the viewer's Web Mercator grid
(5 x the heat-grid cell, ~100 m ground), rotates the vectors from UTM grid
north to true north, and stores them as int16 hundredths of a mph
(-32768 = NoData): one file per time, u plane then v plane. The wind section
is added to the existing manifest.json; run build_viewer_data.py first.

Folders come from paths.local.json (see local_paths.py).

Usage:
    python build_viewer_wind.py [run | nc_dir viewer_data_dir] [height_m]
"""
import json
import math
import sys
from pathlib import Path

import numpy as np
import xarray as xr
from rasterio.crs import CRS
from rasterio.transform import Affine, from_origin
from rasterio.warp import Resampling, reproject, transform

from local_paths import folder, viewer_dir

_ARG = sys.argv[1] if len(sys.argv) > 1 else None
NC_DIR = folder(_ARG, "nc_dir")
if viewer_dir(_ARG):            # run name (or default run): viewer/data/<run>
    OUT_DIR, _REST = viewer_dir(_ARG), sys.argv[2:]
elif len(sys.argv) > 2:         # explicit folders
    OUT_DIR, _REST = Path(sys.argv[2]), sys.argv[3:]
else:
    raise SystemExit("Give the viewer data folder after the NetCDF folder")
HEIGHT_M = float(_REST[0]) if _REST else 2.5
FACTOR = 5                     # wind cell = FACTOR x heat cell
SRC_CRS = CRS.from_epsg(26917)  # NAD83 / UTM 17N
DST_CRS = CRS.from_epsg(3857)
UTM_CM = -81.0                 # zone 17 central meridian
NODATA = -32768


def label(hour: int) -> str:
    h12 = hour % 12 or 12
    return f"{h12}{'PM' if hour >= 12 else 'AM'}"


def main() -> None:
    mpath = OUT_DIR / "manifest.json"
    M = json.loads(mpath.read_text(encoding="utf-8"))
    g = M["grid"]
    res = g["res"] * FACTOR
    w, h = math.ceil(g["width"] / FACTOR), math.ceil(g["height"] / FACTOR)
    dst_transform = from_origin(g["west"], g["north"], res, res)

    # Grid convergence at each wind cell: angle from true north to UTM grid north.
    cols, rows = np.meshgrid(np.arange(w) + 0.5, np.arange(h) + 0.5)
    mx, my = dst_transform * (cols.ravel(), rows.ravel())
    lon, lat = transform(DST_CRS, "EPSG:4326", mx, my)
    lon, lat = np.radians(np.asarray(lon)), np.radians(np.asarray(lat))
    gamma = np.arctan(np.tan(lon - math.radians(UTM_CM)) * np.sin(lat)).reshape(h, w)
    cg, sg = np.cos(gamma), np.sin(gamma)
    print(f"Wind grid {w} x {h}, cell {res:.1f} m (Mercator); "
          f"grid convergence {np.degrees(gamma).min():.2f} to {np.degrees(gamma).max():.2f} deg")

    entry = {"width": w, "height": h, "west": g["west"], "north": g["north"], "res": res,
             "height_m": HEIGHT_M, "units": "mph", "scale": 0.01, "nodata": NODATA,
             "files": [], "stats": []}

    for t in M["times"]:
        # e.g. graspOutBlended3PM.003.nc or joulesBlended3PM.003.nc
        cands = sorted(NC_DIR.glob(f"*Blended{label(t['hour'])}.*.nc"))
        if len(cands) != 1:
            raise SystemExit(f"Expected one *Blended{label(t['hour'])}.*.nc in {NC_DIR}, found {len(cands)}")
        src = cands[0]
        with xr.open_dataset(src) as ds:  # masks the -9999 fill to NaN
            z = ds["zf"].values.astype("float64")
            k = int(np.argmin(np.abs(z - HEIGHT_M)))
            if abs(z[k] - HEIGHT_M) > 1e-3:
                raise SystemExit(f"No {HEIGHT_M} m level in {src.name}: {z.tolist()}")
            u = ds["u"].isel(Nz=k).values.astype("float32")
            v = ds["v"].isel(Nz=k).values.astype("float32")
            x = ds["xf"].values.astype("float64")
            y = ds["yf"].values.astype("float64")
            ct = ds["current_time"].values
        if int(ct[3]) != t["hour"]:
            raise SystemExit(f"{src.name} valid hour {ct[3]} != manifest hour {t['hour']}")

        dx, dy = float(x[1] - x[0]), float(y[1] - y[0])
        if dy > 0:  # rows south -> north; flip to north-up
            u, v = u[::-1], v[::-1]
        src_transform = Affine(dx, 0, x.min() - dx / 2, 0, -abs(dy), y.max() + abs(dy) / 2)

        out = {}
        for name, arr in (("u", u), ("v", v)):
            dst = np.full((h, w), np.nan, dtype="float32")
            reproject(np.ascontiguousarray(arr), dst, src_transform=src_transform, src_crs=SRC_CRS,
                      src_nodata=np.nan, dst_transform=dst_transform, dst_crs=DST_CRS,
                      dst_nodata=np.nan, resampling=Resampling.average)
            out[name] = dst
        del u, v

        # Rotate from grid-relative (east, grid north) to true (east, north).
        ut = out["u"] * cg + out["v"] * sg
        vt = -out["u"] * sg + out["v"] * cg
        ok = np.isfinite(ut) & np.isfinite(vt)
        q = np.full((2, h, w), NODATA, dtype="<i2")
        q[0][ok] = np.clip(np.round(ut[ok] * 100), -32767, 32767)
        q[1][ok] = np.clip(np.round(vt[ok] * 100), -32767, 32767)
        name = f"wind_{t['hour']:02d}.bin"
        q.tofile(OUT_DIR / name)

        spd = np.hypot(ut[ok], vt[ok])
        entry["files"].append(name)
        entry["stats"].append({"mean": round(float(spd.mean()), 2),
                               "median": round(float(np.median(spd)), 2),
                               "p99": round(float(np.percentile(spd, 99)), 2),
                               "max": round(float(spd.max()), 2)})
        print(f"  {name}: level {z[k]:g} m, {ok.sum()} cells, speed median "
              f"{np.median(spd):.2f}, max {spd.max():.2f} mph")

    M["wind"] = entry
    mpath.write_text(json.dumps(M, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"Updated {mpath}")


if __name__ == "__main__":
    main()
