// Visor: reproduce el Custom Showroom de Content Manager (renderizador "Dark") con three.js.
// Adaptado de Content Manager / AcTools (https://github.com/gro-ove/actools), licencia Ms-PL.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { VERTEX, COMMON, buildFragment, materialClass, prop, propC } from './cmshader.js';
import { fetchJSON, fetchBuffer, buildGeometries, textureCaps, checkWebpAlpha, ModelTextures } from './loader.js';
import { buildReflectionCube, computeSH, loadImage } from './env.js';
import { PostChain } from './post.js';
import { CmAo } from './ao.js';

const LAYER_MAIN = 0;
const LAYER_CAR = 1;
const LAYER_SHOWROOM = 2;
const LAYER_OPAQUE = 3; // todo lo que no es transparente: prepaso de profundidad y normales del AO
const MAX_POINT_SHADOWS = 6;

// ao: resolución de la oclusión ambiental en píxeles CSS (0 = sin AO)
export const QUALITY = {
  maxima: { label: 'Máxima', tex: 16384, pixelRatio: 2, sunFine: 4096, sunCoarse: 2048, point: 1024, refl: 1024, ao: 1 },
  alta: { label: 'Alta', tex: 2048, pixelRatio: 1.5, sunFine: 2048, sunCoarse: 1024, point: 512, refl: 512, ao: 0.75 },
  media: { label: 'Media', tex: 1024, pixelRatio: 1, sunFine: 1024, sunCoarse: 1024, point: 256, refl: 256, ao: 0 },
};

function maxSamples(gl, internalFormat) {
  try {
    const s = gl.getInternalformatParameter(gl.RENDERBUFFER, internalFormat, gl.SAMPLES);
    return s && s.length ? Math.max(...s) : 0;
  } catch (e) {
    return 0;
  }
}

function makeGlobals() {
  const G = {
    uAmbientDown: { value: new THREE.Vector3() },
    uAmbientRange: { value: new THREE.Vector3() },
    uCubemapAmbient: { value: 0 },
    uLightProbe: { value: Array.from({ length: 9 }, () => new THREE.Vector3()) },
    uReflCube: { value: null },
    uReflPower: { value: 0 },
    uReflOffset: { value: 0 },
    uReflLodShift: { value: 0 },
    uBackground: { value: new THREE.Vector3() },
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunColor: { value: new THREE.Vector3() },
    uSunActive: { value: 0 },
    uSunFine: { value: null },
    uSunFineMatrix: { value: new THREE.Matrix4() },
    uSunFineInfo: { value: new THREE.Vector4() },
    uSunCoarse: { value: null },
    uSunCoarseMatrix: { value: new THREE.Matrix4() },
    uSunCoarseInfo: { value: new THREE.Vector4() },
    uAoMap: { value: null },
    uUseAo: { value: 0 },
    uScreenSize: { value: new THREE.Vector2(1, 1) },
    uPointPos: { value: [] },
    uPointColor: { value: [] },
    uPointInfo: { value: [] },
  };
  for (let i = 0; i < MAX_POINT_SHADOWS; i++) G['uPointShadow' + i] = { value: null };
  return G;
}

const BIAS = new THREE.Matrix4().set(
  0.5, 0, 0, 0.5,
  0, 0.5, 0, 0.5,
  0, 0, 0.5, 0.5,
  0, 0, 0, 1,
);

// Material de profundidad para las sombras puntuales: distancia a la luz empaquetada en RGBA8
const DIST_VS = /* glsl */`
varying vec3 vW;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vW = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;
const DIST_FS = /* glsl */`
#include <packing>
uniform vec3 uLightPos;
uniform float uFar;
varying vec3 vW;
void main() {
  gl_FragColor = packDepthToRGBA(clamp(length(vW - uLightPos) / uFar, 0.0, 0.9999));
}`;

// Sombras ambientales (body_shadow.png y tyre_N_shadow.png): negro con alfa = rojo * opacidad
const AMB_VS = /* glsl */`
varying vec2 vUv;
varying vec3 vPosW;
void main() {
  vUv = uv;
  vec4 w = modelMatrix * vec4(position, 1.0);
  vPosW = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;
const AMB_FS = /* glsl */`
varying vec2 vUv;
varying vec3 vPosW;
${COMMON}
uniform sampler2D tShadow;
uniform float uOpacity;
uniform float uSunFactor;
void main() {
  float a = texture2D(tShadow, vUv).r * uOpacity * (1.0 - sunShadow(vPosW) * uSunFactor * 0.95);
  gl_FragColor = vec4(0.0, 0.0, 0.0, clamp(a, 0.0, 1.0));
}`;

function quadGeometry() {
  const g = new THREE.BufferGeometry();
  // u = 0 en -X, v = 0 al frente (+Z), como en CM
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, 1, 1, 0, 1, -1, 0, -1, 1, 0, -1], 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
  g.setIndex([0, 2, 1, 1, 2, 3]);
  return g;
}

function luminance(c) {
  return Math.min(1, Math.max(0, c[0] * 0.299 + c[1] * 0.587 + c[2] * 0.114));
}

export function isMobile() {
  const ua = navigator.userAgent || '';
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export class Viewer {
  constructor(canvas, { quality = 'maxima', mobile = false, onStatus } = {}) {
    this.canvas = canvas;
    this.mobile = mobile;
    this.quality = QUALITY[quality] ? quality : 'alta';
    this.q = QUALITY[this.quality];
    this.onStatus = onStatus || (() => {});
    THREE.ColorManagement.enabled = false;
    const renderer = new THREE.WebGLRenderer({
      canvas, antialias: false, alpha: false, stencil: false, powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.autoClear = true;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.q.pixelRatio));
    this.renderer = renderer;
    const ext = renderer.extensions;
    this.hdr = ext.has('EXT_color_buffer_float') || ext.has('EXT_color_buffer_half_float');
    const gl = renderer.getContext();
    this.samples = Math.min(4, maxSamples(gl, this.hdr ? gl.RGBA16F : gl.RGBA8));
    this.caps = textureCaps(renderer);
    // Prueba: ?tex=webp o ?tex=raw simula un navegador sin texturas comprimidas BCn
    const params = new URLSearchParams(location.search);
    this.forceTex = params.get('tex');
    // Prueba: ?ao=0 o ?ao=1 fuerza la oclusión ambiental; ?aor= cambia su radio en metros
    this.forceAo = params.get('ao');
    this.forceAoRadius = Number(params.get('aor')) || 0;
    if (this.forceTex === 'webp' || this.forceTex === 'raw') {
      for (const k of Object.keys(this.caps.formats)) this.caps.formats[k] = false;
    }
    this.post = new PostChain(renderer, { hdr: this.hdr, samples: this.samples });

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(30, 1, 0.05, 1000);
    this.camera.layers.set(LAYER_MAIN);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.rotateSpeed = 0.55;
    this.controls.zoomSpeed = 0.9;
    this.controls.panSpeed = 0.6;
    this.controls.screenSpacePanning = true;
    this.controls.minDistance = 1.2;
    this.controls.maxDistance = 14;
    this.controls.addEventListener('change', () => { this.dirty = true; });

    this.G = makeGlobals();
    this.bgColor = new THREE.Color(0, 0, 0);
    this.baseFov = 30;
    this.lights = [];
    this.fragment = buildFragment([]);
    this.pointShadows = [];
    this.sunMaps = null;

    this.showroomRoot = new THREE.Group();
    this.scene.add(this.showroomRoot);
    this.carRoot = new THREE.Group();
    this.carRoot.matrixAutoUpdate = false;
    this.scene.add(this.carRoot);
    this.shadowRoot = new THREE.Group();
    this.scene.add(this.shadowRoot);
    this.showroom = null;
    this.car = null;
    this.lodMeshes = [];
    this.loadToken = 0;
    this.dirty = true;
    this.texturesPending = 0;

    this.ambMaterials = [];
    this.quad = quadGeometry();

    this.resize = this.resize.bind(this);
    this.loop = this.loop.bind(this);
    new ResizeObserver(this.resize).observe(canvas);
    window.addEventListener('resize', this.resize);
    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.lost = true;
      this.onStatus({ error: 'Se perdió el acceso a la tarjeta gráfica. Recargue la página.' });
    });
    this.resize();
    requestAnimationFrame(this.loop);
  }

  info() {
    return {
      hdr: this.hdr, samples: this.samples, alphaSafe: this.alphaSafe,
      bc: Object.entries(this.caps.formats).filter(([, v]) => v).map(([k]) => k),
      maxTexture: this.caps.maxSize, quality: this.quality,
      ao: this.G.uUseAo.value > 0 ? this.ao.width + '×' + this.ao.height : false,
    };
  }

  // ---------------------------------------------------------------- preset y entorno
  async init(presetName) {
    this.alphaSafe = this.forceTex === 'raw' ? false : await checkWebpAlpha(this.renderer);
    const p = await fetchJSON(`/api/preset/${encodeURIComponent(presetName)}`);
    this.preset = p;
    const G = this.G;
    G.uAmbientDown.value.fromArray(p.ambientDown);
    G.uAmbientRange.value.fromArray(p.ambientRange);
    G.uBackground.value.fromArray(p.background);
    this.bgColor.setRGB(p.background[0], p.background[1], p.background[2]);
    G.uCubemapAmbient.value = p.cubemapAmbient || 0;
    G.uSunDir.value.fromArray(p.lightDir).normalize();
    G.uSunColor.value.fromArray(p.lightColor);
    G.uSunActive.value = 1;

    // Luces puntuales del preset
    const lights = (p.lights || []).filter((l) => l.type === 1);
    let shadowIndex = 0;
    this.lights = lights.map((l) => ({
      ...l,
      shadowIndex: l.shadows && shadowIndex < MAX_POINT_SHADOWS ? shadowIndex++ : -1,
      shadowSize: Math.min(l.shadowsRes || 1024, this.q.point),
    }));
    G.uPointPos.value = this.lights.map((l) => new THREE.Vector3().fromArray(l.pos));
    G.uPointColor.value = this.lights.map((l) => new THREE.Vector3().fromArray(l.color));
    G.uPointInfo.value = this.lights.map((l) => new THREE.Vector4(l.range, l.specular ? 1 : 0, l.shadowSize, l.smooth ? 1 : 0));
    this.fragment = buildFragment(this.lights);

    // Reflejo personalizado y luz ambiental
    let image = null;
    if (p.customReflection) {
      try {
        image = await loadImage(`/api/preset/${encodeURIComponent(presetName)}/reflection`);
      } catch (e) {
        console.warn(e);
      }
    }
    const cmSize = p.cubemapSize || 1024;
    const reflSize = Math.min(this.q.refl, cmSize, this.renderer.capabilities.maxCubemapSize);
    const brightness = image ? (p.customReflectionBrightness ?? 1) : 1;
    const env = buildReflectionCube(this.renderer, {
      image, color: p.background, brightness, size: reflSize, halfFloat: this.hdr,
    });
    this.env = env;
    G.uReflCube.value = env.texture;
    G.uReflPower.value = (p.reflectionPower ?? 1) * env.storedScale;
    G.uReflOffset.value = (Math.log2(cmSize) - 11) / 8;
    G.uReflLodShift.value = Math.max(0, Math.log2(cmSize / reflSize));
    const sh = computeSH({ image, color: p.background, brightness });
    sh.forEach((v, i) => G.uLightProbe.value[i].copy(v));

    this.post.configure(p);
    this.setupAo(p.ao);
    this.setHomeCamera(p.camera);
    this.resetCamera();
    this.dirty = true;
    return p;
  }

  setHomeCamera(c) {
    this.home = {
      position: new THREE.Vector3().fromArray(c?.position || [3.2, 0.9, 5.3]),
      target: new THREE.Vector3().fromArray(c?.lookAt || [0, 0.6, 0]),
      fov: c?.fov || 30,
    };
    this.baseFov = this.home.fov;
  }

  resetCamera() {
    if (!this.home) return;
    this.camera.position.copy(this.home.position);
    this.controls.target.copy(this.home.target);
    this.camera.up.set(0, 1, 0);
    this.updateProjection();
    this.controls.update();
    this.dirty = true;
  }

  updateProjection() {
    const w = this.canvas.clientWidth || 1;
    const h = this.canvas.clientHeight || 1;
    const aspect = w / h;
    this.camera.aspect = aspect;
    // En pantallas más angostas que 16:10 se conserva el campo horizontal (celular en vertical)
    const ref = 1.6;
    let fov = this.baseFov;
    if (aspect < ref) {
      const t = Math.tan(THREE.MathUtils.degToRad(fov) / 2) * ref / aspect;
      fov = THREE.MathUtils.radToDeg(2 * Math.atan(t));
    }
    this.camera.fov = Math.min(fov, 100);
    // Planos de recorte de CM (CameraBase.NearZValue y FarZValue): el AO depende de ellos
    const fovY = THREE.MathUtils.degToRad(this.camera.fov);
    this.camera.near = 0.04 / (fovY * fovY);
    this.camera.far = Math.max(1000 / Math.sqrt(fovY), this.minFar || 0);
    this.camera.updateProjectionMatrix();
  }

  resize() {
    const w = this.canvas.clientWidth;
    const h = this.canvas.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h, false);
    const size = this.renderer.getDrawingBufferSize(new THREE.Vector2());
    this.post.setSize(size.x, size.y);
    this.G.uScreenSize.value.set(size.x, size.y);
    this.resizeAo();
    this.updateProjection();
    this.dirty = true;
  }

  // Oclusión ambiental del preset (UseAo, SsaoOpacity, AoRadius) con el SSAO alternativo de CM.
  // Solo multiplica el término ambiental, como en CM.
  setupAo(ao) {
    const G = this.G;
    let on = !!(ao && ao.enabled);
    if (this.forceAo === '0') on = false;
    if (this.forceAo === '1') on = true;
    if (!on || !this.aoRatio()) {
      G.uUseAo.value = 0;
      G.uAoMap.value = null;
      return;
    }
    if (!this.ao) this.ao = new CmAo(this.renderer);
    this.ao.configure({
      opacity: THREE.MathUtils.clamp((ao && ao.opacity) ?? 0.3, 0, 1),
      radius: this.forceAoRadius || (ao && ao.radius) || 1,
    });
    G.uAoMap.value = this.ao.texture;
    G.uUseAo.value = 1;
    this.resizeAo();
  }

  // Resolución del AO en píxeles CSS (Media: sin AO salvo ?ao=1)
  aoRatio() {
    return this.q.ao || (this.forceAo === '1' ? 0.75 : 0);
  }

  resizeAo() {
    if (!this.ao) return;
    const s = this.G.uScreenSize.value;
    const k = Math.min(1, this.aoRatio() / this.renderer.getPixelRatio());
    this.ao.setSize(Math.max(1, Math.round(s.x * k)), Math.max(1, Math.round(s.y * k)));
  }

  // ---------------------------------------------------------------- materiales
  makeMaterial(kmat, textures, { showroom = false, mirror = false, transparent = false } = {}) {
    const cls = mirror ? 'reflective' : materialClass(kmat);
    if (cls === 'invisible') return null;
    const maps = kmat.maps || {};
    const shader = kmat.shader || '';
    const defines = { NUM_POINT: this.lights.length };
    const classDefine = {
      sky: 'MAT_SKY', nm: 'MAT_NM', nmmult: 'MAT_NM_MULT', atnm: 'MAT_AT_NM', tyres: 'MAT_TYRES', maps: 'MAT_MAPS',
      skinnedmaps: 'MAT_SKINNED_MAPS', windscreen: 'MAT_WINDSCREEN', reflective: 'MAT_REFLECTIVE', alpha: 'MAT_ALPHA',
    }[cls];
    if (classDefine) defines[classDefine] = '';
    const isAdditive = mirror ? 0 : prop(kmat, 'isAdditive');
    let usesNormal = false;
    if (cls === 'maps' || cls === 'skinnedmaps') {
      defines.SUN_SPECULAR = '';
      if (isAdditive === 2) defines.IS_CARPAINT = '';
      else if (isAdditive !== 0) defines.IS_ADDITIVE = '';
      if (prop(kmat, 'useDetail') > 0) defines.HAS_DETAILS_MAP = '';
      if (cls === 'skinnedmaps' || (maps.txNormal && !shader.includes('damage'))) {
        usesNormal = true;
        if (cls === 'maps') defines.HAS_NORMAL_MAP = '';
        if (shader.includes('_AT') || shader === 'ksSkinnedMesh') defines.USE_NORMAL_ALPHA_AS_ALPHA = '';
        if (maps.txNormalDetail) defines.HAS_DETAILS_NORMAL = '';
      }
    } else if (cls === 'reflective' || cls === 'nm' || cls === 'nmmult' || cls === 'tyres') {
      if (isAdditive !== 0) defines.IS_ADDITIVE = '';
      usesNormal = cls !== 'reflective';
    } else if (cls === 'atnm') {
      usesNormal = true;
    }
    if (usesNormal && prop(kmat, 'nmObjectSpace') !== 0) defines.NM_OBJECT_SPACE = '';
    if (kmat.at && !mirror) defines.ALPHA_TEST = '';
    const blending = !mirror && kmat.blend === 1;
    if (blending) defines.ALPHA_OUTPUT = '';
    if (showroom) defines.IS_SHOWROOM = '';

    const P = (name, def = 0) => ({ value: prop(kmat, name, def) });
    const uniforms = Object.assign({}, this.G, {
      ksAmbient: P('ksAmbient'),
      ksDiffuse: P('ksDiffuse'),
      ksSpecular: P('ksSpecular'),
      ksSpecularEXP: P('ksSpecularEXP'),
      ksEmissive: { value: new THREE.Vector3(...propC(kmat, 'ksEmissive')) },
      fresnelC: P('fresnelC'),
      fresnelEXP: P('fresnelEXP'),
      fresnelMaxLevel: P('fresnelMaxLevel'),
      detailUVMultiplier: P('detailUVMultiplier'),
      detailNormalBlend: { value: maps.txNormalDetail ? prop(kmat, 'detailNormalBlend') : 0 },
      sunSpecular: P('sunSpecular'),
      sunSpecularEXP: P('sunSpecularEXP'),
      matAlpha: P('alpha', 1),
      diffuseMult: P('diffuseMult'),
      normalMult: P('normalMult'),
      txDiffuse: textures.uniform(maps.txDiffuse, 'txDiffuse'),
      txNormal: textures.uniform(maps.txNormal, 'txNormal'),
      txMaps: textures.uniform(maps.txMaps, 'txMaps'),
      txDetail: textures.uniform(maps.txDetail, 'txDetail'),
      txNormalDetail: textures.uniform(maps.txNormalDetail, 'txNormalDetail'),
    });
    if (mirror) {
      Object.assign(uniforms, {
        ksAmbient: { value: 0 }, ksDiffuse: { value: 0 }, ksSpecular: { value: 1 }, ksSpecularEXP: { value: 1000 },
        ksEmissive: { value: new THREE.Vector3() }, fresnelC: { value: 1 }, fresnelEXP: { value: 1 }, fresnelMaxLevel: { value: 1 },
      });
    }
    const depthMode = kmat.depth || 0;
    const mat = new THREE.ShaderMaterial({
      name: kmat.name,
      uniforms,
      defines,
      vertexShader: VERTEX,
      fragmentShader: this.fragment,
      side: showroom ? THREE.DoubleSide : THREE.FrontSide,
      transparent,
      depthWrite: transparent ? false : depthMode === 0,
      depthTest: transparent ? true : depthMode !== 2,
    });
    if (blending) {
      mat.blending = THREE.CustomBlending;
      mat.blendSrc = THREE.SrcAlphaFactor;
      mat.blendDst = THREE.OneMinusSrcAlphaFactor;
      mat.blendSrcAlpha = THREE.OneFactor;
      mat.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
    } else {
      mat.blending = THREE.NoBlending;
    }
    return mat;
  }

  // ---------------------------------------------------------------- árbol del modelo
  buildModel(model, geoms, textures, { showroom = false, mirrors = null, casterLayer = LAYER_CAR, orderBase = 0 } = {}) {
    const root = new THREE.Group();
    root.name = model.file;
    const byName = new Map();
    const matCache = new Map();
    const meshes = [];
    let order = 0;
    const register = (name, obj) => {
      if (!byName.has(name)) byName.set(name, []);
      byName.get(name).push(obj);
    };
    const materialFor = (index, transparent, mirror) => {
      const key = `${index}|${transparent ? 1 : 0}|${mirror ? 1 : 0}`;
      if (!matCache.has(key)) {
        const kmat = model.materials[index];
        matCache.set(key, kmat ? this.makeMaterial(kmat, textures, { showroom, mirror, transparent }) : null);
      }
      return matCache.get(key);
    };
    const walk = (node, parent) => {
      if (node.mesh === undefined) {
        const g = new THREE.Group();
        g.name = node.n;
        g.matrixAutoUpdate = false;
        if (node.m) g.matrix.fromArray(node.m);
        g.visible = !!node.a;
        parent.add(g);
        register(node.n, g);
        for (const c of node.c || []) walk(c, g);
        return;
      }
      const geo = geoms[node.mesh];
      if (!geo || !node.vis || !node.r) return;
      const mirror = !!(mirrors && mirrors.has(node.n.toLowerCase()));
      const transparent = !!node.tr;
      const mat = materialFor(node.mat, transparent, mirror);
      if (!mat) return;
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = node.n;
      mesh.matrixAutoUpdate = false;
      mesh.visible = !!node.a;
      mesh.userData.enabled = !!node.a;
      mesh.renderOrder = transparent ? 0 : orderBase + order++;
      mesh.layers.set(LAYER_MAIN);
      if (!transparent) mesh.layers.enable(LAYER_OPAQUE);
      if (node.cs && !transparent) mesh.layers.enable(casterLayer);
      if (node.lod && (node.lod[0] || node.lod[1])) {
        mesh.userData.lod = [node.lod[0] * node.lod[0], node.lod[1] * node.lod[1]];
        this.lodMeshes.push(mesh);
      }
      const isSkinned = model.meshes[node.mesh] && model.meshes[node.mesh].sk;
      (isSkinned ? root : parent).add(mesh);
      register(node.n, mesh);
      meshes.push(mesh);
    };
    walk(model.root, root);
    return { root, byName, meshes, materials: [...matCache.values()].filter(Boolean) };
  }

  disposeModel(m) {
    if (!m) return;
    m.root.parent?.remove(m.root);
    const geos = new Set();
    for (const mesh of m.meshes) geos.add(mesh.geometry);
    for (const g of geos) g.dispose();
    for (const mat of m.materials) mat.dispose();
    m.textures?.dispose();
    this.lodMeshes = this.lodMeshes.filter((x) => !m.meshes.includes(x));
  }

  async loadModel(kind, id, { skin = null, onProgress, signal } = {}) {
    const base = `/api/${kind}/${encodeURIComponent(id)}`;
    const model = await fetchJSON(`${base}/model.json`, signal);
    const infos = kind === 'car' && skin
      ? await fetchJSON(`${base}/textures?skin=${encodeURIComponent(skin)}`, signal)
      : model.textures;
    const buffer = await fetchBuffer(`${base}/geometry`, { signal, total: model.bytes, onProgress });
    const geoms = buildGeometries(model, buffer);
    const textures = new ModelTextures({
      renderer: this.renderer, caps: this.caps, base, alphaSafe: this.alphaSafe, maxSize: this.q.tex,
      onChange: () => { this.dirty = true; },
    });
    textures.setInfos(infos, skin);
    return { model, geoms, textures };
  }

  async loadShowroom(id) {
    if (this.showroom && this.showroom.id === id) return;
    this.disposeModel(this.showroom);
    this.showroom = null;
    if (!id) return;
    this.onStatus({ text: 'Cargando showroom…', progress: 0 });
    const { model, geoms, textures } = await this.loadModel('showroom', id, {
      onProgress: (a, b) => this.onStatus({ text: 'Cargando showroom…', progress: b ? a / b : 0 }),
    });
    const built = this.buildModel(model, geoms, textures, { showroom: true, casterLayer: LAYER_SHOWROOM, orderBase: 0 });
    built.id = id;
    built.textures = textures;
    this.showroomRoot.add(built.root);
    this.showroom = built;
    this.showroomRoot.updateMatrixWorld(true);
    this.showroomBox = this.visibleBox(built.root);
    const sphere = this.showroomBox.isEmpty() ? null : this.showroomBox.getBoundingSphere(new THREE.Sphere());
    this.minFar = sphere ? sphere.radius * 4 : 0;
    this.updateProjection();
    textures.onProgress = () => {};
    textures.loadAll();
    this.dirty = true;
  }

  visibleBox(root) {
    const box = new THREE.Box3();
    const tmp = new THREE.Box3();
    root.updateMatrixWorld(true);
    root.traverseVisible((o) => {
      if (o.isMesh && o.geometry.boundingBox) {
        tmp.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld);
        box.union(tmp);
      }
    });
    return box;
  }

  preciseBox(obj) {
    const box = new THREE.Box3();
    const v = new THREE.Vector3();
    obj.updateWorldMatrix(true, true);
    obj.traverse((o) => {
      if (!o.isMesh || !o.userData.enabled) return;
      const pos = o.geometry.attributes.position;
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
        box.expandByPoint(v);
      }
    });
    return box;
  }

  // ---------------------------------------------------------------- autos
  async loadCar(id, skinId, { onProgress } = {}) {
    const token = ++this.loadToken;
    const check = () => { if (token !== this.loadToken) throw new DOMException('Reemplazado', 'AbortError'); };
    this.onStatus({ text: 'Leyendo datos del auto…', progress: 0 });
    const detail = await fetchJSON(`/api/car/${encodeURIComponent(id)}`);
    check();
    const skins = detail.skins || [];
    const skin = skins.find((s) => s.id === skinId) ? skinId : (skins[0] ? skins[0].id : null);
    const { model, geoms, textures } = await this.loadModel('car', id, {
      skin,
      onProgress: (a, b) => {
        const f = b ? a / b : 0;
        this.onStatus({ text: `Descargando geometría… ${(a / 1048576).toFixed(1)} MB`, progress: f * 0.5 });
        if (onProgress) onProgress(f);
      },
    });
    if (token !== this.loadToken) {
      geoms.forEach((g) => g && g.dispose());
      textures.dispose();
      check();
    }
    this.onStatus({ text: 'Preparando el modelo…', progress: 0.5 });
    // Se quita el auto anterior
    this.disposeModel(this.car);
    this.car = null;
    this.clearAmbientShadows();

    const data = detail.data || {};
    const mirrors = new Set((data.mirrors || []).map((x) => x.toLowerCase()));
    const built = this.buildModel(model, geoms, textures, { mirrors, casterLayer: LAYER_CAR, orderBase: 100000 });
    built.id = id;
    built.detail = detail;
    built.skin = skin;
    built.textures = textures;
    this.carRoot.matrix.identity();
    this.carRoot.add(built.root);
    this.carRoot.updateMatrixWorld(true);
    this.car = built;

    // Interruptores por defecto de CM
    const hide = (name) => (built.byName.get(name) || []).forEach((o) => { o.visible = false; });
    if (built.byName.has('COCKPIT_HR')) hide('COCKPIT_LR');
    if (built.byName.has('CINTURE_OFF')) hide('CINTURE_ON');
    for (const b of data.blurred || []) if (b.minSpeed > 0) hide(b.name);

    this.adjustPosition(built);
    this.buildAmbientShadows(built, detail, data);
    this.updateShadows();

    this.onStatus({ text: 'Compilando sombreadores…', progress: 0.55 });
    try {
      await this.renderer.compileAsync(this.scene, this.camera);
    } catch (e) {
      console.warn('compileAsync', e);
    }
    check();
    this.dirty = true;
    this.onStatus({ text: 'Cargando texturas…', progress: 0.6 });
    textures.onProgress = (done, total) => {
      if (token !== this.loadToken) return;
      this.texturesPending = total - done;
      this.onStatus({
        text: done < total ? `Texturas ${done} de ${total}` : '',
        progress: done < total ? 0.6 + 0.4 * (done / Math.max(1, total)) : 1,
        textures: [done, total],
      });
    };
    await textures.loadAll();
    return { detail, skin };
  }

  async setSkin(skinId) {
    const car = this.car;
    if (!car || car.skin === skinId) return;
    const infos = await fetchJSON(`/api/car/${encodeURIComponent(car.id)}/textures?skin=${encodeURIComponent(skinId)}`);
    if (this.car !== car) return;
    car.skin = skinId;
    car.textures.setInfos(infos, skinId);
    await car.textures.loadAll();
  }

  adjustPosition(built) {
    const one = (name) => (built.byName.get(name) || [])[0];
    const lf = one('WHEEL_LF');
    const rf = one('WHEEL_RF');
    const lr = one('WHEEL_LR');
    const rr = one('WHEEL_RR');
    const m = new THREE.Matrix4();
    let done = false;
    if (lf && rf && lr && rr) {
      const bLf = this.preciseBox(lf);
      const bRf = this.preciseBox(rf);
      const bLr = this.preciseBox(lr);
      const bRr = this.preciseBox(rr);
      if (![bLf, bRf, bLr, bRr].some((b) => b.isEmpty())) {
        const y1 = Math.min(bLf.min.y, bRf.min.y) - 0.001;
        const y2 = Math.min(bLr.min.y, bRr.min.y) - 0.001;
        const x1 = bLf.getCenter(new THREE.Vector3()).z;
        const x2 = -bLr.getCenter(new THREE.Vector3()).z;
        const xSum = x1 + x2;
        if (xSum >= 0.01) {
          const y = y2 + x2 * (y1 - y2) / xSum;
          const angle = Math.atan2(y1 - y2, xSum);
          m.makeTranslation(0, -y, 0).multiply(new THREE.Matrix4().makeRotationX(angle));
          done = true;
        }
      }
    }
    if (!done) {
      const box = this.visibleBox(built.root);
      m.makeTranslation(0, box.isEmpty() ? 0 : -box.min.y, 0);
    }
    this.carRoot.matrix.copy(m);
    this.carRoot.matrixWorldNeedsUpdate = true;
    this.carRoot.updateMatrixWorld(true);
    this.carBox = this.visibleBox(this.carRoot);
  }

  clearAmbientShadows() {
    for (const c of [...this.shadowRoot.children]) {
      this.shadowRoot.remove(c);
      c.material.uniforms.tShadow.value?.dispose();
      c.material.dispose();
    }
  }

  buildAmbientShadows(built, detail, data) {
    const list = new Set((detail.shadows || []).map((x) => x.toLowerCase()));
    const opacity = this.preset ? this.preset.carShadowsOpacity ?? 1 : 1;
    const sunFactor = this.preset ? Math.min(1, luminance(this.preset.lightColor) * 1.5) : 0;
    const base = `/api/car/${encodeURIComponent(built.id)}/file/`;
    const add = (file, sx, sz, x, z) => {
      if (!list.has(file)) return;
      const mat = new THREE.ShaderMaterial({
        uniforms: Object.assign({}, this.G, {
          tShadow: { value: null }, uOpacity: { value: opacity }, uSunFactor: { value: sunFactor },
        }),
        vertexShader: AMB_VS,
        fragmentShader: AMB_FS,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -8,
      });
      mat.blending = THREE.NormalBlending;
      const mesh = new THREE.Mesh(this.quad, mat);
      mesh.scale.set(sx, 1, sz);
      mesh.position.set(x, 0, z);
      mesh.renderOrder = -10;
      mesh.visible = false;
      this.shadowRoot.add(mesh);
      new THREE.TextureLoader().load(base + file, (tex) => {
        if (!mesh.parent) { tex.dispose(); return; }
        tex.flipY = false;
        tex.colorSpace = THREE.NoColorSpace;
        tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
        tex.anisotropy = this.caps.anisotropy;
        tex.needsUpdate = true;
        mat.uniforms.tShadow.value = tex;
        mesh.visible = true;
        this.dirty = true;
      });
    };
    let w = data.bodyShadow ? data.bodyShadow[0] : 0;
    let l = data.bodyShadow ? data.bodyShadow[1] : 0;
    if (!(w > 0 && l > 0)) {
      const b = this.visibleBox(built.root);
      w = Math.max(-b.min.x, b.max.x) * 1.1;
      l = Math.max(-b.min.z, b.max.z) * 1.1;
    }
    add('body_shadow.png', w, l, 0, 0);
    const wheels = ['WHEEL_LF', 'WHEEL_RF', 'WHEEL_LR', 'WHEEL_RR'];
    wheels.forEach((name, i) => {
      const node = (built.byName.get(name) || [])[0];
      if (!node) return;
      const p = new THREE.Vector3().setFromMatrixPosition(node.matrixWorld);
      add(`tyre_${i}_shadow.png`, 0.3, 0.3, p.x, p.z);
    });
  }

  // ---------------------------------------------------------------- sombras
  updateShadows() {
    const r = this.renderer;
    const p = this.preset || {};
    const G = this.G;
    const prevTarget = r.getRenderTarget();
    const prevClear = r.getClearColor(new THREE.Color());
    const prevAlpha = r.getClearAlpha();
    this.scene.updateMatrixWorld(true);
    const carBox = this.car ? this.visibleBox(this.carRoot) : new THREE.Box3(new THREE.Vector3(-1, 0, -2), new THREE.Vector3(1, 1.3, 2));
    const carSphere = carBox.getBoundingSphere(new THREE.Sphere());
    const roomBox = this.showroom ? this.visibleBox(this.showroom.root) : null;
    const roomRadius = roomBox && !roomBox.isEmpty() ? roomBox.getBoundingSphere(new THREE.Sphere()).radius : 0;
    const casters = (1 << LAYER_CAR) | (1 << LAYER_SHOWROOM);

    // Sol: mapa fino alrededor del auto y mapa grueso para el resto del showroom
    if (p.shadows) {
      if (!this.sunMaps) {
        const make = (size) => {
          const rt = new THREE.WebGLRenderTarget(size, size, {
            format: THREE.RedFormat, type: THREE.UnsignedByteType, depthBuffer: true,
            depthTexture: new THREE.DepthTexture(size, size, THREE.UnsignedIntType),
          });
          return rt;
        };
        this.sunMaps = {
          fine: make(this.q.sunFine),
          coarse: make(this.q.sunCoarse),
          material: new THREE.MeshBasicMaterial({ side: THREE.BackSide, colorWrite: false }),
        };
      }
      const dir = G.uSunDir.value;
      const depth = Math.max(roomRadius, carSphere.radius) * 2 + 10;
      const renderSun = (rt, center, half, matrix, info) => {
        const cam = new THREE.OrthographicCamera(-half, half, half, -half, 0, depth * 2);
        cam.position.copy(center).addScaledVector(dir, depth);
        cam.up.set(0, 1, 0);
        if (Math.abs(dir.y) > 0.99) cam.up.set(0, 0, 1);
        cam.lookAt(center);
        cam.updateMatrixWorld(true);
        cam.updateProjectionMatrix();
        cam.layers.mask = casters;
        this.scene.overrideMaterial = this.sunMaps.material;
        r.setRenderTarget(rt);
        r.setClearColor(0xffffff, 1);
        r.clear(true, true, false);
        r.render(this.scene, cam);
        this.scene.overrideMaterial = null;
        matrix.copy(BIAS).multiply(cam.projectionMatrix).multiply(cam.matrixWorldInverse);
        info.set(1 / rt.width, half * 2, depth * 2, 1);
      };
      const half = carSphere.radius * 1.08 + 0.3;
      renderSun(this.sunMaps.fine, carSphere.center, half, G.uSunFineMatrix.value, G.uSunFineInfo.value);
      G.uSunFine.value = this.sunMaps.fine.depthTexture;
      if (roomRadius > half) {
        const coarseHalf = Math.min(roomRadius, 25);
        const center = new THREE.Vector3(carSphere.center.x, 0, carSphere.center.z);
        renderSun(this.sunMaps.coarse, center, coarseHalf, G.uSunCoarseMatrix.value, G.uSunCoarseInfo.value);
        G.uSunCoarse.value = this.sunMaps.coarse.depthTexture;
      } else {
        G.uSunCoarseInfo.value.set(0, 0, 0, 0);
      }
    } else {
      G.uSunFineInfo.value.set(0, 0, 0, 0);
      G.uSunCoarseInfo.value.set(0, 0, 0, 0);
    }

    // Luces puntuales con sombra: cubo con la distancia a la luz
    if (!this.distMaterial) {
      this.distMaterial = new THREE.ShaderMaterial({
        uniforms: { uLightPos: { value: new THREE.Vector3() }, uFar: { value: 1 } },
        vertexShader: DIST_VS,
        fragmentShader: DIST_FS,
        side: THREE.FrontSide,
      });
    }
    for (const l of this.lights) {
      if (l.shadowIndex < 0) continue;
      let ps = this.pointShadows[l.shadowIndex];
      if (!ps) {
        const rt = new THREE.WebGLCubeRenderTarget(l.shadowSize, {
          type: THREE.UnsignedByteType, generateMipmaps: false,
          minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true,
        });
        const cam = new THREE.CubeCamera(0.02, Math.max(0.1, l.range), rt);
        cam.children.forEach((c) => { c.layers.mask = casters; });
        cam.position.fromArray(l.pos);
        cam.updateMatrixWorld(true);
        ps = this.pointShadows[l.shadowIndex] = { rt, cam };
        G['uPointShadow' + l.shadowIndex].value = rt.texture;
      }
      this.distMaterial.uniforms.uLightPos.value.fromArray(l.pos);
      this.distMaterial.uniforms.uFar.value = l.range;
      this.scene.overrideMaterial = this.distMaterial;
      r.setClearColor(0xffffff, 1);
      ps.cam.update(r, this.scene);
      this.scene.overrideMaterial = null;
    }
    r.setRenderTarget(prevTarget);
    r.setClearColor(prevClear, prevAlpha);
    this.dirty = true;
  }

  // ---------------------------------------------------------------- dibujo
  constrainCamera() {
    const c = this.controls;
    const t = c.target;
    t.y = THREE.MathUtils.clamp(t.y, 0.05, 2.5);
    t.x = THREE.MathUtils.clamp(t.x, -5, 5);
    t.z = THREE.MathUtils.clamp(t.z, -6, 6);
    const dist = this.camera.position.distanceTo(t);
    // No bajar del piso: el ángulo polar máximo depende de la distancia
    const s = THREE.MathUtils.clamp((t.y - 0.04) / Math.max(dist, 0.01), -1, 1);
    c.maxPolarAngle = Math.PI / 2 + Math.asin(s);
  }

  updateLods() {
    if (!this.lodMeshes.length) return;
    const v = new THREE.Vector3();
    for (const m of this.lodMeshes) {
      if (!m.userData.enabled) continue;
      const bb = m.geometry.boundingBox;
      if (!bb) continue;
      bb.getCenter(v).applyMatrix4(m.matrixWorld);
      const d = v.distanceToSquared(this.camera.position);
      const [a, b] = m.userData.lod;
      m.visible = d >= a && d <= b;
    }
  }

  loop() {
    requestAnimationFrame(this.loop);
    if (this.lost) return;
    this.constrainCamera();
    if (this.controls.update()) this.dirty = true;
    if (!this.dirty) return;
    this.dirty = false;
    this.renderFrame();
  }

  renderFrame() {
    const r = this.renderer;
    this.updateLods();
    if (this.ao && this.G.uUseAo.value > 0) this.ao.render(this.scene, this.camera, LAYER_OPAQUE);
    r.setRenderTarget(this.post.sceneRT);
    r.setClearColor(this.bgColor, 1);
    r.render(this.scene, this.camera);
    this.post.finish();
  }
}
