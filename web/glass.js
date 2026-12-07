'use strict';
/*
 * Liquid glass.
 *
 * The optics are those of Liquid Glass System v3.0 by Hasib (HM-dev3),
 * https://github.com/HM-dev3/liquid-glass - MIT licence, copyright (c) 2026
 * Hasib (HM-dev3). Its fragment shader is used here nearly as written: every
 * pane is a rounded box described by a signed distance field, its bevel gives
 * a surface normal at each pixel, and a ray through that surface is bent by
 * Snell's law - refract(), with a slightly different index for red, green and
 * blue, which is the colour fringe along the rim. The light that comes out is
 * tinted by how much glass it crossed, veiled, and lit with a Fresnel rim, two
 * specular lobes and a hairline. Its presets, its settings and its spring dock
 * are kept as they are.
 *
 * What changes is the page around it. That engine draws a still stage over a
 * backdrop it paints itself; this panel scrolls, and its panes are ordinary
 * elements that come and go. So:
 *
 *  - the ground - four lights and a dot grid - is painted into one canvas,
 *    and it is both what the page shows and what every pane refracts;
 *  - the panes in the page (cards, list rows, the dashboard) are drawn into a
 *    canvas behind the page's words that scrolls with them, so a pane's glass
 *    cannot trail behind its text while a finger flings a list - it is only
 *    redrawn, a frame later, to re-aim what it bends;
 *  - the floating panes (header, dock, More) are drawn into a canvas between
 *    the page and their own words, so what scrolls under them goes behind the
 *    glass instead of being printed across it;
 *  - which elements are glass, and what kind, is the stylesheet's decision
 *    (the --lg property), so a list row can be a card on a phone and a line in
 *    a table on a desk without this file knowing about either.
 *
 * Nothing is drawn while nothing moves. Without WebGL, with the Simple look,
 * or with the power setting on CSS, the stylesheet's frosted glass is the
 * whole effect and this file only runs the dock's springs.
 */
(function () {
  const html = document.documentElement;
  const STORE_KEY = 'nexv-glass';

  /* ============================== settings =============================== */

  /* the engine's own defaults (its Obsidian preset), plus what this panel adds:
     where the power setting stands, an accent of its own, and the dock */
  const DEFAULTS = {
    preset: 'obsidian',
    power: 'eco',
    ior: 2.40,
    thickness: 40,
    bevel: 1.00,
    dispersion: 1.00,
    frost: 0.11,
    caustic: 1.50,
    lensZoom: 1.24,
    radiusScale: 1.00,
    radiusMode: 0.35,
    surfaceStyle: -1,
    tint: '#FFFFFF',
    tintDensity: 0.00,
    accent: '',
    edgeBorder: 0.24,
    cardVeil: 0.26,
    specular: 0.00,
    fresnel: 0.02,
    lightAzimuth: 275,
    lightElevation: 10,
    followCursor: true,
    liquidMotion: 0.45,
    springStiffness: 340,
    springDamping: 26,
    dragStretch: 1.00,
    rippleStrength: 1.00,
    tiltStrength: 0.85,
    textParallax: 1.00,
    compactOnScroll: true
  };

  const PRESETS = [
    { id: 'obsidian', name: 'Obsidian', dot: '#18181D', patch: {
      ior: 2.40, thickness: 40, bevel: 1.00, dispersion: 1.00, frost: 0.11,
      caustic: 1.50, lensZoom: 1.24, tint: '#FFFFFF', tintDensity: 0.00,
      specular: 0.00, fresnel: 0.02, lightAzimuth: 275, lightElevation: 10, liquidMotion: 0.45 } },
    { id: 'ios26', name: 'iOS Bubble', dot: '#E4E4EC', patch: {
      ior: 1.72, thickness: 32, bevel: 0.92, dispersion: 0.72, frost: 0.08,
      caustic: 1.15, lensZoom: 1.32, tint: '#FFFFFF', tintDensity: 0.04,
      specular: 0.36, fresnel: 0.42, lightAzimuth: 300, lightElevation: 38, liquidMotion: 0.70 } },
    { id: 'crown', name: 'Crystal', dot: '#D0E4F8', patch: {
      ior: 1.54, thickness: 34, bevel: 0.88, dispersion: 0.65, frost: 0.04,
      caustic: 1.25, lensZoom: 1.20, tint: '#FFFFFF', tintDensity: 0.05,
      specular: 0.55, fresnel: 0.48, lightAzimuth: 315, lightElevation: 42, liquidMotion: 0.35 } },
    { id: 'hydro', name: 'Hydro', dot: '#93C5FD', patch: {
      ior: 1.33, thickness: 42, bevel: 1.00, dispersion: 0.55, frost: 0.02,
      caustic: 1.40, lensZoom: 1.36, tint: '#F0F9FF', tintDensity: 0.06,
      specular: 0.48, fresnel: 0.38, lightAzimuth: 295, lightElevation: 45, liquidMotion: 0.85 } },
    { id: 'burgundy', name: 'Burgundy', dot: '#9E1B3B', patch: {
      ior: 1.92, thickness: 36, bevel: 0.95, dispersion: 0.85, frost: 0.14,
      caustic: 1.30, lensZoom: 1.22, tint: '#9E1B3B', tintDensity: 0.42,
      specular: 0.28, fresnel: 0.32, lightAzimuth: 285, lightElevation: 24, liquidMotion: 0.50 } },
    { id: 'frosted', name: 'Frosted', dot: '#A1A1AA', patch: {
      ior: 1.48, thickness: 28, bevel: 0.72, dispersion: 0.32, frost: 0.62,
      caustic: 0.50, lensZoom: 1.12, tint: '#F4F4F8', tintDensity: 0.18,
      specular: 0.18, fresnel: 0.24, lightAzimuth: 310, lightElevation: 40, liquidMotion: 0.25 } },
    { id: 'daylight', name: 'Daylight', dot: '#F4F4F6', patch: {
      ior: 1.65, thickness: 32, bevel: 0.90, dispersion: 0.68, frost: 0.10,
      caustic: 0.95, lensZoom: 1.28, tint: '#FFFFFF', tintDensity: 0.10,
      specular: 0.44, fresnel: 0.38, lightAzimuth: 305, lightElevation: 44, liquidMotion: 0.55 } },
    { id: 'eco', name: 'Feather Eco', dot: '#36D399', patch: {
      ior: 1.50, thickness: 24, bevel: 0.85, dispersion: 0.00, frost: 0.00,
      caustic: 0.60, lensZoom: 1.18, tint: '#FFFFFF', tintDensity: 0.04,
      specular: 0.16, fresnel: 0.20, lightAzimuth: 285, lightElevation: 28, liquidMotion: 0.30 } }
  ];

  const TINTS = ['#FFFFFF', '#9E1B3B', '#D4DCE8', '#E2B478', '#7AD8C0', '#111116'];
  const ACCENTS = ['#C82B52', '#FFFFFF', '#3B82F6', '#10B981', '#F59E0B', '#06B6D4', '#F43F5E'];

  /* the inspector's sliders, with its ranges, grouped the way it groups them */
  const CONTROLS = [
    { title: 'Refraction & lens', items: [
      { key: 'ior', label: 'Refractive index (IOR)', min: 1.05, max: 2.40, step: 0.01, decimals: 2 },
      { key: 'thickness', label: 'Glass thickness', min: 4, max: 48, step: 1, decimals: 0, unit: 'px' },
      { key: 'bevel', label: 'Bevel curvature', min: 0.10, max: 1.00, step: 0.02, decimals: 2 },
      { key: 'dispersion', label: 'Chromatic dispersion', min: 0.00, max: 1.00, step: 0.02, decimals: 2 },
      { key: 'frost', label: 'Surface frost', min: 0.00, max: 1.00, step: 0.01, decimals: 2 },
      { key: 'caustic', label: 'Caustic glow', min: 0.00, max: 1.50, step: 0.02, decimals: 2 },
      { key: 'lensZoom', label: 'Lens magnification', min: 1.00, max: 1.45, step: 0.01, decimals: 2, unit: '×' },
      { key: 'radiusScale', label: 'Corner radius scale', min: 0.25, max: 1.00, step: 0.01, decimals: 2 },
      { key: 'radiusMode', label: 'Corner contour tension', min: 0.00, max: 1.00, step: 0.02, decimals: 2 }
    ] },
    { title: 'Material, edge & light', items: [
      { key: 'tintDensity', label: 'Tint absorption', min: 0.00, max: 1.00, step: 0.02, decimals: 2 },
      { key: 'cardVeil', label: 'Card backing veil', min: 0.00, max: 0.75, step: 0.02, decimals: 2 },
      { key: 'edgeBorder', label: 'Edge hairline rim', min: 0.00, max: 1.00, step: 0.02, decimals: 2 },
      { key: 'specular', label: 'Specular gloss', min: 0.00, max: 1.50, step: 0.02, decimals: 2 },
      { key: 'fresnel', label: 'Fresnel glow', min: 0.00, max: 1.50, step: 0.02, decimals: 2 },
      { key: 'lightAzimuth', label: 'Light angle', min: 0, max: 360, step: 1, decimals: 0, unit: '°' },
      { key: 'lightElevation', label: 'Light elevation', min: 5, max: 85, step: 1, decimals: 0, unit: '°' }
    ] },
    { title: 'Motion & spring physics', items: [
      { key: 'liquidMotion', label: 'Liquid motion', min: 0.00, max: 1.00, step: 0.02, decimals: 2 },
      { key: 'springStiffness', label: 'Spring stiffness', min: 140, max: 600, step: 5, decimals: 0 },
      { key: 'springDamping', label: 'Spring damping', min: 12, max: 48, step: 1, decimals: 0 },
      { key: 'dragStretch', label: 'Drag velocity stretch', min: 0.00, max: 1.60, step: 0.05, decimals: 2 },
      { key: 'rippleStrength', label: 'Click ripple', min: 0.00, max: 1.40, step: 0.05, decimals: 2 },
      { key: 'tiltStrength', label: '3D tilt depth', min: 0.00, max: 1.20, step: 0.05, decimals: 2 },
      { key: 'textParallax', label: 'Text parallax', min: 0.00, max: 1.50, step: 0.05, decimals: 2 }
    ] }
  ];
  const RANGES = {};
  for (const group of CONTROLS) for (const item of group.items) RANGES[item.key] = item;

  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const isHex = (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);

  /* whatever is stored is checked against the ranges: a hand-edited value or
     one from an older version must not be able to break the shader */
  function sanitize(input) {
    const out = Object.assign({}, DEFAULTS);
    if (!input || typeof input !== 'object') return out;
    for (const key of Object.keys(DEFAULTS)) {
      if (!(key in input)) continue;
      const value = input[key];
      const range = RANGES[key];
      if (range) {
        const n = Number(value);
        if (Number.isFinite(n)) out[key] = clamp(n, range.min, range.max);
      } else if (key === 'tint') {
        if (isHex(value)) out.tint = value.toUpperCase();
      } else if (key === 'accent') {
        out.accent = isHex(value) ? value.toUpperCase() : '';
      } else if (key === 'power') {
        if (['eco', 'ultra', 'css'].includes(value)) out.power = value;
      } else if (key === 'surfaceStyle') {
        const n = Number(value);
        if ([-1, 0, 1, 2].includes(n)) out.surfaceStyle = n;
      } else if (key === 'preset') {
        out.preset = PRESETS.some((p) => p.id === value) ? value : 'custom';
      } else if (typeof DEFAULTS[key] === 'boolean') {
        out[key] = !!value;
      }
    }
    return out;
  }

  function load() {
    try { return sanitize(JSON.parse(localStorage.getItem(STORE_KEY) || 'null')); } catch (_) { return sanitize(null); }
  }
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (_) { /* private mode */ }
  }

  const state = load();
  const listeners = new Set();

  function hexToRgb(hex) {
    const clean = String(hex || '#FFFFFF').replace('#', '');
    const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean.padEnd(6, 'F');
    const n = parseInt(full, 16);
    const v = Number.isFinite(n) ? n : 0xFFFFFF;
    return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
  }

  /* ============================== the shader ============================= */

  const VERT_SRC = `
    attribute vec2 a_pos;
    uniform vec4 u_rect;
    varying vec2 v_uv;
    void main() {
      v_uv = a_pos;
      vec2 screenUV = u_rect.xy + a_pos * u_rect.zw;
      gl_Position = vec4(screenUV.x * 2.0 - 1.0, 1.0 - screenUV.y * 2.0, 0.0, 1.0);
    }
  `;

  /*
   * The engine's fragment shader. Three things differ: the ground is sampled
   * through u_texRect, because the canvas a pane is drawn into is not always
   * laid over the ground the same way; every offset into the ground is scaled
   * by u_uvScale, because the ground reaches past the top and bottom of the
   * screen so a pane scrolling into view already has something to bend; and
   * the result is multiplied by u_opacity, so a pane can fade with its words.
   */
  const FRAG_SRC = `
    precision highp float;
    varying vec2 v_uv;

    uniform sampler2D u_bg;
    uniform vec4 u_rect;
    uniform vec4 u_texRect;
    uniform vec2 u_uvScale;
    uniform float u_opacity;
    uniform vec2 u_size;
    uniform vec2 u_pointer;
    uniform vec2 u_tilt;
    uniform float u_hover;
    uniform float u_press;
    uniform float u_time;
    uniform float u_type;
    uniform float u_ior;
    uniform float u_thickness;
    uniform float u_bevel;
    uniform float u_dispersion;
    uniform float u_frost;
    uniform float u_caustic;
    uniform float u_lensZoom;
    uniform vec3 u_tint;
    uniform float u_tintDensity;
    uniform float u_specular;
    uniform float u_fresnel;
    uniform vec3 u_lightDir;
    uniform float u_radiusNorm;
    uniform float u_liquidMotion;
    uniform vec4 u_ripple;
    uniform float u_quality;
    uniform float u_lightMode;
    uniform float u_edgeBorder;
    uniform float u_minRim;
    uniform float u_veilAlpha;
    uniform float u_contour;
    uniform float u_bevelMax;
    uniform vec2 u_texPx;

    float smax(float a, float b, float k) {
      float h = max(k - abs(a - b), 0.0) / max(k, 0.0005);
      return max(a, b) + h * h * k * 0.25;
    }

    float sdRoundedBox(vec2 p, vec2 b, float r) {
      vec2 q = abs(p) - b + r;
      return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
    }

    float sdSmoothBox(vec2 p, vec2 b, float r, float k) {
      vec2 q = abs(p) - b + r;
      return min(smax(q.x, q.y, k), 0.0) + length(max(q, 0.0)) - r;
    }

    float shapeSDF(vec2 p, vec2 halfExt, float rad, float inset, float wobble) {
      return sdRoundedBox(p, halfExt - inset, rad) - wobble;
    }

    float shapeSmoothSDF(vec2 p, vec2 halfExt, float rad, float smoothK, float inset, float wobble) {
      return sdSmoothBox(p, halfExt - inset, rad, smoothK) - wobble;
    }

    vec2 cl(vec2 uv) { return clamp(uv, 0.002, 0.998); }

    vec3 sampleBg(vec2 uv, float blurAmt) {
      vec2 r = vec2(blurAmt) * u_uvScale;
      if (blurAmt < 0.0005 || max(r.x * u_texPx.x, r.y * u_texPx.y) < 1.0) {
        return texture2D(u_bg, cl(uv)).rgb;
      }
      if (u_quality > 0.5) {
        vec3 acc = texture2D(u_bg, cl(uv)).rgb * 0.28;
        acc += texture2D(u_bg, cl(uv + vec2( r.x, 0.0))).rgb * 0.12;
        acc += texture2D(u_bg, cl(uv + vec2(-r.x, 0.0))).rgb * 0.12;
        acc += texture2D(u_bg, cl(uv + vec2(0.0,  r.y))).rgb * 0.12;
        acc += texture2D(u_bg, cl(uv + vec2(0.0, -r.y))).rgb * 0.12;
        acc += texture2D(u_bg, cl(uv + vec2( r.x * 0.7,  r.y * 0.7))).rgb * 0.06;
        acc += texture2D(u_bg, cl(uv + vec2(-r.x * 0.7,  r.y * 0.7))).rgb * 0.06;
        acc += texture2D(u_bg, cl(uv + vec2( r.x * 0.7, -r.y * 0.7))).rgb * 0.06;
        acc += texture2D(u_bg, cl(uv + vec2(-r.x * 0.7, -r.y * 0.7))).rgb * 0.06;
        return acc;
      }
      vec2 d = r * 0.78;
      vec3 acc = texture2D(u_bg, cl(uv + vec2( d.x,  d.y))).rgb * 0.25;
      acc += texture2D(u_bg, cl(uv + vec2(-d.x,  d.y))).rgb * 0.25;
      acc += texture2D(u_bg, cl(uv + vec2( d.x, -d.y))).rgb * 0.25;
      acc += texture2D(u_bg, cl(uv + vec2(-d.x, -d.y))).rgb * 0.25;
      return acc;
    }

    vec3 sampleBgDisp(vec2 uv, float blurAmt) {
      vec2 rr = vec2(blurAmt * 0.85) * u_uvScale;
      if (blurAmt < 0.0005 || max(rr.x * u_texPx.x, rr.y * u_texPx.y) < 1.0) {
        return texture2D(u_bg, cl(uv)).rgb;
      }
      if (u_quality > 0.5) {
        return sampleBg(uv, blurAmt);
      }
      vec2 r = vec2(blurAmt * 0.85) * u_uvScale;
      vec3 acc = texture2D(u_bg, cl(uv + vec2(0.0, r.y))).rgb;
      acc += texture2D(u_bg, cl(uv + vec2( r.x * 0.866, -r.y * 0.5))).rgb;
      acc += texture2D(u_bg, cl(uv + vec2(-r.x * 0.866, -r.y * 0.5))).rgb;
      return acc * 0.3333333;
    }

    void main() {
      float aspect = max(u_size.x / max(u_size.y, 1.0), 0.05);
      vec2 p = (v_uv - 0.5) * vec2(aspect, 1.0);
      vec2 halfExt = vec2(aspect * 0.5, 0.5);
      vec2 ptrP = (u_pointer - 0.5) * vec2(aspect, 1.0);
      float rad = min(u_radiusNorm, 0.49);
      float isDroplet = (u_type > 0.5 && u_type < 1.5) ? 1.0 : 0.0;
      /* the engine's small constants are fractions of the pane's height, which
         suits its components; a pane taller than 200px keeps their 200px size
         instead of growing a 16px inset and a 30px blur along its edge */
      float hs = min(1.0, 200.0 / max(u_size.y, 1.0));

      float inset = 0.01 * hs;
      float wobble = 0.0;
      float effRad = rad;
      if (isDroplet > 0.5) {
        effRad = min(rad, 0.45);
        float lm = u_liquidMotion;
        inset = mix(0.010, 0.030, clamp(lm * (0.45 + 0.55 * u_hover), 0.0, 1.0)) * hs;
        if (lm > 0.002) {
          float ang = atan(p.y, p.x);
          float wave = (0.010 * sin(ang * 3.0 + u_time * 2.1) + 0.006 * cos(ang * 5.0 - u_time * 2.6)) * lm;
          float pressWobble = 0.013 * u_press * sin(ang * 4.0 + u_time * 9.0) * lm;
          float pull = u_hover > 0.002 ? (u_hover * 0.028 * lm * exp(-length(p - ptrP) * 2.6)) : 0.0;
          wobble = wave + pressWobble + pull;
        }
      }

      float d = shapeSDF(p, halfExt, effRad, inset, wobble);
      float aa = max(1.35 / max(u_size.y, 24.0), 0.007 * hs);
      float alpha = 1.0 - smoothstep(-aa, aa, d);
      if (alpha <= 0.001) discard;

      float minDim = min(u_size.x, u_size.y);
      float bevelPx = mix(5.0, min(u_bevelMax, minDim * 0.44), u_bevel);
      float bevelWidth = bevelPx / max(u_size.y, 1.0);
      float edgeDist = clamp(-d / max(bevelWidth, 0.02 * hs), 0.0, 1.0);

      vec2 baseUV = u_texRect.xy + v_uv * u_texRect.zw;
      float blurR = u_frost * 0.013;
      float thickScale = u_thickness / 16.0;

      if (edgeDist >= 0.995 && u_ripple.w <= 0.001 && isDroplet < 0.5) {
        vec3 col = sampleBg(baseUV, blurR);
        float opticalPath = 0.18 * u_tintDensity * (0.65 + 0.35 * thickScale);
        if (opticalPath > 0.001) {
          col = col * exp(-(vec3(1.0) - u_tint) * opticalPath * 2.8) + u_tint * (opticalPath * 0.22);
        }
        if (u_veilAlpha > 0.001) {
          vec3 veilCol = u_lightMode > 0.5 ? mix(vec3(0.96, 0.96, 0.98), u_tint, 0.14) : mix(vec3(0.04, 0.04, 0.06), u_tint, 0.12);
          col = mix(col, veilCol, u_veilAlpha);
        }
        gl_FragColor = vec4(clamp(col, 0.0, 1.0) * alpha, alpha) * u_opacity;
        return;
      }

      float smoothK = max(effRad * (0.30 + 1.20 * u_contour), bevelWidth * 0.90);
      float eps = 0.004 * hs;
      float dS0 = shapeSmoothSDF(p, halfExt, effRad, smoothK, inset, wobble);
      vec2 grad = vec2(
        shapeSmoothSDF(p + vec2(eps, 0.0), halfExt, effRad, smoothK, inset, wobble) - dS0,
        shapeSmoothSDF(p + vec2(0.0, eps), halfExt, effRad, smoothK, inset, wobble) - dS0
      );
      float gLen = length(grad);
      grad = gLen > 0.0001 ? (grad / gLen) : vec2(0.0);

      float interiorFade = 1.0 - smoothstep(0.65, 1.0, edgeDist);
      float slope = 0.0;
      if (u_type < 0.5) {
        slope = pow(1.0 - edgeDist, 1.35) * interiorFade * 0.90;
      } else if (u_type < 1.5) {
        slope = pow(1.0 - edgeDist, 1.12) * interiorFade * 0.94;
      } else {
        slope = (1.0 - smoothstep(0.0, 0.85, edgeDist)) * interiorFade * 0.96;
      }

      vec3 N = normalize(vec3(grad * slope, sqrt(max(0.08, 1.0 - slope * slope))));

      if (isDroplet > 0.5 && u_liquidMotion > 0.005) {
        float capX = cos(p.x * 7.5 + u_time * 2.1) * sin(p.y * 6.5 - u_time * 1.7);
        float capY = sin(p.x * 6.5 - u_time * 1.9) * cos(p.y * 7.5 + u_time * 2.0);
        N = normalize(N + vec3(capX, capY, 0.0) * 0.06 * u_liquidMotion);
      }

      if (u_ripple.w > 0.001) {
        vec2 rp = (v_uv - u_ripple.xy) * vec2(aspect, 1.0) / hs;
        float rDist = length(rp);
        float wave = sin((rDist - u_ripple.z) * 26.0) * exp(-abs(rDist - u_ripple.z) * 6.0) * u_ripple.w * u_liquidMotion;
        vec2 rDir = normalize(rp + 1e-5);
        N = normalize(N + vec3(rDir * wave * 0.5, 0.0));
      }

      vec3 V = normalize(vec3(u_tilt * 0.34, 1.0));
      float disp = u_dispersion * 0.055;
      float refrStrength = 0.068 * thickScale;

      if (u_lensZoom > 1.005 || isDroplet > 0.5) {
        float pullAmt = clamp((u_lensZoom - 1.0) * 0.24, 0.0, 0.16);
        vec2 centerPull = (v_uv - 0.5) * u_texRect.zw * (-pullAmt * (1.0 - edgeDist * 0.38));
        baseUV += centerPull;
      }

      vec3 col;
      if (disp < 0.001 || (edgeDist > 0.82 && isDroplet < 0.5)) {
        vec3 refrG = refract(-V, N, 1.0 / max(1.01, u_ior));
        col = sampleBg(baseUV + refrG.xy * refrStrength * u_uvScale, blurR);
      } else {
        vec3 refrR = refract(-V, N, 1.0 / max(1.01, u_ior - disp));
        vec3 refrG = refract(-V, N, 1.0 / max(1.01, u_ior));
        vec3 refrB = refract(-V, N, 1.0 / max(1.01, u_ior + disp));
        col.r = sampleBgDisp(baseUV + refrR.xy * refrStrength * u_uvScale, blurR).r;
        col.g = sampleBgDisp(baseUV + refrG.xy * refrStrength * u_uvScale, blurR).g;
        col.b = sampleBgDisp(baseUV + refrB.xy * refrStrength * u_uvScale, blurR).b;
      }

      float wallFactor = pow(1.0 - edgeDist, 1.45);
      float opticalPath = mix(0.18, 1.0, wallFactor) * u_tintDensity * (0.65 + 0.35 * thickScale);
      if (opticalPath > 0.001) {
        col = col * exp(-(vec3(1.0) - u_tint) * opticalPath * 2.8) + u_tint * (opticalPath * 0.22);
      }

      if (u_veilAlpha > 0.001) {
        vec3 veilCol = u_lightMode > 0.5 ? mix(vec3(0.96, 0.96, 0.98), u_tint, 0.14) : mix(vec3(0.04, 0.04, 0.06), u_tint, 0.12);
        col = mix(col, veilCol, u_veilAlpha);
      }

      if (u_lightMode > 0.5) {
        float edgeShade = (1.0 - smoothstep(0.0, 0.24, edgeDist)) * 0.075;
        col -= vec3(edgeShade);
      }

      vec3 L1 = normalize(u_lightDir);
      vec3 H1 = normalize(L1 + V);
      vec3 L2 = normalize(vec3(-u_lightDir.x, -u_lightDir.y, u_lightDir.z * 0.75));
      vec3 H2 = normalize(L2 + V);

      float effSpec = max(u_specular, u_minRim * 0.55);
      float effFresnel = max(u_fresnel, u_minRim);

      float specPow = u_type > 1.5 ? 110.0 : (isDroplet > 0.5 ? 64.0 : 84.0);
      float spec1 = pow(max(dot(N, H1), 0.0), specPow) * 1.05 * effSpec;
      float spec2 = pow(max(dot(N, H2), 0.0), 34.0) * 0.30 * effSpec;

      float NdotV = max(dot(N, V), 0.0);
      float fresnel = pow(1.0 - NdotV, 3.0) * effFresnel;
      float rimHairline = smoothstep(0.09, 0.0, abs(edgeDist - 0.045));
      float lightBias = clamp(dot(N.xy, normalize(L1.xy)) * 0.5 + 0.55, 0.22, 1.15);
      float borderGlow = max(u_edgeBorder, u_minRim);

      if (u_type < 0.5) {
        col += vec3(0.98, 0.99, 1.0) * fresnel * 0.55;
        col += vec3(1.0) * (spec1 + spec2);
        col += (u_lightMode > 0.5 ? vec3(0.15, 0.15, 0.18) : vec3(1.0)) * rimHairline * lightBias * borderGlow * 0.48;
      } else if (isDroplet > 0.5) {
        float outerMeniscus = smoothstep(0.08, 0.0, abs(edgeDist - 0.06));
        float innerMeniscus = smoothstep(0.11, 0.0, abs(edgeDist - 0.26));
        col += vec3(1.0) * (outerMeniscus * 0.44 + innerMeniscus * 0.24) * effFresnel;
        col += vec3(0.96, 0.97, 1.0) * fresnel * 0.50;
        col += vec3(1.0) * (spec1 * 1.20 + spec2 * 0.50);
        col += (u_lightMode > 0.5 ? vec3(0.16, 0.16, 0.20) : vec3(1.0)) * rimHairline * lightBias * borderGlow * 0.55;
        float causticArc = pow(max(dot(N, normalize(vec3(-L1.xy, 0.45))), 0.0), 6.0) * (1.0 - edgeDist);
        col += mix(vec3(1.0), u_tint, 0.25) * causticArc * 0.28 * u_caustic;
      } else {
        float chamferRidge = smoothstep(0.09, 0.0, abs(edgeDist - 0.78));
        float outerBevel = smoothstep(0.08, 0.0, abs(edgeDist - 0.06));
        float glintSweep = exp(-pow((p.x * 0.75 + p.y * 0.55) / hs * 5.0 - (u_tilt.x * 0.6 + u_tilt.y * 0.35) * 5.0, 2.0));
        col += mix(vec3(1.0), u_tint, 0.35) * glintSweep * (0.24 + 0.18 * u_hover) * effSpec;
        col += mix(u_tint, vec3(1.0), 0.55) * fresnel * 0.60;
        col += vec3(1.0) * (chamferRidge * 0.28 + outerBevel * 0.34) * borderGlow;
        col += vec3(1.0, 0.96, 0.97) * (spec1 * 1.12 + spec2 * 0.44);
      }

      col = clamp(col, 0.0, 1.0);
      gl_FragColor = vec4(col * alpha, alpha) * u_opacity;
    }
  `;

  const UNIFORMS = [
    'u_bg', 'u_rect', 'u_texRect', 'u_uvScale', 'u_opacity', 'u_size', 'u_pointer', 'u_tilt',
    'u_hover', 'u_press', 'u_time', 'u_type', 'u_ior', 'u_thickness', 'u_bevel', 'u_dispersion',
    'u_frost', 'u_caustic', 'u_lensZoom', 'u_tint', 'u_tintDensity', 'u_specular', 'u_fresnel',
    'u_lightDir', 'u_radiusNorm', 'u_liquidMotion', 'u_ripple', 'u_quality', 'u_lightMode',
    'u_edgeBorder', 'u_minRim', 'u_veilAlpha', 'u_contour', 'u_bevelMax', 'u_texPx'
  ];

  /* ============================ capabilities ============================= */

  const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  const IS_BUDGET = (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4)
    || (navigator.deviceMemory && navigator.deviceMemory <= 4);
  const query = (q) => { try { return window.matchMedia(q); } catch (_) { return { matches: false, addEventListener() {} }; } };
  const reducedMotion = query('(prefers-reduced-motion: reduce)');
  const reducedTransparency = query('(prefers-reduced-transparency: reduce)');

  /* ============================== the ground ============================= */

  /*
   * The four lights and the dot grid, the same ground the stylesheet draws
   * for every other mode, read from the same custom properties so each skin
   * and both themes come out in their own colours. It reaches MARGIN beyond
   * the top and bottom of the screen: a pane drawn just before it scrolls into
   * view must already have something under it to refract.
   */
  function cssVar(name, fallback) {
    const v = getComputedStyle(html).getPropertyValue(name).trim();
    return v || fallback;
  }
  function rgbTriplet(name, fallback) {
    const parts = cssVar(name, fallback).split(',').map((x) => Number(x.trim()));
    return parts.length >= 3 && parts.every(Number.isFinite) ? parts.slice(0, 3) : fallback.split(',').map(Number);
  }

  function paintGround(canvas, vw, vh, margin, dpr) {
    const w = Math.max(1, Math.round(vw * dpr));
    const h = Math.max(1, Math.round((vh + margin * 2) * dpr));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.setTransform(dpr, 0, 0, dpr, 0, margin * dpr);   // CSS px, y = 0 at the top of the screen

    ctx.fillStyle = cssVar('--bg', '#070912');
    ctx.fillRect(0, -margin, vw, vh + margin * 2);

    const vmax = Math.max(vw, vh) / 100;
    const vhu = vh / 100;
    const lights = [
      { c: rgbTriplet('--l1', '88,101,255'), a: Number(cssVar('--a1', '.5')), x: 9 * vmax, y: 13 * vmax, r: 39 * vmax },
      { c: rgbTriplet('--l2', '170,84,245'), a: Number(cssVar('--a2', '.42')), x: vw - 4 * vmax, y: 12 * vhu + 32 * vmax, r: 32 * vmax },
      { c: rgbTriplet('--l3', '16,185,160'), a: Number(cssVar('--a3', '.34')), x: 11 * vmax, y: vh - 1 * vmax, r: 35 * vmax },
      { c: rgbTriplet('--l4', '240,74,150'), a: Number(cssVar('--a4', '.26')), x: vw - 9 * vmax, y: vh - 7 * vmax, r: 23 * vmax }
    ];
    for (const L of lights) {
      const a = Number.isFinite(L.a) ? L.a : 0.4;
      const g = ctx.createRadialGradient(L.x, L.y, 0, L.x, L.y, L.r);
      const [r, gg, b] = L.c;
      g.addColorStop(0, `rgba(${r},${gg},${b},${a})`);
      g.addColorStop(1, `rgba(${r},${gg},${b},0)`);
      ctx.fillStyle = g;
      ctx.fillRect(L.x - L.r, L.y - L.r, L.r * 2, L.r * 2);
    }

    /* the dot grid, faded towards the far corners the way the CSS masks it */
    const dot = cssVar('--dot', 'rgba(255,255,255,.05)');
    const layer = document.createElement('canvas');
    layer.width = w;
    layer.height = h;
    const lc = layer.getContext('2d');
    lc.setTransform(dpr, 0, 0, dpr, 0, margin * dpr);
    lc.fillStyle = dot;
    const step = 22;
    const top = -margin - ((-margin) % step + step) % step;
    for (let y = top + step / 2; y < vh + margin; y += step) {
      for (let x = step / 2; x < vw; x += step) {
        lc.beginPath();
        lc.arc(x, y, 1.05, 0, Math.PI * 2);
        lc.fill();
      }
    }
    lc.globalCompositeOperation = 'destination-in';
    lc.save();
    lc.translate(vw * 0.5, vh * 0.2);
    lc.scale(1.3 * vw, vh);
    const fade = lc.createRadialGradient(0, 0, 0, 0, 0, 1);
    fade.addColorStop(0, 'rgba(0,0,0,1)');
    fade.addColorStop(0.35, 'rgba(0,0,0,1)');
    fade.addColorStop(1, 'rgba(0,0,0,0)');
    lc.fillStyle = fade;
    lc.fillRect(-2, -2, 4, 4);
    lc.restore();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(layer, 0, 0);
  }

  /* ============================== a renderer ============================= */

  /* one WebGL context drawing panes into one canvas */
  class Renderer {
    constructor(canvas) {
      this.canvas = canvas;
      this.gl = null;
      this.ready = false;
      this.u = {};
      this.texW = 0;
      this.texH = 0;
      canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); this.ready = false; engine.lost(); });
      canvas.addEventListener('webglcontextrestored', () => { this.init(); engine.restored(); });
      this.init();
    }

    init() {
      const opts = {
        alpha: true, premultipliedAlpha: true, antialias: false, depth: false,
        stencil: false, preserveDrawingBuffer: false, powerPreference: 'low-power'
      };
      let gl = null;
      try {
        gl = this.canvas.getContext('webgl', opts) || this.canvas.getContext('experimental-webgl', opts);
      } catch (_) { gl = null; }
      if (!gl) return;
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
      };
      const vs = compile(gl.VERTEX_SHADER, VERT_SRC);
      const fs = compile(gl.FRAGMENT_SHADER, FRAG_SRC);
      if (!vs || !fs) return;
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return;
      gl.useProgram(prog);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
      const posLoc = gl.getAttribLocation(prog, 'a_pos');
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      for (const n of UNIFORMS) this.u[n] = gl.getUniformLocation(prog, n);
      /* WebGL drawn by the processor instead of a graphics card - Chrome does
         this when the card's driver is blocklisted - manages a few frames a
         second here, so such a browser keeps the CSS glass */
      try {
        const info = gl.getExtension('WEBGL_debug_renderer_info');
        const name = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
        this.software = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
      } catch (_) { this.software = false; }
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      this.gl = gl;
      this.prog = prog;
      this.tex = tex;
      this.texW = 0;
      this.texH = 0;
      this.ready = true;
    }

    size(cssW, cssH, dpr) {
      if (!this.ready) return;
      const w = Math.max(1, Math.floor(cssW * dpr));
      const h = Math.max(1, Math.floor(cssH * dpr));
      if (this.canvas.width !== w) this.canvas.width = w;
      if (this.canvas.height !== h) this.canvas.height = h;
      this.canvas.style.width = `${cssW}px`;
      this.canvas.style.height = `${cssH}px`;
      this.gl.viewport(0, 0, w, h);
    }

    upload(ground) {
      if (!this.ready) return;
      const gl = this.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      if (this.texW !== ground.width || this.texH !== ground.height) {
        this.texW = ground.width;
        this.texH = ground.height;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, ground);
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, ground);
      }
    }

    /*
     * Draw the panes. `place` maps a pane's rectangle on screen to where it
     * lands in this canvas; the ground is always addressed in screen terms.
     */
    draw(list, frame) {
      if (!this.ready) return;
      const gl = this.gl;
      const u = this.u;
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (!list.length) return;
      gl.useProgram(this.prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.tex);
      gl.uniform1i(u.u_bg, 0);

      const s = state;
      const tint = hexToRgb(s.tint);
      const az = (s.lightAzimuth * Math.PI) / 180;
      const el = (s.lightElevation * Math.PI) / 180;
      const baseLx = Math.cos(az) * Math.cos(el);
      const baseLy = Math.sin(az) * Math.cos(el);
      const baseLz = Math.sin(el);

      gl.uniform1f(u.u_time, frame.time);
      gl.uniform1f(u.u_ior, s.ior);
      gl.uniform1f(u.u_thickness, s.thickness);
      gl.uniform1f(u.u_bevel, s.bevel);
      gl.uniform1f(u.u_dispersion, s.dispersion);
      gl.uniform1f(u.u_frost, s.frost);
      gl.uniform1f(u.u_caustic, s.caustic);
      gl.uniform3f(u.u_tint, tint[0], tint[1], tint[2]);
      gl.uniform1f(u.u_tintDensity, s.tintDensity);
      gl.uniform1f(u.u_specular, s.specular);
      gl.uniform1f(u.u_fresnel, s.fresnel);
      gl.uniform1f(u.u_liquidMotion, frame.still ? 0 : s.liquidMotion);
      gl.uniform1f(u.u_quality, s.power === 'ultra' ? 1.0 : 0.0);
      gl.uniform1f(u.u_lightMode, frame.light ? 1.0 : 0.0);
      gl.uniform1f(u.u_edgeBorder, s.edgeBorder);
      gl.uniform1f(u.u_contour, s.radiusMode);
      gl.uniform2f(u.u_uvScale, 1.0, frame.vh / (frame.vh + frame.margin * 2));
      gl.uniform2f(u.u_texPx, this.texW || 1, this.texH || 1);

      for (const surf of list) {
        const r = surf.rect;
        let lx = baseLx;
        let ly = baseLy;
        if (s.followCursor && surf.hover > 0.01) {
          lx = baseLx * (1 - surf.hover * 0.45) + (surf.pointer.x - 0.5) * 1.4 * surf.hover;
          ly = baseLy * (1 - surf.hover * 0.45) + (surf.pointer.y - 0.5) * 1.4 * surf.hover;
        }
        const brPx = surf.radius || r.height * 0.5;
        /* the engine's floor of 3% of the height, held at 6px for tall panes */
        const radNorm = clamp((brPx * s.radiusScale) / Math.max(r.height, 1), Math.min(0.03, 6 / Math.max(r.height, 1)), 0.49);
        const type = s.surfaceStyle >= 0 ? s.surfaceStyle : surf.type;
        const place = frame.place(r);
        /* the ground: x across the screen, y from MARGIN above it */
        const gw = frame.vw;
        const gh = frame.vh + frame.margin * 2;
        gl.uniform4f(u.u_rect, place.x, place.y, place.w, place.h);
        gl.uniform4f(u.u_texRect, r.left / gw, (r.top + frame.margin) / gh, r.width / gw, r.height / gh);
        gl.uniform2f(u.u_size, r.width, r.height);
        gl.uniform2f(u.u_pointer, surf.pointer.x, surf.pointer.y);
        gl.uniform2f(u.u_tilt, surf.tilt.x, surf.tilt.y);
        gl.uniform1f(u.u_hover, surf.hover);
        gl.uniform1f(u.u_press, surf.press);
        gl.uniform1f(u.u_type, type);
        gl.uniform1f(u.u_lensZoom, surf.lensZoomMul > 1.0 ? s.lensZoom * surf.lensZoomMul : 1.0);
        gl.uniform3f(u.u_lightDir, lx, ly, Math.max(0.15, baseLz));
        gl.uniform1f(u.u_radiusNorm, radNorm);
        gl.uniform4f(u.u_ripple, surf.ripple.x, surf.ripple.y, surf.ripple.radius, surf.ripple.alpha);
        gl.uniform1f(u.u_minRim, surf.minRim);
        gl.uniform1f(u.u_bevelMax, surf.bevelMax);
        gl.uniform1f(u.u_veilAlpha, clamp(s.cardVeil * surf.veilScale, 0, 0.75));
        gl.uniform1f(u.u_opacity, clamp(surf.opacity, 0, 1));
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }
    }
  }

  /* =============================== the panes ============================= */

  /*
   * What a pane is, by the value of --lg the stylesheet gives it:
   *   card   - a pane in the page: the engine's panel glass, veiled for text
   *   pill   - a small capsule in the page: a droplet
   *   bar    - the header, the dock, the More sheet: clear panel glass
   *   orb    - a round floating key: a droplet that magnifies a little
   *   bubble - the dock's sliding lens: a droplet that magnifies more
   */
  const KINDS = {
    card: { layer: 'page', type: 0, veilScale: 1.0, zLayer: 0, lensZoomMul: 1.0, minRim: 0, bevelMax: 14 },
    pill: { layer: 'page', type: 1, veilScale: 0.6, zLayer: 1, lensZoomMul: 1.0, minRim: 0.12, bevelMax: 26 },
    bar: { layer: 'chrome', type: 0, veilScale: 0.0, zLayer: 0, lensZoomMul: 1.0, minRim: 0, bevelMax: 26 },
    orb: { layer: 'chrome', type: 1, veilScale: 0.0, zLayer: 1, lensZoomMul: 1.04, minRim: 0, bevelMax: 26 },
    bubble: { layer: 'chrome', type: 1, veilScale: 0.0, zLayer: 3, lensZoomMul: 1.08, minRim: 0.1, bevelMax: 26 }
  };
  /* the elements that may be panes; the stylesheet says whether each one is */
  const CANDIDATES = [
    '.card', '.crow', '.irow', '.hero', '.ribbon', '.clist', '.ilist', '.table-wrap', 'tbody tr',
    '.login-card', '.list-panel .empty', '.table-wrap > .empty', '.stat-strip .stat',
    '.topbar', '.dock-bar', '.dock-solo', '.dock-bubble', '.dock-more'
  ].join(',');

  /* ============================== the engine ============================= */

  const engine = {
    enabled: false,          // WebGL is running
    page: null,
    chrome: null,
    groundCanvas: null,
    pageHost: null,
    pageWrap: null,
    chromeHost: null,
    vw: 0,
    vh: 0,
    margin: 0,
    dpr: 1.5,
    dprScale: 1,
    surfaces: new Map(),     // element -> surface
    near: new Set(),         // page panes within reach of the screen
    springs: new Set(),
    raf: 0,
    lastTick: 0,
    time: 0,
    pageDirty: true,
    chromeDirty: true,
    groundDirty: true,
    movingUntil: 0,          // the page's panes are moving (or fading) until then
    chromeMovingUntil: 0,    // the floating panes are
    docScrolling: false,     // the page itself has scrolled since its last redraw
    pageDrawnAt: 0,
    pageDrawnY: 0,
    scrollEnd: 0,
    slowStreak: 0,
    io: null,
    ro: null,

    lost() { this.stop('lost'); },
    restored() { this.groundDirty = true; this.sync(); }
  };

  function makeSurface(el, kindName) {
    const kind = KINDS[kindName];
    return {
      el,
      kindName,
      layer: kind.layer,
      type: kind.type,
      veilScale: kind.veilScale,
      zLayer: kind.zLayer,
      lensZoomMul: kind.lensZoomMul,
      minRim: kind.minRim,
      bevelMax: kind.bevelMax,
      rect: { left: 0, top: 0, width: 0, height: 0 },
      radius: 0,
      visible: false,
      hover: 0, targetHover: 0,
      press: 0, targetPress: 0,
      opacity: 1, targetOpacity: 1,
      pointer: { x: 0.5, y: 0.5 },
      tilt: { x: 0, y: 0 },
      ripple: { x: 0.5, y: 0.5, radius: 0, alpha: 0 }
    };
  }

  function kindOf(el) {
    if (el.closest('.modal-backdrop, .popup, .skin-card')) return null;
    const value = getComputedStyle(el).getPropertyValue('--lg').trim();
    return KINDS[value] ? value : null;
  }

  function consider(el) {
    const kindName = kindOf(el);
    const had = engine.surfaces.get(el);
    if (!kindName) {
      if (had) drop(el);
      return;
    }
    if (had && had.kindName === kindName) {
      had.radius = 0;          // re-read with the next rectangle
      return;
    }
    if (had) drop(el);
    const surf = makeSurface(el, kindName);
    engine.surfaces.set(el, surf);
    /* the stylesheet takes its own fill off a pane the script draws */
    el.setAttribute('data-lg', kindName);
    if (surf.layer === 'page') {
      if (engine.io) engine.io.observe(el);
    } else {
      engine.chromeDirty = true;
    }
    if (engine.ro) engine.ro.observe(el);
  }

  function drop(el) {
    const surf = engine.surfaces.get(el);
    if (!surf) return;
    engine.surfaces.delete(el);
    engine.near.delete(surf);
    el.removeAttribute('data-lg');
    if (engine.io) engine.io.unobserve(el);
    if (engine.ro) engine.ro.unobserve(el);
    engine.pageDirty = true;
    engine.chromeDirty = true;
  }

  function scan(root) {
    if (!engine.enabled || !root || root.nodeType !== 1) return;
    if (root.matches(CANDIDATES)) consider(root);
    root.querySelectorAll(CANDIDATES).forEach(consider);
  }

  /* the layout moved under the stylesheet - a breakpoint, a container query -
     so every pane's kind is asked for again */
  let rescanTimer = 0;
  function rescanSoon() {
    clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => {
      for (const el of [...engine.surfaces.keys()]) if (!el.isConnected) drop(el);
      scan(document.body);
      wake(true);
    }, 120);
  }

  /* --------------------------- canvases & sizes -------------------------- */

  function ensureCanvases() {
    if (!engine.groundCanvas) {
      const c = document.createElement('canvas');
      c.className = 'lg-ground';
      c.setAttribute('aria-hidden', 'true');
      document.body.prepend(c);
      engine.groundCanvas = c;
    }
    const host = document.querySelector('.app') || document.querySelector('.login-wrap');
    if (host && engine.pageHost !== host) {
      engine.pageHost = host;
      const wrap = document.createElement('div');
      wrap.className = 'lg-page-wrap';
      wrap.setAttribute('aria-hidden', 'true');
      const canvas = document.createElement('canvas');
      canvas.className = 'lg-page';
      wrap.append(canvas);
      host.prepend(wrap);
      engine.pageWrap = wrap;
      engine.page = new Renderer(canvas);
      const chrome = document.createElement('canvas');
      chrome.className = 'lg-chrome';
      chrome.setAttribute('aria-hidden', 'true');
      host.prepend(chrome);
      engine.chrome = new Renderer(chrome);
    }
    return !!(engine.page && engine.page.ready && engine.chrome && engine.chrome.ready);
  }

  function measure() {
    const vw = Math.max(1, document.documentElement.clientWidth || window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    const changed = vw !== engine.vw || vh !== engine.vh;
    engine.vw = vw;
    engine.vh = vh;
    engine.margin = Math.round(vh * (coarse ? 0.3 : 0.2));
    const raw = window.devicePixelRatio || 1;
    const cap = state.power === 'ultra' ? 2.0 : (IS_BUDGET ? 1.25 : (coarse ? 1.5 : 1.75));
    engine.dpr = Math.max(0.72, Math.min(raw, cap) * engine.dprScale);
    const g = engine.groundCanvas;
    g.style.top = `${-engine.margin}px`;
    g.style.width = `${vw}px`;
    g.style.height = `${vh + engine.margin * 2}px`;
    engine.page.size(vw, vh + engine.margin * 2, engine.dpr);
    engine.chrome.size(vw, vh, engine.dpr);
    return changed;
  }

  /* -------------------------------- drawing ------------------------------ */

  function readRect(surf) {
    const r = surf.el.getBoundingClientRect();
    surf.rect = { left: r.left, top: r.top, width: r.width, height: r.height };
    if (!surf.radius) {
      const cs = getComputedStyle(surf.el);
      surf.radius = parseFloat(cs.borderTopLeftRadius) || 0;
      if (surf.radius > r.height * 0.5) surf.radius = r.height * 0.5;
    }
    return surf.rect;
  }

  function frameFor(layer) {
    const light = html.dataset.theme === 'light';
    const still = reducedMotion.matches;
    const vw = engine.vw;
    const vh = engine.vh;
    const margin = engine.margin;
    if (layer === 'page') {
      /* the page canvas covers the screen and MARGIN either side of it */
      const H = vh + margin * 2;
      return { light, still, vw, vh, margin, time: engine.time,
        place: (r) => ({ x: r.left / vw, y: (r.top + margin) / H, w: r.width / vw, h: r.height / H }) };
    }
    return { light, still, vw, vh, margin, time: engine.time,
      place: (r) => ({ x: r.left / vw, y: r.top / vh, w: r.width / vw, h: r.height / vh }) };
  }

  /* a page eases in: its panes come in with it rather than ahead of it. Only
     the pane and the page's own top-level block are asked - enough for the
     way pages arrive here, and cheap enough to ask every frame of it */
  function fadeOf(el) {
    let o = parseFloat(getComputedStyle(el).opacity);
    if (!Number.isFinite(o)) o = 1;
    const view = document.getElementById('view');
    if (view && el.parentElement !== view) {
      for (let n = el.parentElement; n && n !== view; n = n.parentElement) {
        if (n.parentElement === view) {
          const po = parseFloat(getComputedStyle(n).opacity);
          if (Number.isFinite(po)) o *= po;
          break;
        }
      }
    }
    return o;
  }

  function drawPage(tracking) {
    const lo = -engine.margin;
    const hi = engine.vh + engine.margin;
    const list = [];
    for (const surf of engine.near) {
      if (!surf.el.isConnected) { drop(surf.el); continue; }
      if (surf.el.offsetParent === null && getComputedStyle(surf.el).position !== 'fixed') { surf.visible = false; continue; }
      const r = readRect(surf);
      surf.visible = r.width > 2 && r.height > 2 && r.top < hi && r.top + r.height > lo && r.left < engine.vw && r.left + r.width > 0;
      if (!surf.visible) continue;
      surf.opacity = tracking ? fadeOf(surf.el) : 1;
      if (surf.opacity > 0.004) list.push(surf);
    }
    list.sort((a, b) => a.zLayer - b.zLayer);
    /* the canvas is laid over the screen as it stands now; between redraws it
       scrolls with the page, so the glass stays under its words */
    const host = engine.pageHost.getBoundingClientRect();
    engine.pageWrap.firstChild.style.transform = `translate3d(${(-host.left).toFixed(1)}px, ${(-engine.margin - host.top).toFixed(1)}px, 0)`;
    engine.page.draw(list, frameFor('page'));
  }

  function drawChrome() {
    const list = [];
    for (const surf of engine.surfaces.values()) {
      if (surf.layer !== 'chrome') continue;
      if (!surf.el.isConnected) { drop(surf.el); continue; }
      const cs = getComputedStyle(surf.el);
      if (surf.el.offsetParent === null && cs.position !== 'fixed') continue;
      if (cs.visibility === 'hidden') continue;
      let op = 1;
      for (let n = surf.el; n && n !== document.body; n = n.parentElement) {
        const v = parseFloat(n === surf.el ? cs.opacity : getComputedStyle(n).opacity);
        if (Number.isFinite(v)) op *= v;
        if (op < 0.004) break;
      }
      surf.opacity = op;
      const r = readRect(surf);
      surf.visible = r.width > 2 && r.height > 2 && surf.opacity > 0.004;
      if (surf.visible) list.push(surf);
    }
    list.sort((a, b) => a.zLayer - b.zLayer);
    engine.chrome.draw(list, frameFor('chrome'));
  }

  /* ------------------------------- the loop ------------------------------ */

  function wake(all) {
    if (all) { engine.pageDirty = true; engine.chromeDirty = true; }
    if (!engine.raf && !document.hidden) {
      engine.lastTick = performance.now();
      engine.raf = requestAnimationFrame(tick);
    }
  }

  function markMoving(ms, layer) {
    const until = performance.now() + (ms || 300);
    if (layer !== 'page') { engine.chromeMovingUntil = Math.max(engine.chromeMovingUntil, until); engine.chromeDirty = true; }
    if (layer !== 'chrome') { engine.movingUntil = Math.max(engine.movingUntil, until); engine.pageDirty = true; }
    wake();
  }

  function tick(now) {
    engine.raf = 0;
    if (document.hidden) return;
    const raw = now - (engine.lastTick || now);
    const dt = Math.min(raw * 0.001, 0.05);
    engine.lastTick = now;

    /* a slow phone gets fewer pixels rather than a stutter, as the engine does */
    /* frame after frame of drawing glass taking a tenth of a second each is a
       device that cannot do this; one long frame (a tab switch) is not */
    if (engine.enabled && engine.drewLast && raw > 90 && !forced()) {
      engine.crawl = (engine.crawl || 0) + 1;
      if (engine.crawl >= 24) {
        try { sessionStorage.setItem('nexv-glass-slow', '1'); } catch (_) { /* private mode */ }
        stop('slow');
        emit();
        return;
      }
    } else if (raw < 40) {
      engine.crawl = 0;
    }
    if (engine.enabled && state.power === 'eco' && raw > 26 && raw < 120) {
      engine.slowStreak++;
      if (engine.slowStreak >= 8 && engine.dprScale > 0.72) {
        engine.dprScale = Math.max(0.72, engine.dprScale - 0.14);
        engine.slowStreak = 0;
        measure();
        engine.pageDirty = true;
        engine.chromeDirty = true;
      }
    } else if (raw <= 22) {
      engine.slowStreak = 0;
    }

    let moving = false;
    for (const sp of engine.springs) {
      if (sp.step(dt)) { moving = true; engine.chromeDirty = true; }
    }

    const lerpT = Math.min(1, dt * 12);
    for (const surf of engine.surfaces.values()) {
      const dh = surf.targetHover - surf.hover;
      const dp = surf.targetPress - surf.press;
      const dop = surf.targetOpacity - surf.opacity;
      let changed = false;
      if (Math.abs(dh) > 0.002 || Math.abs(dp) > 0.002) {
        surf.hover += dh * Math.min(1, dt * 14);
        surf.press += dp * Math.min(1, dt * 18);
        changed = true;
      } else {
        surf.hover = surf.targetHover;
        surf.press = surf.targetPress;
      }
      if (Math.abs(dop) > 0.003) {
        surf.opacity += dop * Math.min(1, dt * 16);
        changed = true;
      } else {
        surf.opacity = surf.targetOpacity;
      }
      const tx = surf.hover > 0.02 ? (surf.pointer.x - 0.5) * 2 * state.tiltStrength : 0;
      const ty = surf.hover > 0.02 ? (surf.pointer.y - 0.5) * 2 * state.tiltStrength : 0;
      if (Math.abs(tx - surf.tilt.x) > 0.003 || Math.abs(ty - surf.tilt.y) > 0.003) {
        surf.tilt.x += (tx - surf.tilt.x) * lerpT;
        surf.tilt.y += (ty - surf.tilt.y) * lerpT;
        changed = true;
      } else {
        surf.tilt.x = tx;
        surf.tilt.y = ty;
      }
      if (surf.ripple.alpha > 0.002) {
        surf.ripple.radius += dt * 1.95;
        surf.ripple.alpha *= Math.pow(0.06, dt);
        changed = true;
      } else {
        surf.ripple.alpha = 0;
      }
      if (surf.layer === 'chrome' && state.textParallax > 0.01) parallax(surf);
      if (changed) {
        moving = true;
        if (surf.layer === 'page') engine.pageDirty = true;
        else engine.chromeDirty = true;
      }
    }

    if (state.power === 'ultra' || moving) engine.time += dt;
    if (state.power === 'ultra') engine.chromeDirty = true;

    if (engine.enabled) {
      if (engine.groundDirty) {
        paintGround(engine.groundCanvas, engine.vw, engine.vh, engine.margin, Math.min(window.devicePixelRatio || 1, 2));
        engine.page.upload(engine.groundCanvas);
        engine.chrome.upload(engine.groundCanvas);
        engine.groundDirty = false;
        engine.pageDirty = true;
        engine.chromeDirty = true;
      }
      const tracking = now < engine.movingUntil;
      let redraw = engine.pageDirty || tracking;
      /*
       * The page's canvas scrolls with the page, so its glass stays under its
       * words between redraws and only what it bends falls a little behind.
       * While the page is being scrolled it is redrawn every 120ms, or sooner
       * if the scroll is about to run past the margin drawn beyond the screen,
       * and once more when the scrolling stops - not on every frame of it.
       */
      if (!redraw && engine.docScrolling) {
        const travelled = Math.abs(window.scrollY - engine.pageDrawnY);
        redraw = travelled > engine.margin * 0.5 || now - engine.pageDrawnAt > 120 || now > engine.scrollEnd;
      }
      if (redraw) {
        drawPage(tracking);
        engine.pageDirty = false;
        engine.docScrolling = false;
        engine.pageDrawnAt = now;
        engine.pageDrawnY = window.scrollY;
      }
      engine.drewLast = redraw;
      if (engine.chromeDirty || now < engine.chromeMovingUntil) { drawChrome(); engine.chromeDirty = false; engine.drewLast = true; }
    }

    if (moving || now < engine.movingUntil || now < engine.chromeMovingUntil || engine.docScrolling || state.power === 'ultra') {
      engine.raf = requestAnimationFrame(tick);
    }
  }

  /* the words on a floating pane lean with the glass, a few pixels at most */
  function parallax(surf) {
    const px = surf.tilt.x * 3.5 * state.textParallax;
    const py = surf.tilt.y * 2.5 * state.textParallax;
    if (Math.abs(px) > 0.02 || Math.abs(py) > 0.02) {
      surf.el.style.setProperty('--lg-px', `${px.toFixed(2)}px`);
      surf.el.style.setProperty('--lg-py', `${py.toFixed(2)}px`);
      surf.parallaxed = true;
    } else if (surf.parallaxed) {
      surf.el.style.removeProperty('--lg-px');
      surf.el.style.removeProperty('--lg-py');
      surf.parallaxed = false;
    }
  }

  /* ------------------------------ the pointer ---------------------------- */

  function surfaceAt(target) {
    for (let n = target; n && n !== document.body; n = n.parentElement) {
      const surf = engine.surfaces.get(n);
      if (surf) return surf;
    }
    return null;
  }

  let hovered = null;
  function pointTo(surf, e) {
    const r = surf.rect.width > 1 ? surf.rect : readRect(surf);
    if (r.width > 1 && r.height > 1) {
      surf.pointer.x = clamp((e.clientX - r.left) / r.width, 0, 1);
      surf.pointer.y = clamp((e.clientY - r.top) / r.height, 0, 1);
    }
  }

  function wirePointer() {
    document.addEventListener('pointermove', (e) => {
      if (!engine.enabled || e.pointerType !== 'mouse') return;
      const surf = surfaceAt(e.target);
      if (hovered && hovered !== surf) { hovered.targetHover = 0; hovered.targetPress = 0; }
      hovered = surf;
      if (!surf) return wake();
      pointTo(surf, e);
      surf.targetHover = 1;
      wake();
    }, { passive: true });
    document.documentElement.addEventListener('pointerleave', () => {
      if (hovered) { hovered.targetHover = 0; hovered.targetPress = 0; hovered = null; wake(); }
    }, { passive: true });
    const ripple = (surf, e) => {
      readRect(surf);
      pointTo(surf, e);
      surf.ripple.x = surf.pointer.x;
      surf.ripple.y = surf.pointer.y;
      surf.ripple.radius = 0;
      surf.ripple.alpha = clamp(state.rippleStrength, 0, 1.4);
    };
    document.addEventListener('pointerdown', (e) => {
      if (!engine.enabled) return;
      const surf = surfaceAt(e.target);
      if (!surf) return;
      surf.targetPress = 1;
      /* a finger that lands on a card is usually starting a scroll, so on a
         touch screen the ripple waits for an actual tap */
      if (e.pointerType === 'mouse') ripple(surf, e);
      wake();
    }, { passive: true });
    const release = () => {
      for (const surf of engine.surfaces.values()) surf.targetPress = 0;
      wake();
    };
    window.addEventListener('pointerup', release, { passive: true });
    window.addEventListener('pointercancel', release, { passive: true });
    document.addEventListener('click', (e) => {
      if (!engine.enabled || e.pointerType === 'mouse' || !e.isTrusted) return;
      const surf = surfaceAt(e.target);
      if (surf && e.clientX) { ripple(surf, e); wake(); }
    }, { passive: true });
  }

  /* ------------------------------- watching ------------------------------ */

  let watched = false;
  function watch() {
    if (watched) return;
    watched = true;
    new MutationObserver((records) => {
      if (!engine.enabled) return;
      let touched = false;
      for (const rec of records) {
        rec.addedNodes.forEach((n) => { if (n.nodeType === 1) { scan(n); touched = true; } });
        if (rec.removedNodes.length) touched = true;
      }
      if (touched) {
        for (const el of [...engine.surfaces.keys()]) if (!el.isConnected) drop(el);
        markMoving(450);
      }
    }).observe(document.body, { childList: true, subtree: true });

    let headerTop = null;
    document.addEventListener('scroll', (e) => {
      if (!engine.enabled) return;
      const t = e.target;
      if (t === document || t === document.documentElement || t === document.body) {
        engine.docScrolling = true;
        engine.scrollEnd = performance.now() + 140;
      } else {
        engine.pageDirty = true;
      }
      /* the header is sticky, not fixed: until it sticks it moves with the page */
      const bar = document.querySelector('.topbar');
      const top = bar ? Math.round(bar.getBoundingClientRect().top) : null;
      if (top !== headerTop) { headerTop = top; engine.chromeDirty = true; }
      wake();
    }, { capture: true, passive: true });

    const onResize = () => {
      if (!engine.enabled) return;
      measure();
      engine.groundDirty = true;
      rescanSoon();
      wake(true);
    };
    window.addEventListener('resize', onResize, { passive: true });
    if (window.visualViewport) window.visualViewport.addEventListener('resize', onResize, { passive: true });

    /* a pane growing, or easing into place, is followed until it settles */
    for (const type of ['transitionrun', 'animationstart']) {
      document.addEventListener(type, (e) => {
        if (!engine.enabled) return;
        const t = e.target;
        const chrome = t && t.closest && t.closest('.topbar, .dock, .dock-more');
        markMoving(520, chrome ? 'chrome' : null);
      }, { capture: true, passive: true });
    }
    document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(true); });

    /* a new skin or theme is a new ground and new veils */
    new MutationObserver(() => {
      applyAccent();
      sync();
      emit();
      if (engine.enabled) {
        engine.groundDirty = true;
        rescanSoon();
        wake(true);
      }
    }).observe(html, { attributes: true, attributeFilter: ['data-theme', 'data-skin', 'dir'] });

    reducedTransparency.addEventListener && reducedTransparency.addEventListener('change', sync);
  }

  /* ---------------------------- on, off, power --------------------------- */

  const forced = () => { try { return localStorage.getItem('nexv-glass-force') === '1'; } catch (_) { return false; } };
  const tooSlow = () => { try { return sessionStorage.getItem('nexv-glass-slow') === '1'; } catch (_) { return false; } };

  function wanted() {
    return state.power !== 'css' && html.dataset.skin !== 'flat' && !reducedTransparency.matches && !tooSlow();
  }

  /* why the live glass is off, for the settings to say plainly */
  function reason() {
    if (engine.enabled) return '';
    if (html.dataset.skin === 'flat') return 'flat';
    if (state.power === 'css') return 'css';
    if (reducedTransparency.matches) return 'reduced';
    if (tooSlow()) return 'slow';
    return engine.stopReason || 'no-webgl';
  }

  function start() {
    if (!ensureCanvases()) { stop('no-webgl'); return; }
    if (engine.page.software && !forced()) { stop('software'); return; }
    engine.enabled = true;
    html.classList.add('lg-gl');
    html.classList.remove('lg-css');
    if (!engine.io && window.IntersectionObserver) {
      engine.io = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const surf = engine.surfaces.get(entry.target);
          if (!surf) continue;
          if (entry.isIntersecting) engine.near.add(surf);
          else { engine.near.delete(surf); surf.visible = false; }
        }
        engine.pageDirty = true;
        wake();
      }, { rootMargin: `${Math.round(window.innerHeight * 0.6)}px 0px` });
    }
    if (!engine.ro && window.ResizeObserver) {
      engine.ro = new ResizeObserver(() => { engine.pageDirty = true; engine.chromeDirty = true; wake(); });
    }
    measure();
    engine.groundDirty = true;
    scan(document.body);
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => markMoving(300));
    wake(true);
  }

  function stop(why) {
    engine.enabled = false;
    html.classList.remove('lg-gl');
    html.classList.add('lg-css');
    for (const el of [...engine.surfaces.keys()]) drop(el);
    if (engine.page && engine.page.ready) engine.page.draw([], frameFor('page'));
    if (engine.chrome && engine.chrome.ready) engine.chrome.draw([], frameFor('chrome'));
    engine.stopReason = why || '';
  }

  function sync() {
    const want = wanted();
    if (want && !engine.enabled) start();
    else if (!want && engine.enabled) stop('off');
  }

  /* ------------------------------- accent -------------------------------- */

  /* the engine's accent colours whatever is active; empty means the skin's own */
  function applyAccent() {
    const props = ['--brand', '--brand-2', '--accent-text', '--brand-fill', '--brand-glow'];
    if (!state.accent) {
      for (const p of props) html.style.removeProperty(p);
      return;
    }
    const [r, g, b] = hexToRgb(state.accent).map((v) => Math.round(v * 255));
    const light = html.dataset.theme === 'light';
    const mix = (t, to) => `rgb(${Math.round(r + (to - r) * t)}, ${Math.round(g + (to - g) * t)}, ${Math.round(b + (to - b) * t)})`;
    /* a near-white accent cannot carry white letters, so its key goes dark */
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    html.style.setProperty('--brand', state.accent);
    html.style.setProperty('--brand-2', mix(0.35, light ? 0 : 255));
    html.style.setProperty('--accent-text', light ? mix(0.25, 0) : mix(0.3, 255));
    html.style.setProperty('--brand-fill', `linear-gradient(135deg, ${state.accent}, ${mix(0.28, 0)})`);
    html.style.setProperty('--brand-glow', `rgba(${r}, ${g}, ${b}, .55)`);
    if (lum > 0.72) html.style.setProperty('--brand-ink', '#111116');
    else html.style.removeProperty('--brand-ink');
  }

  /* ========================= the spring dock bubble ====================== */

  /*
   * The engine's SpringBubbleController, made to stand either way: along the
   * bar (x) or down the More sheet (y). A spring pulls the bubble to the item
   * it belongs on; a finger drags it, it stretches with its speed and lands on
   * the nearest item. Under it the bar's own icons are masked away and a copy
   * of them is shown magnified - that copy is how a lens can enlarge words.
   */
  class SpringBubble {
    constructor(dockEl, bubbleEl, baseEl, opts = {}) {
      this.dockEl = dockEl;
      this.bubbleEl = bubbleEl;
      this.baseEl = baseEl;
      this.opts = opts;
      this.vertical = opts.axis === 'y';
      this.selector = opts.selector || 'button';
      this.trackEl = bubbleEl.querySelector('.dock-lens-track');
      this.activeIndex = opts.initialIndex == null ? -1 : opts.initialIndex;
      this.pos = 0; this.target = 0; this.vel = 0;
      this.size = 72; this.targetSize = 72; this.vsize = 0;
      this.pad = 5;
      this.cross = 0;
      this.dragging = false;
      this.moved = false;
      this.dragStart = 0;
      this.dragStartPos = 0;
      this.lastPointer = 0;
      this.pointerId = null;
      this.initialized = false;
      this.bindEvents();
      engine.springs.add(this);
      if (window.ResizeObserver) {
        new ResizeObserver(() => {
          if (this.activeIndex >= 0 && !this.dragging && this.dockEl.isConnected) this.measure(this.activeIndex, false);
        }).observe(this.baseEl);
      }
    }

    items() { return Array.from(this.baseEl.querySelectorAll(this.selector)); }

    measure(idx, snap) {
      const items = this.items();
      if (!items.length) return;
      if (idx < 0 || idx >= items.length) {
        this.bubbleEl.classList.add('off');
        for (const v of ['--b0', '--b1', '--b2', '--b3']) this.baseEl.style.removeProperty(v);
        const surf = engine.surfaces.get(this.bubbleEl);
        if (surf) surf.targetOpacity = 0;
        this.initialized = false;
        return;
      }
      const wasOff = this.bubbleEl.classList.contains('off');
      this.bubbleEl.classList.remove('off');
      const surf = engine.surfaces.get(this.bubbleEl);
      if (surf) surf.targetOpacity = 1;
      const item = items[idx];
      const cs = getComputedStyle(this.dockEl);
      this.pad = parseFloat(this.vertical ? cs.paddingTop : cs.paddingLeft) || 5;
      const start = this.vertical ? item.offsetTop : item.offsetLeft;
      const size = this.vertical ? item.offsetHeight : item.offsetWidth;
      if (size <= 0) return;
      this.target = start;
      this.targetSize = size;
      this.cross = this.vertical
        ? this.dockEl.clientWidth - this.pad * 2
        : this.dockEl.clientHeight - this.pad * 2;
      if (this.trackEl) {
        const copies = this.trackEl.children;
        items.forEach((it, i) => {
          if (!copies[i]) return;
          if (this.vertical) copies[i].style.height = `${it.offsetHeight}px`;
          else copies[i].style.width = `${it.offsetWidth}px`;
        });
        if (this.vertical) {
          this.trackEl.style.height = `${this.baseEl.scrollHeight}px`;
          this.trackEl.style.width = `${this.baseEl.clientWidth}px`;
        } else {
          this.trackEl.style.width = `${this.baseEl.scrollWidth}px`;
          this.trackEl.style.height = `${this.baseEl.clientHeight}px`;
        }
      }
      if (!this.initialized || snap || wasOff) {
        this.pos = this.target;
        this.size = this.targetSize;
        this.vel = 0;
        this.vsize = 0;
        this.initialized = true;
        this.apply(1, 1);
      } else if (!this.dragging && this.pos === this.target && this.size === this.targetSize) {
        this.apply(1, 1);    // the bar changed height under a bubble at rest
      }
      markMoving(450, 'chrome');
    }

    setActive(idx, animate = true) {
      const items = this.items();
      this.activeIndex = idx;
      items.forEach((it, i) => {
        it.classList.toggle('active', i === idx);
        it.setAttribute('aria-selected', i === idx ? 'true' : 'false');
      });
      this.measure(idx, !animate);
    }

    nearest(client) {
      const box = this.dockEl.getBoundingClientRect();
      const rel = this.vertical ? client - box.top : client - box.left;
      let best = this.activeIndex;
      let dist = Infinity;
      this.items().forEach((it, i) => {
        const mid = (this.vertical ? it.offsetTop + it.offsetHeight / 2 : it.offsetLeft + it.offsetWidth / 2);
        const d = Math.abs(rel - mid);
        if (d < dist) { dist = d; best = i; }
      });
      return best;
    }

    bindEvents() {
      const surfOf = () => engine.surfaces.get(this.bubbleEl);
      this.dockEl.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (!e.target.closest(this.selector)) return;
        this.dragging = true;
        this.moved = false;
        this.pointerId = e.pointerId;
        try { this.dockEl.setPointerCapture(e.pointerId); } catch (_) { /* older browsers */ }
        const client = this.vertical ? e.clientY : e.clientX;
        this.dragStart = client;
        this.lastPointer = client;
        const idx = this.nearest(client);
        if (idx !== this.activeIndex || this.bubbleEl.classList.contains('off')) {
          this.setActive(idx, !this.bubbleEl.classList.contains('off'));
        }
        this.dragStartPos = this.pos;
        const surf = surfOf();
        if (surf) surf.targetPress = 1;
        this.dockEl.classList.add('pressing');
        markMoving(300, 'chrome');
      });
      this.dockEl.addEventListener('pointermove', (e) => {
        if (!this.dragging || e.pointerId !== this.pointerId) return;
        const client = this.vertical ? e.clientY : e.clientX;
        const delta = client - this.dragStart;
        if (!this.moved && Math.abs(delta) > 6) this.moved = true;
        if (!this.moved) return;
        const length = this.vertical ? this.dockEl.clientHeight : this.dockEl.clientWidth;
        const max = Math.max(this.pad, length - this.size - this.pad);
        this.target = clamp(this.dragStartPos + delta, this.pad, max);
        const inst = (client - this.lastPointer) * 60;
        this.vel = this.vel * 0.4 + inst * 0.6;
        this.lastPointer = client;
        const idx = this.nearest(client);
        if (idx !== this.activeIndex) {
          this.activeIndex = idx;
          this.items().forEach((it, i) => {
            it.classList.toggle('under', i === idx);
            it.setAttribute('aria-selected', i === idx ? 'true' : 'false');
          });
        }
        e.preventDefault();
        markMoving(200, 'chrome');
      });
      const end = (e, cancelled) => {
        if (!this.dragging || (e && e.pointerId !== this.pointerId)) return;
        this.dragging = false;
        try { if (this.pointerId != null) this.dockEl.releasePointerCapture(this.pointerId); } catch (_) { /* gone */ }
        this.pointerId = null;
        const surf = surfOf();
        if (surf) surf.targetPress = 0;
        this.dockEl.classList.remove('pressing');
        this.items().forEach((it) => it.classList.remove('under'));
        const idx = cancelled && typeof this.opts.currentIndex === 'function' ? this.opts.currentIndex() : this.activeIndex;
        this.setActive(idx, true);
        markMoving(650, 'chrome');
        if (!cancelled && typeof this.opts.onPick === 'function' && idx >= 0) {
          const item = this.items()[idx];
          /* let the bubble land before the page changes under it */
          setTimeout(() => { try { this.opts.onPick(item, idx); } catch (err) { console.error(err); } }, this.moved ? 140 : 70);
        }
      };
      this.dockEl.addEventListener('pointerup', (e) => end(e, false));
      this.dockEl.addEventListener('pointercancel', (e) => end(e, true));
      this.dockEl.addEventListener('lostpointercapture', (e) => { if (this.dragging) end(e, false); });
      this.dockEl.addEventListener('contextmenu', (e) => e.preventDefault());
      /* a key pressed from the keyboard never makes a pointer event */
      this.dockEl.addEventListener('click', (e) => {
        if (e.detail !== 0) return;
        const item = e.target.closest(this.selector);
        if (!item) return;
        const idx = this.items().indexOf(item);
        this.setActive(idx, true);
        if (typeof this.opts.onPick === 'function') this.opts.onPick(item, idx);
      });
    }

    step(dt) {
      if (!this.dockEl.isConnected) { engine.springs.delete(this); return false; }
      if (!this.initialized || this.bubbleEl.classList.contains('off')) return false;
      if (!this.dragging && this.pos === this.target && this.size === this.targetSize && this.vel === 0 && this.vsize === 0) {
        return false;
      }
      const k = this.dragging ? state.springStiffness * 1.45 : state.springStiffness;
      const c = state.springDamping;
      const a = (this.target - this.pos) * k - this.vel * c;
      this.vel += a * dt;
      this.pos += this.vel * dt;
      const as = (this.targetSize - this.size) * k - this.vsize * c;
      this.vsize += as * dt;
      this.size += this.vsize * dt;
      const settled = !this.dragging
        && Math.abs(this.target - this.pos) < 0.08 && Math.abs(this.vel) < 0.15
        && Math.abs(this.targetSize - this.size) < 0.08;
      if (settled) {
        this.pos = this.target;
        this.size = this.targetSize;
        this.vel = 0;
        this.vsize = 0;
        this.apply(1, 1);
        return false;
      }
      const speed = Math.abs(this.vel);
      const gain = reducedMotion.matches ? 0 : clamp(speed * 0.00038 * state.dragStretch, 0, 0.28);
      const stretchMain = 1 + gain;
      this.apply(stretchMain, 1 / Math.sqrt(stretchMain));
      return true;
    }

    apply(stretchMain, stretchCross) {
      const curSize = Math.max(36, this.size * stretchMain);
      const shift = (this.size - curSize) * 0.5;
      const p = this.pos + shift;
      const pad = this.pad;
      const cross = this.cross || ((this.vertical ? this.dockEl.clientWidth : this.dockEl.clientHeight) - pad * 2);
      const curCross = Math.max(24, cross * stretchCross);
      const dc = (cross - curCross) * 0.5;
      const style = this.bubbleEl.style;
      if (this.vertical) {
        style.height = `${curSize.toFixed(2)}px`;
        style.width = `${curCross.toFixed(2)}px`;
        style.transform = `translate3d(${(pad + dc).toFixed(2)}px, ${p.toFixed(2)}px, 0)`;
      } else {
        style.width = `${curSize.toFixed(2)}px`;
        style.height = `${curCross.toFixed(2)}px`;
        style.transform = `translate3d(${p.toFixed(2)}px, ${(pad + dc).toFixed(2)}px, 0)`;
      }
      /* the bar's own icons step out from under the lens */
      const rel = p - pad;
      const base = this.baseEl.style;
      base.setProperty('--b0', `${Math.max(0, rel - 4).toFixed(1)}px`);
      base.setProperty('--b1', `${Math.max(0, rel + 2).toFixed(1)}px`);
      base.setProperty('--b2', `${Math.max(0, rel + curSize - 2).toFixed(1)}px`);
      base.setProperty('--b3', `${Math.max(0, rel + curSize + 4).toFixed(1)}px`);
      if (this.trackEl) {
        const zoom = clamp(1 + (state.lensZoom - 1) * 0.48, 1.0, 1.20);
        const centre = p - pad + curSize * 0.5;
        if (this.vertical) {
          this.trackEl.style.transformOrigin = `center ${centre.toFixed(1)}px`;
          this.trackEl.style.transform = `translate3d(${(-dc).toFixed(2)}px, ${(pad - p).toFixed(2)}px, 0) scale(${zoom.toFixed(3)})`;
        } else {
          this.trackEl.style.transformOrigin = `${centre.toFixed(1)}px center`;
          this.trackEl.style.transform = `translate3d(${(pad - p).toFixed(2)}px, ${(-dc).toFixed(2)}px, 0) scale(${zoom.toFixed(3)})`;
        }
      }
      engine.chromeDirty = true;
    }
  }

  /* ================================ public =============================== */

  function emit() { for (const fn of listeners) { try { fn(state); } catch (_) { /* a listener's problem */ } } }

  function set(patch, opts = {}) {
    if ('power' in patch) { try { sessionStorage.removeItem('nexv-glass-slow'); } catch (_) { /* private mode */ } }
    const next = sanitize(Object.assign({}, state, patch));
    if (!opts.keepPreset && Object.keys(patch).some((k) => k in (PRESETS[0].patch))) {
      next.preset = 'custom';
    }
    if (patch.preset) next.preset = patch.preset;
    Object.assign(state, next);
    save();
    applyAccent();
    sync();
    if (engine.enabled) {
      if ('power' in patch) { measure(); engine.groundDirty = true; }
      wake(true);
    }
    emit();
  }

  function applyPreset(id) {
    const preset = PRESETS.find((p) => p.id === id);
    if (!preset) return;
    set(Object.assign({}, preset.patch, { preset: id }), { keepPreset: true });
  }

  function reset() {
    const keep = { power: state.power };
    Object.assign(state, sanitize(Object.assign({}, DEFAULTS, keep)));
    save();
    applyAccent();
    sync();
    if (engine.enabled) wake(true);
    emit();
  }

  function boot() {
    applyAccent();
    watch();
    wirePointer();
    sync();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

  window.NexvGlass = {
    get state() { return Object.assign({}, state); },
    defaults: Object.assign({}, DEFAULTS),
    presets: PRESETS,
    controls: CONTROLS,
    tints: TINTS,
    accents: ACCENTS,
    set,
    applyPreset,
    reset,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    get active() { return engine.enabled; },
    get reason() { return reason(); },
    get webgl() { return !!(engine.page && engine.page.ready); },
    wake: () => wake(true),
    markMoving,
    rescan: rescanSoon,
    SpringBubble,
    _engine: engine
  };
}());
