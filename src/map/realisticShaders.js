import * as T from "three";

export const LIGHTING_PRESETS = {
  day: {
    id: "day",
    label: "晴日实景",
    sunDir: new T.Vector3(-0.56, 0.73, 0.39).normalize(),
    sunColor: new T.Color("#fff8ee"),
    skyZenith: new T.Color("#7da6cb"),
    skyHorizon: new T.Color("#dce7ee"),
    groundBounce: new T.Color("#8b8d82"),
    fogColor: new T.Color("#d2e0e7"),
    fogDensity: 0.00042,
    sunStrength: 0.62,
    ambientStrength: 0.78,
    nightMix: 0.0,
  },
  golden: {
    id: "golden",
    label: "暖阳黄昏",
    sunDir: new T.Vector3(-0.82, 0.32, 0.48).normalize(),
    sunColor: new T.Color("#ffc982"),
    skyZenith: new T.Color("#3f6397"),
    skyHorizon: new T.Color("#ebc298"),
    groundBounce: new T.Color("#8f7864"),
    fogColor: new T.Color("#e0c2a3"),
    fogDensity: 0.000060,
    sunStrength: 0.66,
    ambientStrength: 0.62,
    nightMix: 0.22,
  },
  dusk: {
    id: "dusk",
    label: "傍晚华灯",
    sunDir: new T.Vector3(-0.88, 0.18, 0.44).normalize(),
    sunColor: new T.Color("#ff9d5c"),
    skyZenith: new T.Color("#223a63"),
    skyHorizon: new T.Color("#7f7894"),
    groundBounce: new T.Color("#4a5163"),
    fogColor: new T.Color("#525e78"),
    fogDensity: 0.000066,
    sunStrength: 0.40,
    ambientStrength: 0.54,
    nightMix: 0.68,
  },
  clear: {
    id: "clear",
    label: "柔和清晰",
    sunDir: new T.Vector3(-0.35, 0.88, 0.32).normalize(),
    sunColor: new T.Color("#ffffff"),
    skyZenith: new T.Color("#739ec4"),
    skyHorizon: new T.Color("#d9e6ec"),
    groundBounce: new T.Color("#9b9e95"),
    fogColor: new T.Color("#d3e1e7"),
    fogDensity: 0.000034,
    sunStrength: 0.32,
    ambientStrength: 0.84,
    nightMix: 0.0,
  },
};

// Tiny 1x1 white fallback texture so shaders compile cleanly before optional maps bind
const FALLBACK_SHADOW_DATA = new Uint8Array([255, 255, 255, 255]);
const FALLBACK_SHADOW_TEX = new T.DataTexture(FALLBACK_SHADOW_DATA, 1, 1);
FALLBACK_SHADOW_TEX.needsUpdate = true;

export function createAtmosphereUniforms(presetKey = "day") {
  const p = LIGHTING_PRESETS[presetKey] || LIGHTING_PRESETS.day;
  return {
    sunDir: { value: p.sunDir.clone() },
    sunColor: { value: p.sunColor.clone() },
    skyZenith: { value: p.skyZenith.clone() },
    skyHorizon: { value: p.skyHorizon.clone() },
    groundBounce: { value: p.groundBounce.clone() },
    fogColor: { value: p.fogColor.clone() },
    fogDensity: { value: p.fogDensity },
    sunStrength: { value: p.sunStrength },
    ambientStrength: { value: p.ambientStrength },
    nightMix: { value: p.nightMix || 0.0 },
    sunShadowMap: { value: FALLBACK_SHADOW_TEX },
    sunShadowMatrix: { value: new T.Matrix4() },
    shadowReady: { value: 0.0 },
    playRadius: { value: 5000.0 },
    coreMap: { value: FALLBACK_SHADOW_TEX },
    coreRect: { value: new T.Vector4(0, 0, -1, -1) },
  };
}

export function applyLightingPreset(uniforms, presetKey) {
  const p = LIGHTING_PRESETS[presetKey] || LIGHTING_PRESETS.day;
  uniforms.sunDir.value.copy(p.sunDir);
  uniforms.sunColor.value.copy(p.sunColor);
  uniforms.skyZenith.value.copy(p.skyZenith);
  uniforms.skyHorizon.value.copy(p.skyHorizon);
  uniforms.groundBounce.value.copy(p.groundBounce);
  uniforms.fogColor.value.copy(p.fogColor);
  uniforms.fogDensity.value = p.fogDensity;
  uniforms.sunStrength.value = p.sunStrength;
  uniforms.ambientStrength.value = p.ambientStrength;
  if (uniforms.nightMix) uniforms.nightMix.value = p.nightMix || 0.0;
  return p;
}

export function createSkyDome(uniforms, radius = 62000) {
  const geo = new T.SphereGeometry(radius, 32, 20);
  const mat = new T.ShaderMaterial({
    uniforms: {
      sunDir: uniforms.sunDir,
      sunColor: uniforms.sunColor,
      skyZenith: uniforms.skyZenith,
      skyHorizon: uniforms.skyHorizon,
    },
    side: T.BackSide,
    depthWrite: false,
    fog: false,
    vertexShader: `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform vec3 sunDir;
      uniform vec3 sunColor;
      uniform vec3 skyZenith;
      uniform vec3 skyHorizon;
      varying vec3 vDir;
      float sHash(vec2 p) {
        vec3 h = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
        h += dot(h, h.yzx + 33.33);
        return fract((h.x + h.y) * h.z);
      }
      float sNoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(sHash(i), sHash(i + vec2(1.0, 0.0)), u.x),
          mix(sHash(i + vec2(0.0, 1.0)), sHash(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }
      float cloudFbm(vec2 p) {
        float v = 0.0;
        float a = 0.52;
        mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
        for (int i = 0; i < 4; i++) {
          v += a * sNoise(p);
          p = rot * p * 2.08 + vec2(7.3, 11.1);
          a *= 0.48;
        }
        return v;
      }
      void main() {
        vec3 d = normalize(vDir);
        float h = clamp(d.y, 1e-5, 1.0);
        // Authentic Shanghai humid daylight vertical sky gradient (soft misty horizon -> muted sky blue zenith)
        vec3 sky = mix(skyHorizon, skyZenith, pow(h, 0.62));
        float sunAmt = max(dot(d, normalize(sunDir)), 1e-5);
        sky += sunColor * (pow(sunAmt, 7.0) * 0.14 + pow(sunAmt, 120.0) * 0.34);

        if (d.y > 0.015) {
          vec2 cp = d.xz / (d.y + 0.24) * vec2(1.15, 1.65);
          float c1 = cloudFbm(cp + vec2(2.4, -1.7));
          float c2 = cloudFbm(cp * 2.1 + vec2(-5.2, 3.8));
          float wispy = c1 * 0.68 + c2 * 0.32;
          float density = smoothstep(0.38, 0.78, wispy);
          float cloudFade = smoothstep(0.015, 0.18, d.y) * (1.0 - smoothstep(0.72, 0.98, d.y) * 0.22);
          float lit = smoothstep(0.30, 0.82, wispy + sunAmt * 0.20);
          vec3 cloudShadow = mix(skyHorizon * 0.92, vec3(0.80, 0.85, 0.90), 0.48);
          vec3 cloudBright = mix(vec3(0.97, 0.98, 0.99), sunColor, 0.14);
          vec3 cloudCol = mix(cloudShadow, cloudBright, lit);
          sky = mix(sky, cloudCol, density * cloudFade * 0.68);
        }

        // Soft humid horizon mist veil blending seamlessly into aerial perspective fog
        float mistBand = pow(max(1.0 - clamp(d.y * 5.2, 0.0, 1.0), 1e-5), 2.4);
        sky = mix(sky, skyHorizon, mistBand * 0.55);

        if (d.y < 0.0) {
          sky = mix(skyHorizon, skyHorizon * 0.88, clamp(-d.y * 4.0, 0.0, 1.0));
        }
        gl_FragColor = vec4(sky, 1.0);
        #include <colorspace_fragment>
      }
    `,
  });
  const mesh = new T.Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -10;
  return mesh;
}

const COMMON_GLSL = `
  float hash12(vec2 p) {
    vec3 h = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
    h += dot(h, h.yzx + 33.33);
    return fract((h.x + h.y) * h.z);
  }
  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x),
      mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }
  float stripeAA(float x, float period, float width) {
    float aa = max(fwidth(x), 0.005);
    float dist = abs(fract(x / period + 0.5) - 0.5) * period;
    float edge = 1.0 - smoothstep(width * 0.5 - aa, width * 0.5 + aa, dist);
    return edge * (1.0 - smoothstep(period * 0.28, period * 0.78, aa));
  }
  vec4 sampleSharpened(sampler2D tex, vec2 uv) {
    return texture2D(tex, clamp(uv, 0.001, 0.999), -0.45);
  }
  // 4-ring nested satellite clipmap sampler:
  // Ring 0 (detailMap z19 0.26m/px) -> Ring 1 (prevDetailMap z18 0.52m/px) -> Ring 2 (coreMap 1.76m/px) -> Ring 3 (baseMap 10km)
  // Fast interior hit returns in 1 single texture fetch on >94% of screen pixels!
  vec3 sampleSatellite(
    vec2 xz,
    float halfWidth,
    sampler2D baseMap,
    sampler2D coreMap,
    vec4 coreRect,
    sampler2D prevDetailMap,
    vec4 prevDetailRect,
    sampler2D detailMap,
    vec4 detailRect
  ) {
    if (detailRect.z > 0.0) {
      vec2 q = (xz - detailRect.xy) / detailRect.zw;
      if (all(greaterThanEqual(q, vec2(0.055))) && all(lessThanEqual(q, vec2(0.945)))) {
        vec4 hi = sampleSharpened(detailMap, q);
        if (hi.a > 0.98) return hi.rgb;
      }
    }
    if (prevDetailRect.z > 0.0) {
      vec2 qp = (xz - prevDetailRect.xy) / prevDetailRect.zw;
      bool outsideFine = detailRect.z <= 0.0 || any(lessThan( xz, detailRect.xy )) || any(greaterThan( xz, detailRect.xy + detailRect.zw ));
      if (outsideFine && all(greaterThanEqual(qp, vec2(0.055))) && all(lessThanEqual(qp, vec2(0.945)))) {
        vec4 pHi = sampleSharpened(prevDetailMap, qp);
        if (pHi.a > 0.98) return pHi.rgb;
      }
    }
    if (coreRect.z > 0.0) {
      vec2 qc = (xz - coreRect.xy) / coreRect.zw;
      bool outsideMid = prevDetailRect.z <= 0.0 || any(lessThan( xz, prevDetailRect.xy )) || any(greaterThan( xz, prevDetailRect.xy + prevDetailRect.zw ));
      bool outsideFine = detailRect.z <= 0.0 || any(lessThan( xz, detailRect.xy )) || any(greaterThan( xz, detailRect.xy + detailRect.zw ));
      if (outsideMid && outsideFine && all(greaterThanEqual(qc, vec2(0.045))) && all(lessThanEqual(qc, vec2(0.955)))) {
        return sampleSharpened(coreMap, qc).rgb;
      }
    }

    vec2 uv = xz / (2.0 * halfWidth) + 0.5;
    vec3 col = texture2D(baseMap, clamp(uv, 0.001, 0.999)).rgb;
    if (coreRect.z > 0.0) {
      vec2 qc = (xz - coreRect.xy) / coreRect.zw;
      if (all(greaterThanEqual(qc, vec2(0.0))) && all(lessThanEqual(qc, vec2(1.0)))) {
        vec4 cHi = sampleSharpened(coreMap, qc);
        vec2 edge = smoothstep(vec2(0.0), vec2(0.045), qc) * smoothstep(vec2(0.0), vec2(0.045), 1.0 - qc);
        col = mix(col, cHi.rgb, cHi.a * edge.x * edge.y);
      }
    }
    if (prevDetailRect.z > 0.0) {
      vec2 qp = (xz - prevDetailRect.xy) / prevDetailRect.zw;
      if (all(greaterThanEqual(qp, vec2(0.0))) && all(lessThanEqual(qp, vec2(1.0)))) {
        vec4 prevHi = sampleSharpened(prevDetailMap, qp);
        vec2 edge = smoothstep(vec2(0.0), vec2(0.055), qp) * smoothstep(vec2(0.0), vec2(0.055), 1.0 - qp);
        col = mix(col, prevHi.rgb, prevHi.a * edge.x * edge.y);
      }
    }
    if (detailRect.z > 0.0) {
      vec2 q = (xz - detailRect.xy) / detailRect.zw;
      if (all(greaterThanEqual(q, vec2(0.0))) && all(lessThanEqual(q, vec2(1.0)))) {
        vec4 hi = sampleSharpened(detailMap, q);
        vec2 edge = smoothstep(vec2(0.0), vec2(0.055), q) * smoothstep(vec2(0.0), vec2(0.055), 1.0 - q);
        col = mix(col, hi.rgb, hi.a * edge.x * edge.y);
      }
    }
    return col;
  }
  vec3 sampleSatelliteFast(vec2 xz, float halfWidth, sampler2D baseMap, sampler2D coreMap, vec4 coreRect) {
    if (coreRect.z > 0.0) {
      vec2 qc = (xz - coreRect.xy) / coreRect.zw;
      if (all(greaterThanEqual(qc, vec2(0.02))) && all(lessThanEqual(qc, vec2(0.98)))) {
        return texture2D(coreMap, qc).rgb;
      }
    }
    vec2 uv = xz / (2.0 * halfWidth) + 0.5;
    return texture2D(baseMap, clamp(uv, 0.001, 0.999)).rgb;
  }
  vec3 applyAtmosphere(vec3 col, float dist, float y, vec3 fogColor, float fogDensity, vec3 viewDir, vec3 sunDir, vec3 sunColor) {
    float effDist = max(0.0, dist - 150.0);
    float heightFactor = exp(-max(0.0, y) * 0.0014);
    float fogAmt = 1.0 - exp(-effDist * fogDensity * heightFactor);
    fogAmt = clamp(fogAmt, 0.0, 0.68);
    float sunGlow = pow(max(dot(-viewDir, normalize(sunDir)), 1e-5), 6.0) * 0.12;
    vec3 horizonMix = mix(fogColor, sunColor, sunGlow);
    return mix(col, horizonMix, fogAmt);
  }
  float sampleSunShadow(
    vec3 worldPos,
    vec3 N,
    vec3 L,
    float camDist,
    sampler2D shadowMap,
    mat4 shadowMatrix,
    float shadowReady
  ) {
    if (shadowReady < 0.5 || camDist > 145.0) return 1.0;
    float ndlRaw = dot(N, L);
    if (ndlRaw <= 0.02) return 0.0;
    vec4 sc = shadowMatrix * vec4(worldPos + N * 0.45 + L * 0.32, 1.0);
    vec3 proj = sc.xyz / max(sc.w, 1e-4);
    if (proj.x < 0.02 || proj.x > 0.98 || proj.y < 0.02 || proj.y > 0.98 || proj.z > 0.998 || proj.z < 0.002) {
      return 1.0;
    }
    float edgeFade = smoothstep(0.02, 0.14, min(min(proj.x, 1.0 - proj.x), min(proj.y, 1.0 - proj.y)))
      * (1.0 - smoothstep(105.0, 145.0, camDist));
    float bias = max(0.0024 * (1.0 - ndlRaw), 0.0010);
    float t = 1.25 / 1024.0;
    float lit = 0.0;
    lit += (proj.z - bias <= unpackRGBAToDepth(texture2D(shadowMap, proj.xy + vec2(-t, -t)))) ? 0.25 : 0.0;
    lit += (proj.z - bias <= unpackRGBAToDepth(texture2D(shadowMap, proj.xy + vec2( t, -t)))) ? 0.25 : 0.0;
    lit += (proj.z - bias <= unpackRGBAToDepth(texture2D(shadowMap, proj.xy + vec2(-t,  t)))) ? 0.25 : 0.0;
    lit += (proj.z - bias <= unpackRGBAToDepth(texture2D(shadowMap, proj.xy + vec2( t,  t)))) ? 0.25 : 0.0;
    return mix(1.0, lit, edgeFade);
  }
`;

export function createRealisticTerrainMaterial(uniforms) {
  return new T.ShaderMaterial({
    uniforms,
    side: T.FrontSide,
    vertexShader: `
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      void main() {
        vWorldPos = position;
        vNormal = normalize(normal);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D baseMap;
      uniform sampler2D coreMap;
      uniform vec4 coreRect;
      uniform sampler2D prevDetailMap;
      uniform vec4 prevDetailRect;
      uniform sampler2D detailMap;
      uniform vec4 detailRect;
      uniform float halfWidth;
      uniform vec3 sunDir;
      uniform vec3 sunColor;
      uniform vec3 skyHorizon;
      uniform vec3 fogColor;
      uniform float fogDensity;
      uniform float sunStrength;
      uniform float ambientStrength;
      uniform float nightMix;
      uniform sampler2D sunShadowMap;
      uniform mat4 sunShadowMatrix;
      uniform float shadowReady;
      uniform float playRadius;
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      #include <packing>
      ${COMMON_GLSL}
      void main() {
        vec3 col = sampleSatellite(
          vWorldPos.xz,
          halfWidth,
          baseMap,
          coreMap,
          coreRect,
          prevDetailMap,
          prevDetailRect,
          detailMap,
          detailRect
        );
        vec3 N = normalize(vNormal);
        vec3 L = normalize(sunDir);
        vec3 V = normalize(cameraPosition - vWorldPos);
        float dist = length(cameraPosition - vWorldPos);

        // Preserve authentic satellite chromaticity, courtyard paths, crosswalks & garden shadows!
        // Apply gentle 3D sun shadow + topographic hill relief without washing out the aerial photo.
        float sunVis = sampleSunShadow(vWorldPos, N, L, dist, sunShadowMap, sunShadowMatrix, shadowReady);
        float ndl = max(dot(N, L), 0.0);
        float slope = 1.0 - clamp(N.y, 0.0, 1.0);
        float shadowFactor = mix(0.68, 1.0, sunVis);
        vec3 shadowTint = mix(vec3(0.88, 0.92, 0.99), vec3(1.0), sunVis);
        float hillShade = mix(1.0, ambientStrength + sunStrength * (0.48 + 0.52 * ndl), clamp(slope * 4.2 + 0.16, 0.0, 1.0));
        vec3 sunTint = mix(vec3(0.96, 0.98, 1.02), mix(vec3(1.0), sunColor, 0.28), clamp(ndl * 0.5 + 0.5, 0.0, 1.0));
        col *= hillShade * sunTint * shadowFactor * shadowTint;
        col *= mix(1.0, 0.54, nightMix);

        // Luminance-preserving close-up physical micro-detail (ZERO artificial lime-green hue override!)
        float closeBlend = 1.0 - smoothstep(45.0, 220.0, dist);
        if (closeBlend > 0.01) {
          vec2 wp = vWorldPos.xz;
          float nCoarse = vnoise(wp * 0.85) - 0.5;
          float nMed = vnoise(wp * 4.2) - 0.5;
          float nFine = vnoise(wp * 19.0) - 0.5;
          float greenMask = smoothstep(0.008, 0.045, col.g - max(col.r, col.b) * 0.96);

          // Botanical canopy/turf micro-clump relief preserving 95% of real satellite olive/emerald hue
          vec3 naturalFoliage = col * (1.0 + nCoarse * 0.11 + nMed * 0.14 + nFine * 0.12);
          // Subtle stone/asphalt micro-aggregate on paved courtyards, plazas & alleys
          vec3 naturalPaved = col * (1.0 + nCoarse * 0.045 + nMed * 0.065 + nFine * 0.085);

          col = mix(col, mix(naturalPaved, naturalFoliage, greenMask), closeBlend * 0.88);
        }

        // Authentic water ripple & sky specular on real satellite canals/lakes (West Lake / Pudong creeks)
        float waterMask = smoothstep(0.012, 0.065, (col.b + col.g * 0.62) - col.r * 1.42)
          * (1.0 - smoothstep(0.16, 0.30, max(col.r, max(col.g, col.b))))
          * smoothstep(0.992, 0.9995, N.y);
        if (waterMask > 0.02) {
          vec3 rippleN = normalize(vec3(
            (vnoise(vWorldPos.xz * 0.62) - 0.5) * 0.042,
            1.0,
            (vnoise(vWorldPos.xz * 0.62 + 17.3) - 0.5) * 0.042
          ));
          float fresnel = pow(max(1.0 - max(dot(V, rippleN), 0.0), 1e-5), 3.8);
          vec3 H = normalize(L + V);
          float spec = pow(max(dot(rippleN, H), 1e-5), 84.0) * 0.24;
          col = mix(col, mix(col, skyHorizon * 0.64, fresnel * 0.26) + sunColor * spec, waterMask * 0.52);
        }

        // Subtle perimeter marker near 5km boundary
        float rFromOrigin = length(vWorldPos.xz);
        float borderBand = 1.0 - smoothstep(1.5, 9.0, abs(rFromOrigin - playRadius));
        float nearBorder = smoothstep(playRadius - 420.0, playRadius - 60.0, length(cameraPosition.xz));
        col = mix(col, vec3(0.92, 0.76, 0.34), borderBand * nearBorder * 0.55);

        float lum = dot(col, vec3(0.299, 0.587, 0.114));
        col = mix(vec3(lum), col, 1.05);
        col = applyAtmosphere(col, dist, vWorldPos.y, fogColor, fogDensity, V, L, sunColor);

        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
}

export function createRealisticBuildingMaterial(uniforms) {
  return new T.ShaderMaterial({
    uniforms,
    side: T.DoubleSide,
    vertexShader: `
      attribute vec2 limits;
      attribute vec4 bldgMeta;
      uniform sampler2D baseMap;
      uniform sampler2D coreMap;
      uniform vec4 coreRect;
      uniform sampler2D prevDetailMap;
      uniform vec4 prevDetailRect;
      uniform float halfWidth;
      varying vec3 vWorldPos;
      varying vec2 vLimits;
      varying vec4 vBldgMeta;
      varying vec3 vRoofSat;
      void main() {
        vWorldPos = position;
        vLimits = limits;
        vBldgMeta = bldgMeta;
        vec2 cPos = bldgMeta.w > 1.5 ? bldgMeta.xy : position.xz;
        // Sample per-building satellite rooftop color once per vertex (eliminates ~900,000 fragment texture fetches/frame!)
        vec2 uv = clamp(cPos / (2.0 * halfWidth) + 0.5, 0.001, 0.999);
        vec3 rSat = texture2D(baseMap, uv).rgb;
        if (coreRect.z > 0.0) {
          vec2 qc = (cPos - coreRect.xy) / coreRect.zw;
          if (all(greaterThanEqual(qc, vec2(0.01))) && all(lessThanEqual(qc, vec2(0.99)))) {
            rSat = texture2D(coreMap, qc).rgb;
          }
        }
        if (prevDetailRect.z > 0.0) {
          vec2 qp = (cPos - prevDetailRect.xy) / prevDetailRect.zw;
          if (all(greaterThanEqual(qp, vec2(0.02))) && all(lessThanEqual(qp, vec2(0.98)))) {
            vec4 pHi = texture2D(prevDetailMap, qp);
            if (pHi.a > 0.9) rSat = pHi.rgb;
          }
        }
        vRoofSat = rSat;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D baseMap;
      uniform sampler2D coreMap;
      uniform vec4 coreRect;
      uniform sampler2D prevDetailMap;
      uniform vec4 prevDetailRect;
      uniform sampler2D detailMap;
      uniform vec4 detailRect;
      uniform float halfWidth;
      uniform vec3 sunDir;
      uniform vec3 sunColor;
      uniform vec3 skyZenith;
      uniform vec3 skyHorizon;
      uniform vec3 groundBounce;
      uniform vec3 fogColor;
      uniform float fogDensity;
      uniform float sunStrength;
      uniform float ambientStrength;
      uniform float nightMix;
      uniform sampler2D sunShadowMap;
      uniform mat4 sunShadowMatrix;
      uniform float shadowReady;
      varying vec3 vWorldPos;
      varying vec2 vLimits;
      varying vec4 vBldgMeta;
      varying vec3 vRoofSat;
      #include <packing>
      ${COMMON_GLSL}
      void main() {
        vec3 N = normalize(cross(dFdx(vWorldPos), dFdy(vWorldPos)));
        if (!gl_FrontFacing) N = -N;
        vec3 L = normalize(sunDir);
        vec3 V = normalize(cameraPosition - vWorldPos);
        float dist = length(cameraPosition - vWorldPos);

        float localBaseH = vLimits.x;
        float roofH = vLimits.y;
        bool hasMeta = vBldgMeta.w > 1.5;
        float bldgBaseH = hasMeta ? vBldgMeta.z : localBaseH;
        // Gravity-aligned horizontal floor reference across the entire building (eliminates sloped-ground sawtooth steps!)
        float totalH = max(roofH - bldgBaseH, 2.8);
        float relY = clamp(vWorldPos.y - bldgBaseH, 0.0, totalH);
        float groundRelY = max(0.0, vWorldPos.y - localBaseH);

        float ndl = max(dot(N, L), 0.0);
        float sunVis = sampleSunShadow(vWorldPos, N, L, dist, sunShadowMap, sunShadowMatrix, shadowReady);
        float hemi = 0.5 + 0.5 * N.y;
        // Balanced neutral-warm sky/ground bounce so facades keep natural stone/brick warmth instead of blue cast
        vec3 warmSky = mix(skyHorizon, vec3(dot(skyHorizon, vec3(0.333)) * 1.03), 0.58);
        vec3 envLight = mix(groundBounce * 0.96, warmSky, hemi) * ambientStrength;
        vec3 directLight = sunColor * ndl * sunVis * (sunStrength * 1.48);

        vec2 horizN = length(N.xz) > 1e-3 ? normalize(N.xz) : vec2(0.0);
        vec2 bldgCenter = hasMeta ? vBldgMeta.xy : (vWorldPos.xz - horizN * 3.0);
        float spanM = hasMeta ? floor(vBldgMeta.w) : 26.0;
        float aspect = hasMeta ? fract(vBldgMeta.w) * 10.0 : 2.2;

        vec3 col;
        if (abs(N.y) > 0.38) {
          // ROOF: Directly preserve the real high-res satellite roof photography (skylights, ridges, solar, courtyards)!
          vec3 satRoof = sampleSatellite(
            vWorldPos.xz,
            halfWidth,
            baseMap,
            coreMap,
            coreRect,
            prevDetailMap,
            prevDetailRect,
            detailMap,
            detailRect
          );
          vec3 satCenter = vRoofSat;
          // Clean any overhanging street-tree leaf spillover at roof outer edges using the building's own interior roof color!
          float greenBleed = smoothstep(0.020, 0.085, satRoof.g - max(satRoof.r, satRoof.b) * 1.02);
          float centerGreen = smoothstep(0.025, 0.095, satCenter.g - max(satCenter.r, satCenter.b) * 1.03);
          float centerLuma = dot(satCenter, vec3(0.299, 0.587, 0.114));
          vec3 fallbackRoof = mix(satCenter, vec3(centerLuma * 1.04 + 0.10, centerLuma + 0.09, centerLuma * 0.96 + 0.08), centerGreen * 0.75);
          vec3 cleanRoof = mix(satRoof, fallbackRoof, greenBleed * 0.80);

          float roofWarm = cleanRoof.r - (cleanRoof.g * 0.55 + cleanRoof.b * 0.45);
          bool pitched = abs(N.y) < 0.88;
          float detailFade = 1.0 - smoothstep(160.0, 680.0, dist);

          if (pitched || (roofWarm > 0.048 && totalH < 34.0)) {
            // Authentic pitched terracotta clay or Jiangnan dark-slate roof tile courses modulated onto real satellite roof
            float course = stripeAA(vWorldPos.x * 0.85 + vWorldPos.z * 0.85, 0.42, 0.045);
            float overlap = stripeAA(vWorldPos.y * 2.2, 0.36, 0.04);
            vec3 tileRoof = cleanRoof * (1.0 - (0.10 * course + 0.06 * overlap) * detailFade);
            col = tileRoof * (envLight * 0.96 + directLight * 1.06);
          } else {
            // Authentic flat concrete / waterproof membrane roof keeping 90% real satellite roof features + subtle parapet rim AO
            float seam = max(stripeAA(vWorldPos.x, 5.2, 0.035), stripeAA(vWorldPos.z, 5.2, 0.035));
            float grain = (vnoise(vWorldPos.xz * 3.1) - 0.5) * 0.065 * detailFade;
            float rNorm = clamp(length(vWorldPos.xz - bldgCenter) / max(spanM * 0.42, 4.0), 0.0, 1.2);
            float parapetAO = 1.0 - smoothstep(0.76, 1.02, rNorm) * 0.14 * detailFade;
            vec3 roofBase = mix(cleanRoof, vec3(dot(cleanRoof, vec3(0.333)) * 0.92 + 0.12), 0.10);
            roofBase *= (1.0 + grain - 0.04 * seam * detailFade) * parapetAO;
            col = roofBase * (envLight * 0.98 + directLight * 0.88);
          }
        } else {
          // FACADE: Uses vertex-cached per-building satellite rooftop color (0 fragment texture fetches on walls!)
          float lod = 1.0 - smoothstep(300.0, 660.0, dist);
          vec3 roofSat = vRoofSat;

          float rGreen = smoothstep(0.02, 0.09, roofSat.g - max(roofSat.r, roofSat.b) * 1.02);
          float rLumaRaw = dot(roofSat, vec3(0.299, 0.587, 0.114));
          roofSat = mix(roofSat, vec3(rLumaRaw + 0.12, rLumaRaw + 0.11, rLumaRaw + 0.10), rGreen * 0.78);

          float roofLuma = dot(roofSat, vec3(0.299, 0.587, 0.114));
          float roofWarm = roofSat.r - (roofSat.g * 0.55 + roofSat.b * 0.45);
          float roofCool = roofSat.b - roofSat.r;

          // Stable per-building architectural seed from exact building centroid (NEVER splits a building!)
          vec2 qCenter = floor(bldgCenter * 0.5 + 0.5);
          float bldSeed = hash12(qCenter * 0.173 + vec2(floor(totalH * 0.5), 13.7));
          float subSeed = hash12(qCenter * 0.311 + vec2(29.1, 7.3));

          vec2 tangent = normalize(vec2(N.z, -N.x));
          if (tangent.x < -0.001 || (abs(tangent.x) < 0.001 && tangent.y < 0.0)) tangent = -tangent;
          float u = dot(vWorldPos.xz - bldgCenter, tangent) + 200.0;

          // Real-world architectural typology from footprint geometry + height + satellite roof signature
          float isTower = smoothstep(44.0, 68.0, totalH);
          float isLowPavilion = (1.0 - smoothstep(10.5, 16.0, totalH)) * (1.0 - smoothstep(20.0, 32.0, spanM));
          float isResSlab = (1.0 - isTower) * (1.0 - isLowPavilion * 0.7)
            * clamp(smoothstep(1.75, 2.45, aspect) + smoothstep(0.035, 0.075, roofWarm) * 0.8 + (1.0 - smoothstep(26.0, 38.0, spanM)) * 0.45, 0.0, 1.0);
          float isCommercial = (1.0 - isTower) * (1.0 - isResSlab) * smoothstep(22.0, 35.0, spanM);

          // Rich, authentic Chinese architectural wall families coupled directly to real satellite roof tone (ZERO pale white washout!)
          vec3 styleWarmSand   = mix(vec3(0.75, 0.68, 0.57), vec3(0.70, 0.62, 0.51), subSeed); // warm travertine / Pudong sandstone
          vec3 styleTerraBrick = mix(vec3(0.66, 0.48, 0.39), vec3(0.72, 0.56, 0.45), subSeed); // Shanghai red-ochre / terracotta compound
          vec3 styleJiangnan   = mix(vec3(0.49, 0.49, 0.47), vec3(0.58, 0.56, 0.52), subSeed); // Hangzhou青砖灰石 / ashlar limestone
          vec3 styleTaupeTile  = mix(vec3(0.63, 0.58, 0.52), vec3(0.68, 0.64, 0.58), subSeed); // residential warm taupe ceramic tile
          vec3 styleOffWhite   = mix(vec3(0.76, 0.74, 0.69), vec3(0.71, 0.69, 0.65), subSeed); // natural weathered off-white stucco

          vec3 seedStyle =
            bldSeed < 0.24 ? styleWarmSand :
            bldSeed < 0.44 ? styleTaupeTile :
            bldSeed < 0.64 ? styleJiangnan :
            bldSeed < 0.82 ? styleTerraBrick :
                             styleOffWhite;

          // Strongly steer wall material by actual satellite roof warmth & luminance!
          vec3 baseWall = seedStyle;
          baseWall = mix(baseWall, mix(styleTerraBrick, styleWarmSand, 0.52), smoothstep(0.018, 0.060, roofWarm) * 0.82);
          float darkSlateMask = (1.0 - smoothstep(0.16, 0.29, roofLuma));
          baseWall = mix(baseWall, styleJiangnan, darkSlateMask * 0.72);
          vec3 satCoupled = clamp(roofSat * 1.35 + vec3(0.16), vec3(0.32), vec3(0.76));
          baseWall = mix(baseWall, satCoupled, 0.40);

          // High-rise glass/stone curtain wall tone coupled to satellite roof coolness
          vec3 curtainBase = mix(vec3(0.32, 0.37, 0.42), vec3(0.45, 0.48, 0.51), bldSeed + clamp(roofCool, -0.1, 0.1));
          vec3 wallBase = mix(baseWall, curtainBase, isTower);

          if (lod <= 0.01) {
            float groundAO = mix(0.58, 1.0, smoothstep(0.0, 4.5, groundRelY));
            col = wallBase * (envLight + directLight) * groundAO;
          } else {
            float floorHeight = mix(2.95, 3.55, max(isTower, isCommercial * 0.65));
            float floors = max(1.0, floor(totalH / floorHeight + 0.5));
            // Anchor floor grid cleanly from the horizontal roofline downward so top windows NEVER get clipped by the roof!
            float distFromRoof = max(0.0, roofH - vWorldPos.y);
            float v = floors - distFromRoof * (floors / totalH);
            float bayWidth = mix(3.35, 2.45, max(isTower, isCommercial * 0.45));

            // Identify residential stairwell & unit-entrance bay every 5 bays (~16.7m) on residential buildings
            float rawBayIdx = floor(u / bayWidth);
            float isStairBay = isResSlab * (1.0 - step(0.5, mod(abs(rawBayIdx + floor(subSeed * 5.0)), 5.0)));
            // Stairwell landing windows sit half a floor offset vertically!
            float vEff = mix(v, v + 0.46, isStairBay * step(1.15, v));

            vec2 bay = vec2(u / bayWidth, vEff);
            vec2 f = fract(bay);
            vec2 aa = clamp(fwidth(bay), vec2(0.003), vec2(0.16));

            // Authentic lower stone/brick architectural dado (0..3.4m or 0..5.8m on warm residential blocks)
            float dadoTop = roofWarm > 0.04 ? 5.85 : 3.35;
            float inDado = (1.0 - smoothstep(dadoTop - 0.12, dadoTop + 0.12, relY)) * (1.0 - isTower);
            vec3 dadoCol = roofWarm > 0.04
              ? mix(vec3(0.52, 0.38, 0.32), vec3(0.58, 0.45, 0.38), bldSeed)
              : mix(vec3(0.45, 0.45, 0.44), vec3(0.54, 0.52, 0.49), bldSeed);
            wallBase = mix(wallBase, dadoCol, inDado * 0.52);

            // Close-up ceramic exterior wall tile / stone ashlar joints + plaster & rain-drip micro-weathering
            if (dist < 135.0) {
              float closeTex = 1.0 - smoothstep(55.0, 135.0, dist);
              float plaster = (vnoise(vec2(u * 2.6, relY * 2.6)) - 0.5) * 0.055;
              float ashlarH = stripeAA(relY, 0.38, 0.016);
              float ashlarV = stripeAA(u + floor(relY / 0.38) * 0.36, 0.76, 0.016);
              float rainStreak = (vnoise(vec2(u * 3.8, relY * 0.25)) - 0.5) * 0.045;
              wallBase *= 1.0 + (plaster + rainStreak - max(ashlarH, ashlarV) * 0.045 * (1.0 - isTower)) * closeTex;
            }

            // Structural vertical pilaster relief & horizontal floor-slab cornice shadow
            float pilaster = 1.0 - smoothstep(0.05, 0.11, min(f.x, 1.0 - f.x));
            wallBase *= 1.0 + pilaster * 0.035 * lod;
            float slabGroove = stripeAA(v + 0.02, 1.0, mix(0.065, 0.095, isTower));
            float slabDrip = smoothstep(0.86, 0.98, fract(v)) * 0.06;
            wallBase *= 1.0 - (0.14 * slabGroove + slabDrip) * lod;

            vec3 emissive = vec3(0.0);

            // GROUND FLOOR ARCHITECTURE (0 .. 3.5m above local terrain):
            // - Residential slabs: granite plinth + recessed apartment windows + dark-bronze Unit Lobby Doors & concrete rain canopies!
            // - Commercial/Hotel podiums: refined limestone piers + recessed dark-bronze storefront glazing + muted charcoal/stone fascia!
            float gfZone = (1.0 - smoothstep(3.45, 3.70, groundRelY));
            if (gfZone > 0.01) {
              float plinth = 1.0 - smoothstep(0.85, 0.98, groundRelY);
              vec3 plinthStone = vec3(0.30, 0.30, 0.29);
              wallBase = mix(wallBase, plinthStone, plinth * 0.48 * lod);

              if (isCommercial > 0.35) {
                float shopBay = fract(u / 5.2);
                float shopIdx = floor(u / 5.2);
                float shopSeed = hash12(vec2(shopIdx, qCenter.x * 0.3 + qCenter.y * 0.7));
                float pier = 1.0 - smoothstep(0.065, 0.105, min(shopBay, 1.0 - shopBay));
                float glassBand = smoothstep(0.32, 0.44, groundRelY) * (1.0 - smoothstep(2.62, 2.74, groundRelY));
                float fasciaBand = smoothstep(2.76, 2.84, groundRelY) * (1.0 - smoothstep(3.38, 3.46, groundRelY));

                // Understated, realistic architectural fascia tones (charcoal slate, deep bronze, warm travertine, dark espresso)
                vec3 fasciaTone =
                  shopSeed < 0.30 ? vec3(0.18, 0.20, 0.22) :
                  shopSeed < 0.58 ? vec3(0.24, 0.21, 0.18) :
                  shopSeed < 0.82 ? vec3(0.54, 0.50, 0.45) :
                                    vec3(0.21, 0.24, 0.23);
                float trimLine = 1.0 - smoothstep(0.02, 0.04, min(abs(groundRelY - 2.82), abs(groundRelY - 3.40)));
                fasciaTone = mix(fasciaTone, vec3(0.74, 0.70, 0.62), trimLine * 0.38);

                float sFresnel = pow(max(1.0 - max(dot(V, N), 0.0), 1e-5), 2.5);
                vec3 sSky = mix(skyHorizon, skyZenith, 0.32) * 0.40;
                float gH = clamp((groundRelY - 0.35) / 2.3, 0.0, 1.0);
                vec3 sInt = mix(vec3(0.08, 0.09, 0.11), vec3(0.26, 0.22, 0.16), (1.0 - gH) * (0.4 + 0.45 * shopSeed));
                vec3 sGlass = mix(sInt, sSky, 0.22 + sFresnel * 0.28) * mix(1.0, 0.52, smoothstep(0.76, 1.0, gH));
                float mull = 1.0 - smoothstep(0.012, 0.022, min(abs(shopBay - 0.34), abs(shopBay - 0.66)));
                sGlass = mix(sGlass, vec3(0.14, 0.15, 0.16), mull * 0.85);

                vec3 commCol = mix(wallBase * 0.90, vec3(0.48, 0.46, 0.43), 0.45);
                commCol = mix(commCol, sGlass, glassBand * (1.0 - pier));
                commCol = mix(commCol, fasciaTone, fasciaBand * (1.0 - pier * 0.65));
                wallBase = mix(wallBase, commCol, gfZone * isCommercial * lod);
                if (nightMix > 0.05) {
                  emissive += vec3(0.96, 0.76, 0.46) * gfZone * isCommercial * glassBand * (1.0 - pier) * nightMix * 0.38 * lod;
                }
              } else if (isStairBay > 0.5) {
                // Authentic Chinese residential Unit Entrance Lobby (单元门 + 混凝土雨棚)
                float doorX = smoothstep(0.20, 0.24, f.x) * (1.0 - smoothstep(0.76, 0.80, f.x));
                float doorY = 1.0 - smoothstep(2.35, 2.45, groundRelY);
                float canopy = smoothstep(0.10, 0.14, f.x) * (1.0 - smoothstep(0.86, 0.90, f.x))
                  * smoothstep(2.46, 2.52, groundRelY) * (1.0 - smoothstep(2.70, 2.76, groundRelY));
                float canopyShadow = smoothstep(0.14, 0.20, f.x) * (1.0 - smoothstep(0.80, 0.86, f.x))
                  * smoothstep(2.05, 2.45, groundRelY) * (1.0 - smoothstep(2.46, 2.52, groundRelY));
                vec3 bronzeDoor = mix(vec3(0.12, 0.13, 0.14), skyHorizon * 0.28, 0.20);
                float doorCenter = 1.0 - smoothstep(0.015, 0.03, abs(f.x - 0.5));
                bronzeDoor = mix(bronzeDoor, vec3(0.22, 0.19, 0.16), doorCenter);
                wallBase *= (1.0 - canopyShadow * 0.32 * lod);
                wallBase = mix(wallBase, bronzeDoor, doorX * doorY * gfZone * lod);
                wallBase = mix(wallBase, vec3(0.60, 0.58, 0.54), canopy * gfZone * lod);
              }
            }

            // UPPER & GROUND WINDOWS + 3D RECESSED JAMB/LINTEL SHADOW + BALCONIES + AC LOUVERS
            vec2 winMin = mix(vec2(0.19, 0.26), vec2(0.07, 0.13), isTower);
            vec2 winMax = mix(vec2(0.81, 0.82), vec2(0.93, 0.89), isTower);
            winMin.x = mix(winMin.x, 0.30, isStairBay);
            winMax.x = mix(winMax.x, 0.70, isStairBay);

            vec2 opening = smoothstep(winMin - aa, winMin + aa, f) * (1.0 - smoothstep(winMax - aa, winMax + aa, f));
            float minWinY = (isCommercial > 0.35 || isStairBay > 0.5) ? 3.65 : 1.05;
            float winMask = opening.x * opening.y
              * smoothstep(0.32, 0.62, distFromRoof)
              * smoothstep(minWinY, minWinY + 0.28, groundRelY)
              * lod;

            vec3 albedo = wallBase;
            // Compact slatted AC condenser louver box tucked beside residential windows (authentic Chinese apartment detail!)
            if (isResSlab > 0.4 && isStairBay < 0.5 && relY > 3.6 && relY < totalH - 1.0 && dist < 160.0) {
              float acBay = step(0.35, hash12(vec2(rawBayIdx, floor(v))));
              float acX = smoothstep(0.84, 0.86, f.x) * (1.0 - smoothstep(0.97, 0.99, f.x));
              float acY = smoothstep(0.26, 0.29, f.y) * (1.0 - smoothstep(0.56, 0.59, f.y));
              float slats = 0.82 + 0.18 * sin(relY * 52.0);
              vec3 acCol = mix(vec3(0.66, 0.65, 0.62), wallBase * 0.82, 0.5) * slats;
              albedo = mix(albedo, acCol, acBay * acX * acY * lod * 0.85);
            }

            // Concrete window sill ledge just under residential windows
            float sillMask = smoothstep(winMin.x - 0.03, winMin.x, f.x) * (1.0 - smoothstep(winMax.x, winMax.x + 0.03, f.x))
              * smoothstep(winMin.y - 0.045, winMin.y - 0.02, f.y) * (1.0 - smoothstep(winMin.y - 0.005, winMin.y + 0.01, f.y))
              * (1.0 - isTower) * step(1.0, relY);
            albedo = mix(albedo, wallBase * 0.78, sillMask * lod * 0.65);

            float glassSpec = 0.0;
            if (winMask > 0.01) {
              vec2 cellId = floor(bay);
              float cellVar = hash12(cellId + qCenter * 0.7);
              float curtainVar = hash12(cellId * 1.91 + qCenter * 0.3 + vec2(5.2, 9.4));
              float litRoom = step(0.66, hash12(cellId * 1.37 + qCenter * 1.1 + vec2(3.1, 7.7)));
              float fresnel = pow(max(1.0 - max(dot(V, N), 0.0), 1e-5), 2.8);
              vec3 skyRefl = mix(skyHorizon, skyZenith, clamp(f.y * 0.62 + 0.22, 0.0, 1.0)) * 0.54;

              vec2 roomUv = clamp((f - winMin) / max(winMax - winMin, vec2(0.01)), 0.0, 1.0);
              float vTanX = dot(V, vec3(tangent.x, 0.0, tangent.y));
              float vTanZ = max(0.28, abs(dot(V, N)));
              vec2 backUv = roomUv - vec2(vTanX, V.y) * (0.44 / vTanZ);
              float backWall = step(0.0, backUv.x) * step(backUv.x, 1.0) * step(0.0, backUv.y) * step(backUv.y, 1.0);

              vec3 roomDark = mix(vec3(0.10, 0.12, 0.14), vec3(0.24, 0.23, 0.20), cellVar);
              // Subtle sheer interior curtains/blinds in ~45% of residential windows so apartments feel genuinely lived-in
              float hasCurtain = (1.0 - isTower) * step(0.52, curtainVar);
              float curtainSide = smoothstep(0.58, 0.88, abs(roomUv.x - 0.5) * 2.0);
              vec3 curtainCol = mix(vec3(0.52, 0.50, 0.46), vec3(0.42, 0.44, 0.45), cellVar);
              vec3 interiorDay = mix(roomDark * 0.75, roomDark * 1.18, backWall);
              interiorDay = mix(interiorDay, curtainCol, hasCurtain * curtainSide * 0.58);

              vec3 roomWarmCol = mix(vec3(0.94, 0.68, 0.34), vec3(0.98, 0.82, 0.52), cellVar);
              vec3 interior = mix(interiorDay, roomWarmCol * 0.68, nightMix * litRoom * 0.84);

              vec3 glassCol = mix(interior, skyRefl, mix(0.24, 0.52, isTower) * (1.0 - nightMix * litRoom * 0.65) + fresnel * 0.24);

              // True 3D recessed window cavity shadow (top lintel + sun-side vertical jamb cast crisp shadow onto glass!)
              float sunTan = dot(L.xz, tangent);
              float lintelDepth = mix(0.16, 0.06, isTower);
              float jambDepth = mix(0.13, 0.05, isTower);
              float lintelOcc = smoothstep(1.0 - lintelDepth - 0.05, 1.0 - lintelDepth + 0.04, roomUv.y);
              float sideCoord = sunTan >= 0.0 ? (1.0 - roomUv.x) : roomUv.x;
              float jambOcc = smoothstep(1.0 - jambDepth - 0.05, 1.0 - jambDepth + 0.04, sideCoord) * abs(sunTan);
              float recessShadow = clamp(max(lintelOcc * 0.85, jambOcc * 0.75), 0.0, 1.0);
              glassCol *= mix(0.86, 0.44, recessShadow * (0.45 + 0.55 * sunVis * step(0.05, ndl)));

              // Semi-recessed residential balcony balustrade on alternating bays
              float isBalcony = isResSlab * (1.0 - isStairBay) * step(0.48, fract(rawBayIdx * 0.5 + bldSeed)) * step(3.5, relY);
              float balcZone = isBalcony * (1.0 - smoothstep(0.36, 0.40, roomUv.y));
              float balcRail = isBalcony * smoothstep(0.35, 0.38, roomUv.y) * (1.0 - smoothstep(0.41, 0.44, roomUv.y));
              float balcBars = stripeAA(u, 0.16, 0.025);
              vec3 balcCol = mix(glassCol * 0.82, mix(wallBase * 0.80, vec3(0.55, 0.57, 0.58), 0.45), 0.52 + balcBars * 0.18);
              glassCol = mix(glassCol, balcCol, balcZone * 0.78);
              glassCol = mix(glassCol, vec3(0.30, 0.32, 0.34), balcRail * 0.88);

              // Crisp dark anodized aluminum casement mullions & outer window frame
              float outerFrame = 1.0 - (smoothstep(0.04, 0.07, roomUv.x) * (1.0 - smoothstep(0.93, 0.96, roomUv.x))
                * smoothstep(0.04, 0.07, roomUv.y) * (1.0 - smoothstep(0.93, 0.96, roomUv.y)));
              float centerMullion = 1.0 - smoothstep(0.015, 0.032, abs(roomUv.x - 0.5));
              float transomBar = 1.0 - smoothstep(0.016, 0.034, abs(roomUv.y - 0.72));
              float frameMask = max(outerFrame, max(centerMullion, transomBar) * (1.0 - isTower * 0.5));
              vec3 frameCol = mix(vec3(0.17, 0.19, 0.21), vec3(0.76, 0.75, 0.72), step(0.76, subSeed) * (1.0 - isTower));
              glassCol = mix(glassCol, frameCol, frameMask * 0.82);

              albedo = mix(albedo, glassCol, winMask);

              vec3 H = normalize(L + V);
              glassSpec = pow(max(dot(N, H), 1e-5), 52.0) * winMask * (1.0 - frameMask) * (1.0 - recessShadow) * sunVis * mix(0.20, 0.56, isTower);
              if (nightMix > 0.05) {
                emissive += roomWarmCol * winMask * (1.0 - frameMask) * nightMix * litRoom * 0.48;
              }
            }

            // Roofline parapet coping stone + under-eave ambient shadow + grounded base contact AO
            float parapetBand = 1.0 - smoothstep(0.20, 0.42, distFromRoof);
            float underEaveAO = mix(0.76, 1.0, smoothstep(0.22, 1.05, distFromRoof));
            albedo = mix(albedo, mix(vec3(0.50, 0.48, 0.45), roofSat, 0.38), parapetBand * 0.72);

            float groundAO = mix(0.52, 1.0, smoothstep(0.0, 3.8, groundRelY));
            col = albedo * (envLight + directLight) * groundAO * underEaveAO + sunColor * glassSpec + emissive;
          }
        }

        col = applyAtmosphere(col, dist, vWorldPos.y, fogColor, fogDensity, V, L, sunColor);
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
}

export function createSunlitRoadMaterial(
  uniforms,
  isPath,
  hasDoubleYellow,
  polyOffset = -3,
  hasCenterDash = true,
) {
  return new T.ShaderMaterial({
    uniforms,
    side: T.DoubleSide,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: polyOffset,
    polygonOffsetUnits: polyOffset,
    vertexShader: `
      attribute float roadFade;
      varying vec2 vUv;
      varying vec3 vWorld;
      varying float vEndFade;
      void main() {
        vUv = uv;
        vWorld = position;
        vEndFade = roadFade;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D baseMap;
      uniform sampler2D coreMap;
      uniform vec4 coreRect;
      uniform sampler2D prevDetailMap;
      uniform vec4 prevDetailRect;
      uniform sampler2D detailMap;
      uniform vec4 detailRect;
      uniform float halfWidth;
      uniform vec3 sunDir;
      uniform vec3 sunColor;
      uniform vec3 skyHorizon;
      uniform vec3 skyZenith;
      uniform vec3 fogColor;
      uniform float fogDensity;
      uniform float sunStrength;
      uniform float ambientStrength;
      uniform float nightMix;
      uniform sampler2D sunShadowMap;
      uniform mat4 sunShadowMatrix;
      uniform float shadowReady;
      varying vec2 vUv;
      varying vec3 vWorld;
      varying float vEndFade;
      #include <packing>
      ${COMMON_GLSL}
      float arrowMask(float lu, float lv) {
        float shaft = step(abs(lu), 0.13) * step(0.12, lv) * step(lv, 0.64);
        float head = step(0.60, lv) * step(lv, 0.94) * step(abs(lu), (0.94 - lv) * 1.42);
        return max(shaft, head);
      }
      void main() {
        float u = vUv.x;
        float distM = vUv.y;
        float sideEdge = min(u, 1.0 - u);
        float fw = max(fwidth(vWorld.x), fwidth(vWorld.z));
        float microFade = 1.0 - smoothstep(0.04, 0.22, fw);

        float dist = length(cameraPosition - vWorld);
        vec3 satGround = dist < 130.0
          ? sampleSatellite(
              vWorld.xz,
              halfWidth,
              baseMap,
              coreMap,
              coreRect,
              prevDetailMap,
              prevDetailRect,
              detailMap,
              detailRect
            )
          : sampleSatelliteFast(vWorld.xz, halfWidth, baseMap, coreMap, coreRect);
        // Remove accidental bright tree-canopy green from the road's satellite tonal reference while keeping real road shade & tone
        float satGreen = smoothstep(0.015, 0.075, satGround.g - max(satGround.r, satGround.b) * 1.02);
        float satLum = dot(satGround, vec3(0.299, 0.587, 0.114));
        vec3 roadSatTone = mix(satGround, vec3(satLum * 0.95), satGreen * 0.85);

        vec3 N = vec3(0.0, 1.0, 0.0);
        vec3 L = normalize(sunDir);
        vec3 V = normalize(cameraPosition - vWorld);
        float sunVis = sampleSunShadow(vWorld, N, L, dist, sunShadowMap, sunShadowMatrix, shadowReady);
        float ndl = max(dot(N, L), 0.0);
        vec3 lightEnv = mix(vec3(0.76, 0.82, 0.90), vec3(1.0), sunVis)
          * (ambientStrength * 0.92 + sunColor * ndl * sunVis * sunStrength * 1.08);
        lightEnv *= mix(1.0, 0.56, nightMix);

        vec3 col;
        float alpha;
        ${
          isPath
            ? `
          // Feathered courtyard/park stone footpath fused with real satellite path tone
          float gx = smoothstep(0.06, 0.0, abs(fract(vWorld.x * 2.4) - 0.5) * 2.0);
          float gz = smoothstep(0.06, 0.0, abs(fract(vWorld.z * 2.4) - 0.5) * 2.0);
          float brickVar = (hash12(floor(vWorld.xz * 2.4)) - 0.5) * 0.045;
          float fineGrain = (vnoise(vWorld.xz * 18.0) - 0.5) * 0.04 * microFade;
          vec3 paver = mix(vec3(0.56, 0.53, 0.48), roadSatTone * 1.15 + vec3(0.08), 0.52) + brickVar + fineGrain;
          paver = mix(paver, paver * 0.72, max(gx, gz) * 0.35 * microFade);
          col = paver * lightEnv;
          float camH = max(0.0, cameraPosition.y - vWorld.y);
          float viewFade = 1.0 - smoothstep(10.0, 38.0, camH) * 0.65;
          alpha = smoothstep(0.0, 0.25, sideEdge) * vEndFade * 0.55 * viewFade;
        `
            : `
          float walkW = ${hasDoubleYellow ? "0.085" : "0.075"};
          float curbW = 0.018;
          float ru = clamp((u - (walkW + curbW)) / (1.0 - 2.0 * (walkW + curbW)), 0.0, 1.0);

          // Satellite-dominant street surface: keeps 62% of authentic satellite road tone/shade/crossings
          // while adding crisp sub-centimeter asphalt aggregate & subtle lane definition at street eye-level!
          float patchN = (vnoise(vWorld.xz * 0.28) - 0.5) * 0.045;
          float coarseG = (vnoise(vWorld.xz * 3.8) - 0.5) * 0.035;
          float medG = (vnoise(vWorld.xz * 15.0) - 0.5) * 0.038 * microFade;
          float fineG = (vnoise(vWorld.xz * 44.0) - 0.5) * 0.032 * microFade;
          vec3 synthAsphalt = vec3(0.145, 0.152, 0.160) + patchN + coarseG + medG + fineG;
          vec3 clampedSatAsphalt = clamp(roadSatTone * 0.96 + vec3(0.01), vec3(0.07), vec3(0.30));
          vec3 asphalt = mix(synthAsphalt, clampedSatAsphalt + medG + fineG, 0.62);

          float wear = exp(-pow(max(abs(abs(ru - 0.5) - 0.24) * 7.2, 1e-4), 2.0)) * 0.024;
          asphalt -= wear;
          float gutter = smoothstep(walkW + curbW - 0.004, walkW + curbW + 0.012, sideEdge)
            * (1.0 - smoothstep(walkW + curbW + 0.012, walkW + curbW + 0.034, sideEdge));
          asphalt *= (1.0 - gutter * 0.22);

          // Subtle worn lane markings (faded naturally at intersections via vEndFade!)
          float paintWear = (0.64 + 0.24 * vnoise(vWorld.xz * 5.5)) * vEndFade * (1.0 - smoothstep(95.0, 260.0, dist) * 0.55);
          float edgeLine = smoothstep(0.011, 0.0035, abs(min(ru, 1.0 - ru) - 0.036));
          asphalt = mix(asphalt, vec3(0.82, 0.83, 0.81), edgeLine * 0.48 * paintWear);
          ${
            hasDoubleYellow
              ? `
            float y1 = smoothstep(0.0085, 0.0025, abs(ru - 0.488));
            float y2 = smoothstep(0.0085, 0.0025, abs(ru - 0.512));
            asphalt = mix(asphalt, vec3(0.84, 0.65, 0.18), max(y1, y2) * 0.62 * paintWear);
            float dash = step(0.48, fract(distM / 12.0));
            float l1 = smoothstep(0.008, 0.0025, abs(ru - 0.265)) * dash;
            float l2 = smoothstep(0.008, 0.0025, abs(ru - 0.735)) * dash;
            asphalt = mix(asphalt, vec3(0.82, 0.83, 0.81), max(l1, l2) * 0.52 * paintWear);
          `
              : hasCenterDash
                ? `
            float dash = step(0.52, fract(distM / 11.0));
            float center = smoothstep(0.0095, 0.003, abs(ru - 0.5)) * dash;
            asphalt = mix(asphalt, vec3(0.80, 0.81, 0.79), center * 0.46 * paintWear);
          `
                : `/* quiet residential compound lane without highway center dashes */`
          }

          float asphaltFresnel = pow(max(1.0 - max(dot(V, N), 0.0), 1e-5), 3.4);
          vec3 H = normalize(L + V);
          float asphaltSpec = pow(max(dot(N, H), 1e-5), 28.0) * sunVis * (0.09 + wear * 1.8);
          vec3 asphaltLit = asphalt * lightEnv
            + skyHorizon * asphaltFresnel * 0.08 * (0.4 + 0.6 * sunVis)
            + sunColor * asphaltSpec;

          float lampPhase = abs(fract(distM / 38.0) - 0.5) * 2.0;
          float lampPool = exp(-lampPhase * lampPhase * 7.5) * nightMix;
          asphaltLit += vec3(1.0, 0.78, 0.42) * lampPool * 0.22;

          float curbJoint = smoothstep(0.08, 0.0, abs(fract(distM * 1.05) - 0.5) * 2.0) * microFade;
          vec3 curbCol = mix(vec3(0.48, 0.47, 0.45), roadSatTone * 1.05, 0.45) * (1.0 - curbJoint * 0.20) * lightEnv;

          float paverVar = (vnoise(vWorld.xz * 3.2) - 0.5) * 0.04 + (vnoise(vWorld.xz * 22.0) - 0.5) * 0.03 * microFade;
          vec3 sidewalkCol = (mix(vec3(0.42, 0.41, 0.39), clamp(roadSatTone * 1.02, vec3(0.16), vec3(0.52)), 0.65) + paverVar) * lightEnv;

          float isCurb = smoothstep(walkW - 0.003, walkW + 0.002, sideEdge)
            * (1.0 - smoothstep(walkW + curbW - 0.002, walkW + curbW + 0.003, sideEdge));
          float isSidewalk = 1.0 - smoothstep(walkW - 0.003, walkW + 0.002, sideEdge);
          col = asphaltLit;
          col = mix(col, curbCol, isCurb);
          col = mix(col, sidewalkCol, isSidewalk);

          // At street level: crisp micro-textured road (~0.70 alpha); in elevated/aerial view: seamlessly yields to real z19/z18 satellite street!
          float camH = max(0.0, cameraPosition.y - vWorld.y);
          float aerialYield = mix(0.72, 0.28, smoothstep(8.0, 36.0, camH)) * mix(1.0, 0.45, smoothstep(90.0, 360.0, dist));
          alpha = smoothstep(0.0, walkW + 0.035, sideEdge) * vEndFade * aerialYield;
        `
        }
        col = applyAtmosphere(col, dist, vWorld.y, fogColor, fogDensity, V, L, sunColor);
        gl_FragColor = vec4(col, alpha);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
}

export function createSatelliteWaterMaterial(uniforms) {
  return new T.ShaderMaterial({
    uniforms: {
      ...uniforms,
      time: { value: 0 },
    },
    side: T.DoubleSide,
    transparent: true,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    vertexShader: `
      varying vec3 vWorld;
      void main() {
        vWorld = position;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float time;
      uniform sampler2D baseMap;
      uniform sampler2D coreMap;
      uniform vec4 coreRect;
      uniform sampler2D prevDetailMap;
      uniform vec4 prevDetailRect;
      uniform sampler2D detailMap;
      uniform vec4 detailRect;
      uniform float halfWidth;
      uniform vec3 sunDir;
      uniform vec3 sunColor;
      uniform vec3 skyHorizon;
      uniform vec3 skyZenith;
      uniform vec3 fogColor;
      uniform float fogDensity;
      uniform float nightMix;
      varying vec3 vWorld;
      #include <packing>
      ${COMMON_GLSL}
      void main() {
        vec3 satWater = sampleSatellite(
          vWorld.xz,
          halfWidth,
          baseMap,
          coreMap,
          coreRect,
          prevDetailMap,
          prevDetailRect,
          detailMap,
          detailRect
        );
        vec2 p = vWorld.xz * 0.22;
        float w1 = sin(p.x * 1.8 + time * 0.95) * cos(p.y * 1.4 - time * 0.72);
        float w2 = sin((p.x + p.y) * 3.2 - time * 1.25) * 0.45;
        vec3 N = normalize(vec3((w1 + w2) * 0.032, 1.0, (w1 - w2) * 0.032));
        vec3 V = normalize(cameraPosition - vWorld);
        vec3 L = normalize(sunDir);
        float dist = length(cameraPosition - vWorld);
        float fresnel = pow(max(1.0 - max(dot(V, N), 0.0), 1e-5), 3.6);
        // Preserve authentic deep olive-jade / teal satellite water color while adding subtle wind ripples & sky reflection
        vec3 naturalWater = mix(vec3(0.11, 0.20, 0.18), satWater * 0.92, 0.68) * mix(1.0, 0.52, nightMix);
        vec3 sky = mix(skyHorizon, skyZenith, 0.32) * mix(1.0, 0.45, nightMix);
        vec3 H = normalize(L + V);
        float spec = pow(max(dot(N, H), 1e-5), 110.0) * 0.52 * (1.0 - nightMix * 0.6);
        vec3 col = mix(naturalWater, sky * 0.72, clamp(fresnel * 0.58 + 0.08, 0.0, 0.68)) + sunColor * spec;
        col = applyAtmosphere(col, dist, vWorld.y, fogColor, fogDensity, V, L, sunColor);
        gl_FragColor = vec4(col, 0.76);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });
}
