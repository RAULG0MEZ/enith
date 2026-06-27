// index.js — Núcleo del servidor de Enith (reutilizable).
//  - Sirve la interfaz (carpeta /public).
//  - API HTTP de configuración: /api/config (GET público, POST para guardar).
//  - WebSocket /live: puente con la Live API de Gemini (la API key vive aquí).
//
// Lo usan tanto la app de escritorio (Electron) como el modo servidor.

import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { GeminiBridge } from './gemini.js';
import * as surgeon from './surgeon.js';

// Herramientas que ejecuta el SERVIDOR (no el navegador): autocirugía, memoria y terminal.
const SERVER_TOOLS = new Set(['auto_implementar', 'ver_mi_codigo', 'revertir_cambios', 'recordar', 'ver_memoria', 'ejecutar_comando']);

async function runServerTools(calls, bridge, configStore) {
  const responses = [];
  for (const c of calls) {
    let result;
    try {
      if (c.name === 'ver_mi_codigo') {
        result = 'Mis archivos de código:\n' + surgeon.describeSelf();
      } else if (c.name === 'revertir_cambios') {
        const r = surgeon.revertLast();
        result = r.ok ? r.summary : r.error;
      } else if (c.name === 'auto_implementar') {
        const cfg = configStore.get();
        const r = await surgeon.performSurgery(c.args?.peticion || '', cfg, Date.now());
        result = r.ok
          ? ('Listo. ' + r.summary + ' Cambié: ' + r.changed.join(', ') + '. Reiníciame para que aplique.')
          : r.error;
      } else if (c.name === 'recordar') {
        const cfg = configStore.get();
        const mem = Array.isArray(cfg.memory) ? cfg.memory.slice() : [];
        const note = String(c.args?.nota || '').trim();
        if (note && !mem.includes(note)) { mem.push(note); if (mem.length > 200) mem.splice(0, mem.length - 200); configStore.set({ memory: mem }); }
        result = note ? ('Guardado en mi memoria: "' + note + '". Lo recordaré.') : 'No había nada que guardar.';
      } else if (c.name === 'ver_memoria') {
        const mem = configStore.get().memory;
        result = (Array.isArray(mem) && mem.length) ? ('Lo que recuerdo de mi usuario:\n- ' + mem.join('\n- ')) : 'Todavía no tengo nada guardado en mi memoria.';
      } else if (c.name === 'ejecutar_comando') {
        const cmd = String(c.args?.comando || '').trim();
        if (!cmd) { result = 'No me diste ningún comando.'; }
        else {
          result = await new Promise((res) => {
            exec(cmd, { cwd: os.homedir(), timeout: 20000, maxBuffer: 2 * 1024 * 1024, shell: '/bin/zsh' }, (err, stdout, stderr) => {
              const out = ((stdout || '') + (stderr ? ('\n' + stderr) : '')).trim();
              if (out) res('Resultado del comando:\n' + out.slice(0, 4000));
              else if (err) res('El comando falló: ' + (err.message || err));
              else res('Comando ejecutado (sin salida).');
            });
          });
        }
      } else {
        result = 'Función no disponible.';
      }
    } catch (e) { result = 'Error en la herramienta del servidor: ' + (e?.message || e); }
    responses.push({ id: c.id, name: c.name, result });
  }
  bridge.sendToolResponse(responses);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

// Inicia el servidor. Devuelve { server, port, url }.
//   opts.configStore : instancia de ConfigStore (obligatoria)
//   opts.port        : puerto (0 = libre)
//   opts.accessToken : token opcional para proteger uso remoto
//   opts.hooks       : { onConfigChange(cfg) }  (p. ej. aplicar auto-arranque)
export function startServer(opts) {
  const { configStore, hooks = {} } = opts;
  const accessToken = opts.accessToken || process.env.ENITH_ACCESS_TOKEN;

  const app = express();
  app.use(express.json({ limit: '12mb' })); // el modelo .onnx custom va en base64
  app.use(express.static(PUBLIC_DIR));

  const checkAuth = (req) => {
    if (!accessToken) return true;
    const t = req.query.key || req.headers['x-enith-key'];
    return t === accessToken;
  };

  app.get('/health', (_req, res) => {
    const cfg = configStore.get();
    res.json({ ok: true, model: cfg.model, hasKey: Boolean(cfg.geminiApiKey) });
  });

  // Configuración pública (sin secretos, solo si están puestos).
  app.get('/api/config', (req, res) => {
    if (!checkAuth(req)) return res.status(401).json({ error: 'no autorizado' });
    res.json(configStore.getPublic());
  });

  // Guardar configuración. Acepta cualquier campo, incluidas las claves.
  app.post('/api/config', (req, res) => {
    if (!checkAuth(req)) return res.status(401).json({ error: 'no autorizado' });
    const body = req.body || {};
    // No permitir borrar la API key con cadena vacía sin querer.
    if (body.geminiApiKey === '') delete body.geminiApiKey;
    const next = configStore.set(body);
    try { hooks.onConfigChange?.(next); } catch (e) { console.error('[Enith] onConfigChange:', e); }
    res.json(configStore.getPublic());
  });

  // Config del motor de palabra de activación (openWakeWord corre en el
  // navegador: modelo elegido y, si lo hay, el .onnx custom en base64).
  app.get('/api/wakeword', (req, res) => {
    if (!checkAuth(req)) return res.status(401).json({ error: 'no autorizado' });
    const cfg = configStore.get();
    res.json({
      enabled: cfg.alwaysListening,
      model: cfg.wakeModel || 'hey_jarvis',
      threshold: cfg.wakeThreshold ?? 0.5,
      customModel: cfg.customModel || null, // incluye base64: lo necesita el motor en el navegador
    });
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/live' });

  wss.on('connection', (browser, req) => {
    if (accessToken) {
      const url = new URL(req.url, 'http://x');
      if (url.searchParams.get('key') !== accessToken) { browser.close(4001, 'No autorizado'); return; }
    }

    let bridge = null;
    const sendJSON = (obj) => { if (browser.readyState === browser.OPEN) browser.send(JSON.stringify(obj)); };

    browser.on('message', async (data, isBinary) => {
      if (isBinary) { if (bridge) bridge.sendAudio(data.toString('base64')); return; }

      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }

      switch (msg.type) {
        case 'start':
        case 'config': {
          const cfg = configStore.get(); // fuente de verdad: el almacén
          if (!cfg.geminiApiKey) {
            sendJSON({ type: 'error', message: 'Falta la API key de Gemini. Ábrela en Ajustes ⚙️ y pégala.' });
            return;
          }
          if (bridge) bridge.close();
          bridge = new GeminiBridge({
            apiKey: cfg.geminiApiKey,
            model: cfg.model,
            handlers: {
              onReady: () => sendJSON({ type: 'ready' }),
              onAudio: (buf) => { if (browser.readyState === browser.OPEN) browser.send(buf, { binary: true }); },
              onText: (t) => sendJSON({ type: 'text', role: t.role, text: t.text }),
              onInterrupted: () => sendJSON({ type: 'interrupted' }),
              onTurnComplete: () => sendJSON({ type: 'turn_complete' }),
              onToolCall: (calls) => {
                const serverCalls = [], browserCalls = [];
                for (const c of calls) (SERVER_TOOLS.has(c.name) ? serverCalls : browserCalls).push(c);
                if (browserCalls.length) sendJSON({ type: 'tool_call', calls: browserCalls });
                if (serverCalls.length) runServerTools(serverCalls, bridge, configStore);
              },
              onToolCancel: (ids) => sendJSON({ type: 'tool_cancel', ids }),
              onError: (m) => sendJSON({ type: 'error', message: m }),
              onClose: () => sendJSON({ type: 'closed' }),
            },
          });
          try {
            await bridge.connect({
              // el navegador puede sobrescribir prefs no secretas; si no, manda el almacén
              voice: msg.voice ?? cfg.voice,
              language: msg.language ?? cfg.language,
              persona: msg.persona ?? cfg.persona,
              memory: cfg.memory, // memoria persistente: lo que Enith sabe del usuario
            });
          } catch (e) {
            console.error('[Enith] No se pudo conectar con Gemini:', e?.message || e);
            sendJSON({ type: 'error', message: 'No se pudo conectar con Gemini. Revisa tu API key y el modelo en Ajustes.' });
          }
          break;
        }
        case 'video':
          if (bridge) bridge.sendVideo(msg.data, msg.mimeType || 'image/jpeg');
          break;
        case 'text':
          if (bridge) bridge.sendText(msg.text);
          break;
        case 'tool_response':
          if (bridge) bridge.sendToolResponse(msg.responses || []);
          break;
        case 'end':
          if (bridge) { bridge.close(); bridge = null; }
          break;
      }
    });

    browser.on('close', () => { if (bridge) bridge.close(); bridge = null; });
    browser.on('error', () => { if (bridge) bridge.close(); bridge = null; });
  });

  return new Promise((resolve) => {
    server.listen(opts.port ?? 0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, port, url: `http://127.0.0.1:${port}` });
    });
  });
}
