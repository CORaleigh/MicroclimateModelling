import sys

import xarray as xr

from local_paths import sample_nc

# A NetCDF path, or nothing for the default run's 3 PM file (paths.local.json).
ds = xr.open_dataset(sys.argv[1] if len(sys.argv) > 1 else sample_nc(None, "3PM"))
print(ds)          # dims, coords, variables, attributes

import numpy as np
print(ds.xf.values[[0,1,-1]], ds.yf.values[[0,1,-1]])
print("cell size:", float(np.diff(ds.xf.values)[0]))
print("zf:", ds.zf.values)
print(float(ds.temperature.min()), float(ds.temperature.max()))

print(ds.yf.values[[0, 1, -1]])


import numpy as np
CRS = "EPSG:26917"              # NAD83 / UTM 17N
ORIGIN_X, ORIGIN_Y = 0.0, 0.0 
print(ds.xf.values[[0, 1, -1]])
print(ds.yf.values[[0, 1, -1]])

print("dx:", float(np.diff(ds.xf.values)[0]), " dy:", float(np.diff(ds.yf.values)[0]))