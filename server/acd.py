"""Lectura de los datos de un auto (carpeta data/ o archivo data.acd cifrado).

El cifrado de data.acd usa una clave derivada del nombre de la carpeta del auto.
Cada byte de datos se guarda en 4 bytes; solo cuenta el primero.
Adaptado de Content Manager / AcTools (https://github.com/gro-ove/actools), licencia Ms-PL.
"""
from __future__ import annotations

import configparser
import os
import struct
import threading

_MASK = 0xFFFFFFFF


def _i32(x: int) -> int:
    x &= _MASK
    return x - (1 << 32) if x & 0x80000000 else x


def _div(a: int, b: int) -> int:
    """División entera de C# (trunca hacia cero)."""
    q = abs(a) // abs(b)
    return q if (a >= 0) == (b > 0) else -q


def _mod(a: int, b: int) -> int:
    """Residuo de C# (el signo sigue al dividendo)."""
    return a - b * _div(a, b)


def acd_key(name: str) -> bytes:
    n = [ord(c) for c in name]
    size = len(n)
    k = []

    v = 0
    for c in n:
        v = _i32(v + c)
    k.append(v)

    v = 0
    for i in range(0, size - 1, 2):
        v = _i32(v * n[i])
        v = _i32(v - n[i + 1])
    k.append(v)

    v = 0
    for i in range(1, size - 3, 3):
        v = _i32(v * n[i])
        v = _div(v, n[i + 1] + 27)
        v = _i32(v + (-27 - n[i - 1]))
    k.append(v)

    v = 5763
    for i in range(1, size):
        v = _i32(v - n[i])
    k.append(v)

    v = 66
    for i in range(1, size - 4, 4):
        t = _i32((n[i] + 15) * v)
        v = _i32((n[i - 1] + 15) * t + 22)
    k.append(v)

    v = 101
    for i in range(0, size - 2, 2):
        v = _i32(v - n[i])
    k.append(v)

    v = 171
    for i in range(0, size - 2, 2):
        v = _mod(v, n[i])
    k.append(v)

    v = 171
    for i in range(0, size - 1):
        v = _i32(_div(v, n[i]) + n[i + 1])
    k.append(v)

    return "-".join(str(x & 0xFF) for x in k).encode("ascii")


def read_acd(path: str, key_source: str) -> dict[str, bytes]:
    """Devuelve {nombre_en_minúsculas: bytes} con todas las entradas del archivo."""
    with open(path, "rb") as f:
        buf = f.read()
    key = acd_key(key_source)
    klen = len(key)
    pos = 0
    if len(buf) >= 8 and struct.unpack_from("<i", buf, 0)[0] == -1111:
        pos = 8
    out: dict[str, bytes] = {}
    total = len(buf)
    while pos + 4 <= total:
        (nlen,) = struct.unpack_from("<i", buf, pos)
        pos += 4
        if nlen < 0 or nlen > 1024 or pos + nlen > total:
            raise ValueError("ACD dañado (nombre)")
        name = buf[pos:pos + nlen].decode("utf-8", "replace")
        pos += nlen
        (dlen,) = struct.unpack_from("<i", buf, pos)
        pos += 4
        if dlen < 0 or pos + dlen * 4 > total:
            raise ValueError("ACD dañado (datos)")
        raw = buf[pos:pos + dlen * 4:4]
        pos += dlen * 4
        data = bytes((raw[i] - key[i % klen]) & 0xFF for i in range(dlen))
        out[name.lower()] = data
    return out


class CarData:
    """Archivos de configuración de un auto, leídos de data/ o de data.acd."""

    def __init__(self, car_dir: str):
        self.car_dir = car_dir
        self.files: dict[str, bytes] = {}
        self.source = None
        self.error = None
        data_dir = os.path.join(car_dir, "data")
        acd_path = os.path.join(car_dir, "data.acd")
        try:
            if os.path.isdir(data_dir):
                for entry in os.scandir(data_dir):
                    if entry.is_file() and entry.stat().st_size < 4 * 1024 * 1024:
                        with open(entry.path, "rb") as f:
                            self.files[entry.name.lower()] = f.read()
                self.source = "data"
            elif os.path.isfile(acd_path):
                self.files = read_acd(acd_path, os.path.basename(os.path.normpath(car_dir)))
                self.source = "acd"
        except Exception as e:  # datos ilegibles: se usan valores por defecto
            self.error = str(e)
            self.files = {}

    def text(self, name: str) -> str | None:
        raw = self.files.get(name.lower())
        if raw is None:
            return None
        for enc in ("utf-8-sig", "cp1252"):
            try:
                return raw.decode(enc)
            except UnicodeDecodeError:
                continue
        return raw.decode("latin-1")

    def ini(self, name: str) -> configparser.ConfigParser | None:
        txt = self.text(name)
        if txt is None:
            return None
        cp = configparser.ConfigParser(strict=False, interpolation=None, inline_comment_prefixes=(";", "//"),
                                       comment_prefixes=(";", "#", "//"))
        cp.optionxform = str.upper
        try:
            cp.read_string(txt)
        except configparser.Error:
            # Algunos ini traen líneas sueltas antes de la primera sección
            lines = [ln for ln in txt.splitlines() if ln.strip().startswith("[") or "=" in ln]
            try:
                cp.read_string("\n".join(lines))
            except configparser.Error:
                return None
        return cp

    def looks_valid(self) -> bool:
        txt = self.text("car.ini")
        return bool(txt) and "[" in txt and "=" in txt


def _num(value: str | None, default: float) -> float:
    if value is None:
        return default
    value = value.strip().split()[0] if value.strip() else ""
    try:
        return float(value)
    except ValueError:
        return default


_cache: dict[str, tuple[float, dict]] = {}
_lock = threading.Lock()


def car_extra_info(car_dir: str) -> dict:
    """Datos que el visor necesita: tamaño de la sombra, objetos borrosos y espejos."""
    stamp = 0.0
    for name in ("data.acd", "data"):
        p = os.path.join(car_dir, name)
        if os.path.exists(p):
            stamp = max(stamp, os.path.getmtime(p))
    with _lock:
        hit = _cache.get(car_dir)
        if hit and hit[0] == stamp:
            return hit[1]

    data = CarData(car_dir)
    info: dict = {"dataSource": data.source, "dataValid": data.looks_valid() if data.files else False}
    if data.error:
        info["dataError"] = data.error

    shadows = data.ini("ambient_shadows.ini") if info["dataValid"] else None
    if shadows is not None and shadows.has_section("SETTINGS"):
        s = shadows["SETTINGS"]
        info["bodyShadow"] = [_num(s.get("WIDTH"), 1.0), _num(s.get("LENGTH"), 1.0)]

    blurred = data.ini("blurred_objects.ini") if info["dataValid"] else None
    names = []
    if blurred is not None:
        for sec in blurred.sections():
            if sec.upper().startswith("OBJECT"):
                nm = blurred[sec].get("NAME")
                min_speed = _num(blurred[sec].get("MIN_SPEED"), 0.0)
                if nm:
                    names.append({"name": nm.strip(), "minSpeed": min_speed})
    info["blurred"] = names

    mirrors = data.ini("mirrors.ini") if info["dataValid"] else None
    mnames = []
    if mirrors is not None:
        for sec in mirrors.sections():
            if sec.upper().startswith("MIRROR"):
                nm = mirrors[sec].get("NAME")
                if nm:
                    mnames.append(nm.strip())
    info["mirrors"] = mnames

    with _lock:
        _cache[car_dir] = (stamp, info)
    return info
