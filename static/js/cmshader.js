// Port de los materiales del renderizador "Dark" de Content Manager (Custom Showroom).
// Adaptado de Content Manager / AcTools (https://github.com/gro-ove/actools), licencia Ms-PL.
// La iluminación se calcula igual que en DarkMaterial.*.fx: sin conversión a lineal,
// texturas tal cual y salida HDR que después pasa por el mapeo de tonos de CM.
import * as THREE from 'three';

export const VERTEX = /* glsl */`
attribute vec3 kTangent;
varying vec3 vPosW;
varying vec3 vNormalW;
varying vec3 vTangentW;
varying vec2 vUv;
#ifdef NM_OBJECT_SPACE
varying vec3 vNm0;
varying vec3 vNm1;
varying vec3 vNm2;
#endif
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vPosW = wp.xyz;
  mat3 nm = transpose(inverse(mat3(modelMatrix)));
  vNormalW = nm * normal;
  vTangentW = nm * kTangent;
  vUv = uv;
#ifdef NM_OBJECT_SPACE
  vNm0 = nm[0]; vNm1 = nm[1]; vNm2 = nm[2];
#endif
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

// Disco de Poisson para el filtrado de sombras
const POISSON = `
const vec2 POISSON[16] = vec2[16](
  vec2(-0.94201624, -0.39906216), vec2(0.94558609, -0.76890725), vec2(-0.09418410, -0.92938870), vec2(0.34495938, 0.29387760),
  vec2(-0.91588581, 0.45771432), vec2(-0.81544232, -0.87912464), vec2(-0.38277543, 0.27676845), vec2(0.97484398, 0.75648379),
  vec2(0.44323325, -0.97511554), vec2(0.53742981, -0.47373420), vec2(-0.26496911, -0.41893023), vec2(0.79197514, 0.19090188),
  vec2(-0.24188840, 0.99706507), vec2(-0.81409955, 0.91437590), vec2(0.19984126, 0.78641367), vec2(0.14383161, -0.14100790));
`;

// Funciones comunes: sombras del sol, sombras de luces puntuales, ambiente (SH) y reflejos.
export const COMMON = /* glsl */`
#include <packing>
${POISSON}
const vec3 CM_LUM = vec3(0.299, 0.587, 0.114);

uniform vec3 uAmbientDown;
uniform vec3 uAmbientRange;
uniform float uCubemapAmbient;
uniform vec3 uLightProbe[9];
uniform samplerCube uReflCube;
uniform float uReflPower;
uniform float uReflOffset;
uniform float uReflLodShift;  // log2(tamaño en CM / tamaño aquí): mismo desenfoque con un cubo menor
uniform vec3 uBackground;

uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunActive;
uniform sampler2D uSunFine;
uniform mat4 uSunFineMatrix;
uniform vec4 uSunFineInfo;   // x: texel uv, y: tamaño del mapa (m), z: profundidad (m), w: activo
uniform sampler2D uSunCoarse;
uniform mat4 uSunCoarseMatrix;
uniform vec4 uSunCoarseInfo;

float cmLuminance(vec3 c) { return clamp(dot(c, CM_LUM), 0.0, 1.0); }

float ign(vec2 p) { return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))); }

bool inShadowMap(vec3 p) {
  return p.x >= 0.03 && p.x <= 0.97 && p.y >= 0.03 && p.y <= 0.97 && p.z > 0.0 && p.z < 1.0;
}

float sunMapPcss(sampler2D map, vec4 info, vec3 p) {
  float zR = p.z - 0.015 / info.z;
  float a = ign(gl_FragCoord.xy) * 6.2831853;
  mat2 rot = mat2(cos(a), sin(a), -sin(a), cos(a));
  // Búsqueda de oclusores (PCSS de CM: radio de búsqueda ~3.8 % del mapa)
  float search = 0.19 / info.y;
  float sum = 0.0, count = 0.0;
  for (int i = 0; i < 16; i++) {
    float d = textureLod(map, p.xy + rot * POISSON[i] * search, 0.0).r;
    if (d < zR) { sum += d; count += 1.0; }
  }
  if (count < 1.0) return 1.0;
  float dist = (zR - sum / count) * info.z;
  float radius = (min(dist * 0.0063, 0.05) / info.y) + info.x * 1.5;
  float lit = 0.0;
  for (int i = 0; i < 16; i++) {
    lit += step(zR, textureLod(map, p.xy + rot * POISSON[i] * radius, 0.0).r);
  }
  return lit / 16.0;
}

float sunMapPcf(sampler2D map, vec4 info, vec3 p) {
  float zR = p.z - 0.05 / info.z;
  float a = ign(gl_FragCoord.xy) * 6.2831853;
  mat2 rot = mat2(cos(a), sin(a), -sin(a), cos(a));
  float lit = 0.0;
  for (int i = 0; i < 8; i++) {
    lit += step(zR, textureLod(map, p.xy + rot * POISSON[i * 2] * info.x * 1.5, 0.0).r);
  }
  return lit / 8.0;
}

// Como las cascadas de CM: el mapa fino cubre el auto, el grueso el resto del showroom.
// Fuera de los mapas se considera iluminado.
float sunShadow(vec3 pos) {
  if (uSunActive < 0.5) return 0.0;
  if (uSunFineInfo.w > 0.5) {
    vec4 c = uSunFineMatrix * vec4(pos, 1.0);
    vec3 p = c.xyz / c.w;
    if (inShadowMap(p)) return sunMapPcss(uSunFine, uSunFineInfo, p);
  }
  if (uSunCoarseInfo.w > 0.5) {
    vec4 c = uSunCoarseMatrix * vec4(pos, 1.0);
    vec3 p = c.xyz / c.w;
    if (inShadowMap(p)) return sunMapPcf(uSunCoarse, uSunCoarseInfo, p);
  }
  return 1.0;
}

float pointShadow(samplerCube map, vec3 lightPos, float far, float size, float smoothMode, vec3 pos, vec3 n) {
  vec3 v = pos - lightPos;
  float d = length(v);
  if (d >= far) return 1.0;
  vec3 dir = v / max(d, 1e-5);
  float ndl = clamp(dot(n, -dir), 0.0, 1.0);
  float ref = (d - (0.01 + 0.03 * (1.0 - ndl))) / far;
  if (smoothMode < 0.5) return step(ref, unpackRGBAToDepth(textureLod(map, dir, 0.0)));
  vec3 up = abs(dir.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
  vec3 t = normalize(cross(dir, up));
  vec3 b = cross(dir, t);
  float k = 3.0 / size;
  float a = ign(gl_FragCoord.xy) * 6.2831853;
  mat2 rot = mat2(cos(a), sin(a), -sin(a), cos(a));
  float lit = 0.0;
  for (int i = 0; i < 5; i++) {
    vec2 o = rot * POISSON[i * 3] * k;
    lit += step(ref, unpackRGBAToDepth(textureLod(map, normalize(dir + t * o.x + b * o.y), 0.0)));
  }
  return smoothstep(0.0, 5.0, lit);
}

vec3 sh9(vec3 n) {
  n = vec3(-n.x, -n.y, n.z);
  const float A1 = 2.0 / 3.0;
  const float A2 = 0.25;
  vec3 r = uLightProbe[0] * 0.282095;
  r += uLightProbe[1] * 0.488603 * n.y * A1;
  r += uLightProbe[2] * 0.488603 * n.z * A1;
  r += uLightProbe[3] * 0.488603 * n.x * A1;
  r += uLightProbe[4] * 1.092548 * n.x * n.y * A2;
  r += uLightProbe[5] * 1.092548 * n.y * n.z * A2;
  r += uLightProbe[6] * 0.315392 * (3.0 * n.z * n.z - 1.0) * A2;
  r += uLightProbe[7] * 1.092548 * n.x * n.z * A2;
  r += uLightProbe[8] * 0.546274 * (n.x * n.x - n.y * n.y) * A2;
  return r;
}

vec3 ambientAt(vec3 n) {
#ifdef IS_SHOWROOM
  return uAmbientDown + clamp(n.y * 0.5 + 0.5, 0.0, 1.0) * uAmbientRange;
#else
  vec3 gradient = uCubemapAmbient < 0.0 ? vec3(1.0) : uAmbientDown + clamp(n.y * 0.5 + 0.5, 0.0, 1.0) * uAmbientRange;
  if (uCubemapAmbient != 0.0) {
    float v = abs(uCubemapAmbient);
    vec3 refl = sh9(n);
    return max(refl, 0.0) / (max(dot(refl, CM_LUM), 0.0) + 0.1) * v + gradient * (1.0 - v);
  }
  return gradient;
#endif
}
`;

export const FRAGMENT_TEMPLATE = /* glsl */`
varying vec3 vPosW;
varying vec3 vNormalW;
varying vec3 vTangentW;
varying vec2 vUv;
#ifdef NM_OBJECT_SPACE
varying vec3 vNm0;
varying vec3 vNm1;
varying vec3 vNm2;
#endif

__COMMON__

uniform sampler2D uAoMap;
uniform float uUseAo;
uniform vec2 uScreenSize;

#if NUM_POINT > 0
uniform vec3 uPointPos[NUM_POINT];
uniform vec3 uPointColor[NUM_POINT];
uniform vec4 uPointInfo[NUM_POINT];   // x: alcance, y: especular, z: tamaño del mapa de sombra, w: suave
#endif
__POINT_SAMPLERS__

uniform float ksAmbient;
uniform float ksDiffuse;
uniform float ksSpecular;
uniform float ksSpecularEXP;
uniform vec3 ksEmissive;
uniform float fresnelC;
uniform float fresnelEXP;
uniform float fresnelMaxLevel;
uniform float detailUVMultiplier;
uniform float detailNormalBlend;
uniform float sunSpecular;
uniform float sunSpecularEXP;
uniform float matAlpha;
uniform float diffuseMult;
uniform float normalMult;

uniform sampler2D txDiffuse;
uniform sampler2D txNormal;
uniform sampler2D txMaps;
uniform sampler2D txDetail;
uniform sampler2D txNormalDetail;

vec3 toEye;

float getAo() {
  return uUseAo > 0.5 ? textureLod(uAoMap, gl_FragCoord.xy / uScreenSize, 0.0).r : 1.0;
}

vec3 nmToWorld(vec3 s, vec3 N) {
  vec3 n = vec3(2.0 * s.x - 1.0, 1.0 - 2.0 * s.y, 2.0 * s.z - 1.0);
#ifdef NM_OBJECT_SPACE
  n = vec3(n.x, n.z, n.y);
  return mat3(vNm0, vNm1, vNm2) * n;
#else
  vec3 Nn = normalize(N);
  vec3 t = vTangentW - dot(vTangentW, Nn) * Nn;
  float tl = length(t);
  vec3 T = tl > 1e-6 ? t / tl : normalize(cross(Nn, abs(Nn.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
  vec3 B = normalize(cross(Nn, T));
  return n.x * T + n.y * B + n.z * Nn;
#endif
}

float specTerm(float nDotH, float expMul) {
  float s = pow(nDotH, max(ksSpecularEXP * expMul, 0.1)) * ksSpecular;
#ifdef SUN_SPECULAR
  s += pow(nDotH, max(sunSpecularEXP * expMul, 0.1)) * sunSpecular;
#endif
  return s;
}

float nDotH(vec3 n, vec3 l) {
  return clamp(dot(normalize(toEye + l), n), 0.0, 1.0);
}

float attenuation(float range, float d) {
  return 1.0 - smoothstep(range * 0.5, range, d);
}

void accumulateLights(vec3 n, vec3 pos, float expMul, bool withSpecular, inout vec3 diffuse, inout vec3 specular) {
  float s = sunShadow(pos) * clamp(dot(n, uSunDir), 0.0, 1.0);
  diffuse += uSunColor * s;
  if (withSpecular && s > 0.0) specular += specTerm(nDotH(n, uSunDir), expMul) * uSunColor * s;
__POINT_LOOP__
}

vec3 calcLight(vec3 color, vec3 n, vec3 pos, float specMult, float expMul) {
  vec3 ambient = ambientAt(n) * getAo();
  vec3 diffuse = vec3(0.0), specular = vec3(0.0);
  accumulateLights(n, pos, expMul, true, diffuse, specular);
  return color * (ksAmbient * ambient + ksDiffuse * diffuse + ksEmissive) + specular * specMult;
}

vec4 calcReflection(vec3 n, float specExp) {
  vec3 r = reflect(-toEye, n);
  float lod = max(clamp(1.0 - specExp / 255.0 + uReflOffset, 0.0, 1.0) * 8.0 - uReflLodShift, 0.0);
  vec3 refl = textureLod(uReflCube, r, lod).rgb * uReflPower;
  float rid = 1.0 - clamp(dot(toEye, n), 0.0, 1.0);
  float val = min(pow(rid, max(fresnelEXP, 0.0001)) + fresnelC, fresnelMaxLevel);
  return vec4(refl, val);
}

void main() {
  vec3 posW = vPosW;
  toEye = normalize(cameraPosition - posW);
  vec3 nrm = normalize(vNormalW);
  vec4 diffuseValue = texture(txDiffuse, vUv);
  vec3 color;
  float alpha;
  vec3 normal;
  vec3 maps = vec3(1.0);

#if defined(MAT_SKY)
  gl_FragColor = vec4(uBackground, 1.0);
  return;
#endif

#if defined(MAT_NM)
  vec4 nv = texture(txNormal, vUv);
  color = diffuseValue.rgb;
  alpha = nv.a;
  normal = normalize(nmToWorld(nv.xyz, nrm));
#elif defined(MAT_NM_MULT)
  diffuseValue = texture(txDiffuse, vUv * (1.0 + diffuseMult));
  vec4 nv = texture(txNormal, vUv * (1.0 + normalMult));
  color = diffuseValue.rgb;
  alpha = diffuseValue.a;
  normal = normalize(nmToWorld(nv.xyz, nrm));
#elif defined(MAT_AT_NM) || defined(MAT_TYRES)
  vec4 nv = texture(txNormal, vUv);
  color = diffuseValue.rgb;
  alpha = diffuseValue.a;
  normal = normalize(nmToWorld(nv.xyz, nrm));
#elif defined(MAT_MAPS) || defined(MAT_SKINNED_MAPS)
  maps = texture(txMaps, vUv).rgb;
  float mask = diffuseValue.a;
  #ifdef HAS_DETAILS_MAP
    vec4 details = texture(txDetail, vUv * detailUVMultiplier);
    color = diffuseValue.rgb * mix(details.rgb, vec3(1.0), mask);
    float dx = mask, dy = details.a, dy1 = dy - 1.0;
    maps.x *= dx * dx * dy1 * dy1 - dx * dy * dy1 + dy;
  #else
    color = diffuseValue.rgb;
  #endif
  #if defined(MAT_SKINNED_MAPS) || defined(HAS_NORMAL_MAP)
    vec4 nv = texture(txNormal, vUv);
    #if defined(MAT_SKINNED_MAPS)
      alpha = nv.a * mask;
    #elif defined(USE_NORMAL_ALPHA_AS_ALPHA)
      alpha = nv.a;
    #else
      alpha = 1.0;
    #endif
    #ifdef HAS_DETAILS_NORMAL
      nv += (texture(txNormalDetail, vUv * detailUVMultiplier) - 0.5) * detailNormalBlend * (1.0 - mask);
    #endif
    normal = normalize(nmToWorld(nv.xyz, nrm));
  #else
    normal = nrm;
    alpha = 1.0;
  #endif
#else
  color = diffuseValue.rgb;
  alpha = diffuseValue.a;
  #ifdef MAT_ALPHA
    alpha *= matAlpha;
  #endif
  normal = nrm;
#endif

#ifdef ALPHA_TEST
  if (alpha < 0.5) discard;
#endif

  vec3 result;
#if defined(MAT_WINDSCREEN)
  vec3 diffuse = vec3(0.0), specular = vec3(0.0);
  accumulateLights(-toEye, posW, 1.0, false, diffuse, specular);
  vec3 ambient = ambientAt(normal);
  result = color * (ksAmbient * ambient + ksDiffuse * diffuse + ksEmissive);
  alpha = alpha > 0.5 ? alpha : alpha * clamp(cmLuminance(diffuse) * 0.76, 0.0, 1.0);
#elif defined(MAT_MAPS) || defined(MAT_SKINNED_MAPS)
  #ifdef IS_CARPAINT
    vec4 refl = calcReflection(normal, (ksSpecularEXP + 400.0) * maps.y);
  #else
    vec4 refl = calcReflection(normal, ksSpecularEXP * maps.y);
  #endif
  vec3 lighted = calcLight(color, normal, posW, maps.x, maps.y);
  #ifndef IS_ADDITIVE
    lighted *= 1.0 - refl.a;
    alpha = alpha + refl.a * (1.0 - alpha);
  #endif
  result = lighted + refl.rgb * refl.a * maps.z;
#elif defined(MAT_TYRES)
  vec4 refl = calcReflection(normal, ksSpecularEXP);
  vec3 lighted = calcLight(color, normal, posW, alpha, 1.0);
  #ifndef IS_ADDITIVE
    lighted *= 1.0 - refl.a;
  #endif
  result = lighted + refl.rgb * refl.a;
  alpha = 1.0;
#elif defined(MAT_REFLECTIVE) || defined(MAT_NM) || defined(MAT_NM_MULT)
  vec4 refl = calcReflection(normal, ksSpecularEXP);
  vec3 lighted = calcLight(color, normal, posW, 1.0, 1.0);
  #ifndef IS_ADDITIVE
    lighted *= 1.0 - refl.a;
    alpha = alpha + refl.a * (1.0 - alpha);
  #endif
  result = lighted + refl.rgb * refl.a;
#else
  result = calcLight(color, normal, posW, 1.0, 1.0);
#endif

#ifdef ALPHA_OUTPUT
  gl_FragColor = vec4(result, alpha);
#else
  gl_FragColor = vec4(result, 1.0);
#endif
}
`;

const POINT_BLOCK = `
  {
    vec3 ld = uPointPos[I] - pos;
    float dist = length(ld);
    ld /= max(dist, 1e-5);
    float sh = attenuation(uPointInfo[I].x, dist) * clamp(dot(n, ld), 0.0, 1.0);
    SHADOW_LINE
    diffuse += uPointColor[I] * sh;
    if (withSpecular && uPointInfo[I].y > 0.5 && sh > 0.0) specular += specTerm(nDotH(n, ld), expMul) * uPointColor[I] * sh;
  }`;

export function buildFragment(lights) {
  // lights: [{ shadowIndex: número o -1 }]
  let samplers = '';
  let loop = '';
  lights.forEach((l, i) => {
    let shadowLine = '';
    if (l.shadowIndex >= 0) {
      samplers += `uniform samplerCube uPointShadow${l.shadowIndex};\n`;
      shadowLine = `if (sh > 0.0) sh *= pointShadow(uPointShadow${l.shadowIndex}, uPointPos[${i}], uPointInfo[${i}].x, uPointInfo[${i}].z, uPointInfo[${i}].w, pos, n);`;
    }
    loop += POINT_BLOCK.replaceAll('[I]', `[${i}]`).replace('SHADOW_LINE', shadowLine);
  });
  return FRAGMENT_TEMPLATE
    .replace('__COMMON__', COMMON)
    .replace('__POINT_SAMPLERS__', samplers)
    .replace('__POINT_LOOP__', loop);
}

// ------------------------------------------------------------------ clasificación de materiales
const MAPS_SHADERS = new Set(['ksPerPixelMultiMap', 'ksPerPixelMultiMap_AT', 'ksPerPixelMultiMap_AT_NMDetail',
  'ksPerPixelMultiMap_damage', 'ksPerPixelMultiMap_damage_dirt', 'ksPerPixelMultiMap_damage_dirt_sunspot',
  'ksPerPixelMultiMap_NMDetail', 'ksPerPixelMultiMap_emissive', 'ksPerPixelMultiMapSimpleRefl']);

export function materialClass(mat) {
  const s = mat.shader || '';
  switch (s) {
    case 'ksBrokenGlass': return 'invisible';
    case 'ksTyres': case 'ksBrakeDisc': return 'tyres';
    case 'ksWindscreen': return 'windscreen';
    case 'ksPerPixel': case 'ksPerPixelAT': case 'ksPerPixelAT_NS': case 'ksTree': return 'standard';
    case 'ksPerPixelAT_NM': return 'atnm';
    case 'ksPerPixelReflection': case 'ksPerPixelSimpleRefl': return 'reflective';
    case 'ksPerPixelNM': case 'ksPerPixelNM_UV2': return 'nm';
    case 'ksPerPixelNM_UVMult': return 'nmmult';
    case 'ksPerPixelAlpha': return 'alpha';
    case 'ksSkinnedMesh': case 'ksSkinnedMesh_NMDetaill': return 'skinnedmaps';
    case 'ksSky': case 'ksSkyBox': return 'sky';
    default:
      if (MAPS_SHADERS.has(s)) return 'maps';
      if (mat.maps && mat.maps.txMaps) return 'maps';
      if (mat.maps && mat.maps.txNormal) return 'nm';
      return 'standard';
  }
}

export function prop(mat, name, def = 0) {
  const v = mat.props && mat.props[name];
  return v ? v[0] : def;
}

export function propC(mat, name) {
  const v = mat.props && mat.props[name];
  return v && v.length >= 4 ? [v[1], v[2], v[3]] : [0, 0, 0];
}
