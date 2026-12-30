/* Urban Heat Timelapse: animates the Joules 2.5 m temperature, heat index and
 * WBGT grids prepared by build_viewer_data.py. */
(() => {
  'use strict';

  // ---------- constants ----------
  const ND = 65535;          // NoData in the uint16 grids
  const LUT_N = 2000;        // color / histogram bins: tenths of a degree, 0-199.9 F
  // Variables, color ramp and risk categories are shared with the 3D viewer.
  const {
    VAR_ORDER, VAR_SHORT, VAR_DESC, LINE_COLORS, CATEGORIES, OUTSIDE_ALPHA,
    clamp, hexToRgb, rampColor, categoryOf,
  } = window.HeatCore;

  const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
  const BASEMAPS = {
    dark: {
      url: `${ESRI}/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}`,
      labels: `${ESRI}/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`,
      native: 16,
      attr: 'Basemap &copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
    },
    light: {
      url: `${ESRI}/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}`,
      labels: `${ESRI}/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}`,
      native: 16,
      attr: 'Basemap &copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
    },
    satellite: {
      url: `${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`,
      labels: `${ESRI}/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}`,
      native: 19,
      attr: 'Imagery &copy; Esri, Maxar, Earthstar Geographics',
    },
  };

  // ---------- state ----------
  const state = {
    dataset: null, variable: 'heat_index', T: 15, playing: false, speed: 1, smooth: true,
    mode: 'continuous', opacity: 0.8, basemap: 'dark', labels: true, crisp: false,
    theme: 'dark', pin: null, wind: true,
    fgBuildings: true, fgImpervious: false, fgOpacity: 0.8, cityLine: true,
  };

  let M, W, H, HOURS, H0, HN;
  let DATASETS = null;       // datasets.json: { default, datasets: [{ id, dir, date, label }] }
  let BASE = 'data/';        // folder of the selected model date
  let DS = null;             // the selected datasets.json entry
  const data = {};
  let map, overlay, baseLayer, labelLayer, pinMarker;
  let canvas, ctx, img, px;
  const hist = new Uint32Array(LUT_N);          // 0.1 degF bins: color, legend chart
  const fineHist = new Uint32Array(LUT_N * 10); // 0.01 degF bins: 95th percentile
  let frameStats = null;
  let hover = null;          // { idx, x, y }
  const lutCache = new Map();
  let cityMask = null;       // Uint8Array on the heat grid, 1 = inside city limits
  let cityRings = null;      // city-limits outline, [[lon, lat], ...] rings
  const fgLayers = {};       // figure-ground layers by name (live feature services)
  const FG_STYLE = {
    buildings: { fill: '#18181b', alpha: 0.92, minZoom: 15 },
    impervious: { fill: '#7a7f8a', alpha: 0.6, minZoom: 16 },
  };

  const $ = (s) => document.querySelector(s);
  const fmt = (v, d = 1) => (v == null || !isFinite(v) ? '–' : v.toFixed(d));
  const deg = (v, d = 1) => (v == null ? '–' : `${fmt(v, d)}°F`);

  // ---------- color ----------
  const effMode = () => (CATEGORIES[state.variable] ? state.mode : 'continuous');

  function getLut(v, mode) {
    const key = `${v}|${mode}`;
    if (lutCache.has(key)) return lutCache.get(key);
    const [lo, hi] = M.variables[v].domain;
    const lut = new Uint32Array(LUT_N);
    for (let i = 0; i < LUT_N; i++) {
      const val = i / 10;
      const rgb = mode === 'categories' ? hexToRgb(categoryOf(v, val).color) : rampColor((val - lo) / (hi - lo));
      lut[i] = (255 << 24) | (rgb[2] << 16) | (rgb[1] << 8) | rgb[0];
    }
    lutCache.set(key, lut);
    return lut;
  }
  const lutCss = (c) => `rgb(${c & 255},${(c >> 8) & 255},${(c >> 16) & 255})`;

  // ---------- time ----------
  function frameAt(T) {
    const n = HOURS.length;
    if (!state.smooth) {
      let best = 0;
      for (let i = 1; i < n; i++) if (Math.abs(HOURS[i] - T) < Math.abs(HOURS[best] - T)) best = i;
      return { i: best, j: best, t: 0 };
    }
    if (T <= H0) return { i: 0, j: 0, t: 0 };
    if (T >= HN) return { i: n - 1, j: n - 1, t: 0 };
    for (let i = 0; i < n - 1; i++) {
      if (T >= HOURS[i] && T <= HOURS[i + 1]) {
        const t = (T - HOURS[i]) / (HOURS[i + 1] - HOURS[i]);
        if (t < 1e-4) return { i, j: i, t: 0 };
        if (t > 1 - 1e-4) return { i: i + 1, j: i + 1, t: 0 };
        return { i, j: i + 1, t };
      }
    }
    return { i: 0, j: 0, t: 0 };
  }
  function fmtHour(h) {
    let hh = Math.floor(h + 1e-6), mm = Math.round((h - hh) * 60);
    if (mm === 60) { hh += 1; mm = 0; }
    const ap = hh % 24 >= 12 ? 'PM' : 'AM';
    const h12 = hh % 12 === 0 ? 12 : hh % 12;
    return `${h12}:${String(mm).padStart(2, '0')} ${ap}`;
  }
  const shortHour = (h) => `${h % 12 === 0 ? 12 : h % 12} ${h >= 12 ? 'PM' : 'AM'}`;

  function valueAt(v, idx, T) {
    const f = frameAt(T), a = data[v][f.i][idx];
    if (f.t === 0) return a === ND ? null : a / 100;
    const b = data[v][f.j][idx];
    if (a === ND || b === ND) return null;
    return (a + (b - a) * f.t) / 100;
  }

  // ---------- loading ----------
  async function load() {
    const msg = $('#loader-msg');
    try {
      // One folder per model date, listed in datasets.json. Fall back to a
      // single manifest in data/ (older layout).
      const ri = await fetch('data/datasets.json', { cache: 'no-cache' });
      if (ri.ok) {
        DATASETS = await ri.json();
        const ds = DATASETS.datasets.find((x) => x.id === state.dataset) ||
          DATASETS.datasets.find((x) => x.id === DATASETS.default) || DATASETS.datasets[0];
        state.dataset = ds.id;
        BASE = `data/${ds.dir}/`;
        DS = ds;
      }
      const r = await fetch(`${BASE}manifest.json`, { cache: 'no-cache' });
      if (!r.ok) throw new Error(`manifest.json: HTTP ${r.status}`);
      M = await r.json();
    } catch (e) {
      msg.classList.add('error');
      msg.textContent = 'Could not load the model data.\n\n' +
        'Open this page through a local web server rather than as a file, e.g.\n' +
        'python -m http.server 8000 --bind 127.0.0.1 -d viewer\n\n' + `(${e.message})`;
      throw e;
    }
    W = M.grid.width; H = M.grid.height;
    HOURS = M.times.map((t) => t.hour); H0 = HOURS[0]; HN = HOURS[HOURS.length - 1];
    if (liveSource()) return loadLive();

    const jobs = [];
    if (M.city) {
      jobs.push(fetch(`${BASE}${M.city.mask}`).then((r) => {
        if (!r.ok) throw new Error(`${M.city.mask}: HTTP ${r.status}`);
        return r.arrayBuffer();
      }).then((buf) => {
        if (buf.byteLength !== W * H) throw new Error(`${M.city.mask}: unexpected size ${buf.byteLength}`);
        cityMask = new Uint8Array(buf);
      }));
      jobs.push(fetch(`${BASE}${M.city.outline}`).then((r) => r.json()).then((j) => { cityRings = j.rings; }));
    }
    let done = 0;
    const total = VAR_ORDER.length * HOURS.length + (M.wind ? M.wind.files.length : 0);
    if (M.wind) {
      windData = new Array(M.wind.files.length);
      M.wind.files.forEach((file, i) => {
        jobs.push(fetch(`${BASE}${file}`).then((res) => {
          if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
          return res.arrayBuffer();
        }).then((buf) => {
          if (buf.byteLength !== M.wind.width * M.wind.height * 4) throw new Error(`${file}: unexpected size ${buf.byteLength}`);
          windData[i] = new Int16Array(buf);
          done++;
          $('#loader-bar').style.width = `${(done / total) * 100}%`;
          msg.textContent = `Loading model frames… ${done} / ${total}`;
        }));
      });
    }
    for (const v of VAR_ORDER) {
      data[v] = new Array(HOURS.length);
      M.variables[v].files.forEach((file, i) => {
        jobs.push(fetch(`${BASE}${file}`).then((res) => {
          if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
          return res.arrayBuffer();
        }).then((buf) => {
          if (buf.byteLength !== W * H * 2) throw new Error(`${file}: unexpected size ${buf.byteLength}`);
          data[v][i] = new Uint16Array(buf);
          done++;
          $('#loader-bar').style.width = `${(done / total) * 100}%`;
          msg.textContent = `Loading model frames… ${done} / ${total}`;
        }));
      });
    }
    try {
      await Promise.all(jobs);
    } catch (e) {
      msg.classList.add('error');
      msg.textContent = `Failed to load data: ${e.message}`;
      throw e;
    }
  }

  // ---------- live source (secured ArcGIS image service) ----------
  /** The selected date's live source, unless the user chose the local copy. */
  function liveSource() {
    const s = DS && DS.source;
    return s && s.type === 'arcgis-imageserver' && !state.local && window.HeatLive ? s : null;
  }
  async function loadCity() {
    if (!M.city) return;
    const [mask, outline] = await Promise.all([
      fetch(`${BASE}${M.city.mask}`).then((r) => {
        if (!r.ok) throw new Error(`${M.city.mask}: HTTP ${r.status}`);
        return r.arrayBuffer();
      }),
      fetch(`${BASE}${M.city.outline}`).then((r) => r.json()),
    ]);
    if (mask.byteLength !== W * H) throw new Error(`${M.city.mask}: unexpected size ${mask.byteLength}`);
    cityMask = new Uint8Array(mask);
    cityRings = outline.rings;
  }
  async function loadLive() {
    const msg = $('#loader-msg');
    try {
      await loadCity();
    } catch (e) {
      msg.classList.add('error');
      msg.textContent = `Failed to load data: ${e.message}`;
      throw e;
    }
    const src = liveSource();
    const res = await window.HeatLive.loadWithUi(src, M, VAR_ORDER, window.HEAT_CONFIG || {}, {
      msg, bar: $('#loader-bar'), actions: $('#loader-actions'),
      primary: $('#btn-signin'), local: $('#btn-local'),
      datasetLabel: DS.label, onLocal: () => setLocal(true),
    });
    Object.assign(data, res.data);
    windData = res.wind;
    // Statistics come from the frames just read, so they match what is drawn.
    for (const v of VAR_ORDER) {
      M.variables[v].stats = res.data[v].map((q) => window.HeatLive.frameStats(q));
      if (cityMask) M.variables[v].stats_city = res.data[v].map((q) => window.HeatLive.frameStats(q, cityMask));
    }
  }
  /** Switch between the live service and the local copy (reloads the frames). */
  function setLocal(on) {
    state.local = on;
    const p = map ? hashParams() : new URLSearchParams(location.hash.slice(1));
    if (on) p.set('src', 'local'); else p.delete('src');
    clearTimeout(hashTimer);
    history.replaceState(null, '', `#${p}`);
    location.reload();
  }
  function sourceNote() {
    const el = $('#source-note');
    if (!el) return;
    const s = DS && DS.source;
    el.innerHTML = '';
    if (!s) { el.hidden = true; return; }
    el.hidden = false;
    const live = !!liveSource();
    el.append(live ? `Data: ${s.label} (live)` : 'Data: local copy · ');
    if (!live) {
      const b = document.createElement('button');
      b.className = 'link';
      b.textContent = `Use ${s.label}`;
      b.onclick = () => setLocal(false);
      el.append(b);
    }
  }

  // ---------- map ----------
  const CanvasOverlay = L.ImageOverlay.extend({
    _initImage() {
      const c = (this._image = this._url);
      L.DomUtil.addClass(c, 'leaflet-image-layer');
      if (this._zoomAnimated) L.DomUtil.addClass(c, 'leaflet-zoom-animated');
      if (this.options.className) L.DomUtil.addClass(c, this.options.className);
      c.onselectstart = L.Util.falseFn;
      c.onmousemove = L.Util.falseFn;
    },
  });

  function initMap() {
    map = L.map('map', { zoomControl: false, minZoom: 9, maxZoom: 18 });
    L.control.zoom({ position: 'topright' }).addTo(map);
    L.control.scale({ position: 'topright', imperial: true, metric: true }).addTo(map);
    map.createPane('labels');
    map.getPane('labels').style.zIndex = 450;
    map.getPane('labels').style.pointerEvents = 'none';

    const b = M.bounds_latlon;
    const bounds = L.latLngBounds(b[0], b[1]);
    map.setMaxBounds(bounds.pad(0.6));

    canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    ctx = canvas.getContext('2d');
    img = ctx.createImageData(W, H);
    px = new Uint32Array(img.data.buffer);
    overlay = new CanvasOverlay(canvas, bounds, { opacity: state.opacity, className: 'heat-layer' }).addTo(map);

    // Figure-ground: read live from the City's feature services (esri-leaflet),
    // drawn above the heat layer and below the wind and labels. They load only
    // when zoomed in, because the services hold hundreds of thousands of shapes.
    [['impervious', 410], ['buildings', 415]].forEach(([name, z]) => {
      const specs = M.layers && M.layers[name];
      if (!specs || !L.esri) return;
      const pane = `fg-${name}`, st = FG_STYLE[name];
      map.createPane(pane);
      map.getPane(pane).style.zIndex = z;
      map.getPane(pane).style.pointerEvents = 'none';
      const renderer = L.canvas({ pane, padding: 0.3 });
      fgLayers[name] = L.layerGroup(specs.map((s) => L.esri.featureLayer({
        url: s.url, where: s.where, fields: ['OBJECTID'], pane, renderer, interactive: false,
        minZoom: st.minZoom, simplifyFactor: 0.35, precision: 6,
        attribution: 'Planimetrics &copy; City of Raleigh',
        style: () => ({ stroke: false, fill: true, fillColor: st.fill, fillOpacity: st.alpha }),
      })));
    });
    map.on('zoomend', updateFgNote);
    if (cityRings) {
      map.createPane('cityline');
      map.getPane('cityline').style.zIndex = 440;
      map.getPane('cityline').style.pointerEvents = 'none';
      fgLayers.city = L.polygon(cityRings.map((r) => r.map(([lon, lat]) => [lat, lon])), {
        pane: 'cityline', interactive: false, fill: false, color: '#ffffff', weight: 1.6,
        opacity: 0.85, dashArray: '6 4', className: 'city-line',
      });
    }
    applyFigureGround();

    setBasemap(state.basemap);
    if (!state.view) fitData();
    else map.setView(state.view.center, state.view.zoom);

    map.on('mousemove', (e) => {
      const idx = pixelIndex(e.latlng);
      if (idx < 0) return hideTip();
      hover = { idx, latlng: e.latlng, x: e.originalEvent.clientX, y: e.originalEvent.clientY };
      updateTip();
    });
    map.on('mouseout', hideTip);
    map.on('click', (e) => {
      const idx = pixelIndex(e.latlng);
      if (idx >= 0) setPin(e.latlng);
    });
    map.on('moveend', saveHash);
  }

  function fitData() {
    const wide = window.innerWidth > 900;
    map.fitBounds(L.latLngBounds(M.bounds_latlon[0], M.bounds_latlon[1]), {
      paddingTopLeft: wide ? [372, 16] : [16, 16],
      paddingBottomRight: wide ? [16, 120] : [16, 200],
    });
  }

  function setBasemap(name) {
    state.basemap = name;
    const bm = BASEMAPS[name];
    if (baseLayer) map.removeLayer(baseLayer);
    if (labelLayer) map.removeLayer(labelLayer);
    baseLayer = L.tileLayer(bm.url, { attribution: bm.attr, maxNativeZoom: bm.native, maxZoom: 19 }).addTo(map);
    labelLayer = L.tileLayer(bm.labels, { pane: state.labels ? 'labels' : 'tilePane', maxNativeZoom: bm.native, maxZoom: 19, zIndex: 5 }).addTo(map);
    markSeg('#seg-base', 'base', name);
    saveHash();
  }

  function applyFigureGround() {
    for (const [name, on] of [['buildings', state.fgBuildings], ['impervious', state.fgImpervious], ['city', state.cityLine]]) {
      const lyr = fgLayers[name];
      if (!lyr) continue;
      if (on && !map.hasLayer(lyr)) lyr.addTo(map);
      if (!on && map.hasLayer(lyr)) map.removeLayer(lyr);
      const pane = map.getPane(`fg-${name}`);
      if (pane) pane.style.opacity = state.fgOpacity;
    }
    updateFgNote();
  }

  function updateFgNote() {
    const el = document.getElementById('fg-note');
    if (!el || !map) return;
    const z = map.getZoom(), need = [];
    if (state.fgBuildings && fgLayers.buildings && z < FG_STYLE.buildings.minZoom) need.push(`buildings from zoom ${FG_STYLE.buildings.minZoom}`);
    if (state.fgImpervious && fgLayers.impervious && z < FG_STYLE.impervious.minZoom) need.push(`impervious from zoom ${FG_STYLE.impervious.minZoom}`);
    el.textContent = need.length ? `Zoom in to see ${need.join(' and ')} (now ${Math.round(z)}).` : '';
  }

  const insideCity = (idx) => !cityMask || cityMask[idx] === 1;

  function pixelIndex(latlng) {
    const p = L.CRS.EPSG3857.project(latlng);
    const col = Math.floor((p.x - M.grid.west) / M.grid.res);
    const row = Math.floor((M.grid.north - p.y) / M.grid.res);
    if (col < 0 || row < 0 || col >= W || row >= H) return -1;
    return row * W + col;
  }

  // ---------- render ----------
  let renderQueued = false;
  function requestRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => { renderQueued = false; render(); });
  }

  function render() {
    const v = state.variable;
    const f = frameAt(state.T);
    const A = data[v][f.i], B = data[v][f.j], t = f.t;
    const lut = getLut(v, effMode());
    const N = A.length;
    hist.fill(0);
    fineHist.fill(0);
    // min / max / sum are exact (hundredths of a degree); the 95th percentile
    // comes from a 0.01 degF histogram, so it is within 0.005 degF of exact.
    const FN = fineHist.length;
    // Cells outside the city limits are drawn faint and left out of the stats.
    const cm = cityMask, DIM = OUTSIDE_ALPHA << 24;
    let sum = 0, cnt = 0, qmin = Infinity, qmax = -Infinity;
    if (t === 0) {
      for (let k = 0; k < N; k++) {
        const a = A[k];
        if (a === ND) { px[k] = 0; continue; }
        let li = (a * 0.1) | 0;
        if (li >= LUT_N) li = LUT_N - 1;
        if (cm && !cm[k]) { px[k] = (lut[li] & 0xffffff) | DIM; continue; }
        px[k] = lut[li]; hist[li]++; sum += a; cnt++;
        fineHist[a < FN ? a : FN - 1]++;
        if (a < qmin) qmin = a;
        if (a > qmax) qmax = a;
      }
    } else {
      const u = 1 - t;
      for (let k = 0; k < N; k++) {
        const a = A[k], b = B[k];
        if (a === ND || b === ND) { px[k] = 0; continue; }
        const q = a * u + b * t;
        let li = (q * 0.1) | 0;
        if (li >= LUT_N) li = LUT_N - 1;
        if (cm && !cm[k]) { px[k] = (lut[li] & 0xffffff) | DIM; continue; }
        px[k] = lut[li]; hist[li]++; sum += q; cnt++;
        const fi = q | 0;
        fineHist[fi < FN ? fi : FN - 1]++;
        if (q < qmin) qmin = q;
        if (q > qmax) qmax = q;
      }
    }
    ctx.putImageData(img, 0, 0);

    // 95th and 99.9th percentiles: snapshot values are whole hundredths, so the
    // bin value is exact; for blended frames take the bin centre. Clamped to the
    // true range. The 99.9th percentile stands in for the max, which is a single
    // cell and is dominated by model artifacts in this data.
    let p95 = null, p999 = null, acc = 0;
    const t95 = cnt * 0.95, t999 = cnt * 0.999;
    const binVal = (i) => Math.min(qmax, Math.max(qmin, t === 0 ? i : i + 0.5)) / 100;
    for (let i = 0; i < FN && cnt; i++) {
      if (!fineHist[i]) continue;
      acc += fineHist[i];
      if (p95 == null && acc >= t95) p95 = binVal(i);
      if (acc >= t999) { p999 = binVal(i); break; }
    }
    frameStats = {
      cnt, f, p95, p999,
      mean: cnt ? sum / cnt / 100 : null,
      min: cnt ? qmin / 100 : null,
      max: cnt ? qmax / 100 : null,
    };

    updateReadouts();
    drawHist();
    updateCategories();
    if (hover) updateTip();
    if (state.pin) updateProfileCursor();
  }

  // ---------- panel ----------
  function buildVarSeg() {
    const seg = $('#seg-var');
    seg.innerHTML = '';
    VAR_ORDER.forEach((v, i) => {
      const b = document.createElement('button');
      b.dataset.var = v;
      b.setAttribute('role', 'radio');
      b.title = `${M.variables[v].label} (${i + 1})`;
      b.textContent = VAR_SHORT[v];
      b.onclick = () => setVariable(v);
      seg.appendChild(b);
    });
  }

  function markSeg(sel, key, val) {
    document.querySelectorAll(`${sel} button`).forEach((b) =>
      b.setAttribute('aria-checked', String(b.dataset[key] === String(val))));
  }

  function setVariable(v) {
    state.variable = v;
    markSeg('#seg-var', 'var', v);
    $('#var-desc').textContent = VAR_DESC[v];
    const catBtn = document.querySelector('#seg-mode [data-mode="categories"]');
    catBtn.disabled = !CATEGORIES[v];
    catBtn.title = CATEGORIES[v] ? 'Color by risk category' : 'No risk categories for air temperature';
    markSeg('#seg-mode', 'mode', effMode());
    drawRamp();
    drawSpark();
    if (state.pin) drawProfile();
    requestRender();
    saveHash();
  }

  function setMode(mode) {
    state.mode = mode;
    markSeg('#seg-mode', 'mode', effMode());
    drawRamp();
    requestRender();
    saveHash();
  }

  function drawRamp() {
    const v = state.variable, [lo, hi] = M.variables[v].domain, mode = effMode();
    const ramp = $('#ramp'), ticks = $('#ramp-ticks'), list = $('#cat-list');
    const pos = (x) => clamp((x - lo) / (hi - lo), 0, 1) * 100;
    if (mode === 'categories') {
      const stops = [];
      for (const c of CATEGORIES[v]) {
        const a = pos(Math.max(c.lo, lo)), b = pos(Math.min(c.hi, hi));
        if (b <= a) continue;
        stops.push(`${c.color} ${a}%`, `${c.color} ${b}%`);
      }
      ramp.style.background = `linear-gradient(90deg, ${stops.join(',')})`;
      const marks = CATEGORIES[v].map((c) => c.lo).filter((x) => pos(x) > 8 && pos(x) < 88);
      ticks.innerHTML = [`<span style="left:0">${lo}</span>`]
        .concat(marks.map((m) => `<span style="left:${pos(m)}%">${m}</span>`))
        .concat([`<span style="left:100%">${hi}°F</span>`]).join('');
      list.innerHTML = CATEGORIES[v].map((c, i) => {
        const rng = c.lo === -Infinity ? `< ${c.hi}` : c.hi === Infinity ? `≥ ${c.lo}` : `${c.lo}–${c.hi}`;
        return `<div class="cat"><span class="sw" style="background:${c.color}"></span>` +
          `<span>${c.name} <span class="rng">${rng}°F</span></span><span></span>` +
          `<span class="pct" id="cat-${i}">–</span></div>`;
      }).join('');
      list.hidden = false;
    } else {
      const n = 24, stops = [];
      for (let i = 0; i <= n; i++) {
        const c = rampColor(i / n);
        stops.push(`rgb(${c.join(',')}) ${(i / n) * 100}%`);
      }
      ramp.style.background = `linear-gradient(90deg, ${stops.join(',')})`;
      const step = (hi - lo) / 4;
      ticks.innerHTML = [0, 1, 2, 3, 4].map((k) => {
        const val = lo + k * step;
        const lab = k === 0 ? `≤${Math.round(val)}` : k === 4 ? `≥${Math.round(val)}°F` : Math.round(val);
        return `<span style="left:${k * 25}%">${lab}</span>`;
      }).join('');
      list.hidden = true;
      list.innerHTML = '';
    }
    $('#legend-note').textContent = `${VAR_SHORT[v]}, °F`;
  }

  function drawHist() {
    const c = $('#hist'), dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    if (!w) return;
    if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const v = state.variable, [lo, hi] = M.variables[v].domain, lut = getLut(v, effMode());
    const NB = 60, bins = new Float64Array(NB), span = hi - lo;
    for (let i = 0; i < LUT_N; i++) {
      if (!hist[i]) continue;
      const b = clamp(Math.floor(((i / 10 + 0.05 - lo) / span) * NB), 0, NB - 1);
      bins[b] += hist[i];
    }
    let max = 0;
    for (let b = 0; b < NB; b++) if (bins[b] > max) max = bins[b];
    if (!max) return;
    const bw = w / NB;
    for (let b = 0; b < NB; b++) {
      if (!bins[b]) continue;
      const bh = Math.max(1, Math.sqrt(bins[b] / max) * (h - 2));
      const center = lo + ((b + 0.5) / NB) * span;
      g.fillStyle = lutCss(lut[clamp(Math.round(center * 10), 0, LUT_N - 1)]);
      g.fillRect(b * bw + 0.5, h - bh, Math.max(1, bw - 1), bh);
    }
    if (frameStats && frameStats.mean != null) {
      const x = clamp((frameStats.mean - lo) / span, 0, 1) * w;
      g.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--text');
      g.setLineDash([3, 3]);
      g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke();
      g.setLineDash([]);
    }
  }

  function updateCategories() {
    if (effMode() !== 'categories' || !frameStats) return;
    const cats = CATEGORIES[state.variable];
    const counts = cats.map(() => 0);
    for (let i = 0; i < LUT_N; i++) {
      if (!hist[i]) continue;
      const val = i / 10;
      const ci = cats.findIndex((c) => val >= c.lo && val < c.hi);
      counts[ci] += hist[i];
    }
    counts.forEach((n, i) => {
      const el = document.getElementById(`cat-${i}`);
      if (!el) return;
      const pct = frameStats.cnt ? (n / frameStats.cnt) * 100 : 0;
      const km2 = n * M.grid.pixel_area_km2;
      el.innerHTML = `${pct.toFixed(1)}% <small>${km2 >= 10 ? km2.toFixed(0) : km2.toFixed(1)} km²</small>`;
    });
  }

  function updateReadouts() {
    const s = frameStats;
    $('#st-min').textContent = deg(s.min);
    $('#st-mean').textContent = deg(s.mean);
    $('#st-p95').textContent = deg(s.p95);
    $('#st-p999').textContent = deg(s.p999);
    $('#time-label').textContent = fmtHour(state.smooth ? state.T : HOURS[s.f.i]);
    const badge = $('#time-badge');
    const snap = s.f.t === 0;
    badge.textContent = snap ? 'Model snapshot' : 'Interpolated';
    badge.classList.toggle('snap', snap);
    badge.title = snap ? 'Model output for this time' : 'Linear blend between the two nearest model snapshots';
    const x = xOfHour(state.smooth ? state.T : HOURS[s.f.i]);
    $('#cursor').style.left = `${x * 100}%`;
    const prog = document.getElementById('spark-prog');
    if (prog) prog.setAttribute('width', String(x * ($('#scrub').clientWidth || 0)));
    document.querySelectorAll('#ticks button').forEach((b, i) => b.classList.toggle('active', snap && i === s.f.i));
    const sc = $('#scrub');
    sc.setAttribute('aria-valuenow', state.T.toFixed(2));
    sc.setAttribute('aria-valuetext', `${fmtHour(state.T)}${snap ? '' : ' (interpolated)'}`);
  }

  // ---------- timeline ----------
  const xOfHour = (h) => (h - H0) / (HN - H0);

  function buildTicks() {
    const ticks = $('#ticks');
    ticks.innerHTML = '';
    HOURS.forEach((h, i) => {
      const b = document.createElement('button');
      b.textContent = shortHour(h);
      b.style.left = `${xOfHour(h) * 100}%`;
      if (i === 0) b.style.transform = 'none';
      if (i === HOURS.length - 1) b.style.transform = 'translateX(-100%)';
      b.title = M.times[i].valid_time || shortHour(h);
      b.onclick = () => { pause(); setTime(h); };
      ticks.appendChild(b);
    });
    const sc = $('#scrub');
    sc.setAttribute('aria-valuemin', H0);
    sc.setAttribute('aria-valuemax', HN);
  }

  function drawSpark() {
    const svg = $('#spark'), w = svg.clientWidth, h = svg.clientHeight;
    if (!w) return;
    const st = M.variables[state.variable].stats_city || M.variables[state.variable].stats;
    // Scale to min..95th percentile so a few extreme cells don't flatten the curve.
    const ymin = Math.min(...st.map((s) => s.min)), ymax = Math.max(...st.map((s) => s.p95));
    const pad = 6;
    const X = (hr) => xOfHour(hr) * w;
    const Y = (v) => h - pad - ((v - ymin) / (ymax - ymin || 1)) * (h - 2 * pad);
    const pts = (key) => HOURS.map((hr, i) => `${X(hr).toFixed(1)},${Y(st[i][key]).toFixed(1)}`);
    const band = pts('p95').concat(pts('min').reverse()).join(' ');
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.innerHTML =
      `<rect id="spark-prog" x="0" y="0" height="${h}" width="0" fill="${accent}" opacity="0.08" rx="8"/>` +
      HOURS.map((hr) => `<line x1="${X(hr)}" x2="${X(hr)}" y1="0" y2="${h}" stroke="currentColor" opacity="0.12"/>`).join('') +
      `<polygon points="${band}" fill="${accent}" opacity="0.18"/>` +
      `<polyline points="${pts('mean').join(' ')}" fill="none" stroke="${accent}" stroke-width="2" stroke-linejoin="round"/>` +
      HOURS.map((hr, i) => `<circle cx="${X(hr)}" cy="${Y(st[i].mean)}" r="3" fill="${accent}"><title>${shortHour(hr)}: mean ${fmt(st[i].mean)}°F, 95th pct ${fmt(st[i].p95)}°F</title></circle>`).join('');
    svg.style.color = 'var(--text)';
    $('#scrub').title = 'Line: area mean · band: minimum to 95th percentile';
    if (frameStats) updateReadouts();
  }

  function setTime(T) {
    state.T = clamp(T, H0, HN);
    requestRender();
    saveHash();
  }

  function scrubTo(clientX) {
    const r = $('#scrub').getBoundingClientRect();
    setTime(H0 + clamp((clientX - r.left) / r.width, 0, 1) * (HN - H0));
  }

  function initScrub() {
    const sc = $('#scrub');
    let dragging = false;
    sc.addEventListener('pointerdown', (e) => {
      dragging = true; pause();
      sc.setPointerCapture(e.pointerId);
      scrubTo(e.clientX);
    });
    sc.addEventListener('pointermove', (e) => { if (dragging) scrubTo(e.clientX); });
    sc.addEventListener('pointerup', () => { dragging = false; });
    sc.addEventListener('pointercancel', () => { dragging = false; });
    sc.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault(); e.stopPropagation();
        pause();
        setTime(state.T + (e.key === 'ArrowLeft' ? -0.25 : 0.25));
      }
    });
  }

  // ---------- playback ----------
  let lastTs = null, hold = 0;
  function play() {
    if (state.playing) return;
    if (state.T >= HN - 1e-3) state.T = H0;
    state.playing = true; lastTs = null; hold = 0;
    $('#btn-play').classList.add('playing');
    $('#btn-play').setAttribute('aria-label', 'Pause');
    requestAnimationFrame(tick);
  }
  function pause() {
    if (!state.playing) return;
    state.playing = false;
    $('#btn-play').classList.remove('playing');
    $('#btn-play').setAttribute('aria-label', 'Play');
    saveHash();
  }
  function tick(ts) {
    if (!state.playing) return;
    if (lastTs == null) lastTs = ts;
    const dt = Math.min(0.1, (ts - lastTs) / 1000);
    lastTs = ts;
    if (hold > 0) {
      hold -= dt;
      if (hold <= 0) state.T = H0;
    } else {
      state.T += dt * state.speed;
      if (state.T >= HN) { state.T = HN; hold = 1.2; }
    }
    render();
    requestAnimationFrame(tick);
  }
  function stepSnapshot(dir) {
    pause();
    const eps = 1e-3;
    let target;
    if (dir > 0) target = HOURS.find((h) => h > state.T + eps) ?? H0;
    else target = [...HOURS].reverse().find((h) => h < state.T - eps) ?? HN;
    setTime(target);
  }

  // ---------- wind particles ----------
  // Particles drift with the 2.5 m wind, blended in time exactly like the heat
  // layer. Screen speed is fixed per mph (not to scale) so the flow stays
  // readable at every zoom level.
  const WND = -32768;
  const WIND_PX = 2.0;   // screen pixels per animation frame per mph
  const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  let windData = null;
  let wu = 0, wv = 0;    // last windUV() result, mph (east, north)
  const wind = { canvas: null, ctx: null, parts: [], box: null, moving: false, raf: 0, w: 0, h: 0, ax: 0, bx: 1, ay: 0, by: 1 };

  /** Bilinear, time-blended wind at Web Mercator (mx, my); sets wu / wv. */
  function windUV(mx, my, f) {
    const G = M.wind;
    const fx = (mx - G.west) / G.res - 0.5, fy = (G.north - my) / G.res - 0.5;
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    if (x0 < 0 || y0 < 0 || x0 >= G.width - 1 || y0 >= G.height - 1) return false;
    const tx = fx - x0, ty = fy - y0, plane = G.width * G.height;
    const k00 = y0 * G.width + x0, k10 = k00 + 1, k01 = k00 + G.width, k11 = k01 + 1;
    const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
    let u = 0, v = 0;
    for (let n = 0; n < 2; n++) {
      const wt = n === 0 ? 1 - f.t : f.t;
      if (wt === 0) continue;
      const A = windData[n === 0 ? f.i : f.j];
      const a = A[k00], b = A[k10], c = A[k01], d = A[k11];
      if (a === WND || b === WND || c === WND || d === WND) return false;
      u += wt * (a * w00 + b * w10 + c * w01 + d * w11);
      v += wt * (A[plane + k00] * w00 + A[plane + k10] * w10 + A[plane + k01] * w01 + A[plane + k11] * w11);
    }
    wu = u / 100; wv = v / 100;
    return true;
  }

  function windText(latlng) {
    if (!M.wind) return null;
    const p = L.CRS.EPSG3857.project(latlng);
    if (!windUV(p.x, p.y, frameAt(state.T))) return null;
    const spd = Math.hypot(wu, wv);
    if (spd < 0.1) return 'calm';
    const from = (Math.atan2(-wu, -wv) * 180 / Math.PI + 360) % 360;
    return `${spd.toFixed(1)} mph from ${COMPASS[Math.round(from / 22.5) % 16]}`;
  }

  function initWind() {
    if (!M.wind) { $('#chk-wind').closest('label').hidden = true; return; }
    map.createPane('wind');
    const pane = map.getPane('wind');
    pane.style.zIndex = 430;
    pane.style.pointerEvents = 'none';
    wind.canvas = L.DomUtil.create('canvas', 'wind-layer', pane);
    wind.ctx = wind.canvas.getContext('2d');
    map.on('movestart zoomstart', () => { wind.moving = true; clearWind(); });
    map.on('moveend', () => { wind.moving = false; resetWind(); });
    map.on('resize', resetWind);
    resetWind();
    setWind(state.wind);
  }

  function clearWind() {
    if (wind.ctx) wind.ctx.clearRect(0, 0, wind.w, wind.h);
  }

  function resetWind() {
    if (!wind.canvas) return;
    const size = map.getSize(), dpr = window.devicePixelRatio || 1;
    wind.w = size.x; wind.h = size.y;
    wind.canvas.width = Math.round(size.x * dpr);
    wind.canvas.height = Math.round(size.y * dpr);
    wind.canvas.style.width = `${size.x}px`;
    wind.canvas.style.height = `${size.y}px`;
    wind.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    L.DomUtil.setPosition(wind.canvas, map.containerPointToLayerPoint([0, 0]));

    // Screen <-> Web Mercator is linear at a fixed view.
    const p0 = L.CRS.EPSG3857.project(map.containerPointToLatLng([0, 0]));
    const p1 = L.CRS.EPSG3857.project(map.containerPointToLatLng([size.x, size.y]));
    wind.ax = p0.x; wind.bx = (p1.x - p0.x) / size.x;
    wind.ay = p0.y; wind.by = (p1.y - p0.y) / size.y;

    const G = M.wind;
    const box = {
      x0: Math.max(0, (G.west - wind.ax) / wind.bx),
      x1: Math.min(size.x, (G.west + G.width * G.res - wind.ax) / wind.bx),
      y0: Math.max(0, (G.north - wind.ay) / wind.by),
      y1: Math.min(size.y, (G.north - G.height * G.res - wind.ay) / wind.by),
    };
    wind.box = box.x1 > box.x0 && box.y1 > box.y0 ? box : null;
    const area = wind.box ? (box.x1 - box.x0) * (box.y1 - box.y0) : 0;
    const n = Math.round(Math.min(5000, area / 180));
    wind.parts = wind.box ? Array.from({ length: n }, () => spawn({}, true)) : [];
    clearWind();
  }

  function spawn(p, randomAge) {
    const b = wind.box;
    p.x = b.x0 + Math.random() * (b.x1 - b.x0);
    p.y = b.y0 + Math.random() * (b.y1 - b.y0);
    p.max = 40 + Math.random() * 60;
    p.age = randomAge ? Math.random() * p.max : 0;
    return p;
  }

  function windFrame() {
    if (!state.wind) { wind.raf = 0; return; }
    wind.raf = requestAnimationFrame(windFrame);
    if (wind.moving || !wind.box) return;
    const ctx = wind.ctx, f = frameAt(state.T), b = wind.box;
    // Fade existing trails, then draw this frame's segments in one path.
    ctx.globalCompositeOperation = 'destination-in';
    ctx.fillStyle = 'rgba(0,0,0,0.95)';
    ctx.fillRect(0, 0, wind.w, wind.h);
    ctx.globalCompositeOperation = 'source-over';
    // Two paths: full-strength streaks inside the city limits, faint outside.
    const inPath = new Path2D(), outPath = new Path2D();
    const G = M.grid;
    for (const p of wind.parts) {
      if (++p.age > p.max) { spawn(p, false); continue; }
      const mx = wind.ax + p.x * wind.bx, my = wind.ay + p.y * wind.by;
      if (!windUV(mx, my, f)) { spawn(p, false); continue; }
      const nx = p.x + wu * WIND_PX, ny = p.y - wv * WIND_PX;
      if (nx < b.x0 || nx > b.x1 || ny < b.y0 || ny > b.y1) { spawn(p, false); continue; }
      let path = inPath;
      if (cityMask) {
        const col = Math.floor((mx - G.west) / G.res), row = Math.floor((G.north - my) / G.res);
        if (col < 0 || row < 0 || col >= W || row >= H || !cityMask[row * W + col]) path = outPath;
      }
      path.moveTo(p.x, p.y);
      path.lineTo(nx, ny);
      p.x = nx; p.y = ny;
    }
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.stroke(inPath);
    ctx.strokeStyle = `rgba(255,255,255,${(0.85 * OUTSIDE_ALPHA / 255).toFixed(3)})`;
    ctx.stroke(outPath);
  }

  function setWind(on) {
    state.wind = on;
    $('#chk-wind').checked = on;
    if (wind.canvas) {
      wind.canvas.style.display = on ? '' : 'none';
      if (on && !wind.raf) { clearWind(); wind.raf = requestAnimationFrame(windFrame); }
    }
    if (hover) updateTip();
    saveHash();
  }

  // ---------- tooltip ----------
  function hideTip() { hover = null; $('#tip').hidden = true; }

  function miniSpark(v, idx, w = 140, h = 30) {
    const vals = HOURS.map((_, i) => { const q = data[v][i][idx]; return q === ND ? null : q / 100; });
    const ok = vals.filter((x) => x != null);
    if (!ok.length) return '';
    const lo = Math.min(...ok), hi = Math.max(...ok);
    const X = (hr) => xOfHour(hr) * (w - 6) + 3;
    const Y = (x) => h - 3 - ((x - lo) / (hi - lo || 1)) * (h - 6);
    const segs = [];
    let cur = [];
    vals.forEach((x, i) => { if (x == null) { if (cur.length) segs.push(cur); cur = []; } else cur.push(`${X(HOURS[i]).toFixed(1)},${Y(x).toFixed(1)}`); });
    if (cur.length) segs.push(cur);
    const cx = X(state.T);
    return `<svg class="tip-spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
      segs.map((s) => `<polyline points="${s.join(' ')}" fill="none" stroke="${LINE_COLORS[v]}" stroke-width="1.8" stroke-linejoin="round"/>`).join('') +
      `<line x1="${cx}" x2="${cx}" y1="0" y2="${h}" stroke="currentColor" opacity="0.5"/></svg>`;
  }

  function updateTip() {
    if (!hover) return;
    const tip = $('#tip'), v = state.variable;
    const val = valueAt(v, hover.idx, state.T);
    if (val == null) {
      tip.innerHTML = '<div class="tip-k">No model data here</div>';
    } else {
      const cat = categoryOf(v, val);
      tip.innerHTML =
        `<div class="tip-k">${M.variables[v].label}</div>` +
        `<div class="tip-v">${val.toFixed(1)}°F</div>` +
        (cat ? `<div class="tip-cat"><i style="background:${cat.color}"></i>${cat.name}</div>` : '') +
        miniSpark(v, hover.idx);
    }
    const wt = state.wind ? windText(hover.latlng) : null;
    if (wt) tip.innerHTML += `<div class="tip-wind">Wind (2.5 m): ${wt}</div>`;
    if (!insideCity(hover.idx)) tip.innerHTML += '<div class="tip-wind">Outside city limits</div>';
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    let x = hover.x + 16, y = hover.y + 16;
    if (x + r.width > window.innerWidth - 8) x = hover.x - r.width - 16;
    if (y + r.height > window.innerHeight - 8) y = hover.y - r.height - 16;
    tip.style.left = `${x}px`;
    tip.style.top = `${y}px`;
  }

  // ---------- pinned profile ----------
  function setPin(latlng) {
    const idx = pixelIndex(latlng);
    if (idx < 0) return;
    state.pin = { lat: latlng.lat, lng: latlng.lng, idx };
    const icon = L.divIcon({ className: 'pin-icon', html: '<span></span>', iconSize: [18, 18] });
    if (pinMarker) pinMarker.setLatLng(latlng);
    else pinMarker = L.marker(latlng, { icon, keyboard: false, interactive: false }).addTo(map);
    $('#profile').hidden = false;
    $('#pf-coords').textContent = `${latlng.lat.toFixed(5)}°, ${latlng.lng.toFixed(5)}°`;
    drawProfile();
    saveHash();
  }
  function clearPin() {
    state.pin = null;
    if (pinMarker) { map.removeLayer(pinMarker); pinMarker = null; }
    $('#profile').hidden = true;
    saveHash();
  }

  let pfScale = null;
  function drawProfile() {
    if (!state.pin) return;
    const idx = state.pin.idx, svg = $('#pf-chart');
    const w = svg.clientWidth || 290, h = svg.clientHeight || 150;
    const series = VAR_ORDER.map((v) => ({ v, vals: HOURS.map((_, i) => { const q = data[v][i][idx]; return q === ND ? null : q / 100; }) }));
    const all = series.flatMap((s) => s.vals).filter((x) => x != null);
    if (!all.length) {
      svg.innerHTML = '';
      $('#pf-rows').innerHTML = '';
      $('#pf-note').textContent = 'No model data at this location.';
      pfScale = null;
      return;
    }
    const lo = Math.floor(Math.min(...all) - 1), hi = Math.ceil(Math.max(...all) + 1);
    const L_ = 30, R_ = 6, T_ = 6, B_ = 18;
    const X = (hr) => L_ + xOfHour(hr) * (w - L_ - R_);
    const Y = (x) => T_ + (1 - (x - lo) / (hi - lo)) * (h - T_ - B_);
    pfScale = { X, T_, B_, h };
    const gy = [];
    const step = Math.max(2, Math.ceil((hi - lo) / 4 / 2) * 2);
    for (let g = Math.ceil(lo / step) * step; g <= hi; g += step) gy.push(g);
    let out = gy.map((g) => `<line class="grid" x1="${L_}" x2="${w - R_}" y1="${Y(g)}" y2="${Y(g)}"/><text x="${L_ - 4}" y="${Y(g) + 3}" text-anchor="end">${g}°</text>`).join('');
    out += HOURS.map((hr) => `<text x="${X(hr)}" y="${h - 4}" text-anchor="middle">${shortHour(hr)}</text>`).join('');
    for (const s of series) {
      const pts = s.vals.map((x, i) => (x == null ? null : `${X(HOURS[i]).toFixed(1)},${Y(x).toFixed(1)}`)).filter(Boolean);
      const active = s.v === state.variable;
      out += `<polyline points="${pts.join(' ')}" fill="none" stroke="${LINE_COLORS[s.v]}" stroke-width="${active ? 2.6 : 1.6}" opacity="${active ? 1 : 0.65}" stroke-linejoin="round"/>`;
      out += s.vals.map((x, i) => (x == null ? '' : `<circle cx="${X(HOURS[i])}" cy="${Y(x)}" r="${active ? 3 : 2.2}" fill="${LINE_COLORS[s.v]}"><title>${VAR_SHORT[s.v]} ${shortHour(HOURS[i])}: ${x.toFixed(1)}°F</title></circle>`)).join('');
    }
    out += `<line id="pf-cursor" y1="${T_}" y2="${h - B_}" stroke="currentColor" stroke-dasharray="3 3" opacity="0.6"/>`;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.style.color = 'var(--text)';
    svg.innerHTML = out;

    $('#pf-rows').innerHTML = series.map((s) => {
      let pk = -1;
      s.vals.forEach((x, i) => { if (x != null && (pk < 0 || x > s.vals[pk])) pk = i; });
      return `<div class="pf-row"><span class="dot" style="background:${LINE_COLORS[s.v]}"></span>` +
        `<span>${VAR_SHORT[s.v]}</span><span class="val" id="pf-val-${s.v}">–</span>` +
        `<span class="peak">${pk >= 0 ? `peak ${s.vals[pk].toFixed(1)}° at ${shortHour(HOURS[pk])}` : ''}</span></div>`;
    }).join('') + (M.wind
      ? '<div class="pf-row"><span class="dot dot-wind"></span><span title="Wind at 2.5 m above ground">Wind</span>' +
        '<span class="val" id="pf-wind">–</span><span class="peak"></span></div>'
      : '');
    const missing = series.some((s) => s.vals.some((x) => x == null));
    $('#pf-note').textContent = missing ? 'Some times have no model data at this location.' : '';
    updateProfileCursor();
  }

  function updateProfileCursor() {
    if (!state.pin || !pfScale) return;
    const c = document.getElementById('pf-cursor');
    const T = state.smooth ? state.T : HOURS[frameAt(state.T).i];
    if (c) { const x = pfScale.X(T); c.setAttribute('x1', x); c.setAttribute('x2', x); }
    for (const v of VAR_ORDER) {
      const el = document.getElementById(`pf-val-${v}`);
      if (el) el.textContent = deg(valueAt(v, state.pin.idx, state.T));
    }
    const pw = document.getElementById('pf-wind');
    if (pw) pw.textContent = windText(L.latLng(state.pin.lat, state.pin.lng)) || '–';
  }

  // ---------- theme ----------
  function setTheme(t) {
    state.theme = t;
    document.documentElement.dataset.theme = t;
    try { localStorage.setItem('heat-theme', t); } catch (e) { /* storage unavailable */ }
    if (M) { drawSpark(); drawHist(); if (state.pin) drawProfile(); }
  }

  // ---------- URL state ----------
  let hashTimer = null;
  function hashParams() {
    const c = map.getCenter();
    const p = new URLSearchParams({
      v: state.variable, t: state.T.toFixed(2), m: state.mode, s: state.smooth ? 1 : 0,
      b: state.basemap, o: state.opacity, w: state.wind ? 1 : 0, z: map.getZoom().toFixed(2),
      fb: state.fgBuildings ? 1 : 0, fi: state.fgImpervious ? 1 : 0, fo: state.fgOpacity,
      cl: state.cityLine ? 1 : 0,
      c: `${c.lat.toFixed(5)},${c.lng.toFixed(5)}`,
    });
    if (state.dataset) p.set('d', state.dataset);
    if (state.local) p.set('src', 'local');
    if (state.pin) p.set('p', `${state.pin.lat.toFixed(5)},${state.pin.lng.toFixed(5)}`);
    return p;
  }
  function saveHash() {
    if (!map) return;
    clearTimeout(hashTimer);
    hashTimer = setTimeout(() => {
      history.replaceState(null, '', `#${hashParams()}`);
      const l3 = document.getElementById('link-3d');
      if (l3) l3.href = `3d.html#${state.dataset ? `d=${state.dataset}&` : ''}${state.local ? 'src=local&' : ''}v=${state.variable}&t=${state.T.toFixed(2)}&m=${state.mode}`;
    }, 250);
  }

  // ---------- model date ----------
  function buildDateSeg() {
    const list = DATASETS ? DATASETS.datasets : [];
    if (list.length < 2) return;
    const seg = $('#seg-date');
    seg.innerHTML = '';
    for (const ds of list) {
      const b = document.createElement('button');
      b.dataset.date = ds.id;
      b.textContent = ds.label;
      b.title = `Model run for ${ds.label}`;
      b.setAttribute('role', 'radio');
      b.onclick = () => setDataset(ds.id);
      seg.appendChild(b);
    }
    markSeg('#seg-date', 'date', state.dataset);
    $('#date-sec').hidden = false;
  }
  /** Switch model date: keep the current view and settings, reload the frames. */
  function setDataset(id) {
    if (id === state.dataset) return;
    pause();
    state.dataset = id;
    clearTimeout(hashTimer);
    history.replaceState(null, '', `#${hashParams()}`);
    location.reload();
  }
  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    if (p.get('d')) state.dataset = p.get('d');
    state.local = p.get('src') === 'local';
    if (VAR_ORDER.includes(p.get('v'))) state.variable = p.get('v');
    if (p.has('t') && isFinite(+p.get('t'))) state.T = +p.get('t');
    if (['continuous', 'categories'].includes(p.get('m'))) state.mode = p.get('m');
    if (p.has('s')) state.smooth = p.get('s') !== '0';
    if (p.has('w')) state.wind = p.get('w') !== '0';
    if (p.has('fb')) state.fgBuildings = p.get('fb') !== '0';
    if (p.has('fi')) state.fgImpervious = p.get('fi') !== '0';
    if (p.has('cl')) state.cityLine = p.get('cl') !== '0';
    if (p.has('fo') && isFinite(+p.get('fo'))) state.fgOpacity = clamp(+p.get('fo'), 0.1, 1);
    if (BASEMAPS[p.get('b')]) state.basemap = p.get('b');
    if (p.has('o') && isFinite(+p.get('o'))) state.opacity = clamp(+p.get('o'), 0.1, 1);
    if (p.has('c') && p.has('z')) {
      const [lat, lng] = p.get('c').split(',').map(Number);
      if (isFinite(lat) && isFinite(lng) && isFinite(+p.get('z'))) state.view = { center: [lat, lng], zoom: +p.get('z') };
    }
    if (p.has('p')) {
      const [lat, lng] = p.get('p').split(',').map(Number);
      if (isFinite(lat) && isFinite(lng)) state.pendingPin = L.latLng(lat, lng);
    }
  }

  // ---------- wiring ----------
  function wire() {
    document.querySelectorAll('#seg-mode button').forEach((b) => { b.setAttribute('role', 'radio'); b.onclick = () => setMode(b.dataset.mode); });
    document.querySelectorAll('#seg-base button').forEach((b) => { b.setAttribute('role', 'radio'); b.onclick = () => setBasemap(b.dataset.base); });
    document.querySelectorAll('#seg-interp button').forEach((b) => {
      b.setAttribute('role', 'radio');
      b.onclick = () => setSmooth(b.dataset.smooth === '1');
    });

    const op = $('#opacity');
    op.value = state.opacity;
    $('#opacity-out').textContent = `${Math.round(state.opacity * 100)}%`;
    op.oninput = () => {
      state.opacity = +op.value;
      overlay.setOpacity(state.opacity);
      $('#opacity-out').textContent = `${Math.round(state.opacity * 100)}%`;
      saveHash();
    };
    const lab = $('#chk-labels');
    lab.checked = state.labels;
    lab.onchange = () => { state.labels = lab.checked; setBasemap(state.basemap); };
    $('#chk-wind').onchange = (e) => setWind(e.target.checked);
    const fg = [['#chk-buildings', 'fgBuildings', 'buildings'], ['#chk-impervious', 'fgImpervious', 'impervious'],
                ['#chk-city', 'cityLine', 'city']];
    for (const [sel, key, lyr] of fg) {
      const el = $(sel);
      if (!fgLayers[lyr]) { el.closest('label').hidden = true; continue; }
      el.checked = state[key];
      el.onchange = () => { state[key] = el.checked; applyFigureGround(); saveHash(); };
    }
    const fo = $('#fg-opacity');
    fo.value = state.fgOpacity;
    $('#fg-opacity-out').textContent = `${Math.round(state.fgOpacity * 100)}%`;
    fo.oninput = () => {
      state.fgOpacity = +fo.value;
      $('#fg-opacity-out').textContent = `${Math.round(state.fgOpacity * 100)}%`;
      applyFigureGround();
      saveHash();
    };
    if (!fgLayers.buildings && !fgLayers.impervious) fo.closest('label').hidden = true;
    $('#stats-note').textContent = cityMask ? 'Statistics: inside city limits' : 'Statistics: whole model area';
    const crisp = $('#chk-crisp');
    crisp.checked = state.crisp;
    crisp.onchange = () => { state.crisp = crisp.checked; canvas.classList.toggle('crisp', state.crisp); };

    const sp = $('#speed');
    sp.value = String(state.speed);
    sp.onchange = () => { state.speed = +sp.value; };

    $('#btn-play').onclick = () => (state.playing ? pause() : play());
    $('#btn-prev').onclick = () => stepSnapshot(-1);
    $('#btn-next').onclick = () => stepSnapshot(1);
    $('#btn-unpin').onclick = clearPin;
    $('#btn-theme').onclick = () => setTheme(state.theme === 'dark' ? 'light' : 'dark');
    $('#btn-collapse').onclick = () => {
      const p = $('#panel');
      p.classList.toggle('collapsed');
      $('#btn-collapse').setAttribute('aria-expanded', String(!p.classList.contains('collapsed')));
    };
    $('#btn-help').onclick = () => { $('#help').hidden = false; $('#btn-help-close').focus(); };
    $('#btn-help-close').onclick = () => { $('#help').hidden = true; };
    $('#help').addEventListener('click', (e) => { if (e.target.id === 'help') $('#help').hidden = true; });

    window.addEventListener('keydown', (e) => {
      if (e.target.closest('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      if (k === ' ') { e.preventDefault(); state.playing ? pause() : play(); }
      else if (k === 'ArrowRight') { e.preventDefault(); stepSnapshot(1); }
      else if (k === 'ArrowLeft') { e.preventDefault(); stepSnapshot(-1); }
      else if (k === '1' || k === '2' || k === '3') setVariable(VAR_ORDER[+k - 1]);
      else if (k === 'c' || k === 'C') { if (CATEGORIES[state.variable]) setMode(state.mode === 'categories' ? 'continuous' : 'categories'); }
      else if (k === 's' || k === 'S') setSmooth(!state.smooth);
      else if (k === 't' || k === 'T') setTheme(state.theme === 'dark' ? 'light' : 'dark');
      else if ((k === 'w' || k === 'W') && M.wind) setWind(!state.wind);
      else if (k === '?') $('#help').hidden = false;
      else if (k === 'Escape') { if (!$('#help').hidden) $('#help').hidden = true; else clearPin(); }
    });

    let rz = null;
    window.addEventListener('resize', () => {
      clearTimeout(rz);
      rz = setTimeout(() => { drawSpark(); drawHist(); if (state.pin) drawProfile(); }, 120);
    });
  }

  function setSmooth(on) {
    state.smooth = on;
    markSeg('#seg-interp', 'smooth', on ? '1' : '0');
    if (!on) state.T = HOURS[frameAt(state.T).i];
    if (state.pin) updateProfileCursor();
    requestRender();
    saveHash();
  }

  function subtitle() {
    let date = '';
    if (M.date) {
      const d = new Date(`${M.date}T12:00:00`);
      if (!isNaN(d)) date = d.toLocaleDateString(undefined, { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' });
    }
    $('#subtitle').textContent = `Joules model · 2.5 m above ground${date ? ` · ${date}` : ''}`;
  }

  // ---------- boot ----------
  async function boot() {
    let theme = 'dark';
    try {
      theme = localStorage.getItem('heat-theme') ||
        (window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
    } catch (e) { /* storage unavailable */ }
    state.theme = theme;
    document.documentElement.dataset.theme = theme;
    readHash();

    await load();
    state.T = clamp(state.T, H0, HN);
    if (state.basemap === 'dark' && theme === 'light' && !location.hash) state.basemap = 'light';

    subtitle();
    sourceNote();
    initMap();
    buildDateSeg();
    buildVarSeg();
    buildTicks();
    initScrub();
    wire();
    initWind();
    markSeg('#seg-interp', 'smooth', state.smooth ? '1' : '0');
    setVariable(state.variable);
    if (state.pendingPin) setPin(state.pendingPin);
    render();

    $('#loader').classList.add('done');
    setTimeout(() => $('#loader').remove(), 600);
  }

  boot().catch((e) => console.error(e));
})();
