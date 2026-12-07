(function () {
  'use strict';

  /* The vertex and fragment shaders below are copied verbatim from
     HM-dev3/liquid-glass (index.html, MIT). This file is the panel's
     host for that same renderer: one backdrop texture, one pass per
     glass surface, and the same uniforms the studio inspector drives. */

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

  const FRAG_SRC = `
    precision highp float;
    varying vec2 v_uv;

    uniform sampler2D u_bg;
    uniform vec4 u_rect;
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

    vec3 sampleBg(vec2 uv, float blurAmt) {
      vec2 cUV = clamp(uv, 0.002, 0.998);
      if (blurAmt < 0.0005) {
        return texture2D(u_bg, cUV).rgb;
      }
      float r = blurAmt;
      if (u_quality > 0.5) {
        vec3 acc = texture2D(u_bg, cUV).rgb * 0.28;
        acc += texture2D(u_bg, clamp(uv + vec2( r,  0.0), 0.002, 0.998)).rgb * 0.12;
        acc += texture2D(u_bg, clamp(uv + vec2(-r,  0.0), 0.002, 0.998)).rgb * 0.12;
        acc += texture2D(u_bg, clamp(uv + vec2( 0.0,  r), 0.002, 0.998)).rgb * 0.12;
        acc += texture2D(u_bg, clamp(uv + vec2( 0.0, -r), 0.002, 0.998)).rgb * 0.12;
        acc += texture2D(u_bg, clamp(uv + vec2( r * 0.7,  r * 0.7), 0.002, 0.998)).rgb * 0.06;
        acc += texture2D(u_bg, clamp(uv + vec2(-r * 0.7,  r * 0.7), 0.002, 0.998)).rgb * 0.06;
        acc += texture2D(u_bg, clamp(uv + vec2( r * 0.7, -r * 0.7), 0.002, 0.998)).rgb * 0.06;
        acc += texture2D(u_bg, clamp(uv + vec2(-r * 0.7, -r * 0.7), 0.002, 0.998)).rgb * 0.06;
        return acc;
      }
      float dOff = r * 0.78;
      vec3 acc = texture2D(u_bg, clamp(uv + vec2( dOff,  dOff), 0.002, 0.998)).rgb * 0.25;
      acc += texture2D(u_bg, clamp(uv + vec2(-dOff,  dOff), 0.002, 0.998)).rgb * 0.25;
      acc += texture2D(u_bg, clamp(uv + vec2( dOff, -dOff), 0.002, 0.998)).rgb * 0.25;
      acc += texture2D(u_bg, clamp(uv + vec2(-dOff, -dOff), 0.002, 0.998)).rgb * 0.25;
      return acc;
    }

    vec3 sampleBgDisp(vec2 uv, float blurAmt) {
      vec2 cUV = clamp(uv, 0.002, 0.998);
      if (blurAmt < 0.0005) {
        return texture2D(u_bg, cUV).rgb;
      }
      if (u_quality > 0.5) {
        return sampleBg(uv, blurAmt);
      }
      float r = blurAmt * 0.85;
      vec3 acc = texture2D(u_bg, clamp(uv + vec2(0.0, r), 0.002, 0.998)).rgb;
      acc += texture2D(u_bg, clamp(uv + vec2( r * 0.866, -r * 0.5), 0.002, 0.998)).rgb;
      acc += texture2D(u_bg, clamp(uv + vec2(-r * 0.866, -r * 0.5), 0.002, 0.998)).rgb;
      return acc * 0.3333333;
    }

    void main() {
      float aspect = max(u_size.x / max(u_size.y, 1.0), 0.05);
      vec2 p = (v_uv - 0.5) * vec2(aspect, 1.0);
      vec2 halfExt = vec2(aspect * 0.5, 0.5);
      vec2 ptrP = (u_pointer - 0.5) * vec2(aspect, 1.0);
      float rad = min(u_radiusNorm, 0.49);
      float isDroplet = (u_type > 0.5 && u_type < 1.5) ? 1.0 : 0.0;

      float inset = 0.01;
      float wobble = 0.0;
      float effRad = rad;
      if (isDroplet > 0.5) {
        effRad = min(rad, 0.45);
        float lm = u_liquidMotion;
        inset = mix(0.010, 0.030, clamp(lm * (0.45 + 0.55 * u_hover), 0.0, 1.0));
        if (lm > 0.002) {
          float ang = atan(p.y, p.x);
          float wave = (0.010 * sin(ang * 3.0 + u_time * 2.1) + 0.006 * cos(ang * 5.0 - u_time * 2.6)) * lm;
          float pressWobble = 0.013 * u_press * sin(ang * 4.0 + u_time * 9.0) * lm;
          float pull = u_hover > 0.002 ? (u_hover * 0.028 * lm * exp(-length(p - ptrP) * 2.6)) : 0.0;
          wobble = wave + pressWobble + pull;
        }
      }

      float d = shapeSDF(p, halfExt, effRad, inset, wobble);
      float aa = max(1.35 / max(u_size.y, 24.0), 0.007);
      /* Stay inside the rounded rect. The quad is square, and a soft alpha
         in the corners reads as a dot or a fringe on a light ground. */
      if (d > 0.0) discard;
      float alpha = 1.0 - smoothstep(-aa, 0.0, d);

      float minDim = min(u_size.x, u_size.y);
      float bevelPx = mix(5.0, min(26.0, minDim * 0.44), u_bevel);
      float bevelWidth = bevelPx / max(u_size.y, 1.0);
      float edgeDist = clamp(-d / max(bevelWidth, 0.02), 0.0, 1.0);

      vec2 baseUV = u_rect.xy + v_uv * u_rect.zw;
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
        gl_FragColor = vec4(clamp(col, 0.0, 1.0) * alpha, alpha);
        return;
      }

      float smoothK = max(effRad * (0.30 + 1.20 * u_contour), bevelWidth * 0.90);
      float eps = 0.004;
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
        vec2 rp = (v_uv - u_ripple.xy) * vec2(aspect, 1.0);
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
        vec2 centerPull = (v_uv - 0.5) * u_rect.zw * (-pullAmt * (1.0 - edgeDist * 0.38));
        baseUV += centerPull;
      }

      vec3 col;
      if (disp < 0.001 || (edgeDist > 0.82 && isDroplet < 0.5)) {
        vec3 refrG = refract(-V, N, 1.0 / max(1.01, u_ior));
        col = sampleBg(baseUV + refrG.xy * refrStrength, blurR);
      } else {
        vec3 refrR = refract(-V, N, 1.0 / max(1.01, u_ior - disp));
        vec3 refrG = refract(-V, N, 1.0 / max(1.01, u_ior));
        vec3 refrB = refract(-V, N, 1.0 / max(1.01, u_ior + disp));
        col.r = sampleBgDisp(baseUV + refrR.xy * refrStrength, blurR).r;
        col.g = sampleBgDisp(baseUV + refrG.xy * refrStrength, blurR).g;
        col.b = sampleBgDisp(baseUV + refrB.xy * refrStrength, blurR).b;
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
        float glintSweep = exp(-pow((p.x * 0.75 + p.y * 0.55 - u_tilt.x * 0.6 - u_tilt.y * 0.35) * 5.0, 2.0));
        col += mix(vec3(1.0), u_tint, 0.35) * glintSweep * (0.24 + 0.18 * u_hover) * effSpec;
        col += mix(u_tint, vec3(1.0), 0.55) * fresnel * 0.60;
        col += vec3(1.0) * (chamferRidge * 0.28 + outerBevel * 0.34) * borderGlow;
        col += vec3(1.0, 0.96, 0.97) * (spec1 * 1.12 + spec2 * 0.44);
      }

      col = clamp(col, 0.0, 1.0);
      gl_FragColor = vec4(col * alpha, alpha);
    }
  `;

  const DEFAULTS = {
    presetId: 'obsidian',
    ior: 2.40,
    thickness: 40,
    bevel: 1.00,
    dispersion: 1.00,
    frost: 0.11,
    caustic: 1.50,
    lensZoom: 1.24,
    radiusMode: 0.35,
    radiusScale: 1.00,
    tint: '#FFFFFF',
    tintDensity: 0.00,
    edgeBorder: 0.24,
    cardVeil: 0.26,
    specular: 0.00,
    fresnel: 0.02,
    lightAzimuth: 275,
    lightElevation: 10,
    liquidMotion: 0.45
  };

  const PRESETS = [
    { id: 'obsidian', name: 'Obsidian', patch: { ior: 2.40, thickness: 40, bevel: 1.00, dispersion: 1.00, frost: 0.11, caustic: 1.50, lensZoom: 1.24, tint: '#FFFFFF', tintDensity: 0.00, specular: 0.00, fresnel: 0.02, lightAzimuth: 275, lightElevation: 10, liquidMotion: 0.45 } },
    { id: 'ios26', name: 'iOS Bubble', patch: { ior: 1.72, thickness: 32, bevel: 0.92, dispersion: 0.72, frost: 0.08, caustic: 1.15, lensZoom: 1.32, tint: '#FFFFFF', tintDensity: 0.04, specular: 0.36, fresnel: 0.42, lightAzimuth: 300, lightElevation: 38, liquidMotion: 0.70 } },
    { id: 'crown', name: 'Crystal', patch: { ior: 1.54, thickness: 34, bevel: 0.88, dispersion: 0.65, frost: 0.04, caustic: 1.25, lensZoom: 1.20, tint: '#FFFFFF', tintDensity: 0.05, specular: 0.55, fresnel: 0.48, lightAzimuth: 315, lightElevation: 42, liquidMotion: 0.35 } },
    { id: 'hydro', name: 'Hydro', patch: { ior: 1.33, thickness: 42, bevel: 1.00, dispersion: 0.55, frost: 0.02, caustic: 1.40, lensZoom: 1.36, tint: '#F0F9FF', tintDensity: 0.06, specular: 0.48, fresnel: 0.38, lightAzimuth: 295, lightElevation: 45, liquidMotion: 0.85 } },
    { id: 'burgundy', name: 'Burgundy', patch: { ior: 1.92, thickness: 36, bevel: 0.95, dispersion: 0.85, frost: 0.14, caustic: 1.30, lensZoom: 1.22, tint: '#9E1B3B', tintDensity: 0.42, specular: 0.28, fresnel: 0.32, lightAzimuth: 285, lightElevation: 24, liquidMotion: 0.50 } },
    { id: 'frosted', name: 'Frosted', patch: { ior: 1.48, thickness: 28, bevel: 0.72, dispersion: 0.32, frost: 0.62, caustic: 0.50, lensZoom: 1.12, tint: '#F4F4F8', tintDensity: 0.18, specular: 0.18, fresnel: 0.24, lightAzimuth: 310, lightElevation: 40, liquidMotion: 0.25 } },
    { id: 'daylight', name: 'Daylight', patch: { ior: 1.65, thickness: 32, bevel: 0.90, dispersion: 0.68, frost: 0.10, caustic: 0.95, lensZoom: 1.28, tint: '#FFFFFF', tintDensity: 0.10, specular: 0.44, fresnel: 0.38, lightAzimuth: 305, lightElevation: 44, liquidMotion: 0.55 } },
    { id: 'eco', name: 'Feather Eco', patch: { ior: 1.50, thickness: 24, bevel: 0.85, dispersion: 0.00, frost: 0.00, caustic: 0.60, lensZoom: 1.18, tint: '#FFFFFF', tintDensity: 0.04, specular: 0.16, fresnel: 0.20, lightAzimuth: 285, lightElevation: 28, liquidMotion: 0.30 } }
  ];

  /* The inspector's optics and material rows. Labels are the English
     source strings; i18n.js carries the Persian. */
  const CONTROLS = [
    { key: 'ior', label: 'Refractive index', min: 1.05, max: 2.40, step: 0.01, decimals: 2 },
    { key: 'thickness', label: 'Glass thickness', min: 4, max: 48, step: 1, decimals: 0, unit: 'px' },
    { key: 'bevel', label: 'Bevel curvature', min: 0.10, max: 1.00, step: 0.02, decimals: 2 },
    { key: 'dispersion', label: 'Chromatic dispersion', min: 0.00, max: 1.00, step: 0.02, decimals: 2 },
    { key: 'frost', label: 'Surface frost', min: 0.00, max: 1.00, step: 0.01, decimals: 2 },
    { key: 'caustic', label: 'Caustic glow', min: 0.00, max: 1.50, step: 0.02, decimals: 2 },
    { key: 'lensZoom', label: 'Lens magnification', min: 1.00, max: 1.45, step: 0.01, decimals: 2 },
    { key: 'radiusScale', label: 'Corner radius scale', min: 0.25, max: 1.00, step: 0.01, decimals: 2 },
    { key: 'radiusMode', label: 'Corner contour tension', min: 0.00, max: 1.00, step: 0.02, decimals: 2 },
    { key: 'tintDensity', label: 'Tint absorption', min: 0.00, max: 1.00, step: 0.02, decimals: 2 },
    { key: 'cardVeil', label: 'Card backing veil', min: 0.00, max: 0.75, step: 0.02, decimals: 2 },
    { key: 'edgeBorder', label: 'Edge hairline rim', min: 0.00, max: 1.00, step: 0.02, decimals: 2 },
    { key: 'specular', label: 'Specular gloss', min: 0.00, max: 1.50, step: 0.02, decimals: 2 },
    { key: 'fresnel', label: 'Fresnel glow', min: 0.00, max: 1.50, step: 0.02, decimals: 2 },
    { key: 'lightAzimuth', label: 'Light angle', min: 0, max: 360, step: 1, decimals: 0, unit: '°' },
    { key: 'lightElevation', label: 'Light elevation', min: 5, max: 85, step: 1, decimals: 0, unit: '°' },
    { key: 'liquidMotion', label: 'Liquid motion', min: 0.00, max: 1.00, step: 0.02, decimals: 2 }
  ];

  const STORE_KEY = 'nexv-liquid';

  function clamp(v, min, max) { return v < min ? min : v > max ? max : v; }

  function hexToRgb(hex) {
    const clean = String(hex || '#FFFFFF').replace('#', '');
    const full = clean.length === 3 ? clean.split('').map(function (c) { return c + c; }).join('') : clean.padEnd(6, 'F');
    const n = parseInt(full, 16) || 0xFFFFFF;
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }

  function loadState() {
    const state = Object.assign({}, DEFAULTS);
    try {
      const raw = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      if (raw && typeof raw === 'object') {
        for (const key of Object.keys(DEFAULTS)) {
          if (raw[key] !== undefined && raw[key] !== null) state[key] = raw[key];
        }
      }
    } catch (_) { /* a private window keeps the defaults */ }
    return state;
  }

  function saveState(state) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (_) {}
  }

  const state = loadState();
  const budget = (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4)
    || (navigator.deviceMemory && navigator.deviceMemory <= 4)
    || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches);

  const bg = document.createElement('canvas');
  const bgCtx = bg.getContext('2d', { alpha: false });
  const stage = document.createElement('canvas');
  stage.id = 'lg-stage';
  stage.setAttribute('aria-hidden', 'true');

  let gl = null;
  let prog = null;
  let tex = null;
  let uniforms = {};
  let surfaces = [];
  let rafId = 0;
  let lastTick = 0;
  let time = 0;
  let sleeping = true;
  let layoutDirty = true;
  let bgDirty = true;
  let renderDirty = true;
  let lastActivity = 0;
  let vw = 1;
  let vh = 1;
  let dpr = 1;
  let texW = 0;
  let texH = 0;
  let nextId = 1;
  let ready = false;

  function enabled() {
    return document.documentElement.dataset.skin !== 'flat';
  }

  function lightMode() {
    return document.documentElement.dataset.theme === 'light' ? 1 : 0;
  }

  function compile(context) {
    const sh = function (type, source) {
      const shader = context.createShader(type);
      context.shaderSource(shader, source);
      context.compileShader(shader);
      return shader;
    };
    const program = context.createProgram();
    context.attachShader(program, sh(context.VERTEX_SHADER, VERT_SRC));
    context.attachShader(program, sh(context.FRAGMENT_SHADER, FRAG_SRC));
    context.linkProgram(program);
    if (!context.getProgramParameter(program, context.LINK_STATUS)) return null;
    return program;
  }

  function bootGL() {
    const opts = {
      alpha: true, premultipliedAlpha: true, antialias: false,
      depth: false, stencil: false, preserveDrawingBuffer: false,
      powerPreference: 'low-power'
    };
    gl = stage.getContext('webgl', opts) || stage.getContext('experimental-webgl', opts);
    if (!gl) return false;
    prog = compile(gl);
    if (!prog) { gl = null; return false; }
    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const names = [
      'u_bg', 'u_rect', 'u_size', 'u_pointer', 'u_tilt', 'u_hover', 'u_press',
      'u_time', 'u_type', 'u_ior', 'u_thickness', 'u_bevel', 'u_dispersion',
      'u_frost', 'u_caustic', 'u_lensZoom', 'u_tint', 'u_tintDensity',
      'u_specular', 'u_fresnel', 'u_lightDir', 'u_radiusNorm',
      'u_liquidMotion', 'u_ripple', 'u_quality', 'u_lightMode',
      'u_edgeBorder', 'u_minRim', 'u_veilAlpha', 'u_contour'
    ];
    uniforms = {};
    for (const name of names) uniforms[name] = gl.getUniformLocation(prog, name);
    stage.addEventListener('webglcontextlost', function (event) {
      event.preventDefault();
      ready = false;
      document.documentElement.classList.remove('lg-on');
    });
    return true;
  }

  function resize() {
    vw = Math.max(1, window.innerWidth);
    vh = Math.max(1, window.innerHeight);
    const raw = window.devicePixelRatio || 1;
    dpr = Math.max(0.72, Math.min(raw, budget ? 1.25 : 1.75));
    if (gl) {
      stage.width = Math.max(1, Math.floor(vw * dpr));
      stage.height = Math.max(1, Math.floor(vh * dpr));
      gl.viewport(0, 0, stage.width, stage.height);
    }
    bgDirty = true;
    layoutDirty = true;
    renderDirty = true;
  }

  function channel(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function paintBackdrop() {
    const w = vw;
    const h = vh;
    const px = Math.max(1, Math.floor(w * dpr));
    const py = Math.max(1, Math.floor(h * dpr));
    if (bg.width !== px || bg.height !== py) {
      bg.width = px;
      bg.height = py;
    }
    bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bgCtx.globalAlpha = 1;
    bgCtx.fillStyle = channel('--bg') || '#15171c';
    bgCtx.fillRect(0, 0, w, h);
    const wa = channel('--wave-a');
    const wb = channel('--wave-b');
    const wc = channel('--wave-c');
    if (wa && wb && wc) {
      bgCtx.save();
      bgCtx.globalAlpha = lightMode() ? 0.75 : 0.9;
      bgCtx.translate(w / 2, h / 2);
      const glow = document.querySelector('.bg-glow');
      const tr = glow ? getComputedStyle(glow).transform : 'none';
      if (tr && tr !== 'none' && tr.indexOf('matrix') === 0) {
        const p = tr.slice(tr.indexOf('(') + 1, tr.lastIndexOf(')')).split(',').map(Number);
        if (p.length >= 4) bgCtx.rotate(Math.atan2(p[1], p[0]));
      }
      bgCtx.translate(-w / 2, -h / 2);
      const blob = function (x, y, rgb, alpha) {
        const rad = Math.max(w, h) * 0.78;
        const g = bgCtx.createRadialGradient(x, y, 0, x, y, rad);
        g.addColorStop(0, 'rgba(' + rgb + ', ' + alpha + ')');
        g.addColorStop(1, 'rgba(' + rgb + ', 0)');
        bgCtx.fillStyle = g;
        bgCtx.fillRect(-w, -h, w * 3, h * 3);
      };
      blob(w * 0.28, h * 0.32, wa, 0.72);
      blob(w * 0.74, h * 0.58, wb, 0.66);
      blob(w * 0.46, h * 0.82, wc, 0.60);
      bgCtx.restore();
    }
    if (gl) {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      if (texW !== bg.width || texH !== bg.height) {
        texW = bg.width;
        texH = bg.height;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bg);
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, bg);
      }
    }
    bgDirty = false;
  }

  function specFor(el) {
    if (el.classList.contains('dock-thumb')) {
      return { type: 1, zLayer: 7, veilScale: 0.35, lensZoomMul: 1, minRim: 0.45 };
    }
    if (el.classList.contains('topbar')) return { type: 0, zLayer: 5, veilScale: 1, lensZoomMul: 1, minRim: 0 };
    if (el.classList.contains('dock-bar') || el.classList.contains('dock-solo') || el.classList.contains('dock-more')) {
      return { type: 0, zLayer: 6, veilScale: 1, lensZoomMul: 1, minRim: 0 };
    }
    return { type: 0, zLayer: 0, veilScale: 1, lensZoomMul: 1, minRim: 0 };
  }

  function bindSurface(el, spec) {
    const surf = {
      id: nextId++,
      el: el,
      type: spec.type,
      zLayer: spec.zLayer,
      veilScale: spec.veilScale,
      lensZoomMul: spec.lensZoomMul,
      minRim: spec.minRim,
      borderRadiusPx: 0,
      rect: { left: 0, top: 0, width: 0, height: 0 },
      visible: true,
      hover: 0,
      targetHover: 0,
      press: 0,
      targetPress: 0,
      pointer: { x: 0.5, y: 0.5 },
      tilt: { x: 0, y: 0 },
      ripple: { x: 0.5, y: 0.5, radius: 0, alpha: 0 },
      movingUntil: 0
    };
    const onMove = function (e) {
      surf.pointer.x = clamp((e.clientX - surf.rect.left) / Math.max(surf.rect.width, 1), 0, 1);
      surf.pointer.y = clamp((e.clientY - surf.rect.top) / Math.max(surf.rect.height, 1), 0, 1);
      surf.targetHover = 1;
      wake();
    };
    const onEnter = function () { surf.targetHover = 1; wake(); };
    const onLeave = function () { surf.targetHover = 0; surf.targetPress = 0; wake(); };
    const onDown = function (e) {
      const r = el.getBoundingClientRect();
      surf.rect = { left: r.left, top: r.top, width: r.width, height: r.height };
      surf.ripple.x = clamp((e.clientX - r.left) / Math.max(r.width, 1), 0, 1);
      surf.ripple.y = clamp((e.clientY - r.top) / Math.max(r.height, 1), 0, 1);
      surf.ripple.radius = 0;
      surf.ripple.alpha = clamp(state.liquidMotion, 0, 1.4);
      surf.targetPress = 1;
      const until = performance.now() + 700;
      for (const other of surfaces) {
        if (other.el.classList.contains('dock-thumb')) other.movingUntil = until;
      }
      wake();
    };
    const onUp = function () { surf.targetPress = 0; wake(); };
    el.addEventListener('pointermove', onMove, { passive: true });
    el.addEventListener('pointerenter', onEnter, { passive: true });
    el.addEventListener('pointerleave', onLeave, { passive: true });
    el.addEventListener('pointerdown', onDown, { passive: true });
    window.addEventListener('pointerup', onUp, { passive: true });
    surf.cleanup = function () {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerenter', onEnter);
      el.removeEventListener('pointerleave', onLeave);
      el.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointerup', onUp);
    };
    return surf;
  }

  function gather() {
    const nodes = [];
    const seen = new Set();
    const add = function (sel) {
      document.querySelectorAll(sel).forEach(function (el) {
        if (seen.has(el)) return;
        seen.add(el);
        nodes.push(el);
      });
    };
    /* the active pill is the bar's own capsule. A refractive lens on top of
       it redraws the label a second time. */
    add('.topbar, .dock-bar, .dock-solo, .dock-more, .hero, .login-card, .meters .stat, .stat-strip .stat');
    if (window.matchMedia('(max-width: 800px)').matches) add('.ribbon .stat');
    else add('.ribbon');
    document.querySelectorAll('#view .card').forEach(function (el) {
      if (el.classList.contains('stat')) return;
      if (el.parentElement && el.parentElement.closest('.card')) return;
      addNode(el);
    });
    function addNode(el) {
      if (seen.has(el)) return;
      seen.add(el);
      nodes.push(el);
    }
    if (window.matchMedia('(max-width: 760px)').matches) add('.client-table tbody tr');
    return nodes;
  }

  function sameNodes(nodes) {
    if (nodes.length !== surfaces.length) return false;
    const have = new Set();
    for (const s of surfaces) have.add(s.el);
    for (const el of nodes) if (!have.has(el)) return false;
    return true;
  }

  function collect() {
    const nodes = gather();
    if (sameNodes(nodes)) return false;
    for (const prev of surfaces) if (prev.cleanup) prev.cleanup();
    surfaces = [];
    for (const el of nodes) surfaces.push(bindSurface(el, specFor(el)));
    surfaces.sort(function (a, b) { return a.zLayer - b.zLayer; });
    layoutDirty = true;
    renderDirty = true;
    return true;
  }

  function syncRects(now) {
    for (const s of surfaces) {
      const hidden = !s.el.isConnected || s.el.offsetParent === null || s.el.closest('[hidden]');
      if (hidden) { s.visible = false; continue; }
      if (parseFloat(getComputedStyle(s.el).opacity) < 0.04) { s.visible = false; continue; }
      const r = s.el.getBoundingClientRect();
      s.rect = { left: r.left, top: r.top, width: r.width, height: r.height };
      const parsed = parseFloat(getComputedStyle(s.el).borderRadius);
      s.borderRadiusPx = parsed > 0 ? parsed : r.height * 0.5;
      s.visible = r.width > 2 && r.height > 2 && r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
      void now;
    }
  }

  function draw() {
    if (!gl) return;
    const u = uniforms;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(u.u_bg, 0);
    const tint = hexToRgb(state.tint);
    const az = (Number(state.lightAzimuth) * Math.PI) / 180;
    const el = (Number(state.lightElevation) * Math.PI) / 180;
    const baseLx = Math.cos(az) * Math.cos(el);
    const baseLy = Math.sin(az) * Math.cos(el);
    const baseLz = Math.sin(el);
    gl.uniform1f(u.u_time, time);
    gl.uniform1f(u.u_ior, Number(state.ior));
    gl.uniform1f(u.u_thickness, Number(state.thickness));
    gl.uniform1f(u.u_bevel, Number(state.bevel));
    gl.uniform1f(u.u_dispersion, Number(state.dispersion));
    gl.uniform1f(u.u_frost, Number(state.frost));
    gl.uniform1f(u.u_caustic, Number(state.caustic));
    gl.uniform3f(u.u_tint, tint[0], tint[1], tint[2]);
    gl.uniform1f(u.u_tintDensity, Number(state.tintDensity));
    gl.uniform1f(u.u_specular, Number(state.specular));
    gl.uniform1f(u.u_fresnel, Number(state.fresnel));
    gl.uniform1f(u.u_liquidMotion, Number(state.liquidMotion));
    gl.uniform1f(u.u_quality, 0);
    gl.uniform1f(u.u_lightMode, lightMode());
    gl.uniform1f(u.u_edgeBorder, Number(state.edgeBorder));
    gl.uniform1f(u.u_contour, Number(state.radiusMode));
    for (const s of surfaces) {
      if (!s.visible) continue;
      const r = s.rect;
      let lx = baseLx;
      let ly = baseLy;
      if (s.hover > 0.01) {
        lx = baseLx * (1 - s.hover * 0.45) + (s.pointer.x - 0.5) * 1.4 * s.hover;
        ly = baseLy * (1 - s.hover * 0.45) + (s.pointer.y - 0.5) * 1.4 * s.hover;
      }
      const radNorm = clamp((s.borderRadiusPx * Number(state.radiusScale)) / Math.max(r.height, 1), 0.03, 0.49);
      const zoom = s.lensZoomMul > 1 ? Number(state.lensZoom) * s.lensZoomMul : 1;
      gl.uniform4f(u.u_rect, r.left / vw, r.top / vh, r.width / vw, r.height / vh);
      gl.uniform2f(u.u_size, r.width, r.height);
      gl.uniform2f(u.u_pointer, s.pointer.x, s.pointer.y);
      gl.uniform2f(u.u_tilt, s.tilt.x, s.tilt.y);
      gl.uniform1f(u.u_hover, s.hover);
      gl.uniform1f(u.u_press, s.press);
      gl.uniform1f(u.u_type, s.type);
      gl.uniform1f(u.u_lensZoom, zoom);
      gl.uniform3f(u.u_lightDir, lx, ly, Math.max(0.15, baseLz));
      gl.uniform1f(u.u_radiusNorm, radNorm);
      gl.uniform4f(u.u_ripple, s.ripple.x, s.ripple.y, s.ripple.radius, s.ripple.alpha);
      gl.uniform1f(u.u_minRim, s.minRim);
      gl.uniform1f(u.u_veilAlpha, clamp(Number(state.cardVeil) * s.veilScale, 0, 0.75));
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    renderDirty = false;
  }

  function tick(now) {
    rafId = 0;
    if (!ready || document.hidden) return;
    const dt = Math.min((now - (lastTick || now)) * 0.001, 0.05);
    lastTick = now;
    let moving = false;
    let tracking = layoutDirty;
    for (const s of surfaces) if (s.movingUntil > now) tracking = true;
    if (bgDirty) { paintBackdrop(); moving = true; }
    if (tracking || bgDirty) { syncRects(now); layoutDirty = false; moving = true; }
    const lerp = Math.min(1, dt * 12);
    for (const s of surfaces) {
      if (!s.visible) continue;
      const dh = s.targetHover - s.hover;
      const dp = s.targetPress - s.press;
      if (Math.abs(dh) > 0.002 || Math.abs(dp) > 0.002) {
        s.hover += dh * Math.min(1, dt * 14);
        s.press += dp * Math.min(1, dt * 18);
        moving = true;
      }
      const tx = s.hover > 0.02 ? (s.pointer.x - 0.5) * 2 : 0;
      const ty = s.hover > 0.02 ? (s.pointer.y - 0.5) * 2 : 0;
      if (Math.abs(tx - s.tilt.x) > 0.003 || Math.abs(ty - s.tilt.y) > 0.003) {
        s.tilt.x += (tx - s.tilt.x) * lerp;
        s.tilt.y += (ty - s.tilt.y) * lerp;
        moving = true;
      }
      if (s.ripple.alpha > 0.002) {
        s.ripple.radius += dt * 1.95;
        s.ripple.alpha *= Math.pow(0.06, dt);
        time += dt;
        moving = true;
      } else s.ripple.alpha = 0;
      if (s.type > 0.5 && s.hover > 0.02 && Number(state.liquidMotion) > 0.002) {
        time += dt;
        moving = true;
      }
    }
    if (moving || renderDirty) draw();
    const idle = now - lastActivity;
    if (moving || idle < 220) {
      sleeping = false;
      rafId = requestAnimationFrame(tick);
    } else {
      sleeping = true;
    }
  }

  function wake() {
    lastActivity = performance.now();
    sleeping = false;
    renderDirty = true;
    if (!ready || document.hidden) return;
    if (!rafId) {
      lastTick = performance.now();
      rafId = requestAnimationFrame(tick);
    }
  }

  function applyClass() {
    document.documentElement.classList.toggle('lg-on', ready && enabled());
  }

  function sync() {
    applyClass();
    if (!ready) return;
    if (!enabled()) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    resize();
    collect();
    bgDirty = true;
    wake();
  }

  function set(patch) {
    if (!patch) return;
    for (const key of Object.keys(DEFAULTS)) {
      if (patch[key] !== undefined) state[key] = patch[key];
    }
    saveState(state);
    renderDirty = true;
    bgDirty = true;
    wake();
  }

  let scanTimer = 0;
  function scheduleScan() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(function () {
      if (!ready || !enabled()) return;
      collect();
      wake();
    }, 60);
  }

  function boot() {
    if (stage.isConnected) return;
    const glow = document.querySelector('.bg-glow');
    if (glow && glow.parentNode) glow.parentNode.insertBefore(stage, glow.nextSibling);
    else document.body.prepend(stage);
    ready = bootGL();
    applyClass();
    if (!ready) return;
    resize();
    collect();
    paintBackdrop();
    draw();
    window.addEventListener('resize', function () { resize(); collect(); wake(); });
    window.addEventListener('scroll', function () { layoutDirty = true; wake(); }, { passive: true, capture: true });
    window.addEventListener('hashchange', function () {
      [40, 180, 500].forEach(function (ms) { setTimeout(scheduleScan, ms); });
    });
    const watch = new MutationObserver(scheduleScan);
    watch.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { bgDirty = true; layoutDirty = true; wake(); }
    });
    /* the wave turns once a minute; a slow refresh keeps the refraction
       on the same light without a continuous frame loop */
    setInterval(function () {
      if (!ready || document.hidden || !enabled()) return;
      collect();
      layoutDirty = true;
      wake();
    }, 500);
    setInterval(function () {
      if (!ready || document.hidden || !enabled()) return;
      bgDirty = true;
      wake();
    }, 1200);
  }

  window.NEXV_LIQUID = {
    defaults: DEFAULTS,
    presets: PRESETS,
    controls: CONTROLS,
    get ready() { return ready; },
    get on() { return ready && enabled(); },
    state: state,
    set: set,
    reset: function () { set(Object.assign({ presetId: 'obsidian' }, DEFAULTS)); },
    sync: sync,
    rescan: scheduleScan
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
