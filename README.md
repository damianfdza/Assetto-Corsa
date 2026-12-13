# Showroom Web Local

Los autos de Assetto Corsa en el navegador, con el aspecto del Custom Showroom de Content Manager
(preset `++1`). Funciona en la PC y en cualquier celular, tableta o equipo de la misma red Wi-Fi.

![Porsche 911 GT3 R 2016 en Showroom Web Local](docs/captura.jpg)

- Reproduce el renderizador "Dark" de Content Manager: materiales, luces, reflejos, sombras,
  oclusión ambiental, bloom y mapeo de tonos del preset.
- En la PC usa las texturas originales del juego sin recomprimir. En celulares las envía en WebP sin pérdida.
- Lista de autos con buscador, skins y presets de Custom Showroom.
- Solo lee los archivos del juego: no modifica nada.

No incluye contenido del juego. Necesita su propia copia de Assetto Corsa.
Content Manager es opcional: de ahí se leen sus presets de Custom Showroom.

## Instalar

Requisitos: Windows 10 u 11 y Assetto Corsa.

1. Consiga `Showroom Web Local.exe` o genérelo (ver [Instalador](#instalador)).
2. Ejecútelo y siga los pasos: carpeta de Assetto Corsa, carpeta de Content Manager,
   carpeta de instalación e instalar.
3. Abra el acceso directo «Showroom Web Local».

No necesita Internet ni permisos de administrador. El archivo no está firmado: si Windows muestra
«Windows protegió su PC», elija «Más información» y luego «Ejecutar de todas formas».

## Ejecutar desde el código

Requisitos: Windows 10 u 11, Python 3.10 o superior (probado con 3.12) y Assetto Corsa.

```
git clone https://github.com/<su-usuario>/showroom-web-local.git
cd showroom-web-local
pip install -r requirements.txt
python server\app.py --open
```

También puede usar `Iniciar_Showroom.bat`: busca Python, instala numpy y Pillow si faltan y abre
el navegador. Para apagar el servidor, cierre su ventana. Si quedó en segundo plano, use `Detener_Showroom.bat`.

La guía para desarrolladores está en [docs/DESARROLLO.md](docs/DESARROLLO.md).

## Uso

### Desde el celular u otro equipo

- Conecte el celular a la misma red Wi-Fi que la PC.
- Abra en el navegador la dirección que muestra la ventana del servidor, por ejemplo `http://192.168.1.50:8765`.
- La dirección también aparece en los ajustes (el engrane) del showroom.

### Controles

| Acción | Mouse | Táctil |
|---|---|---|
| Girar alrededor del auto | Arrastrar con botón izquierdo | Arrastrar con un dedo |
| Acercar o alejar | Rueda | Pellizcar |
| Mover el punto de vista | Botón derecho | Arrastrar con dos dedos |

- **Autos**: lista con buscador y filtro por marca. Tecla `A`.
- **Vista inicial**: vuelve a la cámara del preset. Tecla `R`.
- **Skins**: tira de miniaturas en la parte inferior.
- **Ajustes**: calidad y preset de Custom Showroom.

### Calidad

| Opción | Texturas | Oclusión ambiental | Uso recomendado |
|---|---|---|---|
| Máxima | Originales del juego, sin recomprimir | Resolución completa | PC (opción por defecto) |
| Alta | Hasta 2048 px | 3/4 de resolución | Celulares (opción por defecto) |
| Media | Hasta 1024 px | No | Celulares con poca memoria |

## Configuración

`config.json`, en la carpeta del programa. Se crea al primer inicio y no se sube a Git.

| Clave | Valor por defecto |
|---|---|
| `ac_root` | Se busca en las bibliotecas de Steam |
| `presets_dir` | `%LOCALAPPDATA%\AcTools Content Manager\Presets\Custom Showroom` |
| `default_preset` | `++1` |
| `cache_dir` | `cache` (modelos y texturas ya convertidos) |
| `host` | `0.0.0.0` (acepta equipos de la red local) |
| `port` | `8765` |

- Los presets de `presets_dir` van primero. Después se usan los de `incluidos\presets`:
  el repositorio trae `++1` y el instalador agrega todos los de quien lo generó.
- El preset `++1` usa el showroom `fb_rf2_photoscape`, que es un mod. Si no está instalado,
  el auto se ve sobre el fondo del preset y la página avisa que falta el showroom.
- La carpeta `cache` puede borrarse en cualquier momento; se vuelve a generar sola.
  La primera vez que se abre un auto tarda unos segundos más porque se convierte su modelo.

## Problemas comunes

- **El celular no abre la página**: revise que esté en la misma red Wi-Fi y que la ventana del
  servidor siga abierta. Si Windows preguntó por el firewall, permita Python en redes privadas.
  En una instalación: clic derecho en `firewall-permitir.cmd` > Ejecutar como administrador.
- **"No se pudo abrir el puerto 8765"**: otro programa usa ese puerto. Ciérrelo o cambie `port`.
- **Un auto muestra un error**: algunos mods traen el modelo cifrado y no se pueden leer.
- **Va lento**: en Windows, Configuración > Sistema > Pantalla > Gráficos, ponga el navegador en
  "Alto rendimiento" para que use la tarjeta de video dedicada.

## Seguridad

El servidor solo lee archivos de Assetto Corsa y de los presets de Content Manager; no modifica nada.
Cualquier equipo de la misma red puede ver el showroom mientras el servidor está abierto.
En redes públicas (cafeterías, hoteles), mejor no dejarlo abierto.

## Instalador

`Showroom Web Local.exe` es un solo archivo para instalar el showroom en otra PC o después de formatear.
Lleva Python 3.12 con numpy y Pillow, el servidor, la página web, los presets de Custom Showroom,
el showroom del preset por defecto y una copia de este proyecto (`fuente\`).

### Generarlo

```
python installer\build.py
```

- Usa el Python con el que se ejecuta (con numpy y Pillow) y el compilador de C# (`csc.exe`)
  de .NET Framework 4, que trae Windows. No descarga nada.
- Toma los presets de `presets_dir` y el showroom del preset por defecto de `ac_root` (`config.json`).
- Resultado: `dist\Showroom Web Local.exe` (unos 104 MB). `dist\` no se sube a Git.

> El instalador lleva copias de sus presets y del showroom del preset por defecto.
> Si ese showroom es un mod de otro autor, pida su permiso antes de publicar el instalador.

Desde una instalación, sin instalar Python (el resultado queda en `<instalación>\fuente\dist\`):

```
"<instalación>\python\python.exe" "<instalación>\fuente\installer\build.py"
```

### Instalar

1. Carpeta de Assetto Corsa (la detecta en las bibliotecas de Steam).
2. Carpeta de Content Manager (si no tiene presets, usa los incluidos).
3. Carpeta de instalación (por defecto `%LOCALAPPDATA%\Programs\Showroom Web Local`).
4. Instalar.

- Crea accesos directos en el menú Inicio y, si lo elige, en el escritorio.
- La casilla del firewall agrega la regla "Showroom Web Local" (solo subred local).
  Windows pide permiso de administrador.
- Volver a instalar encima conserva la caché y el puerto.

| Opción | Uso |
|---|---|
| `/S` | Instala sin ventanas |
| `/D=<carpeta>` | Carpeta de instalación |
| `/AC=<carpeta>` | Carpeta de Assetto Corsa |
| `/CM=<carpeta>` | Carpeta de Content Manager |
| `/NODESKTOP` | Sin acceso directo en el escritorio |
| `/FIREWALL` | Con `/S`, agrega la regla del firewall (pide permiso de administrador) |
| `/SNAPSHOT=<carpeta>` | Prueba: guarda cada página del asistente como PNG, sin instalar |
| `/PRUEBA=<carpeta>` | Prueba: recorre el asistente fuera de la pantalla e instala en `/D=` (obligatoria), sin escritorio ni firewall |

### Desinstalar

Configuración > Aplicaciones > Showroom Web Local > Desinstalar, o `Desinstalar.exe` en la carpeta
de instalación (`/S` sin ventanas). Borra solo lo que instaló, incluida la caché.
No toca Assetto Corsa ni Content Manager.

## Estructura

| Carpeta | Contenido |
|---|---|
| `server/` | Servidor en Python: lectura de KN5, data.acd, texturas y presets |
| `static/` | Página web: visor three.js con los sombreadores de Content Manager |
| `incluidos/presets/` | Preset `++1`, por si Content Manager no tiene presets |
| `installer/` | Instalador: asistente en C# (`ShowroomWebLocal.cs`) y empaquetado (`build.py`) |
| `tools/` | `cdp_shot.mjs`: captura de prueba con un navegador sin ventana |
| `docs/` | Guía para desarrolladores y captura |

Se crean al usarlo y no se suben a Git: `cache/`, `logs/`, `dist/` y `config.json`.

## Créditos y licencia

- Licencia: [Ms-PL](LICENSE).
- Partes del visor y del servidor están adaptadas de [Content Manager / AcTools](https://github.com/gro-ove/actools),
  de gro-ove, publicado bajo Ms-PL: materiales del renderizador "Dark", oclusión ambiental,
  posproceso, cámara del showroom y lectura de KN5, data.acd y presets.
  Ms-PL exige que el código fuente derivado se distribuya con esa misma licencia.
- [three.js](https://threejs.org) r187, licencia MIT (`static/vendor/three/LICENSE`).
- El instalador incluye Python (licencia PSF), numpy (BSD) y Pillow (MIT-CMU), con sus avisos de licencia.
- Assetto Corsa es una marca de Kunos Simulazioni. Proyecto independiente, sin relación con
  Kunos Simulazioni ni con Content Manager.
