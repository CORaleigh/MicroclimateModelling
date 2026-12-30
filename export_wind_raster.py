"""Export near-surface wind from a GRASP NetCDF file to a 2-band GeoTIFF
for ArcGIS Pro's Vector Field renderer.

    Band 1  Magnitude  wind speed (mph)
    Band 2  Direction  degrees clockwise from grid north that the wind blows
                       TOWARD (i.e. the flow direction; arrows point downwind)

Output is written next to the source file at native resolution (5 m),
north-up, in NAD83 / UTM 17N (EPSG:26917), with -9999 as NoData.

In ArcGIS Pro: Symbology > Vector Field
    Input data type     : Magnitude-Direction
    Magnitude band      : Band_1   Direction band: Band_2
    Data direction type : Geographic
    Reference system    : Oceanographic   (degrees = direction the flow goes TO)

Usage:
    python export_wind_raster.py [path\\to\\file.nc] [height_m]
"""
import sys
from pathlib import Path

import numpy as np
import rasterio
import xarray as xr
from rasterio.enums import Resampling
from rasterio.transform import from_origin

from local_paths import sample_nc

# A NetCDF path, or nothing for the default run's 3 AM file (paths.local.json).
SRC = Path(sys.argv[1]) if len(sys.argv) > 1 else sample_nc(None, "3AM")
HEIGHT_M = float(sys.argv[2]) if len(sys.argv) > 2 else 2.5
CRS = "EPSG:26917"  # NAD83 / UTM zone 17N
NODATA = -9999.0


def cell_size(coord: np.ndarray, name: str) -> float:
    """Return the grid spacing, failing if it is not uniform."""
    d = np.diff(coord.astype("float64"))
    if not np.allclose(d, d[0], atol=1e-3):
        raise ValueError(f"{name} spacing is not uniform (min {d.min()}, max {d.max()})")
    return float(d[0])


def main() -> None:
    with xr.open_dataset(SRC) as ds:
        z = ds["zf"].values.astype("float64")
        k = int(np.argmin(np.abs(z - HEIGHT_M)))
        if abs(z[k] - HEIGHT_M) > 1e-3:
            raise ValueError(f"No level at {HEIGHT_M} m; available heights: {z.tolist()}")

        u = ds["u"].isel(Nz=k).values.astype("float64")  # +east  (mph)
        v = ds["v"].isel(Nz=k).values.astype("float64")  # +north (mph)
        units = ds["u"].attrs.get("units", "")

        x = ds["xf"].values.astype("float64")
        y = ds["yf"].values.astype("float64")
        dx, dy = cell_size(x, "xf"), cell_size(y, "yf")

        t = ds["current_time"].values
        valid_time = f"{t[0]:04d}-{t[1]:02d}-{t[2]:02d} {t[3]:02d}:{t[4]:02d} ET"

    speed = np.hypot(u, v)
    # Flow ("toward") direction, clockwise from grid north, 0-360.
    direction = np.mod(np.degrees(np.arctan2(u, v)), 360.0)

    nodata_mask = ~(np.isfinite(u) & np.isfinite(v))
    bands = np.stack([speed, direction]).astype("float32")
    bands[:, nodata_mask] = NODATA

    # NetCDF rows run south -> north; GeoTIFF rows must run north -> south.
    if dy > 0:
        bands = bands[:, ::-1, :]
    dy = abs(dy)
    west = x.min() - dx / 2
    north = y.max() + dy / 2

    tag = f"{HEIGHT_M:g}".replace(".", "p")
    out = SRC.with_name(f"{SRC.stem}_wind_{tag}m.tif")
    profile = dict(
        driver="GTiff", height=bands.shape[1], width=bands.shape[2], count=2,
        dtype="float32", crs=CRS, transform=from_origin(west, north, dx, dy),
        nodata=NODATA, compress="deflate", predictor=3, tiled=True,
        blockxsize=512, blockysize=512, interleave="band", BIGTIFF="IF_SAFER",
    )
    with rasterio.open(out, "w", **profile) as dst:
        dst.write(bands)
        dst.set_band_description(1, f"Magnitude: wind speed {HEIGHT_M:g} m [{units}]")
        dst.set_band_description(2, "Direction: flow-toward, deg clockwise from grid north")
        dst.update_tags(1, units=units, quantity="wind_speed")
        dst.update_tags(2, units="degree", quantity="wind_to_direction",
                        convention="geographic, oceanographic (toward), grid north")
        dst.update_tags(source_file=str(SRC), height_m=f"{z[k]:g}", valid_time=valid_time)
        # Nearest for overviews: averaging angles (e.g. 350 and 10) gives nonsense.
        dst.build_overviews([2, 4, 8, 16, 32], Resampling.nearest)
        dst.update_tags(ns="rio_overview", resampling="nearest")

    s = speed[~nodata_mask]
    print(f"Wrote {out}")
    print(f"  level index {k} ({z[k]:g} m), size {bands.shape[2]} x {bands.shape[1]}, cell {dx} m")
    print(f"  speed {units}: min {s.min():.2f}, median {np.median(s):.2f}, max {s.max():.2f}; "
          f"nodata cells {int(nodata_mask.sum())}")


if __name__ == "__main__":
    main()
