// Oclusión ambiental como el "SSAO alternativo" de Content Manager (AoType.SsaoAlt):
// SsaoAltHelper.cs, PpSsaoAlt.fx y PpAoBlur.fx. El resultado multiplica el término ambiental.
// Adaptado de Content Manager / AcTools (https://github.com/gro-ove/actools), licencia Ms-PL.
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

const KERNEL_SIZE = 16; // EffectPpSsao.SampleCount: el resto del arreglo de 24 queda en cero
const BLUR_RADIUS = 4; // EffectPpSsao.BlurRadius

// System.Random de .NET Framework (sustractivo de Knuth), para el mismo núcleo y ruido que CM
function netRandom(seed) {
  const MBIG = 2147483647;
  const a = new Int32Array(56);
  let mj = 161803398 - (seed === -2147483648 ? MBIG : Math.abs(seed));
  a[55] = mj;
  let mk = 1;
  for (let i = 1; i < 55; i++) {
    const ii = (21 * i) % 55;
    a[ii] = mk;
    mk = mj - mk;
    if (mk < 0) mk += MBIG;
    mj = a[ii];
  }
  for (let k = 1; k < 5; k++) {
    for (let i = 1; i < 56; i++) {
      a[i] -= a[1 + (i + 30) % 55];
      if (a[i] < 0) a[i] += MBIG;
    }
  }
  let inext = 0;
  let inextp = 21;
  return () => {
    if (++inext >= 56) inext = 1;
    if (++inextp >= 56) inextp = 1;
    let v = a[inext] - a[inextp];
    if (v === MBIG) v--;
    if (v < 0) v += MBIG;
    a[inext] = v;
    return v * (1 / MBIG);
  };
}

function makeKernel() {
  const rnd = netRandom(0);
  const out = [];
  for (let i = 0; i < KERNEL_SIZE; i++) {
    const v = new THREE.Vector3();
    v.x = rnd() * 2 - 1;
    v.z = rnd() * 2 - 1;
    v.y = rnd();
    v.normalize();
    const t = i / KERNEL_SIZE;
    v.multiplyScalar(0.1 + 0.9 * t * t);
    out.push(v);
  }
  return out;
}

// DeviceContextHolder.GetRandomTexture(4, 4): colores ARGB aleatorios en RGBA8 normalizado
function makeNoise() {
  const size = 4;
  const rnd = netRandom((size * 397) ^ size);
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const argb = Math.trunc(rnd() * 4294967295 - 2147483648) | 0;
      const o = (y * size + x) * 4;
      data[o] = (argb >>> 16) & 255;
      data[o + 1] = (argb >>> 8) & 255;
      data[o + 2] = argb & 255;
      data[o + 3] = (argb >>> 24) & 255;
    }
  }
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.minFilter = t.magFilter = THREE.NearestFilter;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

function blurWeights() {
  const r = BLUR_RADIUS;
  const c = 1 / (Math.sqrt(2 * Math.PI) * r);
  const w = [];
  for (let i = 0; i <= r * 2; i++) {
    const x = (i - r) ** 2;
    w.push(c * Math.exp(-x * c));
  }
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((v) => v / sum);
}

const VS = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const SSAO_FS = /* glsl */`
uniform highp sampler2D tDepth;
uniform sampler2D tNormal;
uniform sampler2D tNoise;
uniform vec2 uNoiseScale;
uniform vec3 uKernel[${KERNEL_SIZE}];
uniform mat4 uViewProj;
uniform mat4 uViewProjInv;
uniform mat3 uViewToWorld;
uniform float uPower;
uniform float uRadius;
varying vec2 vUv;

float getDepth(vec2 uv) {
  // Fuera de la imagen: borde con profundidad 1e5 (no ocluye)
  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 1e5;
  return textureLod(tDepth, uv, 0.0).x;
}

vec3 getPosition(vec2 uv, float depth) {
  vec4 p = uViewProjInv * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  return p.xyz / p.w;
}

vec2 getUv(vec3 position) {
  vec4 p = uViewProj * vec4(position, 1.0);
  return p.xy / p.w * 0.5 + 0.5;
}

void main() {
  float depth = getDepth(vUv);
  vec3 origin = getPosition(vUv, depth);
  vec3 normal = normalize(uViewToWorld * (textureLod(tNormal, vUv, 0.0).xyz * 2.0 - 1.0));
  vec3 random = normalize(textureLod(tNoise, vUv * uNoiseScale, 0.0).xyz);
  float occlusion = 0.0;
  for (int i = 0; i < ${KERNEL_SIZE}; i++) {
    vec3 h = reflect(uKernel[i], random);
    h *= sign(dot(h, normal));
    vec2 samUv = getUv(origin + h * uRadius);
    float samDepth = getDepth(samUv);
    if (samDepth + 0.0002 > depth) continue;
    vec3 samDir = getPosition(samUv, samDepth) - origin;
    samDir.xz *= 2.7;
    occlusion += min(uRadius / max(length(samDir), 1e-6), 1.0);
  }
  float ao = 1.0 - clamp(pow(occlusion / 14.0, 1.8), 0.0, 1.0) * uPower;
  gl_FragColor = vec4(ao, ao, ao, 1.0);
}`;

const BLUR_FS = /* glsl */`
uniform sampler2D tAo;
uniform highp sampler2D tDepth;
uniform sampler2D tNormal;
uniform vec2 uPixel;
uniform vec2 uDir;
uniform vec2 uNearFar;
uniform float uWeights[${BLUR_RADIUS * 2 + 1}];
varying vec2 vUv;

float linearizeDepth(float depth) {
  float zn = 2.0 * depth - 1.0;
  return 2.0 * uNearFar.x * uNearFar.y / (uNearFar.y + uNearFar.x - zn * (uNearFar.y - uNearFar.x));
}

float depthAt(vec2 uv) {
  return linearizeDepth(textureLod(tDepth, uv, 0.0).x);
}

vec3 normalAt(vec2 uv) {
  return textureLod(tNormal, uv, 0.0).xyz * 2.0 - 1.0;
}

void main() {
  vec4 color = textureLod(tAo, vUv, 0.0) * uWeights[${BLUR_RADIUS}];
  float depthC = depthAt(vUv);
  vec3 normalC = normalAt(vUv);
  float total = uWeights[${BLUR_RADIUS}];
  for (int i = 1; i <= ${BLUR_RADIUS}; i++) {
    vec2 offset = uPixel * uDir * float(i);
    vec2 uvL = vUv - offset;
    vec2 uvR = vUv + offset;
    float depthR = clamp(1.0 / max(abs(depthAt(uvR) - depthC), 1e-6), 0.0, 1.0);
    float depthL = clamp(1.0 / max(abs(depthAt(uvL) - depthC), 1e-6), 0.0, 1.0);
    float normalR = clamp(dot(normalC, normalAt(uvR)), 0.0, 1.0);
    float normalL = clamp(dot(normalC, normalAt(uvL)), 0.0, 1.0);
    float wR = uWeights[${BLUR_RADIUS} + i] * depthR * normalR;
    float wL = uWeights[${BLUR_RADIUS} - i] * depthL * normalL;
    color += textureLod(tAo, uvR, 0.0) * wR + textureLod(tAo, uvL, 0.0) * wL;
    total += wR + wL;
  }
  gl_FragColor = color / total;
}`;

export class CmAo {
  constructor(renderer) {
    this.renderer = renderer;
    this.width = 1;
    this.height = 1;
    this.gbuffer = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.UnsignedByteType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      depthBuffer: true, depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType),
    });
    this.gbuffer.depthTexture.minFilter = this.gbuffer.depthTexture.magFilter = THREE.NearestFilter;
    const opts = { type: THREE.UnsignedByteType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false };
    this.aoRT = new THREE.WebGLRenderTarget(1, 1, opts);
    this.tempRT = new THREE.WebGLRenderTarget(1, 1, opts);
    this.normalMaterial = new THREE.MeshNormalMaterial();
    this.normalMaterial.blending = THREE.NoBlending;

    this.ssao = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: {
        tDepth: { value: this.gbuffer.depthTexture },
        tNormal: { value: this.gbuffer.texture },
        tNoise: { value: makeNoise() },
        uNoiseScale: { value: new THREE.Vector2(1, 1) },
        uKernel: { value: makeKernel() },
        uViewProj: { value: new THREE.Matrix4() },
        uViewProjInv: { value: new THREE.Matrix4() },
        uViewToWorld: { value: new THREE.Matrix3() },
        uPower: { value: 0 },
        uRadius: { value: 1 },
      },
      vertexShader: VS, fragmentShader: SSAO_FS, depthTest: false, depthWrite: false,
    }));
    this.blur = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: {
        tAo: { value: null },
        tDepth: { value: this.gbuffer.depthTexture },
        tNormal: { value: this.gbuffer.texture },
        uPixel: { value: new THREE.Vector2(1, 1) },
        uDir: { value: new THREE.Vector2(1, 0) },
        uNearFar: { value: new THREE.Vector2(0.1, 1000) },
        uWeights: { value: blurWeights() },
      },
      vertexShader: VS, fragmentShader: BLUR_FS, depthTest: false, depthWrite: false,
    }));
  }

  get texture() {
    return this.aoRT.texture;
  }

  // opacity = SsaoOpacity y radius = AoRadius del preset; SsaoAltHelper los escala por 1.2 y 0.8
  configure({ opacity, radius }) {
    const u = this.ssao.material.uniforms;
    u.uPower.value = opacity * 1.2;
    u.uRadius.value = radius * 0.8;
  }

  setSize(w, h) {
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.gbuffer.setSize(w, h);
    this.aoRT.setSize(w, h);
    this.tempRT.setSize(w, h);
    this.ssao.material.uniforms.uNoiseScale.value.set(w / 4, h / 4);
  }

  render(scene, camera, layer) {
    const r = this.renderer;
    const prevTarget = r.getRenderTarget();
    const prevMask = camera.layers.mask;

    // Profundidad y normales de lo opaco
    camera.layers.set(layer);
    scene.overrideMaterial = this.normalMaterial;
    r.setRenderTarget(this.gbuffer);
    r.setClearColor(0x8080ff, 1);
    r.clear(true, true, false);
    r.render(scene, camera);
    scene.overrideMaterial = null;
    camera.layers.mask = prevMask;

    const u = this.ssao.material.uniforms;
    u.uViewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    u.uViewProjInv.value.copy(u.uViewProj.value).invert();
    u.uViewToWorld.value.setFromMatrix4(camera.matrixWorld);
    r.setRenderTarget(this.aoRT);
    this.ssao.render(r);

    // Desenfoque horizontal y vertical que respeta bordes de profundidad y normales
    const b = this.blur.material.uniforms;
    b.uNearFar.value.set(camera.near, camera.far);
    b.uPixel.value.set(1 / this.width, 1 / this.height);
    b.tAo.value = this.aoRT.texture;
    b.uDir.value.set(1, 0);
    r.setRenderTarget(this.tempRT);
    this.blur.render(r);
    b.tAo.value = this.tempRT.texture;
    b.uDir.value.set(0, 1);
    r.setRenderTarget(this.aoRT);
    this.blur.render(r);

    r.setRenderTarget(prevTarget);
  }

  dispose() {
    for (const rt of [this.gbuffer, this.aoRT, this.tempRT]) rt.dispose();
    this.normalMaterial.dispose();
    this.ssao.material.uniforms.tNoise.value.dispose();
    this.ssao.material.dispose();
    this.blur.material.dispose();
    this.ssao.dispose();
    this.blur.dispose();
  }
}
