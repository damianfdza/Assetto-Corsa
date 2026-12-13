"""Lector de archivos KN5 de Assetto Corsa (formato sc6969, versiones 5 y 6).

Basado en la estructura que usa Content Manager (AcTools.Kn5File). No modifica
los archivos: solo los lee con mmap y devuelve offsets para copiar datos crudos.
Adaptado de Content Manager / AcTools (https://github.com/gro-ove/actools), licencia Ms-PL.
"""
from __future__ import annotations

import mmap
import os
import struct

MAGIC = b"sc6969"
NODE_BASE, NODE_MESH, NODE_SKINNED = 1, 2, 3
VERTEX_STRIDE = 44          # pos3 normal3 uv2 tangent3 (float32)
SKINNED_VERTEX_STRIDE = 76  # + weights4 + bone indices4


class Kn5Error(Exception):
    pass


def _decode(raw: bytes) -> str:
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return raw.decode("cp1252", errors="replace")


class _Reader:
    __slots__ = ("b", "p", "n")

    def __init__(self, buf, pos=0):
        self.b = buf
        self.p = pos
        self.n = len(buf)

    def need(self, size):
        if size < 0 or self.p + size > self.n:
            raise Kn5Error(f"Lectura fuera del archivo en {self.p} (+{size})")

    def i32(self):
        self.need(4)
        v = struct.unpack_from("<i", self.b, self.p)[0]
        self.p += 4
        return v

    def u32(self):
        self.need(4)
        v = struct.unpack_from("<I", self.b, self.p)[0]
        self.p += 4
        return v

    def f32(self):
        self.need(4)
        v = struct.unpack_from("<f", self.b, self.p)[0]
        self.p += 4
        return v

    def floats(self, count):
        self.need(4 * count)
        v = struct.unpack_from(f"<{count}f", self.b, self.p)
        self.p += 4 * count
        return list(v)

    def u8(self):
        self.need(1)
        v = self.b[self.p]
        self.p += 1
        return v

    def string(self):
        size = self.i32()
        if size < 0 or size > 1 << 16:
            raise Kn5Error(f"Cadena inválida ({size} bytes) en {self.p - 4}")
        self.need(size)
        raw = bytes(self.b[self.p:self.p + size])
        self.p += size
        return _decode(raw)

    def skip(self, size):
        self.need(size)
        self.p += size


class Kn5:
    """Contenido de un KN5: texturas (offsets), materiales y árbol de nodos."""

    def __init__(self, path: str):
        self.path = path
        self._file = open(path, "rb")
        try:
            self.size = os.fstat(self._file.fileno()).st_size
            self.buf = mmap.mmap(self._file.fileno(), 0, access=mmap.ACCESS_READ)
        except Exception:
            self._file.close()
            raise
        try:
            self._parse()
        except Exception:
            self.close()
            raise

    def close(self):
        try:
            self.buf.close()
        finally:
            self._file.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    # ------------------------------------------------------------------ parse
    def _parse(self):
        r = _Reader(self.buf)
        r.need(6)
        if bytes(self.buf[0:6]) != MAGIC:
            raise Kn5Error("No es un KN5 (cabecera distinta de sc6969); puede estar cifrado")
        r.p = 6
        self.version = r.i32()
        if self.version > 6:
            raise Kn5Error(f"Versión de KN5 no soportada: {self.version}")
        if self.version > 5:
            r.i32()

        self.textures = []
        for _ in range(r.i32()):
            active = r.i32()
            name = r.string()
            length = r.u32()
            r.need(length)
            self.textures.append({"name": name, "offset": r.p, "length": length, "active": active})
            r.p += length

        self.materials = []
        for _ in range(r.i32()):
            mat = {"name": r.string(), "shader": r.string()}
            mat["blendMode"] = r.u8()
            mat["alphaTested"] = r.u8() != 0
            mat["depthMode"] = r.i32() if self.version > 4 else 0
            props = {}
            for _ in range(r.i32()):
                pname = r.string()
                a = r.f32()
                b = r.floats(2)
                c = r.floats(3)
                d = r.floats(4)
                props[pname] = {"a": a, "b": b, "c": c, "d": d}
            mat["props"] = props
            maps = {}
            for _ in range(r.i32()):
                slot_name = r.string()
                slot = r.i32()
                tex = r.string()
                maps[slot_name] = {"slot": slot, "texture": tex}
            mat["maps"] = maps
            self.materials.append(mat)

        self.meshes = []
        self.root = self._read_node(r, depth=0)
        self.end = r.p

    def _read_node(self, r: _Reader, depth: int):
        if depth > 256:
            raise Kn5Error("Árbol de nodos demasiado profundo")
        node_class = r.i32()
        name = r.string()
        children_count = r.i32()
        active = r.u8() != 0
        node = {"name": name, "active": active}

        if node_class == NODE_BASE:
            node["type"] = "base"
            node["matrix"] = r.floats(16)
        elif node_class in (NODE_MESH, NODE_SKINNED):
            skinned = node_class == NODE_SKINNED
            node["type"] = "mesh"
            node["castShadows"] = r.u8() != 0
            node["visible"] = r.u8() != 0
            node["transparent"] = r.u8() != 0
            bones = []
            if skinned:
                for _ in range(r.i32()):
                    bones.append({"name": r.string(), "matrix": r.floats(16)})
            vcount = r.u32()
            stride = SKINNED_VERTEX_STRIDE if skinned else VERTEX_STRIDE
            r.need(vcount * stride)
            voff = r.p
            r.p += vcount * stride
            icount = r.u32()
            r.need(icount * 2)
            ioff = r.p
            r.p += icount * 2
            node["material"] = r.u32()
            node["layer"] = r.u32()
            if skinned:
                r.skip(8)
                node["lodIn"], node["lodOut"] = 0.0, 0.0
                node["renderable"] = True
            else:
                node["lodIn"] = r.f32()
                node["lodOut"] = r.f32()
                r.floats(4)  # esfera envolvente
                node["renderable"] = r.u8() != 0
            mesh = {
                "skinned": skinned, "vOff": voff, "vCount": vcount, "stride": stride,
                "iOff": ioff, "iCount": icount, "bones": bones,
            }
            node["mesh"] = len(self.meshes)
            self.meshes.append(mesh)
        else:
            raise Kn5Error(f"Clase de nodo desconocida {node_class} en '{name}'")

        if children_count < 0 or children_count > 100000:
            raise Kn5Error(f"Número de hijos inválido en '{name}'")
        node["children"] = [self._read_node(r, depth + 1) for _ in range(children_count)]
        return node

    # --------------------------------------------------------------- helpers
    def texture_bytes(self, index: int) -> bytes:
        t = self.textures[index]
        return bytes(self.buf[t["offset"]:t["offset"] + t["length"]])

    def texture_index(self) -> dict:
        return {t["name"].lower(): i for i, t in enumerate(self.textures)}

    def iter_nodes(self):
        stack = [self.root]
        while stack:
            n = stack.pop()
            yield n
            stack.extend(reversed(n["children"]))
