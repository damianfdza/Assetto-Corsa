// Prueba del showroom: abre una URL en un navegador Chromium sin ventana (Brave, Chrome o Edge),
// espera a que cargue el auto y guarda una captura. Necesita Node.js 22 o superior.
// Uso: node tools/cdp_shot.mjs <url> <salida.png> [ancho] [alto] [espera_max_s] [movil]
// Variables: NOUI=1 oculta la interfaz; EVAL=<expresión JS> la evalúa antes de capturar;
// VW/VH (y DPR) fijan el tamaño exacto de la vista; BROWSER=<ruta> elige el navegador.
import { spawn } from 'node:child_process';
import { existsSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [, , url, out, W = '1600', H = '900', maxWait = '240', mobileArg = ''] = process.argv;
const BROWSER = [
  process.env.BROWSER,
  'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find((p) => p && existsSync(p));
if (!BROWSER) {
  console.error('No se encontró Brave, Chrome ni Edge. Indique la ruta del navegador en la variable BROWSER.');
  process.exit(1);
}
const port = 9333 + Math.floor(Math.random() * 500);
const profile = join(tmpdir(), `acsw-cdp-${port}`);
mkdirSync(profile, { recursive: true });
const args = [
  '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  `--window-size=${W},${H}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions',
  '--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-webgl', '--hide-scrollbars',
  'about:blank',
];
const proc = spawn(BROWSER, args, { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJSON(path) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${path}`);
      if (r.ok) return r.json();
    } catch (e) { /* aún no */ }
    await sleep(250);
  }
  throw new Error('El navegador no respondió');
}

const list = await getJSON('/json/list');
const page = list.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let id = 0;
const pending = new Map();
const logs = [];
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  } else if (msg.method === 'Runtime.consoleAPICalled') {
    logs.push(`[${msg.params.type}] ` + msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  } else if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails;
    logs.push('[exception] ' + (d.exception?.description || d.text));
  } else if (msg.method === 'Log.entryAdded') {
    logs.push(`[log ${msg.params.entry.level}] ${msg.params.entry.text} ${msg.params.entry.url || ''}`);
  }
});
const send = (method, params = {}) => new Promise((resolve) => {
  const mid = ++id;
  pending.set(mid, resolve);
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const evaluate = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result?.result?.value;
};

await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');
if (mobileArg) {
  await send('Emulation.setDeviceMetricsOverride', { width: +W, height: +H, deviceScaleFactor: 3, mobile: true });
  await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36' });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
}
if (process.env.VW) {
  await send('Emulation.setDeviceMetricsOverride', { width: +process.env.VW, height: +process.env.VH, deviceScaleFactor: +(process.env.DPR || 1), mobile: false });
}
await send('Page.navigate', { url });
const t0 = Date.now();
let last = '';
for (;;) {
  await sleep(1000);
  const st = await evaluate(`(() => {
    const a = window.acsw; const s = document.getElementById('status');
    const e = document.getElementById('error');
    return JSON.stringify({
      car: !!(a && a.viewer && a.viewer.car), pending: a && a.viewer ? a.viewer.texturesPending : -1,
      status: s && !s.hidden ? document.getElementById('status-text').textContent : '', room: !!(a && a.viewer && (!a.viewer.showroom || a.viewer.showroom.textures.done >= a.viewer.showroom.textures.total)),
      error: e && !e.hidden ? e.textContent : '',
    });
  })()`);
  if (st !== last) { console.log(((Date.now() - t0) / 1000).toFixed(1) + 's', st); last = st; }
  const s = JSON.parse(st || '{}');
  if (s.error) break;
  if (s.car && s.pending === 0 && !s.status && s.room) { await sleep(2500); break; }
  if (Date.now() - t0 > +maxWait * 1000) { console.log('tiempo agotado'); break; }
}
const info = await evaluate(`(() => {
  const gl = document.createElement('canvas').getContext('webgl2');
  const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
  const v = window.acsw && window.acsw.viewer;
  return JSON.stringify({ gpu: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'n/a', viewer: v ? v.info() : null,
    calls: v ? v.renderer.info.render.calls : 0, programs: v ? v.renderer.info.programs.length : 0,
    textures: v ? v.renderer.info.memory.textures : 0 });
})()`);
console.log('INFO', info);
if (process.env.NOUI) {
  await evaluate(`(() => { for (const id of ['topbar','skins','status','panel','settings']) { const e = document.getElementById(id); if (e) e.style.display = 'none'; } window.acsw.viewer.dirty = true; return 1; })()`);
  await sleep(800);
}
if (process.env.EVAL) {
  console.log('EVAL', await evaluate(process.env.EVAL));
  await sleep(1500);
}
const shot = await send('Page.captureScreenshot', { format: 'png' });
writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
console.log('captura:', out);
console.log(logs.filter((l) => !l.includes('X3595') && !l.includes('X4000') && !l.includes('useProgram')).slice(0, 40).join('\n'));
ws.close();
proc.kill();
await sleep(1500);
try { rmSync(profile, { recursive: true, force: true }); } catch (e) { /* Brave aún lo usa */ }
process.exit(0);
