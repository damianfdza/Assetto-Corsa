"""Texturas de Assetto Corsa: lectura de cabeceras, decodificación y conversión para el navegador.

Salidas:
  ctex  - bloques BCn originales (DXT1/3/5, BC4, BC5, BC7) con sus mipmaps, sin recomprimir.
  webp  - RGBA decodificado en WebP sin pérdida; conserva el color bajo alfa 0.
  raw   - RGBA8 sin comprimir (con gzip en HTTP), para navegadores que pierden el color bajo alfa 0.
"""
from __future__ import annotations

import io
import json
import math
import struct

import numpy as np
from PIL import Image

Image.MAX_IMAGE_PIXELS = None  # panoramas de 16384x8192

BLOCK_BYTES = {"BC1": 8, "BC2": 16, "BC3": 16, "BC4": 8, "BC5": 16, "BC6H": 16, "BC7": 16}
FOURCC_FORMATS = {
    b"DXT1": "BC1", b"DXT2": "BC2", b"DXT3": "BC2", b"DXT4": "BC3", b"DXT5": "BC3",
    b"ATI1": "BC4", b"BC4U": "BC4", b"BC4S": "BC4", b"ATI2": "BC5", b"BC5U": "BC5", b"BC5S": "BC5",
}
DXGI_BC = {70: "BC1", 71: "BC1", 72: "BC1", 73: "BC2", 74: "BC2", 75: "BC2", 76: "BC3", 77: "BC3", 78: "BC3",
           79: "BC4", 80: "BC4", 81: "BC4", 82: "BC5", 83: "BC5", 84: "BC5", 94: "BC6H", 95: "BC6H", 96: "BC6H",
           97: "BC7", 98: "BC7", 99: "BC7"}
# DXGI sin comprimir: (bits, rmask, gmask, bmask, amask)
DXGI_MASKS = {
    27: (32, 0xFF, 0xFF00, 0xFF0000, 0xFF000000), 28: (32, 0xFF, 0xFF00, 0xFF0000, 0xFF000000),
    29: (32, 0xFF, 0xFF00, 0xFF0000, 0xFF000000), 87: (32, 0xFF0000, 0xFF00, 0xFF, 0xFF000000),
    91: (32, 0xFF0000, 0xFF00, 0xFF, 0xFF000000), 88: (32, 0xFF0000, 0xFF00, 0xFF, 0),
    93: (32, 0xFF0000, 0xFF00, 0xFF, 0), 61: (8, 0xFF, 0, 0, 0), 60: (8, 0xFF, 0, 0, 0),
    49: (16, 0xFF, 0xFF00, 0, 0), 65: (8, 0, 0, 0, 0xFF), 85: (16, 0xF800, 0x7E0, 0x1F, 0),
    86: (16, 0x7C00, 0x3E0, 0x1F, 0x8000), 115: (16, 0xF00, 0xF0, 0xF, 0xF000),
    24: (32, 0x3FF, 0xFFC00, 0x3FF00000, 0xC0000000),
}
# DXGI y D3DFMT con canales de 16/32 bits: (tipo numpy, canales)
DXGI_WIDE = {10: ("<f2", 4), 11: ("<u2", 4), 2: ("<f4", 4), 54: ("<f2", 1), 41: ("<f4", 1), 56: ("<u2", 1),
             34: ("<f2", 2), 35: ("<u2", 2), 16: ("<f4", 2)}
D3DFMT_WIDE = {36: ("<u2", 4), 113: ("<f2", 4), 116: ("<f4", 4), 111: ("<f2", 1), 114: ("<f4", 1),
               112: ("<f2", 2), 115: ("<f4", 2), 34: ("<u2", 2), 81: None}

DDPF_ALPHAPIXELS, DDPF_ALPHA, DDPF_FOURCC, DDPF_RGB, DDPF_LUMINANCE = 0x1, 0x2, 0x4, 0x40, 0x20000


class TextureError(Exception):
    pass


def sniff(data) -> str:
    head = bytes(data[:12])
    if head[:4] == b"DDS ":
        return "dds"
    if head[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if head[:3] == b"\xff\xd8\xff":
        return "jpg"
    if head[:2] == b"BM":
        return "bmp"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    return "other"


def dds_info(data) -> dict | None:
    if len(data) < 128 or bytes(data[:4]) != b"DDS ":
        return None
    _size, flags, height, width, _pitch, _depth, mips = struct.unpack_from("<7I", data, 4)
    pf_flags, fourcc, bitcount, rmask, gmask, bmask, amask = struct.unpack_from("<I4s5I", data, 80)
    caps2 = struct.unpack_from("<I", data, 112)[0]
    offset = 128
    info = {"kind": "dds", "w": int(width), "h": int(height), "mips": max(1, int(mips)), "offset": offset}
    if width == 0 or height == 0 or width > 32768 or height > 32768:
        return None
    if caps2 & 0x200:
        info["cube"] = True
    fmt = None
    if pf_flags & DDPF_FOURCC:
        if fourcc == b"DX10":
            if len(data) < 148:
                return None
            dxgi = struct.unpack_from("<I", data, 128)[0]
            info["offset"] = offset = 148
            info["dxgi"] = int(dxgi)
            if dxgi in DXGI_BC:
                fmt = DXGI_BC[dxgi]
            elif dxgi in DXGI_MASKS:
                bits, r, g, b, a = DXGI_MASKS[dxgi]
                fmt = "MASK"
                info.update(bits=bits, masks=[r, g, b, a], pf=(DDPF_RGB | (DDPF_ALPHAPIXELS if a else 0)) if (r or g or b) else DDPF_ALPHA)
            elif dxgi in DXGI_WIDE:
                fmt = "WIDE"
                info["wide"] = DXGI_WIDE[dxgi]
            else:
                fmt = "DXGI%d" % dxgi
        elif fourcc in FOURCC_FORMATS:
            fmt = FOURCC_FORMATS[fourcc]
        else:
            code = struct.unpack("<I", fourcc)[0]
            if D3DFMT_WIDE.get(code):
                fmt = "WIDE"
                info["wide"] = D3DFMT_WIDE[code]
            else:
                fmt = "FOURCC:" + fourcc.decode("latin-1", "replace")
    else:
        if bitcount not in (8, 16, 24, 32):
            return None
        fmt = "MASK"
        info.update(bits=int(bitcount), masks=[int(rmask), int(gmask), int(bmask), int(amask)], pf=int(pf_flags))
    info["fmt"] = fmt
    full = int(math.floor(math.log2(max(width, height)))) + 1
    info["fullChain"] = info["mips"] >= full
    if fmt in BLOCK_BYTES:
        info["alpha"] = fmt in ("BC1", "BC2", "BC3", "BC7")
    elif fmt == "MASK":
        info["alpha"] = bool(info["pf"] & (DDPF_ALPHAPIXELS | DDPF_ALPHA)) and bool(info["masks"][3])
    elif fmt == "WIDE":
        info["alpha"] = info["wide"][1] == 4
    else:
        info["alpha"] = True
    return info


def texture_info(data) -> dict:
    kind = sniff(data)
    if kind == "dds":
        info = dds_info(data)
        if info is None:
            return {"kind": "dds", "fmt": "invalid", "w": 0, "h": 0, "mips": 1, "alpha": False, "fullChain": False}
        return info
    try:
        with Image.open(io.BytesIO(bytes(data))) as im:
            w, h = im.size
            alpha = im.mode in ("RGBA", "LA", "PA", "RGBa", "La") or "transparency" in im.info
            return {"kind": kind, "fmt": im.mode, "w": w, "h": h, "mips": 1, "alpha": alpha, "fullChain": False}
    except Exception:
        return {"kind": kind, "fmt": "invalid", "w": 0, "h": 0, "mips": 1, "alpha": False, "fullChain": False}


def public_info(info: dict) -> dict:
    out = {k: info[k] for k in ("kind", "fmt", "w", "h", "mips", "alpha", "fullChain") if k in info}
    return out


# ---------------------------------------------------------------- decodificación

def _scale_channel(px: np.ndarray, mask: int, default: int, count: int) -> np.ndarray:
    if not mask:
        return np.full(count, default, np.uint8)
    shift = (mask & -mask).bit_length() - 1
    bits = bin(mask).count("1")
    v = (px & np.uint32(mask)) >> np.uint32(shift)
    if bits == 8:
        return v.astype(np.uint8)
    maxv = (1 << bits) - 1
    return ((v.astype(np.uint64) * 255 + maxv // 2) // maxv).astype(np.uint8)


def _decode_mask(data, info: dict) -> Image.Image:
    w, h, bits = info["w"], info["h"], info["bits"]
    bpp = bits // 8
    count = w * h
    off = info["offset"]
    if off + count * bpp > len(data):
        raise TextureError("DDS incompleto")
    raw = np.frombuffer(data, np.uint8, count * bpp, off)
    if bpp == 4:
        px = raw.view("<u4").astype(np.uint32)
    elif bpp == 2:
        px = raw.view("<u2").astype(np.uint32)
    elif bpp == 3:
        r3 = raw.reshape(-1, 3).astype(np.uint32)
        px = r3[:, 0] | (r3[:, 1] << 8) | (r3[:, 2] << 16)
    else:
        px = raw.astype(np.uint32)
    rm, gm, bm, am = info["masks"]
    pf = info["pf"]
    has_alpha = bool(pf & (DDPF_ALPHAPIXELS | DDPF_ALPHA)) and am
    if pf & DDPF_LUMINANCE:
        lum = _scale_channel(px, rm or 0xFF, 0, count)
        r = g = b = lum
    elif (pf & DDPF_ALPHA) and not (pf & DDPF_RGB):
        r = g = b = np.zeros(count, np.uint8)
        has_alpha = True
        am = am or 0xFF
    else:
        r = _scale_channel(px, rm, 0, count)
        g = _scale_channel(px, gm, 0, count)
        b = _scale_channel(px, bm, 0, count)
    a = _scale_channel(px, am, 255, count) if has_alpha else np.full(count, 255, np.uint8)
    arr = np.stack([r, g, b, a], axis=1).reshape(h, w, 4)
    return Image.fromarray(arr, "RGBA")


def _decode_wide(data, info: dict) -> Image.Image:
    dtype, channels = info["wide"]
    w, h = info["w"], info["h"]
    count = w * h * channels
    itemsize = np.dtype(dtype).itemsize
    off = info["offset"]
    if off + count * itemsize > len(data):
        raise TextureError("DDS incompleto")
    v = np.frombuffer(data, dtype, count, off).astype(np.float32).reshape(h, w, channels)
    if dtype.endswith("u2"):
        v = v / 65535.0
    v = np.clip(v, 0.0, 1.0)
    v = (v * 255.0 + 0.5).astype(np.uint8)
    out = np.zeros((h, w, 4), np.uint8)
    out[..., 3] = 255
    out[..., :channels] = v[..., :4]
    return Image.fromarray(out, "RGBA")


def _normalized_dds(info: dict, data) -> bytes:
    """Cabecera DDS limpia (DX10) con solo el nivel 0, para Pillow."""
    fmt = info["fmt"]
    dxgi = {"BC1": 71, "BC2": 74, "BC3": 77, "BC4": 80, "BC5": 83, "BC6H": 95, "BC7": 98}[fmt]
    w, h = info["w"], info["h"]
    size = max(1, (w + 3) // 4) * max(1, (h + 3) // 4) * BLOCK_BYTES[fmt]
    off = info["offset"]
    body = bytes(data[off:off + size])
    if len(body) < size:
        raise TextureError("DDS incompleto")
    header = bytearray(148)
    header[0:4] = b"DDS "
    struct.pack_into("<7I", header, 4, 124, 0x1 | 0x2 | 0x4 | 0x1000 | 0x80000, h, w, size, 0, 1)
    struct.pack_into("<II4s5I", header, 76, 32, DDPF_FOURCC, b"DX10", 0, 0, 0, 0, 0)
    struct.pack_into("<I", header, 108, 0x1000)
    struct.pack_into("<5I", header, 128, dxgi, 3, 0, 1, 0)
    return bytes(header) + body


def decode(data, info: dict | None = None) -> Image.Image:
    """Decodifica el nivel 0 a una imagen RGB o RGBA sin mezclar canales."""
    if info is None:
        info = texture_info(data)
    kind = info.get("kind")
    if kind == "dds":
        fmt = info.get("fmt")
        if fmt == "MASK":
            return _decode_mask(data, info)
        if fmt == "WIDE":
            return _decode_wide(data, info)
        if fmt not in BLOCK_BYTES:
            raise TextureError("Formato DDS no soportado: %s" % fmt)
        try:
            im = Image.open(io.BytesIO(bytes(data)))
            im.load()
        except Exception:
            im = Image.open(io.BytesIO(_normalized_dds(info, data)))
            im.load()
        if fmt == "BC4":
            # D3D devuelve (r, 0, 0, 1)
            band = im.getchannel(0) if im.mode != "L" else im
            zero = Image.new("L", im.size, 0)
            return Image.merge("RGB", (band, zero, zero))
        if fmt == "BC5" and im.mode == "RGB":
            r, g, _b = im.split()
            return Image.merge("RGB", (r, g, Image.new("L", im.size, 0)))
        return _normalize_mode(im)
    with Image.open(io.BytesIO(bytes(data))) as im:
        im.load()
        return _normalize_mode(im)


def _normalize_mode(im: Image.Image) -> Image.Image:
    if im.mode in ("RGB", "RGBA"):
        return im
    if im.mode == "P":
        return im.convert("RGBA") if "transparency" in im.info else im.convert("RGB")
    if im.mode in ("LA", "La", "PA", "RGBa"):
        return im.convert("RGBA")
    if im.mode in ("I;16", "I;16B", "I;16L", "I"):
        arr = np.asarray(im).astype(np.float32)
        arr = np.clip(arr / (65535.0 if arr.max() > 255 else 255.0), 0, 1)
        return Image.fromarray((arr * 255 + 0.5).astype(np.uint8), "L").convert("RGB")
    if im.mode == "F":
        arr = np.clip(np.asarray(im), 0, 1)
        return Image.fromarray((arr * 255 + 0.5).astype(np.uint8), "L").convert("RGB")
    return im.convert("RGBA" if "A" in im.mode else "RGB")


def fit_size(w: int, h: int, max_dim: int) -> tuple[int, int]:
    if max(w, h) <= max_dim:
        return w, h
    s = max_dim / float(max(w, h))
    return max(1, int(round(w * s))), max(1, int(round(h * s)))


def resize_bands(im: Image.Image, size: tuple[int, int]) -> Image.Image:
    """Reduce cada canal por separado: Pillow premultiplica RGBA y perdería el color bajo alfa 0."""
    if im.size == size:
        return im
    bands = []
    for band in im.split():
        b = band
        while b.width >= size[0] * 2 and b.height >= size[1] * 2:
            b = b.reduce(2)
        if b.size != size:
            b = b.resize(size, Image.LANCZOS)
        bands.append(b)
    return Image.merge(im.mode, bands)


def drop_useless_alpha(im: Image.Image) -> Image.Image:
    if im.mode == "RGBA":
        lo, _hi = im.getchannel("A").getextrema()
        if lo == 255:
            return im.convert("RGB")
    return im


def to_webp(im: Image.Image) -> bytes:
    buf = io.BytesIO()
    im.save(buf, "WEBP", lossless=True, quality=0, method=0, exact=True)
    return buf.getvalue()


def to_raw(im: Image.Image) -> bytes:
    rgba = im.convert("RGBA") if im.mode != "RGBA" else im
    head = struct.pack("<4sII", b"RGBA", rgba.width, rgba.height)
    return head + rgba.tobytes()


def bc_levels(info: dict, total_len: int) -> list[tuple[int, int, int, int]]:
    """(ancho, alto, desplazamiento, bytes) de cada mipmap presente en el archivo."""
    fmt = info["fmt"]
    bb = BLOCK_BYTES[fmt]
    w, h, off = info["w"], info["h"], info["offset"]
    out = []
    for _ in range(info["mips"]):
        size = max(1, (w + 3) // 4) * max(1, (h + 3) // 4) * bb
        if off + size > total_len:
            break
        out.append((w, h, off, size))
        off += size
        if w == 1 and h == 1:
            break
        w, h = max(1, w // 2), max(1, h // 2)
    return out


def _block_ok(w: int, h: int) -> bool:
    return (w % 4 == 0 or w in (1, 2)) and (h % 4 == 0 or h in (1, 2))


def to_ctex(data, info: dict, max_dim: int) -> bytes | None:
    """Contenedor simple con los bloques BCn originales; None si WebGL no puede usarlos."""
    fmt = info.get("fmt")
    if info.get("kind") != "dds" or fmt not in BLOCK_BYTES or fmt == "BC6H":
        return None
    levels = bc_levels(info, len(data))
    if not levels:
        return None
    start = next((i for i, lv in enumerate(levels) if max(lv[0], lv[1]) <= max_dim), None)
    if start is None:
        return None
    sel = levels[start:]
    w0, h0 = sel[0][0], sel[0][1]
    if w0 % 4 or h0 % 4:
        return None
    # Como CM: se usan los mipmaps que trae el DDS, aunque la cadena no llegue a 1x1.
    # WebGL exige que cada nivel mida múltiplo de 4 (o 1 o 2): se corta en el primero que no cumpla.
    k = 1
    while k < len(sel) and _block_ok(sel[k][0], sel[k][1]):
        k += 1
    sel = sel[:k]
    header = json.dumps({"fmt": fmt, "w": w0, "h": h0,
                         "levels": [[lv[0], lv[1], lv[3]] for lv in sel]}).encode("utf-8")
    pad = (-(12 + len(header))) % 16
    header += b" " * pad
    parts = [struct.pack("<4sII", b"CTEX", 1, len(header)), header]
    for lv in sel:
        parts.append(bytes(data[lv[2]:lv[2] + lv[3]]))
    return b"".join(parts)


def convert(data, fmt: str, max_dim: int) -> tuple[bytes, str]:
    """Convierte bytes de textura al formato pedido. Devuelve (bytes, tipo MIME)."""
    info = texture_info(data)
    if fmt == "ctex":
        out = to_ctex(data, info, max_dim)
        if out is None:
            raise TextureError("No se puede enviar comprimida")
        return out, "application/octet-stream"
    im = decode(data, info)
    w, h = fit_size(im.width, im.height, min(max_dim, 16383))
    im = resize_bands(im, (w, h))
    if fmt == "raw":
        return to_raw(im), "application/octet-stream"
    im = drop_useless_alpha(im)
    return to_webp(im), "image/webp"
