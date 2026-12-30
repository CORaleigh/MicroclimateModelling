"""Machine-specific folders for the build scripts.

Folder locations live in paths.local.json next to this file. That file is not
committed (see .gitignore); copy paths.example.json to paths.local.json and
edit it for your machine:

    {
      "default_run": "2025-06-24",
      "runs": {
        "2025-06-24": {"nc_dir": "D:\\model\\run1", "tif_dir": "D:\\model\\run1_output"}
      }
    }

  nc_dir   folder with the model NetCDF files (*Blended*.nc)
  tif_dir  folder for the 2.5 m GeoTIFFs written by export_all_2p5m.py

Scripts accept a run name (e.g. 2025-09-19), an explicit path, or nothing
(the default run). A run's viewer data goes in viewer/data/<run name>.
"""
import json
from pathlib import Path

ROOT = Path(__file__).parent
CONFIG = ROOT / "paths.local.json"
EXAMPLE = ROOT / "paths.example.json"
VIEWER_DATA = ROOT / "viewer" / "data"


def _config() -> dict:
    if not CONFIG.exists():
        raise SystemExit(f"Missing {CONFIG.name}. Copy {EXAMPLE.name} to {CONFIG.name} and set your "
                         "folders, or pass the folders as arguments.")
    try:
        cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        raise SystemExit(f"{CONFIG.name} is not valid JSON: {e}") from None
    if not isinstance(cfg.get("runs"), dict) or not cfg["runs"]:
        raise SystemExit(f'{CONFIG.name} needs a "runs" section; see {EXAMPLE.name}')
    return cfg


def runs() -> dict:
    return _config()["runs"]


def run_id(arg=None):
    """The run named by `arg`, the default run if `arg` is None, or None if `arg` is a path."""
    if arg is None:
        cfg = _config()
        rid = cfg.get("default_run") or next(iter(cfg["runs"]))
        if rid not in cfg["runs"]:
            raise SystemExit(f'default_run "{rid}" is not listed under "runs" in {CONFIG.name}')
        return rid
    if CONFIG.exists() and arg in runs():
        return arg
    return None


def folder(arg, key: str) -> Path:
    """`arg` as a path, or the `key` folder of the run it names (default run if None)."""
    rid = run_id(arg)
    if rid is None:
        return Path(arg)
    value = runs()[rid].get(key)
    if not value:
        raise SystemExit(f'Run "{rid}" in {CONFIG.name} has no "{key}" folder')
    return Path(value)


def viewer_dir(arg) -> Path:
    """viewer/data/<run> for a run name (or the default run); None for an explicit path."""
    rid = run_id(arg)
    return VIEWER_DATA / rid if rid else None


def sample_nc(arg=None, hour_label: str = "3PM") -> Path:
    """One model file of a run, e.g. the 3 PM NetCDF, for the single-file tools."""
    d = folder(arg, "nc_dir")
    hits = sorted(d.glob(f"*Blended{hour_label}.*.nc"))
    if not hits:
        raise SystemExit(f"No *Blended{hour_label}.*.nc file in {d}")
    return hits[0]
