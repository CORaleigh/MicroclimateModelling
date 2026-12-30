"""List the model dates available to the heat viewers and give every date the
same colour scale per variable, so a colour means the same degF on every day.

Reads viewer/data/<YYYY-MM-DD>/manifest.json and writes:
  viewer/data/datasets.json   [{id, dir, date, label}, ...] plus the default id
  each manifest's variables[v].domain = union of the per-date domains
    (the date's own domain is kept as variables[v].domain_own)

Run after build_viewer_city.py, and again whenever a date is added or rebuilt.

Usage:
    python build_viewer_index.py [default_date]
"""
import json
import sys
from datetime import date as Date
from pathlib import Path

DATA = Path(__file__).parent / "viewer" / "data"

# Dates kept on disk but not offered in the viewers for now. Remove an entry
# and re-run this script to bring it back.
HIDDEN = {"2025-09-19"}

# Dates whose frames the viewers read live from a secured ArcGIS tiled image
# service (after City ArcGIS sign-in) instead of the local .bin files. The
# local files stay as an offline fallback ("Use local copy" on the loader).
#   level      tile level for the heat variables (3 = 20 m)
#   windLevel  tile level for the 2.5 m wind (2 = 40 m, averaged 3 x 3)
LIVE_SOURCES = {
    "2025-06-24": {
        "type": "arcgis-imageserver",
        "label": "City ArcGIS image service",
        "url": "https://tiledimageservices.arcgis.com/v400IkDOw1ad7Yad/arcgis/rest/services/"
               "Raleigh_Urban_Heat_and_Wind_Simulation_2025_June25/ImageServer",
        "level": 3,
        "windLevel": 2,
    },
}


def main() -> None:
    dirs = sorted(p.parent for p in DATA.glob("*/manifest.json") if p.parent.name not in HIDDEN)
    if HIDDEN:
        print(f"Hidden (data kept): {', '.join(sorted(HIDDEN))}")
    if not dirs:
        raise SystemExit(f"No <date>/manifest.json folders in {DATA}")
    manifests = {d: json.loads((d / "manifest.json").read_text(encoding="utf-8")) for d in dirs}

    # Shared colour domain per variable.
    shared = {}
    for M in manifests.values():
        for v, e in M["variables"].items():
            e.setdefault("domain_own", e["domain"])
            lo, hi = e["domain_own"]
            a, b = shared.get(v, (lo, hi))
            shared[v] = (min(a, lo), max(b, hi))
    for d, M in manifests.items():
        for v, e in M["variables"].items():
            e["domain"] = list(shared[v])
        (d / "manifest.json").write_text(json.dumps(M, indent=1, ensure_ascii=False), encoding="utf-8")

    datasets = []
    for d, M in manifests.items():
        iso = M.get("date") or d.name
        y, m, day = map(int, iso.split("-"))
        label = Date(y, m, day).strftime("%b %d, %Y").replace(" 0", " ")
        entry = {"id": d.name, "dir": d.name, "date": iso, "label": label}
        if d.name in LIVE_SOURCES:
            entry["source"] = LIVE_SOURCES[d.name]
        datasets.append(entry)
        print(f"{d.name}: {label}, {len(M['times'])} times, "
              + ", ".join(f"{v} {e['domain_own']}" for v, e in M["variables"].items()))
    ids = [x["id"] for x in datasets]
    default = sys.argv[1] if len(sys.argv) > 1 else ids[0]
    if default not in ids:
        raise SystemExit(f"default {default!r} not in {ids}")
    (DATA / "datasets.json").write_text(json.dumps({"default": default, "datasets": datasets}, indent=1),
                                        encoding="utf-8")
    print("Shared colour domains: " + ", ".join(f"{v} {list(r)}" for v, r in shared.items()))
    print(f"Wrote {DATA / 'datasets.json'} (default {default})")


if __name__ == "__main__":
    main()
