// app.js — Orquestador del cliente de Enith.
// Une el orbe, el audio, la cámara, la palabra de activación (openWakeWord) y el
// WebSocket con el servidor (que habla con Gemini Live).
//
// Flujo tipo Alexa:
//   reposo  → escucha la palabra "Enith" (openWakeWord, offline)
//   "Enith" → abre la sesión de voz con Gemini (te ve, te oye, la interrumpes)
//   dormir  → vuelve a la escucha pasiva

import { Orb } from './orb.js';
import { AudioEngine } from './audio.js';
import { WakeWord } from './wakeword.js';
import { Settings } from './settings.js';
import { CameraControl } from './camera-control.js';
import { FaceTracker } from './face-tracker.js';
import { WebBrowser } from './web-browser.js';
import { Logs } from './logs.js';

// PRIMERO de todo: engancha console.* y los errores globales antes de que algo
// registre, para que el panel de Registros capture absolutamente todo.
const logs = new Logs();

const $ = (id) => document.getElementById(id);

const ui = {
  orb: $('orb'),
  status: $('status'),
  caption: $('caption'),
  cameraWrap: $('camera-wrap'),
  camControls: $('cam-controls'),
  camStatus: $('cam-status'),
  camera: $('camera'),
  btnMic: $('btn-mic'),
  btnCam: $('btn-cam'),
  btnPower: $('btn-power'),
  powerLabel: $('power-label'),
  btnSettings: $('btn-settings'),
  settings: $('settings-panel'),
  btnClose: $('btn-close-settings'),
  selMic: $('sel-mic'),
  selCam: $('sel-cam'),
  chkCaptions: $('chk-captions'),
  chkVision: $('chk-vision'),
  toast: $('toast'),
  btnLogs: $('btn-logs'),
  logsPanel: $('logs-panel'),
  logsList: $('logs-list'),
};
logs.bind(ui.logsList);

const orb = new Orb(ui.orb);
const engine = new AudioEngine();
const cameraControl = new CameraControl({ onBridgeChange: () => updateCamStatus() });
const faceTracker = new FaceTracker({
  onFace: (cx, cy) => cameraControl.trackFace(cx, cy),
  onLost: () => cameraControl.faceLost(),
});
const webBrowser = new WebBrowser();

let ws = null;
let connected = false;
let reconnecting = false;
let micMuted = false;
let camStream = null;
let videoTimer = null;
let state = 'idle';
let wakeActive = false;
let bargeFrames = 0;
let toolChainActive = false;   // true mientras ejecuta una cadena de herramientas (no interrumpir por ruido)
let gimbalAvailable = false;   // el daemon del gimbal (arrancado por la app) está escuchando
let screenSuppressUntil = 0;   // mientras esté en el futuro, no mandamos cámara (Gemini ve la pantalla)
let lastCapW = 0, lastCapH = 0; // tamaño en píxeles de la última captura de pantalla (para mapear coords)
let axMap = {};                 // número de marca -> {cx,cy (puntos), label} de ver_pantalla_marcada

const settings = new Settings({ onChange: onSettingsChange, toast });
const wake = new WakeWord({
  onWake: onWakeDetected,
  onError: (m) => { console.warn('[wake]', m); toast('Palabra de activación: ' + m, true); },
  onStatus: onWakeStatus,
});

// ---------- Estado / UI ----------
function setState(s) {
  state = s;
  orb.setState(s);
  let label = '';
  if (s === 'idle') label = wakeActive ? "Esperando “Oye Enith”…" : 'En reposo · toca Despertar';
  else if (s === 'connecting') label = 'Conectando…';
  else if (s === 'listening') label = 'Te escucho…';
  else if (s === 'speaking') label = 'Enith está hablando…';
  else if (s === 'error') label = 'Hubo un problema';
  ui.status.textContent = label;
  // La cámara atiende a la persona cuando habla; curiosea cuando hay calma.
  cameraControl.setMood(s === 'listening' ? 'attentive' : 'explore');
}

function toast(msg, danger = false) {
  ui.toast.textContent = msg;
  ui.toast.classList.toggle('danger', danger);
  ui.toast.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => ui.toast.classList.add('hidden'), 3800);
  logs.log(danger ? 'error' : 'event', 'toast', msg);
}

function levelLoop() {
  let lvl = 0;
  if (state === 'speaking') lvl = Math.min(1, engine.outLevel * 3.2);
  else if (state === 'listening') lvl = Math.min(1, engine.micLevel * 4.5);
  orb.setLevel(lvl);

  // Interrupción instantánea del lado del cliente (barge-in): si Enith está
  // hablando y detectamos tu voz, cortamos su audio de inmediato. El servidor
  // (VAD de Gemini) confirma y procesa lo que dijiste. PERO mientras ejecuta una
  // cadena de herramientas (una tarea), no la cortamos por ruido/voz breve: así
  // termina lo que empezó en vez de quedarse a media tarea.
  if (state === 'speaking' && !micMuted && !toolChainActive) {
    if (engine.micLevel > 0.12) bargeFrames++; else bargeFrames = 0;
    if (bargeFrames >= 6) {
      bargeFrames = 0;
      engine.interrupt();
      setState('listening');
    }
  } else {
    bargeFrames = 0;
  }
  requestAnimationFrame(levelLoop);
}
requestAnimationFrame(levelLoop);

// ---------- Palabra de activación ----------
async function initWake() {
  try {
    await wake.load();
  } catch (e) { return; }
  if (wake.isConfigured()) {
    await wake.start();
  } else {
    wakeActive = false;
    if (!connected) setState('idle');
  }
}

function onWakeDetected() {
  if (connected) return;
  toast('¡Te escuché! 👋');
  connect();
}

function onWakeStatus(s) {
  wakeActive = (s === 'escuchando');
  if (!connected) setState('idle');
}

// Reacción a cada cambio de ajustes (guardado automático).
async function onSettingsChange(key, category) {
  if (category === 'live') {
    // voz, modelo, idioma, persona, API key → reconectar rápido si está en vivo.
    if (connected) softReconnect();
  } else if (category === 'wake') {
    if (!connected) { try { await wake.reload(); } catch (e) { /* ignore */ } }
  } else if (category === 'ui') {
    if (key === 'vision' && connected) { ui.chkVision.checked ? startCamera() : stopCamera(); }
  } else if (category === 'camera') {
    // Vida propia + puente del gimbal: aplicar al instante si la cámara está encendida.
    cameraControl.setIntensity(settings.cfg.cameraLifeIntensity ?? 0.5);
    if (camStream) {
      cameraControl.setBridgeEnabled(gimbalAvailable || settings.cfg.gimbalBridge === true);
      if (settings.cfg.cameraLife !== false) {
        cameraControl.startLife(settings.cfg.cameraLifeIntensity ?? 0.5);
        faceTracker.start(ui.camera).catch(() => {});
      } else {
        cameraControl.stopLife();
        faceTracker.stop();
      }
      updateCamStatus();
    }
  }
}

// ---------- WebSocket / sesión de voz ----------
function wsURL() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/live`;
}

async function connect() {
  if (connected) return;
  setState('connecting');
  ui.powerLabel.textContent = 'Conectando…';

  // Liberar el micrófono de la escucha pasiva para la conversación.
  await wake.stop();
  wakeActive = false;

  try {
    await engine.startMic(ui.selMic.value || undefined);
  } catch (e) {
    toast('No pude acceder al micrófono. Revisa los permisos.', true);
    ui.powerLabel.textContent = 'Despertar';
    setState('idle');
    initWake();
    return;
  }

  openSession();
}

// Abre (o reabre) el WebSocket de la sesión de voz, reutilizando el micrófono.
function openSession() {
  ws = new WebSocket(wsURL());
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'config', ...settings.sessionPrefs() }));
  };

  ws.onmessage = (ev) => {
    if (typeof ev.data !== 'string') {
      engine.playChunk(ev.data);
      if (state !== 'speaking') setState('speaking');
      return;
    }
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handleServer(msg);
  };

  ws.onerror = () => { if (!reconnecting) toast('Error de conexión con el servidor.', true); };
  ws.onclose = () => {
    if (reconnecting) return;           // la reconexión rápida reabre la sesión
    if (connected) toast('Se cerró la conexión.');
    teardown();
  };
}

// Reconexión rápida (p. ej. al cambiar la voz o el modelo en vivo) sin soltar
// el micrófono ni la cámara.
function softReconnect() {
  if (!connected || reconnecting) return;
  reconnecting = true;
  engine.interrupt();
  setState('connecting');
  try { ws.send(JSON.stringify({ type: 'end' })); } catch {}
  try { ws.close(); } catch {}
  setTimeout(() => openSession(), 150);
}

function handleServer(msg) {
  switch (msg.type) {
    case 'ready':
      connected = true;
      reconnecting = false;
      ui.btnPower.classList.add('connected');
      ui.powerLabel.textContent = 'Dormir';
      setState('listening');
      engine.onMicChunk = (pcm) => {
        if (ws && ws.readyState === WebSocket.OPEN && !micMuted) ws.send(pcm);
      };
      if (ui.chkVision.checked) startCamera();
      break;
    case 'interrupted':
      engine.interrupt();
      setState('listening');
      break;
    case 'turn_complete':
      if (state === 'speaking') setState('listening');
      break;
    case 'text':
      if (msg.text) logs.log('event', msg.role === 'user' ? 'tú' : 'enith', msg.text);
      if (ui.chkCaptions.checked && msg.text) showCaption(msg.text);
      break;
    case 'tool_call':
      logs.log('event', 'tool', (msg.calls || []).map((c) => c.name + '(' + JSON.stringify(c.args || {}) + ')').join(', '));
      handleToolCalls(msg.calls);
      break;
    case 'tool_cancel':
      // Nuestras acciones de cámara son inmediatas; no hay nada que cancelar.
      break;
    case 'error':
      toast(msg.message || 'Error del servidor.', true);
      setState('error');
      break;
    case 'closed':
      teardown();
      break;
  }
}

// Captura la pantalla del usuario a un <canvas> (PÍXELES). Base de ver_pantalla
// y de ver_pantalla_marcada.
async function captureToCanvas() {
  if (!window.api?.getScreenSource) return null;
  // Ocultar las ventanas de Enith (orbe + puntero) para que NO salgan en la
  // captura y se vea lo que está detrás. Se restauran SIEMPRE en el finally.
  try { await window.api.prepCapture?.(); } catch {}
  try {
    const id = await window.api.getScreenSource();
    if (!id) return null;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: id, maxWidth: 1920, maxHeight: 1200 } },
      });
    } catch (e) { return null; }
    const v = document.createElement('video');
    v.srcObject = stream; v.muted = true;
    try { await v.play(); } catch {}
    await new Promise((r) => setTimeout(r, 250));
    const w = v.videoWidth || 1280, h = v.videoHeight || 800;
    lastCapW = w; lastCapH = h;   // recordamos el tamaño para mapear coordenadas de clic
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    canvas.getContext('2d').drawImage(v, 0, 0, w, h);
    stream.getTracks().forEach((t) => t.stop());
    return { canvas, w, h };
  } finally {
    try { await window.api.doneCapture?.(); } catch {}
  }
}

async function captureScreen() {
  const cap = await captureToCanvas();
  if (!cap) return null;
  return cap.canvas.toDataURL('image/jpeg', 0.85).split(',')[1]; // 0.85: texto pequeño legible
}

// ¿La captura salió en negro/uniforme? (sin permiso de Grabación de pantalla
// macOS suele devolver una imagen negra → el modelo alucinaría). Mide la
// varianza de luminancia en una miniatura: casi cero = pantalla en blanco/negro.
function canvasLooksBlank(canvas) {
  try {
    const s = 48;
    const tmp = document.createElement('canvas'); tmp.width = s; tmp.height = s;
    const tctx = tmp.getContext('2d');
    tctx.drawImage(canvas, 0, 0, s, s);
    const d = tctx.getImageData(0, 0, s, s).data;
    let sum = 0, sum2 = 0; const n = s * s;
    for (let i = 0; i < d.length; i += 4) { const l = (d[i] + d[i + 1] + d[i + 2]) / 3; sum += l; sum2 += l * l; }
    const mean = sum / n; const variance = sum2 / n - mean * mean;
    return variance < 16; // desviación < 4 niveles ≈ pantalla uniforme (no hay contenido real)
  } catch { return false; }
}

// Envía la imagen a Gemini repetida en un lapso y ESPERA a que la ingiera antes
// de que el modelo describa (si no, genera antes de "ver" y alucina).
async function sendFrameAndWait(b64, mimeType = 'image/jpeg') {
  screenSuppressUntil = performance.now() + 8000; // que vea la pantalla, no la cámara
  if (!(ws && ws.readyState === WebSocket.OPEN)) return;
  // En realtimeInput los streams (video/text) son CONCURRENTES y sin orden
  // garantizado: lo que evita la alucinación es enviar el FRAME primero, esperar
  // a que se ingiera, y SOLO entonces el prompt de "describe" como texto. Mandar
  // 4 copias seguidas no ayuda (>1 FPS se descarta) y solo gasta tokens.
  // 1) frame
  ws.send(JSON.stringify({ type: 'video', data: b64, mimeType }));
  // 2) refuerzo a ~1 FPS para garantizar que al menos un frame entró al contexto
  await new Promise((r) => setTimeout(r, 700));
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'video', data: b64, mimeType }));
  // 3) margen final antes de que el functionResponse dispare la descripción
  await new Promise((r) => setTimeout(r, 500));
}

async function lookAtScreen() {
  if (!window.api?.getScreenSource) return 'Ver la pantalla solo funciona en la app de escritorio.';
  const cap = await captureToCanvas();
  if (!cap) return 'NO recibo tu pantalla: falta el permiso de Grabación de pantalla para Enith. Dile al usuario que lo active en Ajustes del sistema → Privacidad y seguridad → Grabación de pantalla (activa Enith) y te reinicie. NO inventes ni adivines qué hay en la pantalla.';
  if (canvasLooksBlank(cap.canvas)) {
    return 'Capturé pero la pantalla se ve EN NEGRO: casi seguro falta el permiso de Grabación de pantalla para Enith (Ajustes del sistema → Privacidad y seguridad → Grabación de pantalla → activa Enith y reiníciame). NO describas ni inventes nada; dile esto al usuario.';
  }
  const b64 = cap.canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
  showCaption('🖥️ mirando tu pantalla');
  await sendFrameAndWait(b64);
  return 'Estoy viendo tu pantalla REAL AHORA MISMO (imagen de ' + lastCapW + 'x' + lastCapH + ' px). Describe ÚNICAMENTE lo que aparece en esa imagen actual; si no estás segura de algo, dilo, NO lo inventes. Esas coordenadas en píxeles sirven para clic_pantalla/mover_mouse.';
}

// Set-of-Marks: dibuja números sobre los elementos clicables (del árbol de
// accesibilidad) y se la muestra a Gemini, para que clique por NÚMERO con
// precisión exacta (clic_elemento) en vez de adivinar el pixel.
async function markScreen() {
  if (!window.api?.getScreenSource) return 'Mirar la pantalla solo funciona en la app de escritorio.';
  const ax = await window.api.pcAction({ type: 'ax_elements' });
  const els = (ax && ax.elements) || [];
  const cap = await captureToCanvas();
  if (!cap) return 'NO recibo tu pantalla: falta el permiso de Grabación de pantalla para Enith. Dile al usuario que lo active y te reinicie. NO inventes qué hay en la pantalla.';
  const { canvas, w, h } = cap;
  if (canvasLooksBlank(canvas)) return 'La captura salió EN NEGRO: falta el permiso de Grabación de pantalla para Enith. Dile al usuario que lo active y te reinicie. NO inventes nada.';
  axMap = {};
  if (els.length && ax.screen && ax.screen.w) {
    const sx = w / ax.screen.w, sy = h / ax.screen.h;     // PUNTOS de pantalla -> PÍXELES de la captura
    const ctx = canvas.getContext('2d');
    ctx.lineWidth = Math.max(2, Math.round(w / 640));
    const fs = Math.max(13, Math.round(w / 80));
    ctx.font = 'bold ' + fs + 'px sans-serif';
    ctx.textBaseline = 'top';
    for (const e of els) {
      const bx = e.x * sx, by = e.y * sy, bw = e.w * sx, bh = e.h * sy;
      ctx.strokeStyle = 'rgba(255,60,90,0.95)';
      ctx.strokeRect(bx, by, bw, bh);
      const tag = String(e.n);
      const tw = ctx.measureText(tag).width + 8;
      ctx.fillStyle = 'rgba(255,60,90,0.95)';
      ctx.fillRect(bx, by, tw, fs + 6);
      ctx.fillStyle = '#fff';
      ctx.fillText(tag, bx + 4, by + 3);
      axMap[e.n] = { cx: Math.round(e.x + e.w / 2), cy: Math.round(e.y + e.h / 2), label: e.label || e.role };
    }
  }
  const b64 = canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
  showCaption('🔢 viendo con marcas');
  await sendFrameAndWait(b64);
  if (!els.length) {
    return 'No hay elementos numerados en "' + (ax.app || 'esta app') + '", PERO YA ESTÁS VIENDO LA IMAGEN de la pantalla (' + lastCapW + 'x' + lastCapH + ' px). Ubica visualmente lo que buscas (campo de búsqueda, botón, canción, etc.) y haz clic con clic_pantalla usando su coordenada en píxeles. SÍ PUEDES clicar en CUALQUIER app por coordenada, como un humano. NO digas que no puedes, NO sugieras abrir otra app, NO ofrezcas auto-implementarte: simplemente mira y clica por coordenada, y si no acertaste, vuelve a mirar y corrige.';
  }
  const list = els.map((e) => e.n + '=' + (e.label || e.role)).join(', ');
  return 'Pantalla de "' + (ax.app || '') + '" con elementos NUMERADOS encima (ves la imagen con los números). Para clicar uno usa clic_elemento(numero). Elementos: ' + list;
}

// Captura visual de la pestaña activa del navegador interno y se la muestra a
// Gemini como imagen (para que VEA la página, no solo lea su código).
async function lookAtBrowser() {
  const b64 = await webBrowser.screenshot();
  if (!b64) return 'No pude capturar la imagen del navegador; usa leer_pagina o ver_controles para el texto.';
  screenSuppressUntil = performance.now() + 7000; // que Gemini vea el navegador, no la cámara
  if (ws && ws.readyState === WebSocket.OPEN) {
    for (let k = 0; k < 3; k++) ws.send(JSON.stringify({ type: 'video', data: b64, mimeType: 'image/png' }));
  }
  showCaption('👁️ mirando mi navegador');
  return 'Estoy viendo la imagen de mi navegador (la pestaña activa). Describe o usa lo que ves para decidir tu siguiente paso.';
}

// Ejecuta una acción de control real de la computadora (vía el proceso principal).
async function pcAction(act) {
  if (!window.api?.pcAction) return 'El control de la computadora solo funciona en la app de escritorio.';
  const r = await window.api.pcAction(act);
  if (r && r.ok) { if (r.note) showCaption('🖥️ ' + r.note); return r.note || 'Hecho.'; }
  return (r && r.error) || 'No se pudo.';
}

// Ejecuta las llamadas de herramienta de Gemini en el cliente y devuelve el
// resultado para que Enith confirme con naturalidad.
async function handleToolCalls(calls) {
  const wsAtStart = ws;           // el socket al que pertenece este turno
  toolChainActive = true;         // no interrumpir por ruido mientras ejecuta la tarea
  const responses = [];
  try {
  for (const c of (calls || [])) {
    let result = 'Función no disponible.';
    try {
      if (c.name === 'controlar_camara') {
        if (!camStream) { result = 'La cámara está apagada; pídele al usuario que la encienda.'; }
        else { const r = await cameraControl.execute(c.args?.accion, c.args?.cantidad); if (r.ok && r.note) showCaption('📷 ' + r.note); result = r.note; }
      } else if (c.name === 'buscar_web') {
        if (!webBrowser.available()) { result = 'Mi navegador interno solo funciona en la app de escritorio.'; }
        else {
          const q = c.args?.consulta || '';
          const txt = await webBrowser.search(q, c.args?.nueva_pestana === true);
          const links = await webBrowser.links();
          showCaption('🔎 ' + q);
          result = 'Busqué "' + q + '". Enlaces principales (elige el correcto y ÁBRELO con abrir_pagina, o usa ver_controles+clic; NO te detengas, sigue hasta cumplir el objetivo):\n' + links + '\n\nTexto de resultados:\n' + (txt || '(sin texto)');
        }
      } else if (c.name === 'abrir_pagina') {
        if (!webBrowser.available()) { result = 'Mi navegador interno solo funciona en la app de escritorio.'; }
        else { await webBrowser.navigate(c.args?.url || 'about:blank', c.args?.nueva_pestana === true); const txt = await webBrowser.readText(); showCaption('🌐 ' + (c.args?.url || '')); result = 'Abrí ' + (c.args?.url || '') + '. Texto de la página:\n' + (txt || '(sin texto)'); }
      } else if (c.name === 'leer_pagina') {
        const txt = await webBrowser.readText(); result = 'Texto de la página actual:\n' + (txt || '(no hay página abierta)');
      } else if (c.name === 'ver_navegador') {
        if (!webBrowser.available()) { result = 'Solo en la app de escritorio.'; }
        else { result = await lookAtBrowser(); }
      } else if (c.name === 'nueva_pestana') {
        if (!webBrowser.available()) { result = 'Solo en la app de escritorio.'; }
        else { const u = c.args?.url; webBrowser.newTab(u && String(u).trim() ? u : 'https://www.google.com'); showCaption('🗂️ nueva pestaña'); result = u ? 'Abrí una pestaña nueva en ' + u + '.' : 'Abrí una pestaña nueva.'; }
      } else if (c.name === 'cambiar_pestana') {
        if (!webBrowser.available()) { result = 'Solo en la app de escritorio.'; }
        else { const n = Math.round(Number(c.args?.numero)) - 1; webBrowser.switchTab(n); result = 'Cambié a la pestaña ' + (n + 1) + '. Pestañas:\n' + JSON.stringify(webBrowser.listTabs()); }
      } else if (c.name === 'cerrar_pestana') {
        if (!webBrowser.available()) { result = 'Solo en la app de escritorio.'; }
        else { const idx = c.args?.numero != null ? Math.round(Number(c.args.numero)) - 1 : webBrowser.active; webBrowser.closeTab(idx); result = 'Cerré esa pestaña. Pestañas restantes:\n' + JSON.stringify(webBrowser.listTabs()); }
      } else if (c.name === 'listar_pestanas') {
        result = 'Pestañas abiertas:\n' + JSON.stringify(webBrowser.listTabs());
      } else if (c.name === 'ver_controles') {
        if (!webBrowser.available()) { result = 'Solo en la app de escritorio.'; }
        else { result = 'Controles de la página (índice, tipo, etiqueta):\n' + await webBrowser.controls(); }
      } else if (c.name === 'escribir') {
        result = await webBrowser.type(c.args?.indice, c.args?.texto, c.args?.enter); showCaption('⌨️ ' + (c.args?.texto || ''));
      } else if (c.name === 'clic') {
        result = await webBrowser.click(c.args?.indice); showCaption('🖱️ clic');
      } else if (c.name === 'seleccionar_opcion') {
        result = await webBrowser.selectOption(c.args?.indice, c.args?.opcion);
      } else if (c.name === 'tecla') {
        result = await webBrowser.key(c.args?.tecla);
      } else if (c.name === 'desplazar') {
        result = await webBrowser.scroll(c.args?.direccion, c.args?.cantidad);
      } else if (c.name === 'cerrar_navegador') {
        webBrowser.closeAll(); result = 'Cerré el navegador interno por completo (se detuvo su audio/video).';
      } else if (c.name === 'ver_pantalla') {
        result = await lookAtScreen();
      } else if (c.name === 'ver_pantalla_marcada') {
        result = await markScreen();
      } else if (c.name === 'clic_elemento') {
        const n = Math.round(Number(c.args?.numero));
        const el = axMap[n];
        if (!el) { result = 'No tengo un elemento ' + n + ' guardado. Llama ver_pantalla_marcada primero.'; }
        else {
          const r = await pcAction({ type: 'click_pt', x: el.cx, y: el.cy, label: el.label, doble: c.args?.doble, boton: c.args?.boton === 'derecho' ? 'derecho' : 'izquierdo', visible: settings.cfg.mouseVisible !== false });
          showCaption('🎯 ' + (el.label || ('#' + n)));
          result = 'Hice clic en "' + (el.label || ('elemento ' + n)) + '". ' + r;
        }
      } else if (c.name === 'abrir_app') {
        result = await pcAction({ type: 'open', app: c.args?.nombre });
      } else if (c.name === 'cerrar_app') {
        result = await pcAction({ type: 'quit', app: c.args?.nombre });
      } else if (c.name === 'minimizar_app') {
        result = await pcAction({ type: 'minimize', app: c.args?.nombre });
      } else if (c.name === 'ir_a_url') {
        if (!window.api?.openUrl) { result = 'Solo en la app de escritorio.'; }
        else { const r = await window.api.openUrl(c.args?.url || ''); showCaption('🌐 ' + (c.args?.url || '')); result = r?.ok ? r.note : (r?.error || 'No se pudo abrir.'); }
      } else if (c.name === 'leer_portapapeles') {
        if (!window.api?.clipboardRead) { result = 'Solo en la app de escritorio.'; }
        else { const t = await window.api.clipboardRead(); result = t && t.trim() ? ('Texto del portapapeles:\n' + t) : 'El portapapeles está vacío. Pídele al usuario que copie el texto (selecciónalo y Cmd+C), o cópialo tú con tecla_pantalla Cmd+C sobre lo seleccionado.'; }
      } else if (c.name === 'escribir_en_pantalla') {
        result = await pcAction({ type: 'type', text: c.args?.texto, app: c.args?.app });
      } else if (c.name === 'tecla_pantalla') {
        result = await pcAction({ type: 'key', key: c.args?.tecla, mods: c.args?.modificadores, app: c.args?.app });
      } else if (c.name === 'mover_mouse') {
        result = await pcAction({ type: 'move', px: c.args?.x, py: c.args?.y, capW: lastCapW, capH: lastCapH, visible: settings.cfg.mouseVisible !== false });
      } else if (c.name === 'clic_pantalla') {
        result = await pcAction({ type: 'click', px: c.args?.x, py: c.args?.y, doble: c.args?.doble, boton: c.args?.boton === 'derecho' ? 'derecho' : 'izquierdo', capW: lastCapW, capH: lastCapH, visible: settings.cfg.mouseVisible !== false });
      }
    } catch (e) { result = 'No se pudo: ' + (e?.message || e); }
    responses.push({ id: c.id, name: c.name, result });
  }
  } finally {
    toolChainActive = false;
  }
  // Solo respondemos si seguimos en el MISMO socket: si hubo reconexión/cierre a
  // mitad de la cadena, estos resultados son de una sesión que ya no existe.
  if (wsAtStart && wsAtStart === ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'tool_response', responses }));
  }
}

let captionTimer = null;
function showCaption(text) {
  ui.caption.classList.remove('hidden');
  ui.caption.style.opacity = '1';
  ui.caption.textContent = text;
  clearTimeout(captionTimer);
  captionTimer = setTimeout(() => { ui.caption.style.opacity = '0'; }, 4000);
  logs.log('event', 'caption', text);
}

function disconnect() {
  if (ws) { try { ws.send(JSON.stringify({ type: 'end' })); } catch {} ws.close(); }
  teardown();
}

function teardown() {
  connected = false;
  reconnecting = false;
  engine.onMicChunk = null;
  engine.stop();
  stopCamera();
  ws = null;
  ui.btnPower.classList.remove('connected');
  ui.powerLabel.textContent = 'Despertar';
  setState('idle');
  // Volver a la escucha pasiva de la palabra de activación.
  initWake();
}

// ---------- Cámara ----------
async function startCamera() {
  if (camStream) return;
  const base = { deviceId: ui.selCam.value ? { exact: ui.selCam.value } : undefined, width: 1280, height: 720 };
  try {
    // Pedimos también control PTZ (pan/tilt/zoom) para mover la cámara.
    try {
      camStream = await navigator.mediaDevices.getUserMedia({ video: { ...base, pan: true, tilt: true, zoom: true }, audio: false });
    } catch (ptzErr) {
      camStream = await navigator.mediaDevices.getUserMedia({ video: base, audio: false });
    }
    ui.camera.srcObject = camStream;
    ui.cameraWrap.classList.remove('hidden');

    // Activar control de movimiento de la cámara (zoom por navegador, giro por puente).
    cameraControl.setTrack(camStream.getVideoTracks()[0]);
    cameraControl.setBridgeEnabled(gimbalAvailable || settings.cfg.gimbalBridge === true);
    ui.camControls.classList.remove('hidden');
    // Vida propia: por defecto BUSCA Y SIGUE tu rostro (rastreo con MediaPipe).
    if (settings.cfg.cameraLife !== false) {
      cameraControl.startLife(settings.cfg.cameraLifeIntensity ?? 0.5);
      faceTracker.start(ui.camera).catch((e) => console.warn('[face] no arrancó:', e?.message || e));
    }
    cameraControl.setMood(state === 'listening' ? 'attentive' : 'explore');
    updateCamStatus();

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    videoTimer = setInterval(() => {
      if (!camStream || !ws || ws.readyState !== WebSocket.OPEN) return;
      if (performance.now() < screenSuppressUntil) return; // mostrándole la pantalla a Gemini
      const v = ui.camera;
      if (!v.videoWidth) return;
      const w = 640, h = Math.round((v.videoHeight / v.videoWidth) * 640);
      canvas.width = w; canvas.height = h;
      ctx.drawImage(v, 0, 0, w, h);
      const base64 = canvas.toDataURL('image/jpeg', 0.6).split(',')[1];
      ws.send(JSON.stringify({ type: 'video', data: base64, mimeType: 'image/jpeg' }));
    }, 1000);
  } catch (e) {
    const name = e?.name || '';
    let why = 'No pude abrir la cámara.';
    if (name === 'NotReadableError' || name === 'AbortError') why = 'La cámara está ocupada por otro proceso. Desconecta y reconecta el Insta360 Link, y reinicia Enith.';
    else if (name === 'NotAllowedError' || name === 'SecurityError') why = 'Falta el permiso de Cámara para Enith. Actívalo en Ajustes del sistema y reiníciala.';
    else if (name === 'NotFoundError' || name === 'OverconstrainedError') why = 'No encuentro esa cámara; elige otra en Ajustes ⚙️.';
    toast(why, true);
    logs.log('error', 'camara', (name || 'Error') + ': ' + (e?.message || e));
    ui.chkVision.checked = false;
    ui.btnCam.classList.add('off');
  }
}

function stopCamera() {
  if (videoTimer) { clearInterval(videoTimer); videoTimer = null; }
  faceTracker.stop();
  cameraControl.stopLife();
  if (camStream) { camStream.getTracks().forEach((t) => t.stop()); camStream = null; }
  cameraControl.setTrack(null);
  ui.camera.srcObject = null;
  ui.cameraWrap.classList.add('hidden');
  ui.camControls.classList.add('hidden');
}

// Muestra qué movimientos puede hacer la cámara y deshabilita los que no.
function updateCamStatus() {
  if (!ui.camStatus) return;
  const c = cameraControl.capabilities();
  // Habilitar/deshabilitar botones según lo que se pueda mover de verdad.
  ui.camControls.querySelectorAll('[data-cam]').forEach((btn) => {
    const a = btn.dataset.cam;
    let ok;
    if (a === 'izquierda' || a === 'derecha') ok = c.pan;
    else if (a === 'arriba' || a === 'abajo') ok = c.tilt;
    else if (a === 'acercar' || a === 'alejar') ok = c.zoom;
    else ok = c.pan || c.tilt || c.zoom; // centrar / explorar
    btn.disabled = !ok;
    btn.style.opacity = ok ? '' : '0.3';
  });
  if (!camStream) { ui.camStatus.textContent = ''; return; }
  if (c.pan || c.tilt) ui.camStatus.textContent = cameraControl.lifeOn ? '👁 mirando alrededor' : 'giro y zoom listos';
  else if (c.zoom) ui.camStatus.textContent = cameraControl.lifeOn ? '👁 explorando (zoom)' : 'zoom disponible';
  else ui.camStatus.textContent = '';
}

// ---------- Dispositivos ----------
async function loadDevices() {
  try {
    const tmp = await navigator.mediaDevices.getUserMedia({ audio: true, video: true }).catch(() => null);
    const devices = await navigator.mediaDevices.enumerateDevices();
    const keepMic = ui.selMic.value, keepCam = ui.selCam.value;
    ui.selMic.innerHTML = ''; ui.selCam.innerHTML = '';
    devices.forEach((d) => {
      if (d.kind === 'audioinput') addOpt(ui.selMic, d.deviceId, d.label || 'Micrófono');
      if (d.kind === 'videoinput') addOpt(ui.selCam, d.deviceId, d.label || 'Cámara');
    });
    if (keepMic) ui.selMic.value = keepMic;
    if (keepCam) ui.selCam.value = keepCam;
    if (tmp) tmp.getTracks().forEach((t) => t.stop());
  } catch (e) { /* sin permisos aún */ }
}

function addOpt(sel, value, label) {
  const o = document.createElement('option');
  o.value = value; o.textContent = label;
  sel.appendChild(o);
}

// ---------- Eventos UI ----------
ui.btnPower.addEventListener('click', () => connected ? disconnect() : connect());
ui.orb.addEventListener('click', () => { if (!connected) connect(); });

ui.btnMic.addEventListener('click', () => {
  micMuted = !micMuted;
  engine.setMuted(micMuted);
  ui.btnMic.classList.toggle('off', micMuted);
  toast(micMuted ? 'Micrófono silenciado' : 'Micrófono activo');
});

ui.btnCam.addEventListener('click', () => {
  ui.chkVision.checked = !ui.chkVision.checked;
  ui.btnCam.classList.toggle('off', !ui.chkVision.checked);
  if (connected) { if (ui.chkVision.checked) startCamera(); else stopCamera(); }
});

ui.btnSettings.addEventListener('click', async () => {
  ui.settings.classList.toggle('hidden');
  if (!ui.settings.classList.contains('hidden')) {
    await settings.load();
    loadDevices();
  }
});
ui.btnClose.addEventListener('click', () => ui.settings.classList.add('hidden'));

// Panel de Registros (logs + conversación + errores) con botón de copiar.
ui.btnLogs?.addEventListener('click', () => {
  const willOpen = ui.logsPanel.classList.contains('hidden');
  ui.logsPanel.classList.toggle('hidden', !willOpen);
  ui.btnLogs.classList.toggle('off', willOpen);
  logs.setOpen(willOpen);
});
$('btn-logs-close')?.addEventListener('click', () => {
  ui.logsPanel.classList.add('hidden');
  ui.btnLogs.classList.remove('off');
  logs.setOpen(false);
});
$('btn-logs-clear')?.addEventListener('click', () => logs.clear());
$('btn-logs-copy')?.addEventListener('click', async () => {
  const text = logs.asText();
  // El portapapeles del navegador falla si la ventana no tiene foco (overlay);
  // usamos el portapapeles real de Electron, que SIEMPRE funciona.
  try {
    if (window.api?.clipboardWrite) { await window.api.clipboardWrite(text); toast('Registros copiados ✓'); return; }
    await navigator.clipboard.writeText(text); toast('Registros copiados ✓');
  } catch { toast('No pude copiar los registros.', true); }
});

// Cerrar el navegador interno de Enith (de verdad: detiene audio/video).
document.getElementById('browser-close')?.addEventListener('click', () => webBrowser.closeAll());

// Botones manuales de control de cámara (los no disponibles van deshabilitados).
ui.camControls.querySelectorAll('[data-cam]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    await cameraControl.execute(btn.dataset.cam, 4);
  });
});

// Comandos desde la bandeja de la app de escritorio (Electron).
if (window.api?.onTrayCommand) {
  window.api.onTrayCommand((cmd) => {
    if (cmd === 'toggle-listen') { connected ? disconnect() : connect(); }
    else if (cmd === 'open-settings') { ui.settings.classList.remove('hidden'); settings.load(); loadDevices(); }
  });
}

// El puente del gimbal lo arranca la app sola; cuando está listo, activamos el
// giro físico automáticamente (sin que el usuario toque nada).
if (window.api?.onGimbalReady) {
  window.api.onGimbalReady((ready) => {
    gimbalAvailable = ready;
    if (camStream) cameraControl.setBridgeEnabled(ready || settings.cfg.gimbalBridge === true);
    updateCamStatus();
  });
  window.api.getGimbalStatus?.().then((r) => { gimbalAvailable = Boolean(r); }).catch(() => {});
}

window.addEventListener('beforeunload', () => { if (connected) disconnect(); });

// ---------- Init ----------
(async function init() {
  await settings.load();
  setState('idle');
  await initWake();   // arranca la escucha pasiva si ya está configurada
})();
