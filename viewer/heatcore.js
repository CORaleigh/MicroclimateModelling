/* Shared settings and helpers for the 2D (index.html) and 3D (3d.html) heat
 * viewers. Risk-category thresholds live here only, so both viewers agree. */
(() => {
  'use strict';

  const VAR_ORDER = ['temperature', 'heat_index', 'wbgt'];
  const VAR_SHORT = { temperature: 'Temperature', heat_index: 'Heat index', wbgt: 'WBGT' };
  const VAR_DESC = {
    temperature: 'Air temperature 2.5 m above the ground.',
    heat_index: 'How hot it feels once humidity is factored in (shade conditions).',
    wbgt: 'Wet bulb globe temperature: heat stress from temperature, humidity, sun and wind.',
  };
  const LINE_COLORS = { temperature: '#ffa94d', heat_index: '#f06595', wbgt: '#4dabf7' };
  const RAMP = ['#313695', '#4575b4', '#74add1', '#abd9e9', '#e0f3f8', '#ffffbf',
                '#fee090', '#fdae61', '#f46d43', '#d73027', '#a50026'];

  // Risk categories (NWS heat index chart; NWS WBGT risk levels). Validate
  // these thresholds against the guidance your program follows.
  const CATEGORIES = {
    heat_index: [
      { lo: -Infinity, hi: 80, name: 'Below caution', color: '#5b8fc7' },
      { lo: 80, hi: 90, name: 'Caution', color: '#f4e04d' },
      { lo: 90, hi: 103, name: 'Extreme caution', color: '#f7a23b' },
      { lo: 103, hi: 125, name: 'Danger', color: '#e5432b' },
      { lo: 125, hi: Infinity, name: 'Extreme danger', color: '#8c1d6e' },
    ],
    wbgt: [
      { lo: -Infinity, hi: 80, name: 'Low', color: '#4cae6e' },
      { lo: 80, hi: 85, name: 'Moderate', color: '#f4e04d' },
      { lo: 85, hi: 88, name: 'High', color: '#f7a23b' },
      { lo: 88, hi: 90, name: 'Very high', color: '#e5432b' },
      { lo: 90, hi: Infinity, name: 'Extreme', color: '#8c1d6e' },
    ],
  };

  // Alpha (0-255) applied to heat cells outside the city limits.
  const OUTSIDE_ALPHA = 64;

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  function hexToRgb(h) {
    const n = parseInt(h.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const RAMP_RGB = RAMP.map(hexToRgb);
  function rampColor(f) {
    f = clamp(f, 0, 1) * (RAMP_RGB.length - 1);
    const i = Math.min(Math.floor(f), RAMP_RGB.length - 2), t = f - i;
    const a = RAMP_RGB[i], b = RAMP_RGB[i + 1];
    return [0, 1, 2].map((k) => Math.round(a[k] + (b[k] - a[k]) * t));
  }
  function categoryOf(v, val) {
    const cats = CATEGORIES[v];
    return cats ? cats.find((c) => val >= c.lo && val < c.hi) : null;
  }
  function shortHour(h) {
    return `${h % 12 === 0 ? 12 : h % 12} ${h >= 12 ? 'PM' : 'AM'}`;
  }
  function fmtHour(h) {
    let hh = Math.floor(h + 1e-6), mm = Math.round((h - hh) * 60);
    if (mm === 60) { hh += 1; mm = 0; }
    const ap = hh % 24 >= 12 ? 'PM' : 'AM';
    const h12 = hh % 12 === 0 ? 12 : hh % 12;
    return `${h12}:${String(mm).padStart(2, '0')} ${ap}`;
  }

  window.HeatCore = {
    VAR_ORDER, VAR_SHORT, VAR_DESC, LINE_COLORS, RAMP, CATEGORIES, OUTSIDE_ALPHA,
    clamp, hexToRgb, rampColor, categoryOf, shortHour, fmtHour,
  };
})();
