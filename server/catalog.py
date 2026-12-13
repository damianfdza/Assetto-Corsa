"""Lista de autos, skins y showrooms instalados en Assetto Corsa."""
from __future__ import annotations

import json
import os
import re
import threading
import time

import acd

_JSON_KEYS_STR = ("name", "brand", "class", "country", "author", "version", "skinname", "drivername",
                  "team", "number", "description")
_SPEC_KEYS = ("bhp", "torque", "weight", "topspeed", "acceleration", "pwratio", "range")


def _decode(raw: bytes) -> str:
    for enc in ("utf-8-sig", "cp1252"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("latin-1")


def load_json_lenient(path: str) -> dict:
    """Lee los ui_*.json de AC, que a menudo traen comas sobrantes o caracteres de control."""
    try:
        with open(path, "rb") as f:
            text = _decode(f.read())
    except OSError:
        return {}
    try:
        data = json.loads(text, strict=False)
        return data if isinstance(data, dict) else {}
    except ValueError:
        pass
    t = re.sub(r"(?m)^\s*//.*$", "", text)
    t = re.sub(r",\s*([}\]])", r"\1", t)
    try:
        data = json.loads(t, strict=False)
        return data if isinstance(data, dict) else {}
    except ValueError:
        pass
    out: dict = {}
    for key in _JSON_KEYS_STR + ("year",):
        m = re.search(r'"%s"\s*:\s*"((?:[^"\\\r\n]|\\.)*)"' % key, t)
        if m:
            out[key] = m.group(1).replace('\\"', '"')
            continue
        m = re.search(r'"%s"\s*:\s*(-?\d+(?:\.\d+)?)' % key, t)
        if m:
            out[key] = m.group(1)
    specs = {}
    for key in _SPEC_KEYS:
        m = re.search(r'"%s"\s*:\s*"((?:[^"\\\r\n]|\\.)*)"' % key, t)
        if m:
            specs[key] = m.group(1)
    if specs:
        out["specs"] = specs
    m = re.search(r'"tags"\s*:\s*\[(.*?)\]', t, re.S)
    if m:
        out["tags"] = re.findall(r'"((?:[^"\\]|\\.)*)"', m.group(1))
    return out


def _clean(value, limit=200):
    if value is None:
        return None
    if not isinstance(value, str):
        value = str(value)
    value = re.sub(r"<[^>]+>", " ", value)
    value = re.sub(r"\s+", " ", value).strip()
    return value[:limit] if value else None


def main_kn5(folder: str) -> str | None:
    best, best_size = None, -1
    try:
        for e in os.scandir(folder):
            n = e.name.lower()
            if not n.endswith(".kn5") or n == "collider.kn5" or not e.is_file():
                continue
            size = e.stat().st_size
            if size > best_size:
                best, best_size = e.path, size
    except OSError:
        return None
    return best


def car_kn5(folder: str) -> str | None:
    """KN5 principal de un auto como CM (AcPaths.GetMainCarFilename): FILE de LOD_HR o LOD_0
    en lods.ini (data/ o data.acd); si no hay, el KN5 más grande. Evita copias sueltas del modelo."""
    try:
        lods = acd.CarData(folder).ini("lods.ini")
    except Exception:
        lods = None
    if lods is not None:
        for section in ("LOD_HR", "LOD_0"):
            name = lods.get(section, "FILE", fallback="").strip() if lods.has_section(section) else ""
            path = os.path.join(folder, name) if name else ""
            if path and os.path.isfile(path):
                return path
    return main_kn5(folder)


class Catalog:
    def __init__(self, ac_root: str, extra_showroom_dirs: list[str] | None = None):
        self.cars_dir = os.path.join(ac_root, "content", "cars")
        self.showrooms_dir = os.path.join(ac_root, "content", "showroom")
        # Showrooms de AC primero; luego copias incluidas con el instalador
        self.showroom_roots = [self.showrooms_dir] + [d for d in (extra_showroom_dirs or []) if d]
        self._lock = threading.Lock()
        self._cars: dict[str, dict] = {}
        self._cars_time = 0.0
        self._showrooms: list[dict] | None = None

    # ------------------------------------------------------------------ autos
    def _read_car(self, car_id: str, folder: str, mtime: float) -> dict:
        ui = load_json_lenient(os.path.join(folder, "ui", "ui_car.json"))
        skins = self._skin_ids(folder)
        tags = ui.get("tags") if isinstance(ui.get("tags"), list) else []
        year = ui.get("year")
        try:
            year = int(str(year)[:4]) if year not in (None, "") else None
        except ValueError:
            year = None
        return {
            "id": car_id,
            "name": _clean(ui.get("name")) or car_id,
            "brand": _clean(ui.get("brand"), 60) or "",
            "cls": _clean(ui.get("class"), 40) or "",
            "year": year,
            "tags": [_clean(t, 40) for t in tags[:12] if isinstance(t, str)],
            "skins": skins,
            "hasModel": main_kn5(folder) is not None,
            "_mtime": mtime,
        }

    @staticmethod
    def _skin_ids(folder: str) -> list[str]:
        skins_dir = os.path.join(folder, "skins")
        try:
            ids = [e.name for e in os.scandir(skins_dir) if e.is_dir()]
        except OSError:
            return []
        return sorted(ids, key=lambda s: s.lower())

    def refresh_cars(self, force: bool = False) -> None:
        with self._lock:
            if not force and time.time() - self._cars_time < 30:
                return
            found = {}
            try:
                entries = list(os.scandir(self.cars_dir))
            except OSError:
                entries = []
            for e in entries:
                if not e.is_dir():
                    continue
                try:
                    mtime = e.stat().st_mtime
                    ui_path = os.path.join(e.path, "ui", "ui_car.json")
                    if os.path.exists(ui_path):
                        mtime = max(mtime, os.path.getmtime(ui_path))
                    skins_dir = os.path.join(e.path, "skins")
                    if os.path.isdir(skins_dir):
                        mtime = max(mtime, os.path.getmtime(skins_dir))
                except OSError:
                    continue
                old = self._cars.get(e.name)
                if old is not None and old["_mtime"] == mtime and not force:
                    found[e.name] = old
                else:
                    found[e.name] = self._read_car(e.name, e.path, mtime)
            self._cars = found
            self._cars_time = time.time()

    def cars(self) -> list[dict]:
        self.refresh_cars()
        items = [{k: v for k, v in c.items() if not k.startswith("_")} for c in self._cars.values()]
        items.sort(key=lambda c: ((c["brand"] or "~").lower(), c["name"].lower()))
        return items

    def car_dir(self, car_id: str) -> str | None:
        if not car_id or car_id in (".", "..") or any(ch in car_id for ch in '/\\:*?"<>|'):
            return None
        path = os.path.join(self.cars_dir, car_id)
        return path if os.path.isdir(path) else None

    def skin_dir(self, car_id: str, skin: str) -> str | None:
        folder = self.car_dir(car_id)
        if folder is None or not skin or skin in (".", "..") or any(ch in skin for ch in '/\\:*?"<>|'):
            return None
        path = os.path.join(folder, "skins", skin)
        return path if os.path.isdir(path) else None

    def car_detail(self, car_id: str) -> dict | None:
        folder = self.car_dir(car_id)
        if folder is None:
            return None
        ui = load_json_lenient(os.path.join(folder, "ui", "ui_car.json"))
        specs = ui.get("specs") if isinstance(ui.get("specs"), dict) else {}
        skins = []
        for sid in self._skin_ids(folder):
            sdir = os.path.join(folder, "skins", sid)
            sj = load_json_lenient(os.path.join(sdir, "ui_skin.json"))
            prio = sj.get("priority")
            try:
                prio = float(prio)
            except (TypeError, ValueError):
                prio = 0.0
            skins.append({
                "id": sid,
                "name": _clean(sj.get("skinname"), 80) or sid,
                "driver": _clean(sj.get("drivername"), 60),
                "number": _clean(sj.get("number"), 10),
                "team": _clean(sj.get("team"), 60),
                "preview": os.path.isfile(os.path.join(sdir, "preview.jpg")),
                "livery": os.path.isfile(os.path.join(sdir, "livery.png")),
                "_prio": prio,
            })
        skins.sort(key=lambda s: (-s["_prio"], s["id"].lower()))
        for s in skins:
            s.pop("_prio", None)
        kn5 = car_kn5(folder)
        return {
            "id": car_id,
            "name": _clean(ui.get("name")) or car_id,
            "brand": _clean(ui.get("brand"), 60) or "",
            "cls": _clean(ui.get("class"), 40) or "",
            "year": ui.get("year"),
            "country": _clean(ui.get("country"), 40),
            "author": _clean(ui.get("author"), 80),
            "specs": {k: _clean(v, 40) for k, v in specs.items() if k in _SPEC_KEYS and v not in (None, "")},
            "skins": skins,
            "kn5": os.path.basename(kn5) if kn5 else None,
            "kn5Size": os.path.getsize(kn5) if kn5 else 0,
            "badge": os.path.isfile(os.path.join(folder, "ui", "badge.png")),
            "shadows": [n for n in ("body_shadow.png", "tyre_0_shadow.png", "tyre_1_shadow.png",
                                    "tyre_2_shadow.png", "tyre_3_shadow.png")
                        if os.path.isfile(os.path.join(folder, n))],
        }

    # -------------------------------------------------------------- showrooms
    def showrooms(self) -> list[dict]:
        out = []
        entries = []
        seen = set()
        for root in self.showroom_roots:
            try:
                for e in os.scandir(root):
                    if e.is_dir() and e.name.lower() not in seen:
                        seen.add(e.name.lower())
                        entries.append(e)
            except OSError:
                continue
        entries.sort(key=lambda e: e.name.lower())
        for e in entries:
            kn5 = main_kn5(e.path)
            if kn5 is None:
                continue
            ui = load_json_lenient(os.path.join(e.path, "ui", "ui_showroom.json"))
            out.append({"id": e.name, "name": _clean(ui.get("name")) or e.name,
                        "preview": os.path.isfile(os.path.join(e.path, "preview.jpg"))})
        return out

    def showroom_dir(self, sid: str) -> str | None:
        if not sid or sid in (".", "..") or any(ch in sid for ch in '/\\:*?"<>|'):
            return None
        for root in self.showroom_roots:
            path = os.path.join(root, sid)
            if os.path.isdir(path):
                return path
        return None
