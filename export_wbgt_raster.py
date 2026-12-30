"""Export the 2.5 m Wet Bulb Globe Temperature (WBGT, degF) from a GRASP NetCDF
file to a GeoTIFF.

Output is written next to the source file at native resolution (5 m),
north-up, in NAD83 / UTM 17N (EPSG:26917), with -9999 as NoData:
    <source>_wbgt_2p5m.tif

Usage:
    python export_wbgt_raster.py [path\\to\\file.nc ...]
"""
import sys

from export_temperature_raster import default_src, export_variable

if __name__ == "__main__":
    for src in sys.argv[1:] or [default_src()]:
        export_variable(src, "wbgt")
