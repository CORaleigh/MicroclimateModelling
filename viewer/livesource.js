/* Live model data from a secured ArcGIS tiled image service.
 *
 * The service is multidimensional (one slice per variable / time / height)
 * and cached as LERC tiles in UTM. After the user signs in with their City
 * ArcGIS account, this reads the heat and 2.5 m wind slices and resamples
 * them onto the viewers' Web Mercator grids, producing the same arrays the
 * local .bin files would (uint16 hundredths of degF; int16 hundredths of mph).
 *
 * No token is stored in this code. The signed-in user's credential is kept in
 * sessionStorage only (cleared when the browser tab closes) so that switching
 * model dates, which reloads the page, does not ask again.
 *
 * Needs, loaded BEFORE the ArcGIS SDK script: proj4 and lerc (UMD builds).
 * Exposes window.HeatLive = { prepareSignIn, signIn, hasSession, load }.
 */
(() => {
  'use strict';

  const SDK_URL = 'https://js.arcgis.com/4.31/';
  const LERC_WASM = 'https://unpkg.com/lerc@4.0.4/lerc-wasm.wasm';
  const SESSION_KEY = 'heat-arcgis-identity';
  const ND16 = 65535, ND_WIND = -32768;
  const TILE_CONCURRENCY = 8;

  // ---------- ArcGIS SDK (sign-in only) ----------
  let sdkPromise = null;
  function sdk() {
    if (sdkPromise) return sdkPromise;
    sdkPromise = new Promise((resolve, reject) => {
      const go = () => window.require(['esri/identity/IdentityManager', 'esri/identity/OAuthInfo'],
        (IdentityManager, OAuthInfo) => resolve({ IdentityManager, OAuthInfo }), reject);
      if (window.define && window.define.amd && typeof window.require === 'function') return go();
      // 2D page: load the SDK on demand. proj4 / lerc have already registered
      // their globals, so the AMD loader arriving now does not affect them.
      if (!document.querySelector('link[data-arcgis-css]')) {
        const css = document.createElement('link');
        css.rel = 'stylesheet';
        css.href = `${SDK_URL}esri/themes/${document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'}/main.css`;
        css.dataset.arcgisCss = '1';
        document.head.appendChild(css);
      }
      const s = document.createElement('script');
      s.src = SDK_URL;
      s.onload = go;
      s.onerror = () => reject(new Error('Could not load the ArcGIS Maps SDK'));
      document.head.appendChild(s);
    });
    return sdkPromise;
  }

  let configured = false;
  /** Load the SDK, register the OAuth app (if any) and restore this tab's session. */
  async function prepareSignIn(cfg) {
    const { IdentityManager, OAuthInfo } = await sdk();
    if (!configured) {
      configured = true;
      if (cfg && cfg.arcgisAppId) {
        IdentityManager.registerOAuthInfos([new OAuthInfo({
          appId: cfg.arcgisAppId, portalUrl: cfg.portalUrl || 'https://www.arcgis.com',
          popup: true, popupCallbackUrl: new URL('oauth-callback.html', location.href).href,
        })]);
      }
      try {
        const saved = sessionStorage.getItem(SESSION_KEY);
        if (saved) IdentityManager.initialize(JSON.parse(saved));
      } catch (e) { /* storage unavailable or stale */ }
      const save = () => {
        try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(IdentityManager.toJSON())); } catch (e) { /* ignore */ }
      };
      IdentityManager.on('credential-create', save);
    }
    return IdentityManager;
  }

  /**
   * True if this tab already holds an unexpired credential that covers the
   * service: one for the service's server, or an ArcGIS Online portal
   * credential (the SDK then gets the service token without asking).
   */
  async function hasSession(url, cfg) {
    const IM = await prepareSignIn(cfg);
    const live = (c) => c && c.token && (!c.expires || c.expires > Date.now() + 60e3);
    const host = (u) => { try { return new URL(u).host.toLowerCase(); } catch (e) { return ''; } };
    const h = host(url), agol = /(^|\.)arcgis\.com$/.test(h);
    if ((IM.credentials || []).some((c) => live(c) &&
      (host(c.server) === h || (agol && /(^|\.)arcgis\.com$/.test(host(c.server)))))) return true;
    // Ask the SDK too: it never prompts here, and resolves only if it already
    // holds (or can renew without the user) a credential for the resource.
    for (const res of [url, cfg && cfg.portalUrl ? `${cfg.portalUrl.replace(/\/+$/, '')}/sharing` : null]) {
      if (!res) continue;
      try {
        const c = await IM.checkSignInStatus(res);
        if (live(c)) return true;
      } catch (e) { /* not signed in for this resource */ }
    }
    return false;
  }

  /** Sign in (popup or dialog) if needed; resolves to a token for `url`. Call from a click. */
  async function signIn(url, cfg) {
    const IM = await prepareSignIn(cfg);
    const c = await IM.getCredential(url);
    return c.token;
  }

  // ---------- helpers ----------
  async function getJSON(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${url.split('?')[0]}`);
    const j = await r.json();
    if (j.error) {
      const err = new Error(`${j.error.message || 'Service error'} (${j.error.code || '?'})`);
      err.code = j.error.code;
      throw err;
    }
    return j;
  }
  async function pool(items, n, fn) {
    let next = 0;
    const worker = async () => { while (next < items.length) { const i = next++; await fn(items[i], i); } };
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  }
  const nyHour = (ms) => +new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(ms);
  const nyDate = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(ms);

  /** Tile pyramid level geometry covering the service extent. */
  function levelGeom(info, level) {
    const ti = info.tileInfo, lod = ti.lods.find((l) => l.level === level);
    if (!lod) throw new Error(`Service has no tile level ${level}`);
    const r = lod.resolution, ox = ti.origin.x, oy = ti.origin.y, ts = ti.cols;
    const ex = info.fullExtent || info.extent;
    const c0 = Math.floor((ex.xmin - ox) / r), c1 = Math.ceil((ex.xmax - ox) / r) - 1;
    const r0 = Math.floor((oy - ex.ymax) / r), r1 = Math.ceil((oy - ex.ymin) / r) - 1;
    const tc0 = Math.floor(c0 / ts), tc1 = Math.floor(c1 / ts);
    const tr0 = Math.floor(r0 / ts), tr1 = Math.floor(r1 / ts);
    const tiles = [];
    for (let tr = tr0; tr <= tr1; tr++) for (let tc = tc0; tc <= tc1; tc++) tiles.push([tr, tc]);
    return { level, r, ox, oy, ts, ex, tc0, tr0, MW: (tc1 - tc0 + 1) * ts, MH: (tr1 - tr0 + 1) * ts, tiles };
  }

  /** Mosaic index (or -1) for service-CRS point (x, y). */
  function mosaicIndex(L, x, y) {
    if (!(x >= L.ex.xmin && x < L.ex.xmax && y > L.ex.ymin && y <= L.ex.ymax)) return -1;
    const col = Math.floor((x - L.ox) / L.r) - L.tc0 * L.ts;
    const row = Math.floor((L.oy - y) / L.r) - L.tr0 * L.ts;
    return row * L.MW + col;
  }

  /** For each heat-grid cell, the nearest pixel of level L (projected via a coarse lattice). */
  function heatIndex(G, L, fwd) {
    const { width: W, height: H, west, north, res } = G, S = 8;
    const nx = Math.ceil(W / S) + 1, ny = Math.ceil(H / S) + 1;
    const lx = new Float64Array(nx * ny), ly = new Float64Array(nx * ny);
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const p = fwd([west + (i * S + 0.5) * res, north - (j * S + 0.5) * res]);
        lx[j * nx + i] = p[0]; ly[j * nx + i] = p[1];
      }
    }
    const idx = new Int32Array(W * H);
    for (let r = 0; r < H; r++) {
      const j = Math.floor(r / S), fy = (r - j * S) / S;
      for (let c = 0; c < W; c++) {
        const i = Math.floor(c / S), fx = (c - i * S) / S;
        const a = j * nx + i, b = a + 1, d = a + nx, e = d + 1;
        const x = (lx[a] * (1 - fx) + lx[b] * fx) * (1 - fy) + (lx[d] * (1 - fx) + lx[e] * fx) * fy;
        const y = (ly[a] * (1 - fx) + ly[b] * fx) * (1 - fy) + (ly[d] * (1 - fx) + ly[e] * fx) * fy;
        idx[r * W + c] = mosaicIndex(L, x, y);
      }
    }
    return idx;
  }

  /**
   * The model leaves building footprints empty at 5 m. The service's coarser
   * tile levels keep a single 5 m pixel per cell, so a cell that lands on a
   * building comes back empty, whereas the local build averages whatever part
   * of the cell has data. Fill such isolated holes (inside the service extent,
   * at least 3 of 8 neighbours valid) with the neighbours' mean to match.
   */
  function fillHoles(q, idx, W, H) {
    const holes = [];
    for (let r = 1; r < H - 1; r++) {
      for (let c = 1; c < W - 1; c++) {
        const k = r * W + c;
        if (q[k] !== ND16 || idx[k] < 0) continue;
        let s = 0, n = 0;
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            const v = q[k + dr * W + dc];
            if (v !== ND16 && (dr || dc)) { s += v; n++; }
          }
        }
        if (n >= 3) holes.push(k, Math.round(s / n));
      }
    }
    for (let i = 0; i < holes.length; i += 2) q[holes[i]] = holes[i + 1];   // apply after scanning
  }

  /** Fetch and decode every tile of one slice into a Float32 mosaic (NaN = no data). */
  async function readSlice(url, token, L, sliceId, nodata, mosaic, onTile) {
    mosaic.fill(NaN);
    await pool(L.tiles, TILE_CONCURRENCY, async ([tr, tc]) => {
      const res = await fetch(`${url}/tile/${L.level}/${tr}/${tc}?sliceId=${sliceId}&token=${encodeURIComponent(token)}`);
      if (res.status === 404) { onTile(); return; }          // empty tile
      if (!res.ok) throw new Error(`tile ${L.level}/${tr}/${tc} slice ${sliceId}: HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      const head = new Uint8Array(buf, 0, Math.min(5, buf.byteLength));
      if (String.fromCharCode(...head) !== 'Lerc2' && String.fromCharCode(...head.slice(0, 4)) !== 'CntZ') {
        let msg = 'unexpected tile format';
        try { msg = JSON.parse(new TextDecoder().decode(buf)).error.message; } catch (e) { /* not JSON */ }
        throw new Error(`tile ${L.level}/${tr}/${tc}: ${msg}`);
      }
      const pb = window.Lerc.decode(buf);
      const px = pb.pixels[0], m = pb.mask, w = pb.width, h = pb.height;
      const x0 = (tc - L.tc0) * L.ts, y0 = (tr - L.tr0) * L.ts;
      for (let i = 0; i < h; i++) {
        const o = (y0 + i) * L.MW + x0;
        for (let j = 0; j < w; j++) {
          const k = i * w + j, v = px[k];
          if ((!m || m[k]) && v !== nodata && Number.isFinite(v)) mosaic[o + j] = v;
        }
      }
      onTile();
    });
  }

  function sliceFinder(slices) {
    const map = new Map();
    for (const s of slices) {
      const defs = s.multidimensionalDefinition || [];
      if (!defs.length) continue;
      const key = { v: defs[0].variableName, t: null, z: null };
      for (const d of defs) {
        if (d.dimensionName === 'StdTime') key.t = Math.round(d.values[0]);
        else if (d.dimensionName === 'StdZ') key.z = +d.values[0];
      }
      map.set(`${key.v}|${key.t}|${key.z}`, s.sliceId);
    }
    return (v, t, z = null) => {
      const id = map.get(`${v}|${Math.round(t)}|${z}`);
      if (id == null) throw new Error(`Service has no slice for ${v} at ${new Date(t).toISOString()}${z != null ? ` / ${z} m` : ''}`);
      return id;
    };
  }

  /**
   * Load the heat variables (and 2.5 m wind if the manifest has a wind grid)
   * for manifest M from image service `src` = { url, level, windLevel }.
   * Returns { data: { var: [Uint16Array] }, wind: [Int16Array] | null }.
   */
  async function load(src, M, token, vars, onProgress = () => {}) {
    if (!window.Lerc || !window.proj4) throw new Error('lerc / proj4 libraries are not loaded');
    await window.Lerc.load({ locateFile: () => LERC_WASM });
    const url = src.url.replace(/\/+$/, '');
    const tq = `token=${encodeURIComponent(token)}`;
    const [info, sl] = await Promise.all([getJSON(`${url}?f=json&${tq}`), getJSON(`${url}/slices?f=json&${tq}`)]);
    let nodata = -9999;
    try {
      const kp = await getJSON(`${url}/keyProperties?f=json&${tq}`);
      const nd = kp.BandProperties && kp.BandProperties[0] && kp.BandProperties[0].NoData;
      if (nd != null && isFinite(+nd)) nodata = +nd;
    } catch (e) { /* keep default */ }

    const wkid = info.spatialReference.latestWkid || info.spatialReference.wkid;
    const m = /^32(6|7)(\d\d)$/.exec(String(wkid)) || /^269(\d\d)$/.exec(String(wkid));
    if (!m) throw new Error(`Unsupported service spatial reference ${wkid}`);
    const zone = m.length === 3 ? +m[2] : +m[1], south = m.length === 3 && m[1] === '7';
    const utm = `+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=${wkid >= 32600 ? 'WGS84' : 'NAD83'} +units=m +no_defs`;
    const toUtm = window.proj4('EPSG:3857', utm).forward;
    const toLL = window.proj4('EPSG:3857', 'EPSG:4326').forward;

    // Match the manifest's local hours to the service's time slices.
    const find = sliceFinder(sl.slices || []);
    const times = [...new Set((sl.slices || []).flatMap((s) => (s.multidimensionalDefinition || [])
      .filter((d) => d.dimensionName === 'StdTime').map((d) => Math.round(d.values[0]))))].sort((a, b) => a - b);
    const tms = M.times.map((t) => {
      const ms = times.find((x) => nyHour(x) === t.hour && (!M.date || nyDate(x) === M.date));
      if (ms == null) throw new Error(`Service has no time slice for ${M.date || ''} ${t.hour}:00 Eastern`);
      return ms;
    });

    const LH = levelGeom(info, src.level != null ? src.level : 3);
    const wantWind = !!M.wind;
    const LW = wantWind ? levelGeom(info, src.windLevel != null ? src.windLevel : 2) : null;
    const total = vars.length * tms.length * LH.tiles.length + (wantWind ? 2 * tms.length * LW.tiles.length : 0);
    let done = 0;
    const tick = () => { done++; onProgress(done, total); };
    onProgress(0, total);

    // Heat variables.
    const G = M.grid, idx = heatIndex(G, LH, toUtm), N = G.width * G.height;
    const mosaic = new Float32Array(LH.MW * LH.MH);
    const data = {};
    for (const v of vars) {
      data[v] = [];
      for (const t of tms) {
        await readSlice(url, token, LH, find(v, t), nodata, mosaic, tick);
        const q = new Uint16Array(N);
        for (let k = 0; k < N; k++) {
          const i = idx[k], x = i >= 0 ? mosaic[i] : NaN;
          q[k] = Number.isNaN(x) ? ND16 : Math.max(0, Math.min(ND16 - 1, Math.round(x * 100)));
        }
        fillHoles(q, idx, G.width, G.height);
        data[v].push(q);
      }
    }

    // 2.5 m wind: mean of the level's pixels in a 3 x 3 window around each wind
    // cell centre, rotated from UTM grid north to true north.
    let wind = null;
    if (wantWind) {
      const WG = M.wind, WN = WG.width * WG.height, h = WG.height_m || 2.5;
      const cent = new Int32Array(WN), cg = new Float32Array(WN), sg = new Float32Array(WN);
      const cm = (zone - 1) * 6 - 180 + 3;
      for (let r = 0; r < WG.height; r++) {
        for (let c = 0; c < WG.width; c++) {
          const p = [WG.west + (c + 0.5) * WG.res, WG.north - (r + 0.5) * WG.res];
          const u = toUtm(p), ll = toLL(p), k = r * WG.width + c;
          cent[k] = mosaicIndex(LW, u[0], u[1]);
          const g = Math.atan(Math.tan((ll[0] - cm) * Math.PI / 180) * Math.sin(ll[1] * Math.PI / 180));
          cg[k] = Math.cos(g); sg[k] = Math.sin(g);
        }
      }
      const mu = new Float32Array(LW.MW * LW.MH), mv = new Float32Array(LW.MW * LW.MH);
      const avg = (mos, i) => {
        let s = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const j = i + dy * LW.MW + dx;
            if (j >= 0 && j < mos.length && !Number.isNaN(mos[j])) { s += mos[j]; n++; }
          }
        }
        return n ? s / n : NaN;
      };
      wind = [];
      for (const t of tms) {
        await readSlice(url, token, LW, find('u', t, h), nodata, mu, tick);
        await readSlice(url, token, LW, find('v', t, h), nodata, mv, tick);
        const q = new Int16Array(2 * WN).fill(ND_WIND);
        for (let k = 0; k < WN; k++) {
          const i = cent[k];
          if (i < 0) continue;
          const u = avg(mu, i), v = avg(mv, i);
          if (Number.isNaN(u) || Number.isNaN(v)) continue;
          const ut = u * cg[k] + v * sg[k], vt = -u * sg[k] + v * cg[k];
          q[k] = Math.max(-32767, Math.min(32767, Math.round(ut * 100)));
          q[WN + k] = Math.max(-32767, Math.min(32767, Math.round(vt * 100)));
        }
        wind.push(q);
      }
    }
    return { data, wind };
  }

  /** Per-frame statistics (degF) of uint16 frames, optionally inside a mask. */
  function frameStats(q, mask) {
    const hist = new Uint32Array(65536);
    let n = 0, sum = 0, mn = Infinity, mx = -Infinity;
    for (let k = 0; k < q.length; k++) {
      const v = q[k];
      if (v === ND16 || (mask && !mask[k])) continue;
      hist[v]++; n++; sum += v;
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    if (!n) return null;
    const pct = (p) => { let acc = 0; const t = n * p; for (let i = 0; i < 65535; i++) { acc += hist[i]; if (acc >= t) return i / 100; } return mx / 100; };
    return { min: mn / 100, max: mx / 100, mean: Math.round(sum / n) / 100, p95: pct(0.95), p999: pct(0.999), valid_cells: n };
  }

  /** Forget this tab's credentials (after an expired / rejected token). */
  async function signOut() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch (e) { /* ignore */ }
    if (sdkPromise) (await sdkPromise).IdentityManager.destroyCredentials();
  }
  const isAuthError = (e) => [401, 403, 498, 499].includes(e && e.code) ||
    /HTTP 40[13]\b|\((49[89]|40[13])\)|token/i.test((e && e.message) || '');

  /**
   * Loader-screen flow shared by both viewers: if this browser tab already
   * holds a valid sign-in, load straight away; otherwise ask with a button
   * (a sign-in popup must start from a click). Load with progress, and on
   * failure offer "Try again".
   * ui = { msg, bar, actions, primary, datasetLabel }
   */
  async function loadWithUi(src, M, vars, cfg, ui) {
    const say = (t, err = false) => { ui.msg.textContent = t; ui.msg.classList.toggle('error', err); };
    const ask = (text, label, err = false) => new Promise((resolve) => {
      say(text, err);
      ui.primary.textContent = label;
      ui.primary.disabled = false;
      ui.actions.hidden = false;
      ui.primary.onclick = () => { ui.actions.hidden = true; resolve(); };
    });
    const where = src.label || 'ArcGIS image service';
    let clicked = false;
    for (;;) {
      try {
        say(`Connecting to the ${where}…`);
        if (!clicked && !(await hasSession(src.url, cfg))) {
          await ask(`${ui.datasetLabel} is read live from the ${where}. ` +
            'Sign in with your City ArcGIS account to load it.', 'Sign in with City ArcGIS');
        }
        clicked = false;
        say('Waiting for sign-in…');
        const token = await signIn(src.url, cfg);
        say(`Loading from the ${where}…`);
        return await load(src, M, token, vars, (d, t) => {
          ui.bar.style.width = `${(d / t) * 100}%`;
          say(`Loading from the ${where}… ${d} / ${t} tiles`);
        });
      } catch (e) {
        console.error(e);
        const aborted = /abort|cancel/i.test(`${e && (e.name || '')} ${e && (e.message || '')}`);
        if (!aborted && isAuthError(e)) await signOut();
        await ask(aborted ? 'Sign-in was cancelled.'
          : `Could not load from the ${where}:\n${(e && e.message) || e}`,
        'Try again', true);
        clicked = true;
      }
    }
  }

  window.HeatLive = { prepareSignIn, signIn, signOut, hasSession, load, loadWithUi, frameStats };
})();
