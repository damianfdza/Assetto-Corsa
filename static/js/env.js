// Entorno del preset: cubo de reflejo y luz ambiental (armónicos esféricos) a partir de la
// imagen de "reflejo personalizado" de CM. La imagen se proyecta como en CM: una esfera con
// u = θ/2π (+X en u = 0) y v = φ/π (arriba en v = 0), con brillo CustomReflectionBrightness.
// Adaptado de Content Manager / AcTools (https://github.com/gro-ove/actools), licencia Ms-PL.
import * as THREE from 'three';

const EQ_VERTEX = /* glsl */`
varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const EQ_FRAGMENT = /* glsl */`
uniform sampler2D tEq;
uniform float uScale;
uniform vec3 uColor;
uniform float uUseImage;
varying vec3 vDir;
void main() {
  vec3 d = normalize(vDir);
  float th = atan(d.z, d.x);
  if (th < 0.0) th += 6.28318530718;
  float ph = acos(clamp(d.y, -1.0, 1.0));
  vec2 uv = vec2(th / 6.28318530718, ph / 3.14159265359);
  vec3 c = uUseImage > 0.5 ? textureLod(tEq, uv, 0.0).rgb : uColor;
  gl_FragColor = vec4(c * uScale, 1.0);
}`;

export function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('No se pudo cargar ' + url));
    img.src = url;
  });
}

// Cubo de reflejo. halfFloat: si el navegador puede renderizar a texturas de 16 bits.
// Sin 16 bits se guarda el valor / 4 y el sombreador lo multiplica de vuelta (storedScale).
export function buildReflectionCube(renderer, { image, color, brightness, size, halfFloat }) {
  const storedScale = halfFloat ? 1 : 4;
  let tex = null;
  if (image) {
    tex = new THREE.Texture(image);
    tex.flipY = false;
    tex.colorSpace = THREE.NoColorSpace;
    tex.generateMipmaps = false;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
  }
  const rt = new THREE.WebGLCubeRenderTarget(size, {
    type: halfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
    generateMipmaps: true,
    minFilter: THREE.LinearMipmapLinearFilter,
    magFilter: THREE.LinearFilter,
    colorSpace: THREE.NoColorSpace,
    depthBuffer: false,
  });
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      tEq: { value: tex },
      uScale: { value: brightness / storedScale },
      uColor: { value: new THREE.Vector3().fromArray(color || [0, 0, 0]) },
      uUseImage: { value: tex ? 1 : 0 },
    },
    vertexShader: EQ_VERTEX,
    fragmentShader: EQ_FRAGMENT,
    side: THREE.BackSide,
    depthTest: false,
    depthWrite: false,
  });
  const scene = new THREE.Scene();
  const box = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), mat);
  box.frustumCulled = false;
  scene.add(box);
  const cam = new THREE.CubeCamera(0.1, 100, rt);
  cam.update(renderer, scene);
  box.geometry.dispose();
  mat.dispose();
  if (tex) tex.dispose();
  return { rt, texture: rt.texture, storedScale };
}

// Armónicos esféricos de orden 2 con la misma base que evalúa el sombreador (sh9 en cmshader.js):
// n' = (-x, -y, z). Con A0 = 1, A1 = 2/3, A2 = 1/4 un entorno constante L devuelve L.
export function computeSH({ image, color, brightness }) {
  const coeffs = Array.from({ length: 9 }, () => new THREE.Vector3());
  const W = 128;
  const H = 64;
  let px = null;
  if (image) {
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, W, H);
    px = ctx.getImageData(0, 0, W, H).data;
  }
  const dTh = 2 * Math.PI / W;
  const dPh = Math.PI / H;
  const Y = new Float64Array(9);
  for (let y = 0; y < H; y++) {
    const ph = (y + 0.5) * dPh;
    const sinPh = Math.sin(ph);
    const dOmega = sinPh * dTh * dPh;
    for (let x = 0; x < W; x++) {
      const th = (x + 0.5) * dTh;
      const dx = sinPh * Math.cos(th);
      const dy = Math.cos(ph);
      const dz = sinPh * Math.sin(th);
      const nx = -dx;
      const ny = -dy;
      const nz = dz;
      Y[0] = 0.282095;
      Y[1] = 0.488603 * ny;
      Y[2] = 0.488603 * nz;
      Y[3] = 0.488603 * nx;
      Y[4] = 1.092548 * nx * ny;
      Y[5] = 1.092548 * ny * nz;
      Y[6] = 0.315392 * (3 * nz * nz - 1);
      Y[7] = 1.092548 * nx * nz;
      Y[8] = 0.546274 * (nx * nx - ny * ny);
      let r;
      let g;
      let b;
      if (px) {
        const i = (y * W + x) * 4;
        r = px[i] / 255;
        g = px[i + 1] / 255;
        b = px[i + 2] / 255;
      } else {
        [r, g, b] = color || [0, 0, 0];
      }
      const k = dOmega * brightness;
      for (let j = 0; j < 9; j++) {
        const w = Y[j] * k;
        coeffs[j].x += r * w;
        coeffs[j].y += g * w;
        coeffs[j].z += b * w;
      }
    }
  }
  return coeffs;
}
