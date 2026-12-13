"""Convierte un KN5 en model.json (árbol, materiales, texturas) y geometry.bin.gz (vértices e índices).

Cada vértice ocupa 44 bytes: posición (3 float), normal (3), uv (2) y tangente (3).
Los índices son uint16, alineados a 4 bytes. Todo se guarda en la carpeta de caché.
"""
from __future__ import annotations

import gzip
import hashlib
import json
import os
import shutil
import threading

import numpy as np

import textures as T
from kn5 import Kn5

FORMAT_VERSION = 3
VERTEX_BYTES = 44

_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def _lock_for(key: str) -> threading.Lock:
    with _locks_guard:
        lock = _locks.get(key)
        if lock is None:
            lock = _locks[key] = threading.Lock()
        return lock


def file_stamp(path: str) -> str:
    st = os.stat(path)
    return "%x-%x" % (st.st_mtime_ns, st.st_size)


def _round(v: float) -> float:
    return float("%.6g" % v)


def _node_json(node: dict) -> dict:
    out = {"n": node["name"], "a": 1 if node["active"] else 0}
    if node["type"] == "base":
        out["m"] = [_round(x) for x in node["matrix"]]
    else:
        out["mesh"] = node["mesh"]
        out["mat"] = node["material"]
        out["cs"] = 1 if node["castShadows"] else 0
        out["vis"] = 1 if node["visible"] else 0
        out["tr"] = 1 if node["transparent"] else 0
        out["r"] = 1 if node["renderable"] else 0
        if node.get("lodIn") or node.get("lodOut"):
            out["lod"] = [_round(node["lodIn"]), _round(node["lodOut"])]
    if node["children"]:
        out["c"] = [_node_json(c) for c in node["children"]]
    return out


def _material_json(m: dict) -> dict:
    props = {}
    for name, v in m["props"].items():
        a = _round(v["a"])
        c = [_round(x) for x in v["c"]]
        props[name] = [a] + c if any(c) else [a]
    return {
        "name": m["name"], "shader": m["shader"], "blend": m["blendMode"], "at": 1 if m["alphaTested"] else 0,
        "depth": m["depthMode"], "props": props,
        "maps": {slot: v["texture"] for slot, v in m["maps"].items()},
    }


def texture_infos(k: Kn5) -> list[dict]:
    out = []
    for t in k.textures:
        mv = memoryview(k.buf)[t["offset"]:t["offset"] + t["length"]]
        try:
            info = T.public_info(T.texture_info(mv if T.sniff(mv) == "dds" else bytes(mv)))
        finally:
            mv.release()
        info["name"] = t["name"]
        info["bytes"] = t["length"]
        out.append(info)
    return out


def build(kn5_path: str, out_dir: str) -> None:
    tmp_dir = out_dir + ".tmp%d" % threading.get_ident()
    if os.path.isdir(tmp_dir):
        shutil.rmtree(tmp_dir, ignore_errors=True)
    os.makedirs(tmp_dir, exist_ok=True)
    with Kn5(kn5_path) as k:
        buf = k.buf
        meshes = []
        offset = 0
        geo_path = os.path.join(tmp_dir, "geometry.bin.gz")
        with gzip.open(geo_path, "wb", compresslevel=5) as gz:
            for m in k.meshes:
                vcount, icount = m["vCount"], m["iCount"]
                # Se copian los bytes antes de usar numpy: un arreglo sobre el mmap impediría cerrarlo
                if m["stride"] == VERTEX_BYTES:
                    vb = buf[m["vOff"]:m["vOff"] + vcount * VERTEX_BYTES]
                else:
                    raw = buf[m["vOff"]:m["vOff"] + vcount * m["stride"]]
                    arr = np.frombuffer(raw, np.uint8).reshape(-1, m["stride"])
                    vb = np.ascontiguousarray(arr[:, :VERTEX_BYTES]).tobytes()
                    del arr, raw
                idx = np.frombuffer(buf[m["iOff"]:m["iOff"] + icount * 2], np.uint16)
                bad = icount % 3 != 0 or (icount and int(idx.max()) >= vcount)
                if bad:
                    icount = 0
                ib = idx.tobytes() if icount else b""
                pad = (-len(ib)) % 4
                entry = {"v": offset, "vc": vcount, "i": offset + len(vb), "ic": icount}
                if m["skinned"]:
                    entry["sk"] = 1
                if bad:
                    entry["bad"] = 1
                if vcount:
                    pos = np.frombuffer(vb, np.float32).reshape(-1, 11)[:, :3]
                    entry["min"] = [_round(x) for x in pos.min(axis=0)]
                    entry["max"] = [_round(x) for x in pos.max(axis=0)]
                meshes.append(entry)
                gz.write(vb)
                gz.write(ib)
                if pad:
                    gz.write(b"\0" * pad)
                offset += len(vb) + len(ib) + pad
        model = {
            "v": FORMAT_VERSION,
            "file": os.path.basename(kn5_path),
            "textures": texture_infos(k),
            "materials": [_material_json(m) for m in k.materials],
            "meshes": meshes,
            "bytes": offset,
            "root": _node_json(k.root),
        }
    with open(os.path.join(tmp_dir, "model.json"), "w", encoding="utf-8") as f:
        json.dump(model, f, ensure_ascii=False, separators=(",", ":"))
    if os.path.isdir(out_dir):
        shutil.rmtree(out_dir, ignore_errors=True)
    os.replace(tmp_dir, out_dir)


class ModelCache:
    def __init__(self, cache_dir: str):
        self.root = os.path.join(cache_dir, "models")
        os.makedirs(self.root, exist_ok=True)

    def _dir(self, kn5_path: str) -> str:
        key = hashlib.sha1(os.path.normcase(os.path.abspath(kn5_path)).encode("utf-8")).hexdigest()[:16]
        return os.path.join(self.root, key, "%s-v%d" % (file_stamp(kn5_path), FORMAT_VERSION))

    def ensure(self, kn5_path: str) -> str:
        out_dir = self._dir(kn5_path)
        if os.path.isfile(os.path.join(out_dir, "model.json")):
            return out_dir
        with _lock_for(out_dir):
            if os.path.isfile(os.path.join(out_dir, "model.json")):
                return out_dir
            parent = os.path.dirname(out_dir)
            if os.path.isdir(parent):
                for old in os.listdir(parent):
                    p = os.path.join(parent, old)
                    if p != out_dir and ".tmp" not in old:
                        shutil.rmtree(p, ignore_errors=True)
            build(kn5_path, out_dir)
        return out_dir

    def model_path(self, kn5_path: str) -> str:
        return os.path.join(self.ensure(kn5_path), "model.json")

    def geometry_path(self, kn5_path: str) -> str:
        return os.path.join(self.ensure(kn5_path), "geometry.bin.gz")
