/* Urban Heat 3D: drapes the animated Joules heat layer over terrain with the
 * City's 3D buildings (sketch style) and, after sign-in, 3D trees. Uses the
 * same prepared data as the 2D viewer (build_viewer_*.py). */
/* global require */
require([
  'esri/Map', 'esri/views/SceneView', 'esri/Basemap', 'esri/layers/TileLayer',
  'esri/layers/FeatureLayer', 'esri/layers/GroupLayer', 'esri/layers/SceneLayer', 'esri/layers/BaseTileLayer',
  'esri/layers/GraphicsLayer', 'esri/Graphic', 'esri/geometry/Polyline',
  'esri/renderers/SimpleRenderer', 'esri/symbols/MeshSymbol3D', 'esri/symbols/FillSymbol3DLayer',
  'esri/symbols/edges/SketchEdges3D',
], (EsriMap, SceneView, Basemap, TileLayer, FeatureLayer, GroupLayer, SceneLayer, BaseTileLayer,
    GraphicsLayer, Graphic, Polyline, SimpleRenderer, MeshSymbol3D, FillSymbol3DLayer,
    SketchEdges3D) => {
  'use strict';

  const {
    VAR_ORDER, VAR_SHORT, VAR_DESC, CATEGORIES, OUTSIDE_ALPHA,
    clamp, hexToRgb, rampColor, categoryOf, shortHour, fmtHour,
  } = window.HeatCore;
  const CFG = window.HEAT_CONFIG;
  const ND = 65535, LUT_N = 2000;
  const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
  const $ = (s) => document.querySelector(s);

  const state = {
    dataset: null, variable: 'heat_index', T: 15, mode: 'continuous', opacity: 0.75, playing: false, speed: 1,
    buildings: true, impervious: true, city: true, shadows: true,
  };
  let M, W, H, HOURS, H0, HN, cityMask = null, cityRings = null;
  let DATASETS = null, BASE = 'data/', DS = null;   // model dates; folder / entry of the selected one
  const data = {};
  const lutCache = new Map();
  let heatCanvas, heatCtx, heatImg, px;
  let view, heatLayer, buildingsLayer, imperviousLayer, cityLayer, treesLayer;

  // ---------- data ----------
  async function load() {
    const msg = $('#loader-msg');
    try {
      // One folder per model date, listed in datasets.json (fallback: data/manifest.json).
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
      msg.textContent = 'Could not load the model data.\n\nOpen this page through the local web server, e.g.\n' +
        'python -m http.server 8765 --bind 127.0.0.1 -d viewer';
      throw e;
    }
    W = M.grid.width; H = M.grid.height;
    HOURS = M.times.map((t) => t.hour); H0 = HOURS[0]; HN = HOURS[HOURS.length - 1];
    if (liveSource()) return loadLive();
    const jobs = [];
    let done = 0;
    const total = VAR_ORDER.length * HOURS.length;
    const bin = (file) => fetch(`${BASE}${file}`).then((r) => {
      if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
      return r.arrayBuffer();
    });
    for (const v of VAR_ORDER) {
      data[v] = new Array(HOURS.length);
      M.variables[v].files.forEach((file, i) => jobs.push(bin(file).then((buf) => {
        data[v][i] = new Uint16Array(buf);
        done++;
        $('#loader-bar').style.width = `${(done / total) * 100}%`;
        msg.textContent = `Loading model frames… ${done} / ${total}`;
      })));
    }
    if (M.city) {
      jobs.push(bin(M.city.mask).then((buf) => { cityMask = new Uint8Array(buf); }));
      jobs.push(fetch(`${BASE}${M.city.outline}`).then((r) => r.json()).then((j) => { cityRings = j.rings; }));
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
  function liveSource() {
    const s = DS && DS.source;
    return s && s.type === 'arcgis-imageserver' && !state.local && window.HeatLive ? s : null;
  }
  async function loadLive() {
    const msg = $('#loader-msg');
    if (M.city) {
      try {
        const [mask, outline] = await Promise.all([
          fetch(`${BASE}${M.city.mask}`).then((r) => { if (!r.ok) throw new Error(`${M.city.mask}: HTTP ${r.status}`); return r.arrayBuffer(); }),
          fetch(`${BASE}${M.city.outline}`).then((r) => r.json()),
        ]);
        cityMask = new Uint8Array(mask);
        cityRings = outline.rings;
      } catch (e) {
        msg.classList.add('error');
        msg.textContent = `Failed to load data: ${e.message}`;
        throw e;
      }
    }
    // The 3D view has no wind layer: read the heat variables only.
    const res = await window.HeatLive.loadWithUi(liveSource(), { ...M, wind: null }, VAR_ORDER, CFG, {
      msg, bar: $('#loader-bar'), actions: $('#loader-actions'),
      primary: $('#btn-signin'), local: $('#btn-local'),
      datasetLabel: DS.label, onLocal: () => setLocal(true),
    });
    Object.assign(data, res.data);
  }
  function setLocal(on) {
    state.local = on;
    history.replaceState(null, '', `#${hashString()}`);
    location.reload();
  }
  function sourceNote() {
    const el = $('#source-note'), s = DS && DS.source;
    if (!el || !s) return;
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

  // ---------- heat raster ----------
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

  function frameAt(T) {
    if (T <= H0) return { i: 0, j: 0, t: 0 };
    if (T >= HN) return { i: HOURS.length - 1, j: HOURS.length - 1, t: 0 };
    for (let i = 0; i < HOURS.length - 1; i++) {
      if (T >= HOURS[i] && T <= HOURS[i + 1]) {
        const t = (T - HOURS[i]) / (HOURS[i + 1] - HOURS[i]);
        if (t < 1e-4) return { i, j: i, t: 0 };
        if (t > 1 - 1e-4) return { i: i + 1, j: i + 1, t: 0 };
        return { i, j: i + 1, t };
      }
    }
    return { i: 0, j: 0, t: 0 };
  }

  function valueAt(idx) {
    const f = frameAt(state.T), A = data[state.variable][f.i], a = A[idx];
    if (f.t === 0) return a === ND ? null : a / 100;
    const b = data[state.variable][f.j][idx];
    if (a === ND || b === ND) return null;
    return (a + (b - a) * f.t) / 100;
  }

  function renderHeat() {
    const v = state.variable, f = frameAt(state.T);
    const A = data[v][f.i], B = data[v][f.j], t = f.t, u = 1 - t;
    const lut = getLut(v, effMode()), cm = cityMask, DIM = OUTSIDE_ALPHA << 24;
    for (let k = 0, N = A.length; k < N; k++) {
      const a = A[k];
      let q;
      if (t === 0) { if (a === ND) { px[k] = 0; continue; } q = a; }
      else { const b = B[k]; if (a === ND || b === ND) { px[k] = 0; continue; } q = a * u + b * t; }
      let li = (q * 0.1) | 0;
      if (li >= LUT_N) li = LUT_N - 1;
      px[k] = cm && !cm[k] ? (lut[li] & 0xffffff) | DIM : lut[li];
    }
    heatCtx.putImageData(heatImg, 0, 0);
  }

  // Draped tile layer that cuts its tiles from the heat canvas.
  const HeatTileLayer = BaseTileLayer.createSubclass({
    fetchTile(level, row, col) {
      const b = this.getTileBounds(level, row, col);
      const size = this.tileInfo.size[0];
      const c = document.createElement('canvas');
      c.width = c.height = size;
      const G = M.grid;
      // Source rectangle in heat-grid pixels, clipped to the grid.
      const sx = (b[0] - G.west) / G.res, sy = (G.north - b[3]) / G.res;
      const sw = (b[2] - b[0]) / G.res, sh = (b[3] - b[1]) / G.res;
      const x0 = Math.max(0, sx), y0 = Math.max(0, sy);
      const x1 = Math.min(W, sx + sw), y1 = Math.min(H, sy + sh);
      if (x1 > x0 && y1 > y0) {
        const g = c.getContext('2d');
        g.imageSmoothingEnabled = true;
        g.drawImage(heatCanvas, x0, y0, x1 - x0, y1 - y0,
          ((x0 - sx) / sw) * size, ((y0 - sy) / sh) * size, ((x1 - x0) / sw) * size, ((y1 - y0) / sh) * size);
      }
      return Promise.resolve(c);
    },
  });

  let refreshPending = false, lastRefresh = 0;
  function update() {
    renderHeat();
    updateReadouts();
    updateSun();
    if (refreshPending) return;
    const wait = Math.max(0, 120 - (performance.now() - lastRefresh));
    refreshPending = true;
    setTimeout(() => {
      refreshPending = false;
      lastRefresh = performance.now();
      heatLayer.refresh();
    }, wait);
  }

  // ---------- scene ----------
  function buildScene() {
    const basemap = new Basemap({
      baseLayers: [new TileLayer({ url: `${ESRI}/Canvas/World_Dark_Gray_Base/MapServer` })],
      referenceLayers: [new TileLayer({ url: `${ESRI}/Canvas/World_Dark_Gray_Reference/MapServer` })],
    });
    heatLayer = new HeatTileLayer({ title: 'Heat', opacity: state.opacity });
    if (M.layers && M.layers.impervious) {
      // Read live from the City's feature services, draped on the ground.
      // minScale keeps the ~500,000 shapes from loading when zoomed out.
      imperviousLayer = new GroupLayer({
        title: 'Impervious surfaces', visible: state.impervious, opacity: 0.7,
        layers: M.layers.impervious.map((s) => new FeatureLayer({
          url: s.url, definitionExpression: s.where, outFields: ['OBJECTID'], minScale: 25000,
          elevationInfo: { mode: 'on-the-ground' }, popupEnabled: false,
          renderer: { type: 'simple', symbol: { type: 'simple-fill', color: [122, 127, 138, 0.75], outline: null } },
        })),
      });
    }
    buildingsLayer = new SceneLayer({
      url: CFG.buildingsUrl, title: '3D buildings', visible: state.buildings,
      renderer: new SimpleRenderer({
        symbol: new MeshSymbol3D({
          symbolLayers: [new FillSymbol3DLayer({
            material: { color: [246, 244, 238, 0.9], colorMixMode: 'replace' },
            edges: new SketchEdges3D({ color: [25, 25, 28, 0.9], size: 1, extensionLength: 2 }),
          })],
        }),
      }),
    });
    cityLayer = new GraphicsLayer({ title: 'City limits', elevationInfo: { mode: 'on-the-ground' }, visible: state.city });
    if (cityRings) {
      cityLayer.add(new Graphic({
        geometry: new Polyline({ paths: cityRings, spatialReference: { wkid: 4326 } }),
        symbol: { type: 'simple-line', color: [255, 255, 255, 0.9], width: 2, style: 'dash' },
      }));
    }

    const layers = [heatLayer];
    if (imperviousLayer) layers.push(imperviousLayer);
    layers.push(cityLayer, buildingsLayer);
    const map = new EsriMap({ basemap, ground: 'world-elevation', layers });

    view = new SceneView({
      container: 'view', map, qualityProfile: 'high',
      camera: { position: { longitude: -78.6555, latitude: 35.7505, z: 2300 }, heading: 18, tilt: 64 },
      environment: { atmosphereEnabled: true, starsEnabled: false },
      popupEnabled: false,
    });
    view.ui.move(['zoom', 'navigation-toggle', 'compass'], 'top-right');
    buildingsLayer.when(null, (e) => console.warn('3D buildings failed to load', e));

    view.on('pointer-move', (e) => {
      const p = view.toMap(e);
      if (!p) return hideTip();
      showTip(p, e.x, e.y);
    });
    view.on('pointer-leave', hideTip);
  }

  function updateSun() {
    if (!view) return;
    const [y, m, d] = (M.date || '2025-06-24').split('-').map(Number);
    const hh = Math.floor(state.T), mm = Math.round((state.T - hh) * 60);
    // Model times are Eastern Daylight Time (UTC-4) in late June.
    const date = new Date(Date.UTC(y, m - 1, d, hh + 4, mm));
    const lighting = view.environment.lighting;
    lighting.date = date;
    lighting.directShadowsEnabled = state.shadows;
    if ('cameraTrackingEnabled' in lighting) lighting.cameraTrackingEnabled = false;
  }

  // ---------- trees (sign-in) ----------
  async function loadTrees() {
    if (treesLayer) return;
    const status = $('#trees-status');
    // Same sign-in setup (OAuth popup, session) as the live image service, so
    // one sign-in covers both.
    await window.HeatLive.prepareSignIn(CFG);
    status.textContent = 'Signing in…';
    treesLayer = new SceneLayer({ url: CFG.treesUrl, title: '3D trees' });
    treesLayer.load().then(() => {
      view.map.add(treesLayer);
      status.textContent = 'Trees loaded';
      $('#btn-trees').textContent = 'Hide 3D trees';
      $('#btn-trees').onclick = () => {
        treesLayer.visible = !treesLayer.visible;
        $('#btn-trees').textContent = treesLayer.visible ? 'Hide 3D trees' : 'Show 3D trees';
      };
    }).catch((e) => {
      treesLayer = null;
      status.textContent = 'Trees could not be loaded (sign-in needed or cancelled)';
      console.warn('Trees layer failed', e);
    });
  }

  // ---------- UI ----------
  function markSeg(sel, key, val) {
    document.querySelectorAll(`${sel} button`).forEach((b) =>
      b.setAttribute('aria-checked', String(b.dataset[key] === String(val))));
  }

  function drawLegend() {
    const v = state.variable, [lo, hi] = M.variables[v].domain, mode = effMode();
    const pos = (x) => clamp((x - lo) / (hi - lo), 0, 1) * 100;
    const ramp = $('#ramp'), ticks = $('#ramp-ticks'), list = $('#cat-list');
    if (mode === 'categories') {
      const stops = [];
      for (const c of CATEGORIES[v]) {
        const a = pos(Math.max(c.lo, lo)), b = pos(Math.min(c.hi, hi));
        if (b > a) stops.push(`${c.color} ${a}%`, `${c.color} ${b}%`);
      }
      ramp.style.background = `linear-gradient(90deg, ${stops.join(',')})`;
      ticks.innerHTML = `<span style="left:0">${lo}</span><span style="left:100%">${hi}°F</span>`;
      list.innerHTML = CATEGORIES[v].map((c) => {
        const rng = c.lo === -Infinity ? `< ${c.hi}` : c.hi === Infinity ? `≥ ${c.lo}` : `${c.lo}–${c.hi}`;
        return `<div class="cat"><span class="sw" style="background:${c.color}"></span>` +
          `<span>${c.name} <span class="rng">${rng}°F</span></span><span></span><span></span></div>`;
      }).join('');
      list.hidden = false;
    } else {
      const stops = [];
      for (let i = 0; i <= 24; i++) stops.push(`rgb(${rampColor(i / 24).join(',')}) ${(i / 24) * 100}%`);
      ramp.style.background = `linear-gradient(90deg, ${stops.join(',')})`;
      const step = (hi - lo) / 4;
      ticks.innerHTML = [0, 1, 2, 3, 4].map((k) => {
        const val = Math.round(lo + k * step);
        return `<span style="left:${k * 25}%">${k === 0 ? `≤${val}` : k === 4 ? `≥${val}°F` : val}</span>`;
      }).join('');
      list.hidden = true;
    }
  }

  function setVariable(v) {
    state.variable = v;
    markSeg('#seg-var', 'var', v);
    $('#var-desc').textContent = VAR_DESC[v];
    const cat = document.querySelector('#seg-mode [data-mode="categories"]');
    cat.disabled = !CATEGORIES[v];
    markSeg('#seg-mode', 'mode', effMode());
    drawLegend();
    update();
  }

  function updateReadouts() {
    const f = frameAt(state.T), snap = f.t === 0;
    $('#time-label').textContent = fmtHour(state.T);
    const badge = $('#time-badge');
    badge.textContent = snap ? 'Model snapshot' : 'Interpolated';
    badge.classList.toggle('snap', snap);
    $('#time-range').value = state.T;
    $('#link-2d').href = `index.html#${hashString()}`;
  }
  const hashString = () =>
    `${state.dataset ? `d=${state.dataset}&` : ''}${state.local ? 'src=local&' : ''}v=${state.variable}&t=${state.T.toFixed(2)}&m=${state.mode}`;

  // ---------- model date ----------
  function buildDateSeg() {
    const list = DATASETS ? DATASETS.datasets : [];
    if (list.length < 2) return;
    const seg = $('#seg-date');
    for (const ds of list) {
      const b = document.createElement('button');
      b.dataset.date = ds.id;
      b.textContent = ds.label;
      b.title = `Model run for ${ds.label}`;
      b.setAttribute('role', 'radio');
      b.onclick = () => {
        if (ds.id === state.dataset) return;
        state.dataset = ds.id;
        history.replaceState(null, '', `#${hashString()}`);
        location.reload();
      };
      seg.appendChild(b);
    }
    markSeg('#seg-date', 'date', state.dataset);
    $('#date-sec').hidden = false;
  }

  function hideTip() { $('#tip').hidden = true; }
  function showTip(p, x, y) {
    const G = M.grid;
    const col = Math.floor((p.x - G.west) / G.res), row = Math.floor((G.north - p.y) / G.res);
    if (p.spatialReference.isWebMercator === false || col < 0 || row < 0 || col >= W || row >= H) return hideTip();
    const idx = row * W + col, val = valueAt(idx), tip = $('#tip');
    if (val == null) return hideTip();
    const cat = categoryOf(state.variable, val);
    tip.innerHTML = `<div class="tip-k">${M.variables[state.variable].label}</div>` +
      `<div class="tip-v">${val.toFixed(1)}°F</div>` +
      (cat ? `<div class="tip-cat"><i style="background:${cat.color}"></i>${cat.name}</div>` : '') +
      (cityMask && !cityMask[idx] ? '<div class="tip-wind">Outside city limits</div>' : '');
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    tip.style.left = `${Math.min(x + 16, window.innerWidth - r.width - 8)}px`;
    tip.style.top = `${Math.min(y + 16, window.innerHeight - r.height - 8)}px`;
  }

  // Playback
  let lastTs = null, hold = 0;
  function play() {
    if (state.T >= HN - 1e-3) state.T = H0;
    state.playing = true; lastTs = null;
    $('#btn-play').classList.add('playing');
    requestAnimationFrame(tick);
  }
  function pause() {
    state.playing = false;
    $('#btn-play').classList.remove('playing');
  }
  function tick(ts) {
    if (!state.playing) return;
    if (lastTs == null) lastTs = ts;
    const dt = Math.min(0.1, (ts - lastTs) / 1000);
    lastTs = ts;
    if (hold > 0) { hold -= dt; if (hold <= 0) state.T = H0; }
    else { state.T += dt * state.speed; if (state.T >= HN) { state.T = HN; hold = 1.2; } }
    update();
    requestAnimationFrame(tick);
  }
  function step(dir) {
    pause();
    const eps = 1e-3;
    state.T = dir > 0 ? (HOURS.find((h) => h > state.T + eps) ?? H0)
      : ([...HOURS].reverse().find((h) => h < state.T - eps) ?? HN);
    update();
  }

  function wire() {
    const seg = $('#seg-var');
    VAR_ORDER.forEach((v) => {
      const b = document.createElement('button');
      b.dataset.var = v; b.setAttribute('role', 'radio'); b.textContent = VAR_SHORT[v];
      b.onclick = () => setVariable(v);
      seg.appendChild(b);
    });
    document.querySelectorAll('#seg-mode button').forEach((b) => {
      b.setAttribute('role', 'radio');
      b.onclick = () => { state.mode = b.dataset.mode; markSeg('#seg-mode', 'mode', effMode()); drawLegend(); update(); };
    });
    const op = $('#opacity');
    op.value = state.opacity;
    $('#opacity-out').textContent = `${Math.round(state.opacity * 100)}%`;
    op.oninput = () => {
      state.opacity = +op.value;
      heatLayer.opacity = state.opacity;
      $('#opacity-out').textContent = `${Math.round(state.opacity * 100)}%`;
    };
    const toggles = [['#chk-buildings', 'buildings', () => buildingsLayer], ['#chk-impervious', 'impervious', () => imperviousLayer],
                     ['#chk-city', 'city', () => cityLayer]];
    for (const [sel, key, lyr] of toggles) {
      const el = $(sel);
      if (!lyr()) { el.closest('label').hidden = true; continue; }
      el.checked = state[key];
      el.onchange = () => { state[key] = el.checked; lyr().visible = el.checked; };
    }
    const sh = $('#chk-shadows');
    sh.checked = state.shadows;
    sh.onchange = () => { state.shadows = sh.checked; updateSun(); };
    $('#btn-trees').onclick = loadTrees;

    const tr = $('#time-range');
    tr.min = H0; tr.max = HN; tr.value = state.T;
    tr.oninput = () => { pause(); state.T = +tr.value; update(); };
    const ticks = $('#ticks');
    HOURS.forEach((h, i) => {
      const b = document.createElement('button');
      b.textContent = shortHour(h);
      b.style.left = `${((h - H0) / (HN - H0)) * 100}%`;
      if (i === 0) b.style.transform = 'none';
      if (i === HOURS.length - 1) b.style.transform = 'translateX(-100%)';
      b.onclick = () => { pause(); state.T = h; update(); };
      ticks.appendChild(b);
    });
    $('#btn-play').onclick = () => (state.playing ? pause() : play());
    $('#btn-prev').onclick = () => step(-1);
    $('#btn-next').onclick = () => step(1);
    $('#speed').onchange = (e) => { state.speed = +e.target.value; };
    $('#btn-collapse').onclick = () => $('#panel').classList.toggle('collapsed');
    window.addEventListener('keydown', (e) => {
      if (e.target.closest('input, select, textarea')) return;
      if (e.key === ' ') { e.preventDefault(); state.playing ? pause() : play(); }
      else if (e.key === 'ArrowRight') step(1);
      else if (e.key === 'ArrowLeft') step(-1);
    });
  }

  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    if (p.get('d')) state.dataset = p.get('d');
    state.local = p.get('src') === 'local';
    if (VAR_ORDER.includes(p.get('v'))) state.variable = p.get('v');
    if (p.has('t') && isFinite(+p.get('t'))) state.T = +p.get('t');
    if (['continuous', 'categories'].includes(p.get('m'))) state.mode = p.get('m');
  }

  async function boot() {
    document.documentElement.dataset.theme = 'dark';
    readHash();
    await load();
    state.T = clamp(state.T, H0, HN);
    const d = M.date ? new Date(`${M.date}T12:00:00`) : null;
    if (d && !isNaN(d)) {
      $('#subtitle').textContent = `Joules model · 2.5 m above ground · ${d.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })}`;
    }
    heatCanvas = document.createElement('canvas');
    heatCanvas.width = W; heatCanvas.height = H;
    heatCtx = heatCanvas.getContext('2d');
    heatImg = heatCtx.createImageData(W, H);
    px = new Uint32Array(heatImg.data.buffer);
    renderHeat();
    buildScene();
    buildDateSeg();
    sourceNote();
    wire();
    setVariable(state.variable);
    view.when(() => {
      updateSun();
      $('#loader').classList.add('done');
      setTimeout(() => $('#loader').remove(), 600);
    }, (e) => {
      $('#loader-msg').classList.add('error');
      $('#loader-msg').textContent = `3D scene failed to start: ${e.message || e}`;
    });
  }

  boot().catch((e) => console.error(e));
});
