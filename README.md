# ✦ Enith

Tu asistente personal por **voz y visión**, en tiempo real, con **Gemini Live**.
Hablas con ella directo, te escucha, te ve por la cámara, te entiende y **puedes
interrumpirla** como en una conversación real. Interfaz minimalista: un **orbe
nebuloso** estilo Siri que se mueve con tu voz, y un **espejo de cámara**.

Funciona como **app de escritorio en tu Mac**: vive en la **barra de menús**,
**se inicia al encender la computadora** y, como Alexa, **escucha siempre** una
palabra de activación (**"Enith" / "Oye Enith"**) para despertar.

**Toda la configuración —incluidas las API keys— se mete dentro de Enith** (botón
⚙️ Ajustes), y **se guarda y aplica sola** (sin botón "Guardar"): cambia la voz o
el modelo y se aplican al instante. La puedes **interrumpir en cualquier momento**
(en cuanto hablas, se calla y te responde), y **puede mover tu cámara Insta360 Link
por voz** ("Enith, acércate", "voltea a la izquierda").

---

## 1. Qué necesitas

- **Node.js 18+** (ya tienes la v20). Verifica con `node --version`.
- Una **API key de Google AI Studio** (gratis): https://aistudio.google.com/apikey
- *(Para "Oye Enith")* nada extra: la palabra de activación usa **openWakeWord**,
  que es gratis, sin cuenta y corre **offline** en tu Mac.

## 2. Instalar y abrir (modo desarrollo — lo más rápido)

```bash
cd ~/Desktop/Enith
npm install
npm run app
```

Se abre la app de Enith. Luego:

1. Pulsa **⚙️ Ajustes** y pega tu **API key de Gemini** → **Guardar**.
2. Cierra Ajustes y pulsa **Despertar** (o toca el orbe). Acepta micrófono y cámara.
3. **Habla.** Enith te responde con voz, te ve, y la puedes cortar cuando quieras.

## 3. Crear el `.app` instalable (doble clic)

```bash
npm run dist
```

Genera en la carpeta **`dist/`**:
- **`Enith-0.1.0.dmg`** — ábrelo y arrastra **Enith** a Aplicaciones.
- (o `dist/mac*/Enith.app` directamente)

> La app **no está firmada** (es para ti). La primera vez macOS puede decir que
> no se puede abrir: haz **clic derecho → Abrir**, o en Terminal:
> `xattr -dr com.apple.quarantine /Applications/Enith.app`

## 4. Configurar "Oye Enith" (palabra de activación)

La palabra de activación usa **openWakeWord** (open-source, gratis, sin cuenta).
Toda la detección corre **offline** en tu Mac con onnxruntime-web — el audio no
sale a ningún lado hasta que la despiertas.

En **⚙️ Ajustes → Palabra de activación**:

1. **Para probar ya:** en "Palabra a detectar" deja **"Hey Jarvis"** (o Alexa /
   Hey Mycroft, ya vienen incluidas) y di esa frase. La detección empieza sola.
2. **Para que diga "Enith" / "Oye Enith":** entrena tu propio modelo con el
   **cuaderno de Colab de openWakeWord** (genera voz sintética con TTS, no grabas
   nada; tarda ~1 hora con GPU gratis):
   [Automatic model training (Colab)](https://colab.research.google.com/github/dscripka/openWakeWord/blob/main/notebooks/automatic_model_training.ipynb).
   Pon `target_phrase: ["oye enith"]` y `model_name: "oye_enith"`, ejecútalo y
   **descarga el `oye_enith.onnx`**. En Ajustes elige "Mi modelo Enith" y **sube
   el `.onnx`**. Listo.

Ajusta el **umbral** si responde de más (súbelo) o de menos (bájalo).

## 5. Iniciar al encender la computadora

En **⚙️ Ajustes → Sistema** (solo visible en la app de escritorio):
- **Iniciar al encender la computadora** ✔
- **Arrancar oculta en la barra de menús** ✔ (queda escuchando sin abrir ventana)

La encuentras siempre en el **ícono de la barra de menús** (arriba a la derecha):
Mostrar Enith · Despertar/Dormir · Ajustes · Salir.

## 5b. Cámara inteligente que te sigue (Insta360 Link)

**Por defecto, Enith te busca y te SIGUE el rostro**, como un humano que te mira a
los ojos. Usa detección de rostro en tiempo real (MediaPipe, en GPU) y mueve el
gimbal con **control proporcional**: rápido cuando estás lejos del centro, frena
suave al encuadrarte — nada de pasitos lentos. Si te pierde de vista, hace un
**barrido para encontrarte**. Se activa solo al encender la cámara. En **⚙️
Ajustes → Medios** puedes apagarlo ("Vida propia").

Y le mandas por voz cuando quieras mirar otra cosa: *"mira a la izquierda/derecha/
arriba/abajo"*, *"acércate"*, *"aléjate"*, *"mira a tu alrededor"*, *"céntrate"*,
o *"mírame / sígueme"* para volver a ti. Esos comandos tienen prioridad unos
segundos y luego vuelve a seguirte. Hay además un **pad manual** (flechas + zoom)
junto al espejo de cámara.

**Todo automático.** Para mover el motor del Link, macOS necesita un pequeño
daemon nativo — y **ya viene incluido dentro de la app**: Enith lo **arranca solo**
al abrir (y lo apaga al cerrar). No tienes que correr nada en la terminal ni tocar
ajustes. Conecta tu **Insta360 Link**, abre Enith y listo: gira, inclina, hace
zoom y barre tu cuarto solo.

> La primera vez, macOS puede pedir permiso de **cámara** y de **acceso a
> dispositivos USB** — acéptalos. Si no tienes el Link conectado, Enith funciona
> igual con el zoom y la cámara; el giro se activa cuando lo conectas.

*(Detalle técnico: el daemon es `jfwoods/insta360link-controller`, recompilado y
con sus librerías empaquetadas dentro del `.app`. El interruptor "Giro físico del
gimbal" en Ajustes queda como anulación manual, pero normalmente no hace falta
tocarlo.)*

> En Linux el Link expone pan/tilt/zoom de forma estándar y Enith los mueve sin
> puente. En las Insta360 X3/X4/X5 (cámaras 360) no hay motor físico; el
> "movimiento" sería reencuadre por software (otra vía, aún no incluida).

## 6. Elegir el modelo (cualquiera)

En **⚙️ Ajustes → Conexión → Modelo** puedes elegir:
- **Gemini 3.1 Flash Live** *(recomendado, predeterminado)* — baja latencia.
- **Gemini 2.5 Audio Nativo** — añade diálogo afectivo (responde a tu tono).
- **Gemini 2.5 Flash Live** / **Gemini 3.5 Live Translate**.
- **Otro (escribir ID)…** — para poner **cualquier** modelo, incluso uno nuevo
  que salga en el futuro. Enith activa solas las funciones que cada modelo soporta.

## 7. Diagnóstico rápido (sin abrir la app)

```bash
npm run check      # confirma que tu API key + modelo conectan y devuelven audio
```

> Para `npm run check` la clave puede venir de un `.env` (`GEMINI_API_KEY=...`) o
> de la config que ya guardaste en la app.

## 8. Estructura del proyecto

```
Enith/
├─ electron/
│  ├─ main.cjs      ← app de escritorio: ventana, bandeja, auto-arranque, permisos
│  └─ preload.cjs   ← puente seguro renderer ↔ main
├─ server/
│  ├─ index.js      ← servidor reutilizable (estáticos, /api/config, WebSocket /live)
│  ├─ gemini.js     ← puente con Gemini Live (modelo configurable, reconexión)
│  ├─ config.js     ← almacén de configuración (claves, modelo, voz, palabra…)
│  ├─ standalone.js ← arranque en modo servidor/web (npm start)
│  └─ check.js      ← diagnóstico de conexión
├─ public/
│  ├─ index.html · css/style.css
│  ├─ js/ app.js · orb.js · audio.js · wakeword.js · settings.js · camera-control.js
│  └─ vendor/  ← onnxruntime-web (ort) + modelos openWakeWord (.onnx, offline)
├─ build/           ← ícono + entitlements de macOS
└─ package.json
```

**Seguridad:** la **API key de Gemini vive en el servidor** (el navegador habla
con tu servidor, y el servidor con Gemini). La palabra de activación
(**openWakeWord**) corre 100% local en tu Mac; no usa ninguna nube ni clave.

## 9. Usarla en un servidor online (desde cualquier dispositivo)

El núcleo (`server/`) corre sin Electron:

```bash
npm start            # modo servidor en http://localhost:8787
```

Para acceso remoto: ponle **HTTPS** delante (micrófono/cámara lo exigen fuera de
`localhost`) con Caddy/Nginx o un túnel (Cloudflare Tunnel / ngrok), y define
`ENITH_ACCESS_TOKEN` en el entorno para protegerlo. La config se guarda en
`~/.enith/config.json` (o `ENITH_CONFIG_PATH`).

## 10. Problemas comunes

- **"Falta la API key de Gemini"** → ábrela en ⚙️ Ajustes y pégala.
- **No toma micrófono/cámara** → revisa permisos del sistema (Ajustes de macOS →
  Privacidad y seguridad → Micrófono/Cámara → Enith) y los del navegador.
- **"Oye Enith" no responde** → prueba primero con "Hey Jarvis" (incluida). Si
  subiste tu modelo, **baja el umbral** en Ajustes. Asegúrate de haber dado
  permiso de micrófono. Para tu propia palabra necesitas el `.onnx` entrenado con
  openWakeWord (ver sección 4).
- **macOS no abre el .app** → clic derecho → Abrir (app sin firmar).
- **Error de modelo** → tu API key puede no tener acceso a ese modelo preview;
  prueba otro en Ajustes → Modelo.
