// Interfaz del showroom: lista de autos, skins, ajustes y estado de carga.
import { Viewer, QUALITY, isMobile } from './viewer.js';
import { fetchJSON } from './loader.js';

const $ = (id) => document.getElementById(id);
const mobile = isMobile();
const params = new URLSearchParams(location.search);
const quality = QUALITY[localStorage.getItem('acsw.quality')] ? localStorage.getItem('acsw.quality') : (mobile ? 'alta' : 'maxima');

const state = { cars: [], byId: new Map(), carId: null, skin: null, detail: null, brand: '', filter: '', hashLock: false };
let viewer = null;

// ------------------------------------------------------------------ estado y errores
let statusTimer = 0;
function setStatus({ text, progress, error } = {}) {
  if (error) {
    showError(error);
    return;
  }
  const box = $('status');
  clearTimeout(statusTimer);
  if (!text) {
    $('status-bar').style.width = '100%';
    statusTimer = setTimeout(() => { box.hidden = true; }, 250);
    return;
  }
  box.hidden = false;
  $('status-text').textContent = text;
  $('status-bar').style.width = `${Math.round(Math.max(0, Math.min(1, progress || 0)) * 100)}%`;
}

function showError(msg) {
  const e = $('error');
  e.textContent = msg + '\n\n(Toque para cerrar)';
  e.hidden = false;
  $('status').hidden = true;
}
$('error').addEventListener('click', () => { $('error').hidden = true; });

// ------------------------------------------------------------------ utilidades
const norm = (s) => (s || '').toString().normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const enc = encodeURIComponent;

function el(tag, props = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v);
  }
  for (const c of children) e.append(c);
  return e;
}

function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  return { car: h.get('car'), skin: h.get('skin') };
}

function writeHash(car, skin) {
  const h = new URLSearchParams();
  if (car) h.set('car', car);
  if (skin) h.set('skin', skin);
  state.hashLock = true;
  history.replaceState(null, '', `${location.pathname}${location.search}#${h.toString()}`);
  state.hashLock = false;
  if (car) localStorage.setItem('acsw.car', car);
  if (car && skin) localStorage.setItem('acsw.skin.' + car, skin);
}

// ------------------------------------------------------------------ panel de autos
function openPanel() {
  $('panel').hidden = false;
  $('settings').hidden = true;
  if (!mobile) $('search').focus();
  const active = $('car-list').querySelector('li.active');
  if (active) active.scrollIntoView({ block: 'center' });
}
function closePanel() { $('panel').hidden = true; }

function renderBrands() {
  const counts = new Map();
  for (const c of state.cars) counts.set(c.brand || 'Otros', (counts.get(c.brand || 'Otros') || 0) + 1);
  const brands = [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0], 'es'));
  const box = $('brands');
  box.innerHTML = '';
  const chip = (label, value) => el('button', {
    class: 'chip' + (state.brand === value ? ' active' : ''),
    text: label,
    onclick: () => { state.brand = state.brand === value ? '' : value; renderBrands(); renderCarList(); },
  });
  box.append(chip(`Todas (${state.cars.length})`, ''));
  for (const [b, n] of brands) box.append(chip(`${b} (${n})`, b));
}

function renderCarList() {
  const q = norm(state.filter).split(/\s+/).filter(Boolean);
  const list = $('car-list');
  list.innerHTML = '';
  let shown = 0;
  const frag = document.createDocumentFragment();
  for (const c of state.cars) {
    if (state.brand && (c.brand || 'Otros') !== state.brand) continue;
    if (q.length) {
      const hay = norm([c.name, c.brand, c.id, c.cls, c.year, ...(c.tags || [])].join(' '));
      if (!q.every((w) => hay.includes(w))) continue;
    }
    shown++;
    const skin = (c.skins || [])[0];
    const img = el('img', { alt: '', loading: 'lazy', decoding: 'async' });
    if (skin) img.src = `/api/car/${enc(c.id)}/skin/${enc(skin)}/preview?w=240`;
    img.onerror = () => { img.style.visibility = 'hidden'; };
    const meta = [c.brand, c.year, c.cls].filter(Boolean).join(' · ');
    const li = el('li', {
      class: (c.id === state.carId ? 'active' : '') + (c.hasModel ? '' : ' nomodel'),
      title: c.id,
      onclick: () => selectCar(c.id),
    }, [img, el('div', { class: 't' }, [el('div', { class: 'n', text: c.name || c.id }), el('div', { class: 'm', text: meta })])]);
    li.dataset.id = c.id;
    frag.append(li);
  }
  list.append(frag);
  $('count').textContent = `${shown} de ${state.cars.length} autos`;
}

// ------------------------------------------------------------------ auto y skins
function setTitle(car, detail) {
  $('car-name').textContent = (detail && detail.name) || (car && car.name) || '';
  const specs = (detail && detail.specs) || {};
  const parts = [];
  const brand = (detail && detail.brand) || (car && car.brand);
  const year = (detail && detail.year) || (car && car.year);
  if (brand) parts.push(brand);
  if (year) parts.push(year);
  for (const k of ['bhp', 'weight', 'topspeed']) {
    const v = specs[k];
    if (v && !/^-+/.test(v.toString().trim())) parts.push(v);
  }
  $('car-sub').textContent = parts.join(' · ');
  const badge = $('car-badge');
  if (detail && detail.badge) {
    badge.src = `/api/car/${enc(detail.id)}/badge`;
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
  document.title = `${(detail && detail.name) || (car && car.name) || 'Showroom'} · Showroom AC`;
}

function renderSkins(detail, active) {
  const box = $('skins');
  box.innerHTML = '';
  const skins = detail.skins || [];
  if (skins.length < 2) {
    box.hidden = true;
    return;
  }
  for (const s of skins) {
    const img = el('img', { alt: '', loading: 'lazy', decoding: 'async' });
    if (s.preview) img.src = `/api/car/${enc(detail.id)}/skin/${enc(s.id)}/preview?w=264`;
    const label = [s.number ? `#${s.number}` : '', s.name || s.id].filter(Boolean).join(' ');
    const b = el('button', {
      class: 'skin' + (s.id === active ? ' active' : ''),
      title: [s.name || s.id, s.driver, s.team].filter(Boolean).join(' · '),
      onclick: () => selectSkin(s.id),
    }, [img, el('span', { text: label })]);
    b.dataset.id = s.id;
    box.append(b);
  }
  box.hidden = false;
  const act = box.querySelector('.skin.active');
  if (act) act.scrollIntoView({ inline: 'center', block: 'nearest' });
}

async function selectSkin(id) {
  if (!viewer || !state.detail || id === state.skin) return;
  state.skin = id;
  for (const b of $('skins').children) b.classList.toggle('active', b.dataset.id === id);
  writeHash(state.carId, id);
  try {
    await viewer.setSkin(id);
  } catch (e) {
    if (e.name !== 'AbortError') showError('No se pudo cambiar el skin: ' + e.message);
  }
}

async function selectCar(id, skin) {
  if (!viewer) return;
  if (mobile || !skin) closePanel();
  const car = state.byId.get(id);
  state.carId = id;
  state.detail = null;
  for (const li of $('car-list').children) li.classList.toggle('active', li.dataset.id === id);
  setTitle(car, null);
  $('skins').hidden = true;
  skin = skin || localStorage.getItem('acsw.skin.' + id) || null;
  writeHash(id, skin);
  try {
    let shownSkins = false;
    const done = viewer.loadCar(id, skin, {
      onProgress: () => {},
    });
    // El título y los skins se muestran apenas se conocen los datos del auto
    const detail = await fetchJSON(`/api/car/${enc(id)}`);
    if (state.carId !== id) return;
    const realSkin = (detail.skins || []).find((s) => s.id === skin) ? skin : ((detail.skins || [])[0] || {}).id;
    state.detail = detail;
    state.skin = realSkin;
    setTitle(car, detail);
    renderSkins(detail, realSkin);
    shownSkins = true;
    writeHash(id, realSkin);
    await done;
    if (!shownSkins && state.carId === id) renderSkins(detail, realSkin);
  } catch (e) {
    if (e.name === 'AbortError') return;
    console.error(e);
    if (state.carId === id) showError(`No se pudo abrir ${car ? car.name : id}:\n${e.message}`);
  }
}

// ------------------------------------------------------------------ ajustes
function setupSettings(info) {
  const sel = $('sel-quality');
  sel.value = quality;
  sel.addEventListener('change', () => {
    localStorage.setItem('acsw.quality', sel.value);
    location.reload();
  });
  const ps = $('sel-preset');
  const presets = info.presets || [];
  if (presets.length < 2) $('lbl-preset').hidden = true;
  for (const p of presets) ps.append(el('option', { value: p, text: p }));
  ps.value = state.preset;
  ps.addEventListener('change', () => {
    localStorage.setItem('acsw.preset', ps.value);
    const u = new URL(location.href);
    u.searchParams.delete('preset');
    location.replace(u.toString());
  });
  const vi = viewer.info();
  $('gpu-info').textContent = [
    'WebGL 2',
    vi.hdr ? 'HDR' : 'sin HDR',
    vi.samples ? `MSAA ${vi.samples}x` : 'sin MSAA',
    vi.bc.length ? `texturas comprimidas ${vi.bc.join(', ')}` : 'sin texturas comprimidas',
    `máx. ${vi.maxTexture} px`,
    vi.alphaSafe ? 'WebP con alfa' : 'RGBA sin comprimir para alfa',
    vi.ao ? `oclusión ambiental ${vi.ao}` : 'sin oclusión ambiental',
  ].join(' · ');
  const lan = (info.lan || []).map((ip) => `http://${ip}:${info.port}`);
  $('lan-info').textContent = lan.length ? `Desde el celular u otro equipo: ${lan.join('  ')}` : '';
  $('btn-settings').addEventListener('click', () => {
    $('settings').hidden = !$('settings').hidden;
  });
}

// ------------------------------------------------------------------ inicio
async function main() {
  $('btn-cars').addEventListener('click', () => ($('panel').hidden ? openPanel() : closePanel()));
  $('btn-close').addEventListener('click', closePanel);
  $('btn-home').addEventListener('click', () => viewer && viewer.resetCamera());
  $('btn-full').addEventListener('click', () => {
    const d = document;
    if (d.fullscreenElement || d.webkitFullscreenElement) (d.exitFullscreen || d.webkitExitFullscreen).call(d);
    else {
      const e = d.documentElement;
      (e.requestFullscreen || e.webkitRequestFullscreen || (() => {})).call(e);
    }
  });
  let searchTimer = 0;
  $('search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.filter = $('search').value; renderCarList(); }, 120);
  });
  $('search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = $('car-list').querySelector('li');
      if (first) selectCar(first.dataset.id);
    }
  });
  window.addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT')) {
      if (e.key === 'Escape') closePanel();
      return;
    }
    if (e.key === 'Escape') { closePanel(); $('settings').hidden = true; }
    if (e.key === 'r' || e.key === 'R') viewer && viewer.resetCamera();
    if (e.key === 'a' || e.key === 'A') openPanel();
  });
  $('view').addEventListener('pointerdown', () => { $('settings').hidden = true; if (mobile) closePanel(); });

  try {
    viewer = new Viewer($('view'), { quality, mobile, onStatus: setStatus });
    window.acsw = { viewer, state };
  } catch (e) {
    showError('Este navegador no puede mostrar gráficos 3D (WebGL 2).\nActualice el navegador o pruebe con Chrome, Edge o Brave.');
    return;
  }

  setStatus({ text: 'Conectando con el servidor…', progress: 0 });
  let info;
  try {
    info = await fetchJSON('/api/info');
  } catch (e) {
    showError('No hay conexión con el servidor del showroom.\n¿Está abierta la ventana del servidor en el equipo?');
    return;
  }
  if (!info.acFound) showError(`No se encontró la carpeta de Assetto Corsa:\n${info.acRoot}\nRevise config.json en el servidor.`);
  const wanted = params.get('preset') || localStorage.getItem('acsw.preset');
  state.preset = (info.presets || []).includes(wanted) ? wanted : info.defaultPreset;

  const carsPromise = fetchJSON('/api/cars').catch((e) => { showError('No se pudo leer la lista de autos: ' + e.message); return []; });
  let preset = null;
  if (state.preset) {
    try {
      setStatus({ text: `Preparando el preset ${state.preset}…`, progress: 0.05 });
      preset = await viewer.init(state.preset);
    } catch (e) {
      console.error(e);
      showError('No se pudo leer el preset ' + state.preset + ': ' + e.message);
    }
  } else {
    showError('No hay presets de Custom Showroom en Content Manager.');
  }
  setupSettings(info);

  state.cars = await carsPromise;
  state.byId = new Map(state.cars.map((c) => [c.id, c]));
  renderBrands();
  renderCarList();

  const showroomPromise = preset && preset.showroom
    ? viewer.loadShowroom(preset.showroom).catch((e) => {
      console.error(e);
      showError(`No se pudo cargar el showroom ${preset.showroom}: ${e.message}`);
    })
    : Promise.resolve();

  const h = readHash();
  const first = (h.car && state.byId.has(h.car)) ? h.car
    : (localStorage.getItem('acsw.car') && state.byId.has(localStorage.getItem('acsw.car')) ? localStorage.getItem('acsw.car') : null);
  await showroomPromise;
  if (first) {
    selectCar(first, h.car === first ? h.skin : null);
  } else {
    setStatus({});
    openPanel();
  }
  window.addEventListener('hashchange', () => {
    if (state.hashLock) return;
    const hh = readHash();
    if (hh.car && hh.car !== state.carId && state.byId.has(hh.car)) selectCar(hh.car, hh.skin);
    else if (hh.skin && hh.skin !== state.skin) selectSkin(hh.skin);
  });
}

main();
