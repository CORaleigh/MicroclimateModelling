"""Export the 2.5 m air temperature field from a GRASP NetCDF file to a GeoTIFF.

Output is written next to the source file at native resolution (5 m),
north-up, in NAD83 / UTM 17N (EPSG:26917), with -9999 as NoData.

Usage:
    python export_temperature_raster.py [path\\to\\file.nc] [variable]
"""
import sys
from pathlib import Path

import numpy as np
import rasterio
import xarray as xr
from rasterio.transform import from_origin

CRS = "EPSG:26917"  # NAD83 / UTM zone 17N
NODATA = -9999.0


def cell_size(coord: np.ndarray, name: str) -> float:
    """Return the grid spacing, failing if it is not uniform."""
    d = np.diff(coord.astype("float64"))
    if not np.allclose(d, d[0], atol=1e-3):
        raise ValueError(f"{name} spacing is not uniform (min {d.min()}, max {d.max()})")
    return float(d[0])


def export_variable(src, var: str, out_dir=None) -> Path:
    """Write 2-D (Ny, Nx) variable `var` from NetCDF `src` to a GeoTIFF.

    The GeoTIFF goes in `out_dir` if given, otherwise beside the source file.
    """
    SRC, VAR = Path(src), var
    with xr.open_dataset(SRC, mask_and_scale=False) as ds:
        da = ds[VAR]
        if da.dims != ("Ny", "Nx"):
            raise ValueError(f"{VAR} has dims {da.dims}; expected ('Ny', 'Nx')")

        x = ds["xf"].values.astype("float64")  # cell centres, west -> east
        y = ds["yf"].values.astype("float64")  # cell centres, south -> north
        dx, dy = cell_size(x, "xf"), cell_size(y, "yf")

        data = da.values.astype("float32")
        data[~np.isfinite(data)] = NODATA

        # NetCDF rows run south -> north; GeoTIFF rows must run north -> south.
        if dy > 0:
            data = np.flipud(data)
        dy = abs(dy)

        # Upper-left corner of the upper-left cell (coords are cell centres).
        west = x.min() - dx / 2
        north = y.max() + dy / 2
        transform = from_origin(west, north, dx, dy)

        units = da.attrs.get("units", "")
        long_name = da.attrs.get("long_name", VAR)
        t = ds["current_time"].values  # [Y, M, D, h, m, s, ...]
        valid_time = f"{t[0]:04d}-{t[1]:02d}-{t[2]:02d} {t[3]:02d}:{t[4]:02d} ET"

    out_name = f"{SRC.stem}_{VAR}_2p5m.tif"
    out = Path(out_dir) / out_name if out_dir else SRC.with_name(out_name)
    profile = dict(
        driver="GTiff", height=data.shape[0], width=data.shape[1], count=1,
        dtype="float32", crs=CRS, transform=transform, nodata=NODATA,
        compress="deflate", predictor=3, tiled=True, blockxsize=512, blockysize=512,
        BIGTIFF="IF_SAFER",
    )
    with rasterio.open(out, "w", **profile) as dst:
        dst.write(data, 1)
        dst.set_band_description(1, f"{long_name} [{units}]")
        dst.update_tags(1, units=units, long_name=long_name, source_variable=VAR)
        dst.update_tags(source_file=str(SRC), valid_time=valid_time)
        dst.build_overviews([2, 4, 8, 16, 32], rasterio.enums.Resampling.average)
        dst.update_tags(ns="rio_overview", resampling="average")

    valid = data[data != NODATA]
    print(f"Wrote {out}")
    print(f"  size {data.shape[1]} x {data.shape[0]}, cell {dx} m, CRS {CRS}")
    print(f"  extent W {west:.2f} N {north:.2f} E {west + dx*data.shape[1]:.2f} S {north - dy*data.shape[0]:.2f}")
    print(f"  {units}: min {valid.min():.2f}, max {valid.max():.2f}, mean {valid.mean():.2f}; "
          f"nodata cells {data.size - valid.size}")
    return out


def default_src() -> Path:
    """The default run's 3 PM file (folders from paths.local.json)."""
    from local_paths import sample_nc
    return sample_nc(None, "3PM")


def main() -> None:
    src = sys.argv[1] if len(sys.argv) > 1 else default_src()
    var = sys.argv[2] if len(sys.argv) > 2 else "temperature"
    export_variable(src, var)


if __name__ == "__main__":
    main()
