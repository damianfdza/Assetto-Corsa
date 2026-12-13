"""Empaqueta Showroom Web Local en un solo instalador: dist\\Showroom Web Local.exe

Uso:  python installer\\build.py

Usa el Python con el que se ejecuta (3.12 con numpy y Pillow) y el compilador de C# (csc.exe)
de .NET Framework 4, que ya viene con Windows. No descarga nada.

El instalador lleva dentro:
  python\\              Python con numpy y Pillow (solo lo que usa el servidor)
  server\\, static\\     el servidor y la página web
  incluidos\\presets\\   los presets de Custom Showroom de config.json (presets_dir)
  incluidos\\showroom\\  el showroom del preset por defecto (++1)
  fuente\\              el proyecto completo, para modificarlo y volver a generar el instalador
  icon.ico, LEEME.txt, Desinstalar.exe
"""
from __future__ import annotations

import fnmatch
import glob
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
INSTALLED = os.path.dirname(ROOT)  # carpeta de la instalación si se genera desde <instalación>\fuente
BUILD = os.path.join(HERE, "build")
STAGE = os.path.join(BUILD, "payload")
PAYLOAD_ZIP = os.path.join(BUILD, "payload.zip")
DIST = os.path.join(ROOT, "dist")
OUT_EXE = os.path.join(DIST, "Showroom Web Local.exe")
SOURCE = os.path.join(HERE, "ShowroomWebLocal.cs")
MANIFEST = os.path.join(HERE, "app.manifest")
CSC = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe")

PY_HOME = sys.base_prefix
PY_TAG = "python%d%d" % sys.version_info[:2]
PY_ROOT_FILES = ["python.exe", "pythonw.exe", PY_TAG + ".dll", "python3.dll",
                 "vcruntime140.dll", "vcruntime140_1.dll", "LICENSE.txt"]
SKIP_DLLS = ["_tkinter.pyd", "tcl86t.dll", "tk86t.dll", "_test*.pyd", "_ctypes_test.pyd"]
SKIP_LIB_DIRS = {"site-packages", "test", "idlelib", "tkinter", "turtledemo", "ensurepip", "lib2to3", "__pycache__"}
SITE_PACKAGES = ["numpy", "numpy.libs", "numpy-*.dist-info", "PIL", "pillow-*.dist-info"]
SKIP_SITE_DIRS = {"tests", "__pycache__"}
SKIP_FILES = ["*.pyc", "*.pyi"]
# fuente\ lleva el proyecto completo, sin lo que excluye .gitignore
SOURCE_SKIP_DIRS = {".git", "cache", "logs", "dist", "__pycache__", ".venv", ".vscode", ".idea"}
SOURCE_SKIP_PATHS = {"config.json", "installer/build", "installer/test-install"}


def log(msg: str) -> None:
    print(msg, flush=True)


def fail(msg: str) -> None:
    print("ERROR: " + msg, file=sys.stderr, flush=True)
    sys.exit(1)


def skip_file(name: str) -> bool:
    return any(fnmatch.fnmatch(name.lower(), p) for p in SKIP_FILES)


def copy_tree(src: str, dst: str, skip_dirs: set[str]) -> None:
    for base, dirs, files in os.walk(src):
        dirs[:] = sorted(d for d in dirs if d.lower() not in skip_dirs)
        rel = os.path.relpath(base, src)
        out = dst if rel == "." else os.path.join(dst, rel)
        os.makedirs(out, exist_ok=True)
        for f in sorted(files):
            if not skip_file(f):
                shutil.copy2(os.path.join(base, f), os.path.join(out, f))


def stage_python() -> None:
    """Python mínimo: el ejecutable, la biblioteca estándar, numpy y Pillow."""
    dst = os.path.join(STAGE, "python")
    os.makedirs(dst)
    for f in PY_ROOT_FILES:
        src = os.path.join(PY_HOME, f)
        if not os.path.isfile(src):
            fail("falta %s en %s" % (f, PY_HOME))
        shutil.copy2(src, dst)
    os.makedirs(os.path.join(dst, "DLLs"))
    for f in sorted(os.listdir(os.path.join(PY_HOME, "DLLs"))):
        if not any(fnmatch.fnmatch(f.lower(), p.lower()) for p in SKIP_DLLS):
            shutil.copy2(os.path.join(PY_HOME, "DLLs", f), os.path.join(dst, "DLLs"))
    copy_tree(os.path.join(PY_HOME, "Lib"), os.path.join(dst, "Lib"), SKIP_LIB_DIRS)

    import numpy
    import PIL
    site = os.path.dirname(os.path.dirname(os.path.abspath(numpy.__file__)))
    if os.path.dirname(os.path.dirname(os.path.abspath(PIL.__file__))) != site:
        fail("numpy y Pillow están en carpetas distintas")
    out_site = os.path.join(dst, "Lib", "site-packages")
    for pattern in SITE_PACKAGES:
        found = glob.glob(os.path.join(site, pattern))
        if not found:
            fail("no se encontró %s en %s" % (pattern, site))
        for src in found:
            copy_tree(src, os.path.join(out_site, os.path.basename(src)), SKIP_SITE_DIRS)
    # Con este archivo Python ignora el registro y las variables de entorno: usa solo estas rutas
    with open(os.path.join(dst, PY_TAG + "._pth"), "w", encoding="utf-8", newline="\r\n") as f:
        f.write("Lib\nLib\\site-packages\nDLLs\n..\\server\n")
    log("  Python %s, numpy %s, Pillow %s" % (sys.version.split()[0], numpy.__version__, PIL.__version__))


def read_config() -> dict:
    """config.json del proyecto; desde una instalación (<carpeta>\\fuente), el de la instalación."""
    for path in (os.path.join(ROOT, "config.json"), os.path.join(INSTALLED, "config.json")):
        if os.path.isfile(path):
            with open(path, "r", encoding="utf-8-sig") as f:
                return json.load(f)
    return {}


def count_presets(folder: str) -> int:
    try:
        return sum(1 for f in os.listdir(folder) if f.lower().endswith(".cmpreset"))
    except OSError:
        return 0


def preset_showroom(preset_file: str) -> str | None:
    with open(preset_file, "r", encoding="utf-8-sig", errors="replace") as f:
        text = f.read()
    try:
        return json.loads(text).get("ShowroomId") or None
    except ValueError:
        m = re.search(r'"ShowroomId"\s*:\s*"([^"]*)"', text)
        return m.group(1) if m else None


def stage_app(cfg: dict) -> None:
    os.makedirs(os.path.join(STAGE, "server"))
    for f in sorted(os.listdir(os.path.join(ROOT, "server"))):
        if f.endswith(".py"):
            shutil.copy2(os.path.join(ROOT, "server", f), os.path.join(STAGE, "server"))
    copy_tree(os.path.join(ROOT, "static"), os.path.join(STAGE, "static"), {"__pycache__"})

    # Presets de Content Manager; si no hay, los del repositorio o los de la instalación desde la que se genera
    candidates = [cfg.get("presets_dir") or "", os.path.join(ROOT, "incluidos", "presets"),
                  os.path.join(INSTALLED, "incluidos", "presets")]
    presets_src = next((d for d in candidates if count_presets(d) > 0), "")
    if not presets_src:
        fail("no hay presets: revise presets_dir en config.json")
    names = sorted(f for f in os.listdir(presets_src) if f.lower().endswith(".cmpreset"))
    out = os.path.join(STAGE, "incluidos", "presets")
    os.makedirs(out)
    for f in names:
        shutil.copy2(os.path.join(presets_src, f), out)
    log("  %d presets de %s" % (len(names), presets_src))

    # El instalador abre con este preset: si Content Manager no lo tiene, va la copia del repositorio
    default = cfg.get("default_preset") or "++1"
    default_file = next((p for p in (os.path.join(presets_src, default + ".cmpreset"),
                                     os.path.join(ROOT, "incluidos", "presets", default + ".cmpreset"))
                         if os.path.isfile(p)), None)
    if default_file is None:
        fail("no se encontró el preset por defecto %s" % default)
    if not os.path.isfile(os.path.join(out, default + ".cmpreset")):
        shutil.copy2(default_file, out)
    sid = preset_showroom(default_file) or ""
    # Solo un nombre de carpeta: nunca toda content\showroom
    sources = [os.path.join(cfg.get("ac_root") or "", "content", "showroom", sid),
               os.path.join(INSTALLED, "incluidos", "showroom", sid)] \
        if sid and sid == os.path.basename(sid) and sid not in (".", "..") else []
    src = next((d for d in sources if os.path.isdir(d)), None)
    if src:
        copy_tree(src, os.path.join(STAGE, "incluidos", "showroom", sid), set())
        log("  showroom %s (preset %s)" % (sid, default))
    else:
        # Sin el showroom, el auto se ve igual sobre el fondo del preset y la página avisa que falta
        log("  Aviso: no se encontró el showroom %s del preset %s; el instalador no lo incluye" % (sid, default))

    with open(os.path.join(HERE, "LEEME.txt"), "r", encoding="utf-8-sig") as f:
        leeme = f.read()
    with open(os.path.join(STAGE, "LEEME.txt"), "w", encoding="utf-8-sig", newline="\r\n") as f:
        f.write(leeme)
    # Ms-PL: el código fuente se distribuye con el texto completo de la licencia
    with open(os.path.join(ROOT, "LICENSE"), "r", encoding="utf-8") as f:
        license_text = f.read()
    with open(os.path.join(STAGE, "LICENSE.txt"), "w", encoding="utf-8", newline="\r\n") as f:
        f.write(license_text)


def stage_source() -> None:
    """Copia del proyecto para modificarlo y volver a generar el instalador después de formatear."""
    out = os.path.join(STAGE, "fuente")
    count = 0
    for base, dirs, files in os.walk(ROOT):
        rel_base = os.path.relpath(base, ROOT).replace("\\", "/")
        rel_base = "" if rel_base == "." else rel_base + "/"
        dirs[:] = sorted(d for d in dirs if d not in SOURCE_SKIP_DIRS and rel_base + d not in SOURCE_SKIP_PATHS)
        for f in sorted(files):
            rel = rel_base + f
            if rel in SOURCE_SKIP_PATHS or skip_file(f) or f.lower().endswith(".log"):
                continue
            dst = os.path.join(out, rel)
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(os.path.join(ROOT, rel), dst)
            count += 1
    for required in ("LICENSE", "README.md", "installer/build.py", "server/app.py"):
        if not os.path.isfile(os.path.join(out, required)):
            fail("falta %s en la copia del proyecto" % required)
    log("  fuente: %d archivos del proyecto" % count)


def car_outline() -> list[tuple[float, float]]:
    """Silueta del auto de static\\img\\icon.svg (viewBox 64x64)."""
    def cubic(p0, p1, p2, p3, n=32):
        pts = []
        for i in range(1, n + 1):
            t = i / n
            a, b, c, d = (1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t * t, t ** 3
            pts.append((a * p0[0] + b * p1[0] + c * p2[0] + d * p3[0], a * p0[1] + b * p1[1] + c * p2[1] + d * p3[1]))
        return pts

    pts = [(10, 40)]
    pts += cubic((10, 40), (12, 33), (16, 28), (24, 27))
    pts += [(32, 21), (42, 21)]
    pts += cubic((42, 21), (46, 21), (49, 24), (51, 27))
    pts += [(54, 32)]
    pts += cubic((54, 32), (56, 33), (57, 35), (57, 37))
    pts += [(57, 40), (10, 40)]
    return pts


def make_icon(path: str) -> None:
    from PIL import Image, ImageDraw
    s = 16
    dark, gold = (0x16, 0x17, 0x1A, 255), (0xE2, 0xB0, 0x4A, 255)
    big = Image.new("RGBA", (64 * s, 64 * s), (0, 0, 0, 0))
    d = ImageDraw.Draw(big)
    d.rounded_rectangle([0, 0, 64 * s - 1, 64 * s - 1], radius=14 * s, fill=dark)
    d.polygon([(x * s, y * s) for x, y in car_outline()], fill=gold)
    for cx in (22, 46):
        for r, color in ((7.5, gold), (4.5, dark)):
            d.ellipse([(cx - r) * s, (42 - r) * s, (cx + r) * s, (42 + r) * s], fill=color)
    sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256]
    imgs = [big.resize((n, n), Image.LANCZOS) for n in sizes]
    imgs[-1].save(path, format="ICO", sizes=[(n, n) for n in sizes], append_images=imgs[:-1], bitmap_format="bmp")


def csc(out: str, extra: list[str]) -> None:
    args = [CSC, "/nologo", "/target:winexe", "/platform:anycpu", "/optimize+", "/codepage:65001", "/warn:4",
            "/win32icon:" + os.path.join(STAGE, "icon.ico"), "/win32manifest:" + MANIFEST, "/out:" + out,
            "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll", "/r:System.IO.Compression.dll",
            "/r:System.IO.Compression.FileSystem.dll", "/r:System.Core.dll"] + extra + [SOURCE]
    r = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    text = (r.stdout + r.stderr).strip()
    if text:
        print(text)
    if r.returncode != 0 or not os.path.isfile(out):
        fail("csc no pudo compilar %s" % os.path.basename(out))


def smoke_test() -> None:
    """El Python empaquetado arranca solo y carga numpy, Pillow y los módulos del servidor."""
    py = os.path.join(STAGE, "python", "python.exe")
    code = ("import sys, numpy, PIL.Image, ctypes, ssl, sqlite3, http.server, webbrowser, json, gzip;"
            "import acd, catalog, kn5, models, preset, textures;"
            "print(sys.version.split()[0], numpy.__version__, PIL.__version__, len(sys.path))")
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PYTHON")}
    r = subprocess.run([py, "-c", code], cwd=os.path.join(STAGE, "python"), capture_output=True, text=True, env=env)
    if r.returncode != 0:
        fail("el Python empaquetado no funciona:\n" + r.stdout + r.stderr)
    log("  prueba del Python empaquetado: " + r.stdout.strip())
    # No debe quedar caché de bytecode de la prueba dentro del paquete
    for base, dirs, _files in os.walk(STAGE):
        for d in dirs:
            if d == "__pycache__":
                shutil.rmtree(os.path.join(base, d), ignore_errors=True)


def make_zip() -> tuple[int, int]:
    count = total = 0
    with zipfile.ZipFile(PAYLOAD_ZIP, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for base, dirs, files in os.walk(STAGE):
            dirs.sort()
            for f in sorted(files):
                full = os.path.join(base, f)
                z.write(full, os.path.relpath(full, STAGE))
                count += 1
                total += os.path.getsize(full)
    return count, total


def main() -> None:
    t0 = time.time()
    if not os.path.isfile(CSC):
        fail("no se encontró el compilador de C# de .NET Framework 4: " + CSC)
    cfg = read_config()
    log("Preparando archivos en " + STAGE)
    shutil.rmtree(BUILD, ignore_errors=True)
    if os.path.exists(BUILD):
        fail("no se pudo limpiar " + BUILD)
    os.makedirs(STAGE)
    stage_python()
    stage_app(cfg)
    stage_source()
    make_icon(os.path.join(STAGE, "icon.ico"))
    smoke_test()
    log("Compilando Desinstalar.exe")
    csc(os.path.join(STAGE, "Desinstalar.exe"), ["/define:UNINSTALLER"])
    log("Comprimiendo")
    count, total = make_zip()
    log("  %d archivos, %.1f MB sin comprimir, %.1f MB comprimidos"
        % (count, total / 1048576, os.path.getsize(PAYLOAD_ZIP) / 1048576))
    log("Compilando el instalador")
    os.makedirs(DIST, exist_ok=True)
    if os.path.exists(OUT_EXE):
        os.remove(OUT_EXE)
    csc(OUT_EXE, ["/resource:%s,payload.zip" % PAYLOAD_ZIP])
    h = hashlib.sha256()
    with open(OUT_EXE, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    log("Listo en %.0f s: %s (%.1f MB)" % (time.time() - t0, OUT_EXE, os.path.getsize(OUT_EXE) / 1048576))
    log("SHA-256: " + h.hexdigest())


if __name__ == "__main__":
    main()
