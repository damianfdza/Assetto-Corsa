// Descarga de modelos y texturas desde el servidor local.
// Las texturas se piden en el mejor formato que soporte el navegador:
//   ctex: bloques BCn originales con sus mipmaps (sin recomprimir, idéntico al juego)
//   webp: sin pérdida; el navegador genera los mipmaps
//   raw:  RGBA8 con gzip, si el navegador pierde el color bajo alfa 0 al decodificar WebP
import * as THREE from 'three';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function errorFrom(res) {
  let msg = `HTTP ${res.status}`;
  try {
    const j = await res.json();
    if (j && j.error) msg = j.error;
  } catch (e) { /* sin cuerpo JSON */ }
  return new HttpError(res.status, msg);
}

export async function fetchJSON(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw await errorFrom(res);
  return res.json();
}

// Descarga binaria con progreso. total: bytes esperados ya descomprimidos (si se conocen).
export async function fetchBuffer(url, { signal, total = 0, onProgress } = {}) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw await errorFrom(res);
  if (!res.body || !res.body.getReader) {
    const b = await res.arrayBuffer();
    if (onProgress) onProgress(b.byteLength, b.byteLength);
    return b;
  }
  const reader = res.body.getReader();
  let out = total > 0 ? new Uint8Array(total) : new Uint8Array(1 << 20);
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (got + value.length > out.length) {
      const bigger = new Uint8Array(Math.max(out.length * 2, got + value.length));
      bigger.set(out.subarray(0, got));
      out = bigger;
    }
    out.set(value, got);
    got += value.length;
    if (onProgress) onProgress(got, total);
  }
  return got === out.length ? out.buffer : out.slice(0, got).buffer;
}

// ------------------------------------------------------------------ geometría
// Cada vértice: posición (3), normal (3), uv (2), tangente (3) = 11 floats.
export function buildGeometries(model, buffer) {
  return model.meshes.map((m) => {
    if (!m.vc || !m.ic) return null;
    const f32 = new Float32Array(buffer, m.v, m.vc * 11);
    const ib = new THREE.InterleavedBuffer(f32, 11);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.InterleavedBufferAttribute(ib, 3, 0));
    g.setAttribute('normal', new THREE.InterleavedBufferAttribute(ib, 3, 3));
    g.setAttribute('uv', new THREE.InterleavedBufferAttribute(ib, 2, 6));
    g.setAttribute('kTangent', new THREE.InterleavedBufferAttribute(ib, 3, 8));
    g.setIndex(new THREE.BufferAttribute(new Uint16Array(buffer, m.i, m.ic), 1));
    if (m.min && m.max) {
      const min = new THREE.Vector3().fromArray(m.min);
      const max = new THREE.Vector3().fromArray(m.max);
      g.boundingBox = new THREE.Box3(min, max);
      g.boundingSphere = new THREE.Sphere(min.clone().add(max).multiplyScalar(0.5), min.distanceTo(max) * 0.5);
    }
    return g;
  });
}

// ------------------------------------------------------------------ capacidades
export function textureCaps(renderer) {
  const ext = renderer.extensions;
  const s3tc = ext.has('WEBGL_compressed_texture_s3tc');
  const rgtc = ext.has('EXT_texture_compression_rgtc');
  const bptc = ext.has('EXT_texture_compression_bptc');
  return {
    formats: { BC1: s3tc, BC2: s3tc, BC3: s3tc, BC4: rgtc, BC5: rgtc, BC7: bptc },
    maxSize: renderer.capabilities.maxTextureSize,
    anisotropy: Math.min(16, renderer.capabilities.getMaxAnisotropy()),
  };
}

const BC_FORMATS = {
  BC1: THREE.RGBA_S3TC_DXT1_Format,
  BC2: THREE.RGBA_S3TC_DXT3_Format,
  BC3: THREE.RGBA_S3TC_DXT5_Format,
  BC4: THREE.RED_RGTC1_Format,
  BC5: THREE.RED_GREEN_RGTC2_Format,
  BC7: THREE.RGBA_BPTC_Format,
};

// Comprueba si el navegador conserva el color de los píxeles con alfa 0 al decodificar WebP.
// Assetto Corsa guarda máscaras en el alfa y el color debajo debe quedar intacto.
export async function checkWebpAlpha(renderer) {
  if (typeof createImageBitmap !== 'function') return false;
  const gl = renderer.getContext();
  let tex = null;
  let fb = null;
  try {
    const res = await fetch('img/alpha_probe.webp');
    if (!res.ok) return false;
    const bmp = await createImageBitmap(await res.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
    if (bmp.close) bmp.close();
    fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const px = new Uint8Array(8);
    gl.readPixels(0, 0, 2, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const near = (a, b) => Math.abs(a - b) <= 2;
    return near(px[0], 200) && near(px[1], 100) && near(px[2], 50) && px[3] === 0
      && near(px[4], 10) && near(px[5], 20) && near(px[6], 30) && px[7] === 255;
  } catch (e) {
    return false;
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (fb) gl.deleteFramebuffer(fb);
    if (tex) gl.deleteTexture(tex);
    renderer.resetState();
  }
}

function solid(r, g, b, a) {
  const t = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.colorSpace = THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.needsUpdate = true;
  return t;
}

// Sin textura: igual que CM (recurso nulo = 0,0,0,0)
export const MISSING = solid(0, 0, 0, 0);
// Mientras carga: valores neutros por tipo de ranura
const PENDING = {
  txDiffuse: solid(128, 128, 128, 255),
  txNormal: solid(128, 128, 255, 255),
  txMaps: solid(255, 255, 255, 255),
  txDetail: solid(255, 255, 255, 255),
  txNormalDetail: solid(128, 128, 128, 128),
};
const SLOT_PRIORITY = { txDiffuse: 0, txMaps: 1, txNormal: 2, txDetail: 3, txNormalDetail: 4 };

function parseCtex(buf) {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'CTEX') throw new Error('ctex inválido');
  const hlen = dv.getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 12, hlen)));
  let off = 12 + hlen;
  const mipmaps = header.levels.map(([w, h, len]) => {
    const data = new Uint8Array(buf, off, len);
    off += len;
    return { data, width: w, height: h };
  });
  return { fmt: header.fmt, width: header.w, height: header.h, mipmaps };
}

// Texturas de un modelo (auto o showroom). Cada ranura usada por los materiales recibe un objeto
// uniform compartido { value }; al llegar la textura se cambia value y todos los materiales la ven.
export class ModelTextures {
  constructor({ renderer, caps, base, alphaSafe, maxSize, onChange, onProgress }) {
    this.renderer = renderer;
    this.caps = caps;
    this.base = base;              // p. ej. /api/car/<id>
    this.alphaSafe = alphaSafe;
    this.maxSize = maxSize;
    this.onChange = onChange || (() => {});
    this.onProgress = onProgress || (() => {});
    this.infos = new Map();        // nombre en minúsculas -> info
    this.slots = new Map();        // 'nombre|ranura' -> uniform
    this.entries = new Map();      // nombre en minúsculas -> { url, tex, loading }
    this.skin = null;
    this.generation = 0;
    this.controller = new AbortController();
    this.queue = [];
    this.active = 0;
    this.concurrency = 6;
    this.total = 0;
    this.done = 0;
    this.failed = 0;
  }

  setInfos(list, skin) {
    this.infos.clear();
    for (const info of list) this.infos.set(info.name.toLowerCase(), info);
    this.skin = skin || null;
  }

  // Uniform para una ranura de material
  uniform(name, slot) {
    if (!name) return { value: MISSING };
    const lname = name.toLowerCase();
    if (!this.infos.has(lname)) return { value: MISSING };
    const key = lname + '|' + slot;
    let u = this.slots.get(key);
    if (!u) {
      const entry = this.entries.get(lname);
      u = { value: entry && entry.tex ? entry.tex : (PENDING[slot] || PENDING.txDiffuse), slot, name: lname };
      this.slots.set(key, u);
    }
    return u;
  }

  pickFormat(info) {
    const max = Math.min(this.maxSize, this.caps.maxSize);
    // Bloques BCn originales con los mipmaps del DDS, como los usa CM. Hace falta que exista un
    // nivel que quepa en el tamaño máximo (si no, el servidor reduce la imagen y se envía WebP).
    if (info.kind === 'dds' && this.caps.formats[info.fmt] && info.w % 4 === 0 && info.h % 4 === 0) {
      let i = 0;
      while (i < (info.mips || 1) && Math.max(info.w >> i, info.h >> i) > max) i++;
      if (i < (info.mips || 1) && (info.w >> i) % 4 === 0 && (info.h >> i) % 4 === 0) return { f: 'ctex', max };
    }
    // BC1 guarda negro bajo alfa 0, así que no pierde nada aunque el navegador premultiplique
    if (!info.alpha || this.alphaSafe || info.fmt === 'BC1') return { f: 'webp', max };
    return { f: 'raw', max: Math.min(max, 4096) };
  }

  urlFor(info) {
    const { f, max } = this.pickFormat(info);
    let url = `${this.base}/tex?name=${encodeURIComponent(info.name)}&f=${f}&max=${max}`;
    if (info.skin && this.skin) url += `&skin=${encodeURIComponent(this.skin)}`;
    return { url, f };
  }

  // Carga (o recarga si cambió el skin o la calidad) todas las texturas usadas
  loadAll() {
    const gen = ++this.generation;
    const used = new Map();
    for (const u of this.slots.values()) {
      const prev = used.get(u.name);
      const p = SLOT_PRIORITY[u.slot] ?? 5;
      if (prev === undefined || p < prev) used.set(u.name, p);
    }
    const jobs = [];
    for (const [lname, prio] of used) {
      const info = this.infos.get(lname);
      if (!info) continue;
      const { url, f } = this.urlFor(info);
      const entry = this.entries.get(lname);
      if (entry && (entry.loading === url || (!entry.loading && entry.url === url && entry.tex))) continue;
      const bytes = (info.w || 1) * (info.h || 1);
      jobs.push({ lname, info, url, f, prio, bytes, gen });
    }
    jobs.sort((a, b) => (a.prio - b.prio) || (a.bytes - b.bytes));
    this.queue = jobs;
    this.total = jobs.length;
    this.done = 0;
    this.failed = 0;
    this.onProgress(this.done, this.total);
    for (const j of jobs) {
      const e = this.entries.get(j.lname) || {};
      e.loading = j.url;
      this.entries.set(j.lname, e);
    }
    this.pump();
    return new Promise((resolve) => {
      this._resolveAll = resolve;
      if (!jobs.length) resolve();
    });
  }

  pump() {
    while (this.active < this.concurrency && this.queue.length) {
      const job = this.queue.shift();
      this.active++;
      this.loadOne(job).catch((e) => {
        if (e.name !== 'AbortError') {
          console.warn('Textura', job.info.name, e.message);
          this.failed++;
          if (this.entries.get(job.lname)?.loading === job.url) this.assign(job.lname, MISSING, job.url, true);
        }
      }).finally(() => {
        this.active--;
        if (job.gen === this.generation) {
          this.done++;
          this.onProgress(this.done, this.total);
          if (this.done >= this.total && this._resolveAll) this._resolveAll();
        }
        this.pump();
      });
    }
  }

  async loadOne(job) {
    const signal = this.controller.signal;
    const res = await fetch(job.url, { signal });
    if (!res.ok) throw await errorFrom(res);
    let tex;
    if (job.f === 'ctex') {
      const parsed = parseCtex(await res.arrayBuffer());
      tex = new THREE.CompressedTexture(parsed.mipmaps, parsed.width, parsed.height, BC_FORMATS[parsed.fmt]);
      tex.minFilter = parsed.mipmaps.length > 1 ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
      tex.generateMipmaps = false;
    } else if (job.f === 'raw') {
      const buf = await res.arrayBuffer();
      const dv = new DataView(buf);
      const w = dv.getUint32(4, true);
      const h = dv.getUint32(8, true);
      tex = new THREE.DataTexture(new Uint8Array(buf, 12, w * h * 4), w, h, THREE.RGBAFormat, THREE.UnsignedByteType);
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.unpackAlignment = 4;
      tex.onUpdate = () => { tex.image = { data: null, width: w, height: h }; };
    } else {
      const blob = await res.blob();
      let bmp;
      try {
        bmp = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      } catch (e) {
        bmp = await createImageBitmap(blob);
      }
      tex = new THREE.Texture(bmp);
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.onUpdate = () => { if (bmp.close) bmp.close(); };
    }
    if (signal.aborted || this.entries.get(job.lname)?.loading !== job.url) {
      tex.dispose();
      return;
    }
    tex.flipY = false;
    tex.premultiplyAlpha = false;
    tex.colorSpace = THREE.NoColorSpace;
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = this.caps.anisotropy;
    tex.name = job.info.name;
    tex.needsUpdate = true;
    this.assign(job.lname, tex, job.url, false);
  }

  assign(lname, tex, url, missing) {
    const entry = this.entries.get(lname) || {};
    const old = entry.tex;
    entry.tex = tex;
    entry.url = url;
    entry.loading = null;
    entry.missing = missing;
    this.entries.set(lname, entry);
    for (const u of this.slots.values()) {
      if (u.name === lname) u.value = tex;
    }
    if (old && old !== tex && old !== MISSING) old.dispose();
    this.onChange();
  }

  dispose() {
    this.controller.abort();
    this.queue = [];
    for (const e of this.entries.values()) {
      if (e.tex && e.tex !== MISSING) e.tex.dispose();
    }
    this.entries.clear();
    this.slots.clear();
  }
}
