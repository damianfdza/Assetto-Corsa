# Guía para desarrolladores

Showroom Web Local tiene dos partes: un servidor Python que lee los archivos de Assetto Corsa y una
página web que dibuja los autos con three.js, imitando el renderizador "Dark" de Content Manager (CM).

```
Navegador (static/, three.js)  <-- HTTP -->  server/app.py  <-- lee -->  Assetto Corsa y presets de CM
                                                   |
                                                 cache/  (modelos y texturas ya convertidos)
```

## Preparar el entorno

1. Windows 10 u 11, Python 3.10 o superior (probado con 3.12) y Assetto Corsa.
2. `pip install -r requirements.txt` (numpy y Pillow).
3. `python server\app.py --open`. La primera vez crea `config.json` con la carpeta del juego que
   encuentra en Steam; edítelo si hace falta (claves en el [README](../README.md#configuración)).

El servidor usa solo la biblioteca estándar de Python, numpy y Pillow. La página no necesita compilación:
son módulos ES y three.js está incluido en `static/vendor/three/`.

## Servidor (`server/`)

| Módulo | Qué hace |
|---|---|
| `app.py` | Servidor HTTP (`ThreadingHTTPServer`), rutas `/api/...`, archivos estáticos, gzip, ETag y configuración |
| `catalog.py` | Autos, skins y showrooms instalados. Elige el KN5 principal como CM: `lods.ini` (LOD_HR o LOD_0) o el más grande |
| `kn5.py` | Lector de KN5 (`sc6969`, versiones 5 y 6) con mmap |
| `models.py` | Convierte un KN5 en `model.json` (árbol, materiales, texturas) y `geometry.bin.gz` (vértices de 44 bytes e índices) |
| `textures.py` | Texturas DDS, PNG y JPG: bloques BCn tal cual (`ctex`), WebP sin pérdida (`webp`) o RGBA8 (`raw`) |
| `acd.py` | Datos del auto desde `data.acd` (clave derivada del nombre de la carpeta) o desde la carpeta `data/` |
| `preset.py` | Presets `*.cmpreset` de Custom Showroom e imagen de reflejo personalizado |

### API

| Ruta | Respuesta |
|---|---|
| `GET /api/info` | Presets, preset por defecto, IPs de la red local y si encontró Assetto Corsa |
| `GET /api/cars` (`?refresh=1`) | Lista de autos |
| `GET /api/showrooms` | Lista de showrooms |
| `GET /api/preset/<nombre>` | Preset en JSON |
| `GET /api/preset/<nombre>/reflection` | Imagen del reflejo personalizado (PNG) |
| `GET /api/car/<id>` | Detalle del auto y datos de `data.acd` |
| `GET /api/<car\|showroom>/<id>/model.json` | Árbol de nodos, materiales y texturas |
| `GET /api/<car\|showroom>/<id>/geometry` | Vértices e índices (gzip) |
| `GET /api/<car\|showroom>/<id>/textures` (`?skin=`) | Lista de texturas |
| `GET /api/<car\|showroom>/<id>/tex?name=&f=ctex\|webp\|raw&max=` (`&skin=`) | Una textura |
| `GET /api/car/<id>/skin/<skin>/preview` (`?w=`), `.../livery` | Imágenes del skin |
| `GET /api/car/<id>/badge`, `GET /api/car/<id>/file/<sombra>.png` | Logotipo y sombras del auto |
| `GET /api/showroom/<id>/preview` | Vista previa del showroom |

## Página (`static/`)

| Módulo | Qué hace |
|---|---|
| `js/main.js` | Interfaz: lista de autos, skins, ajustes y estado de carga |
| `js/viewer.js` | Escena, cámara del preset, luces, sombras y dibujo de cada cuadro |
| `js/cmshader.js` | Materiales del renderizador "Dark" de CM (`DarkMaterial*.fx`) |
| `js/ao.js` | Oclusión ambiental "SSAO alternativo" de CM (`SsaoAltHelper.cs`, `PpSsaoAlt.fx`, `PpAoBlur.fx`) |
| `js/post.js` | Bloom, mapeo de tonos (`PpHdr.fx`) y FXAA |
| `js/env.js` | Cubo de reflejo y luz ambiental (armónicos esféricos) desde el reflejo del preset |
| `js/loader.js` | Descarga de modelos y texturas en el mejor formato que soporta el navegador |

Parámetros de la URL:

- `#car=<id>&skin=<skin>`: auto y skin abiertos.
- `?preset=<nombre>`: preset inicial.
- `?tex=webp|raw`: fuerza el formato de las texturas.
- `?ao=0|1` y `?aor=<radio>`: apaga o enciende la oclusión ambiental y cambia su radio.

## Fidelidad con Content Manager

La referencia es el código de CM en [gro-ove/actools](https://github.com/gro-ove/actools) (Ms-PL):
`DarkMaterial*.fx`, `PpHdr.fx`, `PpSsaoAlt.fx`, `SsaoAltHelper.cs`, `ForwardKn5ObjectRenderer.cs`,
`CameraOrbit.cs`, `Kn5RenderableCar.cs` y `AcPaths.cs`.

- Iluminación sin conversión a espacio lineal, texturas tal cual y salida HDR con el mapeo de tonos del preset, como CM.
- Cámara fija del preset: CM la aplica y desactiva el ajuste automático del objetivo.
- Planos de la cámara: cerca = 0.04 / fovY², lejos = 1000 / √fovY (fovY en radianes).
- Oclusión ambiental: 16 muestras generadas con `System.Random(0)` de .NET, ruido 4×4 con `Random(1584)`,
  radio = `AoRadius` × 0.8 e intensidad = `SsaoOpacity` × 1.2. Solo afecta el término ambiental.
- Las capturas de CM usan otra cámara en cada toma: sirven para comparar el aspecto, no píxel por píxel.

## Pruebas

`tools/cdp_shot.mjs` abre una URL en Brave, Chrome o Edge sin ventana, espera a que cargue el auto,
guarda una captura y muestra los mensajes de la consola. Necesita Node.js 22 o superior.

```
node tools\cdp_shot.mjs "http://localhost:8765/#car=ks_porsche_911_gt3_r_2016" captura.png 1600 900 120
```

- Argumentos: `<url> <salida.png> [ancho] [alto] [espera_max_s] [movil]`.
- Variables: `NOUI=1` oculta la interfaz; `EVAL=<expresión JS>` la evalúa antes de la captura;
  `VW`, `VH` y `DPR` fijan el tamaño de la vista; `BROWSER=<ruta>` elige el navegador.

## Instalador

`python installer\build.py` genera `dist\Showroom Web Local.exe`.

- `installer/ShowroomWebLocal.cs` es el asistente y el desinstalador (con `/define:UNINSTALLER`).
- Se compila con el `csc.exe` de .NET Framework 4 que trae Windows. Solo admite C# 5: no use `$"..."`,
  `?.`, miembros con `=>` ni `nameof`.
- El paquete va dentro del .exe como recurso `payload.zip`. Python va recortado y con `python312._pth`,
  para que ignore otras instalaciones de Python.
- Pruebas sin ventanas visibles: `/SNAPSHOT=<carpeta>` guarda las páginas como PNG.
  `/PRUEBA=<carpeta> /D=<carpeta>` recorre el asistente fuera de la pantalla e instala.
  `/S` instala sin ventanas, y `Desinstalar.exe /S` desinstala.

## Convenciones

- Interfaz, comentarios y documentación en español.
- Sin dependencias nuevas: el servidor usa solo la biblioteca estándar, numpy y Pillow.
  La página usa módulos ES sin compilación.
- El servidor nunca escribe en las carpetas del juego ni de Content Manager; solo en `cache/`.
- Los archivos adaptados de CM llevan la nota de origen en su encabezado. Conserve esas notas (Ms-PL).
