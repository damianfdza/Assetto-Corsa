"""Lectura de presets de Custom Showroom de Content Manager (*.cmpreset).

Adaptado de Content Manager / AcTools (https://github.com/gro-ove/actools), licencia Ms-PL.
"""
from __future__ import annotations

import base64
import json
import math
import os
import zlib

from catalog import load_json_lenient


def list_presets(folder: str) -> list[str]:
    try:
        names = [f[:-9] for f in os.listdir(folder) if f.lower().endswith(".cmpreset")]
    except OSError:
        return []
    return sorted(names, key=lambda s: s.lower())


def preset_path(folder: str, name: str) -> str | None:
    if not name or any(ch in name for ch in '/\\:*?"<>|') or name in (".", ".."):
        return None
    path = os.path.join(folder, name + ".cmpreset")
    return path if os.path.isfile(path) else None


def _color(value, default=(1.0, 1.0, 1.0)) -> list[float]:
    if not isinstance(value, str):
        return list(default)
    v = value.strip().lstrip("#")
    try:
        if len(v) == 8:
            return [int(v[2:4], 16) / 255.0, int(v[4:6], 16) / 255.0, int(v[6:8], 16) / 255.0]
        if len(v) == 6:
            return [int(v[0:2], 16) / 255.0, int(v[2:4], 16) / 255.0, int(v[4:6], 16) / 255.0]
    except ValueError:
        pass
    return list(default)


def _f(data: dict, key: str, default: float) -> float:
    try:
        v = data.get(key, default)
        return float(v) if v is not None else default
    except (TypeError, ValueError):
        return default


def _b(data: dict, key: str, default: bool) -> bool:
    v = data.get(key, default)
    return bool(v) if v is not None else default


def _vec(value, default) -> list[float]:
    if isinstance(value, (list, tuple)) and len(value) >= 3:
        try:
            return [float(value[0]), float(value[1]), float(value[2])]
        except (TypeError, ValueError):
            return list(default)
    if isinstance(value, str):
        parts = value.replace(";", ",").split(",")
        try:
            return [float(p) for p in parts[:3]]
        except ValueError:
            return list(default)
    return list(default)


def light_direction(theta_deg: float, phi_deg: float) -> list[float]:
    """MathF.ToVector3Deg de CM: vector hacia la luz."""
    theta = math.pi / 2 - math.radians(theta_deg)
    phi = math.radians(phi_deg)
    return [math.sin(theta) * math.cos(phi), math.cos(theta), math.sin(theta) * math.sin(phi)]


def _scale(c: list[float], k: float) -> list[float]:
    return [x * k for x in c]


def load_preset(path: str) -> dict:
    raw = load_json_lenient(path)
    if not raw:
        with open(path, "rb") as f:
            raw = json.loads(f.read().decode("utf-8-sig"), strict=False)
    d = raw
    amb_down = _color(d.get("AmbientDownColor"), (0.588, 0.588, 0.588))
    amb_up = _color(d.get("AmbientUpColor"), (0.784, 0.784, 0.784))
    amb_k = _f(d, "AmbientBrightness", 2.0)
    light_k = _f(d, "LightBrightness", 1.5)
    bg_k = _f(d, "BackgroundBrightness", 1.0)
    cubemap_ambient = _f(d, "CubemapAmbientValue", 0.5)
    if _b(d, "CubemapAmbientWhite", True):
        cubemap_ambient = -cubemap_ambient

    lights = []
    for item in d.get("ExtraLights") or []:
        if not isinstance(item, dict) or not item.get("enabled", True):
            continue
        ltype = int(item.get("type", 1) or 1)
        brightness = float(item.get("brightness", 1.0) or 0.0)
        lights.append({
            "type": ltype,
            "name": item.get("name"),
            "pos": _vec(item.get("pos"), (0.0, 2.0, 0.0)),
            "dir": _vec(item.get("direction"), (0.0, -1.0, 0.0)),
            "color": _scale(_color(item.get("color"), (1, 1, 1)), brightness),
            "range": float(item.get("range", 2.0) or 2.0),
            "shadows": bool(item.get("shadows", False)),
            "smooth": bool(item.get("shadowsSmooth", True)),
            "shadowsRes": int(item.get("shadowsResolution", 1024) or 1024),
            "specular": item.get("speculars", True) is not False,
            "angle": float(item.get("angle", 0.5) or 0.5),
            "spotFocus": float(item.get("spotFocus", 0.5) or 0.5),
        })

    cam_pos = _vec(d.get("CameraPosition"), (3.29, 1.10, 4.93))
    cam_look = _vec(d.get("CameraLookAt"), (0.0, 0.0, 0.0))
    return {
        "showroom": d.get("ShowroomId") or None,
        "ambientDown": _scale(amb_down, amb_k),
        "ambientRange": _scale([u - w for u, w in zip(amb_up, amb_down)], amb_k),
        "background": _scale(_color(d.get("BackgroundColor"), (0.2, 0.2, 0.2)), bg_k),
        "lightColor": _scale(_color(d.get("LightColor"), (1, 1, 1)), light_k),
        "lightDir": light_direction(_f(d, "Lightθ", 50.0), _f(d, "Lightφ", 104.0)),
        "reflectionPower": _f(d, "MaterialsReflectiveness", 1.0),
        "customReflection": _b(d, "UseCustomReflectionCubemap", False) and bool(d.get("CustomReflectionCubemap")),
        "customReflectionBrightness": _f(d, "CustomReflectionBrightness", 1.5),
        "cubemapAmbient": cubemap_ambient,
        "cubemapSize": int(_f(d, "CubemapReflectionMapSize", 2048)),
        "carShadowsOpacity": _f(d, "CarShadowsOpacity", 1.0),
        "shadows": _b(d, "EnableShadows", True),
        "shadowMapSize": int(_f(d, "ShadowMapSize", 2048)),
        "pcss": _b(d, "UsePcss", False),
        "pcssSceneScale": _f(d, "PcssSceneScale", 0.06),
        "pcssLightScale": _f(d, "PcssLightScale", 2.0),
        "tone": {
            "mapping": int(_f(d, "ToneMapping", 1)),
            "exposure": _f(d, "ToneExposure", 0.8),
            "gamma": _f(d, "ToneGamma", 1.0),
            "whitePoint": _f(d, "ToneWhitePoint", 1.66),
        },
        "bloom": _b(d, "UseBloom", True),
        "bloomRadius": _f(d, "BloomRadiusMultiplier", 1.0),
        "dither": _b(d, "UseDither", False),
        "fxaa": _b(d, "UseFxaa", True),
        "ao": {"enabled": _b(d, "UseAo", False), "type": d.get("AoType"), "opacity": _f(d, "SsaoOpacity", 0.3),
               "radius": _f(d, "AoRadius", 1.0)},
        "camera": {"position": cam_pos, "lookAt": cam_look, "fov": _f(d, "CameraFov", 32.0),
                   "tilt": _f(d, "CameraTilt", 0.0), "orbit": _b(d, "CameraOrbitMode", True)},
        "lights": lights,
    }


def reflection_image(path: str) -> bytes | None:
    """Imagen del reflejo personalizado: base64 de datos comprimidos con deflate."""
    raw = load_json_lenient(path)
    blob = raw.get("CustomReflectionCubemap") if raw else None
    if not blob or not isinstance(blob, str):
        return None
    data = base64.b64decode(blob)
    for wbits in (-15, 15, 31):
        try:
            return zlib.decompress(data, wbits)
        except zlib.error:
            continue
    return data
