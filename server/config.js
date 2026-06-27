// config.js — Almacén de configuración de Enith en un archivo JSON.
// TODO lo configurable (API key de Gemini, modelo, voz, idioma, persona, y las
// claves/ajustes de la palabra de activación) vive aquí. La interfaz de Ajustes
// escribe en este archivo; el servidor lo lee. Como respaldo, algunos valores
// pueden venir de variables de entorno (útil al desplegar en un servidor).

import fs from 'node:fs';
import path from 'node:path';

export const DEFAULTS = {
  // --- Gemini ---
  geminiApiKey: '',
  model: 'gemini-3.1-flash-live-preview',
  voice: 'Aoede',
  language: 'es-US',
  persona: '',

  // --- Interfaz ---
  captions: true,
  vision: true,

  // --- Control de la computadora ---
  mouseVisible: true,              // ver el cursor moverse (humano) vs. clics inmediatos

  // --- Cámara con vida propia (movimiento autónomo) ---
  cameraLife: true,                // que la cámara se mueva sola y mire su entorno
  cameraLifeIntensity: 0.5,        // 0..1 qué tanto se mueve
  gimbalBridge: false,             // activar giro físico del gimbal vía ws://127.0.0.1:9000
                                   // (requiere la app Insta360 Link Controller o un daemon)

  // --- Palabra de activación (openWakeWord, offline, sin cuenta) ---
  alwaysListening: true,           // escuchar siempre en segundo plano
  wakeModel: 'hey_jarvis',         // 'hey_jarvis' | 'alexa' | 'hey_mycroft' | 'custom'
  wakeThreshold: 0.5,              // 0..1 (más alto = menos falsos positivos)
  customModel: null,               // { name, base64 } (.onnx de openWakeWord, p. ej. "Enith")

  // --- Sistema ---
  autoLaunch: true,                // iniciar al encender la computadora
  startHidden: true,               // arrancar oculta en la barra de menús

  // --- Autocirugía (Enith modifica su propio código con el MISMO token de Gemini) ---
  codingModel: 'gemini-2.5-pro',   // modelo de Gemini para generar código

  // --- Memoria persistente (lo que Enith aprende del usuario entre sesiones) ---
  memory: [],                      // lista de notas (frases) que Enith recuerda
};

// Claves secretas: no se devuelven al navegador (solo si están puestas o no).
export const SECRET_KEYS = ['geminiApiKey'];

function fromEnv() {
  const env = {};
  if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) {
    env.geminiApiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  }
  if (process.env.ENITH_MODEL) env.model = process.env.ENITH_MODEL;
  return env;
}

export class ConfigStore {
  constructor(filePath) {
    this.filePath = filePath;
    this._fileCache = this._readFile();
  }

  _readFile() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      return JSON.parse(raw) || {};
    } catch {
      return {};
    }
  }

  // Configuración efectiva: DEFAULTS < entorno < archivo.
  get(fresh = true) {
    if (fresh) this._fileCache = this._readFile();
    return { ...DEFAULTS, ...fromEnv(), ...this._fileCache };
  }

  // Versión sin secretos ni blobs pesados, segura para mandar al navegador.
  getPublic(fresh = true) {
    const cfg = this.get(fresh);
    const out = { ...cfg };
    for (const k of SECRET_KEYS) {
      out[k] = '';                       // nunca devolvemos el valor
      out[k + 'Set'] = Boolean(cfg[k]);  // solo si está configurado
    }
    // No reenviar el base64 grande del modelo custom; solo su nombre.
    out.customModel = cfg.customModel ? { name: cfg.customModel.name, hasData: Boolean(cfg.customModel.base64) } : null;
    return out;
  }

  set(partial) {
    const current = this._readFile();
    const next = { ...current, ...partial };
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(next, null, 2), 'utf8');
    this._fileCache = next;
    return this.get(false);
  }
}

export function createConfigStore(filePath) {
  return new ConfigStore(filePath);
}
