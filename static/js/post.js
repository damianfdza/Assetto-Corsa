// Posproceso como en el renderizador de CM (ForwardRenderer + PpHdr.fx + BlurHelper):
// bloom (umbral 1.5, media resolución, gaussiana de 15 muestras, 3 iteraciones),
// mezcla con tramado, mapeo de tonos del preset y FXAA.
// Adaptado de Content Manager / AcTools (https://github.com/gro-ove/actools), licencia Ms-PL.
import * as THREE from 'three';
import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { FXAAShader } from 'three/addons/shaders/FXAAShader.js';

const VS = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

const THRESHOLD_FS = /* glsl */`
uniform sampler2D tInput;
varying vec2 vUv;
void main() {
  gl_FragColor = clamp(texture2D(tInput, vUv) - 1.5, 0.0, 1.0);
}`;

const BLUR_FS = /* glsl */`
uniform sampler2D tInput;
uniform vec2 uOffsets[15];
uniform float uWeights[15];
uniform float uPower;
varying vec2 vUv;
void main() {
  vec4 c = vec4(0.0);
  for (int i = 0; i < 15; i++) c += texture2D(tInput, vUv + uOffsets[i] * uPower) * uWeights[i];
  gl_FragColor = c;
}`;

const TONE_FS = /* glsl */`
uniform sampler2D tInput;
uniform sampler2D tBloom;
uniform float uUseBloom;
uniform float uDither;
uniform vec2 uScreen;
uniform int uMode;
uniform float uGamma;
uniform float uExposure;
uniform float uWhite;
varying vec2 vUv;

vec4 combineInput(vec2 uv) {
  vec4 c = texture2D(tInput, uv);
  if (uUseBloom > 0.5) c += texture2D(tBloom, uv);
  if (uDither > 0.5) c += mix(0.00196, -0.00196, fract(0.25 + dot(uv, uScreen * 0.5)));
  return c;
}

vec3 toneReinhard(vec3 v, float average, float exposure, float whitePoint) {
  vec3 XYZ = v * mat3(0.5141364, 0.3238786, 0.16036376,
                      0.265068, 0.67023428, 0.06409157,
                      0.0241188, 0.1228178, 0.84442666);
  vec3 Yxy;
  Yxy.r = XYZ.g;
  Yxy.g = XYZ.r / (XYZ.r + XYZ.g + XYZ.b);
  Yxy.b = XYZ.g / (XYZ.r + XYZ.g + XYZ.b);
  float Lp = Yxy.r * exposure / average;
  Yxy.r = (Lp * (1.0 + Lp / (whitePoint * whitePoint))) / (1.0 + Lp);
  XYZ.r = Yxy.r * Yxy.g / Yxy.b;
  XYZ.g = Yxy.r;
  XYZ.b = Yxy.r * (1.0 - Yxy.g - Yxy.b) / Yxy.b;
  return XYZ * mat3(2.5651, -1.1665, -0.3986,
                    -1.0217, 1.9777, 0.0439,
                    0.0753, -0.2543, 1.1892);
}

float filmicCurve(float x) {
  return ((x * (0.22 * x + 0.1 * 0.3) + 0.2 * 0.01) / (x * (0.22 * x + 0.3) + 0.2 * 0.3)) - 0.01 / 0.3;
}
vec3 filmic(vec3 x) {
  float w = filmicCurve(uWhite);
  x = max(x, 0.0);
  return vec3(filmicCurve(x.r), filmicCurve(x.g), filmicCurve(x.b)) / w;
}

float filmicReinhardCurve(float x) {
  x = max(x, 0.0);
  float q = 1.01 * x * x;
  return q / (q + x + 0.01);
}
vec3 filmicReinhard(vec3 x) {
  float w = filmicReinhardCurve(uWhite);
  return vec3(filmicReinhardCurve(x.r), filmicReinhardCurve(x.g), filmicReinhardCurve(x.b)) / w;
}

vec3 uncharted2(vec3 color) {
  const float A = 0.15, B = 0.50, C = 0.10, D = 0.20, E = 0.02, F = 0.30;
  float W = uWhite;
  color *= uExposure * 1.4168;
  color = ((color * (A * color + C * B) + D * E) / (color * (A * color + B) + D * F)) - E / F;
  float white = ((W * (A * W + C * B) + D * E) / (W * (A * W + B) + D * F)) - E / F;
  return color / white;
}

void main() {
  vec4 inputValue = combineInput(vUv);
  vec3 c = inputValue.rgb;
  if (uMode == 1) {
    c = pow(max(toneReinhard(max(c, 0.0), 0.5, uExposure * 0.715, uWhite), 0.0), vec3(1.0 / uGamma));
  } else if (uMode == 2) {
    c = pow(max(filmicReinhard(1.008 * uExposure * c), 0.0), vec3(1.0 / uGamma));
  } else if (uMode == 3) {
    c = pow(max(filmic(1.17504 * uExposure * c), 0.0), vec3(1.0 / uGamma));
  } else if (uMode == 4) {
    c = pow(max(uncharted2(max(c, 0.0)), 0.0), vec3(1.0 / uGamma));
  } else if (uMode == 5) {
    vec3 color = max(c, 0.0) * uExposure * 3.4;
    float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
    float tl = luma / (uWhite + luma);
    color *= tl / max(luma, 1e-6);
    c = pow(max(color, 0.0), vec3(1.0 / uGamma));
  } else if (uMode == 6) {
    vec3 color = max(c, 0.0) * uExposure * 1.428;
    float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
    float white = uWhite * 1.20481927710843;
    float tl = luma * (1.0 + luma / (white * white)) / (1.0 + luma);
    color *= tl / max(luma, 1e-6);
    c = pow(max(color, 0.0), vec3(1.0 / uGamma));
  }
  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

function gaussian(n, theta) {
  return Math.exp(-n * n / (2 * theta * theta)) / Math.sqrt(2 * Math.PI * theta);
}

function blurKernel(dx, dy) {
  const count = 15;
  const weights = new Array(count).fill(0);
  const offsets = Array.from({ length: count }, () => new THREE.Vector2());
  weights[0] = gaussian(0, 8);
  let total = weights[0];
  for (let i = 0; i < count / 2 - 0.5; i++) {
    const w = gaussian(i + 1, 8);
    weights[i * 2 + 1] = w;
    weights[i * 2 + 2] = w;
    total += w * 2;
    const o = i * 2 + 1.5;
    offsets[i * 2 + 1].set(dx * o, dy * o);
    offsets[i * 2 + 2].set(-dx * o, -dy * o);
  }
  for (let i = 0; i < count; i++) weights[i] /= total;
  return { weights, offsets };
}

export class PostChain {
  constructor(renderer, { hdr, samples }) {
    this.renderer = renderer;
    this.hdr = hdr;
    this.samples = samples;
    this.width = 1;
    this.height = 1;
    const sceneType = hdr ? THREE.HalfFloatType : THREE.UnsignedByteType;
    this.sceneRT = new THREE.WebGLRenderTarget(1, 1, {
      type: sceneType, samples, depthBuffer: true, stencilBuffer: false,
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, colorSpace: THREE.NoColorSpace,
    });
    const ldr = { type: THREE.UnsignedByteType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, colorSpace: THREE.NoColorSpace };
    this.bloomA = new THREE.WebGLRenderTarget(1, 1, ldr);
    this.bloomB = new THREE.WebGLRenderTarget(1, 1, ldr);
    this.ldrRT = new THREE.WebGLRenderTarget(1, 1, ldr);

    this.threshold = new FullScreenQuad(new THREE.ShaderMaterial({
      uniforms: { tInput: { value: null } }, vertexShader: VS, fragmentShader: THRESHOLD_FS, depthTest: false, depthWrite: false,
    }));
    this.blurMat = new THREE.ShaderMaterial({
      uniforms: {
        tInput: { value: null },
        uOffsets: { value: Array.from({ length: 15 }, () => new THREE.Vector2()) },
        uWeights: { value: new Array(15).fill(0) },
        uPower: { value: 1 },
      },
      vertexShader: VS, fragmentShader: BLUR_FS, depthTest: false, depthWrite: false,
    });
    this.blur = new FullScreenQuad(this.blurMat);
    this.toneMat = new THREE.ShaderMaterial({
      uniforms: {
        tInput: { value: null }, tBloom: { value: null }, uUseBloom: { value: 0 }, uDither: { value: 0 },
        uScreen: { value: new THREE.Vector2(1, 1) }, uMode: { value: 0 }, uGamma: { value: 1 },
        uExposure: { value: 1 }, uWhite: { value: 1 },
      },
      vertexShader: VS, fragmentShader: TONE_FS, depthTest: false, depthWrite: false,
    });
    this.tone = new FullScreenQuad(this.toneMat);
    this.fxaaMat = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.clone(FXAAShader.uniforms),
      vertexShader: FXAAShader.vertexShader,
      fragmentShader: FXAAShader.fragmentShader,
      depthTest: false, depthWrite: false,
    });
    this.fxaa = new FullScreenQuad(this.fxaaMat);
    this.settings = { bloom: true, bloomRadius: 0.22, dither: true, fxaa: true, mapping: 0, exposure: 1, gamma: 1, white: 1 };
  }

  configure(preset) {
    const t = preset.tone || {};
    Object.assign(this.settings, {
      bloom: !!preset.bloom,
      bloomRadius: preset.bloomRadius ?? 0.22,
      dither: preset.dither !== false,
      fxaa: preset.fxaa !== false,
      mapping: t.mapping ?? 0,
      exposure: t.exposure ?? 1,
      gamma: t.gamma || 1,
      white: t.whitePoint ?? 1,
    });
    const u = this.toneMat.uniforms;
    u.uMode.value = this.settings.mapping;
    u.uExposure.value = this.settings.exposure;
    u.uGamma.value = this.settings.gamma;
    u.uWhite.value = this.settings.white;
    u.uDither.value = this.settings.dither ? 1 : 0;
  }

  setSize(w, h) {
    if (w === this.width && h === this.height) return;
    this.width = w;
    this.height = h;
    this.sceneRT.setSize(w, h);
    this.ldrRT.setSize(w, h);
    const hw = Math.max(1, Math.floor(w / 2));
    const hh = Math.max(1, Math.floor(h / 2));
    this.bloomA.setSize(hw, hh);
    this.bloomB.setSize(hw, hh);
    this.kernelH = blurKernel(1 / hw, 0);
    this.kernelV = blurKernel(0, 1 / hh);
    this.toneMat.uniforms.uScreen.value.set(w, h);
    this.fxaaMat.uniforms.resolution.value.set(1 / w, 1 / h);
  }

  // Después de dibujar la escena en sceneRT
  finish() {
    const r = this.renderer;
    const s = this.settings;
    const tu = this.toneMat.uniforms;
    tu.tInput.value = this.sceneRT.texture;
    if (s.bloom && this.hdr) {
      this.threshold.material.uniforms.tInput.value = this.sceneRT.texture;
      r.setRenderTarget(this.bloomA);
      this.threshold.render(r);
      const bu = this.blurMat.uniforms;
      bu.uPower.value = 0.5 * s.bloomRadius;
      for (let i = 0; i < 3; i++) {
        bu.tInput.value = this.bloomA.texture;
        bu.uOffsets.value = this.kernelH.offsets;
        bu.uWeights.value = this.kernelH.weights;
        r.setRenderTarget(this.bloomB);
        this.blur.render(r);
        bu.tInput.value = this.bloomB.texture;
        bu.uOffsets.value = this.kernelV.offsets;
        bu.uWeights.value = this.kernelV.weights;
        r.setRenderTarget(this.bloomA);
        this.blur.render(r);
      }
      tu.tBloom.value = this.bloomA.texture;
      tu.uUseBloom.value = 1;
    } else {
      tu.uUseBloom.value = 0;
    }
    if (s.fxaa) {
      r.setRenderTarget(this.ldrRT);
      this.tone.render(r);
      this.fxaaMat.uniforms.tDiffuse.value = this.ldrRT.texture;
      r.setRenderTarget(null);
      this.fxaa.render(r);
    } else {
      r.setRenderTarget(null);
      this.tone.render(r);
    }
  }

  dispose() {
    for (const rt of [this.sceneRT, this.bloomA, this.bloomB, this.ldrRT]) rt.dispose();
    for (const q of [this.threshold, this.blur, this.tone, this.fxaa]) {
      q.material.dispose();
      q.dispose();
    }
  }
}
