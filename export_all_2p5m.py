"""Batch-export the 2.5 m temperature, heat index and WBGT fields from every
GRASP NetCDF file (*Blended*.nc) in a folder to GeoTIFFs in an output folder.

Folders come from paths.local.json (see local_paths.py).

Usage:
    python export_all_2p5m.py                     default run
    python export_all_2p5m.py 2025-09-19          a run from paths.local.json
    python export_all_2p5m.py src_dir out_dir     explicit folders
"""
import sys
from pathlib import Path

from export_temperature_raster import export_variable
from local_paths import folder, run_id

VARIABLES = ["temperature", "heat_index", "wbgt"]
SRC_DIR = OUT_DIR = None


def main() -> None:
    global SRC_DIR, OUT_DIR
    arg = sys.argv[1] if len(sys.argv) > 1 else None
    SRC_DIR = folder(arg, "nc_dir")
    if len(sys.argv) > 2:
        OUT_DIR = Path(sys.argv[2])
    elif run_id(arg):
        OUT_DIR = folder(arg, "tif_dir")
    else:
        raise SystemExit("Give an output folder after the source folder")
    # Model runs are named e.g. graspOutBlended3PM.003.nc or joulesBlended3PM.003.nc.
    sources = sorted(SRC_DIR.glob("*Blended*.nc"))
    if not sources:
        raise SystemExit(f"No *Blended*.nc files found in {SRC_DIR}")
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    failures = []
    for src in sources:
        for var in VARIABLES:
            try:
                export_variable(src, var, OUT_DIR)
            except Exception as exc:  # keep going; report at the end
                failures.append((src.name, var, exc))
                print(f"FAILED {src.name} {var}: {exc}")

    print(f"\n{len(sources) * len(VARIABLES) - len(failures)} of "
          f"{len(sources) * len(VARIABLES)} rasters written to {OUT_DIR}")
    if failures:
        sys.exit(1)


if __name__ == "__main__":
    main()
