"""Servidor web local del visor de autos de Assetto Corsa.

Uso:  python server\\app.py   (o Iniciar_Showroom.bat)
Escucha en todas las interfaces para que otros equipos y celulares de la red local puedan entrar.
"""
from __future__ import annotations

import gzip
import hashlib
import io
import json
import mimetypes
import os
import re
import socket
import sys
import threading
import time
import traceback
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlsplit

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import acd  # noqa: E402
import catalog as catalog_mod  # noqa: E402
import models  # noqa: E402
import preset as preset_mod  # noqa: E402
import textures as T  # noqa: E402
from kn5 import Kn5, Kn5Error  # noqa: E402
from PIL import Image  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STATIC_DIR = os.path.join(ROOT, "static")
CONFIG_PATH = os.path.join(ROOT, "config.json")
# Copias incluidas con el instalador: se usan si faltan en Content Manager o en Assetto Corsa
BUNDLED_PRESETS = os.path.join(ROOT, "incluidos", "presets")
BUNDLED_SHOWROOMS = os.path.join(ROOT, "incluidos", "showroom")
TEXTURE_VERSION = 4

DEFAULT_CONFIG = {
    "ac_root": "",  # vacío: se busca en las bibliotecas de Steam (find_ac_root)
    "presets_dir": os.path.join(os.environ.get("LOCALAPPDATA", ""), "AcTools Content Manager", "Presets",
                                "Custom Showroom"),
    "default_preset": "++1",
    "cache_dir": os.path.join(ROOT, "cache"),
    "host": "0.0.0.0",
    "port": 8765,
}


def find_ac_root() -> str:
    """Carpeta de Assetto Corsa en las bibliotecas de Steam; si no aparece, la ruta típica de Steam."""
    libs = []
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam") as key:
            steam = os.path.normpath(winreg.QueryValueEx(key, "SteamPath")[0])
        libs.append(steam)
        with open(os.path.join(steam, "steamapps", "libraryfolders.vdf"), "r", encoding="utf-8", errors="replace") as f:
            libs += [p.replace("\\\\", "\\") for p in re.findall(r'"path"\s+"([^"]+)"', f.read())]
    except (ImportError, OSError):
        pass
    default = r"C:\Program Files (x86)\Steam"
    libs += [default] + ["%s:\\SteamLibrary" % d for d in "CDEFGHIJ"]
    for lib in libs:
        root = os.path.join(lib, "steamapps", "common", "assettocorsa")
        if os.path.isdir(os.path.join(root, "content", "cars")):
            return root
    return os.path.join(default, "steamapps", "common", "assettocorsa")


def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    if os.path.isfile(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8-sig") as f:
                user = json.load(f)
            cfg.update({k: v for k, v in user.items() if k in DEFAULT_CONFIG and v not in (None, "")})
        except (OSError, ValueError) as e:
            print("Aviso: config.json no se pudo leer (%s); uso valores por defecto." % e)
        if not cfg["ac_root"]:
            cfg["ac_root"] = find_ac_root()
    else:
        cfg["ac_root"] = find_ac_root()
        try:
            with open(CONFIG_PATH, "w", encoding="utf-8") as f:
                json.dump(cfg, f, ensure_ascii=False, indent=2)
        except OSError:
            pass
    return cfg


CFG = load_config()
CACHE = CFG["cache_dir"]
os.makedirs(CACHE, exist_ok=True)
TEX_CACHE = os.path.join(CACHE, "tex-v%d" % TEXTURE_VERSION)


def clean_old_texture_cache():
    """Borra las texturas convertidas con versiones anteriores del servidor."""
    import shutil
    for name in os.listdir(CACHE):
        full = os.path.join(CACHE, name)
        if os.path.isdir(full) and (name == "tex" or name.startswith("tex-v")) and full != TEX_CACHE:
            shutil.rmtree(full, ignore_errors=True)
CATALOG = catalog_mod.Catalog(CFG["ac_root"], [BUNDLED_SHOWROOMS])
MODELS = models.ModelCache(CACHE)

mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("application/json", ".json")


# ------------------------------------------------------------------ KN5 abiertos
class Kn5Pool:
    """Mantiene abiertos unos pocos KN5 y los cierra tras un rato sin uso (para no bloquear el archivo)."""

    def __init__(self, limit=6, idle=90.0):
        self.limit, self.idle = limit, idle
        self.items: dict[str, tuple[Kn5, float, dict]] = {}
        self.lock = threading.Lock()
        threading.Thread(target=self._janitor, daemon=True).start()

    def get(self, path: str) -> tuple[Kn5, dict]:
        key = path + "|" + models.file_stamp(path)
        with self.lock:
            hit = self.items.get(key)
            if hit:
                self.items[key] = (hit[0], time.time(), hit[2])
                return hit[0], hit[2]
            k = Kn5(path)
            index = k.texture_index()
            self.items[key] = (k, time.time(), index)
            while len(self.items) > self.limit:
                oldest = min(self.items, key=lambda kk: self.items[kk][1])
                self.items.pop(oldest)[0].close()
            return k, index

    def _janitor(self):
        while True:
            time.sleep(15)
            now = time.time()
            with self.lock:
                for key in [kk for kk, v in self.items.items() if now - v[1] > self.idle]:
                    self.items.pop(key)[0].close()


POOL = Kn5Pool()

_tex_locks: dict[str, threading.Lock] = {}
_tex_guard = threading.Lock()


def _key_lock(key: str) -> threading.Lock:
    with _tex_guard:
        lk = _tex_locks.get(key)
        if lk is None:
            lk = _tex_locks[key] = threading.Lock()
        return lk


def lan_addresses() -> list[str]:
    ips = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("10.255.255.255", 1))
        ips.append(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in ips:
                ips.append(ip)
    except OSError:
        pass
    return [ip for ip in ips if not ip.startswith("127.") and not ip.startswith("169.254.")]


class HttpError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


# ------------------------------------------------------------------ recursos
def asset_paths(kind: str, asset_id: str) -> tuple[str, str]:
    if kind == "car":
        folder = CATALOG.car_dir(asset_id)
    elif kind == "showroom":
        folder = CATALOG.showroom_dir(asset_id)
    else:
        folder = None
    if folder is None:
        raise HttpError(404, "No existe: %s" % asset_id)
    kn5 = catalog_mod.car_kn5(folder) if kind == "car" else catalog_mod.main_kn5(folder)
    if kn5 is None:
        raise HttpError(404, "Sin modelo KN5: %s" % asset_id)
    return folder, kn5


def skin_files(kind: str, asset_id: str, skin: str | None) -> dict[str, str]:
    if kind != "car" or not skin:
        return {}
    sdir = CATALOG.skin_dir(asset_id, skin)
    if sdir is None:
        return {}
    out = {}
    try:
        for e in os.scandir(sdir):
            if e.is_file():
                out[e.name.lower()] = e.path
    except OSError:
        pass
    return out


def texture_list(kind: str, asset_id: str, skin: str | None) -> list[dict]:
    _folder, kn5_path = asset_paths(kind, asset_id)
    with open(MODELS.model_path(kn5_path), "r", encoding="utf-8") as f:
        model = json.load(f)
    overrides = skin_files(kind, asset_id, skin)
    out = []
    for info in model["textures"]:
        path = overrides.get(info["name"].lower())
        if path:
            with open(path, "rb") as fh:
                head = fh.read(256)
            kind_ = T.sniff(head)
            if kind_ == "dds":
                data = head
            else:
                with open(path, "rb") as fh:
                    data = fh.read()
            ti = T.public_info(T.texture_info(data))
            ti.update(name=info["name"], bytes=os.path.getsize(path), skin=1)
            out.append(ti)
        else:
            out.append(info)
    return out


def texture_bytes(kind: str, asset_id: str, skin: str | None, name: str) -> tuple[bytes | None, str]:
    """Bytes originales de la textura y una huella para la caché."""
    _folder, kn5_path = asset_paths(kind, asset_id)
    override = skin_files(kind, asset_id, skin).get(name.lower())
    if override:
        stamp = models.file_stamp(override)
        with open(override, "rb") as f:
            return f.read(), "file|%s|%s" % (os.path.normcase(override), stamp)
    k, index = POOL.get(kn5_path)
    i = index.get(name.lower())
    if i is None:
        return None, ""
    return k.texture_bytes(i), "kn5|%s|%s|%d" % (os.path.normcase(kn5_path), models.file_stamp(kn5_path), i)


def texture_file(kind: str, asset_id: str, skin: str | None, name: str, fmt: str, max_dim: int) -> tuple[str, str, bool, str]:
    """Ruta en caché del resultado convertido: (ruta, tipo MIME, con_gzip, etag)."""
    _folder, kn5_path = asset_paths(kind, asset_id)
    override = skin_files(kind, asset_id, skin).get(name.lower())
    if override:
        ident = "file|%s|%s" % (os.path.normcase(override), models.file_stamp(override))
    else:
        ident = "kn5|%s|%s|%s" % (os.path.normcase(kn5_path), models.file_stamp(kn5_path), name.lower())
    key = hashlib.sha1(("%s|%s|%d|v%d" % (ident, fmt, max_dim, TEXTURE_VERSION)).encode("utf-8")).hexdigest()
    ext = {"webp": ".webp", "ctex": ".ctex.gz", "raw": ".raw.gz"}[fmt]
    mime = {"webp": "image/webp", "ctex": "application/octet-stream", "raw": "application/octet-stream"}[fmt]
    gz = fmt in ("ctex", "raw")
    path = os.path.join(TEX_CACHE, key[:2], key + ext)
    if os.path.isfile(path):
        return path, mime, gz, key
    with _key_lock(key):
        if os.path.isfile(path):
            return path, mime, gz, key
        data, _ = texture_bytes(kind, asset_id, skin, name)
        if data is None:
            raise HttpError(404, "Textura no encontrada: %s" % name)
        try:
            out, mime = T.convert(data, fmt, max_dim)
        except T.TextureError as e:
            raise HttpError(422, str(e))
        except Exception as e:  # formato raro o dañado
            raise HttpError(422, "No se pudo decodificar %s: %s" % (name, e))
        if fmt == "raw":
            out = gzip.compress(out, compresslevel=1)
        elif fmt == "ctex":
            out = gzip.compress(out, compresslevel=1)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        tmp = path + ".tmp%d" % threading.get_ident()
        with open(tmp, "wb") as f:
            f.write(out)
        os.replace(tmp, path)
    return path, mime, gz, key


def thumbnail(path: str, width: int) -> str:
    stamp = models.file_stamp(path)
    key = hashlib.sha1(("%s|%s|%d" % (os.path.normcase(path), stamp, width)).encode("utf-8")).hexdigest()
    out = os.path.join(CACHE, "thumbs", key[:2], key + ".jpg")
    if os.path.isfile(out):
        return out
    with _key_lock(key):
        if os.path.isfile(out):
            return out
        with Image.open(path) as im:
            im = im.convert("RGB")
            if im.width > width:
                h = max(1, round(im.height * width / im.width))
                im = im.resize((width, h), Image.LANCZOS)
            os.makedirs(os.path.dirname(out), exist_ok=True)
            tmp = out + ".tmp%d" % threading.get_ident()
            im.save(tmp, "JPEG", quality=84, optimize=True, progressive=True)
            os.replace(tmp, out)
    return out


BC_FORMATS = ("BC1", "BC2", "BC3", "BC4", "BC5", "BC7")


def pick_format(info: dict, max_dim: int, bc: bool) -> str:
    """Misma elección que hace el navegador (ModelTextures.pickFormat en loader.js)."""
    if bc and info.get("kind") == "dds" and info.get("fmt") in BC_FORMATS and info["w"] % 4 == 0 and info["h"] % 4 == 0:
        mips = info.get("mips") or 1
        i = 0
        while i < mips and max(info["w"] >> i, info["h"] >> i) > max_dim:
            i += 1
        if i < mips and (info["w"] >> i) % 4 == 0 and (info["h"] >> i) % 4 == 0:
            return "ctex"
    return "webp"


def prewarm_default_showroom():
    """Convierte de antemano las texturas del showroom del preset por defecto (PC y celular)."""
    try:
        name = CFG["default_preset"]
        p = find_preset(name)
        if p is None:
            return
        preset_reflection_path(name)
        sid = preset_mod.load_preset(p).get("showroom")
        if not sid or CATALOG.showroom_dir(sid) is None:
            return
        _folder, kn5 = asset_paths("showroom", sid)
        with open(MODELS.model_path(kn5), "r", encoding="utf-8") as f:
            model = json.load(f)
        for info in model["textures"]:
            for max_dim, bc in ((16384, True), (2048, False)):
                try:
                    texture_file("showroom", sid, None, info["name"], pick_format(info, max_dim, bc), max_dim)
                except Exception as e:  # una textura dañada no detiene el resto
                    print("  Aviso: %s: %s" % (info["name"], e))
    except Exception:
        traceback.print_exc()


def preset_dirs() -> list[str]:
    """Presets de Custom Showroom de CM primero; después los incluidos con el instalador."""
    out = []
    for d in (CFG["presets_dir"], BUNDLED_PRESETS):
        if d and os.path.isdir(d) and os.path.normcase(os.path.abspath(d)) not in [os.path.normcase(os.path.abspath(x)) for x in out]:
            out.append(d)
    return out


def find_preset(name: str) -> str | None:
    for d in preset_dirs():
        p = preset_mod.preset_path(d, name)
        if p:
            return p
    return None


def preset_names() -> list[str]:
    seen, out = set(), []
    for d in preset_dirs():
        for n in preset_mod.list_presets(d):
            if n.lower() not in seen:
                seen.add(n.lower())
                out.append(n)
    return sorted(out, key=lambda x: x.lower())


def preset_reflection_path(name: str) -> str | None:
    p = find_preset(name)
    if p is None:
        return None
    stamp = models.file_stamp(p)
    key = hashlib.sha1(("%s|%s" % (os.path.normcase(p), stamp)).encode("utf-8")).hexdigest()
    out = os.path.join(CACHE, "presets", key + ".png")
    if os.path.isfile(out):
        return out
    data = preset_mod.reflection_image(p)
    if not data:
        return None
    # Se normaliza a PNG RGB para que el navegador la lea siempre igual
    with Image.open(io.BytesIO(data)) as im:
        im = im.convert("RGB")
        os.makedirs(os.path.dirname(out), exist_ok=True)
        im.save(out, "PNG")
    return out


# ------------------------------------------------------------------ HTTP
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "ACShowroomWeb/1.0"

    def log_message(self, fmt, *args):  # silencioso: solo errores
        pass

    # ------------------------------------------------------------- respuestas
    def _accepts_gzip(self) -> bool:
        return "gzip" in (self.headers.get("Accept-Encoding") or "")

    def send_bytes(self, data: bytes, mime: str, status=200, etag: str | None = None, gz: bool = False,
                   cache: str = "no-cache"):
        if etag and self.headers.get("If-None-Match") == '"%s"' % etag:
            self.send_response(304)
            self.send_header("ETag", '"%s"' % etag)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if gz and not self._accepts_gzip():
            data = gzip.decompress(data)
            gz = False
        elif not gz and self._accepts_gzip() and len(data) > 1024 and (
                mime.startswith("application/json") or mime.startswith("text/")):
            data = gzip.compress(data, compresslevel=5)
            gz = True
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        if gz:
            self.send_header("Content-Encoding", "gzip")
        if etag:
            self.send_header("ETag", '"%s"' % etag)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def send_file(self, path: str, mime: str | None = None, gz: bool = False, etag: str | None = None,
                  cache: str = "no-cache"):
        if etag is None:
            etag = models.file_stamp(path)
        if mime is None:
            mime = mimetypes.guess_type(path)[0] or "application/octet-stream"
        if self.headers.get("If-None-Match") == '"%s"' % etag:
            self.send_response(304)
            self.send_header("ETag", '"%s"' % etag)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if gz and not self._accepts_gzip():
            with gzip.open(path, "rb") as f:
                data = f.read()
            self.send_bytes(data, mime, etag=etag, cache=cache)
            return
        size = os.path.getsize(path)
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", cache)
        self.send_header("ETag", '"%s"' % etag)
        if gz:
            self.send_header("Content-Encoding", "gzip")
        self.end_headers()
        if self.command == "HEAD":
            return
        with open(path, "rb") as f:
            while True:
                chunk = f.read(1 << 20)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def send_json(self, obj, status=200):
        data = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_bytes(data, "application/json; charset=utf-8", status=status)

    # ------------------------------------------------------------- rutas
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        started = time.time()
        url = urlsplit(self.path)
        path = unquote(url.path)
        query = {k: v[-1] for k, v in parse_qs(url.query).items()}
        try:
            if path.startswith("/api/"):
                self.route_api(path[5:].strip("/").split("/"), query)
            else:
                self.route_static(path)
        except HttpError as e:
            self.send_json({"error": str(e)}, status=e.status)
        except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
            pass
        except Kn5Error as e:
            self.send_json({"error": "KN5 ilegible: %s" % e}, status=422)
        except Exception as e:
            traceback.print_exc()
            try:
                self.send_json({"error": "Error interno: %s" % e}, status=500)
            except Exception:
                pass
        took = time.time() - started
        if took > 2.0 and path.startswith("/api/"):
            print("  %.1f s  %s" % (took, self.path[:160]))

    def route_static(self, path: str):
        if path in ("", "/"):
            path = "/index.html"
        full = os.path.normpath(os.path.join(STATIC_DIR, path.lstrip("/")))
        if not full.startswith(os.path.normpath(STATIC_DIR) + os.sep) or not os.path.isfile(full):
            raise HttpError(404, "No encontrado")
        self.send_file(full)

    def route_api(self, parts: list[str], q: dict):
        head = parts[0] if parts else ""
        if head == "info":
            presets = preset_names()
            default = CFG["default_preset"] if CFG["default_preset"] in presets else (presets[0] if presets else None)
            self.send_json({"presets": presets, "defaultPreset": default, "lan": lan_addresses(),
                            "port": CFG["port"], "acRoot": CFG["ac_root"],
                            "acFound": os.path.isdir(CATALOG.cars_dir)})
            return
        if head == "cars":
            if q.get("refresh"):
                CATALOG.refresh_cars(force=True)
            self.send_json(CATALOG.cars())
            return
        if head == "showrooms":
            self.send_json(CATALOG.showrooms())
            return
        if head == "preset" and len(parts) >= 2:
            name = parts[1]
            p = find_preset(name)
            if p is None:
                raise HttpError(404, "Preset no encontrado: %s" % name)
            if len(parts) == 2:
                data = preset_mod.load_preset(p)
                data["name"] = name
                data["hasReflection"] = bool(data.get("customReflection"))
                self.send_json(data)
                return
            if parts[2] == "reflection":
                rp = preset_reflection_path(name)
                if rp is None:
                    raise HttpError(404, "El preset no tiene reflejo personalizado")
                self.send_file(rp, "image/png")
                return
        if head in ("car", "showroom") and len(parts) >= 2:
            self.route_asset(head, parts[1], parts[2:], q)
            return
        raise HttpError(404, "Ruta desconocida")

    def route_asset(self, kind: str, asset_id: str, rest: list[str], q: dict):
        sub = rest[0] if rest else ""
        if kind == "car" and sub == "":
            detail = CATALOG.car_detail(asset_id)
            if detail is None:
                raise HttpError(404, "No existe el auto: %s" % asset_id)
            detail["data"] = acd.car_extra_info(CATALOG.car_dir(asset_id))
            self.send_json(detail)
            return
        if sub == "model.json":
            _folder, kn5 = asset_paths(kind, asset_id)
            path = MODELS.model_path(kn5)
            with open(path, "rb") as f:
                data = f.read()
            self.send_bytes(data, "application/json; charset=utf-8", etag=models.file_stamp(path))
            return
        if sub == "geometry":
            _folder, kn5 = asset_paths(kind, asset_id)
            path = MODELS.geometry_path(kn5)
            self.send_file(path, "application/octet-stream", gz=True)
            return
        if sub == "textures":
            self.send_json(texture_list(kind, asset_id, q.get("skin")))
            return
        if sub == "tex":
            name = q.get("name") or ""
            fmt = q.get("f", "webp")
            if fmt not in ("webp", "ctex", "raw"):
                raise HttpError(400, "Formato inválido")
            try:
                max_dim = max(16, min(16384, int(q.get("max", "16384"))))
            except ValueError:
                raise HttpError(400, "Tamaño inválido")
            path, mime, gz, etag = texture_file(kind, asset_id, q.get("skin"), name, fmt, max_dim)
            self.send_file(path, mime, gz=gz, etag=etag)
            return
        if kind == "car" and sub == "file" and len(rest) >= 2:
            name = rest[1].lower()
            allowed = {"body_shadow.png", "tyre_0_shadow.png", "tyre_1_shadow.png", "tyre_2_shadow.png",
                       "tyre_3_shadow.png"}
            folder = CATALOG.car_dir(asset_id)
            if folder is None or name not in allowed:
                raise HttpError(404, "No encontrado")
            path = os.path.join(folder, name)
            if not os.path.isfile(path):
                raise HttpError(404, "No encontrado")
            self.send_file(path, "image/png")
            return
        if kind == "car" and sub == "badge":
            folder = CATALOG.car_dir(asset_id)
            path = os.path.join(folder, "ui", "badge.png") if folder else None
            if not path or not os.path.isfile(path):
                raise HttpError(404, "Sin logotipo")
            self.send_file(path, "image/png")
            return
        if kind == "car" and sub == "skin" and len(rest) >= 3:
            sdir = CATALOG.skin_dir(asset_id, rest[1])
            if sdir is None:
                raise HttpError(404, "Skin no encontrado")
            what = rest[2]
            if what == "preview":
                src = os.path.join(sdir, "preview.jpg")
                if not os.path.isfile(src):
                    raise HttpError(404, "Sin vista previa")
                try:
                    width = max(64, min(1920, int(q.get("w", "480"))))
                except ValueError:
                    width = 480
                self.send_file(thumbnail(src, width), "image/jpeg")
                return
            if what == "livery":
                src = os.path.join(sdir, "livery.png")
                if not os.path.isfile(src):
                    raise HttpError(404, "Sin librea")
                self.send_file(src, "image/png")
                return
        if kind == "showroom" and sub == "preview":
            folder = CATALOG.showroom_dir(asset_id)
            src = os.path.join(folder, "preview.jpg") if folder else None
            if not src or not os.path.isfile(src):
                raise HttpError(404, "Sin vista previa")
            self.send_file(thumbnail(src, 480), "image/jpeg")
            return
        raise HttpError(404, "Ruta desconocida")


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False
    request_queue_size = 64

    def handle_error(self, request, client_address):
        # El navegador cortó la conexión (pestaña cerrada, celular en reposo): no es una falla del servidor
        if isinstance(sys.exc_info()[1], (ConnectionError, TimeoutError)):
            return
        super().handle_error(request, client_address)


def already_running(port: int) -> bool:
    """True si en el puerto ya responde este mismo showroom."""
    import urllib.request
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/api/info" % port, timeout=3) as r:
            return "presets" in json.loads(r.read().decode("utf-8"))
    except Exception:
        return False


def open_browser(port: int) -> None:
    import webbrowser
    try:
        webbrowser.open("http://localhost:%d/" % port)
    except Exception as e:
        print("No se pudo abrir el navegador: %s" % e)


def main():
    # --open: abre el navegador al iniciar (acceso directo del instalador)
    want_browser = "--open" in sys.argv[1:]
    if os.name == "nt":
        try:
            import ctypes
            ctypes.windll.kernel32.SetConsoleTitleW("Showroom Web Local")
        except Exception:
            pass
    host, port = CFG["host"], int(CFG["port"])
    try:
        httpd = Server((host, port), Handler)
    except OSError as e:
        if already_running(port):
            print("El showroom ya está abierto en otra ventana: http://localhost:%d" % port)
            if want_browser:
                open_browser(port)
                time.sleep(2)
            sys.exit(0)
        print("No se pudo abrir el puerto %d: %s" % (port, e))
        print("Otro programa usa ese puerto. Ciérrelo o cambie 'port' en config.json:")
        print("  %s" % CONFIG_PATH)
        if want_browser:
            input("Presione Enter para cerrar…")
        sys.exit(1)
    print("=" * 64)
    print(" Showroom Web Local: autos de Assetto Corsa en el navegador")
    print("=" * 64)
    print(" Autos:   %s" % CATALOG.cars_dir)
    print(" Presets: %s" % "; ".join(preset_dirs()))
    print()
    print(" En este equipo:      http://localhost:%d" % port)
    for ip in lan_addresses():
        print(" En la red local:     http://%s:%d" % (ip, port))
    print()
    print(" Deje esta ventana abierta mientras use el showroom. Ctrl+C para cerrar.")
    print("=" * 64)
    threading.Thread(target=CATALOG.refresh_cars, daemon=True).start()
    threading.Thread(target=clean_old_texture_cache, daemon=True).start()
    threading.Thread(target=prewarm_default_showroom, daemon=True).start()
    if want_browser:
        threading.Timer(0.8, open_browser, args=(port,)).start()
    try:
        httpd.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        print("Cerrando…")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
